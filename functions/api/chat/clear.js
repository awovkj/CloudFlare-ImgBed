import { ensureChatAdminAccess, clearChatHistory, jsonResponse } from './shared.js';

const RETRYABLE_CLEAR_CODES = new Set([
    'DEDICATED_INDEX_NOT_READY',
    'HYBRID_INDEX_NOT_READY',
    'DEDICATED_INDEX_STATE_FAILED',
    'DEDICATED_INDEX_QUERY_FAILED',
    'HYBRID_INDEX_QUERY_FAILED',
]);

function clearFailureStatus(error) {
    if (error?.code === 'D1_QUERY_BUDGET_EXHAUSTED') return 429;
    if (RETRYABLE_CLEAR_CODES.has(error?.code)) return 503;
    return 500;
}

function clearFailureMessage(error) {
    switch (error?.code) {
        case 'D1_QUERY_BUDGET_EXHAUSTED':
            return '本次清空涉及的记录较多，请稍后再次点击清空以继续。';
        case 'DEDICATED_INDEX_NOT_READY':
        case 'HYBRID_INDEX_NOT_READY':
            return 'D1 索引尚未就绪，请等待索引迁移或重建完成后再清空 Chat 记录。';
        case 'DEDICATED_INDEX_STATE_FAILED':
        case 'DEDICATED_INDEX_QUERY_FAILED':
        case 'HYBRID_INDEX_QUERY_FAILED':
            return 'D1 索引暂时不可用，请稍后重试。';
        default:
            return '清空 Chat 记录失败，请稍后重试。';
    }
}

/**
 * Turn a failed clear into a readable JSON error. Previously any thrown error
 * reached the worker's generic handler, so the page only showed
 * "Internal Server Error" with no hint about the actual (often retryable)
 * cause.
 */
export function buildChatClearFailureResponse(error) {
    const requestId = crypto.randomUUID();
    console.error(`[chat-clear] requestId=${requestId}`, error);
    return jsonResponse({
        success: false,
        code: error?.code || 'CHAT_CLEAR_FAILED',
        error: clearFailureMessage(error),
        requestId,
    }, clearFailureStatus(error));
}

export async function onRequest(context) {
    const access = await ensureChatAdminAccess(context);
    if (access.response) {
        return access.response;
    }

    if (context.request.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405);
    }

    let result;
    try {
        result = await clearChatHistory(context);
    } catch (error) {
        return buildChatClearFailureResponse(error);
    }

    return jsonResponse({
        success: result.failedIds.length === 0,
        deletedIds: result.deletedIds,
        failedIds: result.failedIds,
        retainedIds: result.retainedIds,
        deletedCount: result.deletedIds.length,
        failedCount: result.failedIds.length,
        retainedCount: result.retainedIds.length,
    });
}
