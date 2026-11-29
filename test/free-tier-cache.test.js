import assert from 'node:assert/strict';
import { onRequest as serveFile } from '../functions/file/[[path]].js';
import { getDatabase } from '../functions/utils/databaseAdapter.js';
import { getUploadConfig } from '../functions/api/manage/sysConfig/upload.js';
import { readFileWithCache, purgeFileCache } from '../functions/utils/fileCache.js';
import { buildListCacheKey, readListCache, writeListCache, purgeListCache } from '../functions/utils/listCache.js';
import { purgeCFCache, purgePublicFileListCache, purgeRandomFileListCache } from '../functions/utils/purgeCache.js';
import {
    serializeFileRecordForManagement,
    serializeFileRecordsForManagement
} from '../functions/utils/metadata/metadataView.js';

class ExpiringCache {
    constructor() {
        this.entries = new Map();
        this.matches = 0;
        this.puts = 0;
    }

    async put(key, response) {
        this.puts++;
        const control = response.headers.get('Cache-Control') || '';
        const ttl = Number((control.match(/s-maxage=(\d+)/) || control.match(/max-age=(\d+)/))?.[1]) || 0;
        const body = await response.arrayBuffer();
        this.entries.set(String(key), {
            response: new Response(body, response),
            expiresAt: Date.now() + ttl * 1000,
        });
    }

    async match(key) {
        this.matches++;
        const entry = this.entries.get(String(key));
        if (!entry || entry.expiresAt <= Date.now()) return undefined;
        return entry.response.clone();
    }

    async delete(key) {
        return this.entries.delete(String(key));
    }
}

function fileFixture() {
    const records = new Map([['相册/report.pdf', {
        value: '',
        metadata: { FileName: 'report.pdf', FileType: 'application/pdf', Channel: 'CloudflareR2', FileSizeBytes: 10 },
    }]]);
    const settings = new Map();
    const calls = { settings: 0, metadata: 0, objects: 0, heads: 0 };
    const objectInfo = () => ({
        size: 10, etag: 'fixture', httpEtag: '"fixture"', uploaded: new Date('2026-01-01'),
        writeHttpMetadata() {},
    });
    const env = {
        img_url: {
            async get(key) { calls.settings++; return settings.get(key) ?? null; },
            async getWithMetadata(key) { calls.metadata++; return records.get(key) ?? null; },
            async put(key, value) { settings.set(key, value); },
            async delete(key) { records.delete(key); settings.delete(key); },
            async list() { return { keys: [], list_complete: true }; },
        },
        img_r2: {
            async head() { calls.heads++; return objectInfo(); },
            async get(_key, options = {}) {
                calls.objects++;
                const start = options.range?.offset ?? 0;
                const length = options.range?.length ?? 10;
                const bytes = new TextEncoder().encode('0123456789'.slice(start, start + length));
                return { ...objectInfo(), range: options.range, body: new Response(bytes).body };
            },
        },
    };
    async function request({ search = '', headers = {}, method = 'GET' } = {}) {
        const tasks = [];
        const context = {
            env, params: { path: encodeURIComponent('相册,report.pdf') }, data: {},
            request: new Request(`https://img.example/file/${encodeURIComponent('相册,report.pdf')}${search}`, { headers, method }),
            waitUntil(task) { tasks.push(task); },
        };
        const response = await serveFile(context);
        const body = await response.text();
        await Promise.all(tasks);
        return { response, body };
    }
    return { env, records, calls, request };
}

describe('free-tier cache integration and expiry', () => {
    let previousCaches;
    let previousFixedLengthStream;
    let previousNow;
    let now;
    let cache;

    beforeEach(() => {
        previousCaches = globalThis.caches;
        previousFixedLengthStream = globalThis.FixedLengthStream;
        previousNow = Date.now;
        now = 1_000_000;
        Date.now = () => now;
        cache = new ExpiringCache();
        globalThis.caches = { default: cache };
        globalThis.FixedLengthStream = class extends TransformStream {
            constructor(length) {
                let seen = 0;
                super({
                    transform(chunk, controller) {
                        seen += chunk.byteLength;
                        if (seen > length) throw new Error('Overlong fixed-length body');
                        controller.enqueue(chunk);
                    },
                    flush() {
                        if (seen !== length) throw new Error('Short fixed-length body');
                    },
                });
            }
        };
    });

    afterEach(() => {
        globalThis.caches = previousCaches;
        globalThis.FixedLengthStream = previousFixedLengthStream;
        Date.now = previousNow;
    });

    it('uses zero KV reads for a second anonymous GET and does not slide metadata expiry', async () => {
        const f = fileFixture();
        assert.equal((await f.request()).body, '0123456789');
        assert.deepEqual(f.calls, { settings: 1, metadata: 1, objects: 1, heads: 0 });
        const puts = cache.puts;
        now += 59_000;
        assert.equal((await f.request()).body, '0123456789');
        assert.deepEqual(f.calls, { settings: 1, metadata: 1, objects: 1, heads: 0 });
        assert.equal(cache.puts, puts);

        now += 2_000;
        assert.equal((await f.request()).body, '0123456789');
        assert.deepEqual(f.calls, { settings: 2, metadata: 2, objects: 1, heads: 0 });
        assert.equal(cache.puts, puts + 1, 'refresh only the expired metadata view');
    });

    it('shares preview/download bytes while preserving their Content-Disposition', async () => {
        const f = fileFixture();
        const preview = await f.request({ search: '?preview=1' });
        const download = await f.request({ search: '?download=1' });
        assert.match(preview.response.headers.get('Content-Disposition'), /^inline;/);
        assert.match(download.response.headers.get('Content-Disposition'), /^attachment;/);
        assert.equal(download.body, preview.body);
        assert.equal(f.calls.metadata, 1);
        assert.equal(f.calls.objects, 1);
    });

    it('preserves Range and validators after a full body has been cached', async () => {
        const f = fileFixture();
        await f.request();
        const partial = await f.request({ headers: { Range: 'bytes=2-5' } });
        assert.equal(partial.response.status, 206);
        assert.equal(partial.response.headers.get('Content-Range'), 'bytes 2-5/10');
        assert.equal(partial.body, '2345');
        const conditional = await f.request({ headers: { 'If-None-Match': '"fixture"' } });
        assert.equal(conditional.response.status, 304);
        assert.equal(conditional.body, '');
        assert.equal(f.calls.metadata, 3);
        assert.equal(cache.puts, 2, 'do not overwrite the full-body cache with a partial response');
    });

    it('removes both file entries on deletion and rechecks an expired missing record', async () => {
        const f = fileFixture();
        await f.request();
        f.records.clear();
        await purgeFileCache('https://img.example/file/' + encodeURIComponent('相册,report.pdf'));
        assert.equal(cache.entries.size, 0);
        assert.equal((await f.request()).response.status, 404);

        const other = fileFixture();
        await other.request();
        other.records.clear();
        now += 61_000;
        assert.equal((await other.request()).response.status, 404);
    });

    it('bypasses the cache for credentials, validators, temporary access and unknown queries', async () => {
        const cases = [
            { headers: { Cookie: 'theme=dark' } },
            { headers: { Authorization: 'Bearer fixture' } },
            ...['Range', 'If-Range', 'If-Match', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since']
                .map(name => ({ headers: { [name]: 'fixture' } })),
            { method: 'HEAD' }, { search: '?v=2' },
            { skipDomainCheck: true }, { fileAccess: { isTempLinkAccess: true } },
            { env: { DISABLE_FILE_CACHE: 'true' } },
        ];
        let reads = 0;
        for (const entry of cases) {
            const { search = '', headers = {}, method = 'GET', ...options } = entry;
            const result = await readFileWithCache({
                env: {}, ...options,
                request: new Request(`https://img.example/file/photo.jpg${search}`, { headers, method }),
            }, 'photo.jpg', {
                async getWithMetadata() { reads++; return { value: '', metadata: { FileName: 'photo.jpg' } }; },
            });
            assert.equal(result.response, null);
        }
        assert.equal(reads, cases.length);
        assert.equal(cache.matches, 0);
    });

    it('keeps configured size limits and missing Cache API environments functional', async () => {
        const f = fileFixture();
        f.env.FILE_CACHE_MAX_BYTES = '4';
        await f.request();
        assert.equal(cache.entries.size, 0);
        globalThis.caches = undefined;
        assert.equal((await f.request()).body, '0123456789');
        await writeListCache('https://img.example/api/public/list', 'public', '', {});
        assert.equal(await readListCache('https://img.example/api/public/list'), null);
        await purgePublicFileListCache('https://img.example', '目录 & 空格/');
        await purgeRandomFileListCache('https://img.example', '目录 & 空格/');
        await purgeCFCache(f.env, 'https://img.example/file/missing.pdf');
    });

    it('expires lists in 60 seconds and invalidates pages and ancestor directories with encoded names', async () => {
        const origin = 'https://img.example';
        const keys = [
            buildListCacheKey(origin, 'public', { dir: '目录 & 空格/子目录', recursive: false, start: 100, count: 25 }),
            buildListCacheKey(origin, 'public', { dir: '目录 & 空格', recursive: true, start: 0, count: 50 }),
            buildListCacheKey(origin, 'public', { dir: '', recursive: true, start: 50, count: 50 }),
        ];
        for (const key of keys) {
            const dir = new URL(key).searchParams.get('dir');
            await writeListCache(key, 'public', dir, { files: [] });
        }
        assert.equal(new URL(keys[0]).searchParams.get('dir'), '目录 & 空格/子目录');
        assert.equal(new URL(keys[0]).searchParams.size, 4);
        await purgeListCache(origin, 'public', ['目录 & 空格/子目录/']);
        for (const key of keys) assert.equal(await readListCache(key), null);

        await writeListCache(keys[0], 'public', '目录 & 空格/子目录', { files: [] });
        now += 60_000;
        assert.equal(await readListCache(keys[0]), null);
    });

    it('shares raw settings across env objects and invalidates a completed save immediately', async () => {
        const f = fileFixture();
        const a = getDatabase(f.env);
        const b = getDatabase({ img_url: f.env.img_url });
        const key = 'manage@sysConfig@upload';
        await a.put(key, '{"value":1}');
        assert.deepEqual(await Promise.all([a.get(key), b.get(key), a.get(key)]), ['{"value":1}', '{"value":1}', '{"value":1}']);
        assert.equal(f.calls.settings, 1);
        await b.put(key, '{"value":2}');
        assert.equal(await a.get(key), '{"value":2}');
        assert.equal(f.calls.settings, 2);
        await b.delete(key);
        assert.equal(await a.get(key), null);
        assert.equal(f.calls.settings, 3);
    });

    it('retries failed setting reads and prevents in-flight reads from repopulating after save', async () => {
        let release;
        let reads = 0;
        let value = 'old';
        const kv = {
            async get() {
                reads++;
                if (reads === 1) throw new Error('temporary KV outage');
                if (reads === 2) return new Promise(resolve => { release = resolve; });
                return value;
            },
            async put(_key, next) { value = next; },
        };
        const db = getDatabase({ img_url: kv });
        const key = 'manage@sysConfig@others';
        await assert.rejects(db.get(key), /temporary KV outage/);
        const pending = db.get(key);
        await Promise.resolve();
        await db.put(key, 'new');
        release('old');
        assert.equal(await pending, 'old');
        assert.equal(await db.get(key), 'new');
        assert.equal(reads, 3);
    });

    it('expires configuration without sliding TTL and rebuilds values using the current env', async () => {
        const f = fileFixture();
        const key = 'manage@sysConfig@upload';
        const db = getDatabase(f.env);
        await db.put(key, '{}');
        const first = await getUploadConfig(db, { TG_BOT_TOKEN: 'fixture-a', TG_CHAT_ID: 'fixture-chat' });
        now += 59_000;
        const second = await getUploadConfig(db, { TG_BOT_TOKEN: 'fixture-b', TG_CHAT_ID: 'fixture-chat' });
        assert.equal(first.telegram.channels[0].botToken, 'fixture-a');
        assert.equal(second.telegram.channels[0].botToken, 'fixture-b');
        assert.equal(f.calls.settings, 1);
        now += 2_000;
        await getUploadConfig(db, {});
        assert.equal(f.calls.settings, 2);
    });

    it('hydrates management records only when the SQL index omitted full metadata', async () => {
        let reads = 0;
        const db = {
            async getWithMetadata() {
                reads++;
                return { metadata: { FileName: 'photo.jpg', Channel: 'S3', ChannelName: 'fixture', S3FileKey: 'original/photo.jpg', UploadIP: 'fixture-ip' } };
            },
        };
        const viewContext = {
            uploadConfig: { s3: { channels: [{ name: 'fixture', endpoint: 'https://objects.example', bucketName: 'photos', pathStyle: true, cdnDomain: 'https://cdn.example' }] } },
        };
        const full = await serializeFileRecordForManagement(db, {}, {
            id: 'photo.jpg', indexMetadataOnly: true, metadata: { FileName: 'photo.jpg', Channel: 'S3', ChannelName: 'fixture' },
        }, viewContext);
        assert.equal(full.metadata.S3FileKey, 'original/photo.jpg');
        assert.equal(full.metadata.S3Location, 'https://objects.example/photos/original/photo.jpg');
        assert.equal(full.metadata.UploadIP, 'fixture-ip');
        assert.equal(reads, 1);
        await serializeFileRecordForManagement(db, {}, { id: 'photo.jpg', metadata: full.metadata }, viewContext);
        assert.equal(reads, 1);
    });

    it('hydrates a management page with one bulk metadata read', async () => {
        let bulkReads = 0;
        let individualReads = 0;
        let requestedIds = [];
        const records = Array.from({ length: 50 }, (_, index) => ({
            id: `photo-${index}.jpg`,
            indexMetadataOnly: true,
            metadata: {
                FileName: `photo-${index}.jpg`,
                Channel: 'S3',
                ChannelName: 'fixture',
            },
        }));
        const db = {
            async getManyWithMetadata(ids) {
                bulkReads++;
                requestedIds = ids;
                return new Map(ids.map(id => [id, {
                    metadata: {
                        FileName: id,
                        Channel: 'S3',
                        ChannelName: 'fixture',
                        S3FileKey: `original/${id}`,
                        UploadIP: 'fixture-ip',
                    },
                }]));
            },
            async getWithMetadata() {
                individualReads++;
                throw new Error('per-record hydration must not run');
            },
        };
        const viewContext = {
            uploadConfig: {
                s3: {
                    channels: [{
                        name: 'fixture',
                        endpoint: 'https://objects.example',
                        bucketName: 'photos',
                        pathStyle: true,
                    }],
                },
            },
        };

        const hydrated = await serializeFileRecordsForManagement(
            db,
            {},
            records,
            viewContext
        );

        assert.equal(bulkReads, 1);
        assert.equal(individualReads, 0);
        assert.equal(requestedIds.length, records.length);
        assert.equal(hydrated.length, records.length);
        assert.equal(hydrated[0].metadata.UploadIP, 'fixture-ip');
        assert.equal(
            hydrated[49].metadata.S3Location,
            'https://objects.example/photos/original/photo-49.jpg'
        );
    });
});
