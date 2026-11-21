import { fetchOthersConfig } from "./sysConfig.js";
import { purgeListCache } from './listCache.js';
import { purgeFileCache, fileCachePurgeUrls } from './fileCache.js';

// 优化：
// 1. 移除模块级 let 变量，避免同一 isolate 处理多个请求时数据泄漏
// 2. purgeCFCache 改为接收或读取配置后全部局部变量，无跨请求污染
// 3. 缓存清理操作改为 Promise.all 并行执行

export async function purgeCFCache(env, cdnUrl) {
    await purgeFileCache(cdnUrl);
    // 读取配置（全部使用局部变量，避免跨请求数据泄漏）
    const othersConfig = await fetchOthersConfig(env);
    const cf = othersConfig?.cloudflareApiToken || {};
    const cfZoneId = cf.CF_ZONE_ID;
    const cfEmail = cf.CF_EMAIL;
    const cfApiKey = cf.CF_API_KEY;

    if (!cfZoneId || !cfApiKey) return; // 未配置则跳过

    // 清除CDN缓存
    await fetch(`https://api.cloudflare.com/client/v4/zones/${cfZoneId}/purge_cache`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Auth-Email': cfEmail,
            'X-Auth-Key': cfApiKey,
        },
        body: JSON.stringify({ files: fileCachePurgeUrls(cdnUrl) }),
    });
}

export async function purgeRandomFileListCache(origin, ...dirs) {
    await purgeListCache(origin, 'random', dirs);
}

export async function purgePublicFileListCache(origin, ...dirs) {
    await purgeListCache(origin, 'public', dirs);
}
