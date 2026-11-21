import { D1Database } from './d1Database.js';
import { SETTINGS_KEYS, getCachedSetting, invalidateSettingCache } from './settingsCache.js';
import { getD1BindingIdentity } from './d1QueryBudget.js';

// 模块级适配器缓存：Cloudflare Workers 在同一 isolate 内复用模块，但不同请求可能使用不同 env。
// 使用 WeakMap 以 env 对象为键，避免持有强引用导致内存泄漏。
const adapterCache = new WeakMap();

/**
 * 创建数据库适配器
 * @param {Object} env - 环境变量
 * @returns {Object} 数据库适配器实例
 */
function createDatabaseAdapter(env) {
    // 检查是否配置了数据库
    if (env.img_url && typeof env.img_url.get === 'function') {
        // 使用KV存储
        return new KVAdapter(env.img_url);
    } else if (env.img_d1 && typeof env.img_d1.prepare === 'function') {
        // 使用D1数据库
        return new KVAdapter(new D1Database(env.img_d1), getD1BindingIdentity(env.img_d1));
    } else {
        console.error('No database configured. Please configure either KV (env.img_url) or D1 (env.img_d1).');
        return null;
    }
}

/**
 * KV适配器类
 * 保持与原有KV接口的兼容性
 * 优化：直接返回 KV 的 Promise，避免不必要的 async/await 微任务开销
 */
class KVAdapter {
    constructor(kv, cacheIdentity = kv) {
        this.kv = kv;
        this._settingsCacheIdentity = cacheIdentity;
        this._settingsCacheManaged = true;
    }

    put(key, value, options) {
        invalidateSettingCache(this._settingsCacheIdentity, key);
        return Promise.resolve(this.kv.put(key, value, options || {}))
            .finally(() => invalidateSettingCache(this._settingsCacheIdentity, key));
    }

    get(key, options) {
        if (!SETTINGS_KEYS.has(key) || (options && Object.keys(options).length > 0)) {
            return this.kv.get(key, options || {});
        }
        return getCachedSetting(this._settingsCacheIdentity, key, () => this.kv.get(key, {}));
    }

    getWithMetadata(key, options) {
        return this.kv.getWithMetadata(key, options || {});
    }

    async getManyWithMetadata(keys, options = {}) {
        const ids = [...new Set(keys.filter(key => typeof key === 'string' && key))];
        if (typeof this.kv.getManyWithMetadata === 'function') {
            return this.kv.getManyWithMetadata(ids, options);
        }
        const records = new Map();
        // Native KV bulk reads count as one internal operation per 100 keys;
        // billing still counts every key. This keeps 1,000-row repair pages
        // below the Worker's 1,000 internal-operation limit.
        for (let offset = 0; offset < ids.length; offset += 100) {
            const batch = await readMetadataBatch(this.kv, ids.slice(offset, offset + 100), options);
            for (const [key, record] of batch) records.set(key, record);
        }
        return records;
    }

    delete(key, options) {
        invalidateSettingCache(this._settingsCacheIdentity, key);
        return Promise.resolve(this.kv.delete(key, options || {}))
            .finally(() => invalidateSettingCache(this._settingsCacheIdentity, key));
    }

    async deleteMany(keys) {
        const ids = [...new Set(keys)];
        const results = new Map();
        for (const id of ids) invalidateSettingCache(this._settingsCacheIdentity, id);
        try {
            if (typeof this.kv.deleteMany === 'function') {
                try {
                    const deleteResults = await this.kv.deleteMany(ids);
                    if (deleteResults instanceof Map) {
                        for (const id of ids) {
                            results.set(id, deleteResults.get(id) || {
                                success: false,
                                error: new Error('Storage did not report a delete result'),
                            });
                        }
                    } else {
                        for (const id of ids) results.set(id, { success: true });
                    }
                } catch (error) {
                    const deleteResults = error?.deleteManyResults;
                    for (const id of ids) {
                        results.set(id, deleteResults instanceof Map && deleteResults.has(id)
                            ? deleteResults.get(id)
                            : { success: false, error });
                    }
                }
            } else {
                for (let offset = 0; offset < ids.length; offset += 10) {
                    await Promise.all(ids.slice(offset, offset + 10).map(async id => {
                        try {
                            await this.kv.delete(id);
                            results.set(id, { success: true });
                        } catch (error) {
                            results.set(id, { success: false, error });
                        }
                    }));
                }
            }
            return results;
        } finally {
            for (const id of ids) invalidateSettingCache(this._settingsCacheIdentity, id);
        }
    }

    list(options) {
        return this.kv.list(options || {});
    }
}

async function readMetadataBatch(kv, keys, options) {
    if (keys.length === 1) {
        return new Map([[keys[0], await kv.getWithMetadata(keys[0], options)]]);
    }
    try {
        const records = await kv.getWithMetadata(keys, options);
        if (records instanceof Map) return records;
    } catch (error) {
        // Large legacy manifests can exceed KV's 25 MB bulk response limit.
        // Split only that failure; an outage must propagate to the repair.
        if (Number(error?.status) === 413 || /\b413\b|response.*too large|response.*size.*limit/i.test(error?.message || '')) {
            const middle = Math.ceil(keys.length / 2);
            const left = await readMetadataBatch(kv, keys.slice(0, middle), options);
            const right = await readMetadataBatch(kv, keys.slice(middle), options);
            return new Map([...left, ...right]);
        }
        // Older KV-compatible adapters may support only a string key.
        if (!(error instanceof TypeError)) throw error;
    }
    const records = new Map();
    for (let offset = 0; offset < keys.length; offset += 10) {
        const batch = await Promise.all(keys.slice(offset, offset + 10).map(async key =>
            [key, await kv.getWithMetadata(key, options)]));
        for (const [key, record] of batch) records.set(key, record);
    }
    return records;
}

/**
 * 获取数据库实例的便捷函数
 * 这个函数可以在整个应用中使用，确保一致的数据库访问
 * @param {Object} env - 环境变量
 * @returns {Object} 数据库实例
 */
export function getDatabase(env) {
    // 先查缓存
    const cached = adapterCache.get(env);
    if (cached) return cached;

    const adapter = createDatabaseAdapter(env);
    if (!adapter) {
        throw new Error('Database not configured. Please configure D1 database (env.img_d1) or KV storage (env.img_url).');
    }

    adapterCache.set(env, adapter);
    return adapter;
}

/**
 * 检查数据库配置
 * @param {Object} env - 环境变量
 * @returns {Object} 配置信息
 */
export function checkDatabaseConfig(env) {
    const hasD1 = !!(env.img_d1 && typeof env.img_d1.prepare === 'function');
    const hasKV = !!(env.img_url && typeof env.img_url.get === 'function');

    return {
        hasD1,
        hasKV,
        usingD1: !hasKV && hasD1,
        usingKV: hasKV,
        configured: hasD1 || hasKV
    };
}
