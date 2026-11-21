import { getEdgeCache } from './listCache.js';

const METADATA_CACHE_SECONDS = 60;
const DEFAULT_MAX_CACHE_BYTES = 20 * 1024 * 1024;
const LOCAL_PARAMETERS = new Set(['preview', 'download', 'disposition']);
const CONDITIONAL_HEADERS = ['Range', 'If-Range', 'If-Match', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since'];

export function fileCacheUrl(origin, fileId) {
    return new URL(`/file/${fileId.split('/').map(encodeURIComponent).join('/')}`, origin).toString();
}

function metadataCacheUrl(url) {
    const key = new URL(url);
    key.searchParams.set('__cfbed_metadata', '1');
    return key.toString();
}

function isCacheRequest(context) {
    const { request, env } = context;
    if (env.DISABLE_FILE_CACHE === 'true' || request.method !== 'GET' || context.skipDomainCheck || context.fileAccess?.isTempLinkAccess) return false;
    if (request.headers.has('Cookie') || request.headers.has('Authorization')) return false;
    if (CONDITIONAL_HEADERS.some(header => request.headers.has(header))) return false;
    const url = new URL(request.url);
    return [...url.searchParams.keys()].every(key => LOCAL_PARAMETERS.has(key));
}

// Cached metadata is independently rechecked every minute, even when the body
// has a seven-day edge lifetime. The ordinary access checks still run on hits.
export async function readFileWithCache(context, fileId, db) {
    const cache = getEdgeCache();
    if (!isCacheRequest(context) || typeof cache?.match !== 'function') {
        return { record: await db.getWithMetadata(fileId), response: null };
    }
    const key = fileCacheUrl(new URL(context.request.url).origin, fileId);
    let cachedBody = null;
    let cachedMetadata = null;
    try {
        [cachedBody, cachedMetadata] = await Promise.all([
            cache.match(key), cache.match(metadataCacheUrl(key)),
        ]);
        if (cachedBody?.status === 200 && cachedMetadata?.status === 200) {
            const metadata = await cachedMetadata.json();
            if (metadata && typeof metadata.FileName === 'string' && typeof metadata.Channel === 'string') {
                return { record: { value: '', metadata }, response: cachedBody, metadataFromCache: true };
            }
        }
    } catch (error) {
        console.warn('File cache read failed:', error.message);
    }
    const record = await db.getWithMetadata(fileId);
    // Chunk manifests and redirects are always served using the original path.
    if (!record?.metadata || record.metadata.IsChunked || record.metadata.Channel === 'External') {
        cachedBody?.body?.cancel().catch(() => {});
        return { record, response: null };
    }
    return { record, response: cachedBody?.status === 200 ? cachedBody : null };
}

export function storeFileInCache(context, fileId, record, response) {
    const cache = getEdgeCache();
    if (!isCacheRequest(context) || typeof cache?.put !== 'function' || response.status !== 200 ||
        !response.headers.get('Cache-Control')?.startsWith('public,') || record?.metadata?.IsChunked) return;
    if (context.fileCacheBodyHit && context.fileCacheMetadataHit) return;
    const length = response.headers.get('Content-Length');
    const size = length === null ? NaN : Number(length);
    const configuredMaximum = Number(context.env.FILE_CACHE_MAX_BYTES);
    const maximum = Number.isSafeInteger(configuredMaximum) && configuredMaximum > 0
        ? Math.min(configuredMaximum, 32 * 1024 * 1024) : DEFAULT_MAX_CACHE_BYTES;
    if (!Number.isSafeInteger(size) || size < 0 || size > maximum) return;

    const metadata = record?.metadata || {};
    const view = {};
    for (const name of ['FileName', 'FileType', 'FileSizeBytes', 'Channel', 'ChannelName', 'ListType', 'Label']) {
        if (metadata[name] !== undefined) view[name] = metadata[name];
    }
    // Supply fields for old Telegraph records without altering persisted data.
    view.FileName ||= fileId;
    view.Channel ||= '';
    const key = fileCacheUrl(new URL(context.request.url).origin, fileId);
    const writes = [Promise.resolve().then(() => cache.put(metadataCacheUrl(key), new Response(JSON.stringify(view), {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${METADATA_CACHE_SECONDS}` },
        })))];
    if (!context.fileCacheBodyHit) {
        const copy = response.clone();
        writes.push(Promise.resolve().then(() => cache.put(key, copy)));
    }
    const task = Promise.allSettled(writes).then(results => {
        for (const result of results) {
            if (result.status === 'rejected') console.warn('File cache write failed:', result.reason?.message);
        }
    });
    if (typeof context.waitUntil === 'function') context.waitUntil(task);
    else task.catch(() => {});
}

export async function purgeFileCache(cdnUrl) {
    const cache = getEdgeCache();
    if (typeof cache?.delete !== 'function') return;
    try {
        const input = new URL(cdnUrl);
        if (!input.pathname.startsWith('/file/')) return;
        const fileId = decodeURIComponent(input.pathname.slice('/file/'.length)).split(',').join('/');
        const key = fileCacheUrl(input.origin, fileId);
        await Promise.allSettled([key, metadataCacheUrl(key)].map(url => Promise.resolve().then(() => cache.delete(url))));
    } catch (error) {
        console.warn('File cache purge failed:', error.message);
    }
}

export function fileCachePurgeUrls(cdnUrl) {
    try {
        const input = new URL(cdnUrl);
        if (!input.pathname.startsWith('/file/')) return [cdnUrl];
        const fileId = decodeURIComponent(input.pathname.slice('/file/'.length)).split(',').join('/');
        const key = fileCacheUrl(input.origin, fileId);
        return [...new Set([cdnUrl, key, metadataCacheUrl(key)])];
    } catch {
        return [cdnUrl];
    }
}
