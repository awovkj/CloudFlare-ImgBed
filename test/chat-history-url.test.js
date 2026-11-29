import assert from 'node:assert/strict';
import { listChatHistory } from '../functions/api/chat/shared.js';
import { getDatabase } from '../functions/utils/databaseAdapter.js';
import { addFileToIndex, saveChunkedIndex } from '../functions/utils/indexManager.js';
import { HybridTestKv } from './helpers/hybrid-fixture.js';

function chatMetadata(fileName, messageType = 'file', overrides = {}) {
    return {
        SourceApp: 'chat',
        RecordType: 'chat_transfer',
        MessageType: messageType,
        FileName: fileName,
        FileType: messageType === 'file' ? 'image/png' : 'text/plain',
        FileSize: '1',
        FileSizeBytes: 1,
        Directory: '__chat__/',
        TimeStamp: 100,
        Channel: 'TelegramNew',
        ChannelName: 'fixture',
        ListType: 'None',
        Label: 'None',
        Tags: [],
        ...overrides,
    };
}

async function createHistory(records) {
    const context = { env: { img_url: new HybridTestKv() } };
    const db = getDatabase(context.env);
    await saveChunkedIndex(context, {
        files: [],
        totalCount: 0,
        lastUpdated: 1,
        lastOperationId: null,
    });

    for (const record of records) {
        await db.put(record.id, record.value || '', { metadata: record.metadata });
        assert.equal((await addFileToIndex(context, record.id, record.metadata)).success, true);
    }

    return context;
}

describe('chat history file URLs', () => {
    it('encodes every file id segment without treating plus as a space', async () => {
        const records = [
            {
                id: '__chat__/folder name/a+b#c?.png',
                metadata: chatMetadata('a+b#c?.png'),
            },
            {
                id: '__chat__/nested/中文 图片.png',
                metadata: chatMetadata('中文 图片.png'),
            },
            {
                id: '__chat__/100% done.png',
                metadata: chatMetadata('100% done.png'),
            },
            {
                id: 'legacy-name.png',
                metadata: chatMetadata('legacy-name.png'),
            },
            {
                id: '__chat__/message.txt',
                metadata: chatMetadata('message.txt', 'text', { MessageText: 'hello' }),
            },
        ];
        const history = await listChatHistory(await createHistory(records));
        const messages = new Map(history.map(item => [item.id, item]));

        assert.equal(
            messages.get('__chat__/folder name/a+b#c?.png').url,
            '/file/__chat__/folder%20name/a%2Bb%23c%3F.png',
        );
        assert.equal(
            messages.get('__chat__/nested/中文 图片.png').url,
            '/file/__chat__/nested/%E4%B8%AD%E6%96%87%20%E5%9B%BE%E7%89%87.png',
        );
        assert.equal(
            messages.get('__chat__/100% done.png').url,
            '/file/__chat__/100%25%20done.png',
        );
        assert.equal(messages.get('legacy-name.png').url, '/file/legacy-name.png');
        assert.equal(messages.get('__chat__/message.txt').url, null);
    });
});
