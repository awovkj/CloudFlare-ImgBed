// Cache persisted settings strings by storage binding. Callers rebuild their
// configuration objects using the current env on every request.
export const SETTINGS_CACHE_TTL_MS = 60_000;
export const SETTINGS_KEYS = new Set([
    'manage@sysConfig@upload',
    'manage@sysConfig@security',
    'manage@sysConfig@page',
    'manage@sysConfig@others',
]);

const bindingCaches = new WeakMap();

function getBindingCache(binding) {
    let cache = bindingCaches.get(binding);
    if (!cache) {
        cache = new Map();
        bindingCaches.set(binding, cache);
    }
    return cache;
}

export function invalidateSettingCache(binding, key) {
    bindingCaches.get(binding)?.delete(key);
}

export function getCachedSetting(binding, key, load) {
    const cache = getBindingCache(binding);
    const cached = cache.get(key);
    if (cached?.promise) return cached.promise;
    if (cached?.expiresAt > Date.now()) return Promise.resolve(cached.value);

    const entry = {};
    entry.promise = Promise.resolve().then(load).then(value => {
        // A save can invalidate an in-flight read. Never put its old result
        // back into the cache after the save has completed.
        if (cache.get(key) === entry) {
            entry.value = value;
            entry.expiresAt = Date.now() + SETTINGS_CACHE_TTL_MS;
            entry.promise = null;
        }
        return value;
    }, error => {
        if (cache.get(key) === entry) cache.delete(key);
        throw error;
    });
    cache.set(key, entry);
    return entry.promise;
}

// The adapter already uses the binding cache; plain database objects passed
// directly to configuration loaders (including tests) use the same contract.
export function readCachedSetting(db, key) {
    return db._settingsCacheManaged
        ? db.get(key)
        : getCachedSetting(db, key, () => db.get(key));
}

export function invalidateDatabaseSetting(db, key) {
    invalidateSettingCache(db._settingsCacheIdentity || db, key);
}
