import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  persistTelegramMetadata,
  TELEGRAM_METADATA_PERSIST_ATTEMPTS,
} from '../functions/upload/index.js';

describe('upload metadata persistence regression', () => {
  it('writes sanitized metadata to the database instead of recursing', () => {
    const source = fs.readFileSync('functions/upload/index.js', 'utf8');
    const helper = source.match(/async function persistMetadata[\s\S]*?\n}/)?.[0] ?? '';

    assert.match(helper, /await db\.put\(fullId, "", \{ metadata \}\);/);
    assert.doesNotMatch(helper, /await persistMetadata\(/);
  });

  it('retries a transient Telegram metadata write failure without deleting the remote message', async () => {
    let puts = 0;
    let deletes = 0;
    const db = {
      async put(key, value, options) {
        puts += 1;
        assert.equal(key, 'telegram-file');
        assert.equal(value, '');
        assert.equal(options.metadata.FileName, 'photo.jpg');
        assert.equal(options.metadata.TgBotToken, undefined);
        if (puts < TELEGRAM_METADATA_PERSIST_ATTEMPTS) {
          throw new Error('temporary KV failure');
        }
      },
    };
    const telegramAPI = {
      async deleteMessage() {
        deletes += 1;
      },
    };

    const result = await persistTelegramMetadata({
      db,
      fullId: 'telegram-file',
      metadata: {
        FileName: 'photo.jpg',
        TgBotToken: 'must-not-be-persisted',
        TgChatId: 'fixture-chat',
      },
      telegramAPI,
      chatId: 'fixture-chat',
      messageId: 41,
    });

    assert.deepEqual(result, { attempts: TELEGRAM_METADATA_PERSIST_ATTEMPTS });
    assert.equal(puts, TELEGRAM_METADATA_PERSIST_ATTEMPTS);
    assert.equal(deletes, 0);
  });

  it('removes the accepted Telegram message when every metadata write fails', async () => {
    let puts = 0;
    const deletedMessages = [];
    const db = {
      async put() {
        puts += 1;
        throw new Error('permanent KV failure');
      },
    };
    const telegramAPI = {
      async deleteMessage(chatId, messageId) {
        deletedMessages.push([chatId, messageId]);
      },
    };

    await assert.rejects(
      persistTelegramMetadata({
        db,
        fullId: 'telegram-file',
        metadata: { FileName: 'photo.jpg' },
        telegramAPI,
        chatId: 'fixture-chat',
        messageId: 42,
      }),
      error => {
        assert.equal(error.code, 'TELEGRAM_METADATA_PERSISTENCE_FAILED');
        assert.equal(error.status, 500);
        assert.equal(error.attempts, TELEGRAM_METADATA_PERSIST_ATTEMPTS);
        assert.equal(error.remoteCleanupSucceeded, true);
        assert.match(error.cause.message, /permanent KV failure/);
        return true;
      },
    );

    assert.equal(puts, TELEGRAM_METADATA_PERSIST_ATTEMPTS);
    assert.deepEqual(deletedMessages, [['fixture-chat', 42]]);
  });

  it('reports a failed remote cleanup instead of claiming the orphan was removed', async () => {
    const db = {
      async put() {
        throw new Error('permanent KV failure');
      },
    };
    const telegramAPI = {
      async deleteMessage() {
        throw new Error('Telegram delete failed');
      },
    };

    await assert.rejects(
      persistTelegramMetadata({
        db,
        fullId: 'telegram-file',
        metadata: { FileName: 'photo.jpg' },
        telegramAPI,
        chatId: 'fixture-chat',
        messageId: 43,
      }),
      error => {
        assert.equal(error.code, 'TELEGRAM_METADATA_PERSISTENCE_FAILED');
        assert.equal(error.remoteCleanupSucceeded, false);
        assert.match(error.cleanupCause.message, /Telegram delete failed/);
        return true;
      },
    );
  });
});
