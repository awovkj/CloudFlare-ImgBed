export const CHAT_SOURCE_APP = 'chat';
export const CHAT_RECORD_TYPE = 'chat_transfer';
export const CHAT_DIRECTORY = '__chat__';
export const CHAT_DIRECTORY_PREFIX = `${CHAT_DIRECTORY}/`;
export const CHAT_TEXT_PREFIX = '__chat_text__/';

/** @param {URL | null} url */
export function isChatRequestFromUrl(url) {
    if (!url) return false;
    return url.searchParams.get('sourceApp') === CHAT_SOURCE_APP ||
        url.searchParams.get('recordType') === CHAT_RECORD_TYPE;
}

export function isChatUploadChannel(uploadChannel) {
    if (!uploadChannel) return true;
    const normalized = String(uploadChannel).toLowerCase();
    return normalized === 'telegram' || normalized === 'telegramnew';
}

export function applyChatTransferMetadata(metadata, messageType = 'file') {
    metadata.SourceApp = CHAT_SOURCE_APP;
    metadata.RecordType = CHAT_RECORD_TYPE;
    metadata.MessageType = messageType;
    if (!metadata.Directory) {
        metadata.Directory = CHAT_DIRECTORY_PREFIX;
    }
    return metadata;
}

/** @param {Record<string, unknown> | null} [metadata] */
export function isChatTransferRecord(metadata = {}) {
    return metadata?.SourceApp === CHAT_SOURCE_APP && metadata.RecordType === CHAT_RECORD_TYPE;
}

/** @param {Record<string, unknown> | null} metadata */
export function hasChatTextBody(metadata) {
    return isChatTransferRecord(metadata) && metadata.MessageType === 'text' && metadata.MessageTextInValue === true;
}

export function createChatTextRecordId() {
    const timestamp = Date.now();
    const random = Math.random().toString(36).slice(2, 10);
    return `${CHAT_TEXT_PREFIX}${timestamp}_${random}.txt`;
}

export async function listAllKeysByPrefix(db, prefix) {
    const keys = [];
    const seen = new Set();
    let cursor = undefined;

    while (true) {
        const response = await db.list({ prefix, limit: 1000, cursor });
        if (!Array.isArray(response?.keys)) throw new Error('Invalid chat key listing');
        keys.push(...response.keys);
        if (!response.cursor && response.list_complete !== false) break;
        if (!response.cursor || seen.has(response.cursor)) throw new Error('Incomplete chat key listing');
        cursor = response.cursor;
        seen.add(cursor);
    }

    return keys;
}
