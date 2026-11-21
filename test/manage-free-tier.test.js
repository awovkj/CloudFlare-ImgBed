import assert from 'node:assert/strict';

import {
    MAX_MANAGE_LIST_COUNT,
    normalizeManageListCount,
    onRequest as manageList,
} from '../functions/api/manage/list.js';
import { listCompleteFolder } from '../functions/api/manage/move/[[path]].js';
import { buildFallbackTagResponse } from '../functions/api/manage/tags/autocomplete.js';
import { deleteAllOperations } from '../functions/utils/indexManager.js';

class ManageListKv {
    constructor(entries = []) {
        this.entries = entries.map(entry => ({
            ...entry,
            metadata: { ...entry.metadata },
        }));
        this.failNextList = false;
        this.alwaysFailList = false;
        this.listCalls = [];
        this.metadataReads = 0;
    }

    armIndexFailure() {
        this.failNextList = true;
    }

    async get() {
        return null;
    }

    async getWithMetadata(name) {
        this.metadataReads++;
        const entry = this.entries.find(item => item.name === name);
        return entry
            ? { value: '', metadata: entry.metadata }
            : { value: null, metadata: null };
    }

    async list(options = {}) {
        this.listCalls.push({ ...options });
        if (this.alwaysFailList || this.failNextList) {
            this.failNextList = false;
            throw new Error('fixture index listing unavailable');
        }

        const prefix = options.prefix || '';
        const matching = this.entries
            .filter(entry => entry.name.startsWith(prefix))
            .sort((left, right) => left.name.localeCompare(right.name));
        const offset = Number(options.cursor || 0);
        const pageSize = 2;
        const page = matching.slice(offset, offset + pageSize);
        const nextOffset = offset + page.length;
        const complete = nextOffset >= matching.length;

        return {
            keys: page.map(entry => ({
                name: entry.name,
                metadata: entry.metadata,
            })),
            cursor: complete ? null : String(nextOffset),
            list_complete: complete,
        };
    }
}

function fileMetadata(overrides = {}) {
    return {
        FileName: 'file.jpg',
        Directory: 'reports/sub/',
        FileType: 'image/jpeg',
        Channel: 'TelegramNew',
        ChannelName: 'main',
        Label: 'everyone',
        Tags: ['Summer', 'red'],
        TimeStamp: 100,
        ...overrides,
    };
}

function manageListFixture() {
    return new ManageListKv([
        {
            name: 'reports/sub/blocked.jpg',
            metadata: fileMetadata({
                FileName: 'Blocked.jpg',
                ListType: 'Block',
                TimeStamp: 450,
            }),
        },
        {
            name: 'reports/sub/teen.jpg',
            metadata: fileMetadata({
                FileName: 'Teen.jpg',
                Label: 'teen',
                TimeStamp: 430,
            }),
        },
        {
            name: 'reports/sub/video.mp4',
            metadata: fileMetadata({
                FileName: 'Video.mp4',
                FileType: 'video/mp4',
                TimeStamp: 420,
            }),
        },
        {
            name: 'reports/sub/other-channel.jpg',
            metadata: fileMetadata({
                FileName: 'Other channel.jpg',
                ChannelName: 'other',
                TimeStamp: 410,
            }),
        },
        {
            name: 'reports/sub/album-id-only.jpg',
            metadata: fileMetadata({
                FileName: 'Identifier match.jpg',
                ChannelName: 'main:extra',
                TimeStamp: 400,
            }),
        },
        {
            name: 'reports/sub/missing-tag.jpg',
            metadata: fileMetadata({
                FileName: 'Album missing tag.jpg',
                ChannelName: 'main:extra',
                Tags: ['Summer'],
                TimeStamp: 390,
            }),
        },
        {
            name: 'reports/sub/hidden.jpg',
            metadata: fileMetadata({
                FileName: 'Album hidden.jpg',
                ChannelName: 'main:extra',
                Tags: ['Summer', 'red', 'hidden'],
                TimeStamp: 380,
            }),
        },
        {
            name: 'reports/sub/not-search.jpg',
            metadata: fileMetadata({
                FileName: 'Different.jpg',
                ChannelName: 'main:extra',
                TimeStamp: 370,
            }),
        },
        {
            name: 'reports/sub/wrong-channel.jpg',
            metadata: fileMetadata({
                FileName: 'Album wrong channel.jpg',
                Channel: 'S3',
                ChannelName: 'main:extra',
                TimeStamp: 360,
            }),
        },
        {
            name: 'reports/sub/album-a.jpg',
            metadata: fileMetadata({
                FileName: 'Album A.jpg',
                ChannelName: 'main:extra',
                TimeStamp: 300,
            }),
        },
        {
            name: 'reports/sub/album-b.jpg',
            metadata: fileMetadata({
                FileName: 'album B.jpg',
                ChannelName: 'main:extra',
                TimeStamp: 200,
            }),
        },
        {
            name: 'reports/album-c.jpg',
            metadata: fileMetadata({
                FileName: 'Album C.jpg',
                Directory: 'reports/',
                ChannelName: 'main:extra',
                TimeStamp: 100,
            }),
        },
    ]);
}

async function requestManageList(kv, search) {
    const context = {
        env: { img_url: kv },
        request: new Request(`https://img.example/api/manage/list${search}`),
        waitUntil() {},
    };
    const response = await manageList(context);
    return { response, body: await response.json() };
}

describe('management page free-tier guardrails', () => {
    it('bounds management list pages while keeping count-only aggregation separate', () => {
        assert.deepEqual(normalizeManageListCount('500'), {
            count: MAX_MANAGE_LIST_COUNT,
            limited: true,
            allRequested: false,
        });
        assert.deepEqual(normalizeManageListCount('-1'), {
            count: MAX_MANAGE_LIST_COUNT,
            limited: true,
            allRequested: true,
        });
        assert.deepEqual(normalizeManageListCount('-1', true), {
            count: -1,
            limited: false,
            allRequested: true,
        });
        assert.deepEqual(normalizeManageListCount('0'), {
            count: 50,
            limited: false,
            allRequested: false,
        });
    });

    it('collects a complete folder through bounded list pages before moving records', async () => {
        const previousFetch = globalThis.fetch;
        const starts = [];
        globalThis.fetch = async input => {
            const url = new URL(input.url);
            const start = Number(url.searchParams.get('start'));
            starts.push(start);
            assert.equal(Number(url.searchParams.get('count')), MAX_MANAGE_LIST_COUNT);
            const remaining = 201 - start;
            const size = Math.min(MAX_MANAGE_LIST_COUNT, remaining);
            const files = Array.from({ length: size }, (_, index) => ({
                name: `reports/file-${start + index}.pdf`,
            }));
            return new Response(JSON.stringify({
                files,
                directories: start === 0 ? ['reports/sub'] : ['reports/sub'],
                directFileCount: 201,
            }), { headers: { 'Content-Type': 'application/json' } });
        };

        try {
            const request = new Request('https://img.example/api/manage/move/reports', {
                headers: { Authorization: 'Bearer fixture' },
            });
            const result = await listCompleteFolder(
                request,
                new URL('https://img.example'),
                'reports/'
            );
            assert.deepEqual(starts, [0, MAX_MANAGE_LIST_COUNT]);
            assert.equal(result.files.length, 201);
            assert.deepEqual(result.directories, ['reports/sub']);
        } finally {
            globalThis.fetch = previousFetch;
        }
    });

    it('marks an incomplete KV tag sample as having more results', () => {
        const result = buildFallbackTagResponse({
            files: [{
                metadata: { Tags: ['photo', 'red'] },
            }],
            totalCount: 1001,
        }, 'ph', 20);

        assert.deepEqual(result.tags, ['photo']);
        assert.equal(result.hasMore, true);
        assert.equal(result.sampled, true);
        assert.equal(result.complete, false);
    });

    it('applies every management filter and paginates the KV fallback after index failure', async () => {
        const kv = manageListFixture();
        kv.armIndexFailure();

        const { response, body } = await requestManageList(
            kv,
            '?dir=%2Freports&recursive=true&start=1&count=2' +
            '&search=ALBUM&channel=telegramnew&listType=None' +
            '&accessStatus=normal&label=normal&fileType=image' +
            '&channelName=TelegramNew:main:extra' +
            '&includeTags=Summer,RED&excludeTags=HIDDEN',
        );

        assert.equal(response.status, 200);
        assert.deepEqual(body.files.map(file => file.name), [
            'reports/sub/album-a.jpg',
            'reports/sub/album-b.jpg',
        ]);
        assert.deepEqual(body.directories, ['reports/sub']);
        assert.equal(body.totalCount, 4);
        assert.equal(body.directFileCount, 1);
        assert.equal(body.directFolderCount, 1);
        assert.equal(body.returnedCount, 2);
        assert.equal(body.countLimited, false);
        assert.equal(body.isIndexedResponse, false);
        assert.deepEqual(kv.listCalls.slice(1).map(call => call.prefix), [
            'reports/',
            'reports/',
            'reports/',
            'reports/',
            'reports/',
            'reports/',
        ]);
        assert.equal(kv.metadataReads, 0);
    });

    it('returns direct files or recursive files from the KV fallback without changing totals', async () => {
        const kv = manageListFixture();

        kv.armIndexFailure();
        const direct = await requestManageList(
            kv,
            '?dir=reports&recursive=false&start=0&count=50',
        );
        assert.equal(direct.response.status, 200);
        assert.deepEqual(direct.body.files.map(file => file.name), [
            'reports/album-c.jpg',
        ]);
        assert.equal(direct.body.totalCount, 12);
        assert.equal(direct.body.directFileCount, 1);
        assert.equal(direct.body.returnedCount, 1);
        assert.deepEqual(direct.body.directories, ['reports/sub']);

        kv.armIndexFailure();
        const recursive = await requestManageList(
            kv,
            '?dir=reports&recursive=true&start=0&count=2',
        );
        assert.equal(recursive.response.status, 200);
        assert.deepEqual(recursive.body.files.map(file => file.name), [
            'reports/sub/blocked.jpg',
            'reports/sub/teen.jpg',
        ]);
        assert.equal(recursive.body.totalCount, 12);
        assert.equal(recursive.body.directFileCount, 1);
        assert.equal(recursive.body.returnedCount, 2);
        assert.equal(kv.metadataReads, 0);
    });

    it('uses filtered totals for count-only requests when the index cannot be read', async () => {
        const kv = manageListFixture();
        kv.armIndexFailure();

        const { response, body } = await requestManageList(
            kv,
            '?sum=true&count=-1&dir=reports' +
            '&search=album&channel=telegramnew&listType=None' +
            '&accessStatus=normal&label=normal&fileType=image' +
            '&channelName=TelegramNew:main:extra' +
            '&includeTags=summer,red&excludeTags=hidden',
        );

        assert.equal(response.status, 200);
        assert.equal(body.sum, 4);
        assert.equal(body.isIndexedResponse, false);
        assert.equal(typeof body.indexLastUpdated, 'number');
        assert.equal(body.files, undefined);
        assert.equal(kv.metadataReads, 0);
    });

    it('returns an error instead of a zero count when both index and KV listing fail', async () => {
        const kv = manageListFixture();
        kv.alwaysFailList = true;

        const { response, body } = await requestManageList(
            kv,
            '?sum=true&count=-1&dir=reports',
        );

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.equal(body.code, 'INTERNAL_SERVER_ERROR');
        assert.equal(body.sum, undefined);
    });

    it('cleans legacy operations in one bounded batch without a recursive Worker fetch', async () => {
        const previousFetch = globalThis.fetch;
        const deletedKeys = [];
        const env = {
            img_url: {
                get: async () => null,
                getWithMetadata: async () => ({ value: null, metadata: null }),
                list: async options => {
                    assert.equal(options.limit, 200);
                    return {
                        keys: Array.from({ length: 200 }, (_, index) => ({
                            name: `manage@index@operation_${String(index).padStart(4, '0')}`,
                        })),
                        list_complete: false,
                        cursor: 'remaining',
                    };
                },
                delete: async key => {
                    deletedKeys.push(key);
                },
            },
        };
        globalThis.fetch = async () => {
            throw new Error('legacy cleanup must not fetch its own Worker endpoint');
        };

        try {
            const result = await deleteAllOperations({ env });
            assert.equal(result.success, true);
            assert.equal(result.deletedCount, 200);
            assert.equal(result.errorCount, 0);
            assert.equal(result.hasMore, true);
            assert.equal(deletedKeys.length, 200);
        } finally {
            globalThis.fetch = previousFetch;
        }
    });
});
