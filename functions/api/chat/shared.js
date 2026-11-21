import { fetchOthersConfig, fetchUploadConfig } from '../../utils/sysConfig.js';
import { buildCorsHeaders } from '../../utils/cors.js';
import { userAuthCheck, UnauthorizedResponse } from '../../utils/auth/userAuth.js';
import { CHAT_DIRECTORY, CHAT_DIRECTORY_PREFIX, CHAT_RECORD_TYPE, CHAT_SOURCE_APP, CHAT_TEXT_PREFIX, createChatTextRecordId, isChatTransferRecord, listAllKeysByPrefix } from '../../utils/chat.js';
import { getDatabase } from '../../utils/databaseAdapter.js';
import { addFileToIndex, readIndex, batchRemoveFilesFromIndex } from '../../utils/indexManager.js';
import { requireIndexMutation } from '../../utils/indexMutation.js';
import { flushPendingOperations } from '../../utils/indexPending.js';
import { getD1QueryBudget, withD1QueryBudget } from '../../utils/d1QueryBudget.js';
import {
    finalizeStoredFileDeletion,
    prepareStoredFileDeletion,
} from '../../utils/deleteFile.js';
import { TelegramAPI } from '../../utils/telegramAPI.js';

// CORS 跨域响应头（集中定义见 functions/utils/cors.js）
export const chatCorsHeaders = buildCorsHeaders({
    methods: 'GET, POST, OPTIONS',
    headers: 'Content-Type, Authorization, authCode',
});

export const CHAT_CLEAR_INDEX_DRAIN_MAX_PASSES = 20;

/**
 * A delayed add journal may predate a clear but never have received a D1
 * receipt. Apply every recoverable journal before reading the D1 history so
 * the following batch_remove commits after those adds. Their receipts then
 * keep later scans from resurrecting the cleared rows.
 */
async function drainChatIndexJournalsBeforeClear(context) {
    if (!context?.env?.img_index) return;

    for (let pass = 0; pass < CHAT_CLEAR_INDEX_DRAIN_MAX_PASSES; pass++) {
        // Five write batches plus readiness/receipt checks need up to 13
        // calls. Keep another 15 for reading and removing the current history.
        // A retry drains the next journals without deleting history early.
        const budget = getD1QueryBudget(context.env);
        if (budget && budget.remaining < 28) {
            throw new Error('Pending index journals need another request before clearing history (D1 query budget)');
        }
        const result = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });
        if (!result.success) {
            throw new Error(result.error || 'Failed to drain pending index journals');
        }
        if (result.skipped) {
            throw new Error('Dedicated index is not ready; retry clearing chat history after migration or rebuild completes');
        }

        const hasPendingQueue = (Number(result.remaining) || 0) > 0;
        if (!hasPendingQueue && !result.legacyHasMore && !result.deferredParts) {
            return;
        }
    }

    throw new Error('Pending index journals exceeded the clear-history drain bound');
}

export function jsonResponse(payload, status = 200, headers = {}) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            'Content-Type': 'application/json',
            ...chatCorsHeaders,
            ...headers,
        },
    });
}

export function getChannelLabel(uploadChannel = {}) {
    return uploadChannel.name || 'default';
}

export async function ensureChatAccess(context) {
    const { request, env } = context;
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
        return { response: new Response(null, { status: 204, headers: chatCorsHeaders }) };
    }

    if (!await userAuthCheck(env, url, request, 'upload')) {
        return { response: UnauthorizedResponse('Unauthorized') };
    }

    const othersConfig = await fetchOthersConfig(env);
    if (!othersConfig.chatPage?.enabled) {
        return { response: jsonResponse({ error: 'Chat page is disabled', enabled: false }, 403) };
    }

    return { url, othersConfig };
}

export async function getChatTelegramChannels(env, context) {
    const uploadConfig = await fetchUploadConfig(env, context);
    return uploadConfig.telegram?.channels || [];
}

export function resolveTelegramChannel(channels, channelName = '') {
    if (!channels.length) {
        throw new Error('No Telegram channel configured');
    }

    if (channelName) {
        const matched = channels.find(channel => channel.name === channelName);
        if (!matched) {
            throw new Error('Telegram channel not found');
        }
        return matched;
    }

    return channels[0];
}

export function buildChatTextMetadata(text, channel) {
    const timestamp = Date.now();
    return {
        SourceApp: CHAT_SOURCE_APP,
        RecordType: CHAT_RECORD_TYPE,
        MessageType: 'text',
        MessageText: text,
        FileType: 'text/plain',
        FileName: `message_${timestamp}.txt`,
        FileSize: '0',
        FileSizeBytes: 0,
        ListType: 'None',
        TimeStamp: timestamp,
        Label: 'None',
        Directory: CHAT_DIRECTORY_PREFIX,
        Tags: [],
        Channel: 'TelegramNew',
        ChannelName: getChannelLabel(channel),
        TgChatId: channel.chatId,
        TgBotToken: channel.botToken,
        ...(channel.proxyUrl ? { TgProxyUrl: channel.proxyUrl } : {}),
    };
}

export async function storeChatTextRecord(env, context, metadata) {
    const db = getDatabase(env);
    const recordId = createChatTextRecordId();
    await db.put(recordId, '', { metadata });
    await addFileToIndex(context, recordId, metadata);
    return recordId;
}

export async function listChatHistory(context, options = {}) {
    let indexResult = { files: [] };

    try {
        indexResult = await readIndex(context, {
            directory: CHAT_DIRECTORY,
            count: -1,
            includeSubdirFiles: true,
            requireFullMetadata: true,
            requireDedicatedIndex: Boolean(options.requireDedicatedIndex),
        });
    } catch (error) {
        const message = String(error?.message || '');
        if (!message.includes('Index metadata not found') && !message.includes('Failed to get index')) {
            throw error;
        }
    }

    if (options.requireSuccess && indexResult?.success !== true) {
        const indexError = new Error(
            indexResult?.error
                ? `Failed to get chat index: ${indexResult.error}`
                : 'Failed to get chat index',
        );
        indexError.code = indexResult?.errorCode;
        throw indexError;
    }

    const files = (indexResult.files || []).filter(file => isChatTransferRecord(file.metadata));

    return files.map(file => ({
        id: file.id,
        type: file.metadata?.MessageType || 'file',
        text: file.metadata?.MessageText || '',
        fileName: file.metadata?.FileName || file.id,
        fileType: file.metadata?.FileType || '',
        fileSize: file.metadata?.FileSize || '0',
        timestamp: file.metadata?.TimeStamp || 0,
        channel: file.metadata?.ChannelName || '',
        url: file.metadata?.MessageType === 'file' ? `/file/${file.id}` : null,
        isChunked: file.metadata?.IsChunked === true,
    }));
}

export async function clearChatHistory(context) {
    context = { ...context, env: withD1QueryBudget(context.env) };
    const { env, request } = context;
    const url = new URL(request.url);
    const db = getDatabase(env);

    await drainChatIndexJournalsBeforeClear(context);

    // Clearing is destructive. Do not interpret a failed index read as an
    // empty history and fall through to deleting unindexed chat text keys.
    const history = await listChatHistory(context, {
        requireSuccess: true,
        // Once a dedicated index is configured, a readable KV snapshot is
        // too old to be a safe source for a destructive clear operation.
        requireDedicatedIndex: Boolean(env.img_index),
    });
    const deletedIds = [];
    const failedIds = [];
    const retainedIds = [];
    const preparedFiles = [];
    const textIds = [];

    // Fix every cleanup candidate before changing any history or remote
    // object. A new send after this read is outside this clear's snapshot.
    // Failed listing/metadata reads must abort before destructive work.
    const historyIds = new Set(history.map(item => item.id));
    const strayTextSnapshot = await listAllKeysByPrefix(db, CHAT_TEXT_PREFIX);
    const candidates = strayTextSnapshot.filter(key => !historyIds.has(key.name));
    const candidateRecords = candidates.length > 0
        ? await db.getManyWithMetadata(candidates.map(key => key.name))
        : new Map();
    const strayIds = [];
    for (const key of candidates) {
        const record = candidateRecords.get(key.name);
        // Either source can see a newer write first under KV consistency.
        // Live chat metadata must survive until its index write completes.
        if (isChatTransferRecord(key.metadata || {}) ||
            isChatTransferRecord(record?.metadata || {})) {
            retainedIds.push(key.name);
        } else {
            strayIds.push(key.name);
        }
    }

    for (const item of history) {
        if (item.type !== 'file') {
            textIds.push(item.id);
            continue;
        }

        const prepared = await prepareStoredFileDeletion(env, item.id);
        if (!prepared.success) {
            failedIds.push(item.id);
        } else {
            preparedFiles.push({
                id: item.id,
                cdnUrl: `https://${url.hostname}/file/${item.id}`,
                metadataPresent: prepared.metadataPresent,
            });
        }
    }

    const indexRemovalIds = [
        ...textIds,
        ...preparedFiles.map(item => item.id),
    ];
    let indexRemovalComplete = indexRemovalIds.length === 0;
    if (indexRemovalIds.length > 0) {
        try {
            await requireIndexMutation(
                batchRemoveFilesFromIndex(context, indexRemovalIds),
                `clearing ${history.length} chat records`,
            );
            indexRemovalComplete = true;
        } catch (error) {
            console.error('Failed to persist chat history index removals:', error);
            failedIds.push(...indexRemovalIds);
        }
    }

    if (indexRemovalComplete) {
        for (const file of preparedFiles) {
            const finalized = !file.metadataPresent || await finalizeStoredFileDeletion(
                env,
                file.id,
                file.cdnUrl,
                url,
            );
            if (finalized) {
                deletedIds.push(file.id);
            } else {
                failedIds.push(file.id);
            }
        }

        const textResults = await db.deleteMany(textIds);
        for (const id of textIds) {
            if (textResults.get(id)?.success) {
                deletedIds.push(id);
            } else {
                console.error('Failed to delete chat text record:', id, textResults.get(id)?.error);
                failedIds.push(id);
            }
        }
    }

    // Only the confirmed legacy keys from the initial snapshot are eligible.
    // Keep them when index removals cannot be made durable; do not scan again
    // after deletion and accidentally include concurrently written messages.
    if (indexRemovalComplete) {
        const strayResults = await db.deleteMany(strayIds);
        for (const id of strayIds) {
            if (!strayResults.get(id)?.success) {
                console.warn('Failed to delete stray chat text key:', id, strayResults.get(id)?.error);
                failedIds.push(id);
            }
        }
    }

    return {
        deletedIds,
        failedIds: [...new Set(failedIds)],
        retainedIds: [...new Set(retainedIds)],
    };
}

export async function sendTelegramText(channel, text) {
    const telegramAPI = new TelegramAPI(channel.botToken, channel.proxyUrl || '');
    return telegramAPI.sendMessage(channel.chatId, text);
}
