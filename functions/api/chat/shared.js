import { fetchOthersConfig, fetchUploadConfig } from '../../utils/sysConfig.js';
import { buildCorsHeaders } from '../../utils/cors.js';
import { userAuthCheck, UnauthorizedResponse } from '../../utils/auth/userAuth.js';
import { authenticate, AUTH_SCOPE } from '../../utils/auth/authCore.js';
import { CHAT_DIRECTORY, CHAT_DIRECTORY_PREFIX, CHAT_RECORD_TYPE, CHAT_SOURCE_APP, CHAT_TEXT_PREFIX, createChatTextRecordId, hasChatTextBody, isChatTransferRecord, listAllKeysByPrefix } from '../../utils/chat.js';
import { cleanPersistedMetadata } from '../../utils/metadata/metadataSecurity.js';
import { getDatabase } from '../../utils/databaseAdapter.js';
import { addFileToIndex, readIndex, batchRemoveFilesFromIndex } from '../../utils/indexManager.js';
import { getIndexDb } from '../../utils/indexSql.js';
import { getDedicatedIndexClearState } from '../../utils/indexMode.js';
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
 *
 * When the dedicated index has no rows, it cannot be the only visible source.
 * Its journals stay queued and the KV index serves the clear instead.
 */
async function drainChatIndexJournalsBeforeClear(context, indexState) {
    if (!indexState?.configured || !indexState.initialized) return;
    if (!indexState.ready) {
        if (!indexState.authoritative) return;
        throw indexNotReadyError();
    }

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
            throw indexNotReadyError();
        }

        const hasPendingQueue = (Number(result.remaining) || 0) > 0;
        if (!hasPendingQueue && !result.legacyHasMore && !result.deferredParts) {
            return;
        }
    }

    throw new Error('Pending index journals exceeded the clear-history drain bound');
}

function indexNotReadyError() {
    return Object.assign(
        new Error('Dedicated index is not ready; retry clearing chat history after migration or rebuild completes'),
        { code: 'DEDICATED_INDEX_NOT_READY' },
    );
}

async function resolveChatClearIndexState(env) {
    const indexDb = getIndexDb(env);
    if (!indexDb) {
        return { configured: false, ready: false, initialized: false, authoritative: false };
    }
    try {
        return await getDedicatedIndexClearState(indexDb);
    } catch (error) {
        const stateError = new Error(
            `Failed to read dedicated index state: ${error?.message || String(error)}`,
        );
        stateError.code = 'DEDICATED_INDEX_STATE_FAILED';
        stateError.cause = error;
        throw stateError;
    }
}

/**
 * `D1Database.deleteMany` throws once a native batch fails; earlier batches
 * remain committed. Convert that into per-key results so a partial clear is
 * reported instead of turning the whole request into an opaque 500.
 */
async function deleteChatRecords(db, ids) {
    if (ids.length === 0) return new Map();
    try {
        return await db.deleteMany(ids);
    } catch (error) {
        const partial = error?.deleteManyResults;
        const results = new Map();
        for (const id of ids) {
            results.set(id, partial instanceof Map && partial.has(id)
                ? partial.get(id)
                : { success: false, error });
        }
        return results;
    }
}

export function jsonResponse(payload, status = 200, headers = {}) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            'Content-Type': 'application/json',
            ...chatCorsHeaders,
            'Cache-Control': 'no-store',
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

async function getChatAdminAuth(context) {
    const { request, env } = context;
    try {
        const result = await authenticate({
            env,
            request,
            requiredPermission: 'admin',
            authScope: AUTH_SCOPE.ADMIN,
            allowOpenAdmin: false,
        });
        return result.authorized ? { method: result.authType } : null;
    } catch (error) {
        console.error('Chat administration blocked because security config could not be loaded:', error);
        return null;
    }
}

export async function canManageChatHistory(context) {
    return Boolean(await getChatAdminAuth(context));
}

export async function ensureChatAdminAccess(context) {
    const { request, env } = context;

    if (request.method === 'OPTIONS') {
        return { response: new Response(null, { status: 204, headers: chatCorsHeaders }) };
    }

    const auth = await getChatAdminAuth(context);
    if (!auth) {
        return { response: UnauthorizedResponse('Unauthorized') };
    }

    const othersConfig = await fetchOthersConfig(env);
    if (!othersConfig.chatPage?.enabled) {
        return { response: jsonResponse({ error: 'Chat page is disabled', enabled: false }, 403) };
    }

    return { url: new URL(request.url), othersConfig, auth };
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

function buildChatTextMetadata(channel) {
    const timestamp = Date.now();
    return {
        SourceApp: CHAT_SOURCE_APP,
        RecordType: CHAT_RECORD_TYPE,
        MessageType: 'text',
        MessageTextInValue: true,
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
    };
}

export async function storeChatTextRecord(context, text, channel) {
    const db = getDatabase(context.env);
    const recordId = createChatTextRecordId();
    const metadata = cleanPersistedMetadata(buildChatTextMetadata(channel));
    await db.put(recordId, text, { metadata });
    await requireIndexMutation(addFileToIndex(context, recordId, metadata), 'storing chat history');
    return { id: recordId, channel: metadata.ChannelName, timestamp: metadata.TimeStamp };
}

function buildChatFileUrl(fileId) {
    return `/file/${fileId.split('/').map(encodeURIComponent).join('/')}`;
}

export async function listChatHistory(context, options = {}) {
    const indexResult = await readIndex(context, {
        directory: CHAT_DIRECTORY,
        count: -1,
        includeSubdirFiles: true,
        requireDedicatedIndex: Boolean(options.requireDedicatedIndex),
    });
    if (indexResult?.success !== true) {
        const indexError = new Error(
            indexResult?.error
                ? `Failed to get chat index: ${indexResult.error}`
                : 'Failed to get chat index',
        );
        indexError.code = indexResult?.errorCode;
        throw indexError;
    }

    const files = indexResult.files || [];
    const needsRecord = file => file.indexMetadataOnly || indexResult.source === 'hybrid' ||
        (options.includeText !== false && hasChatTextBody(file.metadata));
    const ids = files.filter(needsRecord).map(file => file.id);
    const records = ids.length ? await getDatabase(context.env).getManyWithMetadata(ids) : new Map();
    return files.flatMap(file => {
        const record = records.get(file.id);
        const metadata = needsRecord(file) ? record?.metadata : file.metadata;
        if (!isChatTransferRecord(metadata)) return [];
        const storedText = hasChatTextBody(metadata);
        const text = storedText ? record?.value : metadata.MessageText;
        if (options.includeText !== false && storedText && (typeof text !== 'string' || !text.length)) {
            throw new Error('Incomplete chat text record');
        }
        return [{
            id: file.id,
            type: metadata.MessageType || 'file',
            text: options.includeText !== false && typeof text === 'string' ? text : '',
            fileName: metadata.FileName || file.id,
            fileType: metadata.FileType || '',
            fileSize: metadata.FileSize || '0',
            timestamp: metadata.TimeStamp || 0,
            channel: metadata.ChannelName || '',
            url: metadata.MessageType === 'file' ? buildChatFileUrl(file.id) : null,
            isChunked: metadata.IsChunked === true,
        }];
    });
}

export async function clearChatHistory(context) {
    context = { ...context, env: withD1QueryBudget(context.env) };
    const { env, request } = context;
    const url = new URL(request.url);
    const db = getDatabase(env);

    // A fresh deployment can carry an img_index binding whose schema was never
    // applied, or whose row table is still empty. Such an index cannot hold a
    // chat row that the KV index does not, so clearing must keep working.
    // A paused index that still owns rows stays fail-closed.
    const indexState = await resolveChatClearIndexState(env);
    await drainChatIndexJournalsBeforeClear(context, indexState);

    // Clearing is destructive. Do not interpret a failed index read as an
    // empty history and fall through to deleting unindexed chat text keys.
    const history = await listChatHistory(context, {
        includeText: false,
        // Once the dedicated index owns rows, its rows are the source of
        // truth even while paused; a readable KV snapshot is too old to be a
        // safe source for a destructive clear operation.
        requireDedicatedIndex: indexState.authoritative,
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

        const textResults = await deleteChatRecords(db, textIds);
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
        const strayResults = await deleteChatRecords(db, strayIds);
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
