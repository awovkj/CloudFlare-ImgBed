import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
    applyIndexOperation,
    applyIndexOperations,
    applyIndexOperationsWithReceipts,
    applyOperationToMap,
    buildIndexOperationBatchStatements,
    extractIndexRow,
    getIndexDb,
    getIndexMutationRevision,
    getSqlIndexMeta,
    isIndexReady,
    markIndexReady,
    markIndexNotReady,
    prepareIndexUpsert,
    pruneAppliedIndexOperationReceipts,
    putIndexRows,
    replaceIndexRows,
    upsertIndexRow,
    upsertIndexRows,
} from '../functions/utils/indexSql.js';
import {
    queryDirectoryTree,
    queryIndex,
    queryIndexInfo,
    queryRandomIndexCandidate,
    queryIndexStats,
    queryIndexStorageStats,
    queryTagSuggestions,
} from '../functions/utils/indexQuery.js';
import {
    queryMusicIndexPage,
    queryVideoIndexPage,
} from '../functions/utils/mediaIndexQuery.js';
import {
    addFileToIndex,
    deleteAllOperations,
    mergeOperationsToIndex,
    readIndex,
    rebuildIndex,
    reconcileIndexMetadata,
    removeFileFromIndex,
    runIndexMaintenance,
} from '../functions/utils/indexManager.js';
import {
    appendPendingOperations,
    createIndexOperation,
    flushPendingOperations,
} from '../functions/utils/indexPending.js';
import { finalizeTelegramUpload } from '../functions/upload/index.js';
import { withD1QueryBudget } from '../functions/utils/d1QueryBudget.js';

const schema = fs.readFileSync(new URL('../database/index.sql', import.meta.url), 'utf8');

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
        return {
            success: true,
            results: this.db.raw.prepare(this.sql).all(...this.params),
        };
    }

    first() {
        this.db.recordApiCall();
        return this.db.raw.prepare(this.sql).get(...this.params) ?? null;
    }

    run() {
        this.db.recordApiCall();
        const result = this.db.raw.prepare(this.sql).run(...this.params);
        return { success: true, meta: result };
    }
}

class TestD1 {
    constructor(initialSchema = schema) {
        this.raw = new DatabaseSync(':memory:');
        if (initialSchema) this.raw.exec(initialSchema);
        this.preparedSql = [];
        this.apiCalls = 0;
        this.apiCallLimit = Infinity;
        this.inBatch = false;
    }

    recordApiCall() {
        if (this.inBatch) return;
        if (++this.apiCalls > this.apiCallLimit) throw new Error('D1 Free exceeded 50 API queries');
    }

    prepare(sql) {
        this.preparedSql.push(sql);
        return new TestStatement(this, sql);
    }

    async batch(statements) {
        this.recordApiCall();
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
    constructor(entries = []) {
        this.values = new Map();
        this.metadata = new Map();
        for (const [name, value, metadataValue] of entries) {
            this.values.set(name, value);
            if (metadataValue) this.metadata.set(name, metadataValue);
        }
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
        this.values.set(name, value);
        if (options.metadata) this.metadata.set(name, options.metadata);
    }

    async delete(name) {
        this.values.delete(name);
        this.metadata.delete(name);
    }

    async list(options = {}) {
        if (this.listHook) await this.listHook(options);
        const start = Number(options.cursor) || 0;
        const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
        const names = [...this.values.keys()].filter(name =>
            name.startsWith(options.prefix || '')).sort();
        const page = names.slice(start, start + limit);
        const next = start + page.length;
        const response = {
            keys: page.map(name => ({
                name,
                ...(this.metadata.has(name) ? { metadata: this.metadata.get(name) } : {}),
            })),
            cursor: next < names.length ? String(next) : null,
            list_complete: next >= names.length,
        };
        if (this.afterListHook) await this.afterListHook(options, response);
        return response;
    }
}

function metadata(overrides = {}) {
    return {
        FileName: 'file.bin',
        Directory: '',
        FileType: 'application/octet-stream',
        FileSize: '1.25',
        FileSizeBytes: 1310720,
        Channel: 'CloudflareR2',
        ChannelName: 'R2_env',
        ListType: '',
        Label: 'everyone',
        Tags: [],
        Width: 100,
        Height: 50,
        TimeStamp: 100,
        ...overrides,
    };
}

function assertAggregateConsistency(db) {
    const expectedTotals = db.raw.prepare(`
        SELECT COUNT(*) AS file_count,
               COALESCE(SUM(file_size_mb), 0) AS total_size_mb
        FROM file_index
    `).get();
    const actualTotals = db.raw.prepare(`
        SELECT total_count, total_size_mb, revision
        FROM index_totals
        WHERE id = 'file_index'
    `).get();
    assert.equal(actualTotals.total_count, expectedTotals.file_count);
    assert.equal(
        Math.round(actualTotals.total_size_mb * 1_000_000),
        Math.round(expectedTotals.total_size_mb * 1_000_000),
    );
    assert.equal(actualTotals.revision > 0, true);

    const assertGroups = (aggregateSql, expectedSql, columns) => {
        const aggregate = new Map(
            db.raw.prepare(aggregateSql).all()
                .map(row => [columns.map(column => row[column]).join('\0'), row]),
        );
        const expected = new Map(
            db.raw.prepare(expectedSql).all()
                .map(row => [columns.map(column => row[column]).join('\0'), row]),
        );
        assert.equal(aggregate.size, expected.size);
        for (const [key, expectedRow] of expected) {
            const aggregateRow = aggregate.get(key);
            assert.ok(aggregateRow, `Missing aggregate row ${key}`);
            assert.equal(aggregateRow.file_count, expectedRow.file_count);
            if ('total_size_mb' in expectedRow) {
                assert.equal(
                    Math.round(aggregateRow.total_size_mb * 1_000_000),
                    Math.round(expectedRow.total_size_mb * 1_000_000),
                );
            }
        }
    };

    assertGroups(
        `SELECT dir, file_count, total_size_mb
         FROM index_directory_stats
         WHERE file_count > 0`,
        `SELECT dir, COUNT(*) AS file_count,
                COALESCE(SUM(file_size_mb), 0) AS total_size_mb
         FROM file_index
         GROUP BY dir`,
        ['dir'],
    );
    assertGroups(
        `SELECT dir, access_key, file_count
         FROM index_directory_access_stats
         WHERE file_count > 0`,
        `SELECT dir,
                CASE
                    WHEN list_type = 'Block' OR
                         (label = 'adult' AND list_type <> 'White')
                    THEN 'blocked'
                    ELSE 'normal'
                END AS access_key,
                COUNT(*) AS file_count
         FROM file_index
         GROUP BY dir,
                  CASE
                      WHEN list_type = 'Block' OR
                           (label = 'adult' AND list_type <> 'White')
                      THEN 'blocked'
                      ELSE 'normal'
                  END`,
        ['dir', 'access_key'],
    );
    assertGroups(
        `SELECT extension, file_count, total_size_mb
         FROM index_extension_stats
         WHERE file_count > 0`,
        `SELECT extension, COUNT(*) AS file_count,
                COALESCE(SUM(file_size_mb), 0) AS total_size_mb
         FROM file_index
         GROUP BY extension`,
        ['extension'],
    );
    assertGroups(
        `SELECT channel, channel_name, file_count, total_size_mb
         FROM index_channel_stats
         WHERE file_count > 0`,
        `SELECT channel, channel_name, COUNT(*) AS file_count,
                COALESCE(SUM(file_size_mb), 0) AS total_size_mb
         FROM file_index
         GROUP BY channel, channel_name`,
        ['channel', 'channel_name'],
    );
    assertGroups(
        `SELECT list_type, label, file_count
         FROM index_list_type_stats
         WHERE file_count > 0`,
        `SELECT list_type, label, COUNT(*) AS file_count
         FROM file_index
         GROUP BY list_type, label`,
        ['list_type', 'label'],
    );
}

describe('dedicated D1 index helpers', () => {
    let db;
    let context;

    beforeEach(async () => {
        db = new TestD1();
        context = { env: { img_index: db } };

        await putIndexRows(db, [
            {
                id: 'a/photo.JPG',
                metadata: metadata({
                    FileName: 'photo.JPG',
                    Directory: 'a/',
                    FileType: 'image/jpeg',
                    Tags: ['Photo', 'Red'],
                    TimeStamp: 300,
                }),
            },
            {
                id: 'a/notes.txt',
                metadata: metadata({
                    FileName: 'notes.txt',
                    Directory: 'a/',
                    FileType: 'text/plain',
                    ListType: 'Block',
                    Label: 'adult',
                    Tags: ['private'],
                    Width: 100,
                    Height: 100,
                    TimeStamp: 200,
                }),
            },
            {
                id: 'a/sub/video.mp4',
                metadata: metadata({
                    FileName: 'video.mp4',
                    Directory: 'a/sub/',
                    FileType: 'video/mp4',
                    Label: 'teen',
                    TimeStamp: 400,
                }),
            },
            {
                id: 'ab/outside.png',
                metadata: metadata({
                    FileName: 'outside.png',
                    Directory: 'ab/',
                    FileType: 'image/png',
                    TimeStamp: 500,
                }),
            },
            {
                id: 'root.png',
                metadata: metadata({
                    FileName: 'percent%_root.png',
                    Directory: '',
                    FileType: 'image/png',
                    Tags: ['photo'],
                    TimeStamp: 100,
                }),
            },
        ]);
        await markIndexReady(db, {
            totalCount: 5,
            lastUpdated: 1234,
            sourceUpdated: 1200,
        });
    });

    afterEach(() => {
        db.close();
    });

    it('never serves a partially migrated table without the ready marker', async () => {
        db.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
        assert.equal(await isIndexReady(db), false);
        assert.equal(await queryIndex(context, {}), null);
        assert.equal(await queryDirectoryTree(context), null);
    });

    it('reports D1 storage statistics without reading the retired KV bucket snapshot', async () => {
        const kvReads = [];
        context.env.img_url = {
            async get(key) {
                kvReads.push(key);
                return null;
            },
        };

        const stats = await queryIndexStorageStats(context);
        assert.equal(stats.success, true);
        assert.equal(stats.source, 'd1');
        assert.equal(stats.isChunked, false);
        assert.equal(stats.totalCount, 5);
        assert.equal(stats.metadata.lastUpdated, 1234);
        assert.deepEqual(kvReads, []);
    });

    it('pauses D1 before scanning and replays a mutation that missed the rebuild snapshot', async () => {
        const kv = new TestKv([
            ['snapshot.jpg', 'stored', metadata({
                FileName: 'snapshot.jpg',
                TimeStamp: 900,
            })],
        ]);
        const tasks = [];
        const rebuildContext = {
            env: {
                img_index: db,
                img_url: kv,
            },
            waitUntil(promise) {
                tasks.push(Promise.resolve(promise));
            },
        };

        let injected = false;
        kv.afterListHook = async options => {
            if (injected || options.prefix) return;
            injected = true;
            kv.afterListHook = null;
            assert.equal(await isIndexReady(db), false);
            kv.values.set('concurrent.jpg', 'stored');
            kv.metadata.set('concurrent.jpg', metadata({
                FileName: 'concurrent.jpg',
                TimeStamp: 901,
            }));
            const result = await addFileToIndex(
                rebuildContext,
                'concurrent.jpg',
                kv.metadata.get('concurrent.jpg')
            );
            assert.equal(result.success, true);
        };

        const rebuilt = await rebuildIndex(rebuildContext);
        await Promise.all(tasks);

        assert.equal(rebuilt.success, true, rebuilt.error);
        assert.equal(await isIndexReady(db), true);
        const result = await queryIndex(rebuildContext, {
            count: 50,
            includeSubdirFiles: true,
        });
        assert.deepEqual(
            result.files.map(file => file.id),
            ['concurrent.jpg', 'snapshot.jpg']
        );
    });

    it('keeps a published rebuild ready when its journal drain needs later free-budget invocations', async function() {
        this.timeout(10_000);
        const snapshot = metadata({ FileName: 'snapshot.bin', TimeStamp: 1_000 });
        const kv = new TestKv([['snapshot.bin', 'stored', snapshot]]);
        const pendingFiles = Array.from({ length: 3_000 }, (_, index) => ({
            fileId: `after-snapshot/${index}.bin`,
            metadata: metadata({ FileName: `${index}.bin`, Directory: 'after-snapshot/', TimeStamp: 2_000 + index }),
        }));
        const journal = createIndexOperation('batch_add', { files: pendingFiles }, 'rebuild-large-journal', 1_500);
        const journalKey = `manage@index@operation_${journal.id}`;
        kv.afterListHook = async options => {
            if (options.prefix) return;
            kv.afterListHook = null;
            for (const file of pendingFiles) {
                kv.values.set(file.fileId, 'stored');
                kv.metadata.set(file.fileId, file.metadata);
            }
            kv.values.set(journalKey, JSON.stringify(journal));
        };
        const rebuildContext = { env: { img_index: db, img_url: kv } };
        db.apiCalls = 0;
        db.apiCallLimit = 50;

        const rebuilt = await rebuildIndex(rebuildContext);
        assert.equal(rebuilt.success, true, rebuilt.error);
        assert.equal(rebuilt.pendingDrainDeferred, true);
        assert.ok(db.apiCalls <= 45);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 1);
        assert.equal(kv.values.has(journalKey), true);

        for (let invocation = 0; invocation < 10 && kv.values.has(journalKey); invocation++) {
            db.apiCalls = 0;
            const result = await runIndexMaintenance(rebuildContext, { includeLegacyOperations: true });
            assert.equal(result.success, true, result.error);
            assert.ok(db.apiCalls <= 45);
            assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 1);
        }
        assert.equal(kv.values.has(journalKey), false);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 3_001);
    });

    it('retries a transient journal read after publishing a rebuild without closing the complete index', async () => {
        const snapshot = metadata({ FileName: 'snapshot.bin', TimeStamp: 1_000 });
        const late = metadata({ FileName: 'late.bin', TimeStamp: 2_000 });
        const kv = new TestKv([['snapshot.bin', 'stored', snapshot]]);
        const journal = createIndexOperation('add', { fileId: 'late.bin', metadata: late },
            'rebuild-transient-journal', 1_500);
        const journalKey = `manage@index@operation_${journal.id}`;
        kv.afterListHook = async (options, page) => {
            if (options.prefix || !page.list_complete) return;
            kv.afterListHook = null;
            kv.values.set('late.bin', 'stored');
            kv.metadata.set('late.bin', late);
            kv.values.set(journalKey, JSON.stringify(journal));
        };
        const originalGet = kv.get.bind(kv);
        kv.get = async key => {
            if (key === 'manage@index@pending') throw new Error('Transient journal read failure');
            return originalGet(key);
        };
        const rebuildContext = { env: { img_index: db, img_url: kv } };

        const rebuilt = await rebuildIndex(rebuildContext);
        assert.equal(rebuilt.success, true, rebuilt.error);
        assert.equal(rebuilt.rebuildPending, false);
        assert.equal(rebuilt.pendingDrainDeferred, true);
        assert.equal(rebuilt.pendingDrainComplete, false);
        assert.match(rebuilt.pendingDrainError, /Transient journal read failure/);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 1);
        assert.equal(db.raw.prepare('SELECT phase FROM index_worker_rebuild_state').get().phase, 'complete');
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        assert.equal(kv.values.has(journalKey), true);

        kv.get = originalGet;
        const retried = await runIndexMaintenance(rebuildContext, { includeLegacyOperations: true });
        assert.equal(retried.success, true, retried.error);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 1);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 2);
        assert.equal(kv.values.has(journalKey), false);
        assertAggregateConsistency(db);
    });

    it('resumes a 50,000-file management rebuild through hourly invocations without clearing progress', async function() {
        // The wall time sums more than a hundred simulated invocations; each
        // invocation's D1 budget is asserted below, independently of CPU time.
        this.timeout(180_000);
        const entries = Array.from({ length: 50_000 }, (_, index) => {
            const id = `bulk/${String(index).padStart(5, '0')}.png`;
            return [id, 'stored', metadata({ FileName: id, Directory: 'bulk/', TimeStamp: 10_000 + index })];
        });
        const kv = new TestKv(entries);
        // Native KV does not sort the complete namespace inside the Worker
        // for every cursor page. Cache this fixture's stable key ordering.
        let sourceNames = [];
        let sourceSize = -1;
        const listByPrefix = kv.list.bind(kv);
        kv.list = async (options = {}) => {
            if (options.prefix) return listByPrefix(options);
            if (sourceSize !== kv.values.size) {
                sourceNames = [...kv.values.keys()].sort();
                sourceSize = kv.values.size;
            }
            const start = Number(options.cursor) || 0;
            const limit = Number(options.limit) || 1_000;
            const names = sourceNames.slice(start, start + limit);
            const next = start + names.length;
            return {
                keys: names.map(name => ({ name, metadata: kv.metadata.get(name) })),
                cursor: next < sourceNames.length ? String(next) : null,
                list_complete: next >= sourceNames.length,
            };
        };
        kv.getWithMetadata = async keys => Array.isArray(keys)
            ? new Map(keys.map(key => [key, {
                value: kv.values.get(key) ?? null,
                metadata: kv.metadata.get(key) ?? null,
            }]))
            : { value: kv.values.get(keys) ?? null, metadata: kv.metadata.get(keys) ?? null };
        const rebuildContext = { env: { img_index: db, img_url: kv } };
        const previousRevision = db.raw.prepare('SELECT revision FROM index_totals').get().revision;
        db.raw.prepare('INSERT INTO index_applied_ops VALUES (?, ?)').run('pre-rebuild-receipt', Date.now());
        db.apiCalls = 0;
        db.apiCallLimit = 50;

        const first = await rebuildIndex(rebuildContext);
        assert.equal(first.success, true, first.error);
        assert.equal(first.rebuildPending, true);
        assert.ok(first.indexedCount > 0 && first.indexedCount < entries.length);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 0);
        assert.ok(db.apiCalls <= 45);
        const jobId = first.rebuild.jobId;
        const initialVersion = db.raw.prepare('SELECT version FROM index_worker_rebuild_state').get().version;
        const heldOperation = createIndexOperation('remove', { fileId: 'removed-during-rebuild.png' },
            'held-during-worker-rebuild', Date.now());
        const heldKey = `manage@index@operation_${heldOperation.id}`;
        kv.values.set(heldKey, JSON.stringify(heldOperation));

        const merge = await mergeOperationsToIndex(rebuildContext, { includeLegacyOperations: true });
        assert.equal(merge.rebuildPending, true);
        const cleanup = await deleteAllOperations(rebuildContext);
        assert.equal(cleanup.success, false);
        assert.equal(kv.values.has(heldKey), true);

        db.apiCalls = 0;
        const quietTick = await runIndexMaintenance(rebuildContext);
        assert.equal(quietTick.rebuildPending, true);
        assert.equal(db.raw.prepare('SELECT version FROM index_worker_rebuild_state').get().version, initialVersion);
        assert.ok(db.apiCalls <= 45);

        db.apiCalls = 0;
        const second = await rebuildIndex(rebuildContext);
        assert.equal(second.rebuild.jobId, jobId);
        assert.ok(second.indexedCount > first.indexedCount);
        assert.equal(second.rebuild.deletedCount, first.rebuild.deletedCount);
        assert.ok(db.apiCalls <= 45);

        let completed = false;
        for (let invocation = 0; invocation < 150; invocation++) {
            db.apiCalls = 0;
            const result = await runIndexMaintenance(rebuildContext, { includeLegacyOperations: true });
            assert.equal(result.success, true, result.error);
            assert.ok(db.apiCalls <= 45, `Invocation used ${db.apiCalls} D1 API queries`);
            assert.equal(result.rebuild.jobId, jobId);
            if (!result.rebuildPending) {
                completed = true;
                break;
            }
            assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 0);
        }
        assert.equal(completed, true);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 1);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, entries.length);
        assert.equal(kv.values.has(heldKey), false);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops WHERE operation_id = ?')
            .get('pre-rebuild-receipt').count, 1);
        assert.ok(db.raw.prepare('SELECT revision FROM index_totals').get().revision > previousRevision);
        assertAggregateConsistency(db);
    });

    it('keeps a paused dedicated index intact while explicitly rebuilding the KV fallback', async () => {
        const item = metadata({ FileName: 'fallback.png', TimeStamp: 500 });
        const kv = new TestKv([['fallback.png', 'stored', item]]);
        const rebuildContext = { env: { img_index: db, img_url: kv } };
        const initialCount = db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count;
        const result = await rebuildIndex(rebuildContext, null, { kvOnly: true });
        assert.equal(result.success, true, result.error);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 0);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, initialCount);
        assert.equal(JSON.parse(kv.values.get('manage@index@meta')).totalCount, 1);
        const fallback = await readIndex(rebuildContext, { count: -1, includeSubdirFiles: true });
        assert.deepEqual(fallback.files.map(file => file.id), ['fallback.png']);
    });

    it('rejects a management rebuild against an incompatible schema before changing readiness', async () => {
        db.raw.exec("UPDATE index_state SET schema_version = 1 WHERE id = 'file_index'");
        const result = await rebuildIndex({ env: { img_index: db, img_url: new TestKv() } });
        assert.equal(result.success, false);
        assert.match(result.error, /Initialize.*schema/);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 1);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM index_worker_rebuild_state').get().count, 0);
    });

    it('retains its import checkpoint when the metadata listing is malformed', async () => {
        const kv = new TestKv([['malformed.png', 'stored', metadata({ FileName: 'malformed.png' })]]);
        kv.afterListHook = (_options, page) => { page.keys = undefined; };
        const rebuildContext = { env: { img_index: db, img_url: kv } };
        const failed = await rebuildIndex(rebuildContext);
        assert.equal(failed.success, false);
        assert.equal(failed.rebuildPending, true);
        assert.match(failed.error, /Invalid metadata listing/);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 0);
        assert.equal(db.raw.prepare('SELECT phase FROM index_worker_rebuild_state').get().phase, 'import');

        kv.afterListHook = null;
        const resumed = await rebuildIndex(rebuildContext);
        assert.equal(resumed.success, true, resumed.error);
        assert.equal(resumed.rebuild.jobId, failed.rebuild.jobId);
        assert.equal(resumed.rebuildPending, false);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
    });

    it('rolls back a failed rebuild page and resumes its durable cursor on the next request', async function() {
        this.timeout(20_000);
        const entries = Array.from({ length: 1_000 }, (_, index) => {
            const id = `resume/${String(index).padStart(4, '0')}.bin`;
            return [id, 'stored', metadata({ FileName: id, Directory: 'resume/', TimeStamp: 10_000 + index })];
        });
        const rebuildContext = { env: { img_index: db, img_url: new TestKv(entries) } };
        const first = await rebuildIndex(rebuildContext);
        const checkpoint = db.raw.prepare('SELECT * FROM index_worker_rebuild_state').get();
        const count = db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count;
        const originalBatch = db.batch.bind(db);
        let failed = false;
        db.batch = async statements => {
            if (!failed && statements.some(statement => /INSERT INTO file_index/.test(statement.sql))) {
                failed = true;
                return originalBatch([...statements, db.prepare('INSERT INTO missing_rebuild_table VALUES (1)')]);
            }
            return originalBatch(statements);
        };

        const interrupted = await rebuildIndex(rebuildContext);
        assert.equal(interrupted.success, false);
        assert.equal(interrupted.rebuildPending, true);
        assert.match(interrupted.error, /missing_rebuild_table/);
        assert.deepEqual(db.raw.prepare('SELECT * FROM index_worker_rebuild_state').get(), checkpoint);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, count);
        assert.equal(db.raw.prepare('SELECT ready FROM index_state').get().ready, 0);

        const resumed = await rebuildIndex(rebuildContext);
        assert.equal(resumed.success, true, resumed.error);
        assert.equal(resumed.rebuild.jobId, first.rebuild.jobId);
        assert.ok(resumed.indexedCount > first.indexedCount);
        assert.equal(resumed.rebuild.deletedCount, first.rebuild.deletedCount);
    });

    it('rejects a stale rebuild page after another invocation advanced the same checkpoint', async function() {
        this.timeout(10_000);
        const entries = Array.from({ length: 1_000 }, (_, index) => {
            const id = `concurrent/${String(index).padStart(4, '0')}.bin`;
            return [id, 'stored', metadata({ FileName: id, Directory: 'concurrent/', TimeStamp: 10_000 + index })];
        });
        const kv = new TestKv(entries);
        const rebuildContext = { env: { img_index: db, img_url: kv } };
        const first = await rebuildIndex(rebuildContext);
        const state = db.raw.prepare('SELECT * FROM index_worker_rebuild_state').get();
        const target = entries[Number(state.source_cursor)][0];
        const originalBatch = db.batch.bind(db);
        let advanced = false;
        db.batch = async statements => {
            if (!advanced && statements.some(statement => /INSERT INTO file_index/.test(statement.sql))) {
                advanced = true;
                kv.metadata.set(target, { ...kv.metadata.get(target), FileName: 'newer-metadata.bin' });
                const concurrent = await rebuildIndex(rebuildContext);
                assert.equal(concurrent.success, true, concurrent.error);
                assert.equal(concurrent.rebuild.jobId, first.rebuild.jobId);
                const result = await originalBatch(statements);
                assert.equal(db.raw.prepare('SELECT name FROM file_index WHERE id = ?').get(target).name,
                    'newer-metadata.bin');
                return result;
            }
            return originalBatch(statements);
        };
        const result = await rebuildIndex(rebuildContext);
        assert.equal(result.success, true, result.error);
        assert.equal(advanced, true);
        assert.equal(result.rebuildPending, false);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, entries.length);
        assertAggregateConsistency(db);
    });

    it('publishes a journaled mutation with a receipt and never replays it over a later delete', async () => {
        const kv = new TestKv();
        const originalPrepare = db.prepare.bind(db);
        let readyChecks = 0;
        db.prepare = sql => {
            const statement = originalPrepare(sql);
            if (!/SELECT ready, schema_version/.test(sql)) return statement;
            return {
                bind(...params) {
                    const bound = statement.bind(...params);
                    return {
                        first() {
                            readyChecks++;
                            if (readyChecks === 1) {
                                db.raw.exec(
                                    "UPDATE index_state SET ready = 0 WHERE id = 'file_index'"
                                );
                            } else if (readyChecks === 2) {
                                db.raw.exec(
                                    "UPDATE index_state SET ready = 1 WHERE id = 'file_index'"
                                );
                            }
                            return bound.first();
                        },
                    };
                },
            };
        };
        const migrationContext = {
            env: {
                img_index: db,
                img_url: kv,
            },
        };

        const result = await addFileToIndex(
            migrationContext,
            'late-upload.jpg',
            metadata({ FileName: 'late-upload.jpg', TimeStamp: 999 })
        );

        assert.equal(result.success, true);
        assert.equal(readyChecks, 2);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index WHERE id = ?')
                .get('late-upload.jpg').count,
            1
        );
        assert.ok(db.raw.prepare(
            'SELECT operation_id FROM index_applied_ops WHERE operation_id = ?',
        ).get(result.operationId));

        const removed = await removeFileFromIndex(migrationContext, 'late-upload.jpg');
        assert.equal(removed.success, true);
        const replay = await flushPendingOperations(migrationContext, 10, {
            includeLegacyOperations: true,
        });
        assert.equal(replay.success, true);
        assert.equal(replay.applied, 0);
        assert.equal(db.raw.prepare(
            'SELECT id FROM file_index WHERE id = ?',
        ).get('late-upload.jpg'), undefined);
    });

    it('preserves file sizes in both bytes and the legacy MB field', () => {
        const row = extractIndexRow('x.bin', metadata());
        assert.equal(row.size_bytes, 1310720);
        assert.equal(row.file_size_mb, 1.25);
    });

    it('returns the old list counts, directory boundary and requested page', async () => {
        const result = await queryIndex(context, {
            directory: 'a',
            includeSubdirFiles: false,
            start: 0,
            count: 50,
        });

        assert.equal(result.success, true);
        assert.equal(result.indexLastUpdated, 1234);
        assert.equal(result.totalCount, 3);
        assert.equal(result.directFileCount, 2);
        assert.deepEqual(result.directories, ['a/sub']);
        assert.deepEqual(result.files.map(file => file.id), ['a/photo.JPG', 'a/notes.txt']);
        assert.equal(result.files.every(file => file.indexMetadataOnly === true), true);
        assert.equal(result.files.some(file => file.id === 'ab/outside.png'), false);
    });

    it('can force a full-metadata query onto the existing KV fallback', async () => {
        assert.equal(await queryIndex(context, {
            requireFullMetadata: true,
        }), null);
    });

    it('hydrates D1-selected chat files in bounded KV metadata batches', async () => {
        const kv = new TestKv([
            ['manage@index@meta', JSON.stringify({
                lastUpdated: 100,
                storageVersion: 3,
                bucketIds: [1],
                bucketKeys: { 1: 'manage@index@bucket_1_vmigration' },
            })],
            ['migration-only.jpg', '', metadata({
                FileName: 'migration-only.jpg',
                Directory: 'chat/',
                MessageType: 'text',
                MessageText: 'stale snapshot row',
                TimeStamp: 999_999,
            })],
        ]);
        const rows = Array.from({ length: 12 }, (_, index) => {
            const fileId = `chat/history-${String(index).padStart(2, '0')}.txt`;
            const chatMetadata = metadata({
                FileName: `history-${index}.txt`,
                Directory: 'chat/',
                FileType: 'text/plain',
                MessageType: index === 11 ? 'text' : 'file',
                MessageText: `message-${index}`,
                UploadIP: `203.0.113.${index + 1}`,
                UploadAddress: `Shanghai-${index + 1}`,
                TimeStamp: 2_000 + index,
            });
            kv.values.set(fileId, '');
            kv.metadata.set(fileId, chatMetadata);
            return { id: fileId, metadata: chatMetadata };
        });
        await putIndexRows(db, rows);

        const metadataReads = [];
        let activeMetadataReads = 0;
        let maxActiveMetadataReads = 0;
        kv.getWithMetadata = async name => {
            metadataReads.push(name);
            activeMetadataReads++;
            maxActiveMetadataReads = Math.max(
                maxActiveMetadataReads,
                activeMetadataReads,
            );
            await new Promise(resolve => setTimeout(resolve, 1));
            activeMetadataReads--;
            if (Array.isArray(name)) {
                return new Map(name.map(key => [key, {
                    value: kv.values.get(key) ?? null,
                    metadata: kv.metadata.get(key) ?? null,
                }]));
            }
            return {
                value: kv.values.get(name) ?? null,
                metadata: kv.metadata.get(name) ?? null,
            };
        };

        const result = await readIndex({
            env: {
                img_index: db,
                img_url: kv,
            },
        }, {
            directory: 'chat',
            count: -1,
            includeSubdirFiles: true,
            requireFullMetadata: true,
        });

        assert.equal(result.success, true);
        assert.equal(result.returnedCount, 12);
        assert.equal(result.files[0].id, 'chat/history-11.txt');
        assert.equal(result.files[0].indexMetadataOnly, undefined);
        assert.equal(result.files[0].metadata.UploadIP, '203.0.113.12');
        assert.equal(result.files[0].metadata.UploadAddress, 'Shanghai-12');
        assert.equal(result.files.some(file => file.id === 'migration-only.jpg'), false);
        assert.equal(metadataReads.includes('manage@index@meta'), false);
        assert.equal(metadataReads.includes('migration-only.jpg'), false);
        assert.equal(metadataReads.length, 1);
        assert.equal(new Set(metadataReads[0]).size, 12);
        assert.equal(maxActiveMetadataReads, 1);
    });

    it('hydrates more than 100 D1 metadata records with one shared-budget API batch', async () => {
        const primary = new TestD1('CREATE TABLE files (id TEXT PRIMARY KEY, value TEXT, metadata TEXT)');
        const rows = Array.from({ length: 205 }, (_, index) => ({
            id: `main-d1/${String(index).padStart(3, '0')}.txt`,
            metadata: metadata({ FileName: `${index}.txt`, Directory: 'main-d1/',
                MessageText: `full message ${index}`, TimeStamp: 2_000 + index }),
        }));
        await putIndexRows(db, rows);
        const insert = primary.raw.prepare('INSERT INTO files VALUES (?, ?, ?)');
        for (const row of rows) insert.run(row.id, '', JSON.stringify(row.metadata));
        primary.apiCalls = 0;
        primary.apiCallLimit = 50;
        db.apiCalls = 0;
        db.apiCallLimit = 50;
        try {
            const result = await readIndex({ env: withD1QueryBudget({ img_index: db, img_d1: primary }) }, {
                directory: 'main-d1', count: -1, includeSubdirFiles: true, requireFullMetadata: true,
            });
            assert.equal(result.success, true, result.error);
            assert.equal(result.files.length, rows.length);
            assert.equal(result.files[0].metadata.MessageText, 'full message 204');
            assert.equal(result.files[0].indexMetadataOnly, undefined);
            assert.equal(primary.apiCalls, 1);
            assert.ok(db.apiCalls + primary.apiCalls <= 45);
        } finally {
            primary.close();
        }
    });

    it('returns random rows by exact probes and bounds sparse fallback to one file', async () => {
        db.preparedSql = [];
        const first = await queryRandomIndexCandidate(context, {
            directory: 'a',
            accessStatus: 'normal',
            fileType: ['image'],
            orientation: 'landscape',
            random: () => 0,
        });
        assert.equal(first.file.id, 'a/photo.JPG');
        const exactQueries = db.preparedSql.filter(sql =>
            sql.includes('f.rowid = ?')
        );
        assert.equal(exactQueries.length, 1);
        assert.equal(db.preparedSql.some(sql => sql.includes('ORDER BY f.ts DESC')), false);
        assert.equal(db.preparedSql.some(sql => sql.includes('MIN(rowid)')), false);

        db.preparedSql = [];
        const last = await queryRandomIndexCandidate(context, {
            directory: 'a',
            accessStatus: 'normal',
            fileType: ['image'],
            orientation: 'landscape',
            random: () => 1,
        });
        assert.equal(last.file.id, 'a/photo.JPG');
        assert.equal(
            db.preparedSql.filter(sql =>
                sql.includes('f.rowid = ?')
            ).length,
            8
        );
        assert.equal(db.preparedSql.filter(sql => sql.includes('ORDER BY f.ts DESC')).length, 1);
    });

    it('returns null for random queries until the dedicated index is ready', async () => {
        db.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
        assert.equal(await queryRandomIndexCandidate(context, {
            fileType: ['image'],
        }), null);
    });

    it('pages extension-detected music and fetches case-insensitive companions', async () => {
        await putIndexRows(db, [
            {
                id: 'music/01 - Song.flac',
                metadata: metadata({
                    FileName: '01 - Song.flac',
                    Directory: 'music/',
                    FileType: 'application/octet-stream',
                    TimeStamp: 700,
                }),
            },
            {
                id: 'music/01 - Song.LRC',
                metadata: metadata({
                    FileName: '01 - Song.LRC',
                    Directory: 'music/',
                    FileType: 'text/plain',
                    TimeStamp: 701,
                }),
            },
            {
                id: 'music/Random.Cover.JPG',
                metadata: metadata({
                    FileName: 'Random.Cover.JPG',
                    Directory: 'music/',
                    FileType: 'image/jpeg',
                    TimeStamp: 702,
                }),
            },
            {
                id: 'music/blocked.mp3',
                metadata: metadata({
                    FileName: 'blocked.mp3',
                    Directory: 'music/',
                    FileType: 'audio/mpeg',
                    ListType: 'Block',
                    TimeStamp: 703,
                }),
            },
        ]);

        const result = await queryMusicIndexPage(context, {
            directory: 'music',
            page: 1,
            pageSize: 20,
        });
        assert.equal(result.totalCount, 1);
        assert.deepEqual(result.files.map(file => file.id), ['music/01 - Song.flac']);
        assert.equal(result.companionFiles.some(file => file.id.endsWith('.LRC')), true);
        assert.equal(result.companionFiles.some(file => file.id.endsWith('.Cover.JPG')), false);
    });

    it('pages videos and matches uppercase subtitle and poster companions', async () => {
        await putIndexRows(db, [
            {
                id: 'video/movie.mp4',
                metadata: metadata({
                    FileName: 'movie.mp4',
                    Directory: 'video/',
                    FileType: 'video/mp4',
                    TimeStamp: 800,
                }),
            },
            {
                id: 'video/movie.SRT',
                metadata: metadata({
                    FileName: 'movie.SRT',
                    Directory: 'video/',
                    FileType: 'application/octet-stream',
                    TimeStamp: 801,
                }),
            },
            {
                id: 'video/Poster.JPG',
                metadata: metadata({
                    FileName: 'Poster.JPG',
                    Directory: 'video/',
                    FileType: 'image/jpeg',
                    TimeStamp: 802,
                }),
            },
        ]);

        const first = await queryVideoIndexPage(context, {
            directory: 'video',
            paginated: true,
            page: 1,
            pageSize: 1,
        });
        const second = await queryVideoIndexPage(context, {
            directory: 'video',
            paginated: true,
            page: 2,
            pageSize: 1,
        });
        assert.equal(first.totalCount, 1);
        assert.equal(first.hasMore, false);
        assert.deepEqual(second.files.map(file => file.id), []);
        assert.deepEqual(first.files.map(file => file.id), ['video/movie.mp4']);
        assert.deepEqual(
            new Set(first.companionFiles.map(file => file.id)),
            new Set(['video/movie.SRT', 'video/Poster.JPG'])
        );
    });

    it('uses the lowercase-id expression index for companion lookups', () => {
        const plan = db.raw.prepare(`
            EXPLAIN QUERY PLAN
            SELECT f.*
            FROM file_index AS f
            WHERE lower(f.id) IN (?, ?)
              AND NOT (
                  f.list_type = 'Block'
                  OR (f.label = 'adult' AND f.list_type <> 'White')
              )
              AND substr(lower(f.mime), 1, 6) NOT IN ('audio/', 'video/')
        `).all('music/song.lrc', 'video/poster.jpg')
            .map(row => row.detail)
            .join('\n');

        assert.match(plan, /USING INDEX idx_fi_id_lower/);
        assert.doesNotMatch(plan, /SCAN file_index/);
    });

    it('supports long search, tag and nested media directory values without parameterized LIKE', async () => {
        const longDirectory = Array.from({ length: 12 }, (_, index) => `level-${index}`).join('/');
        const longTag = `tag-${'x'.repeat(64)}`;
        await putIndexRows(db, [{
            id: `${longDirectory}/deep-match-audio.mp3`,
            metadata: metadata({
                FileName: 'deep-match-audio.mp3',
                Directory: `${longDirectory}/`,
                FileType: 'audio/mpeg',
                Tags: [longTag],
                TimeStamp: 850,
            }),
        }]);

        db.preparedSql = [];
        const list = await queryIndex(context, {
            directory: longDirectory,
            includeSubdirFiles: true,
            search: 'deep-match',
            count: 10,
        });
        const suggestions = await queryTagSuggestions(context, {
            prefix: longTag.slice(0, 48),
            limit: 10,
        });
        const music = await queryMusicIndexPage(context, {
            directory: longDirectory,
            page: 1,
            pageSize: 10,
        });

        assert.deepEqual(
            list.files.map(file => file.id),
            [`${longDirectory}/deep-match-audio.mp3`]
        );
        assert.equal(suggestions.tags.includes(longTag), true);
        assert.deepEqual(
            music.files.map(file => file.id),
            [`${longDirectory}/deep-match-audio.mp3`]
        );
        assert.equal(
            db.preparedSql.some(sql => /\bLIKE\s+\?/i.test(sql)),
            false
        );
    });

    it('reuses music and video counts until the aggregate revision changes', async () => {
        await upsertIndexRow(db, 'music/count.mp3', metadata({
            FileName: 'count.mp3',
            Directory: 'music/',
            FileType: 'audio/mpeg',
        }));
        await queryMusicIndexPage(context, { directory: 'music', page: 1, pageSize: 1 });
        await queryVideoIndexPage(context, {
            directory: 'a',
            paginated: true,
            page: 1,
            pageSize: 1,
        });

        db.preparedSql = [];
        await queryMusicIndexPage(context, { directory: 'music', page: 2, pageSize: 1 });
        await queryVideoIndexPage(context, {
            directory: 'a',
            paginated: true,
            page: 2,
            pageSize: 1,
        });
        assert.equal(
            db.preparedSql.filter(sql => sql.includes('SELECT COUNT(*) AS total_count')).length,
            0
        );

        await upsertIndexRow(db, 'a/revision.png', metadata({
            FileName: 'revision.png',
            Directory: 'a/',
            FileType: 'image/png',
        }));
        db.preparedSql = [];
        await queryMusicIndexPage(context, { directory: 'music', page: 1, pageSize: 1 });
        await queryVideoIndexPage(context, {
            directory: 'a',
            paginated: true,
            page: 1,
            pageSize: 1,
        });
        assert.equal(
            db.preparedSql.filter(sql => sql.includes('SELECT COUNT(*) AS total_count')).length,
            2
        );
    });

    it('prunes only receipts older than the retention window', async () => {
        const now = Date.now();
        db.raw.prepare(`
            INSERT INTO index_applied_ops (operation_id, applied_at)
            VALUES (?, ?), (?, ?)
        `).run('old-receipt', now - 40 * 24 * 60 * 60 * 1000, 'new-receipt', now);

        const pruned = await pruneAppliedIndexOperationReceipts(db, { now });
        assert.equal(pruned.deleted, 1);
        assert.deepEqual(
            db.raw.prepare(
                'SELECT operation_id FROM index_applied_ops ORDER BY operation_id'
            ).all().map(row => row.operation_id),
            ['new-receipt']
        );
    });

    it('uses directory access aggregates for normal, blocked and combined lists', async () => {
        await upsertIndexRow(db, 'a/adult-white.jpg', metadata({
            FileName: 'adult-white.jpg',
            Directory: 'a/',
            FileType: 'image/jpeg',
            ListType: 'White',
            Label: 'adult',
            TimeStamp: 600,
        }));

        db.preparedSql = [];
        const normal = await queryIndex(context, {
            directory: 'a',
            accessStatus: 'normal',
            start: 0,
            count: 50,
        });
        assert.equal(normal.totalCount, 3);
        assert.equal(normal.directFileCount, 2);
        assert.deepEqual(normal.directories, ['a/sub']);
        assert.deepEqual(
            normal.files.map(file => file.id),
            ['a/adult-white.jpg', 'a/photo.JPG'],
        );

        const blocked = await queryIndex(context, {
            directory: 'a',
            accessStatus: 'blocked',
            start: 0,
            count: 50,
        });
        assert.equal(blocked.totalCount, 1);
        assert.equal(blocked.directFileCount, 1);
        assert.deepEqual(blocked.directories, []);
        assert.deepEqual(blocked.files.map(file => file.id), ['a/notes.txt']);

        const rootNormal = await queryIndex(context, {
            directory: '',
            accessStatus: 'normal',
            includeSubdirFiles: true,
            start: 0,
            count: 50,
        });
        assert.equal(rootNormal.totalCount, 5);
        assert.deepEqual(rootNormal.directories, ['a', 'ab']);

        const both = await queryIndex(context, {
            directory: 'a',
            accessStatus: ['normal', 'blocked'],
            includeSubdirFiles: true,
            countOnly: true,
        });
        assert.equal(both.totalCount, 4);
        assert.equal(
            db.preparedSql.filter(sql =>
                /\bFROM\s+file_index\b/i.test(sql) &&
                /COUNT\(\*\)|DISTINCT\s+(?:substr|dir)/i.test(sql)
            ).length,
            0,
        );
    });

    it('supports recursive pagination and count-only queries', async () => {
        const page = await queryIndex(context, {
            directory: 'a/',
            includeSubdirFiles: true,
            start: 1,
            count: 1,
        });
        assert.deepEqual(page.files.map(file => file.id), ['a/photo.JPG']);
        assert.equal(page.totalCount, 3);

        const count = await queryIndex(context, {
            directory: 'a',
            includeSubdirFiles: true,
            countOnly: true,
        });
        assert.deepEqual(count, { success: true, totalCount: 3, indexLastUpdated: 1234 });
    });

    it('can skip directory discovery for bounded single-row queries', async () => {
        db.preparedSql = [];
        const result = await queryIndex(context, {
            directory: 'a',
            includeSubdirFiles: true,
            skipDirectories: true,
            start: 1,
            count: 1,
        });

        assert.deepEqual(result.files.map(file => file.id), ['a/photo.JPG']);
        assert.deepEqual(result.directories, []);
        assert.equal(result.directFolderCount, 0);
        assert.equal(
            db.preparedSql.some(sql =>
                /FROM\s+index_directory_stats/i.test(sql) &&
                /\bDISTINCT\b/i.test(sql)
            ),
            false,
        );
    });

    it('applies all existing filters with the previous semantics', async () => {
        assert.deepEqual(
            (await queryIndex(context, {
                channel: 'cloudflarer2',
                listType: 'Block',
                accessStatus: 'blocked',
                label: 'adult',
                fileType: 'other',
                channelName: 'CloudflareR2:R2_env',
                includeTags: ['private'],
                includeSubdirFiles: true,
            })).files.map(file => file.id),
            ['a/notes.txt']
        );

        assert.deepEqual(
            (await queryIndex(context, {
                directory: 'a',
                includeSubdirFiles: true,
                accessStatus: 'normal',
                excludeTags: ['RED'],
            })).files.map(file => file.id),
            ['a/sub/video.mp4']
        );

        assert.deepEqual(
            (await queryIndex(context, {
                listType: 'None',
                includeSubdirFiles: true,
            })).files.map(file => file.id),
            ['ab/outside.png', 'a/sub/video.mp4', 'a/photo.JPG', 'root.png']
        );
    });

    it('treats SQL wildcard characters as literal search text', async () => {
        const result = await queryIndex(context, {
            search: '%_',
            includeSubdirFiles: true,
        });
        assert.deepEqual(result.files.map(file => file.id), ['root.png']);
    });

    it('searches the full file id through SQL', async () => {
        const result = await queryIndex(context, {
            search: 'sub/video',
            includeSubdirFiles: true,
        });
        assert.deepEqual(result.files.map(file => file.id), ['a/sub/video.mp4']);
    });

    it('supports search, directory and tag values longer than the D1 LIKE limit', async () => {
        const longDirectory = `deep/${'directory-'.repeat(8)}segment`;
        const longSearch = `search-${'term-'.repeat(12)}end`;
        const longTag = `tag-${'value-'.repeat(10)}end`;
        const longFileId = `${longDirectory}/${longSearch}.txt`;
        await putIndexRows(db, [{
            id: longFileId,
            metadata: metadata({
                FileName: `${longSearch}.txt`,
                Directory: `${longDirectory}/`,
                FileType: 'text/plain',
                Tags: [longTag],
                TimeStamp: 600,
            }),
        }]);

        db.preparedSql = [];
        assert.deepEqual(
            (await queryIndex(context, {
                directory: longDirectory,
                count: 50,
            })).files.map(file => file.id),
            [longFileId],
        );
        assert.deepEqual(
            (await queryIndex(context, {
                search: longSearch,
                includeSubdirFiles: true,
            })).files.map(file => file.id),
            [longFileId],
        );
        assert.deepEqual(
            (await queryTagSuggestions(context, {
                prefix: longTag,
            })).tags,
            [longTag],
        );
        assert.equal(
            db.preparedSql.some(sql => /\b(?:LIKE|GLOB)\b/i.test(sql)),
            false,
        );
    });

    it('builds the directory tree directly without materializing file rows', async () => {
        const tree = await queryDirectoryTree(context);
        assert.deepEqual(tree.map(node => node.value), ['a/', 'ab/']);
        assert.deepEqual(tree[0].children.map(node => node.value), ['a/sub/']);
    });

    it('provides SQL aggregates for index info and statistics', async () => {
        const info = await queryIndexInfo(context);
        assert.equal(info.success, true);
        assert.equal(info.totalFiles, 5);
        assert.deepEqual(info.channelStats, { CloudflareR2: 5 });
        assert.deepEqual(info.directoryStats, {
            'a/': 2,
            'a/sub/': 1,
            'ab/': 1,
            '/': 1,
        });
        assert.deepEqual(info.typeStats, { None: 4, Block: 1 });
        assert.equal(info.oldestFile.id, 'root.png');
        assert.equal(info.newestFile.id, 'ab/outside.png');

        const stats = await queryIndexStats(context);
        assert.equal(stats.totalFiles, 5);
        assert.equal(stats.totalSize, 6.25);
        assert.equal(stats.channelsList[0].channel, 'R2_env');
        assert.equal(stats.channelsList[0].count, 5);
        assert.deepEqual(
            stats.fileTypesList.map(entry => [entry.ext, entry.count]),
            [['png', 2], ['jpg', 1], ['mp4', 1], ['txt', 1]]
        );
    });

    it('bounds tag suggestions and reports a real hasMore flag', async () => {
        const first = await queryTagSuggestions(context, { prefix: 'P', limit: 1 });
        assert.deepEqual(first, {
            success: true,
            prefix: 'p',
            tags: ['photo'],
            total: 1,
            hasMore: true,
        });

        const all = await queryTagSuggestions(context, { prefix: 'p', limit: 20 });
        assert.deepEqual(all.tags, ['photo', 'private']);
        assert.equal(all.hasMore, false);
    });

    it('pushes random-image orientation and MIME containment into SQL', async () => {
        const landscapeImages = await queryIndex(context, {
            includeSubdirFiles: true,
            mimeContains: ['image/', 'video/'],
            orientation: 'landscape',
        });
        assert.deepEqual(
            landscapeImages.files.map(file => file.id),
            ['ab/outside.png', 'a/sub/video.mp4', 'a/photo.JPG', 'root.png']
        );

        const squareOther = await queryIndex(context, {
            includeSubdirFiles: true,
            mimeContains: ['text/'],
            orientation: 'square',
        });
        assert.deepEqual(squareOther.files.map(file => file.id), ['a/notes.txt']);

        const mixedStandardAndCustom = await queryIndex(context, {
            includeSubdirFiles: true,
            fileType: ['image'],
            mimeContains: ['image', 'video/'],
        });
        assert.deepEqual(
            mixedStandardAndCustom.files.map(file => file.id),
            ['ab/outside.png', 'a/sub/video.mp4', 'a/photo.JPG', 'root.png']
        );
    });

    it('returns aggregate metadata from SQL', async () => {
        const meta = await getSqlIndexMeta(context);
        assert.equal(meta.totalCount, 5);
        assert.equal(meta.totalSizeMB, 6.25);
        assert.equal(meta.channelStats.R2_env.fileCount, 5);
        assert.equal(meta.channelStats.R2_env.usedMB, 6.25);
    });

    it('serves normal lists, trees, info, stats and metadata without aggregate scans', async () => {
        db.preparedSql = [];
        await queryIndex(context, {
            directory: 'a',
            includeSubdirFiles: false,
            start: 0,
            count: 50,
        });
        await queryDirectoryTree(context);
        await queryIndexInfo(context);
        await queryIndexStats(context);
        await getSqlIndexMeta(context);

        const aggregateScans = db.preparedSql.filter(sql =>
            /\bFROM\s+file_index\b/i.test(sql) &&
            /COUNT\(\*\)|\bGROUP\s+BY\b|DISTINCT\s+dir/i.test(sql)
        );
        assert.deepEqual(aggregateScans, []);
    });

    it('caches advanced filter counts per index revision', async () => {
        const isFilteredCountScan = sql =>
            /SELECT\s+COUNT\(\*\) AS total_count[\s\S]*FROM file_index/i.test(sql);

        db.preparedSql = [];
        const first = await queryIndex(context, {
            search: 'photo',
            includeSubdirFiles: true,
            countOnly: true,
        });
        assert.equal(first.totalCount, 1);
        assert.equal(db.preparedSql.filter(isFilteredCountScan).length, 1);

        db.preparedSql = [];
        const repeated = await queryIndex(context, {
            search: 'photo',
            includeSubdirFiles: true,
            countOnly: true,
        });
        assert.equal(repeated.totalCount, 1);
        assert.equal(db.preparedSql.filter(isFilteredCountScan).length, 0);

        await upsertIndexRow(db, 'a/photo-copy.jpg', metadata({
            FileName: 'photo-copy.jpg',
            Directory: 'a/',
            FileType: 'image/jpeg',
            Tags: ['photo'],
            TimeStamp: 700,
        }));
        db.preparedSql = [];
        const afterChange = await queryIndex(context, {
            search: 'photo',
            includeSubdirFiles: true,
            countOnly: true,
        });
        assert.equal(afterChange.totalCount, 2);
        assert.equal(db.preparedSql.filter(isFilteredCountScan).length, 1);
    });

    it('reuses filtered scope counts between count-only and page queries', async () => {
        const isFilteredCountScan = sql =>
            /SELECT\s+COUNT\(\*\) AS total_count[\s\S]*FROM file_index/i.test(sql);
        const filters = {
            search: 'photo',
            includeSubdirFiles: false,
        };

        db.preparedSql = [];
        const count = await queryIndex(context, {
            ...filters,
            directory: 'a',
            countOnly: true,
        });
        assert.equal(count.totalCount, 1);
        assert.equal(db.preparedSql.filter(isFilteredCountScan).length, 1);

        db.preparedSql = [];
        const page = await queryIndex(context, {
            ...filters,
            directory: 'a',
            start: 0,
            count: 1,
            skipDirectories: true,
        });
        assert.deepEqual(page.files.map(file => file.id), ['a/photo.JPG']);
        assert.equal(page.totalCount, 1);
        assert.equal(page.directFileCount, 1);
        assert.equal(db.preparedSql.filter(isFilteredCountScan).length, 0);
    });

    it('keeps aggregates consistent across insert, update, move, delete and rebuild', async () => {
        assertAggregateConsistency(db);

        await upsertIndexRow(db, 'a/photo.JPG', metadata({
            FileName: 'photo.JPG',
            Directory: 'updated/',
            FileType: 'image/webp',
            FileSize: '2.5',
            FileSizeBytes: 2621440,
            Channel: 'TelegramNew',
            ChannelName: 'TG_main',
            ListType: 'White',
            Label: 'teen',
            Tags: ['updated'],
            TimeStamp: 800,
        }));
        assertAggregateConsistency(db);

        await applyIndexOperation(db, 'move', {
            originalFileId: 'a/notes.txt',
            newFileId: 'moved/notes.txt',
            metadata: metadata({
                FileName: 'notes.txt',
                Directory: 'moved/',
                FileType: 'text/plain',
                FileSize: '0.5',
                FileSizeBytes: 524288,
                Channel: 'TelegramNew',
                ChannelName: 'TG_main',
                TimeStamp: 900,
            }),
        });
        assertAggregateConsistency(db);

        await applyIndexOperation(db, 'remove', {
            fileId: 'moved/notes.txt',
        });
        assertAggregateConsistency(db);

        await applyIndexOperations(db, [{
            type: 'batch_add',
            data: {
                files: [{
                    fileId: 'batch/one.bin',
                    metadata: metadata({
                        FileName: 'one.bin',
                        Directory: 'batch/',
                        FileSize: '0.25',
                        FileSizeBytes: 262144,
                        TimeStamp: 1000,
                    }),
                }],
            },
        }]);
        assertAggregateConsistency(db);

        await applyIndexOperationsWithReceipts(db, [
            {
                id: 'receipt-add',
                type: 'add',
                timestamp: 1100,
                data: {
                    fileId: 'receipt/start.png',
                    metadata: metadata({
                        FileName: 'start.png',
                        Directory: 'receipt/',
                        FileType: 'image/png',
                        TimeStamp: 1100,
                    }),
                },
            },
            {
                id: 'receipt-move',
                type: 'move',
                timestamp: 1200,
                data: {
                    originalFileId: 'receipt/start.png',
                    newFileId: 'receipt/final.png',
                    metadata: metadata({
                        FileName: 'final.png',
                        Directory: 'receipt/',
                        FileType: 'image/png',
                        Channel: 'TelegramNew',
                        ChannelName: 'TG_archive',
                        TimeStamp: 1200,
                    }),
                },
            },
        ]);
        assertAggregateConsistency(db);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops').get().count,
            2,
        );

        await replaceIndexRows(db, [{
            id: 'rebuilt/only.png',
            metadata: metadata({
                FileName: 'only.png',
                Directory: 'rebuilt/',
                FileType: 'image/png',
                FileSize: '3',
                FileSizeBytes: 3145728,
                TimeStamp: 1100,
            }),
        }], {
            totalCount: 1,
            lastUpdated: 2000,
        });
        assertAggregateConsistency(db);
        assert.equal(await isIndexReady(db), true);
    });

    it('upgrades a populated v1 index and backfills aggregates safely', async () => {
        const v1Schema = `
            CREATE TABLE file_index (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL DEFAULT '',
                dir TEXT NOT NULL DEFAULT '',
                mime TEXT NOT NULL DEFAULT '',
                extension TEXT NOT NULL DEFAULT 'unknown',
                size_bytes INTEGER NOT NULL DEFAULT 0,
                file_size_mb REAL NOT NULL DEFAULT 0,
                channel TEXT NOT NULL DEFAULT '',
                channel_name TEXT NOT NULL DEFAULT '',
                list_type TEXT NOT NULL DEFAULT '',
                label TEXT NOT NULL DEFAULT '',
                tags TEXT NOT NULL DEFAULT '[]',
                tags_lower TEXT NOT NULL DEFAULT '[]',
                search_text TEXT NOT NULL DEFAULT '',
                width INTEGER,
                height INTEGER,
                is_chunked INTEGER NOT NULL DEFAULT 0,
                ts INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE index_state (
                id TEXT PRIMARY KEY NOT NULL,
                schema_version INTEGER NOT NULL DEFAULT 1,
                ready INTEGER NOT NULL DEFAULT 0,
                last_updated INTEGER NOT NULL DEFAULT 0,
                source_updated INTEGER NOT NULL DEFAULT 0,
                total_count INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO file_index
                (id, name, dir, mime, extension, size_bytes, file_size_mb,
                 channel, channel_name, list_type, label, tags, tags_lower,
                 search_text, width, height, is_chunked, ts)
            VALUES
                ('old/photo.jpg', 'photo.jpg', 'old/', 'image/jpeg', 'jpg',
                 1048576, 1, 'CloudflareR2', 'R2_env', '', 'everyone',
                 '[]', '[]', 'photo.jpg old/photo.jpg', 10, 10, 0, 100);
            INSERT INTO index_state
                (id, schema_version, ready, last_updated, source_updated, total_count)
            VALUES ('file_index', 1, 1, 100, 100, 1);
        `;
        const upgraded = new TestD1(v1Schema);
        try {
            assert.equal(await isIndexReady(upgraded), false);
            upgraded.raw.exec(schema);
            assert.equal(await isIndexReady(upgraded), true);
            assertAggregateConsistency(upgraded);
            assert.equal(
                upgraded.raw.prepare("SELECT total_count FROM index_totals WHERE id = 'file_index'").get().total_count,
                1,
            );
        } finally {
            upgraded.close();
        }
    });

    it('keeps schema rebuild revisions monotonic', async () => {
        const upgraded = new TestD1(schema);
        try {
            await markIndexReady(upgraded, { totalCount: 0 });
            const firstRevision = upgraded.raw.prepare(
                "SELECT revision FROM index_totals WHERE id = 'file_index'",
            ).get().revision;
            upgraded.raw.exec(schema);
            const secondRevision = upgraded.raw.prepare(
                "SELECT revision FROM index_totals WHERE id = 'file_index'",
            ).get().revision;
            assert.ok(secondRevision > firstRevision);
            assert.equal(await isIndexReady(upgraded), true);
            assertAggregateConsistency(upgraded);
        } finally {
            upgraded.close();
        }
    });

    it('suspends aggregate triggers until publication and resumes them afterward', async () => {
        const suspended = new TestD1(schema);
        try {
            await markIndexReady(suspended, { totalCount: 0 });
            const initialRevision = suspended.raw.prepare(
                "SELECT revision FROM index_totals WHERE id = 'file_index'",
            ).get().revision;
            suspended.raw.prepare(
                "UPDATE index_state SET ready = 0 WHERE id = 'file_index'",
            ).run();

            await upsertIndexRow(suspended, 'bulk/one.png', metadata({
                FileName: 'one.png',
                Directory: 'bulk/',
                TimeStamp: 100,
            }));
            await applyIndexOperation(suspended, 'remove', {
                fileId: 'bulk/one.png',
            });

            const pausedTotals = suspended.raw.prepare(
                "SELECT total_count, revision FROM index_totals WHERE id = 'file_index'",
            ).get();
            assert.equal(pausedTotals.total_count, 0);
            assert.equal(pausedTotals.revision, initialRevision);
            assert.equal(
                suspended.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
                0,
            );

            await upsertIndexRow(suspended, 'bulk/one.png', metadata({
                FileName: 'one.png',
                Directory: 'bulk/',
                TimeStamp: 100,
            }));
            await markIndexReady(suspended, {
                totalCount: 1,
                lastUpdated: 200,
            });
            assertAggregateConsistency(suspended);

            await upsertIndexRow(suspended, 'bulk/two.png', metadata({
                FileName: 'two.png',
                Directory: 'bulk/',
                TimeStamp: 300,
            }));
            assertAggregateConsistency(suspended);
            await applyIndexOperation(suspended, 'remove', {
                fileId: 'bulk/two.png',
            });
            assertAggregateConsistency(suspended);
        } finally {
            suspended.close();
        }
    });

    it('updates the public index timestamp and total marker for direct insert, update and delete', async () => {
        const getState = () => ({ ...db.raw.prepare(
            "SELECT last_updated, total_count FROM index_state WHERE id = 'file_index'",
        ).get() });
        const resetTimestamp = () => db.raw.exec(
            "UPDATE index_state SET last_updated = 1234 WHERE id = 'file_index'",
        );
        await upsertIndexRow(db, 'state.jpg', metadata({ FileName: 'state.jpg', TimeStamp: 2000 }));
        assert.equal(getState().total_count, 6);
        assert.ok(getState().last_updated > 1234);
        resetTimestamp();
        await upsertIndexRow(db, 'state.jpg', metadata({ FileName: 'changed.jpg', TimeStamp: 2001 }));
        assert.equal(getState().total_count, 6);
        assert.ok(getState().last_updated > 1234);
        resetTimestamp();
        await applyIndexOperation(db, 'remove', { fileId: 'state.jpg' });
        assert.equal(getState().total_count, 5);
        const currentState = getState();
        assert.ok(currentState.last_updated > 1234);
        assert.equal((await queryIndex(context, { countOnly: true })).indexLastUpdated, currentState.last_updated);
        assertAggregateConsistency(db);
    });

    it('checks replay receipts inside the batch after another isolate commits a later mutation', async () => {
        const add = {
            id: 'racing-add',
            type: 'add',
            data: {
                fileId: 'race.jpg',
                metadata: metadata({ FileName: 'race.jpg', TimeStamp: 2000 }),
            },
        };
        // The second isolate builds its batch before the first commits.
        const delayedAddBatch = buildIndexOperationBatchStatements(db, [add]);
        await applyIndexOperationsWithReceipts(db, [add]);
        await applyIndexOperation(db, 'remove', { fileId: 'race.jpg' });
        const revision = db.raw.prepare(
            "SELECT revision FROM index_totals WHERE id = 'file_index'",
        ).get().revision;
        await db.batch(delayedAddBatch);
        assert.equal(db.raw.prepare(
            'SELECT id FROM file_index WHERE id = ?',
        ).get('race.jpg'), undefined);
        assert.equal(db.raw.prepare(
            "SELECT revision FROM index_totals WHERE id = 'file_index'",
        ).get().revision, revision);

        const remove = { id: 'racing-remove', type: 'remove', data: { fileId: 'root.png' } };
        const delayedRemoveBatch = buildIndexOperationBatchStatements(db, [remove]);
        await applyIndexOperationsWithReceipts(db, [remove]);
        await upsertIndexRow(db, 'root.png', metadata({
            FileName: 'replacement.png',
            TimeStamp: 3000,
        }));
        await db.batch(delayedRemoveBatch);
        assert.equal(db.raw.prepare(
            'SELECT name FROM file_index WHERE id = ?',
        ).get('root.png').name, 'replacement.png');
        assertAggregateConsistency(db);
    });

    it('gates both DML and receipts inside the transaction when the index pauses', async () => {
        const operations = [
            {
                id: 'paused-add', type: 'add',
                data: { fileId: 'paused.jpg', metadata: metadata({ FileName: 'paused.jpg' }) },
            },
            { id: 'paused-remove', type: 'remove', data: { fileId: 'root.png' } },
            {
                id: 'paused-move', type: 'move',
                data: { originalFileId: 'a/photo.JPG', newFileId: 'a/moved.JPG' },
            },
        ];
        await markIndexNotReady(db);
        await assert.rejects(applyIndexOperationsWithReceipts(db, operations), /paused before mutation commit/);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops').get().count, 0);
        assert.equal(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('paused.jpg'), undefined);
        assert.ok(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('root.png'));
        assert.ok(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('a/photo.JPG'));
        assert.equal(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('a/moved.JPG'), undefined);

        await markIndexReady(db, { totalCount: 5 });
        await applyIndexOperationsWithReceipts(db, operations);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops').get().count, 3);
        assert.ok(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('paused.jpg'));
        assert.equal(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('root.png'), undefined);
        assert.ok(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('a/moved.JPG'));
        assertAggregateConsistency(db);
    });

    it('retains a recovery journal when ready changes after the initial online check', async () => {
        const kv = new TestKv();
        const originalBatch = db.batch.bind(db);
        let paused = false;
        db.batch = async statements => {
            if (!paused && statements.some(statement => statement.sql.includes('index_applied_ops'))) {
                paused = true;
                await markIndexNotReady(db);
            }
            return originalBatch(statements);
        };
        const env = { img_url: kv, img_index: db };
        const recorded = await addFileToIndex({ env }, 'paused-race.jpg', metadata({ FileName: 'paused-race.jpg' }));
        assert.equal(recorded.success, true);
        assert.ok(kv.values.get(`manage@index@operation_${recorded.operationId}`));
        assert.equal(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('paused-race.jpg'), undefined);
        assert.equal(db.raw.prepare('SELECT operation_id FROM index_applied_ops WHERE operation_id = ?')
            .get(recorded.operationId), undefined);

        db.batch = originalBatch;
        await markIndexReady(db, { totalCount: 5 });
        const replay = await flushPendingOperations({ env }, 10, { includeLegacyOperations: true });
        assert.equal(replay.success, true);
        assert.equal(replay.applied, 1);
        assert.ok(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('paused-race.jpg'));
        assertAggregateConsistency(db);
    });

    it('keeps replay receipts and increasing cache revisions across replacement snapshots', async () => {
        const operation = {
            id: 'before-rebuild-remove', type: 'remove', data: { fileId: 'root.png' },
        };
        await applyIndexOperationsWithReceipts(db, [operation]);
        const before = db.raw.prepare("SELECT revision FROM index_totals WHERE id = 'file_index'").get().revision;
        await replaceIndexRows(db, [{
            id: 'root.png', metadata: metadata({ FileName: 'replacement.png', TimeStamp: 5000 }),
        }]);
        assert.ok(db.raw.prepare("SELECT revision FROM index_totals WHERE id = 'file_index'").get().revision > before);
        assert.ok(db.raw.prepare('SELECT operation_id FROM index_applied_ops WHERE operation_id = ?').get(operation.id));
        await applyIndexOperationsWithReceipts(db, [operation]);
        assert.equal(db.raw.prepare('SELECT name FROM file_index WHERE id = ?').get('root.png').name, 'replacement.png');
        assertAggregateConsistency(db);
    });

    it('invalidates an in-flight repair after a pause and publication with no file mutations', async () => {
        const revision = await getIndexMutationRevision(db);
        const staleRepair = prepareIndexUpsert(db, 'stale-scan.jpg', metadata(), { mutationRevision: revision });
        await markIndexNotReady(db);
        await markIndexReady(db, { totalCount: 5 });
        assert.ok(await getIndexMutationRevision(db) > revision);
        assert.equal(staleRepair.run().meta.changes, 0);
        assert.equal(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get('stale-scan.jpg'), undefined);
    });

    for (const persistFails of [false, true]) {
        it(`publishes the last persisted Telegram metadata when its background rewrite ${persistFails ? 'fails' : 'succeeds'}`, async () => {
            const fileId = 'telegram/finalize.jpg';
            const original = metadata({ FileName: 'finalize.jpg', Label: 'None', Channel: 'TelegramNew' });
            const kv = new TestKv([[fileId, '', original]]);
            if (persistFails) kv.put = async () => { throw new Error('metadata write unavailable'); };
            const previousFetch = globalThis.fetch;
            globalThis.fetch = async () => Response.json({ score: 0.99 });
            try {
                await finalizeTelegramUpload({
                    env: { img_url: kv, img_index: db, dev_mode: 'true' },
                    url: new URL('https://img.example/upload'),
                    securityConfig: { upload: { moderate: {
                        enabled: true, channel: 'nsfwjs', nsfwApiPath: 'https://review.example',
                    } } },
                }, fileId, original, {
                    telegramAPI: { getFilePath: async () => 'documents/finalize.jpg' },
                    telegramFileId: 'test-file-id',
                    botToken: 'test-token',
                });
                const expected = persistFails ? 'None' : 'adult';
                assert.equal(kv.metadata.get(fileId).Label, expected);
                assert.equal(db.raw.prepare('SELECT label FROM file_index WHERE id = ?').get(fileId).label, expected);
                assert.equal(original.Label, 'None');
            } finally {
                globalThis.fetch = previousFetch;
            }
        });
    }

    it('does not let a stale KV page resurrect a delete of a previously unindexed file', async () => {
        const fileId = 'recovered/concurrent-delete.jpg';
        const original = metadata({ FileName: 'concurrent-delete.jpg', TimeStamp: 2000 });
        const kv = new TestKv([[fileId, '', original]]);
        const env = { img_url: kv, img_index: db };
        kv.afterListHook = async () => {
            kv.afterListHook = null;
            kv.values.delete(fileId);
            kv.metadata.delete(fileId);
            // KV can keep returning a previously cached value after deletion.
            kv.getWithMetadata = async name => name === fileId
                ? { value: '', metadata: original }
                : { value: null, metadata: null };
            assert.equal((await removeFileFromIndex({ env }, fileId)).success, true);
        };
        const result = await reconcileIndexMetadata({ env }, { pageSize: 100 });
        assert.equal(result.success, false);
        assert.match(result.error, /changed during metadata reconciliation/);
        assert.equal(result.added, 0);
        assert.equal(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(fileId), undefined);
        assertAggregateConsistency(db);
    });

    it('does not let a stale missing metadata read delete a newer online add during ghost repair', async () => {
        db.raw.exec('DELETE FROM file_index');
        const fileId = 'recovered/concurrent-add.jpg';
        const current = metadata({ FileName: 'concurrent-add.jpg', TimeStamp: 2000 });
        await upsertIndexRow(db, fileId, current);
        const kv = new TestKv();
        const env = { img_url: kv, img_index: db };
        kv.getWithMetadata = async () => {
            kv.values.set(fileId, '');
            kv.metadata.set(fileId, current);
            assert.equal((await addFileToIndex({ env }, fileId, current)).success, true);
            return { value: null, metadata: null };
        };
        const result = await reconcileIndexMetadata({ env }, { pageSize: 100 });
        assert.equal(result.success, false);
        assert.match(result.error, /changed during metadata reconciliation/);
        assert.ok(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(fileId));
        assertAggregateConsistency(db);
    });

    it('checks 1,000 ghost rows using bulk metadata without exhausting internal operations', async () => {
        db.raw.exec('DELETE FROM file_index');
        const insert = db.raw.prepare('INSERT INTO file_index (id, name, dir, ts) VALUES (?, ?, ?, 1)');
        for (let index = 0; index < 1_000; index++) {
            insert.run(`ghost-${index}`, `ghost-${index}`, '');
        }
        const kv = new TestKv();
        let internalOperations = 0;
        const bulkSizes = [];
        for (const name of ['get', 'put', 'list', 'delete']) {
            const original = kv[name].bind(kv);
            kv[name] = async (...args) => { internalOperations++; return original(...args); };
        }
        kv.getWithMetadata = async keys => {
            internalOperations++;
            assert.ok(internalOperations < 1_000);
            const record = key => ({ value: kv.values.get(key) ?? null, metadata: kv.metadata.get(key) ?? null });
            if (!Array.isArray(keys)) return record(keys);
            bulkSizes.push(keys.length);
            assert.ok(keys.length <= 100);
            return new Map(keys.map(key => [key, record(key)]));
        };
        const result = await runIndexMaintenance({ env: { img_url: kv, img_index: db } }, {
            includeLegacyOperations: true,
            reconcileMetadata: true,
        });
        assert.equal(result.success, true, result.reconciliationError);
        assert.equal(result.metadataRemoved, 1_000);
        assert.equal(result.repairComplete, true);
        assert.deepEqual(bulkSizes, Array(10).fill(100));
        assert.ok(internalOperations < 30);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
        assertAggregateConsistency(db);
    });

    it('reconciles missing D1 rows from bounded metadata pages', async () => {
        const recovered = metadata({
            FileName: 'recovered.jpg',
            Directory: 'recovered/',
            TimeStamp: 900,
        });
        const kv = new TestKv([
            ['recovered/recovered.jpg', '', recovered],
        ]);
        const env = { img_url: kv, img_index: db };

        const result = await reconcileIndexMetadata(
            { env },
            {
                maxPages: 1,
                pageSize: 100,
                now: () => 10_000,
            },
        );

        assert.equal(result.success, true);
        assert.equal(result.source, 'd1');
        assert.equal(result.added, 1);
        assert.equal(result.scanned, 1);
        assert.equal(
            db.raw.prepare('SELECT name FROM file_index WHERE id = ?')
                .get('recovered/recovered.jpg').name,
            'recovered.jpg',
        );
        assertAggregateConsistency(db);

        const repeated = await reconcileIndexMetadata(
            { env },
            {
                maxPages: 1,
                pageSize: 100,
                now: () => 11_000,
            },
        );
        assert.equal(repeated.skipped, true);
        assert.equal(repeated.added, 1);
    });

    it('does not publish a repaired row that vanished after the KV list snapshot', async () => {
        const fileId = 'recovered/deleted.jpg';
        const original = metadata({
            FileName: 'deleted.jpg',
            Directory: 'recovered/',
            TimeStamp: 900,
        });
        const kv = new TestKv([[fileId, '', original]]);
        let reads = 0;
        kv.getWithMetadata = async name => {
            reads++;
            if (name === fileId && reads === 1) {
                // Simulate a normal deletion between list() and the pre-insert
                // metadata check. The stale list entry must not become a D1 row.
                kv.values.delete(name);
                kv.metadata.delete(name);
                return { value: null, metadata: null };
            }
            const result = {
                value: kv.values.get(name) ?? null,
                metadata: kv.metadata.get(name) ?? null,
            };
            return result;
        };
        const env = { img_url: kv, img_index: db };

        const result = await reconcileIndexMetadata(
            { env },
            { maxPages: 1, pageSize: 100, now: () => 10_000 },
        );

        assert.equal(result.success, true);
        assert.equal(result.added, 0);
        assert.equal(
            db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(fileId),
            undefined,
        );
        assertAggregateConsistency(db);
    });

    it('removes a repaired row if deletion lands between confirmation and insertion', async () => {
        const fileId = 'recovered/racing-delete.jpg';
        const original = metadata({
            FileName: 'racing-delete.jpg',
            Directory: 'recovered/',
            TimeStamp: 900,
        });
        const kv = new TestKv([[fileId, '', original]]);
        let reads = 0;
        kv.getWithMetadata = async name => {
            reads++;
            const result = {
                value: kv.values.get(name) ?? null,
                metadata: kv.metadata.get(name) ?? null,
            };
            // Return the last confirmed value to the pre-insert check, then
            // delete the source before the post-insert audit.
            if (name === fileId && reads === 1) {
                kv.values.delete(name);
                kv.metadata.delete(name);
            }
            return result;
        };
        const env = { img_url: kv, img_index: db };

        const result = await reconcileIndexMetadata(
            { env },
            { maxPages: 1, pageSize: 100, now: () => 10_000 },
        );

        assert.equal(result.success, true);
        assert.equal(result.added, 0);
        assert.equal(
            db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(fileId),
            undefined,
        );
        assertAggregateConsistency(db);
    });

    it('continues metadata and ghost reconciliation across hourly maintenance runs', async () => {
        db.raw.exec('DELETE FROM file_index');
        const files = Array.from({ length: 5 }, (_, index) => ({
            name: `recovered/file-${index}.jpg`,
            metadata: metadata({
                FileName: `file-${index}.jpg`,
                Directory: 'recovered/',
                TimeStamp: 2000 + index,
            }),
        }));
        const kv = new TestKv();
        for (const file of files) {
            kv.values.set(file.name, '');
            kv.metadata.set(file.name, file.metadata);
        }
        const cursors = [];
        kv.list = async (options = {}) => {
            assert.equal(options.limit, 2);
            cursors.push(options.cursor || null);
            const start = options.cursor ? Number(options.cursor.slice('page-'.length)) * 2 : 0;
            const keys = files.slice(start, start + options.limit);
            const complete = start + keys.length >= files.length;
            return {
                keys,
                cursor: complete ? '' : `page-${(start + keys.length) / 2}`,
                list_complete: complete,
            };
        };
        const results = [];
        for (let hour = 0; hour < 5; hour++) {
            // A fresh env wrapper models a subsequent scheduled invocation;
            // the repair cursor must survive in the storage binding.
            results.push(await runIndexMaintenance({ env: { img_index: db, img_url: kv } }, {
                reconcileMetadata: true,
                reconcileMaxPages: 1,
                reconcilePageSize: 2,
            }));
        }

        assert.equal(results.every(result => result.success), true);
        assert.deepEqual(cursors, [null, 'page-1', 'page-2']);
        assert.deepEqual(results.map(result => result.metadataScanned), [2, 4, 5, 5, 5]);
        assert.deepEqual(results.map(result => result.metadataAdded), [2, 4, 5, 5, 5]);
        assert.deepEqual(
            results.map(result => result.repairComplete),
            [false, false, false, false, true],
        );
        assert.equal(db.raw.prepare(
            "SELECT COUNT(*) AS count FROM file_index WHERE dir = 'recovered/'",
        ).get().count, 5);
        assertAggregateConsistency(db);
    });

    it('refreshes stale D1 columns from current metadata', async () => {
        db.raw.exec('DELETE FROM file_index');
        const fileId = 'library/stale.jpg';
        await upsertIndexRow(db, fileId, metadata({
            FileName: 'old.jpg',
            Directory: 'library/',
            Tags: ['old'],
            TimeStamp: 1000,
        }));
        const current = metadata({
            FileName: 'new.jpg',
            Directory: 'archive/',
            ChannelName: 'new-channel',
            Tags: ['new', 'reviewed'],
            TimeStamp: 1001,
        });
        const kv = new TestKv([[fileId, '', current]]);
        const env = { img_url: kv, img_index: db };

        const result = await reconcileIndexMetadata(
            { env },
            { maxPages: 1, pageSize: 100, now: () => 10_000 },
        );

        assert.equal(result.success, true);
        assert.equal(result.added, 0);
        assert.equal(result.updated, 1);
        assert.equal(result.removed, 0);
        const row = db.raw.prepare(`
            SELECT name, dir, channel_name, tags, ts
            FROM file_index
            WHERE id = ?
        `).get(fileId);
        assert.deepEqual({ ...row }, {
            name: 'new.jpg',
            dir: 'archive/',
            channel_name: 'new-channel',
            tags: JSON.stringify(['new', 'reviewed']),
            ts: 1001,
        });
        assertAggregateConsistency(db);
    });

    it('removes D1 ghost rows whose metadata no longer exists', async () => {
        db.raw.exec('DELETE FROM file_index');
        const liveId = 'library/live.jpg';
        const ghostId = 'library/ghost.jpg';
        const liveMetadata = metadata({
            FileName: 'live.jpg',
            Directory: 'library/',
            TimeStamp: 2000,
        });
        const ghostMetadata = metadata({
            FileName: 'ghost.jpg',
            Directory: 'library/',
            TimeStamp: 1999,
        });
        const kv = new TestKv([[liveId, '', liveMetadata]]);
        const env = { img_url: kv, img_index: db };
        await upsertIndexRow(db, liveId, liveMetadata);
        await upsertIndexRow(db, ghostId, ghostMetadata);

        const result = await reconcileIndexMetadata(
            { env },
            { maxPages: 1, pageSize: 100, now: () => 10_000 },
        );

        assert.equal(result.success, true);
        assert.equal(result.complete, true);
        assert.equal(result.indexScanned, 2);
        assert.equal(result.removed, 1);
        assert.ok(db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(liveId));
        assert.equal(
            db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(ghostId),
            undefined,
        );
        assertAggregateConsistency(db);

        const repeated = await reconcileIndexMetadata(
            { env },
            { maxPages: 1, pageSize: 100, now: () => 11_000 },
        );
        assert.equal(repeated.skipped, true);
        assert.equal(repeated.removed, 1);
    });

    it('removes a delayed add journal when the source metadata is gone', async () => {
        db.raw.exec('DELETE FROM file_index');
        const fileId = 'library/replayed-ghost.jpg';
        await markIndexReady(db, { totalCount: 0 });
        const env = { img_url: new TestKv(), img_index: db };
        await appendPendingOperations({ env }, [{
            id: 'late-add-without-metadata',
            type: 'add',
            timestamp: 100,
            data: {
                fileId,
                metadata: metadata({
                    FileName: 'replayed-ghost.jpg',
                    Directory: 'library/',
                    TimeStamp: 100,
                }),
            },
        }]);

        const result = await runIndexMaintenance({ env }, {
            reconcileMetadata: true,
            reconcileMaxPages: 1,
            reconcilePageSize: 100,
        });

        assert.equal(result.success, true);
        assert.equal(result.processed, 1);
        assert.equal(result.metadataRemoved, 1);
        assert.equal(
            db.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(fileId),
            undefined,
        );
        assertAggregateConsistency(db);
    });

    it('replays add, remove, move and batch operations idempotently', async () => {
        await upsertIndexRow(db, 'a/move.txt', metadata({
            FileName: 'move.txt',
            Directory: 'a/',
            TimeStamp: 600,
        }));

        await applyIndexOperation(db, 'move', {
            originalFileId: 'a/move.txt',
            newFileId: 'a/renamed.txt',
            metadata: metadata({
                FileName: 'renamed.txt',
                Directory: 'a/',
                TimeStamp: 600,
            }),
        });
        const revisionAfterMove = db.raw.prepare(
            "SELECT revision FROM index_totals WHERE id = 'file_index'",
        ).get().revision;
        await applyIndexOperation(db, 'move', {
            originalFileId: 'a/move.txt',
            newFileId: 'a/renamed.txt',
            metadata: metadata({
                FileName: 'renamed.txt',
                Directory: 'a/',
                TimeStamp: 600,
            }),
        });
        assert.equal(
            db.raw.prepare("SELECT revision FROM index_totals WHERE id = 'file_index'")
                .get().revision,
            revisionAfterMove,
        );
        assertAggregateConsistency(db);

        const moved = db.raw.prepare('SELECT id, name FROM file_index WHERE id IN (?, ?)')
            .all('a/move.txt', 'a/renamed.txt')
            .map(row => ({ id: row.id, name: row.name }));
        assert.deepEqual(moved, [{ id: 'a/renamed.txt', name: 'renamed.txt' }]);

        const operations = [
            {
                type: 'add',
                data: {
                    fileId: 'batch/new.txt',
                    metadata: metadata({ FileName: 'new.txt', Directory: 'batch/' }),
                },
            },
            {
                type: 'move',
                data: {
                    originalFileId: 'batch/new.txt',
                    newFileId: 'batch/final.txt',
                    metadata: metadata({ FileName: 'final.txt', Directory: 'batch/' }),
                },
            },
            { type: 'remove', data: { fileId: 'a/notes.txt' } },
        ];
        await applyIndexOperations(db, operations);
        await applyIndexOperations(db, operations);

        const ids = db.raw.prepare('SELECT id FROM file_index ORDER BY id').all().map(row => row.id);
        assert.equal(ids.includes('batch/final.txt'), true);
        assert.equal(ids.includes('batch/new.txt'), false);
        assert.equal(ids.includes('a/notes.txt'), false);
    });

    it('applies legacy operations to a migration map in order', () => {
        const map = new Map();
        applyOperationToMap(map, 'add', {
            fileId: 'old.txt',
            metadata: metadata({ FileName: 'old.txt', Directory: '' }),
        });
        applyOperationToMap(map, 'move', {
            originalFileId: 'old.txt',
            newFileId: 'new.txt',
            metadata: metadata({ FileName: 'new.txt', Directory: '' }),
        });
        assert.deepEqual([...map.keys()], ['new.txt']);
    });

    it('does not throw when the schema is absent', async () => {
        const empty = new DatabaseSync(':memory:');
        const d1 = {
            prepare(sql) {
                return {
                    bind(...params) {
                        return {
                            async first() {
                                return empty.prepare(sql).get(...params) ?? null;
                            },
                        };
                    },
                };
            },
        };
        assert.equal(await isIndexReady(d1), false);
        empty.close();
    });

    it('keeps a replacement snapshot unavailable until every batch succeeds', async () => {
        class FailingBatchD1 extends TestD1 {
            async batch() {
                throw new Error('simulated batch failure');
            }
        }
        const failing = new FailingBatchD1();
        try {
            await assert.rejects(
                replaceIndexRows(failing, [{
                    id: 'partial.txt',
                    metadata: metadata({ FileName: 'partial.txt' }),
                }]),
                /simulated batch failure/
            );
            assert.equal(await isIndexReady(failing), false);
        } finally {
            failing.close();
        }

        assert.equal(await upsertIndexRows(db, [{
            id: 'alias.txt',
            metadata: metadata({ FileName: 'alias.txt' }),
        }]), 1);
    });
});
