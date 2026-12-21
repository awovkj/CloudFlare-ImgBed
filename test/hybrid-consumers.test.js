import assert from 'node:assert/strict';

import { clearChatHistory } from '../functions/api/chat/shared.js';
import { onRequest as musicList } from '../functions/api/music/list.js';
import { onRequest as stats } from '../functions/api/manage/stats.js';
import { onRequest as tagAutocomplete } from '../functions/api/manage/tags/autocomplete.js';
import { onRequest as videoList } from '../functions/api/video/list.js';
import { onRequest as randomFile } from '../functions/random/index.js';
import { archiveColdFiles } from '../functions/utils/archiveColdFiles.js';
import { createSession } from '../functions/utils/auth/sessionManager.js';
import { withD1QueryBudget } from '../functions/utils/d1QueryBudget.js';
import { addFileToIndex, readIndex } from '../functions/utils/indexManager.js';
import { upsertIndexRow } from '../functions/utils/indexSql.js';
import {
    queryMusicIndexPage,
    queryVideoIndexPage,
} from '../functions/utils/mediaIndexQuery.js';
import {
    createHybridFixture,
    hybridMetadata,
} from './helpers/hybrid-fixture.js';

const MIB = 1024 * 1024;
const NOW = Date.parse('2026-11-21T12:00:00Z');

async function flushFixture(fixture) {
    while (fixture.pending.length > 0) {
        await Promise.all(fixture.pending.splice(0));
    }
}

async function addNewFile(fixture, id, metadata) {
    await fixture.kv.put(id, 'source-reference', { metadata });
    const added = await addFileToIndex(fixture.context, id, metadata);
    assert.equal(added.success, true, added.error);
    await flushFixture(fixture);
}

function chatMetadata(message, timestamp) {
    return hybridMetadata(message.id, timestamp, {
        SourceApp: 'chat',
        RecordType: 'chat_transfer',
        MessageType: 'text',
        MessageText: message.text,
        FileName: message.id.split('/').pop(),
        Directory: '__chat__/',
        FileType: 'text/plain',
        FileSize: '0',
        FileSizeBytes: 0,
        ListType: 'None',
        Label: 'None',
    });
}

function installCacheApi() {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        writable: true,
        value: {
            default: {
                async put() {},
            },
        },
    });
    return () => {
        if (previous) Object.defineProperty(globalThis, 'caches', previous);
        else delete globalThis.caches;
    };
}

describe('hybrid index consumers', () => {
    let restoreCaches;
    let fixtures;

    beforeEach(() => {
        restoreCaches = installCacheApi();
        fixtures = [];
    });

    afterEach(() => {
        restoreCaches();
        for (const fixture of fixtures) fixture.indexDb.close();
    });

    async function fixture(files) {
        const created = await createHybridFixture(files);
        fixtures.push(created);
        return created;
    }

    function useCompleteIndex(indexDb) {
        indexDb.raw.exec(`
            UPDATE index_hybrid_state
            SET enabled = 0, activated_at = 0
            WHERE id = 'file_index'
        `);
    }

    async function seedIndexRows(complete, files) {
        for (const file of files) {
            await upsertIndexRow(complete.indexDb, file.id, file.metadata);
        }
    }

    it('keeps both legacy and new music/video visible instead of using the D1-only SQL page', async () => {
        const musicOld = 'music/legacy.mp3';
        const videoOld = 'video/legacy.mp4';
        const musicNew = 'music/new.flac';
        const videoNew = 'video/new.mkv';
        const hybrid = await fixture([
            {
                id: musicOld,
                metadata: hybridMetadata(musicOld, 100, {
                    FileType: 'audio/mpeg',
                    FileSize: '1.00',
                    FileSizeBytes: MIB,
                }),
            },
            {
                id: videoOld,
                metadata: hybridMetadata(videoOld, 101, {
                    FileType: 'video/mp4',
                    FileSize: '2.00',
                    FileSizeBytes: 2 * MIB,
                }),
            },
        ]);
        await addNewFile(hybrid, musicNew, hybridMetadata(musicNew, 200, {
            FileType: 'audio/flac',
            FileSize: '3.00',
            FileSizeBytes: 3 * MIB,
        }));
        await addNewFile(hybrid, videoNew, hybridMetadata(videoNew, 201, {
            FileType: 'video/x-matroska',
            FileSize: '4.00',
            FileSizeBytes: 4 * MIB,
        }));

        assert.equal(
            await queryMusicIndexPage(hybrid.context, {
                directory: 'music',
                page: 1,
                pageSize: 50,
            }),
            null,
        );
        assert.equal(
            await queryVideoIndexPage(hybrid.context, {
                directory: 'video',
                paginated: false,
            }),
            null,
        );

        await hybrid.kv.put('manage@sysConfig@others', JSON.stringify({
            musicPlayer: {
                enabled: true,
                musicDir: '/music',
                passwordHash: 'fixture-hash',
            },
            videoPlayer: {
                enabled: true,
                videoDir: '/video',
            },
        }));
        const musicSession = await createSession(hybrid.env, 'music');
        const userSession = await createSession(hybrid.env, 'user');

        const musicResponse = await musicList({
            ...hybrid.context,
            request: new Request('https://img.example/api/music/list?pageSize=50', {
                headers: { Cookie: musicSession.cookie },
            }),
        });
        assert.equal(musicResponse.status, 200);
        const musicBody = await musicResponse.json();
        assert.deepEqual(
            musicBody.files.map(file => file.id),
            [musicNew, musicOld],
        );

        const videoResponse = await videoList({
            ...hybrid.context,
            request: new Request('https://img.example/api/video/list', {
                headers: { Cookie: userSession.cookie },
            }),
        });
        assert.equal(videoResponse.status, 200);
        const videoBody = await videoResponse.json();
        assert.deepEqual(
            videoBody.files.map(file => file.id),
            [videoNew, videoOld],
        );
        assert.equal(
            videoBody.files.find(file => file.id === videoOld).fileSizeBytes,
            2 * MIB,
        );
        assert.equal(
            videoBody.files.find(file => file.id === videoNew).fileSizeBytes,
            4 * MIB,
        );
    });

    it('matches emoji media directories and their descendants in the complete D1 path', async () => {
        const mediaDirectory = '旅行😀';
        const nestedDirectory = `${mediaDirectory}/专辑📁`;
        const siblingDirectory = `${mediaDirectory}suffix`;
        const directMusic = `${mediaDirectory}/direct.mp3`;
        const nestedMusic = `${nestedDirectory}/nested.mp3`;
        const siblingMusic = `${siblingDirectory}/outside.mp3`;
        const directVideo = `${mediaDirectory}/direct.mp4`;
        const nestedVideo = `${nestedDirectory}/nested.mp4`;
        const siblingVideo = `${siblingDirectory}/outside.mp4`;
        const complete = await fixture([]);
        useCompleteIndex(complete.indexDb);
        await seedIndexRows(complete, [
            {
                id: directMusic,
                metadata: hybridMetadata(directMusic, 100, {
                    FileType: 'audio/mpeg',
                }),
            },
            {
                id: nestedMusic,
                metadata: hybridMetadata(nestedMusic, 200, {
                    FileType: 'audio/mpeg',
                }),
            },
            {
                id: siblingMusic,
                metadata: hybridMetadata(siblingMusic, 300, {
                    FileType: 'audio/mpeg',
                }),
            },
            {
                id: directVideo,
                metadata: hybridMetadata(directVideo, 100, {
                    FileType: 'video/mp4',
                }),
            },
            {
                id: nestedVideo,
                metadata: hybridMetadata(nestedVideo, 200, {
                    FileType: 'video/mp4',
                }),
            },
            {
                id: siblingVideo,
                metadata: hybridMetadata(siblingVideo, 300, {
                    FileType: 'video/mp4',
                }),
            },
        ]);

        const music = await queryMusicIndexPage(complete.context, {
            directory: mediaDirectory,
            page: 1,
            pageSize: 10,
        });
        const video = await queryVideoIndexPage(complete.context, {
            directory: mediaDirectory,
            paginated: true,
            page: 1,
            pageSize: 10,
        });

        assert.equal(music.totalCount, 2);
        assert.deepEqual(music.files.map(file => file.id), [nestedMusic, directMusic]);
        assert.equal(video.totalCount, 2);
        assert.deepEqual(video.files.map(file => file.id), [nestedVideo, directVideo]);
    });

    it('reuses media COUNT caches across scoped requests and invalidates them by revision', async () => {
        const musicDirectory = 'cache-music-😀';
        const videoDirectory = 'cache-video-😀';
        const musicId = `${musicDirectory}/first.mp3`;
        const videoId = `${videoDirectory}/first.mp4`;
        const complete = await fixture([]);
        useCompleteIndex(complete.indexDb);
        await seedIndexRows(complete, [
            {
                id: musicId,
                metadata: hybridMetadata(musicId, 100, {
                    FileType: 'audio/mpeg',
                }),
            },
            {
                id: videoId,
                metadata: hybridMetadata(videoId, 100, {
                    FileType: 'video/mp4',
                }),
            },
        ]);
        const countScan = sql =>
            /SELECT\s+COUNT\(\*\) AS total_count[\s\S]*FROM file_index/i.test(sql);

        const firstScope = withD1QueryBudget(complete.env);
        complete.indexDb.preparedSql = [];
        await queryMusicIndexPage({ env: firstScope }, {
            directory: musicDirectory,
            page: 1,
            pageSize: 1,
        });
        await queryVideoIndexPage({ env: firstScope }, {
            directory: videoDirectory,
            paginated: true,
            page: 1,
            pageSize: 1,
        });
        assert.equal(
            complete.indexDb.preparedSql.filter(countScan).length,
            2,
        );

        const secondScope = withD1QueryBudget(complete.env);
        assert.notEqual(firstScope.img_index, secondScope.img_index);
        complete.indexDb.preparedSql = [];
        await queryMusicIndexPage({ env: secondScope }, {
            directory: musicDirectory,
            page: 2,
            pageSize: 1,
        });
        await queryVideoIndexPage({ env: secondScope }, {
            directory: videoDirectory,
            paginated: true,
            page: 2,
            pageSize: 1,
        });
        assert.equal(
            complete.indexDb.preparedSql.filter(countScan).length,
            0,
        );

        await upsertIndexRow(
            complete.indexDb,
            `${musicDirectory}/second.mp3`,
            hybridMetadata(`${musicDirectory}/second.mp3`, 200, {
                FileType: 'audio/mpeg',
            }),
        );
        await upsertIndexRow(
            complete.indexDb,
            `${videoDirectory}/second.mp4`,
            hybridMetadata(`${videoDirectory}/second.mp4`, 200, {
                FileType: 'video/mp4',
            }),
        );

        const thirdScope = withD1QueryBudget(complete.env);
        complete.indexDb.preparedSql = [];
        const music = await queryMusicIndexPage({ env: thirdScope }, {
            directory: musicDirectory,
            page: 1,
            pageSize: 10,
        });
        const video = await queryVideoIndexPage({ env: thirdScope }, {
            directory: videoDirectory,
            paginated: true,
            page: 1,
            pageSize: 10,
        });
        assert.equal(music.totalCount, 2);
        assert.equal(video.totalCount, 2);
        assert.equal(
            complete.indexDb.preparedSql.filter(countScan).length,
            2,
        );
    });

    it('reuses management statistics across independently scoped requests', async () => {
        const current = 'stats-cache/current.jpg';
        const complete = await fixture([]);
        useCompleteIndex(complete.indexDb);
        await seedIndexRows(complete, [{
            id: current,
            metadata: hybridMetadata(current, 100),
        }]);

        const firstScope = withD1QueryBudget(complete.env);
        complete.indexDb.preparedSql = [];
        const firstResponse = await stats({
            env: firstScope,
            request: new Request('https://img.example/api/manage/stats'),
        });
        assert.equal(firstResponse.status, 200);
        const firstBody = await firstResponse.json();
        assert.ok(complete.indexDb.preparedSql.length > 0);

        const secondScope = withD1QueryBudget(complete.env);
        assert.notEqual(firstScope.img_index, secondScope.img_index);
        complete.indexDb.preparedSql = [];
        const secondResponse = await stats({
            env: secondScope,
            request: new Request('https://img.example/api/manage/stats'),
        });
        assert.equal(secondResponse.status, 200);
        assert.deepEqual(await secondResponse.json(), firstBody);
        assert.equal(complete.indexDb.preparedSql.length, 0);
    });

    it('merges legacy and D1 rows in statistics without double counting', async () => {
        const legacy = 'photos/legacy.jpg';
        const current = 'clips/current.mp4';
        const hybrid = await fixture([
            {
                id: legacy,
                metadata: hybridMetadata(legacy, 100, {
                    FileName: 'legacy.jpg',
                    Directory: 'photos/',
                    FileType: 'image/jpeg',
                    FileSize: '2.00',
                    FileSizeBytes: 2 * MIB,
                    Channel: 'CloudflareR2',
                    ChannelName: 'R2_legacy',
                }),
            },
        ]);
        await addNewFile(hybrid, current, hybridMetadata(current, 200, {
            FileName: 'current.mp4',
            Directory: 'clips/',
            FileType: 'video/mp4',
            FileSize: '3.00',
            FileSizeBytes: 3 * MIB,
            Channel: 'TelegramNew',
            ChannelName: 'Telegram_current',
        }));

        const response = await stats({
            env: hybrid.env,
            request: new Request('https://img.example/api/manage/stats'),
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.totalFiles, 2);
        assert.equal(body.totalSize, 5);
        assert.deepEqual(
            body.fileTypesList.map(item => [item.ext, item.count, item.size]),
            [['jpg', 1, 2], ['mp4', 1, 3]],
        );
        assert.deepEqual(
            body.channelsList.map(item => [item.channel, item.count, item.size]),
            [['R2_legacy', 1, 2], ['Telegram_current', 1, 3]],
        );
    });

    it('keeps random selection and tag suggestions on merged hybrid data', async () => {
        const legacy = 'gallery/legacy.jpg';
        const current = 'gallery/current.jpg';
        const hybrid = await fixture([{
            id: legacy,
            metadata: hybridMetadata(legacy, 100, {
                Tags: ['legacy'],
            }),
        }]);
        await addNewFile(hybrid, current, hybridMetadata(current, 200, {
            Tags: ['current'],
        }));
        await hybrid.kv.put('manage@sysConfig@others', JSON.stringify({
            randomImageAPI: {
                enabled: true,
                allowedDir: 'gallery',
            },
        }));

        const originalRandom = Math.random;
        const pickedIds = [];
        try {
            for (const value of [0, 0.999999]) {
                Math.random = () => value;
                const response = await randomFile({
                    ...hybrid.context,
                    request: new Request('https://img.example/random?dir=gallery'),
                });
                assert.equal(response.status, 200);
                const body = await response.json();
                pickedIds.push(body.url.replace(/^\/file\//, ''));
            }
        } finally {
            Math.random = originalRandom;
        }
        assert.deepEqual(
            pickedIds.sort(),
            [current, legacy].sort(),
        );

        const tagResponse = await tagAutocomplete({
            ...hybrid.context,
            request: new Request(
                'https://img.example/api/manage/tags/autocomplete?prefix=&limit=100',
            ),
        });
        assert.equal(tagResponse.status, 200);
        const tags = await tagResponse.json();
        assert.equal(tags.success, true);
        assert.deepEqual(tags.tags, ['current', 'legacy']);
        assert.equal(tags.complete, true);
        assert.equal(tags.sampled, false);
    });

    it('clears both legacy and D1 chat messages and keeps a concurrent legacy write', async () => {
        const legacyId = '__chat_text__/legacy.txt';
        const currentId = '__chat_text__/current.txt';
        const concurrentId = '__chat_text__/concurrent.txt';
        const hybrid = await fixture([{
            id: legacyId,
            metadata: chatMetadata({ id: legacyId, text: 'legacy' }, 100),
        }]);
        await addNewFile(
            hybrid,
            currentId,
            chatMetadata({ id: currentId, text: 'current' }, 200),
        );
        hybrid.kv.listHook = options => {
            if (options.prefix === '__chat_text__/' &&
                !hybrid.kv.metadata.has(concurrentId)) {
                hybrid.kv.values.set(concurrentId, '');
                hybrid.kv.metadata.set(
                    concurrentId,
                    chatMetadata({ id: concurrentId, text: 'concurrent' }, 300),
                );
            }
        };

        const result = await clearChatHistory({
            ...hybrid.context,
            request: new Request('https://img.example/api/chat/clear', {
                method: 'POST',
            }),
        });

        assert.deepEqual(result.deletedIds.sort(), [currentId, legacyId].sort());
        assert.deepEqual(result.failedIds, []);
        assert.deepEqual(result.retainedIds, [concurrentId]);
        assert.equal(hybrid.kv.values.has(legacyId), false);
        assert.equal(hybrid.kv.values.has(currentId), false);
        assert.equal(hybrid.kv.values.has(concurrentId), true);

        const remaining = await readIndex(hybrid.context, {
            directory: '__chat__',
            count: -1,
            includeSubdirFiles: true,
        });
        assert.equal(remaining.success, true);
        assert.deepEqual(remaining.files.map(file => file.id), []);
    });

    it('archives indexed hybrid rows without using partial D1 bytes as a capacity trigger', async () => {
        const previousFetch = globalThis.fetch;
        const legacyOnly = 'legacy/not-in-d1.bin';
        const agedIndexed = 'new/aged-indexed.bin';
        const youngIndexed = 'new/young-indexed.bin';
        const hybrid = await fixture([{
            id: legacyOnly,
            metadata: hybridMetadata(legacyOnly, NOW - 1_000 * 24 * 60 * 60 * 1000, {
                Channel: 'CloudflareR2',
                ChannelName: 'R2_env',
                FileSize: '1.00',
                FileSizeBytes: MIB,
            }),
        }]);
        await addNewFile(hybrid, agedIndexed, hybridMetadata(
            agedIndexed,
            NOW - 500 * 24 * 60 * 60 * 1000,
            {
                Channel: 'CloudflareR2',
                ChannelName: 'R2_env',
                FileSize: '1.00',
                FileSizeBytes: MIB,
            },
        ));
        await addNewFile(hybrid, youngIndexed, hybridMetadata(
            youngIndexed,
            NOW - 1 * 24 * 60 * 60 * 1000,
            {
                Channel: 'CloudflareR2',
                ChannelName: 'R2_env',
                FileSize: '8.00',
                FileSizeBytes: 8 * MIB,
            },
        ));

        const r2Objects = new Map([
            [legacyOnly, new Uint8Array(MIB).fill(1)],
            [agedIndexed, new Uint8Array(MIB).fill(2)],
            [youngIndexed, new Uint8Array(8 * MIB).fill(3)],
        ]);
        hybrid.env.img_r2 = {
            async head(id) {
                const value = r2Objects.get(id);
                return value ? { size: value.byteLength } : null;
            },
            async get(id, options = {}) {
                const value = r2Objects.get(id);
                if (!value) return null;
                const offset = options.range?.offset ?? 0;
                const length = options.range?.length ?? value.byteLength;
                return { body: new Blob([value.slice(offset, offset + length)]) };
            },
            async delete(id) {
                r2Objects.delete(id);
            },
        };
        Object.assign(hybrid.env, {
            TG_BOT_TOKEN: ['fixture', 'bot', 'token'].join('-'),
            TG_CHAT_ID: 'fixture-chat',
            ARCHIVE_COLD_FILES: 'true',
        });
        let sends = 0;
        globalThis.fetch = async (input, init = {}) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname.endsWith('/sendDocument')) {
                sends++;
                const document = init.body.get('document');
                return new Response(JSON.stringify({
                    ok: true,
                    result: {
                        document: {
                            file_id: 'telegram-fixture',
                            file_name: document.name,
                            file_size: document.size,
                        },
                    },
                }), {
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            if (url.pathname.endsWith('/getFile')) {
                return new Response(JSON.stringify({
                    ok: true,
                    result: {
                        file_path: `documents/${url.searchParams.get('file_id')}`,
                    },
                }), {
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected fetch: ${url}`);
        };

        try {
            const result = await archiveColdFiles(hybrid.env, {
                now: () => NOW,
                targetBytes: 0,
                maxFiles: 5,
                telegramMinIntervalMs: 0,
            });

            assert.equal(result.success, true, JSON.stringify(result));
            assert.equal(result.indexCoverage, 'hybrid');
            assert.equal(result.sourceAccounting, 'partial');
            assert.equal(result.r2BytesCoverage, 'partial');
            assert.equal(result.r2BytesComplete, false);
            assert.equal(result.targetMet, null);
            assert.equal(result.capacitySelectionSkipped, 'INDEX_COVERAGE_PARTIAL');
            assert.deepEqual(result.migrated.map(item => item.id), [agedIndexed]);
            assert.equal(sends, 1);
            assert.equal(result.migrated.some(item => item.id === youngIndexed), false);
            assert.equal(result.migrated.some(item => item.id === legacyOnly), false);

            const rows = hybrid.indexDb.raw.prepare(
                'SELECT id, channel FROM file_index ORDER BY id',
            ).all();
            assert.deepEqual(Array.from(rows, row => ({ ...row })), [
                { id: agedIndexed, channel: 'TelegramNew' },
                { id: youngIndexed, channel: 'CloudflareR2' },
            ]);
        } finally {
            globalThis.fetch = previousFetch;
        }
    });

    it('does not report partial accounting success when a hybrid index is paused', async () => {
        const hybrid = await fixture([]);
        hybrid.indexDb.raw.exec(
            "UPDATE index_state SET ready = 0 WHERE id = 'file_index'",
        );
        hybrid.env.img_r2 = {
            async get() {
                throw new Error('R2 must not be read while the index is paused');
            },
        };
        hybrid.env.ARCHIVE_COLD_FILES = 'true';

        const result = await archiveColdFiles(hybrid.env, {
            now: () => NOW,
            targetBytes: 0,
        });

        assert.equal(result.success, true);
        assert.equal(result.skipped, true);
        assert.equal(result.stoppedReason, 'INDEX_NOT_READY');
        assert.equal(result.indexCoverage, 'hybrid');
        assert.equal(result.sourceAccounting, null);
        assert.equal(result.r2BytesCoverage, null);
        assert.equal(result.targetMet, undefined);
    });

    it('reports a failed hybrid coverage read instead of treating D1 rows as partial success', async () => {
        const hybrid = await fixture([]);
        hybrid.env.img_index = {
            prepare() {
                throw new Error('fixture coverage read failure');
            },
        };
        hybrid.env.img_r2 = {
            async get() {
                throw new Error('R2 must not be read after a coverage failure');
            },
        };
        hybrid.env.ARCHIVE_COLD_FILES = 'true';

        const result = await archiveColdFiles(hybrid.env, {
            now: () => NOW,
            targetBytes: 0,
        });

        assert.equal(result.success, false);
        assert.equal(result.stoppedReason, 'ARCHIVE_JOB_FAILED');
        assert.equal(result.sourceAccounting, null);
        assert.equal(result.r2BytesCoverage, null);
        assert.equal(result.targetMet, undefined);
        assert.equal(
            result.failed.some(item => /coverage read failure/.test(item.error)),
            true,
        );
    });
});
