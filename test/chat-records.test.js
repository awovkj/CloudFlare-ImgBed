import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listChatHistory, storeChatTextRecord } from '../functions/api/chat/shared.js';
import { onRequest as history } from '../functions/api/chat/history.js';
import { onRequestGet as backupFiles } from '../functions/api/manage/batch/list.js';
import { onRequestPost as restoreFiles } from '../functions/api/manage/batch/restore/chunk.js';
import { onRequest as updateMetadata } from '../functions/api/manage/metadata/[[path]].js';
import { getDatabase } from '../functions/utils/databaseAdapter.js';
import { addFileToIndex } from '../functions/utils/indexManager.js';
import { createHybridFixture, HybridTestD1, HybridTestKv } from './helpers/hybrid-fixture.js';

const channel = { name: 'test-channel', chatId: 'test-chat-id', botToken: 'fixture-bot-secret', proxyUrl: 'https://proxy.invalid/fixture-secret' };
const text = '你好🍵'.repeat(360);
const legacyId = '__chat_text__/legacy.txt';
const legacy = {
    SourceApp: 'chat', RecordType: 'chat_transfer', MessageType: 'text', MessageText: '旧消息',
    FileType: 'text/plain', FileName: 'legacy.txt', Directory: '__chat__/', TimeStamp: 1,
    Channel: 'TelegramNew', ChannelName: channel.name,
};

function assertNoCredentials(value) {
    const serialized = JSON.stringify(value);
    for (const secret of [channel.botToken, channel.proxyUrl, channel.chatId]) {
        assert.equal(serialized.includes(secret), false, 'channel configuration must not be persisted or returned');
    }
}

describe('chat text persistence', () => {
    for (const backend of ['KV', 'D1', 'hybrid']) {
        it(`round-trips legacy and new Unicode text without persisting channel credentials (${backend})`, async () => {
            const kv = new HybridTestKv();
            const primary = backend === 'D1' ? new HybridTestD1() : null;
            const hybrid = backend === 'hybrid' ? await createHybridFixture() : null;
            try {
                primary?.raw.exec(readFileSync(new URL('../database/init.sql', import.meta.url), 'utf8'));
                const context = hybrid?.context || { env: primary ? { img_d1: primary } : { img_url: kv } };
                const db = getDatabase(context.env);
                await db.put(legacyId, '', { metadata: legacy });
                assert.equal((await addFileToIndex(context, legacyId, legacy)).success, true);
                const { id } = await storeChatTextRecord(context, text, channel);

                const record = await db.getWithMetadata(id);
                assert.equal(record.value, text);
                assert.equal(record.metadata.MessageText, undefined);
                assert.equal(record.metadata.ChannelName, channel.name);
                assert.ok(Buffer.byteLength(text) > 1024);
                assert.ok(Buffer.byteLength(JSON.stringify(record.metadata)) < 1024);
                const messages = await listChatHistory(context);
                assert.deepEqual(messages.map(message => [message.id, message.text]), [[id, text], [legacyId, '旧消息']]);
                assertNoCredentials(messages);
                const store = hybrid?.kv || kv;
                assertNoCredentials([...store.values, ...store.metadata]);
                const journals = [...store.values].filter(([key]) => key.startsWith('manage@index'));
                assert.equal(JSON.stringify(journals).includes(text), false);
                if (primary) {
                    assertNoCredentials(primary.raw.prepare('SELECT * FROM files').all());
                    assertNoCredentials(primary.raw.prepare('SELECT * FROM index_operations').all());
                }
                if (hybrid) assertNoCredentials(hybrid.indexDb.raw.prepare('SELECT * FROM file_index').all());
            } finally {
                primary?.close();
                hybrid?.indexDb.close();
            }
        });
    }

    it('includes new message bodies in full backups and restores them intact', async () => {
        const context = { env: { img_url: new HybridTestKv() } };
        const { id } = await storeChatTextRecord(context, text, channel);
        const response = await backupFiles({ ...context, request: new Request('https://example.test/api/manage/batch/list?includeValue=true') });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        const { records } = await response.json();
        assert.deepEqual(records.map(record => record.id), [id]);
        assert.equal(records[0].value, text);
        assertNoCredentials(records);
        const target = { img_url: new HybridTestKv() };
        const restore = await restoreFiles({ env: target, request: new Request('https://example.test/api/manage/batch/restore/chunk', {
            method: 'POST', body: JSON.stringify({ type: 'files', data: { [id]: records[0] } }),
        }) });
        assert.equal(restore.status, 200);
        assert.equal((await getDatabase(target).getWithMetadata(id)).value, text);
        context.env.img_url.values.set(id, '');
        assert.equal((await backupFiles({ ...context, request: new Request('https://example.test/api/manage/batch/list?includeValue=true') })).status, 503);
        await assert.rejects(listChatHistory(context), /Incomplete chat text record/);
    });

    it('does not present a primary storage outage as an empty history', async () => {
        const kv = new HybridTestKv();
        const env = { img_url: kv };
        kv.values.set('manage@sysConfig@others', JSON.stringify({ chatPage: { enabled: true } }));
        await storeChatTextRecord({ env }, text, channel);
        kv.getWithMetadata = async () => { throw new Error('private storage detail'); };
        const response = await history({ env, request: new Request('https://example.test/api/chat/history') });
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.doesNotMatch(await response.text(), /private storage detail|"items"/);
    });

    it('scrubs old D1 metadata and denormalized columns without deleting the history entry', async () => {
        const primary = new HybridTestD1();
        try {
            primary.raw.exec(readFileSync(new URL('../database/init.sql', import.meta.url), 'utf8'));
            const env = { img_d1: primary };
            const db = getDatabase(env);
            await db.put(legacyId, '', { metadata: { ...legacy, TgBotToken: channel.botToken, TgChatId: channel.chatId, TgProxyUrl: channel.proxyUrl } });
            const before = primary.raw.prepare('SELECT tg_bot_token FROM files WHERE id = ?').get(legacyId);
            assert.equal(before.tg_bot_token, channel.botToken);
            const result = await updateMetadata({ env, params: { path: legacyId }, request: new Request(`https://example.test/api/manage/metadata/${legacyId}`, {
                method: 'PATCH', body: JSON.stringify({ FileType: 'text/plain' }),
            }) });
            assert.equal(result.status, 200);
            assertNoCredentials(await result.json());
            assertNoCredentials(primary.raw.prepare('SELECT * FROM files WHERE id = ?').get(legacyId));
            assert.equal((await db.getWithMetadata(legacyId)).metadata.MessageText, legacy.MessageText);
        } finally {
            primary.close();
        }
    });
});
