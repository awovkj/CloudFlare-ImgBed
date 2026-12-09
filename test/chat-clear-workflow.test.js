import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { clearChatHistory } from '../functions/api/chat/shared.js';
import { buildChatClearFailureResponse } from '../functions/api/chat/clear.js';
import { replaceIndexRows } from '../functions/utils/indexSql.js';
import { createIndexOperation, flushPendingOperations } from '../functions/utils/indexPending.js';
import { readIndex, reconcileIndexMetadata, saveChunkedIndex } from '../functions/utils/indexManager.js';

const schema = fs.readFileSync(new URL('../database/index.sql', import.meta.url), 'utf8');
const operationPrefix = 'manage@index@operation_';

class TestStatement {
    constructor(db, sql, params = []) {
        this.db = db;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        return new TestStatement(this.db, this.sql, params);
    }

    all() {
        this.db.recordApiCall();
        if (!this.db.inBatch &&
            this.db.failIndexPageQueries &&
            /SELECT\s+f\.\*[\s\S]*FROM\s+file_index\s+AS\s+f/i.test(this.sql)) {
            throw new Error('fixture dedicated index page failure');
        }
        const response = {
            success: true,
            results: this.db.raw.prepare(this.sql).all(...this.params),
        };
        if (!this.db.inBatch && this.db.afterHistoryPageHook &&
            /SELECT\s+f\.\*[\s\S]*FROM\s+file_index\s+AS\s+f/i.test(this.sql)) {
            const hook = this.db.afterHistoryPageHook;
            this.db.afterHistoryPageHook = null;
            return hook().then(() => response);
        }
        return response;
    }

    first() {
        this.db.recordApiCall();
        return this.db.raw.prepare(this.sql).get(...this.params) ?? null;
    }

    run() {
        this.db.recordApiCall();
        return {
            success: true,
            meta: this.db.raw.prepare(this.sql).run(...this.params),
        };
    }
}

class TestD1 {
    constructor() {
        this.raw = new DatabaseSync(':memory:');
        this.raw.exec(schema);
        this.batchSizes = [];
        this.failIndexDeletes = false;
        this.failIndexPageQueries = false;
        this.afterHistoryPageHook = null;
        this.apiCalls = 0;
        this.apiCallLimit = Infinity;
        this.inBatch = false;
    }

    recordApiCall() {
        if (this.inBatch) return;
        if (++this.apiCalls > this.apiCallLimit) throw new Error('D1 Free exceeded 50 API queries');
    }

    prepare(sql) {
        return new TestStatement(this, sql);
    }

    async batch(statements) {
        this.recordApiCall();
        this.batchSizes.push(statements.length);
        if (this.failIndexDeletes &&
            statements.some(statement => /DELETE\s+FROM\s+file_index/i.test(statement.sql))) {
            throw new Error('fixture D1 delete failure');
        }

        this.raw.exec('BEGIN');
        this.inBatch = true;
        try {
            const results = statements.map(statement => /^\s*SELECT\b/i.test(statement.sql)
                ? statement.all() : statement.run());
            this.raw.exec('COMMIT');
            return results;
        } catch (error) {
            this.raw.exec('ROLLBACK');
            throw error;
        } finally {
            this.inBatch = false;
        }
    }

    close() {
        this.raw.close();
    }
}

class TestKv {
    constructor() {
        this.values = new Map();
        this.metadata = new Map();
        this.deletes = [];
        this.failOperationPuts = false;
        this.failList = false;
    }

    async get(name) {
        return this.values.get(name) ?? null;
    }

    async getWithMetadata(name) {
        return {
            value: this.values.get(name) ?? null,
            metadata: this.metadata.get(name) ?? null,
        };
    }

    async put(name, value, options = {}) {
        if (this.failOperationPuts && name.startsWith(operationPrefix)) {
            throw new Error('fixture journal failure');
        }
        this.values.set(name, value);
        if (options.metadata) this.metadata.set(name, options.metadata);
    }

    async delete(name) {
        this.deletes.push(name);
        this.values.delete(name);
        this.metadata.delete(name);
    }

    async list(options = {}) {
        if (this.failList) throw new Error('fixture index read failure');
        const prefix = options.prefix || '';
        const start = Number(options.cursor) || 0;
        const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
        const names = [...this.values.keys()]
            .filter(name => name.startsWith(prefix))
            .sort();
        const page = names.slice(start, start + limit);
        const next = start + page.length;
        return {
            keys: page.map(name => ({
                name,
                ...(this.metadata.has(name) ? { metadata: this.metadata.get(name) } : {}),
            })),
            cursor: next < names.length ? String(next) : null,
            list_complete: next >= names.length,
        };
    }
}

function chatMetadata(name, timestamp, overrides = {}) {
    return {
        SourceApp: 'chat',
        RecordType: 'chat_transfer',
        MessageType: 'text',
        MessageText: `message-${name}`,
        FileName: name,
        Directory: '__chat__/',
        FileType: 'text/plain',
        FileSize: 0,
        FileSizeBytes: 0,
        TimeStamp: timestamp,
        Channel: 'TelegramNew',
        ChannelName: 'fixture',
        ListType: 'None',
        Label: 'None',
        Tags: [],
        ...overrides,
    };
}

async function createFixture(records) {
    const d1 = new TestD1();
    const kv = new TestKv();
    const remoteDeletes = [];

    for (const record of records) {
        kv.values.set(record.id, '');
        kv.metadata.set(record.id, record.metadata);
    }

    await replaceIndexRows(
        d1,
        records.map(record => ({ id: record.id, metadata: record.metadata })),
        {
            totalCount: records.length,
            lastUpdated: 2_000,
        },
    );
    d1.batchSizes = [];

    const env = {
        img_url: kv,
        img_index: d1,
        img_r2: {
            async delete(key) {
                remoteDeletes.push(key);
            },
        },
    };
    const context = {
        env,
        request: new Request('https://img.example/api/chat/clear', { method: 'POST' }),
    };

    return { d1, kv, env, context, remoteDeletes };
}

describe('chat history clearing reliability', () => {
    let originalCaches;

    beforeEach(() => {
        originalCaches = globalThis.caches;
        globalThis.caches = {
            default: {
                async put() {},
            },
        };
    });

    afterEach(() => {
        globalThis.caches = originalCaches;
    });

    it('deletes mixed text and file records only after one durable index removal', async () => {
        const fileId = '__chat__/photo.png';
        const records = [
            {
                id: '__chat_text__/000.txt',
                metadata: chatMetadata('000.txt', 100),
            },
            {
                id: '__chat_text__/001.txt',
                metadata: chatMetadata('001.txt', 101),
            },
            {
                id: fileId,
                metadata: chatMetadata('photo.png', 102, {
                    MessageType: 'file',
                    FileName: 'photo.png',
                    FileType: 'image/png',
                    Channel: 'CloudflareR2',
                    ChannelName: 'R2_fixture',
                }),
            },
        ];
        const fixture = await createFixture(records);
        fixture.kv.values.set('__chat_text__/stray.txt', '');

        try {
            const result = await clearChatHistory(fixture.context);

            assert.deepEqual(result.deletedIds.sort(), records.map(record => record.id).sort());
            assert.deepEqual(result.failedIds, []);
            assert.deepEqual(fixture.remoteDeletes, [fileId]);
            assert.equal(fixture.kv.metadata.size, 0);
            assert.equal(fixture.kv.values.has('__chat_text__/stray.txt'), false);
            assert.equal(
                fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                0,
            );
            assert.ok(
                fixture.d1.batchSizes.every(size => size <= 100),
                `Observed D1 batch sizes: ${fixture.d1.batchSizes.join(', ')}`,
            );
        } finally {
            fixture.d1.close();
        }
    });

    it('keeps all chat metadata and stray text keys when the journal cannot be persisted', async () => {
        const fileId = '__chat__/retained.png';
        const textId = '__chat_text__/retained.txt';
        const strayId = '__chat_text__/stray-retained.txt';
        const records = [
            { id: textId, metadata: chatMetadata('retained.txt', 200) },
            {
                id: fileId,
                metadata: chatMetadata('retained.png', 201, {
                    MessageType: 'file',
                    FileName: 'retained.png',
                    FileType: 'image/png',
                    Channel: 'CloudflareR2',
                    ChannelName: 'R2_fixture',
                }),
            },
        ];
        const fixture = await createFixture(records);
        fixture.kv.values.set(strayId, '');
        fixture.d1.failIndexDeletes = true;
        fixture.kv.failOperationPuts = true;

        try {
            const result = await clearChatHistory(fixture.context);

            assert.deepEqual(result.deletedIds, []);
            assert.deepEqual(result.failedIds.sort(), [fileId, textId].sort());
            assert.deepEqual(fixture.remoteDeletes, [fileId]);
            assert.equal(fixture.kv.metadata.has(textId), true);
            assert.equal(fixture.kv.metadata.has(fileId), true);
            assert.equal(fixture.kv.values.has(strayId), true);
            assert.deepEqual(fixture.kv.deletes, []);
            assert.equal(
                fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                records.length,
            );
        } finally {
            fixture.d1.close();
        }
    });

    it('does not treat an unreadable index as an empty history', async () => {
        const kv = new TestKv();
        const textId = '__chat_text__/unindexed.txt';
        const strayId = '__chat_text__/also-unindexed.txt';
        kv.values.set(textId, '');
        kv.metadata.set(textId, chatMetadata('unindexed.txt', 300));
        kv.values.set(strayId, '');
        kv.failList = true;

        await assert.rejects(
            clearChatHistory({
                env: { img_url: kv },
                request: new Request('https://img.example/api/chat/clear', { method: 'POST' }),
            }),
            /Failed to get chat index/,
        );

        assert.equal(kv.metadata.has(textId), true);
        assert.equal(kv.values.has(strayId), true);
        assert.deepEqual(kv.deletes, []);
    });

    it('clears from the legacy KV index while the dedicated index has no rows yet', async () => {
        const textId = '__chat_text__/fresh.txt';
        const fileId = '__chat__/fresh.png';
        const textMetadata = chatMetadata('fresh.txt', 100);
        const fileMetadata = chatMetadata('fresh.png', 101, {
            MessageType: 'file',
            FileName: 'fresh.png',
            FileType: 'image/png',
            Channel: 'CloudflareR2',
            ChannelName: 'R2_fixture',
        });
        const fixture = await createFixture([
            { id: textId, metadata: textMetadata },
            { id: fileId, metadata: fileMetadata },
        ]);
        try {
            // A freshly applied index.sql: the schema exists, but no migration
            // or rebuild has published it yet, so KV is still the live source.
            fixture.d1.raw.exec('DELETE FROM file_index');
            fixture.d1.raw.exec(
                "UPDATE index_state SET ready = 0, last_updated = 0, total_count = 0 WHERE id = 'file_index'",
            );
            await saveChunkedIndex(fixture.context, {
                files: [
                    { id: textId, metadata: textMetadata },
                    { id: fileId, metadata: fileMetadata },
                ],
                totalCount: 2,
                lastUpdated: 101,
            });

            const result = await clearChatHistory(fixture.context);

            assert.deepEqual(result.deletedIds.sort(), [textId, fileId].sort());
            assert.deepEqual(result.failedIds, []);
            assert.equal(fixture.kv.metadata.has(textId), false);
            assert.equal(fixture.kv.metadata.has(fileId), false);
            assert.deepEqual(fixture.remoteDeletes, [fileId]);
        } finally {
            fixture.d1.close();
        }
    });

    it('refuses to clear from a readable stale KV snapshot while the dedicated index is paused', async () => {
        const oldId = '__chat_text__/old.txt';
        const newId = '__chat__/new.png';
        const oldMetadata = chatMetadata('old.txt', 300);
        const newMetadata = chatMetadata('new.png', 400, {
            MessageType: 'file', Channel: 'CloudflareR2', R2FileKey: 'new-object',
        });
        const fixture = await createFixture([{ id: oldId, metadata: oldMetadata }]);
        try {
            await saveChunkedIndex(fixture.context, {
                files: [{ id: oldId, metadata: oldMetadata }], totalCount: 1, lastUpdated: 300,
            });
            fixture.kv.values.set(newId, 'stored');
            fixture.kv.metadata.set(newId, newMetadata);
            const add = createIndexOperation('add', { fileId: newId, metadata: newMetadata }, 'paused-chat-add', 400);
            const journalKey = `${operationPrefix}${add.id}`;
            fixture.kv.values.set(journalKey, JSON.stringify(add));
            fixture.d1.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
            const stale = await readIndex(fixture.context, { count: -1, includeSubdirFiles: true });
            assert.equal(stale.success, true);
            assert.deepEqual(stale.files.map(file => file.id), [oldId]);

            await assert.rejects(clearChatHistory(fixture.context), /index is not ready/);
            assert.equal(fixture.kv.metadata.has(oldId), true);
            assert.equal(fixture.kv.metadata.has(newId), true);
            assert.equal(fixture.kv.values.has(journalKey), true);
            assert.deepEqual(fixture.kv.deletes, []);
            assert.deepEqual(fixture.remoteDeletes, []);
            assert.equal(fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        } finally {
            fixture.d1.close();
        }
    });

    it('refuses a transient ready-index page failure instead of deleting stale KV history', async () => {
        const newId = '__chat_text__/new.txt';
        const oldId = '__chat_text__/old.txt';
        const newMetadata = chatMetadata('new.txt', 400);
        const oldMetadata = chatMetadata('old.txt', 300);
        const fixture = await createFixture([{ id: newId, metadata: newMetadata }]);
        try {
            fixture.kv.values.set(oldId, '');
            fixture.kv.metadata.set(oldId, oldMetadata);
            await saveChunkedIndex(fixture.context, {
                files: [{ id: oldId, metadata: oldMetadata }], totalCount: 1, lastUpdated: 300,
            });
            fixture.d1.failIndexPageQueries = true;
            const fallback = await readIndex(fixture.context, {
                directory: '__chat__', count: -1, includeSubdirFiles: true,
            });
            assert.equal(fallback.success, true);
            assert.deepEqual(fallback.files.map(file => file.id), [oldId]);

            await assert.rejects(
                clearChatHistory(fixture.context),
                /Dedicated index query failed.*fixture dedicated index page failure/,
            );

            assert.equal(fixture.kv.metadata.has(oldId), true);
            assert.equal(fixture.kv.values.has(oldId), true);
            assert.equal(fixture.kv.metadata.has(newId), true);
            assert.deepEqual(fixture.kv.deletes, []);
            assert.deepEqual(fixture.remoteDeletes, []);
            assert.equal(
                fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                1,
            );
        } finally {
            fixture.d1.close();
        }
    });

    it('preserves a concurrent text record whose metadata is written before its index update', async () => {
        const oldId = '__chat_text__/existing.txt';
        const concurrentId = '__chat_text__/concurrent.txt';
        const fixture = await createFixture([
            { id: oldId, metadata: chatMetadata('existing.txt', 300) },
        ]);
        fixture.d1.afterHistoryPageHook = async () => {
            fixture.kv.values.set(concurrentId, '');
            fixture.kv.metadata.set(concurrentId, chatMetadata('concurrent.txt', Date.now()));
        };

        try {
            const result = await clearChatHistory(fixture.context);

            assert.deepEqual(result.deletedIds, [oldId]);
            assert.deepEqual(result.failedIds, []);
            assert.deepEqual(result.retainedIds, [concurrentId]);
            assert.equal(fixture.kv.metadata.has(oldId), false);
            assert.equal(fixture.kv.metadata.has(concurrentId), true);
            assert.equal(fixture.kv.values.has(concurrentId), true);
            assert.equal(
                fixture.d1.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(concurrentId),
                undefined,
            );
        } finally {
            fixture.d1.close();
        }
    });

    for (const [scenario, cursor] of [['missing cursor', undefined], ['repeated cursor', 'same-page']]) {
        it(`does not clear a partial chat key listing (${scenario})`, async () => {
            const textId = '__chat_text__/retained.txt';
            const fixture = await createFixture([{ id: textId, metadata: chatMetadata('retained.txt', 300) }]);
            const list = fixture.kv.list.bind(fixture.kv);
            let pages = 0;
            fixture.kv.list = options => {
                if (options.prefix !== '__chat_text__/') return list(options);
                assert.ok(++pages <= 2, 'pagination must stop when it cannot advance');
                return { keys: [{ name: textId }], cursor, list_complete: false };
            };
            try {
                await assert.rejects(clearChatHistory(fixture.context), /Incomplete chat key listing/);
                assert.equal(pages, cursor ? 2 : 1);
                assert.deepEqual(fixture.kv.deletes, []);
                assert.equal(fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
            } finally {
                fixture.d1.close();
            }
        });
    }

    it('aborts candidate metadata failures before deleting any history or remote objects', async () => {
        const textId = '__chat_text__/read-retained.txt';
        const fileId = '__chat__/read-retained.png';
        const strayId = '__chat_text__/read-failing-stray.txt';
        const fixture = await createFixture([
            { id: textId, metadata: chatMetadata('read-retained.txt', 300) },
            { id: fileId, metadata: chatMetadata('read-retained.png', 301, {
                MessageType: 'file', Channel: 'CloudflareR2', ChannelName: 'R2_fixture',
            }) },
        ]);
        fixture.kv.values.set(strayId, 'legacy');
        const originalRead = fixture.kv.getWithMetadata.bind(fixture.kv);
        fixture.kv.getWithMetadata = key => {
            if (key === strayId) throw new Error('fixture candidate metadata read failure');
            return originalRead(key);
        };

        try {
            await assert.rejects(clearChatHistory(fixture.context), /candidate metadata read failure/);
            assert.deepEqual(fixture.remoteDeletes, []);
            assert.deepEqual(fixture.kv.deletes, []);
            assert.equal(fixture.kv.metadata.has(textId), true);
            assert.equal(fixture.kv.metadata.has(fileId), true);
            assert.equal(fixture.kv.values.has(strayId), true);
            assert.equal(fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 2);
        } finally {
            fixture.d1.close();
        }
    });

    it('keeps valid listing metadata when a bulk read temporarily misses an unindexed message', async () => {
        const oldId = '__chat_text__/listing-old.txt';
        const liveId = '__chat_text__/listing-live.txt';
        const fixture = await createFixture([
            { id: oldId, metadata: chatMetadata('listing-old.txt', 300) },
        ]);
        fixture.kv.values.set(liveId, '');
        fixture.kv.metadata.set(liveId, chatMetadata('listing-live.txt', 400));
        const originalRead = fixture.kv.getWithMetadata.bind(fixture.kv);
        fixture.kv.getWithMetadata = key => key === liveId
            ? Promise.resolve({ value: null, metadata: null })
            : originalRead(key);

        try {
            const result = await clearChatHistory(fixture.context);
            assert.deepEqual(result.deletedIds, [oldId]);
            assert.deepEqual(result.failedIds, []);
            assert.deepEqual(result.retainedIds, [liveId]);
            assert.equal(fixture.kv.values.has(liveId), true);
            assert.equal(fixture.kv.metadata.has(liveId), true);
            assert.equal(fixture.kv.deletes.includes(liveId), false);
        } finally {
            fixture.d1.close();
        }
    });

    it('does not extend the cleanup snapshot with keys created after deletion starts', async () => {
        const oldId = '__chat_text__/snapshot-old.txt';
        const legacyId = '__chat_text__/snapshot-legacy.txt';
        const lateId = '__chat_text__/after-snapshot.txt';
        const fixture = await createFixture([
            { id: oldId, metadata: chatMetadata('snapshot-old.txt', 300) },
        ]);
        fixture.kv.values.set(legacyId, 'legacy');
        const originalDelete = fixture.kv.delete.bind(fixture.kv);
        fixture.kv.delete = async key => {
            await originalDelete(key);
            if (key === oldId) fixture.kv.values.set(lateId, 'new value outside the snapshot');
        };

        try {
            const result = await clearChatHistory(fixture.context);
            assert.deepEqual(result.deletedIds, [oldId]);
            assert.deepEqual(result.failedIds, []);
            assert.equal(fixture.kv.values.has(oldId), false);
            assert.equal(fixture.kv.values.has(legacyId), false);
            assert.equal(fixture.kv.values.has(lateId), true);
            assert.equal(fixture.kv.deletes.includes(lateId), false);
        } finally {
            fixture.d1.close();
        }
    });

    it('clears 205 text records from primary D1 within the shared invocation budget', async () => {
        const records = Array.from({ length: 205 }, (_, index) => ({
            id: `__chat_text__/d1-${String(index).padStart(3, '0')}.txt`,
            metadata: chatMetadata(`d1-${index}.txt`, 1_000 + index),
        }));
        const fixture = await createFixture(records);
        const primary = new TestD1();
        primary.raw.exec(fs.readFileSync(new URL('../database/init.sql', import.meta.url), 'utf8'));
        const insert = primary.raw.prepare('INSERT INTO files (id, value, metadata) VALUES (?, ?, ?)');
        for (const record of records) insert.run(record.id, '', JSON.stringify(record.metadata));
        const env = { img_index: fixture.d1, img_d1: primary };
        fixture.d1.apiCalls = 0;
        fixture.d1.apiCallLimit = 50;
        primary.apiCalls = 0;
        primary.apiCallLimit = 50;
        try {
            const result = await clearChatHistory({ ...fixture.context, env });
            assert.equal(result.deletedIds.length, records.length);
            assert.deepEqual(result.failedIds, []);
            assert.equal(primary.raw.prepare("SELECT COUNT(*) AS count FROM files WHERE id LIKE '__chat_text__/%'")
                .get().count, 0);
            assert.equal(fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
            assert.ok(fixture.d1.apiCalls + primary.apiCalls <= 45);
            assert.ok(primary.batchSizes.some(size => size === 3));
        } finally {
            fixture.d1.close();
            primary.close();
        }
    });

    it('splits a large batch_remove into D1 batches of at most 100 statements', async () => {
        const records = Array.from({ length: 205 }, (_, index) => ({
            id: `__chat_text__/large-${String(index).padStart(3, '0')}.txt`,
            metadata: chatMetadata(`large-${index}.txt`, 1_000 + index),
        }));
        const fixture = await createFixture(records);

        try {
            const result = await clearChatHistory(fixture.context);

            assert.equal(result.deletedIds.length, records.length);
            assert.deepEqual(result.failedIds, []);
            assert.equal(fixture.kv.metadata.size, 0);
            assert.equal(
                fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                0,
            );
            assert.ok(fixture.d1.batchSizes.length >= 3);
            assert.ok(
                fixture.d1.batchSizes.every(size => size <= 100),
                `Observed D1 batch sizes: ${fixture.d1.batchSizes.join(', ')}`,
            );
        } finally {
            fixture.d1.close();
        }
    });

    it('drains a large journal across clear retries without exhausting one invocation or deleting early', async function() {
        this.timeout(10_000);
        const textId = '__chat_text__/retained-during-drain.txt';
        const fixture = await createFixture([
            { id: textId, metadata: chatMetadata('retained-during-drain.txt', 1_000) },
        ]);
        const journal = createIndexOperation('batch_add', {
            files: Array.from({ length: 3_000 }, (_, index) => ({
                fileId: `outside-chat/drain-${index}.txt`,
                metadata: {
                    FileName: `drain-${index}.txt`,
                    Directory: 'outside-chat/',
                    FileType: 'text/plain',
                    TimeStamp: 2_000 + index,
                },
            })),
        }, 'large-journal-before-clear', 900);
        const journalKey = `${operationPrefix}${journal.id}`;
        const strayId = '__chat_text__/also-retained-during-drain.txt';
        fixture.kv.values.set(journalKey, JSON.stringify(journal));
        fixture.kv.values.set(strayId, 'stray');
        fixture.d1.apiCalls = 0;
        fixture.d1.apiCallLimit = 50;

        try {
            await assert.rejects(clearChatHistory(fixture.context), /another request.*D1 query budget/);
            assert.ok(fixture.d1.apiCalls <= 45);
            assert.equal(fixture.kv.metadata.has(textId), true);
            assert.equal(fixture.kv.values.has(strayId), true);
            assert.equal(fixture.kv.values.has(journalKey), true);
            assert.equal(fixture.d1.raw.prepare('SELECT ready FROM index_state').get().ready, 1);

            let cleared = false;
            for (let request = 0; request < 10; request++) {
                fixture.d1.apiCalls = 0;
                try {
                    const result = await clearChatHistory(fixture.context);
                    assert.deepEqual(result.deletedIds, [textId]);
                    assert.deepEqual(result.failedIds, []);
                    cleared = true;
                } catch (error) {
                    assert.match(error.message, /another request.*D1 query budget/);
                    assert.equal(fixture.kv.metadata.has(textId), true);
                    assert.equal(fixture.kv.values.has(strayId), true);
                }
                assert.ok(fixture.d1.apiCalls <= 45);
                if (cleared) break;
            }
            assert.equal(cleared, true);
            assert.equal(fixture.kv.values.has(journalKey), false);
            assert.equal(fixture.kv.values.has(strayId), false);
            assert.equal(fixture.kv.metadata.has(textId), false);
            assert.equal(fixture.d1.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(textId), undefined);
        } finally {
            fixture.d1.close();
        }
    });

    it('does not let a delayed pre-clear add journal resurrect cleared chat records', async () => {
        const records = Array.from({ length: 205 }, (_, index) => ({
            id: `__chat_text__/replay-${String(index).padStart(3, '0')}.txt`,
            metadata: chatMetadata(`replay-${index}.txt`, 2_000 + index),
        }));
        const fixture = await createFixture(records);
        const strayTextId = '__chat_text__/delayed-stray.txt';
        const delayedAdd = createIndexOperation('batch_add', {
            files: records.map(record => ({
                fileId: record.id,
                metadata: record.metadata,
            })),
        }, 'delayed-pre-clear-add', 1_000);
        const delayedAddKey = `${operationPrefix}${delayedAdd.id}`;
        fixture.kv.values.set(delayedAddKey, JSON.stringify(delayedAdd));
        fixture.kv.values.set(strayTextId, 'stray value without an index row');

        try {
            const result = await clearChatHistory(fixture.context);

            assert.equal(result.deletedIds.length, records.length);
            assert.deepEqual(result.failedIds, []);
            assert.equal(fixture.kv.metadata.size, 0);
            assert.equal(fixture.kv.values.has(delayedAddKey), false);
            assert.equal(fixture.kv.values.has(strayTextId), false);
            assert.equal(
                fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                0,
            );

            // Simulate KV cleanup losing the delete acknowledgement. The
            // split add receipts must still prevent a later Cron replay.
            fixture.kv.values.set(delayedAddKey, JSON.stringify(delayedAdd));
            const replay = await flushPendingOperations(fixture.context, 500, {
                includeLegacyOperations: true,
            });
            assert.equal(replay.success, true);
            assert.equal(replay.processed, 1);
            assert.equal(replay.applied, 0);
            assert.equal(fixture.kv.values.has(delayedAddKey), false);
            assert.equal(fixture.kv.values.has(strayTextId), false);
            assert.equal(
                fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                0,
            );

            const reconciliation = await reconcileIndexMetadata(fixture.context, {
                restart: true,
                maxPages: 10,
                pageSize: 200,
            });
            assert.equal(reconciliation.success, true);
            assert.equal(
                fixture.d1.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                0,
            );
            assert.equal(fixture.kv.values.has(strayTextId), false);
        } finally {
            fixture.d1.close();
        }
    });
});

describe('chat clear failure response', () => {
    it('reports a paused dedicated index as a retryable error instead of a bare 500', async () => {
        const response = buildChatClearFailureResponse(Object.assign(
            new Error('Dedicated index is not ready'),
            { code: 'DEDICATED_INDEX_NOT_READY' },
        ));

        assert.equal(response.status, 503);
        const body = await response.json();
        assert.equal(body.success, false);
        assert.equal(body.code, 'DEDICATED_INDEX_NOT_READY');
        assert.match(body.error, /索引尚未就绪/);
        assert.ok(body.requestId);
    });

    it('reports an exhausted D1 query budget as retryable', async () => {
        const response = buildChatClearFailureResponse(Object.assign(
            new Error('D1 invocation query budget exhausted'),
            { code: 'D1_QUERY_BUDGET_EXHAUSTED' },
        ));

        assert.equal(response.status, 429);
        const body = await response.json();
        assert.match(body.error, /再次点击清空/);
    });

    it('keeps an unexpected failure readable', async () => {
        const response = buildChatClearFailureResponse(new Error('boom'));

        assert.equal(response.status, 500);
        const body = await response.json();
        assert.equal(body.code, 'CHAT_CLEAR_FAILED');
        assert.doesNotMatch(body.error, /Internal Server Error/);
    });
});

