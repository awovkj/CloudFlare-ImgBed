import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
    archiveColdFiles,
    deleteArchivedSource,
    reconcileRetainedSources,
} from '../functions/utils/archiveColdFiles.js';
import { deleteStoredFile } from '../functions/utils/deleteFile.js';
import { D1Database } from '../functions/utils/d1Database.js';
import { createD1QueryBudget, withD1QueryBudget } from '../functions/utils/d1QueryBudget.js';
import { appendPendingOperations, createIndexOperation } from '../functions/utils/indexPending.js';
import { executeScheduledMaintenance, INDEX_MAINTENANCE_CRON } from '../functions/utils/scheduledMaintenance.js';
import {
    TelegramAPI,
    clearTelegramFilePathCache,
} from '../functions/utils/telegramAPI.js';

const MIB = 1024 * 1024;
const now = Date.parse('2026-11-20T12:00:00Z');
const indexSchema = fs.readFileSync(new URL('../database/index.sql', import.meta.url), 'utf8');
const metadataSchema = fs.readFileSync(new URL('../database/init.sql', import.meta.url), 'utf8');

class D1Statement {
    constructor(owner, sql, params = []) {
        this.owner = owner;
        this.database = owner.database;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        return new D1Statement(this.owner, this.sql, params);
    }

    async first() {
        this.owner.recordApiCall();
        return this.database.prepare(this.sql).get(...this.params) ?? null;
    }

    async all() {
        this.owner.recordApiCall();
        return { results: this.database.prepare(this.sql).all(...this.params) };
    }

    async run() {
        this.owner.recordApiCall();
        const info = this.database.prepare(this.sql).run(...this.params);
        return { success: true, meta: info };
    }
}

class MockDatabase {
    constructor(schema = indexSchema) {
        this.database = new DatabaseSync(':memory:');
        this.database.exec(schema);
        if (schema === indexSchema) {
            this.database.exec("UPDATE index_state SET ready = 1 WHERE id = 'file_index'");
        }
        this.apiCalls = 0;
        this.apiCallLimit = Infinity;
        this.sharedCalls = null;
        this.inBatch = false;
    }

    recordApiCall() {
        if (this.inBatch) return;
        if (++this.apiCalls > this.apiCallLimit) throw new Error('D1 Free exceeded 50 API queries');
        if (this.sharedCalls && ++this.sharedCalls.used > this.sharedCalls.limit) {
            throw new Error('D1 Free exceeded 50 API queries across bindings');
        }
    }

    prepare(sql) {
        return new D1Statement(this, sql);
    }

    async batch(statements) {
        this.recordApiCall();
        this.database.exec('BEGIN');
        this.inBatch = true;
        try {
            const results = [];
            for (const statement of statements) results.push(await (
                /^\s*SELECT\b/i.test(statement.sql) ? statement.all() : statement.run()
            ));
            this.database.exec('COMMIT');
            return results;
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        } finally {
            this.inBatch = false;
        }
    }

    close() {
        this.database.close();
    }
}

class MockKV {
    constructor() {
        this.records = new Map();
        this.writes = [];
    }

    async get(key) {
        return this.records.get(key)?.value ?? null;
    }

    async getWithMetadata(key) {
        return this.records.get(key) || { value: null, metadata: null };
    }

    async put(key, value, options = {}) {
        this.writes.push({ key, value, options });
        this.records.set(key, {
            value,
            metadata: options.metadata ?? null,
        });
    }

    async delete(key) {
        this.records.delete(key);
    }

    async list() {
        return { keys: [], list_complete: true };
    }
}

function createR2Object(size, seed = 7) {
    const bytes = new Uint8Array(size);
    if (size > 0) bytes.fill(seed);
    return bytes;
}

function createR2() {
    const objects = new Map();
    const deleted = [];

    return {
        objects,
        deleted,
        add(fileId, bytes) {
            objects.set(fileId, bytes);
        },
        async head(fileId) {
            const bytes = objects.get(fileId);
            return bytes ? { size: bytes.byteLength } : null;
        },
        async get(fileId, options = {}) {
            const bytes = objects.get(fileId);
            if (!bytes) return null;
            const offset = options.range?.offset ?? 0;
            const length = options.range?.length ?? bytes.byteLength;
            const slice = bytes.slice(offset, offset + length);
            return { body: new Blob([slice]) };
        },
        async delete(fileId) {
            deleted.push(fileId);
            objects.delete(fileId);
        },
    };
}

function createFixture(files = []) {
    const d1 = new MockDatabase();
    const kv = new MockKV();
    const r2 = createR2();

    for (const file of files) {
        const bytes = createR2Object(file.size, file.seed);
        r2.add(file.id, bytes);
        kv.records.set(file.id, {
            value: '',
            metadata: {
                Channel: 'CloudflareR2',
                ChannelName: 'R2_env',
                FileName: file.id.split('/').pop(),
                FileType: 'application/octet-stream',
                FileSize: (file.size / MIB).toFixed(2),
                FileSizeBytes: file.size,
                TimeStamp: now - (file.ageDays ?? 100) * 24 * 60 * 60 * 1000,
            },
        });
        d1.database.prepare(`
            INSERT INTO file_index (id, name, size_bytes, channel, channel_name, ts)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(
            file.id,
            file.id.split('/').pop(),
            file.size,
            'CloudflareR2',
            'R2_env',
            now - (file.ageDays ?? 100) * 24 * 60 * 60 * 1000,
        );
    }

    return {
        d1,
        kv,
        r2,
        env: {
            img_url: kv,
            img_index: d1,
            img_r2: r2,
            TG_BOT_TOKEN: 'fixture-bot-token',
            TG_CHAT_ID: 'fixture-chat-id',
            ARCHIVE_COLD_FILES: 'true',
        },
        close() {
            d1.close();
        },
    };
}

function installTelegramFetch({ rateLimit = false } = {}) {
    const calls = {
        send: 0,
        getFile: 0,
        sentSizes: [],
    };
    let nextId = 0;

    globalThis.fetch = async (input, init = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith('/sendDocument')) {
            calls.send += 1;
            if (rateLimit) {
                return new Response(JSON.stringify({
                    ok: false,
                    description: 'Too Many Requests',
                    parameters: { retry_after: 5 },
                }), {
                    status: 429,
                    headers: { 'Content-Type': 'application/json' },
                });
            }

            const document = init.body.get('document');
            calls.sentSizes.push(document.size);
            const fileId = `tg-file-${++nextId}`;
            return new Response(JSON.stringify({
                ok: true,
                result: {
                    document: {
                        file_id: fileId,
                        file_name: document.name,
                        file_size: document.size,
                    },
                },
            }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        }

        if (url.pathname.endsWith('/getFile')) {
            calls.getFile += 1;
            return new Response(JSON.stringify({
                ok: true,
                result: { file_path: `documents/${url.searchParams.get('file_id')}` },
            }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        }

        throw new Error(`Unexpected fetch: ${url}`);
    };

    return calls;
}

describe('free-tier cold storage archive', () => {
    let originalFetch;
    let fixture;

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        clearTelegramFilePathCache();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        fixture?.close();
        fixture = null;
    });

    it('is disabled by default and performs no provider or database writes', async () => {
        fixture = createFixture([{ id: 'old/file.bin', size: MIB }]);
        const calls = installTelegramFetch();
        fixture.env.ARCHIVE_COLD_FILES = 'false';

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.enabled, false);
        assert.equal(result.stoppedReason, 'disabled');
        assert.equal(calls.send, 0);
        assert.equal(fixture.kv.writes.length, 0);
    });

    it('archives a small R2 object directly and retains the R2 source by default', async () => {
        fixture = createFixture([{ id: 'old/file.bin', size: MIB }]);
        const calls = installTelegramFetch();

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.migrated.length, 1);
        assert.equal(result.migrated[0].mode, 'direct');
        assert.equal(result.migrated[0].sourceDeleted, false);
        assert.equal(result.physicalReclaimedBytes, 0);
        assert.equal(result.targetMet, false);
        assert.equal(calls.send, 1);
        assert.equal(calls.getFile, 1);
        assert.deepEqual(calls.sentSizes, [MIB]);
        assert.deepEqual(fixture.r2.deleted, []);

        const record = fixture.kv.records.get('old/file.bin');
        assert.equal(record.metadata.Channel, 'TelegramNew');
        assert.equal(record.metadata.ChannelName, 'Telegram_env');
        assert.match(record.metadata.TgFileId, /^tg-file-/);
        assert.equal(record.metadata.FileSizeBytes, MIB);
        assert.equal(record.value, '');
        assert.equal(record.metadata.TgBotToken, undefined);

        const indexRow = fixture.d1.database.prepare(
            'SELECT channel, channel_name FROM file_index WHERE id = ?',
        ).get('old/file.bin');
        assert.deepEqual({ ...indexRow }, {
            channel: 'TelegramNew',
            channel_name: 'Telegram_env',
        });
        const retained = fixture.d1.database.prepare(
            'SELECT size_bytes, source_deleted_at FROM cfbed_archive_objects WHERE id = ?',
        ).get('old/file.bin');
        assert.equal(retained.size_bytes, MIB);
        assert.equal(retained.source_deleted_at, null);
    });

    it('allows several small files when both byte and D1 invocation budgets fit', async () => {
        fixture = createFixture([
            { id: 'old/small-1.bin', size: 8 * MIB },
            { id: 'old/small-2.bin', size: 8 * MIB },
            { id: 'old/small-3.bin', size: 8 * MIB },
            { id: 'old/small-4.bin', size: 8 * MIB },
        ]);
        const calls = installTelegramFetch();

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            minColdFileBytes: MIB,
            maxRunBytes: 32 * MIB,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.maxFiles, 32);
        assert.equal(result.migrated.length, 4);
        assert.equal(result.budget.usedBytes, 32 * MIB);
        assert.equal(calls.send, 4);
        assert.ok(fixture.d1.apiCalls <= 45);
    });

    it('archives 32 small files over successive free-budget invocations without losing references', async () => {
        fixture = createFixture(Array.from({ length: 32 }, (_, index) => ({
            id: `old/free-${String(index).padStart(2, '0')}.bin`, size: MIB,
        })));
        const calls = installTelegramFetch();
        fixture.d1.apiCallLimit = 50;
        let completed = 0;
        for (let invocation = 0; invocation < 12 && completed < 32; invocation++) {
            fixture.d1.apiCalls = 0;
            const requestsBefore = calls.send + calls.getFile;
            const result = await archiveColdFiles(fixture.env, {
                now: () => now,
                maxFiles: 32,
                telegramMinIntervalMs: 0,
            });
            assert.equal(result.success, true, JSON.stringify(result));
            assert.equal(result.budget.usedD1Queries, fixture.d1.apiCalls);
            assert.ok(fixture.d1.apiCalls <= 45);
            assert.ok(calls.send + calls.getFile - requestsBefore <= 40);
            if (invocation === 0) {
                assert.equal(result.stoppedReason, 'D1_QUERY_BUDGET');
                assert.ok(result.migrated.length > 0 && result.migrated.length < 32);
            }
            completed += result.migrated.length;
            for (const item of result.migrated) {
                const row = fixture.d1.database.prepare(`SELECT transfer_state, transfer_manifest
                    FROM cfbed_archive_objects WHERE id = ?`).get(item.id);
                assert.equal(row.transfer_state, 'complete');
                assert.equal(JSON.parse(row.transfer_manifest)[0].verified, true);
                assert.equal(fixture.kv.records.get(item.id).metadata.Channel, 'TelegramNew');
            }
        }
        assert.equal(completed, 32);
        assert.equal(calls.send, 32);
        assert.equal(calls.getFile, 32);
    });

    it('shares the invocation budget with five pending index write batches before archiving', async () => {
        fixture = createFixture(Array.from({ length: 32 }, (_, index) => ({
            id: `old/scheduled-${index}.bin`, size: MIB,
        })));
        const operations = Array.from({ length: 250 }, (_, index) => createIndexOperation('add', {
            fileId: `pending/${index}.jpg`,
            metadata: { FileName: `${index}.jpg`, TimeStamp: now + index, Channel: 'TelegramNew' },
        }, `scheduled-operation-${index}`, now + index));
        await appendPendingOperations(fixture.env, operations);
        fixture.d1.apiCalls = 0;
        fixture.d1.apiCallLimit = 50;
        const calls = installTelegramFetch();

        const result = await executeScheduledMaintenance({
            cron: INDEX_MAINTENANCE_CRON,
            scheduledTime: Date.parse('2026-11-20T12:10:00Z'),
        }, fixture.env, {
            async archiveColdFiles(env) {
                // One durable rebuild-state lookup precedes the 13 calls
                // that flush the five pending write batches.
                assert.equal(fixture.d1.apiCalls, 14);
                return archiveColdFiles(env, { now: () => now, telegramMinIntervalMs: 0 });
            },
        });
        assert.equal(result.index.success, true, JSON.stringify(result));
        assert.equal(result.index.applied, 250);
        assert.equal(result.archive.success, true, JSON.stringify(result));
        assert.equal(result.archive.stoppedReason, 'D1_QUERY_BUDGET');
        assert.ok(result.archive.migrated.length > 0 && result.archive.migrated.length < 32);
        assert.equal(result.d1QueryBudget.used, fixture.d1.apiCalls);
        assert.ok(fixture.d1.apiCalls <= 45);
        assert.ok(calls.send + calls.getFile <= 40);
    });

    it('requires the complete publication tail before sending a new Telegram reference', async () => {
        for (const limit of [13, 14]) {
            fixture = createFixture([{ id: 'old/exact-budget.bin', size: MIB }]);
            const calls = installTelegramFetch();
            const result = await archiveColdFiles(withD1QueryBudget(fixture.env, createD1QueryBudget(limit)), {
                now: () => now, maxFiles: 1, telegramMinIntervalMs: 0,
            });
            assert.equal(result.success, true, JSON.stringify(result));
            assert.ok(fixture.d1.apiCalls <= limit);
            if (limit === 13) {
                assert.equal(result.stoppedReason, 'D1_QUERY_BUDGET');
                assert.equal(calls.send, 0);
                assert.equal(fixture.kv.records.get('old/exact-budget.bin').metadata.Channel, 'CloudflareR2');
            } else {
                assert.equal(result.migrated.length, 1);
                assert.equal(calls.send, 1);
                assert.equal(fixture.d1.apiCalls, 14);
            }
            fixture.close();
            fixture = null;
        }
    });

    it('counts configuration, primary-D1 metadata and index queries in one exact budget', async () => {
        fixture = createFixture([{ id: 'old/primary-d1.bin', size: MIB }]);
        const primary = new MockDatabase(metadataSchema);
        const primaryAdapter = new D1Database(primary);
        await primaryAdapter.putFile('old/primary-d1.bin', '', {
            metadata: fixture.kv.records.get('old/primary-d1.bin').metadata,
        });
        primary.apiCalls = 0;
        const sharedCalls = { used: 0, limit: 50 };
        primary.sharedCalls = sharedCalls;
        fixture.d1.sharedCalls = sharedCalls;
        const calls = installTelegramFetch();
        try {
            const env = withD1QueryBudget({ ...fixture.env, img_url: undefined, img_d1: primary },
                createD1QueryBudget(17));
            const result = await archiveColdFiles(env, {
                now: () => now, maxFiles: 1, telegramMinIntervalMs: 0,
            });
            assert.equal(result.success, true, JSON.stringify(result));
            assert.equal(result.migrated.length, 1);
            assert.equal(sharedCalls.used, 17);
            assert.equal(result.budget.usedD1Queries, 17);
            assert.equal(calls.send, 1);
            const row = primary.database.prepare('SELECT metadata FROM files WHERE id = ?')
                .get('old/primary-d1.bin');
            assert.equal(JSON.parse(row.metadata).Channel, 'TelegramNew');
            assert.equal(fixture.d1.database.prepare('SELECT transfer_state FROM cfbed_archive_objects').get().transfer_state, 'complete');
        } finally {
            primary.close();
        }
    });

    it('counts Telegram retries and stops before the external invocation budget is exceeded', async () => {
        fixture = createFixture([{ id: 'old/retry-budget.bin', size: MIB }]);
        let requests = 0;
        globalThis.fetch = async () => {
            requests++;
            throw new Error('network unavailable');
        };
        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
            telegramMaxAttempts: 100,
            sleep: async () => {},
        });
        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.stoppedReason, 'TELEGRAM_REQUEST_BUDGET');
        assert.equal(result.budget.usedTelegramRequests, requests);
        assert.ok(requests <= 40 && requests > 2);
        assert.equal(fixture.kv.records.get('old/retry-budget.bin').metadata.Channel, 'CloudflareR2');
    });

    it('chunks files above the bot getFile threshold with bounded manifests', async () => {
        const size = 17 * MIB;
        fixture = createFixture([{ id: 'old/large.bin', size }]);
        const calls = installTelegramFetch();

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            maxRunBytes: 32 * MIB,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.migrated[0].mode, 'chunked');
        assert.equal(result.migrated[0].chunks, 2);
        assert.deepEqual(calls.sentSizes, [16 * MIB, MIB]);
        assert.equal(calls.getFile, 2);

        const record = fixture.kv.records.get('old/large.bin');
        const manifest = JSON.parse(record.value);
        assert.equal(record.metadata.IsChunked, true);
        assert.equal(record.metadata.TotalChunks, 2);
        assert.equal(manifest.length, 2);
        assert.deepEqual(manifest.map(chunk => chunk.size), [16 * MIB, MIB]);
        assert.equal(record.value.includes('fixture-bot-token'), false);
        assert.equal(record.value.includes('fixture-chat-id'), false);
    });

    it('uses a 32MiB default run budget and resumes a larger file from its D1 chunk checkpoint', async () => {
        const size = 40 * MIB;
        fixture = createFixture([{ id: 'old/resumable.bin', size }]);
        const calls = installTelegramFetch();

        const first = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(first.stoppedReason, 'RUN_BUDGET', JSON.stringify(first));
        assert.equal(first.budget.maxRunBytes, 32 * MIB);
        assert.equal(first.budget.usedBytes, 32 * MIB);
        assert.equal(first.inProgress.length, 1);
        assert.equal(first.inProgress[0].uploadedChunks, 2);
        assert.equal(first.inProgress[0].totalChunks, 3);
        assert.equal(calls.send, 2);
        assert.equal(
            fixture.kv.records.get('old/resumable.bin').metadata.Channel,
            'CloudflareR2',
        );

        const checkpoint = fixture.d1.database.prepare(`
            SELECT size_bytes, transfer_state, transfer_next_chunk, transfer_manifest
            FROM cfbed_archive_objects WHERE id = ?
        `).get('old/resumable.bin');
        assert.equal(checkpoint.size_bytes, size);
        assert.equal(checkpoint.transfer_state, 'uploading');
        assert.equal(checkpoint.transfer_next_chunk, 2);
        assert.equal(JSON.parse(checkpoint.transfer_manifest).length, 2);
        assert.equal(checkpoint.transfer_manifest.includes('fixture-bot-token'), false);

        const second = await archiveColdFiles(fixture.env, {
            now: () => now + 60_000,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(second.success, true, JSON.stringify(second));
        assert.equal(second.migrated.length, 1);
        assert.equal(second.migrated[0].resumed, true);
        assert.equal(second.migrated[0].chunks, 3);
        assert.deepEqual(calls.sentSizes, [16 * MIB, 16 * MIB, 8 * MIB]);
        assert.equal(calls.send, 3);
        assert.equal(
            fixture.kv.records.get('old/resumable.bin').metadata.Channel,
            'TelegramNew',
        );
        assert.equal(
            fixture.d1.database.prepare(
                'SELECT transfer_state FROM cfbed_archive_objects WHERE id = ?',
            ).get('old/resumable.bin').transfer_state,
            'complete',
        );
    });

    it('checkpoints an accepted Telegram upload before getFile and never reuploads it', async () => {
        const size = 17 * MIB;
        fixture = createFixture([{ id: 'old/verify-on-resume.bin', size }]);
        const calls = installTelegramFetch();
        const successfulFetch = globalThis.fetch;
        let failVerification = true;

        globalThis.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname.endsWith('/getFile') && failVerification) {
                failVerification = false;
                calls.getFile += 1;
                return new Response(JSON.stringify({ ok: false }), {
                    status: 404,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return successfulFetch(input, init);
        };

        const first = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(first.success, false, JSON.stringify(first));
        assert.equal(first.failed[0].code, 'TELEGRAM_GET_FILE_FAILED');
        assert.equal(calls.send, 1);
        const pending = fixture.d1.database.prepare(`
            SELECT transfer_manifest FROM cfbed_archive_objects WHERE id = ?
        `).get('old/verify-on-resume.bin');
        const pendingManifest = JSON.parse(pending.transfer_manifest);
        assert.equal(pendingManifest.length, 1);
        assert.equal(pendingManifest[0].verified, false);

        const resumed = await archiveColdFiles(fixture.env, {
            now: () => now + 60_000,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(resumed.success, true, JSON.stringify(resumed));
        assert.equal(calls.send, 2);
        assert.deepEqual(calls.sentSizes, [16 * MIB, MIB]);
        assert.equal(calls.getFile, 3);
        assert.equal(
            fixture.kv.records.get('old/verify-on-resume.bin').metadata.Channel,
            'TelegramNew',
        );
    });

    it('resumes from a pending chunk when the post-verification checkpoint fails', async () => {
        fixture = createFixture([{ id: 'old/checkpoint-retry.bin', size: MIB }]);
        const calls = installTelegramFetch();
        const originalPrepare = fixture.d1.prepare.bind(fixture.d1);
        let progressSaves = 0;

        fixture.d1.prepare = sql => {
            const statement = originalPrepare(sql);
            if (sql.includes('UPDATE cfbed_archive_objects') &&
                sql.includes('transfer_manifest')) {
                const originalBind = statement.bind.bind(statement);
                statement.bind = (...params) => {
                    const bound = originalBind(...params);
                    const originalRun = bound.run.bind(bound);
                    bound.run = async (...args) => {
                        progressSaves++;
                        if (progressSaves === 2) {
                            throw new Error('simulated checkpoint outage');
                        }
                        return originalRun(...args);
                    };
                    return bound;
                };
            }
            return statement;
        };

        const first = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(first.success, false, JSON.stringify(first));
        assert.equal(first.failed[0].code, 'ARCHIVE_CHECKPOINT_FAILED');
        assert.equal(calls.send, 1);
        const pending = fixture.d1.database.prepare(`
            SELECT transfer_manifest FROM cfbed_archive_objects WHERE id = ?
        `).get('old/checkpoint-retry.bin');
        assert.equal(JSON.parse(pending.transfer_manifest)[0].verified, false);

        fixture.d1.prepare = originalPrepare;
        clearTelegramFilePathCache();
        const resumed = await archiveColdFiles(fixture.env, {
            now: () => now + 60_000,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(resumed.success, true, JSON.stringify(resumed));
        assert.equal(calls.send, 1);
        assert.equal(calls.getFile, 2);
    });

    it('archives files at or above 20MiB even when they are not older than 90 days', async () => {
        const size = 20 * MIB;
        fixture = createFixture([{
            id: 'recent/large.bin',
            size,
            ageDays: 1,
        }]);
        const calls = installTelegramFetch();

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.migrated.length, 1);
        assert.equal(result.migrated[0].mode, 'chunked');
        assert.equal(result.migrated[0].chunks, 2);
        assert.deepEqual(calls.sentSizes, [16 * MIB, 4 * MIB]);
        assert.equal(
            fixture.kv.records.get('recent/large.bin').metadata.Channel,
            'TelegramNew',
        );
    });

    it('does not upload or mutate KV/D1 during a dry run', async () => {
        fixture = createFixture([{ id: 'old/dry-run.bin', size: MIB }]);
        const calls = installTelegramFetch();

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            dryRun: true,
        });

        assert.equal(result.success, true);
        assert.equal(result.skippedCandidates[0].status, 'planned');
        assert.equal(calls.send, 0);
        assert.equal(calls.getFile, 0);
        assert.equal(fixture.kv.writes.length, 0);
        assert.equal(
            fixture.d1.database.prepare(
                'SELECT COUNT(*) AS count FROM cfbed_archive_objects',
            ).get().count,
            0,
        );
        assert.equal(
            fixture.kv.records.get('old/dry-run.bin').metadata.Channel,
            'CloudflareR2',
        );
    });

    it('skips archiving until the dedicated index migration is ready', async () => {
        fixture = createFixture([{ id: 'old/not-ready.bin', size: MIB }]);
        fixture.d1.database.prepare(
            "UPDATE index_state SET ready = 0 WHERE id = 'file_index'",
        ).run();
        const calls = installTelegramFetch();

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
        });

        assert.equal(result.success, true);
        assert.equal(result.skipped, true);
        assert.equal(result.stoppedReason, 'INDEX_NOT_READY');
        assert.equal(calls.send, 0);
        assert.equal(fixture.kv.writes.length, 0);
    });

    it('guards archive DML and its receipt when hybrid mode changes after the snapshot', async () => {
        fixture = createFixture([{ id: 'old/mode-race.bin', size: MIB }]);
        fixture.d1.database.prepare(`
            UPDATE index_hybrid_state
            SET enabled = 1, activated_at = ?
            WHERE id = 'file_index'
        `).run(now);
        installTelegramFetch();

        const originalBatch = fixture.d1.batch.bind(fixture.d1);
        let raceTriggered = false;
        fixture.d1.batch = async statements => {
            const sql = statements.map(statement => statement.sql);
            if (!raceTriggered &&
                sql.some(statement => /INSERT INTO file_index/i.test(statement)) &&
                sql.some(statement => /INSERT INTO index_applied_ops/i.test(statement))) {
                raceTriggered = true;
                assert.ok(sql.every(statement =>
                    !/index_applied_ops/i.test(statement) ||
                    /index_hybrid_state AS hybrid/i.test(statement)
                ));
                assert.ok(sql.every(statement =>
                    !/INSERT INTO file_index/i.test(statement) ||
                    /index_hybrid_state AS hybrid/i.test(statement)
                ));
                fixture.d1.database.prepare(`
                    UPDATE index_hybrid_state
                    SET enabled = 0
                    WHERE id = 'file_index'
                `).run();
            }
            return originalBatch(statements);
        };

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(raceTriggered, true);
        assert.equal(result.success, false, JSON.stringify(result));
        assert.equal(result.failed[0].code, 'ARCHIVE_FAILED');
        assert.match(result.failed[0].error, /Hybrid index mutation receipt/);
        assert.equal(
            fixture.d1.database.prepare(
                'SELECT COUNT(*) AS count FROM index_applied_ops',
            ).get().count,
            0,
        );
        assert.equal(
            fixture.d1.database.prepare(
                'SELECT channel FROM file_index WHERE id = ?',
            ).get('old/mode-race.bin').channel,
            'CloudflareR2',
        );
        assert.equal(result.budget.usedD1Queries, fixture.d1.apiCalls);
    });

    it('deletes the R2 source only when explicitly enabled and accounts for the physical reclaim', async () => {
        fixture = createFixture([{ id: 'old/file.bin', size: MIB }]);
        installTelegramFetch();
        fixture.env.ARCHIVE_DELETE_R2 = 'true';

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.migrated[0].sourceDeleted, true);
        assert.equal(result.physicalReclaimedBytes, MIB);
        assert.equal(result.r2BytesAfter, 0);
        assert.equal(result.targetMet, true);
        assert.deepEqual(fixture.r2.deleted, ['old/file.bin']);
    });

    it('finishes retained-source cleanup left after an interrupted finalization when deletion is enabled', async () => {
        fixture = createFixture([{ id: 'old/interrupted-delete.bin', size: MIB }]);
        installTelegramFetch();

        await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });
        assert.equal(fixture.r2.objects.has('old/interrupted-delete.bin'), true);

        fixture.env.ARCHIVE_DELETE_R2 = 'true';
        const resumed = await archiveColdFiles(fixture.env, {
            now: () => now + 60_000,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(resumed.success, true, JSON.stringify(resumed));
        assert.equal(resumed.sourceCleanup.deletedRetained, 1);
        assert.equal(resumed.physicalReclaimedBytes, MIB);
        assert.equal(fixture.r2.objects.has('old/interrupted-delete.bin'), false);
    });

    it('repairs the SQL index without uploading again after an interrupted finalization', async () => {
        fixture = createFixture([{ id: 'old/repair.bin', size: MIB }]);
        const calls = installTelegramFetch();
        fixture.kv.records.set('old/repair.bin', {
            value: '',
            metadata: {
                Channel: 'TelegramNew',
                ChannelName: 'Telegram_env',
                ArchivedFrom: 'CloudflareR2',
                ArchivedAt: now - 1000,
                TgFileId: 'already-uploaded',
                FileName: 'repair.bin',
                FileSizeBytes: MIB,
            },
        });

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.success, true);
        assert.equal(result.migrated[0].reconciled, true);
        assert.equal(calls.send, 0);
        assert.equal(calls.getFile, 0);
        const row = fixture.d1.database.prepare(
            'SELECT channel FROM file_index WHERE id = ?',
        ).get('old/repair.bin');
        assert.equal(row.channel, 'TelegramNew');
    });

    it('repairs a chunked finalization without uploading its Telegram parts again', async () => {
        fixture = createFixture([{ id: 'old/chunked-repair.bin', size: 17 * MIB }]);
        const calls = installTelegramFetch();

        await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });
        fixture.d1.database.prepare(`
            UPDATE file_index SET channel = 'CloudflareR2', channel_name = 'R2_env'
            WHERE id = ?
        `).run('old/chunked-repair.bin');

        const repaired = await archiveColdFiles(fixture.env, {
            now: () => now + 60_000,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        assert.equal(repaired.success, true, JSON.stringify(repaired));
        assert.equal(repaired.migrated[0].reconciled, true);
        assert.equal(calls.send, 2);
        assert.equal(calls.getFile, 2);
        assert.equal(
            fixture.d1.database.prepare(
                'SELECT channel FROM file_index WHERE id = ?',
            ).get('old/chunked-repair.bin').channel,
            'TelegramNew',
        );
    });

    it('removes a retained R2 source when the archived file is explicitly deleted', async () => {
        fixture = createFixture([{ id: 'old/user-delete.bin', size: MIB }]);
        installTelegramFetch();

        const archived = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });
        assert.equal(archived.migrated.length, 1);
        assert.equal(fixture.r2.objects.has('old/user-delete.bin'), true);

        const deleted = await deleteStoredFile(
            fixture.env,
            'old/user-delete.bin',
            'https://img.example/file/old/user-delete.bin',
            new URL('https://img.example'),
        );

        assert.equal(deleted, true);
        assert.equal(fixture.r2.objects.has('old/user-delete.bin'), false);
        assert.equal(fixture.kv.records.has('old/user-delete.bin'), false);
        const ledger = fixture.d1.database.prepare(`
            SELECT source_deleted_at FROM cfbed_archive_objects WHERE id = ?
        `).get('old/user-delete.bin');
        assert.equal(Number.isSafeInteger(ledger.source_deleted_at), true);
    });

    it('repairs retained-source accounting without reintroducing stale SQL metadata', async () => {
        fixture = createFixture([{ id: 'old/stale-index.bin', size: MIB }]);
        const calls = installTelegramFetch();

        await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });
        fixture.kv.records.delete('old/stale-index.bin');
        fixture.d1.database.prepare(`
            UPDATE file_index SET channel = 'CloudflareR2', channel_name = 'R2_env'
            WHERE id = ?
        `).run('old/stale-index.bin');

        const archivedAgain = await archiveColdFiles(fixture.env, {
            now: () => now + 60_000,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });
        assert.equal(calls.send, 1);
        assert.equal(archivedAgain.skippedCandidates[0].code, 'METADATA_MISSING');
        assert.equal(
            fixture.d1.database.prepare(
                'SELECT channel FROM file_index WHERE id = ?',
            ).get('old/stale-index.bin').channel,
            'CloudflareR2',
        );

        const reconciled = await reconcileRetainedSources(fixture.env, {
            deleteOrphans: true,
            limit: 10,
        });
        assert.equal(reconciled.success, true, JSON.stringify(reconciled));
        assert.equal(reconciled.deletedOrphans, 1);
        assert.equal(fixture.r2.objects.has('old/stale-index.bin'), false);
        assert.equal(
            fixture.d1.database.prepare(
                'SELECT channel FROM file_index WHERE id = ?',
            ).get('old/stale-index.bin').channel,
            'CloudflareR2',
        );
    });

    it('can explicitly remove an already-deleted retained source by archive id', async () => {
        fixture = createFixture([{ id: 'old/direct-cleanup.bin', size: MIB }]);
        installTelegramFetch();
        await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            telegramMinIntervalMs: 0,
        });

        const cleanup = await deleteArchivedSource(
            fixture.env,
            'old/direct-cleanup.bin',
        );

        assert.equal(cleanup.success, true);
        assert.equal(cleanup.deleted, true);
        assert.equal(fixture.r2.objects.has('old/direct-cleanup.bin'), false);
        assert.equal(
            Number.isSafeInteger(fixture.d1.database.prepare(`
                SELECT source_deleted_at FROM cfbed_archive_objects WHERE id = ?
            `).get('old/direct-cleanup.bin').source_deleted_at),
            true,
        );
    });

    for (const maxAttempts of [1, 3]) {
        it(`uses ARCHIVE_TELEGRAM_MAX_ATTEMPTS=${maxAttempts} for transient failures`, async () => {
            fixture = createFixture([{ id: 'old/retry.bin', size: MIB }]);
            fixture.env.ARCHIVE_TELEGRAM_MAX_ATTEMPTS = String(maxAttempts);
            installTelegramFetch();
            const successfulFetch = globalThis.fetch;
            let attempts = 0;
            globalThis.fetch = async (input, init) => {
                if (String(input).endsWith('/sendDocument')) {
                    attempts++;
                    if (attempts <= 2) throw new TypeError('fetch failed: network timeout');
                }
                return successfulFetch(input, init);
            };

            const result = await archiveColdFiles(fixture.env, {
                now: () => now,
                targetBytes: 0,
                maxFiles: 1,
                telegramMinIntervalMs: 0,
                sleep: async () => {},
            });

            assert.equal(attempts, maxAttempts);
            assert.equal(result.success, maxAttempts === 3, JSON.stringify(result));
            assert.equal(
                fixture.kv.records.get('old/retry.bin').metadata.Channel,
                maxAttempts === 3 ? 'TelegramNew' : 'CloudflareR2',
            );
        });
    }

    it('stops on retry_after without persisting a partial archive', async () => {
        fixture = createFixture([{ id: 'old/rate-limited.bin', size: 17 * MIB }]);
        const calls = installTelegramFetch({ rateLimit: true });

        const result = await archiveColdFiles(fixture.env, {
            now: () => now,
            targetBytes: 0,
            maxFiles: 1,
            maxRunBytes: 32 * MIB,
            telegramMinIntervalMs: 0,
        });

        assert.equal(result.success, false);
        assert.equal(result.stoppedReason, 'TELEGRAM_RATE_LIMITED', JSON.stringify(result));
        assert.equal(result.failed[0].code, 'TELEGRAM_RATE_LIMITED');
        assert.equal(result.failed[0].retryAfter, 5);
        assert.equal(calls.send, 1);
        const record = fixture.kv.records.get('old/rate-limited.bin');
        assert.equal(record.metadata.Channel, 'CloudflareR2');
        assert.deepEqual(fixture.r2.deleted, []);
    });
});

describe('Telegram getFile path cache', () => {
    let originalFetch;

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        clearTelegramFilePathCache();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('deduplicates concurrent lookups and caches successful paths', async () => {
        let calls = 0;
        globalThis.fetch = async input => {
            calls += 1;
            const url = new URL(input instanceof Request ? input.url : String(input));
            return new Response(JSON.stringify({
                ok: true,
                result: { file_path: `documents/${url.searchParams.get('file_id')}` },
            }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        };

        const api = new TelegramAPI('cache-token-a', '');
        const [first, second] = await Promise.all([
            api.getFilePath('cache-file-a'),
            api.getFilePath('cache-file-a'),
        ]);
        const third = await api.getFilePath('cache-file-a');

        assert.equal(first, 'documents/cache-file-a');
        assert.equal(second, first);
        assert.equal(third, first);
        assert.equal(calls, 1);
    });

    it('isolates tokens and does not cache failed lookups', async () => {
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            return new Response(JSON.stringify({ ok: false }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
            });
        };

        const firstBot = new TelegramAPI('cache-token-b', '');
        const secondBot = new TelegramAPI('cache-token-c', '');
        assert.equal(await firstBot.getFilePath('cache-file-b'), null);
        assert.equal(await firstBot.getFilePath('cache-file-b'), null);
        assert.equal(await secondBot.getFilePath('cache-file-b'), null);
        assert.equal(calls, 3);
    });
});
