import assert from 'node:assert/strict';

import { getDatabase } from '../functions/utils/databaseAdapter.js';
import {
    fileCacheUrl,
    readFileWithCache,
    storeFileInCache,
} from '../functions/utils/fileCache.js';
import {
    buildListCacheKey,
    purgeListCache,
    readListCache,
    writeListCache,
} from '../functions/utils/listCache.js';

class TestCache {
    constructor() {
        this.entries = new Map();
        this.deleted = [];
    }

    async match(key) {
        const response = this.entries.get(String(key));
        return response ? response.clone() : undefined;
    }

    async put(key, response) {
        this.entries.set(String(key), response.clone());
    }

    async delete(key) {
        this.deleted.push(String(key));
        return this.entries.delete(String(key));
    }
}

describe('free-tier cache helpers', () => {
    let previousCaches;
    let cache;

    beforeEach(() => {
        previousCaches = globalThis.caches;
        cache = new TestCache();
        globalThis.caches = { default: cache };
    });

    afterEach(() => {
        globalThis.caches = previousCaches;
    });

    it('serves anonymous file requests from cache without reading metadata', async () => {
        const origin = 'https://img.example';
        const fileId = 'album/photo.jpg';
        const bodyKey = fileCacheUrl(origin, fileId);
        const metadataKey = new URL(bodyKey);
        metadataKey.searchParams.set('__cfbed_metadata', '1');

        await cache.put(bodyKey, new Response('cached-body', {
            headers: {
                'Content-Type': 'image/jpeg',
                'Cache-Control': 'public, max-age=604800',
            },
        }));
        await cache.put(metadataKey, new Response(JSON.stringify({
            FileName: 'photo.jpg',
            Channel: 'CloudflareR2',
        }), {
            headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'public, max-age=60',
            },
        }));

        const result = await readFileWithCache({
            request: new Request(`${origin}/file/${fileId}`),
            env: {},
        }, fileId, {
            async getWithMetadata() {
                throw new Error('KV metadata should not be read on a complete cache hit');
            },
        });

        assert.equal(result.metadataFromCache, true);
        assert.equal(result.record.metadata.Channel, 'CloudflareR2');
        assert.equal(await result.response.text(), 'cached-body');
    });

    it('bypasses the shared file cache for authenticated requests', async () => {
        let reads = 0;
        const expected = {
            value: '',
            metadata: { FileName: 'private.jpg', Channel: 'CloudflareR2' },
        };
        const result = await readFileWithCache({
            request: new Request('https://img.example/file/private.jpg', {
                headers: { Authorization: 'Bearer test' },
            }),
            env: {},
        }, 'private.jpg', {
            async getWithMetadata() {
                reads++;
                return expected;
            },
        });

        assert.equal(reads, 1);
        assert.equal(result.response, null);
        assert.equal(result.record, expected);
    });

    it('writes bounded public file bodies and short-lived metadata views', async () => {
        const tasks = [];
        const context = {
            request: new Request('https://img.example/file/photo.jpg'),
            env: { FILE_CACHE_MAX_BYTES: String(1024) },
            waitUntil(promise) {
                tasks.push(promise);
            },
        };
        const response = new Response('body', {
            headers: {
                'Content-Length': '4',
                'Cache-Control': 'public, max-age=604800',
            },
        });

        storeFileInCache(context, 'photo.jpg', {
            metadata: {
                FileName: 'photo.jpg',
                Channel: 'CloudflareR2',
            },
        }, response);
        await Promise.all(tasks);

        const metadataEntry = [...cache.entries.entries()]
            .find(([key]) => new URL(key).searchParams.has('__cfbed_metadata'));
        assert.ok(metadataEntry);
        assert.equal(
            metadataEntry[1].headers.get('Cache-Control'),
            'public, max-age=60',
        );
        assert.equal(cache.entries.size, 2);
    });

    it('uses a 60-second list lifetime and invalidates tracked directory pages', async () => {
        const origin = 'https://img.example';
        const key = buildListCacheKey(origin, 'public', {
            dir: 'one/two',
            recursive: false,
            start: 0,
            count: 50,
        });

        await writeListCache(key, 'public', 'one/two', {
            files: [{ id: 'one/two/file.jpg' }],
        });
        assert.deepEqual(await readListCache(key), {
            files: [{ id: 'one/two/file.jpg' }],
        });
        assert.equal(
            cache.entries.get(key).headers.get('Cache-Control'),
            'public, max-age=60',
        );

        await purgeListCache(origin, 'public', ['one/two/file.jpg']);
        assert.equal(await readListCache(key), null);
        assert.ok(cache.deleted.some(url =>
            url === buildListCacheKey(origin, 'public', {
                dir: '',
                recursive: false,
                start: 0,
                count: 50,
            })
        ));
    });

    it('deduplicates concurrent KV setting reads and clears them on writes', async () => {
        const key = 'manage@sysConfig@upload';
        let reads = 0;
        let stored = '{"value":1}';
        const kv = {
            async get() {
                reads++;
                await Promise.resolve();
                return stored;
            },
            async put(_key, value) {
                stored = value;
            },
            async delete() {},
            async list() {
                return { keys: [], list_complete: true };
            },
        };
        const env = { img_url: kv };
        const db = getDatabase(env);

        assert.deepEqual(
            await Promise.all([db.get(key), db.get(key)]),
            [stored, stored],
        );
        assert.equal(reads, 1);
        assert.equal(await db.get(key), stored);
        assert.equal(reads, 1);

        await db.put(key, '{"value":2}');
        assert.equal(await db.get(key), '{"value":2}');
        assert.equal(reads, 2);
    });
});
