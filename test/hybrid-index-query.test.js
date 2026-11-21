import assert from 'node:assert/strict';
import { putIndexRows } from '../functions/utils/indexSql.js';
import {
    queryIndex,
    queryIndexStats,
    queryIndexStorageStats,
    queryTagSuggestions,
} from '../functions/utils/indexQuery.js';
import { queryHybridMeta } from '../functions/utils/indexHybridQuery.js';
import { getD1QueryBudget, withD1QueryBudget } from '../functions/utils/d1QueryBudget.js';
import { createHybridFixture, hybridMetadata } from './helpers/hybrid-fixture.js';

describe('hybrid index query contract', () => {
    let fixture;

    afterEach(() => {
        fixture?.indexDb?.close();
        fixture = null;
    });

    async function setup(files = []) {
        fixture = await createHybridFixture(files);
        return fixture;
    }

    it('merges exact pages using SQLite binary timestamp and ID order', async () => {
        const { indexDb, context } = await setup([
            { id: 'legacy/z.jpg', metadata: hybridMetadata('legacy/z.jpg', 300) },
            { id: 'legacy/a.jpg', metadata: hybridMetadata('legacy/a.jpg', 200) },
            { id: 'legacy/B.jpg', metadata: hybridMetadata('legacy/B.jpg', 200) },
            { id: 'legacy/old.jpg', metadata: hybridMetadata('legacy/old.jpg', 100) },
        ]);
        await putIndexRows(indexDb, [
            { id: 'new/A.jpg', metadata: hybridMetadata('new/A.jpg', 200) },
            { id: 'new/c.jpg', metadata: hybridMetadata('new/c.jpg', 400) },
        ]);

        const page = await queryIndex(context, {
            start: 1,
            count: 3,
            includeSubdirFiles: true,
        });

        assert.equal(page.success, true);
        assert.equal(page.source, 'hybrid');
        assert.equal(page.totalCount, 6);
        assert.deepEqual(page.files.map(file => file.id), [
            'legacy/z.jpg',
            'legacy/B.jpg',
            'legacy/a.jpg',
        ]);
    });

    it('keeps BMP and emoji filenames in SQLite order across candidate page boundaries', async () => {
        const { indexDb, context } = await setup([
            { id: 'photos/z.jpg', metadata: hybridMetadata('photos/z.jpg', 200) },
            { id: 'photos/\uFFFF.jpg', metadata: hybridMetadata('photos/\uFFFF.jpg', 200) },
            { id: 'photos/🚀.jpg', metadata: hybridMetadata('photos/🚀.jpg', 200) },
        ]);
        await putIndexRows(indexDb, [
            { id: 'photos/中.jpg', metadata: hybridMetadata('photos/中.jpg', 200) },
            { id: 'photos/\uE000.jpg', metadata: hybridMetadata('photos/\uE000.jpg', 200) },
            { id: 'photos/😀.jpg', metadata: hybridMetadata('photos/😀.jpg', 200) },
        ]);

        const expected = [
            'photos/z.jpg',
            'photos/中.jpg',
            'photos/\uE000.jpg',
            'photos/\uFFFF.jpg',
            'photos/😀.jpg',
            'photos/🚀.jpg',
        ];
        for (const count of [1, 2]) {
            const files = [];
            for (let start = 0; start < expected.length; start += count) {
                const page = await queryIndex(context, {
                    directory: 'photos', start, count,
                });
                assert.equal(page.success, true);
                assert.equal(page.totalCount, expected.length);
                files.push(...page.files.map(file => file.id));
            }
            assert.deepEqual(files, expected);
        }
    });

    it('suppresses legacy versions even when the D1 override misses an advanced filter', async () => {
        const { indexDb, context } = await setup([
            {
                id: 'photos/a.jpg',
                metadata: hybridMetadata('photos/a.jpg', 100, { Tags: ['old'] }),
            },
            {
                id: 'photos/deleted.jpg',
                metadata: hybridMetadata('photos/deleted.jpg', 50, { Tags: ['old'] }),
            },
        ]);
        await putIndexRows(indexDb, [
            {
                id: 'photos/a.jpg',
                metadata: hybridMetadata('photos/a.jpg', 300, { Tags: ['new'] }),
            },
            {
                id: 'photos/b.jpg',
                metadata: hybridMetadata('photos/b.jpg', 200, { Tags: ['new'] }),
            },
        ]);
        indexDb.raw.prepare(`
            INSERT INTO index_hybrid_tombstones (id, removed_at)
            VALUES (?, ?)
        `).run('photos/deleted.jpg', 250);

        const old = await queryIndex(context, {
            count: -1,
            includeSubdirFiles: true,
            includeTags: 'old',
        });
        const current = await queryIndex(context, {
            count: -1,
            includeSubdirFiles: true,
            includeTags: 'new',
        });

        assert.equal(old.totalCount, 0);
        assert.deepEqual(old.files, []);
        assert.equal(current.totalCount, 2);
        assert.deepEqual(current.files.map(file => file.id), [
            'photos/a.jpg',
            'photos/b.jpg',
        ]);
    });

    it('combines directory totals and direct-file counts across both stores', async () => {
        const { indexDb, context } = await setup([
            { id: 'dir/root.jpg', metadata: hybridMetadata('dir/root.jpg', 100) },
            { id: 'dir/sub/child.jpg', metadata: hybridMetadata('dir/sub/child.jpg', 200) },
        ]);
        await putIndexRows(indexDb, [
            { id: 'dir/new.jpg', metadata: hybridMetadata('dir/new.jpg', 300) },
            { id: 'dir/sub/new.jpg', metadata: hybridMetadata('dir/sub/new.jpg', 400) },
        ]);

        const page = await queryIndex(context, {
            directory: 'dir',
            count: -1,
        });

        assert.equal(page.totalCount, 4);
        assert.equal(page.directFileCount, 2);
        assert.deepEqual(page.directories, ['dir/sub']);
        assert.deepEqual(page.files.map(file => file.id), [
            'dir/new.jpg',
            'dir/root.jpg',
        ]);
    });

    it('includes D1 subdirectories under an emoji directory in both aggregate and filtered lists', async () => {
        const directory = '旅行😀';
        const legacyIds = [`${directory}/old.jpg`, `${directory}/b📁/old.jpg`, `${directory}suffix/outside.jpg`];
        const { indexDb, context } = await setup(legacyIds.map((id, index) => ({
            id, metadata: hybridMetadata(id, index === 1 ? 500 : 100, { Tags: ['chosen'] }),
        })));
        const newIds = [`${directory}/new.jpg`, `${directory}/a🚀/new.jpg`, `${directory}/b📁/new.jpg`];
        await putIndexRows(indexDb, newIds.map((id, index) => ({
            id, metadata: hybridMetadata(id, 400 - index * 100, { Tags: ['chosen'] }),
        })));

        const direct = await queryIndex(context, { directory, count: 50 });
        const recursive = await queryIndex(context, {
            directory, count: 50, includeSubdirFiles: true, includeTags: ['chosen'],
        });
        assert.equal(direct.totalCount, 5);
        assert.equal(direct.directFileCount, 2);
        assert.deepEqual(direct.files.map(file => file.id), [newIds[0], legacyIds[0]]);
        assert.deepEqual(direct.directories, [`${directory}/a🚀`, `${directory}/b📁`]);
        assert.equal(recursive.totalCount, 5);
        assert.equal(recursive.directFileCount, 2);
        assert.deepEqual(recursive.files.map(file => file.id), [
            legacyIds[1], ...newIds, legacyIds[0],
        ]);
        assert.deepEqual(recursive.directories, direct.directories);
    });

    it('matches emoji tag prefixes in the complete D1 query path', async () => {
        const { indexDb, context } = await setup();
        indexDb.raw.exec("UPDATE index_hybrid_state SET enabled = 0 WHERE id = 'file_index'");
        await putIndexRows(indexDb, [{
            id: 'tagged.jpg',
            metadata: hybridMetadata('tagged.jpg', 100, {
                Tags: ['😀旅行', '😀旅行/旧', 'outside😀旅行'],
            }),
        }]);

        const suggestions = await queryTagSuggestions(context, { prefix: '😀旅行', limit: 20 });
        assert.equal(suggestions.success, true);
        assert.deepEqual(suggestions.tags, ['😀旅行', '😀旅行/旧']);
        assert.equal(suggestions.hasMore, false);
    });

    it('reuses filtered counts across invocation scopes and invalidates them after a new write', async () => {
        const { indexDb, env } = await setup();
        indexDb.raw.exec("UPDATE index_hybrid_state SET enabled = 0 WHERE id = 'file_index'");
        await putIndexRows(indexDb, ['one.jpg', 'two.jpg'].map(id => ({
            id, metadata: hybridMetadata(id, 100, { Tags: ['match'] }),
        })));
        const options = { includeTags: ['match'], count: 1, skipDirectories: true };
        const queryInNewScope = async () => {
            const scoped = withD1QueryBudget(env);
            indexDb.preparedSql = [];
            const result = await queryIndex({ env: scoped }, options);
            const counts = indexDb.preparedSql.filter(sql =>
                /COUNT\(\*\)/.test(sql) && /FROM file_index AS f/.test(sql)).length;
            return { result, counts, budget: getD1QueryBudget(scoped) };
        };

        const first = await queryInNewScope();
        const second = await queryInNewScope();
        assert.equal(first.result.totalCount, 2);
        assert.equal(second.result.totalCount, 2);
        assert.equal(first.counts, 1);
        assert.equal(second.counts, 0);
        assert.equal(second.budget.used, first.budget.used - 1);

        await putIndexRows(indexDb, [{
            id: 'three.jpg', metadata: hybridMetadata('three.jpg', 200, { Tags: ['match'] }),
        }]);
        const afterWrite = await queryInNewScope();
        assert.equal(afterWrite.result.totalCount, 3);
        assert.equal(afterWrite.counts, 1);
        assert.equal(afterWrite.budget.used, first.budget.used);
    });

    it('returns complete logical hybrid metadata, statistics and storage totals', async () => {
        const { indexDb, context } = await setup([
            {
                id: 'old/a.jpg',
                metadata: hybridMetadata('old/a.jpg', 100, {
                    FileSize: 1,
                    FileSizeBytes: 1048576,
                }),
            },
            {
                id: 'old/b.jpg',
                metadata: hybridMetadata('old/b.jpg', 200, {
                    FileSize: 2,
                    FileSizeBytes: 2097152,
                }),
            },
            {
                id: 'old/deleted.jpg',
                metadata: hybridMetadata('old/deleted.jpg', 50, {
                    FileSize: 5,
                    FileSizeBytes: 5242880,
                }),
            },
        ]);
        await putIndexRows(indexDb, [
            {
                id: 'old/a.jpg',
                metadata: hybridMetadata('old/a.jpg', 300, {
                    FileSize: 3,
                    FileSizeBytes: 3145728,
                    Channel: 'TelegramNew',
                    ChannelName: 'cold',
                }),
            },
            {
                id: 'new/c.jpg',
                metadata: hybridMetadata('new/c.jpg', 400, {
                    FileSize: 4,
                    FileSizeBytes: 4194304,
                }),
            },
        ]);
        indexDb.raw.prepare(`
            INSERT INTO index_hybrid_tombstones (id, removed_at)
            VALUES (?, ?)
        `).run('old/deleted.jpg', 250);

        let coverageCalls = 0;
        const coverage = {
            mode: 'hybrid',
            ready: true,
            schemaVersion: 2,
            activatedAt: 123,
        };
        const meta = await queryHybridMeta(context, {
            getCoverage: async () => {
                coverageCalls++;
                return coverage;
            },
        });
        const stats = await queryIndexStats(context);
        const storage = await queryIndexStorageStats(context);

        assert.equal(coverageCalls, 1);
        assert.equal(meta.success, true);
        assert.equal(meta.totalCount, 3);
        assert.equal(meta.totalSizeMB, 9);
        assert.deepEqual(meta.channelStats, {
            R2_env: { usedMB: 6, fileCount: 2 },
            cold: { usedMB: 3, fileCount: 1 },
        });
        assert.equal(stats.totalFiles, 3);
        assert.equal(stats.totalSize, 9);
        assert.equal(storage.success, true);
        assert.equal(storage.source, 'hybrid');
        assert.equal(storage.isChunked, false);
        assert.equal(storage.totalCount, 3);
        assert.equal(storage.totalSizeMB, 9);
        assert.equal(storage.totalSize, 9 * 1024 * 1024);
        assert.equal(storage.metadata.mode, 'hybrid');
        assert.equal(storage.metadata.legacyUnmigrated, true);
    });

    it('keeps the strict D1-only path internal and does not read legacy KV', async () => {
        const { indexDb, kv, context } = await setup([
            { id: 'legacy/a.jpg', metadata: hybridMetadata('legacy/a.jpg', 100) },
        ]);
        await putIndexRows(indexDb, [
            { id: 'new/only.jpg', metadata: hybridMetadata('new/only.jpg', 200) },
        ]);
        const getCalls = kv.getCalls.length;

        const page = await queryIndex(context, {
            d1Only: true,
            count: -1,
            includeSubdirFiles: true,
        });

        assert.equal(page.success, true);
        assert.equal(page.totalCount, 1);
        assert.deepEqual(page.files.map(file => file.id), ['new/only.jpg']);
        assert.equal(kv.getCalls.length, getCalls);
    });

    it('fails closed when coverage cannot be read but retains full-mode file fallback', async () => {
        const { indexDb, context } = await setup([
            { id: 'legacy/a.jpg', metadata: hybridMetadata('legacy/a.jpg', 100) },
        ]);
        const originalPrepare = indexDb.prepare.bind(indexDb);
        indexDb.prepare = sql => {
            if (/FROM index_state AS state/.test(sql)) {
                throw new Error('coverage read failed');
            }
            return originalPrepare(sql);
        };

        await assert.rejects(
            () => queryIndex(context, { count: -1, includeSubdirFiles: true }),
            error => error?.code === 'HYBRID_INDEX_QUERY_FAILED',
        );

        indexDb.raw.exec("UPDATE index_hybrid_state SET enabled = 0 WHERE id = 'file_index'");
        await assert.rejects(
            () => queryIndex(context, { count: -1, includeSubdirFiles: true }),
            error => error?.code === 'HYBRID_INDEX_QUERY_FAILED',
        );

        indexDb.prepare = sql => {
            if (/FROM file_index AS f\b/.test(sql)) {
                return {
                    bind() {
                        return {
                            all: async () => {
                                throw new Error('file query failed');
                            },
                        };
                    },
                };
            }
            return originalPrepare(sql);
        };
        assert.equal(await queryIndex(context, {
            count: 1,
            skipDirectories: true,
        }), null);
    });

    it('rejects paused hybrid storage diagnostics instead of returning partial totals', async () => {
        const { indexDb, context } = await setup([]);
        indexDb.raw.exec("UPDATE index_state SET ready = 0 WHERE id = 'file_index'");

        await assert.rejects(
            () => queryIndexStorageStats(context),
            error => error?.code === 'HYBRID_INDEX_NOT_READY',
        );
    });
});
