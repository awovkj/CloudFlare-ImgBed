import assert from 'node:assert/strict';

import {
  TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS,
  deleteTelegramChunkMessages,
  uploadLargeFileToTelegram,
} from '../functions/upload/chunkUpload.js';
import { TelegramAPI } from '../functions/utils/telegramAPI.js';

const MIB = 1024 * 1024;
const CHUNK_SIZE = 16 * MIB;

function makeKV({ failedLargeWrites = 0, permanentLargeWriteFailure = false } = {}) {
  const records = new Map();
  let largeWriteAttempts = 0;

  return {
    records,
    get largeWriteAttempts() {
      return largeWriteAttempts;
    },
    async get(key) {
      return records.get(key)?.value ?? null;
    },
    async getWithMetadata(key) {
      return records.get(key) || { value: null, metadata: null };
    },
    async put(key, value, options = {}) {
      if (key === 'large.bin') {
        largeWriteAttempts += 1;
        if (permanentLargeWriteFailure || largeWriteAttempts <= failedLargeWrites) {
          throw new Error(`KV write failure ${largeWriteAttempts}`);
        }
      }
      records.set(key, { value, metadata: options.metadata || null });
    },
    async delete(key) {
      records.delete(key);
    },
    async list({ prefix = '' } = {}) {
      return {
        list_complete: true,
        keys: [...records]
          .filter(([key]) => key.startsWith(prefix))
          .map(([name, record]) => ({ name, metadata: record.metadata })),
      };
    },
  };
}

function makeContext(kv) {
  const background = [];
  return {
    env: { img_url: kv, dev_mode: 'true' },
    url: new URL('https://img.example/upload'),
    uploadConfig: {
      telegram: {
        channels: [{
          name: 'telegram-main',
          botToken: 'fixture-bot-token',
          chatId: '-100123',
        }],
        loadBalance: { enabled: false },
      },
    },
    waitUntil(promise) {
      background.push(Promise.resolve(promise).catch(() => {}));
    },
    background,
  };
}

function makeFile(chunkCount) {
  return {
    size: chunkCount * CHUNK_SIZE,
    slice(start, end) {
      return {
        index: start / CHUNK_SIZE,
        size: end - start,
      };
    },
  };
}

function telegramResponse(chunk) {
  return {
    ok: true,
    result: {
      message_id: 500 + chunk.index,
      document: {
        file_id: `telegram-file-${chunk.index}`,
        file_size: chunk.size,
      },
    },
  };
}

async function runUpload({ context, chunkCount }) {
  return uploadLargeFileToTelegram(
    context,
    makeFile(chunkCount),
    'large.bin',
    { FileName: 'large.bin', FileType: 'application/octet-stream' },
    'large.bin',
    'application/octet-stream',
    '',
    'fixture-bot-token',
    '-100123',
    context.uploadConfig.telegram.channels[0],
  );
}

describe('Telegram large-file metadata and chunk recovery', () => {
  let originalSendFile;
  let originalDeleteMessage;

  beforeEach(() => {
    originalSendFile = TelegramAPI.prototype.sendFile;
    originalDeleteMessage = TelegramAPI.prototype.deleteMessage;
  });

  afterEach(() => {
    TelegramAPI.prototype.sendFile = originalSendFile;
    TelegramAPI.prototype.deleteMessage = originalDeleteMessage;
  });

  it('retries the single final metadata write without writing per-chunk KV records', async () => {
    const kv = makeKV({ failedLargeWrites: TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS - 1 });
    const context = makeContext(kv);
    const accepted = [];
    const deleted = [];

    TelegramAPI.prototype.sendFile = async chunk => {
      accepted.push(chunk.index);
      return telegramResponse(chunk);
    };
    TelegramAPI.prototype.deleteMessage = async (_chatId, messageId) => {
      deleted.push(messageId);
      return { ok: true, result: true };
    };

    const response = await runUpload({ context, chunkCount: 3 });
    await Promise.all(context.background);

    assert.equal(response.status, 200);
    assert.equal(kv.largeWriteAttempts, TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS);
    assert.equal(deleted.length, 0);

    const persistedChunks = JSON.parse(kv.records.get('large.bin').value);
    assert.deepEqual(persistedChunks.map(chunk => chunk.messageId), [500, 501, 502]);
    assert.deepEqual(persistedChunks.map(chunk => chunk.fileId), [
      'telegram-file-0',
      'telegram-file-1',
      'telegram-file-2',
    ]);
  });

  it('deletes every accepted chunk in reverse order after permanent metadata failure', async () => {
    const kv = makeKV({ permanentLargeWriteFailure: true });
    const context = makeContext(kv);
    const accepted = [];
    const deleted = [];

    TelegramAPI.prototype.sendFile = async chunk => {
      accepted.push(500 + chunk.index);
      return telegramResponse(chunk);
    };
    TelegramAPI.prototype.deleteMessage = async (chatId, messageId) => {
      assert.equal(chatId, '-100123');
      deleted.push(messageId);
      return { ok: true, result: true };
    };

    const response = await runUpload({ context, chunkCount: 3 });

    assert.equal(response.status, 500);
    assert.equal(kv.largeWriteAttempts, TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS);
    assert.deepEqual(deleted, accepted.slice().reverse());
    assert.match(await response.text(), /removed 3 accepted Telegram chunk/);
  });

  it('removes accepted chunks when a later Telegram upload fails mid-file', async () => {
    const kv = makeKV();
    const context = makeContext(kv);
    const accepted = [];
    const deleted = [];

    TelegramAPI.prototype.sendFile = async chunk => {
      if (chunk.index === 4) {
        throw Object.assign(new Error('Telegram rejected chunk 5'), { status: 400 });
      }
      const messageId = 500 + chunk.index;
      accepted.push(messageId);
      return telegramResponse(chunk);
    };
    TelegramAPI.prototype.deleteMessage = async (_chatId, messageId) => {
      deleted.push(messageId);
      return { ok: true, result: true };
    };

    const response = await runUpload({ context, chunkCount: 5 });

    assert.equal(response.status, 500);
    assert.equal(kv.largeWriteAttempts, 0);
    assert.deepEqual(deleted, accepted.slice().reverse());
    assert.match(await response.text(), /removed 4 accepted Telegram chunk/);
  });

  it('treats an already deleted Telegram message as completed cleanup', async () => {
    const result = await deleteTelegramChunkMessages([
      { chunkIndex: 0, messageId: 10, tgChatId: '-100', tgBotToken: 'token' },
    ], {
      async deleteMessage() {
        throw Object.assign(new Error('Bad Request: message to delete not found'), { status: 400 });
      },
    });
    assert.equal(result.complete, true);
    assert.equal(result.deleteCalls, 1);
    assert.deepEqual(result.removed, [{ chunkIndex: 0, messageId: 10 }]);
    assert.deepEqual(result.failed, []);
  });

  it('keeps failed and unattempted cleanup state instead of reporting success', async () => {
    const calls = [];
    const result = await deleteTelegramChunkMessages([
      { chunkIndex: 0, messageId: 10, tgChatId: '-100', tgBotToken: 'token' },
      { chunkIndex: 1, messageId: 11, tgChatId: '-100', tgBotToken: 'token' },
    ], {
      maxAttempts: 2,
      maxCalls: 3,
      async deleteMessage(receipt) {
        calls.push(receipt.messageId);
        if (receipt.messageId === 11) {
          throw Object.assign(new Error('temporary Telegram failure'), { status: 500 });
        }
        return { ok: true, result: true };
      },
    });

    assert.deepEqual(calls, [11, 11, 10]);
    assert.equal(result.complete, false);
    assert.deepEqual(result.removed, [{ chunkIndex: 0, messageId: 10 }]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].chunkIndex, 1);
    assert.equal(result.failed[0].attempts, 2);
    assert.equal(result.failed[0].status, 500);
  });
});
