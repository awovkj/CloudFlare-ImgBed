import assert from 'node:assert/strict';
import {
    addFileToIndex,
    deleteAllOperations,
    getDirectoryTree,
    getIndexInfo,
    getIndexMeta,
    getIndexStorageStats,
    mergeOperationsToIndex,
    moveFileInIndex,
    readIndex,
    rebuildIndex,
    reconcileIndexMetadata,
    removeFileFromIndex,
    runIndexMaintenance,
} from '../functions/utils/indexManager.js';
import { advanceWorkerIndexRebuild } from '../functions/utils/indexWorkerRebuild.js';
import { assertFullIndexMigrationAllowed } from '../scripts/migrate-index-to-d1.mjs';
import { getD1QueryBudget, withD1QueryBudget } from '../functions/utils/d1QueryBudget.js';
import { appendPendingOperations, createIndexOperation, flushPendingOperations } from '../functions/utils/indexPending.js';
import { queryIndexStats } from '../functions/utils/indexQuery.js';
import { onRequest as quotaRequest } from '../functions/api/manage/quota.js';
import { onRequest as configListRequest } from '../functions/api/manage/cusConfig/list.js';
import { onRequest as configFilesRequest } from '../functions/api/manage/cusConfig/files.js';
import { fetchUploadConfig } from '../functions/utils/sysConfig.js';
import { createHybridFixture, hybridMetadata } from './helpers/hybrid-fixture.js';

describe('no-migration hybrid index workflows', () => {
    let fixture;
    afterEach(() => fixture?.indexDb.close());

    async function setup() {
        fixture = await createHybridFixture([
            { id: 'old/a.jpg', metadata: hybridMetadata('old/a.jpg', 100) },
            { id: 'old/b.jpg', metadata: hybridMetadata('old/b.jpg', 200) },
        ]);
        return fixture;
    }

    it('keeps old files visible with an empty D1 index and writes new files without changing legacy buckets', async () => {
        const { kv, indexDb, context } = await setup();
        const before = kv.indexSnapshot();
        const oldPage = await readIndex(context, { count: -1, includeSubdirFiles: true });
        assert.equal(oldPage.success, true);
        assert.deepEqual(oldPage.files.map(file => file.id), ['old/b.jpg', 'old/a.jpg']);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
        const bucketReads = kv.getCalls.filter(key => typeof key === 'string' && key.startsWith('manage@index@bucket_')).length;

        const metadata = hybridMetadata('new/c.jpg', 300);
        await kv.put('new/c.jpg', 'new-reference', { metadata });
        assert.equal((await addFileToIndex(context, 'new/c.jpg', metadata)).success, true);
        const page = await readIndex(context, { count: 2, includeSubdirFiles: true });
        assert.deepEqual(page.files.map(file => file.id), ['new/c.jpg', 'old/b.jpg']);
        assert.equal(page.totalCount, 3);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        assert.deepEqual(kv.indexSnapshot(), before);
        assert.equal(kv.getCalls.filter(key => typeof key === 'string' && key.startsWith('manage@index@bucket_')).length, bucketReads);
    });

    it('moves an old KV-only file into a D1 override and hides its source ID without importing other old files', async () => {
        const { kv, indexDb, context } = await setup();
        const before = kv.indexSnapshot();
        const metadata = hybridMetadata('renamed/a.jpg', 100, { Tags: ['changed'] });
        await kv.put('renamed/a.jpg', 'source-reference', { metadata });
        assert.equal((await moveFileInIndex(context, 'old/a.jpg', 'renamed/a.jpg', metadata)).success, true);
        await kv.delete('old/a.jpg');
        const page = await readIndex(context, { count: -1, includeSubdirFiles: true });
        assert.deepEqual(page.files.map(file => file.id), ['old/b.jpg', 'renamed/a.jpg']);
        assert.deepEqual(page.directories.sort(), ['old', 'renamed']);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM index_hybrid_tombstones WHERE id = ?').get('old/a.jpg').count, 1);
        assert.deepEqual(kv.indexSnapshot(), before);
    });

    for (const type of ['move', 'batch_move']) {
        it(`keeps legacy sources visible after a metadata-free ${type} fails and retries after targets exist`, async () => {
            const { kv, indexDb, context } = await setup();
            const before = kv.indexSnapshot();
            const moves = [{ originalFileId: 'old/a.jpg', newFileId: 'new/a.jpg' }];
            if (type === 'batch_move') moves.push({ originalFileId: 'old/b.jpg', newFileId: 'new/b.jpg' });
            const operation = createIndexOperation(
                type,
                type === 'move' ? moves[0] : { operations: moves },
                `metadata-free-${type}`,
                500,
            );
            assert.equal((await appendPendingOperations(context, [operation])).success, true);
            assert.equal((await flushPendingOperations(context)).success, false);
            assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM index_hybrid_tombstones').get().count, 0);
            assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops WHERE operation_id = ?').get(operation.id).count, 0);

            let page = await readIndex(context, { count: -1, includeSubdirFiles: true });
            assert.equal(page.success, true);
            assert.deepEqual(page.files.map(file => file.id), ['old/b.jpg', 'old/a.jpg']);
            assert.ok(kv.values.has(`manage@index@operation_${operation.id}`));
            assert.deepEqual(kv.indexSnapshot(), before);

            for (const move of moves) {
                const metadata = hybridMetadata(move.newFileId, 600);
                await kv.put(move.newFileId, 'recovered-reference', { metadata });
                await addFileToIndex(context, move.newFileId, metadata);
                await kv.delete(move.originalFileId);
            }
            page = await readIndex(context, { count: -1, includeSubdirFiles: true });
            assert.equal(page.success, true);
            assert.ok(moves.every(move => !page.files.some(file => file.id === move.originalFileId)));
            assert.ok(moves.every(move => page.files.some(file => file.id === move.newFileId)));
            assert.equal((await flushPendingOperations(context, 500, { includeLegacyOperations: true })).success, true);
            assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM index_hybrid_tombstones').get().count, moves.length);
            assert.equal(kv.values.has(`manage@index@operation_${operation.id}`), false);
            assert.deepEqual(kv.indexSnapshot(), before);
        });
    }

    it('counts both stores once for quotas, storage statistics and directory information', async () => {
        const { kv, indexDb, context } = await setup();
        const before = kv.indexSnapshot();
        const changedMetadata = hybridMetadata('old/a.jpg', 100, {
            FileSize: 3,
            FileSizeBytes: 3 * 1048576,
            Channel: 'TelegramNew',
            ChannelName: 'cold',
            Tags: ['updated'],
        });
        await kv.put('old/a.jpg', 'updated-reference', { metadata: changedMetadata });
        await addFileToIndex(context, 'old/a.jpg', changedMetadata);
        const addedMetadata = hybridMetadata('new/c.jpg', 300, {
            FileSize: 2,
            FileSizeBytes: 2 * 1048576,
        });
        await kv.put('new/c.jpg', 'new-reference', { metadata: addedMetadata });
        await addFileToIndex(context, 'new/c.jpg', addedMetadata);

        const meta = await getIndexMeta(context);
        assert.equal(meta.success, true);
        assert.equal(meta.source, 'hybrid');
        assert.equal(meta.totalCount, 3);
        assert.equal(meta.totalSizeMB, 6);
        assert.deepEqual(meta.channelStats, {
            R2_env: { usedMB: 3, fileCount: 2 },
            cold: { usedMB: 3, fileCount: 1 },
        });
        const stats = await queryIndexStats(context);
        assert.equal(stats.totalFiles, 3);
        assert.equal(stats.totalSize, 6);
        const storage = await getIndexStorageStats(context);
        assert.equal(storage.success, true);
        assert.equal(storage.source, 'hybrid');
        assert.equal(storage.totalCount, 3);
        assert.equal(storage.totalSizeMB, 6);
        const info = await getIndexInfo(context);
        assert.equal(info.totalFiles, 3);
        assert.deepEqual(info.channelStats, { CloudflareR2: 2, Telegram: 1 });
        assert.deepEqual((await getDirectoryTree(context)).map(directory => directory.path), ['new/', 'old/']);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 2);
        assert.deepEqual(kv.indexSnapshot(), before);
    });

    it('hydrates full metadata from the merged IDs while preserving the complete mixed list', async () => {
        const { kv, context } = await setup();
        const metadata = hybridMetadata('new/full.jpg', 300, {
            Channel: 'TelegramNew',
            TelegramFileId: 'provider-only-field',
        });
        await kv.put('new/full.jpg', 'file-reference', { metadata });
        await addFileToIndex(context, 'new/full.jpg', metadata);
        const page = await readIndex(context, {
            count: -1,
            includeSubdirFiles: true,
            requireFullMetadata: true,
        });
        assert.equal(page.success, true);
        assert.deepEqual(page.files.map(file => file.id), ['new/full.jpg', 'old/b.jpg', 'old/a.jpg']);
        assert.equal(page.files[0].metadata.TelegramFileId, 'provider-only-field');
        assert.equal(page.files[0].indexMetadataOnly, undefined);
    });

    it('keeps deletion markers when a removed old file is re-added and later removed again', async () => {
        const { context, indexDb } = await setup();
        assert.equal((await removeFileFromIndex(context, 'old/a.jpg')).success, true);
        let page = await readIndex(context, { count: -1, includeSubdirFiles: true });
        assert.deepEqual(page.files.map(file => file.id), ['old/b.jpg']);
        assert.equal((await addFileToIndex(context, 'old/a.jpg', hybridMetadata('old/a.jpg', 400))).success, true);
        page = await readIndex(context, { count: -1, includeSubdirFiles: true });
        assert.deepEqual(page.files.map(file => file.id), ['old/a.jpg', 'old/b.jpg']);
        assert.equal((await removeFileFromIndex(context, 'old/a.jpg')).success, true);
        page = await readIndex(context, { count: -1, includeSubdirFiles: true });
        assert.deepEqual(page.files.map(file => file.id), ['old/b.jpg']);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM index_hybrid_tombstones').get().count, 1);
    });

    it('replays failed new writes through Cron while avoiding a full metadata import', async () => {
        const { kv, indexDb, context, env } = await setup();
        const before = kv.indexSnapshot();
        const metadata = hybridMetadata('new/pending.jpg', 500);
        await kv.put('new/pending.jpg', 'source-reference', { metadata });
        indexDb.failWrites = true;
        assert.equal((await addFileToIndex(context, 'new/pending.jpg', metadata)).success, true);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
        indexDb.failWrites = false;
        kv.listHook = options => {
            assert.equal(options.prefix, 'manage@index@operation_', 'hybrid Cron must not list all metadata');
        };
        const scoped = withD1QueryBudget(env);
        const result = await runIndexMaintenance({ ...context, env: scoped }, { includeLegacyOperations: true, reconcileMetadata: true });
        assert.equal(result.success, true);
        assert.equal(result.reconciliationSkipped, true);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        assert.equal(indexDb.raw.prepare("SELECT COUNT(*) AS count FROM file_index WHERE id LIKE 'old/%'").get().count, 0);
        assert.deepEqual(kv.indexSnapshot(), before);
        assert.equal(getD1QueryBudget(scoped).used <= 45, true);
        assert.equal((await reconcileIndexMetadata(context)).reason, 'LEGACY_DATA_NOT_MIGRATED');
    });

    it('retains journals while hybrid is paused and refuses an incomplete read or fallback bucket merge', async () => {
        const { kv, indexDb, context } = await setup();
        const before = kv.indexSnapshot();
        indexDb.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
        assert.equal((await addFileToIndex(context, 'new/paused.jpg', hybridMetadata('new/paused.jpg', 600))).success, true);
        assert.equal((await mergeOperationsToIndex(context)).reason, 'HYBRID_INDEX_PAUSED');
        assert.equal((await runIndexMaintenance(context, { includeLegacyOperations: true })).reason, 'HYBRID_INDEX_PAUSED');
        const page = await readIndex(context, { count: -1, includeSubdirFiles: true });
        assert.equal(page.success, false);
        assert.equal(page.errorCode, 'HYBRID_INDEX_NOT_READY');
        await assert.rejects(getDirectoryTree(context), error => error.code === 'HYBRID_INDEX_NOT_READY');
        assert.deepEqual(kv.indexSnapshot(), before);
        assert.equal([...kv.values.keys()].some(key => key.startsWith('manage@index@operation_')), true);
    });

    it('groups full metadata from both stores and reports a paused custom-config read as an error', async () => {
        const { kv, indexDb, context } = await setup();
        const ip = '10.0.0.1';
        for (const id of ['old/a.jpg', 'old/b.jpg']) {
            kv.metadata.set(id, { ...kv.metadata.get(id), UploadIP: ip, UploadAddress: 'fixture' });
        }
        const metadata = hybridMetadata('new/config.jpg', 500, { UploadIP: ip, UploadAddress: 'fixture' });
        await kv.put('new/config.jpg', 'source-reference', { metadata });
        await addFileToIndex(context, 'new/config.jpg', metadata);
        const listContext = {
            ...context, request: new Request('https://fixture.test/api/manage/cusConfig/list'),
        };
        const filesContext = {
            ...context, request: new Request(`https://fixture.test/api/manage/cusConfig/files?ip=${ip}`),
        };

        const grouped = await configListRequest(listContext);
        assert.equal(grouped.status, 200);
        assert.deepEqual((await grouped.json()).map(group => [group.ip, group.count]), [[ip, 3]]);
        const files = await configFilesRequest(filesContext);
        assert.equal(files.status, 200);
        const payload = await files.json();
        assert.equal(payload.total, 3);
        assert.deepEqual(payload.data.map(file => file.id), ['new/config.jpg', 'old/b.jpg', 'old/a.jpg']);

        const before = kv.indexSnapshot();
        indexDb.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
        for (const [handler, requestContext] of [[configListRequest, listContext], [configFilesRequest, filesContext]]) {
            const response = await handler(requestContext);
            assert.equal(response.status, 500);
            assert.equal((await response.json()).success, false);
        }
        assert.deepEqual(kv.indexSnapshot(), before);
    });

    it('keeps uncommitted hybrid journals during explicit cleanup and deletes them only after replay', async () => {
        const { kv, indexDb, context } = await setup();
        const before = kv.indexSnapshot();
        indexDb.failWrites = true;
        await addFileToIndex(context, 'new/cleanup.jpg', hybridMetadata('new/cleanup.jpg', 400));
        const journals = [...kv.values.keys()].filter(key => key.startsWith('manage@index@operation_'));
        assert.equal(journals.length, 1);
        indexDb.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
        const paused = await deleteAllOperations(context);
        assert.equal(paused.reason, 'HYBRID_INDEX_PAUSED');
        assert.equal(kv.values.has(journals[0]), true);
        indexDb.raw.exec("UPDATE index_state SET ready = 1 WHERE id = 'file_index'");
        const failed = await deleteAllOperations(context);
        assert.equal(failed.success, false);
        assert.equal(failed.hasMore, true);
        assert.equal(kv.values.has(journals[0]), true);
        indexDb.failWrites = false;
        const recovered = await deleteAllOperations(context);
        assert.equal(recovered.success, true);
        assert.equal(kv.values.has(journals[0]), false);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        assert.deepEqual(kv.indexSnapshot(), before);
    });

    it('recalculates hybrid quota without rebuilding legacy data and reports paused reads as errors', async () => {
        const { kv, indexDb, context } = await setup();
        const before = kv.indexSnapshot();
        const metadata = hybridMetadata('new/quota.jpg', 300);
        await kv.put('new/quota.jpg', 'source-reference', { metadata });
        await addFileToIndex(context, 'new/quota.jpg', metadata);
        kv.listHook = () => { throw new Error('quota must not enumerate or rebuild metadata'); };
        const response = await quotaRequest({
            ...context,
            request: new Request('https://fixture.test/api/manage/quota', { method: 'POST' }),
        });
        assert.equal(response.status, 200);
        const quota = await response.json();
        assert.equal(quota.success, true);
        assert.equal(quota.source, 'hybrid');
        assert.equal(quota.totalCount, 3);
        assert.equal(quota.totalSizeMB, 3);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        assert.deepEqual(kv.indexSnapshot(), before);

        indexDb.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");
        const failed = await quotaRequest({
            ...context,
            request: new Request('https://fixture.test/api/manage/quota'),
        });
        assert.equal(failed.status, 500);
        assert.equal((await failed.json()).success, false);
    });

    it('shares one mixed quota read across four provider groups within the request budget', async () => {
        const groups = ['cfr2', 's3', 'huggingface', 'webdav'];
        fixture = await createHybridFixture(groups.map((group, index) => ({
            id: `legacy/${group}.bin`,
            metadata: hybridMetadata(`legacy/${group}.bin`, index + 100, {
                ChannelName: `${group}_quota`,
                FileSize: 512,
                FileSizeBytes: 512 * 1048576,
            }),
        })));
        const { kv, indexDb, context, env } = fixture;
        const metadata = hybridMetadata('new/quota.bin', 500, {
            ChannelName: 'cfr2_quota',
            FileSize: 600,
            FileSizeBytes: 600 * 1048576,
        });
        await kv.put('new/quota.bin', 'reference', { metadata });
        await addFileToIndex(context, 'new/quota.bin', metadata);
        const settings = Object.fromEntries(groups.map(group => [group, {
            channels: [{
                name: `${group}_quota`,
                enabled: true,
                quota: { enabled: true, limitGB: 1, threshold: 95 },
            }],
        }]));
        await kv.put('manage@sysConfig@upload', JSON.stringify(settings));
        const before = indexDb.apiCalls;
        const scoped = withD1QueryBudget(env);
        const config = await fetchUploadConfig(scoped, { ...context, env: scoped });
        assert.deepEqual(config.cfr2.channels, []);
        for (const group of groups.slice(1)) {
            assert.equal(config[group].channels.length, 1);
        }
        assert.equal(indexDb.apiCalls - before <= 15, true, 'quota provider groups must share the hybrid read');
        assert.equal(getD1QueryBudget(scoped).used <= 15, true);
    });

    it('rejects a corrupt pending overlay without returning only the legacy baseline', async () => {
        const { kv, context } = await setup();
        await kv.put('manage@index@pending', '{invalid-json');
        const page = await readIndex(context, { count: -1, includeSubdirFiles: true });
        assert.equal(page.success, false);
        assert.equal(page.errorCode, 'HYBRID_LEGACY_INDEX_UNAVAILABLE');
    });

    it('rejects management rebuild and CLI full migration before either can touch legacy data', async () => {
        const { indexDb, kv, context } = await setup();
        const before = kv.indexSnapshot();
        const calls = kv.listCalls.length;
        const result = await rebuildIndex(context);
        assert.equal(result.success, false);
        await assert.rejects(() => advanceWorkerIndexRebuild(context), /hybrid mode/);
        await assert.rejects(() => assertFullIndexMigrationAllowed({}, async () => [{ enabled: 1 }]), /hybrid mode/);
        assert.equal(kv.listCalls.length, calls);
        assert.deepEqual(kv.indexSnapshot(), before);
        assert.equal(indexDb.raw.prepare("SELECT ready FROM index_state WHERE id = 'file_index'").get().ready, 1);
        await assertFullIndexMigrationAllowed({}, async () => [{ enabled: 0 }]);
        await assertFullIndexMigrationAllowed({}, async () => { throw new Error('no such table: index_hybrid_state'); });
        await assert.rejects(() => assertFullIndexMigrationAllowed({}, async () => { throw new Error('fixture network failure'); }), /network failure/);
    });
});
