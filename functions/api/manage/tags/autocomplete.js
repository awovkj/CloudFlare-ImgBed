import { readIndex } from "../../../utils/indexManager.js";
import { filterTagsByPrefix } from "../../../utils/tagHelpers.js";
import { queryTagSuggestions } from "../../../utils/indexQuery.js";

export function buildFallbackTagResponse(result, prefix, limit) {
    const files = Array.isArray(result?.files) ? result.files : [];
    const allTags = new Set();
    for (const file of files) {
        if (file.metadata && Array.isArray(file.metadata.Tags)) {
            file.metadata.Tags.forEach(tag => {
                if (tag && typeof tag === 'string') {
                    allTags.add(tag.toLowerCase().trim());
                }
            });
        }
    }

    const tagsArray = Array.from(allTags).sort();
    const filteredTags = prefix
        ? filterTagsByPrefix(tagsArray, prefix, limit)
        : tagsArray.slice(0, limit);
    const declaredTotal = Number(result?.totalCount);
    const sampleComplete = Number.isFinite(declaredTotal)
        ? files.length >= declaredTotal
        : files.length < 1000;

    return {
        success: true,
        prefix,
        tags: filteredTags,
        total: filteredTags.length,
        hasMore: !sampleComplete || tagsArray.length > filteredTags.length,
        sampled: !sampleComplete,
        complete: sampleComplete,
    };
}

/**
 * Tag Autocomplete API
 *
 * GET /api/manage/tags/autocomplete?prefix=ph - Get tag suggestions
 *
 * Returns all tags matching the given prefix, useful for autocomplete functionality
 */
export async function onRequest(context) {
    const { request } = context;

    const url = new URL(request.url);

    if (request.method !== 'GET') {
        return new Response(JSON.stringify({
            error: 'Method not allowed',
            allowedMethods: ['GET']
        }), {
            status: 405,
            headers: { 'Content-Type': 'application/json' }
        });
    }

    try {
        // Get prefix from query parameters
        const prefix = url.searchParams.get('prefix') || '';
        const limit = parseInt(url.searchParams.get('limit') || '20', 10);

        // Validate limit
        if (limit < 1 || limit > 100) {
            return new Response(JSON.stringify({
                error: 'Invalid limit',
                message: 'Limit must be between 1 and 100'
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' }
            });
        }

        const sqlResult = await queryTagSuggestions(context, { prefix, limit });
        if (sqlResult) {
            return new Response(JSON.stringify({
                success: true,
                prefix,
                tags: sqlResult.tags,
                total: sqlResult.total,
                hasMore: sqlResult.hasMore
            }), {
                status: 200,
                headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'private, max-age=60'
                }
            });
        }

        // KV fallback. Its existing contract samples at most 1000 rows.
        const result = await readIndex(context, {
            start: 0,
            count: 1000,
            includeSubdirFiles: true
        });

        if (!result.success) {
            return new Response(JSON.stringify({
                error: 'Failed to read index',
                message: 'Index not available'
            }), {
                status: 500,
                headers: { 'Content-Type': 'application/json' }
            });
        }

        const fallback = buildFallbackTagResponse(result, prefix, limit);
        return new Response(JSON.stringify(fallback), {
            status: 200,
            headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'private, max-age=60' // 认证接口仅私有缓存 1 分钟
            }
        });

    } catch (error) {
        console.error('Error in tag autocomplete:', error);
        return new Response(JSON.stringify({
            error: 'Internal server error',
            message: error.message
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' }
        });
    }
}
