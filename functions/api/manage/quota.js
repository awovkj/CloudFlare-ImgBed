/**
 * 容量配额管理 API
 * GET: 获取各渠道容量统计（从索引元数据读取）
 * POST: 混合模式重算合并容量；完整/纯 KV 模式触发索引重建
 */

import { getIndexMeta, rebuildIndex } from '../../utils/indexManager.js';
import { getIndexDb } from '../../utils/indexSql.js';
import { getIndexCoverage } from '../../utils/indexMode.js';

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env } = context;

    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders });
    }

    // GET: 获取完整容量统计；混合模式合并旧 KV 与新 D1。
    if (request.method === 'GET') {
        return await getQuotaStats(context);
    }

    // POST: 根据持久索引模式重新统计容量
    if (request.method === 'POST') {
        return await recalculateQuota(context);
    }

    return new Response('Method not allowed', { status: 405, headers: corsHeaders });
}

// 获取各渠道容量统计（从索引元数据读取）
async function getQuotaStats(context) {
    try {
        const indexMeta = await getIndexMeta(context);
        assertCompleteQuota(indexMeta);

        return new Response(JSON.stringify({
            success: true,
            quotaStats: indexMeta.channelStats || {},
            totalSizeMB: indexMeta.totalSizeMB || 0,
            totalCount: indexMeta.totalCount || 0,
            lastUpdated: indexMeta.lastUpdated
        }), {
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    } catch (error) {
        return new Response(JSON.stringify({
            success: false,
            error: error.message
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    }
}

// 重新统计容量；混合模式只重算完整视图，不导入旧数据。
async function recalculateQuota(context) {
    try {
        const indexDb = getIndexDb(context.env);
        if (indexDb && (await getIndexCoverage(indexDb)).mode === 'hybrid') {
            // The immutable legacy baseline plus live D1 aggregates already
            // covers both stores. Recompute this view without an import or
            // changing the legacy bucket snapshot.
            const indexMeta = await getIndexMeta(context);
            assertCompleteQuota(indexMeta);
            return new Response(JSON.stringify({
                success: true,
                message: 'Quota recalculated from the hybrid index',
                channelStats: indexMeta.channelStats || {},
                totalSizeMB: indexMeta.totalSizeMB || 0,
                totalCount: indexMeta.totalCount || 0,
                totalUniqueFiles: indexMeta.totalCount || 0,
                source: 'hybrid',
            }), {
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }
        // 重建索引会自动重新计算所有容量统计
        const result = await rebuildIndex(context);

        if (!result.success) {
            return new Response(JSON.stringify({
                success: false,
                error: result.error || 'Failed to rebuild index'
            }), {
                status: 500,
                headers: { 'Content-Type': 'application/json', ...corsHeaders }
            });
        }

        // 重建完成后，获取最新的统计数据
        const indexMeta = await getIndexMeta(context);
        assertCompleteQuota(indexMeta);

        return new Response(JSON.stringify({
            success: true,
            message: 'Quota recalculated successfully',
            channelStats: indexMeta.channelStats || {},
            totalSizeMB: indexMeta.totalSizeMB || 0,
            totalCount: indexMeta.totalCount || 0,
            totalUniqueFiles: result.indexedCount
        }), {
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    } catch (error) {
        return new Response(JSON.stringify({
            success: false,
            error: error.message
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    }
}

function assertCompleteQuota(indexMeta) {
    if (!indexMeta?.success) {
        throw new Error(indexMeta?.error || 'Complete index quota statistics are unavailable');
    }
}
