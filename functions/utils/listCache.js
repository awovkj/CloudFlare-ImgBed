// Cache API entries use response Cache-Control; KV's expirationTtl is not a
// supported third argument to Cache.put(). Keep lists fresh across POPs too.
const LIST_CACHE_SECONDS = 60;
const MAX_TRACKED_KEYS = 512;
const trackedCaches = new WeakMap();

export function getEdgeCache() {
    return typeof caches !== 'undefined' ? caches?.default || null : null;
}

export function buildListCacheKey(origin, kind, options = {}) {
    const url = new URL(kind === 'random' ? '/random' : '/api/public/list', origin);
    for (const [key, value] of Object.entries(options)) {
        url.searchParams.set(key, String(value));
    }
    return url.toString();
}

export async function readListCache(key) {
    const cache = getEdgeCache();
    if (typeof cache?.match !== 'function') return null;
    try {
        const response = await cache.match(key);
        return response ? await response.json() : null;
    } catch (error) {
        console.warn('List cache read failed:', error.message);
        return null;
    }
}

export async function writeListCache(key, kind, directory, value) {
    const cache = getEdgeCache();
    if (typeof cache?.put !== 'function') return;
    let keys = trackedCaches.get(cache);
    if (!keys) {
        keys = new Map();
        trackedCaches.set(cache, keys);
    }
    keys.set(key, { kind, directory: normalizeDirectory(directory) });
    while (keys.size > MAX_TRACKED_KEYS) keys.delete(keys.keys().next().value);
    try {
        await cache.put(key, new Response(JSON.stringify(value), {
            headers: {
                'Content-Type': 'application/json',
                'Cache-Control': `public, max-age=${LIST_CACHE_SECONDS}`,
            },
        }));
    } catch (error) {
        console.warn('List cache write failed:', error.message);
    }
}

export async function purgeListCache(origin, kind, directories) {
    const cache = getEdgeCache();
    if (!cache) return;
    const changed = new Set(['']);
    for (const directory of directories) {
        const segments = normalizeDirectory(directory).split('/').filter(Boolean);
        for (let count = 1; count <= segments.length; count++) {
            changed.add(segments.slice(0, count).join('/'));
        }
    }
    const deleteKeys = new Set();
    const tracked = trackedCaches.get(cache);
    for (const [key, entry] of tracked || []) {
        if (new URL(key).origin === origin && entry.kind === kind && changed.has(entry.directory)) {
            deleteKeys.add(key);
            tracked.delete(key);
        }
    }
    for (const dir of changed) {
        if (kind === 'random') {
            deleteKeys.add(buildListCacheKey(origin, kind, { dir, content: 'image', orientation: '' }));
        } else {
            for (const recursive of [false, true]) {
                deleteKeys.add(buildListCacheKey(origin, kind, { dir, recursive, start: 0, count: 50 }));
            }
        }
    }
    if (typeof cache.delete === 'function') {
        await Promise.allSettled([...deleteKeys].map(key => Promise.resolve().then(() => cache.delete(key))));
        return;
    }

    // Older tests and non-Cache API shims may only expose put(). Writing an
    // already-expired response keeps invalidation working without throwing.
    if (typeof cache.put === 'function') {
        await Promise.allSettled([...deleteKeys].map(key => cache.put(
            key,
            new Response(null, { headers: { 'Cache-Control': 'max-age=0' } }),
        )));
    }
}

function normalizeDirectory(directory) {
    return String(directory || '').replace(/^\/+|\/+$/g, '');
}
