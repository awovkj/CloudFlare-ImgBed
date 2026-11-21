import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
    applyReconcilePlan,
    buildCurrentKvFiles,
    buildReconcilePlan,
    disableDestinationAndReadSource,
    estimateMigrationRowWrites,
    importRows,
    markDestinationUnavailable,
    parseArgs,
    parseD1QueryOutput,
    prepareMigration,
    quoteSql,
    readFinalMigrationSnapshot,
    readKv,
    renderImportBatchSql,
    readIndexSource,
    readMigrationOperations,
    reportPausedMigration,
    renderReadySql,
    resolveMigrationResume,
} from '../scripts/migrate-index-to-d1.mjs';
import { extractIndexRow, markIndexReady } from '../functions/utils/indexSql.js';
import { moveFileInIndex, removeFileFromIndex } from '../functions/utils/indexManager.js';
import { flushPendingOperations } from '../functions/utils/indexPending.js';

const META_KEY = 'manage@index@meta';
const BUCKET_PREFIX = 'manage@index@bucket_';
const LEGACY_PREFIX = 'manage@index_';
const PENDING_KEY = 'manage@index@pending';
const OPERATION_PREFIX = 'manage@index@operation_';
const schema = fs.readFileSync(new URL('../database/index.sql', import.meta.url), 'utf8');
const hybridSchema = fs.readFileSync(new URL('../database/index-hybrid.sql', import.meta.url), 'utf8');

function sqliteBinding(raw) {
    const statement = (sql, params = []) => ({
        bind(...values) { return statement(sql, values); },
        all() { return { success: true, results: raw.prepare(sql).all(...params) }; },
        first() { return raw.prepare(sql).get(...params) ?? null; },
        run() { return { success: true, meta: raw.prepare(sql).run(...params) }; },
    });
    return {
        prepare: sql => statement(sql),
        async batch(statements) {
            raw.exec('BEGIN');
            try {
                const results = statements.map(item => item.run());
                raw.exec('COMMIT');
                return results;
            } catch (error) {
                raw.exec('ROLLBACK');
                throw error;
            }
        },
    };
}

function sqliteSqlExecutor(raw) {
    return (_wrangler, file) => {
        raw.exec('BEGIN');
        try {
            raw.exec(fs.readFileSync(file, 'utf8'));
            raw.exec('COMMIT');
        } catch (error) {
            raw.exec('ROLLBACK');
            throw error;
        }
    };
}

function startCheckpoint(raw, totalFiles) {
    raw.prepare(`INSERT INTO index_migration_state
        (id, phase, next_offset, total_files, source_updated, started_at, updated_at)
        VALUES ('file_index', 'importing', 0, ?, 100, 1, 1)`).run(totalFiles);
    return { nextOffset: 0, totalFiles, sourceUpdated: 100 };
}

function fileRecord(id, timestamp = 1) {
    return {
        id,
        metadata: {
            FileName: `${id}.jpg`,
            Directory: 'photos',
            FileType: 'image/jpeg',
            FileSize: 1,
            TimeStamp: timestamp,
        },
    };
}

function getBucketId(fileId) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < fileId.length; index++) {
        hash ^= fileId.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % 64;
}

function fileIdForBucket(bucketId) {
    for (let index = 0; ; index++) {
        const id = `bucket-${bucketId}-candidate-${index}.jpg`;
        if (getBucketId(id) === bucketId) return id;
    }
}

describe('D1 index migration source', () => {
    it('disables the destination before taking the KV snapshot', async () => {
        const events = [];
        const source = await disableDestinationAndReadSource(
            { binding: 'img_url' },
            {},
            {
                async disable() {
                    events.push('disable');
                },
                async readSource() {
                    events.push('read');
                    return { files: [], format: 'test' };
                },
            },
        );

        assert.deepEqual(events, ['disable', 'read']);
        assert.equal(source.format, 'test');
    });

    it('marks the target unavailable without clearing its current rows', async () => {
        const raw = new DatabaseSync(':memory:');
        try {
            raw.exec(schema);
            raw.exec(`
                UPDATE index_state SET ready = 1, source_updated = 1234 WHERE id = 'file_index';
                INSERT INTO file_index (id, name) VALUES ('existing.jpg', 'existing.jpg');
            `);
            const previousRow = raw.prepare('SELECT * FROM file_index').get();

            await markDestinationUnavailable(
                { database: 'cfbed-index' },
                sqliteSqlExecutor(raw),
            );

            const state = raw.prepare('SELECT * FROM index_state').get();
            assert.equal(state.ready, 0);
            assert.equal(state.source_updated, 0);
            assert.equal(state.total_count, 0);
            assert.deepEqual(raw.prepare('SELECT * FROM file_index').get(), previousRow);
            assert.equal(raw.prepare('SELECT total_count FROM index_totals').get().total_count, 1);
        } finally {
            raw.close();
        }
    });

    it('refuses to pause an active hybrid index or one activated after the CLI precheck', async () => {
        for (const raceWithActivation of [false, true]) {
            const raw = new DatabaseSync(':memory:');
            try {
                raw.exec(schema);
                const activate = () => {
                    raw.exec(hybridSchema);
                    raw.exec("INSERT INTO file_index (id, name) VALUES ('hybrid-new.jpg', 'hybrid-new.jpg')");
                };
                if (!raceWithActivation) activate();
                const execute = sqliteSqlExecutor(raw);
                let stateBefore;
                let rowBefore;
                await assert.rejects(
                    markDestinationUnavailable(
                        { database: 'cfbed-index' },
                        (wrangler, file) => {
                            if (raceWithActivation) activate();
                            stateBefore = raw.prepare('SELECT * FROM index_state').get();
                            rowBefore = raw.prepare('SELECT * FROM file_index').get();
                            execute(wrangler, file);
                        },
                    ),
                    /CHECK constraint failed: ready IN \(0, 1\)/,
                );
                assert.deepEqual(raw.prepare('SELECT * FROM index_state').get(), stateBefore);
                assert.deepEqual(raw.prepare('SELECT * FROM file_index').get(), rowBefore);
                assert.equal(raw.prepare('SELECT enabled FROM index_hybrid_state').get().enabled, 1);
                assert.equal(raw.prepare('SELECT total_count FROM index_totals').get().total_count, 1);
            } finally {
                raw.close();
            }
        }
    });

    it('parses D1 JSON query output used for checkpoints and reconciliation', () => {
        const output = `
Executing on remote database cfbed-index:
[
  {
    "results": [{"phase": "importing", "next_offset": 200}],
    "success": true
  }
]
`;
        assert.deepEqual(parseD1QueryOutput(output), [
            { phase: 'importing', next_offset: 200 },
        ]);
        assert.deepEqual(
            parseD1QueryOutput('[{"success":true,"results":[]}]'),
            [],
        );
    });

    it('handles absent local and remote KV keys while preserving other source failures', async () => {
        const wrangler = {
            binding: 'img_url', scope: '--local', config: [], environment: [], persist: [],
        };
        assert.equal(await readKv(wrangler, PENDING_KEY, () => 'Value not found'), null);
        assert.equal(await readKv(wrangler, PENDING_KEY, () => ''), null);
        assert.equal(await readKv(wrangler, META_KEY, () => '{"totalCount":3}'), '{"totalCount":3}');
        const url = 'https://api.cloudflare.com/client/v4/accounts/example/storage/kv/namespaces/example/values/missing';
        assert.equal(await readKv(wrangler, PENDING_KEY, () => {
            throw new Error(`Failed to fetch ${url} - 404: Not Found`);
        }), null);
        await assert.rejects(readKv(wrangler, PENDING_KEY, () => {
            throw new Error(`Failed to fetch ${url} - 403: Forbidden`);
        }), /403: Forbidden/);
    });

    it('parses the configurable per-run file limit', () => {
        assert.equal(parseArgs(['--max-files-per-run', '7']).maxFilesPerRun, '7');
        assert.throws(
            () => parseArgs(['--max-files-per-run', '--remote']),
            /requires a value/,
        );
    });

    it('rechecks a completed migration without restarting its import', () => {
        assert.deepEqual(
            resolveMigrationResume(
                { phase: 'completed', next_offset: 25 },
                500,
            ),
            {
                completed: true,
                resume: false,
                nextOffset: 500,
            },
        );
        assert.deepEqual(
            resolveMigrationResume(
                { phase: 'importing', next_offset: 250 },
                500,
            ),
            {
                completed: false,
                resume: true,
                nextOffset: 250,
            },
        );
    });

    it('skips row imports when a completed migration is rechecked', async () => {
        const files = [fileRecord('completed-a.jpg'), fileRecord('completed-b.jpg')];
        const prepareSql = [];
        const checkpoint = await prepareMigration(
            {},
            files,
            { sourceUpdated: 200 },
            {
                async readExisting() {
                    return { phase: 'completed', next_offset: 1, started_at: 100 };
                },
                executeSqlFile(_wrangler, file) {
                    prepareSql.push(fs.readFileSync(file, 'utf8'));
                },
            },
        );

        assert.equal(checkpoint.nextOffset, files.length);
        assert.match(prepareSql[0], /'file_index', 'importing', 2,/);
        assert.match(prepareSql[0], /phase = 'importing'/);

        const executions = [];
        const imported = await importRows(
            {},
            files,
            checkpoint,
            2,
            {
                executeSqlFile(_wrangler, file, purpose) {
                    executions.push({
                        purpose,
                        sql: fs.readFileSync(file, 'utf8'),
                    });
                },
            },
        );

        assert.deepEqual(imported, {
            complete: true,
            nextOffset: files.length,
            processed: 0,
        });
        assert.equal(executions.length, 1);
        assert.match(executions[0].purpose, /mark migration phase reconciling/);
        assert.doesNotMatch(executions[0].sql, /INSERT INTO file_index/i);
    });

    it('pauses at the configured file limit and reports progress and estimated writes', async () => {
        const files = Array.from(
            { length: 4 },
            (_, index) => fileRecord(`limited-${index}.jpg`, index),
        );
        const sql = [];
        const result = await importRows(
            { scope: '--local' },
            files,
            {
                nextOffset: 0,
                totalFiles: files.length,
                sourceUpdated: 100,
            },
            2,
            {
                executeSqlFile(_wrangler, file) {
                    sql.push(fs.readFileSync(file, 'utf8'));
                },
            },
        );

        assert.deepEqual(result, {
            complete: false,
            nextOffset: 2,
            processed: 2,
        });
        assert.equal(sql.length, 1);
        assert.match(sql[0], /next_offset\s*=\s*2/);
        assert.match(sql[0], /limited-0\.jpg/);
        assert.match(sql[0], /limited-1\.jpg/);
        assert.doesNotMatch(sql[0], /limited-2\.jpg/);

        const logs = [];
        const originalLog = console.log;
        console.log = (...values) => logs.push(values.join(' '));
        try {
            reportPausedMigration(
                { scope: '--local' },
                {
                    detail: `import checkpoint ${result.nextOffset}/${files.length}`,
                    filesCompleted: result.nextOffset,
                    totalFiles: files.length,
                    estimatedRowsWritten: 15,
                },
            );
        } finally {
            console.log = originalLog;
        }
        assert.ok(logs.some(line => /2\/4 files completed/.test(line)));
        assert.ok(logs.some(line => /Estimated rows_written for this run: about 15/.test(line)));
    });

    it('reads journals and receipts before the final destination snapshot', async () => {
        const events = [];
        const snapshot = await readFinalMigrationSnapshot(
            {},
            [],
            {
                async readCurrentKvState() {
                    events.push('journals-and-receipts');
                    return {
                        listed: [],
                        operations: [{
                            id: 'operation-1',
                            type: 'add',
                            data: {
                                fileId: 'current.jpg',
                                metadata: fileRecord('current.jpg').metadata,
                            },
                        }],
                        appliedOperationIds: [],
                    };
                },
                async readDestinationRows() {
                    events.push('destination-rows');
                    return [{ id: 'current.jpg' }];
                },
            },
        );

        assert.deepEqual(events, ['journals-and-receipts', 'destination-rows']);
        assert.deepEqual(snapshot.files.map(file => file.id), ['current.jpg']);
        assert.deepEqual(snapshot.operationIds, ['operation-1']);
        assert.deepEqual(snapshot.destinationRows, [{ id: 'current.jpg' }]);
    });

    it('reads the v2 bucket layout and overlays the pending queue', async () => {
        const bucket17Key = `${BUCKET_PREFIX}17`;
        const bucket3Key = `${BUCKET_PREFIX}3`;
        const values = new Map([
            [bucket17Key, JSON.stringify([fileRecord('first', 100)])],
            [bucket3Key, JSON.stringify([fileRecord('second', 200)])],
            [PENDING_KEY, JSON.stringify({
                version: 1,
                operations: [{
                    id: 'pending-1',
                    type: 'add',
                    data: { fileId: 'pending', metadata: fileRecord('pending', 300).metadata },
                }],
            })],
        ]);

        const source = await readIndexSource({
            metaRaw: JSON.stringify({
                storageVersion: 2,
                bucketIds: [17, 3],
                totalCount: 2,
                lastUpdated: 1234,
                lastOperationId: null,
            }),
            pendingRaw: values.get(PENDING_KEY),
            keys: [META_KEY, bucket17Key, bucket3Key, PENDING_KEY],
            readKv: async key => values.get(key) ?? null,
        });

        assert.equal(source.format, 'KV v2 buckets');
        assert.equal(source.sourceUpdated, 1234);
        assert.deepEqual(source.files.map(file => file.id), ['pending', 'second', 'first']);
    });

    it('strictly validates and reads a v3 bucket snapshot', async () => {
        const fileId = fileIdForBucket(0);
        const bucketKey = `${BUCKET_PREFIX}0_vrevision`;
        const source = await readIndexSource({
            metaRaw: JSON.stringify({
                storageVersion: 3,
                bucketIds: [0],
                bucketKeys: { 0: bucketKey },
                chunkCount: 1,
                totalCount: 1,
                lastUpdated: 1234,
            }),
            keys: [META_KEY, bucketKey],
            readKv: async key => key === bucketKey
                ? JSON.stringify([fileRecord(fileId, 123)])
                : null,
        });

        assert.equal(source.format, 'KV v3 staged buckets');
        assert.deepEqual(source.files.map(file => file.id), [fileId]);
    });

    it('rejects v3 files stored in a different bucket than the metadata declares', async () => {
        const fileId = fileIdForBucket(1);
        const bucketKey = `${BUCKET_PREFIX}0_vrevision`;
        await assert.rejects(
            readIndexSource({
                metaRaw: JSON.stringify({
                    storageVersion: 3,
                    bucketIds: [0],
                    bucketKeys: { 0: bucketKey },
                    chunkCount: 1,
                    totalCount: 1,
                }),
                keys: [META_KEY, bucketKey],
                readKv: async key => key === bucketKey
                    ? JSON.stringify([fileRecord(fileId, 123)])
                    : null,
            }),
            /stored in the wrong bucket 0/,
        );
    });

    it('rejects duplicate file ids instead of silently overwriting one', async () => {
        const fileId = fileIdForBucket(0);
        const bucketKey = `${BUCKET_PREFIX}0_vrevision`;
        await assert.rejects(
            readIndexSource({
                metaRaw: JSON.stringify({
                    storageVersion: 3,
                    bucketIds: [0],
                    bucketKeys: { 0: bucketKey },
                    chunkCount: 1,
                    totalCount: 2,
                }),
                keys: [META_KEY, bucketKey],
                readKv: async key => key === bucketKey
                    ? JSON.stringify([
                        fileRecord(fileId, 100),
                        fileRecord(fileId, 200),
                    ])
                    : null,
            }),
            /duplicate file id/,
        );
    });

    it('requires v3 bucketIds to match the bucketKeys map', async () => {
        const bucketKey = `${BUCKET_PREFIX}0_vrevision`;
        await assert.rejects(
            readIndexSource({
                metaRaw: JSON.stringify({
                    storageVersion: 3,
                    bucketIds: [1],
                    bucketKeys: { 0: bucketKey },
                    chunkCount: 1,
                    totalCount: 0,
                }),
                keys: [META_KEY, bucketKey],
                readKv: async () => '[]',
            }),
            /bucketIds do not match bucketKeys/,
        );
    });

    it('keeps compatibility with the previous numbered chunk layout', async () => {
        const firstKey = `${LEGACY_PREFIX}0`;
        const secondKey = `${LEGACY_PREFIX}1`;
        const values = new Map([
            [firstKey, JSON.stringify([fileRecord('old-first', 10)])],
            [secondKey, JSON.stringify([fileRecord('old-second', 20)])],
        ]);

        const source = await readIndexSource({
            metaRaw: JSON.stringify({
                chunkCount: 2,
                totalCount: 2,
                lastUpdated: 4321,
            }),
            keys: [META_KEY, firstKey, secondKey],
            readKv: async key => values.get(key) ?? null,
        });

        assert.equal(source.format, 'KV v1 chunks');
        assert.deepEqual(source.files.map(file => file.id), ['old-second', 'old-first']);
    });

    it('rejects a v2 metadata snapshot that references a missing bucket', async () => {
        await assert.rejects(
            readIndexSource({
                metaRaw: JSON.stringify({
                    storageVersion: 2,
                    bucketIds: [3, 17],
                }),
                keys: [META_KEY, `${BUCKET_PREFIX}3`],
                readKv: async key => key.endsWith('3') ? JSON.stringify([fileRecord('present')]) : null,
            }),
            /bucket_17/
        );
    });

    it('refuses to mark an empty source ready unless --allow-empty was selected', async () => {
        const input = {
            metaRaw: JSON.stringify({
                storageVersion: 2,
                bucketIds: [],
                totalCount: 0,
            }),
            keys: [META_KEY],
            readKv: async () => null,
        };

        await assert.rejects(readIndexSource(input), /contains 0 files/);
        const allowed = await readIndexSource(input, { allowEmpty: true });
        assert.equal(allowed.files.length, 0);
    });

    it('renders NUL-containing search keys as valid SQLite expressions', () => {
        assert.equal(
            quoteSql("new.webp\0pending/new.webp"),
            "'new.webp' || char(0) || 'pending/new.webp'",
        );
        assert.equal(
            quoteSql("owner's\0pending"),
            "'owner''s' || char(0) || 'pending'",
        );
    });

    it('preserves legacy rows that have no file metadata during the final scan', () => {
        const files = buildCurrentKvFiles(
            [
                { name: 'legacy.jpg', metadata: null },
                { name: 'current.jpg', metadata: fileRecord('current.jpg', 200).metadata },
                { name: 'unrelated.jpg', metadata: null },
                { name: 'manage@index@meta', metadata: null },
            ],
            [
                { id: 'legacy.jpg', metadata: null },
                fileRecord('deleted.jpg', 300),
            ],
        );

        assert.deepEqual(files.map(file => file.id), ['current.jpg', 'legacy.jpg']);
        assert.deepEqual(files[1].metadata, {});
        assert.equal(files.some(file => file.id === 'deleted.jpg'), false);
        assert.equal(files.some(file => file.id === 'unrelated.jpg'), false);
    });

    it('applies journal changes after the final KV key listing', () => {
        const files = buildCurrentKvFiles(
            [
                { name: 'remove.jpg', metadata: fileRecord('remove.jpg').metadata },
                { name: 'move.jpg', metadata: fileRecord('move.jpg').metadata },
            ],
            [],
            [
                {
                    id: 'remove-op',
                    type: 'remove',
                    data: { fileId: 'remove.jpg' },
                },
                {
                    id: 'move-op',
                    type: 'move',
                    data: {
                        originalFileId: 'move.jpg',
                        newFileId: 'moved.jpg',
                        metadata: fileRecord('moved.jpg', 400).metadata,
                    },
                },
                {
                    id: 'add-op',
                    type: 'add',
                    data: {
                        fileId: 'added.jpg',
                        metadata: fileRecord('added.jpg', 500).metadata,
                    },
                },
            ],
        );

        assert.deepEqual(files.map(file => file.id), ['added.jpg', 'moved.jpg']);
    });

    it('keeps the current metadata inventory even when receipted journals and destination rows are obsolete', () => {
        const movedRow = extractIndexRow(
            'moved.jpg',
            fileRecord('moved.jpg', 400).metadata,
        );
        const alreadyAddedRow = extractIndexRow(
            'already-added.jpg',
            fileRecord('already-added.jpg', 450).metadata,
        );
        const files = buildCurrentKvFiles(
            [
                { name: 'moved.jpg', metadata: fileRecord('moved.jpg', 600).metadata },
                { name: 'already-added.jpg', metadata: fileRecord('already-added.jpg', 650).metadata },
            ],
            [],
            [
                {
                    id: 'applied-remove',
                    type: 'remove',
                    data: { fileId: 'removed.jpg' },
                },
                {
                    id: 'applied-move',
                    type: 'move',
                    data: {
                        originalFileId: 'move.jpg',
                        newFileId: 'moved.jpg',
                        metadata: fileRecord('moved.jpg', 400).metadata,
                    },
                },
                {
                    id: 'applied-add',
                    type: 'add',
                    data: {
                        fileId: 'already-added.jpg',
                        metadata: fileRecord('already-added.jpg', 450).metadata,
                    },
                },
                {
                    id: 'pending-add',
                    type: 'add',
                    data: {
                        fileId: 'pending.jpg',
                        metadata: fileRecord('pending.jpg', 500).metadata,
                    },
                },
            ],
            {
                destinationRows: [
                    movedRow,
                    alreadyAddedRow,
                    extractIndexRow('removed.jpg', fileRecord('removed.jpg').metadata),
                    extractIndexRow('move.jpg', fileRecord('move.jpg').metadata),
                ],
                appliedOperationIds: [
                    'applied-remove',
                    'applied-move',
                    'applied-add',
                ],
            },
        );

        assert.deepEqual(
            files.map(file => file.id),
            ['already-added.jpg', 'moved.jpg', 'pending.jpg'],
        );
        assert.equal(files.some(file => file.id === 'removed.jpg'), false);
        assert.equal(files.some(file => file.id === 'move.jpg'), false);
        assert.equal(files.find(file => file.id === 'moved.jpg').metadata.TimeStamp, 600);
    });

    it('skips a split child when its original migration journal already has a receipt', () => {
        const files = buildCurrentKvFiles([], [], [{
            id: 'old-batch_0',
            parentOperationId: 'old-batch',
            type: 'batch_add',
            data: { files: [{ fileId: 'deleted.jpg', metadata: fileRecord('deleted.jpg').metadata }] },
        }], { appliedOperationIds: ['old-batch'] });
        assert.deepEqual(files, []);
    });

    it('preserves a later re-upload instead of applying an old receipted delete again', () => {
        const files = buildCurrentKvFiles(
            [{
                name: 're-uploaded.jpg',
                metadata: fileRecord('re-uploaded.jpg', 200).metadata,
            }],
            [],
            [{
                id: 'old-remove',
                type: 'remove',
                data: { fileId: 're-uploaded.jpg' },
            }],
            {
                destinationRows: [],
                appliedOperationIds: ['old-remove'],
            },
        );

        assert.deepEqual(files.map(file => file.id), ['re-uploaded.jpg']);
    });

    it('removes deleted and moved IDs from an interrupted stale import without replaying old add journals', async () => {
        const raw = new DatabaseSync(':memory:');
        try {
            raw.exec(schema);
            const db = sqliteBinding(raw);
            await markIndexReady(db, { totalCount: 0, lastUpdated: 1 });
            const records = new Map();
            let failJournalCleanup = true;
            const kv = {
                async get(key) { return records.get(key)?.value ?? null; },
                async put(key, value, options = {}) {
                    records.set(key, { value, metadata: options.metadata ?? null });
                },
                async delete(key) {
                    if (failJournalCleanup && key.startsWith(OPERATION_PREFIX)) {
                        throw new Error('simulated journal cleanup failure');
                    }
                    records.delete(key);
                },
                async list(options = {}) {
                    return {
                        keys: [...records.entries()]
                            .filter(([name]) => name.startsWith(options.prefix || ''))
                            .map(([name, record]) => ({ name, metadata: record.metadata })),
                        list_complete: true,
                    };
                },
            };
            const context = { env: { img_index: db, img_url: kv } };
            const oldFiles = [fileRecord('removed.jpg', 100), fileRecord('move.jpg', 200)];
            const operations = oldFiles.map((file, index) => ({
                id: `old-add-${index}`, type: 'add', timestamp: file.metadata.TimeStamp,
                data: { fileId: file.id, metadata: file.metadata },
            }));
            for (const file of oldFiles) await kv.put(file.id, '', { metadata: file.metadata });
            for (const operation of operations) {
                await kv.put(`${OPERATION_PREFIX}${operation.id}`, JSON.stringify(operation));
            }
            const flushed = await flushPendingOperations(context, 10, { includeLegacyOperations: true });
            assert.equal(flushed.success, true);
            assert.equal(flushed.applied, 2);
            assert.equal(flushed.cleanupFailures.length, 2);

            await kv.delete('removed.jpg');
            assert.equal((await removeFileFromIndex(context, 'removed.jpg')).success, true);
            const moved = fileRecord('moved.jpg', 400);
            await kv.put(moved.id, '', { metadata: moved.metadata });
            await kv.delete('move.jpg');
            assert.equal((await moveFileInIndex(context, 'move.jpg', moved.id, moved.metadata)).success, true);
            assert.deepEqual(raw.prepare('SELECT id FROM file_index').all().map(row => row.id), ['moved.jpg']);

            raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
            const appliedOperationIds = raw.prepare('SELECT operation_id FROM index_applied_ops')
                .all().map(row => row.operation_id);
            const source = await readIndexSource({
                legacyRaw: JSON.stringify({ files: oldFiles }),
                operations, appliedOperationIds, readKv: key => kv.get(key),
            });
            const current = buildCurrentKvFiles((await kv.list()).keys, source.files, operations, {
                appliedOperationIds,
            });
            assert.deepEqual(current.map(file => file.id), ['moved.jpg']);

            const checkpoint = startCheckpoint(raw, current.length);
            // Reproduce a prior interrupted importer that wrote the old bucket
            // rows into the target. Final reconciliation must distrust them.
            raw.exec(renderImportBatchSql(source.files, source.files.length, source.files.length));
            await importRows({}, current, checkpoint, Infinity, { executeSqlFile: sqliteSqlExecutor(raw) });
            const snapshot = await readFinalMigrationSnapshot({}, source.files, {
                async readCurrentKvState() {
                    return { listed: (await kv.list()).keys, operations, appliedOperationIds };
                },
                async readDestinationRows() { return raw.prepare('SELECT * FROM file_index').all(); },
            });
            const plan = buildReconcilePlan(snapshot.files, snapshot.destinationRows);
            assert.deepEqual(plan.deletes.sort(), ['move.jpg', 'removed.jpg']);
            await applyReconcilePlan({}, plan, snapshot.files.length, Infinity, sqliteSqlExecutor(raw));
            raw.exec(renderReadySql(100, snapshot.operationIds));

            failJournalCleanup = false;
            const replay = await flushPendingOperations(context, 10, { includeLegacyOperations: true });
            assert.equal(replay.success, true);
            assert.equal(replay.applied, 0);
            assert.deepEqual(raw.prepare('SELECT id FROM file_index').all().map(row => row.id), ['moved.jpg']);
            assert.equal(raw.prepare("SELECT total_count FROM index_totals WHERE id = 'file_index'").get().total_count, 1);
            assert.equal(raw.prepare("SELECT ready FROM index_state WHERE id = 'file_index'").get().ready, 1);
            assert.equal((await kv.list({ prefix: OPERATION_PREFIX })).keys.length, 0);
        } finally {
            raw.close();
        }
    });

    it('keeps the D1 index unavailable when an operation journal is malformed', async () => {
        const db = new DatabaseSync(':memory:');
        try {
            db.exec(schema);
            await assert.rejects(
                readMigrationOperations(
                    { binding: 'img_url' },
                    {
                        listKvEntries: async () => [{
                            name: `${OPERATION_PREFIX}broken`,
                        }],
                        readKv: async () => '{"type":"add","data":',
                    },
                ),
                /Malformed operation journal manage@index@operation_broken/,
            );
            assert.equal(
                db.prepare(
                    "SELECT ready FROM index_state WHERE id = 'file_index'",
                ).get().ready,
                0,
            );
        } finally {
            db.close();
        }
    });

    it('keeps the D1 index unavailable when the pending queue is malformed', async () => {
        await assert.rejects(
            readMigrationOperations(
                { binding: 'img_url' },
                {
                    listKvEntries: async () => [],
                    readKv: async (_wrangler, key) =>
                        key === PENDING_KEY ? '{"operations":' : null,
                },
            ),
            /Malformed pending queue manage@index@pending/,
        );
    });

    it('estimates paused-trigger row writes for a 50,000-file migration', () => {
        const files = Array.from(
            { length: 50_000 },
            (_, index) => fileRecord(`file-${index}.jpg`, index),
        );
        const db = new DatabaseSync(':memory:');
        let indexes;
        try {
            db.exec(schema);
            indexes = db.prepare('PRAGMA index_list(file_index)').all();
        } finally {
            db.close();
        }
        assert.equal(indexes.length, 6);

        const estimate = estimateMigrationRowWrites(files, {
            fileIndexCount: indexes.length,
        });

        assert.equal(estimate.fileRows, 50_000);
        assert.equal(estimate.fileIndexCount, 6);
        assert.equal(estimate.fileIndexRows, 300_000);
        assert.equal(estimate.checkpointRows, 500);
        assert.equal(estimate.approxImportWrites, 350_500);
        assert.equal(estimate.aggregateRewriteRows, 15);
        assert.equal(estimate.approxWrites, 350_515);
        assert.equal(estimate.approxOnlineInsertWrites, 850_000);
    });

    it('imports rows with a checkpoint without clearing the target table', () => {
        const sql = renderImportBatchSql(
            [fileRecord('one.jpg'), fileRecord('two.jpg')],
            2,
            2,
            { sourceUpdated: 1234 },
        );

        assert.match(sql, /INSERT INTO file_index/);
        assert.match(sql, /UPDATE index_migration_state/);
        assert.match(sql, /next_offset = 2/);
        assert.match(sql, /source_updated = 1234/);
        assert.doesNotMatch(sql, /DELETE\s+FROM\s+file_index/i);
    });

    it('resumes bounded SQLite imports and skips unchanged file-row rewrites', async () => {
        const raw = new DatabaseSync(':memory:');
        try {
            raw.exec(schema);
            const files = Array.from({ length: 4 }, (_, index) => fileRecord(`resume-${index}.jpg`, index));
            const checkpoint = startCheckpoint(raw, files.length);
            const hooks = { executeSqlFile: sqliteSqlExecutor(raw) };
            const first = await importRows({}, files, checkpoint, 2, hooks);
            assert.equal(first.complete, false);
            assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 2);
            assert.equal(raw.prepare('SELECT next_offset FROM index_migration_state').get().next_offset, 2);
            assert.equal(raw.prepare('SELECT ready FROM index_state').get().ready, 0);

            const second = await importRows({}, files, { ...checkpoint, nextOffset: first.nextOffset }, 2, hooks);
            assert.equal(second.complete, true);
            assert.equal(second.processed, 2);
            assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 4);
            assert.equal(raw.prepare('SELECT phase FROM index_migration_state').get().phase, 'reconciling');
            assert.equal(raw.prepare('SELECT ready FROM index_state').get().ready, 0);

            const before = raw.prepare('SELECT total_changes() AS count').get().count;
            raw.exec(renderImportBatchSql(files, files.length, files.length, checkpoint));
            const after = raw.prepare('SELECT total_changes() AS count').get().count;
            assert.equal(after - before, 1, 'Only the durable checkpoint is rewritten for identical rows');
        } finally {
            raw.close();
        }
    });

    it('pauses reconciliation and recalculates only the remaining SQLite changes on resume', async () => {
        const raw = new DatabaseSync(':memory:');
        try {
            raw.exec(schema);
            startCheckpoint(raw, 2);
            raw.exec(renderImportBatchSql([fileRecord('obsolete.jpg')], 2, 2));
            const expected = [fileRecord('current-a.jpg', 100), fileRecord('current-b.jpg', 200)];
            const readPlan = () => buildReconcilePlan(expected, raw.prepare('SELECT * FROM file_index').all());
            const first = await applyReconcilePlan({}, readPlan(), 2, 1, sqliteSqlExecutor(raw));
            assert.deepEqual(first, { complete: false, processed: 1 });
            assert.equal(raw.prepare('SELECT ready FROM index_state').get().ready, 0);
            assert.equal(raw.prepare('SELECT phase FROM index_migration_state').get().phase, 'reconciling');
            const remaining = readPlan();
            assert.equal(remaining.unchanged, 1);
            assert.equal(remaining.upserts.length, 1);
            assert.deepEqual(remaining.deletes, ['obsolete.jpg']);
            const second = await applyReconcilePlan({}, remaining, 2, 2, sqliteSqlExecutor(raw));
            assert.deepEqual(second, { complete: true, processed: 2 });
            raw.exec(renderReadySql(100));
            assert.deepEqual(raw.prepare('SELECT id FROM file_index ORDER BY id').all().map(row => row.id), [
                'current-a.jpg', 'current-b.jpg',
            ]);
            assert.equal(raw.prepare('SELECT total_count FROM index_totals').get().total_count, 2);
        } finally {
            raw.close();
        }
    });

    it('reports an oversized D1 statement before attempting the migration batch', () => {
        const oversized = fileRecord('oversized.jpg');
        oversized.metadata.Tags = ['x'.repeat(120 * 1024)];

        assert.throws(
            () => renderImportBatchSql([oversized], 1, 1, { sourceUpdated: 1 }),
            /D1 statement for file oversized\.jpg is .*safety limit/,
        );
    });

    it('reconciles adds, updates, unchanged rows and deletes', () => {
        const current = [
            fileRecord('same.jpg', 100),
            {
                id: 'changed.jpg',
                metadata: {
                    ...fileRecord('changed.jpg', 200).metadata,
                    Directory: 'new/',
                },
            },
            fileRecord('added.jpg', 300),
        ];
        const destinationRows = [
            extractIndexRow('same.jpg', fileRecord('same.jpg', 100).metadata),
            extractIndexRow('changed.jpg', fileRecord('changed.jpg', 200).metadata),
            extractIndexRow('deleted.jpg', fileRecord('deleted.jpg', 50).metadata),
        ];

        const plan = buildReconcilePlan(current, destinationRows);
        assert.deepEqual(
            plan.upserts.map(row => row.id).sort(),
            ['added.jpg', 'changed.jpg'],
        );
        assert.deepEqual(plan.deletes, ['deleted.jpg']);
        assert.equal(plan.unchanged, 1);
    });

    it('publishes exact aggregates only after the import is complete', () => {
        const db = new DatabaseSync(':memory:');
        try {
            db.exec(schema);
            db.prepare(`
                INSERT INTO index_migration_state
                    (id, phase, next_offset, total_files, source_updated,
                     started_at, updated_at, completed_at)
                VALUES ('file_index', 'reconciling', 1, 1, 999, 1, 1, 0)
            `).run();
            db.exec(renderImportBatchSql(
                [fileRecord('ready.jpg', 100)],
                1,
                1,
                { sourceUpdated: 999 },
            ));

            const sql = renderReadySql(999, ['journal-add', 'journal-remove']);
            const readyPause = sql.indexOf('SET ready = 0');
            const receiptInsert = sql.indexOf(
                'INSERT OR IGNORE INTO index_applied_ops',
            );
            const aggregateDelete = sql.indexOf('DELETE FROM index_totals');
            const readyPublish = sql.indexOf('ready = 1');
            assert.ok(readyPause >= 0 && readyPause < aggregateDelete);
            assert.ok(receiptInsert >= 0 && receiptInsert < readyPublish);
            assert.ok(aggregateDelete < readyPublish);

            db.exec(sql);
            const state = db.prepare(
                "SELECT schema_version, ready, source_updated, total_count FROM index_state WHERE id = 'file_index'",
            ).get();
            const totals = db.prepare(
                "SELECT total_count, revision FROM index_totals WHERE id = 'file_index'",
            ).get();
            const migration = db.prepare(
                "SELECT phase FROM index_migration_state WHERE id = 'file_index'",
            ).get();
            const receipts = db.prepare(
                'SELECT operation_id FROM index_applied_ops ORDER BY operation_id',
            ).all();

            assert.deepEqual({ ...state }, {
                schema_version: 2,
                ready: 1,
                source_updated: 999,
                total_count: 1,
            });
            assert.equal(totals.total_count, 1);
            assert.equal(totals.revision, 2);
            assert.equal(migration.phase, 'completed');
            assert.deepEqual(
                receipts.map(row => row.operation_id),
                ['journal-add', 'journal-remove'],
            );
        } finally {
            db.close();
        }
    });
});
