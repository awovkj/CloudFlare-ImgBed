import assert from 'node:assert/strict';

import { onRequestPost } from '../functions/api/manage/batch/index/finalize.js';
import {
    loadChunkedIndex,
    saveChunkedIndex,
} from '../functions/utils/indexManager.js';

const META_KEY = 'manage@index@meta';
const BUCKET_PREFIX = 'manage@index@bucket_';

class TestKv {
    constructor() {
        this.values = new Map();
        this.putCount = 0;
        this.deleteCount = 0;
        this.putHook = null;
        this.getHook = null;
        this.deleteHook = null;
    }

    async get(name) {
        if (this.getHook) await this.getHook(name);
        return this.values.get(name) ?? null;
    }

    async put(name, value) {
        this.putCount++;
        if (this.putHook) await this.putHook(name, value);
        this.values.set(name, String(value));
    }

    async delete(name) {
        this.deleteCount++;
        if (this.deleteHook) await this.deleteHook(name);
        this.values.delete(name);
    }

    async list(options = {}) {
        const prefix = options.prefix || '';
        const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
        const start = Number(options.cursor) || 0;
        const names = [...this.values.keys()]
            .filter(name => name.startsWith(prefix))
            .sort();
        const page = names.slice(start, start + limit);
        const next = start + page.length;
        return {
            keys: page.map(name => ({ name })),
            cursor: next < names.length ? String(next) : null,
        };
    }
}

function metadata(fileName, timestamp) {
    return {
        FileName: fileName,
        Directory: '',
        FileType: 'image/jpeg',
        FileSize: 0.25,
        FileSizeBytes: 262144,
        Channel: 'CloudflareR2',
        ChannelName: 'R2_env',
        ListType: '',
        Label: 'everyone',
        Tags: [],
        TimeStamp: timestamp,
    };
}

function createContext(extraEnv = {}) {
    const kv = new TestKv();
    const pending = [];
    return {
        kv,
        pending,
        context: {
            env: { img_url: kv, ...extraEnv },
            waitUntil(promise) {
                pending.push(Promise.resolve(promise));
            },
        },
    };
}

async function seedOldIndex(fixture) {
    const oldFiles = [{
        id: 'old/image.jpg',
        metadata: metadata('image.jpg', 100),
    }];
    assert.equal(await saveChunkedIndex(fixture.context, {
        files: oldFiles,
        lastUpdated: 100,
        totalCount: oldFiles.length,
        lastOperationId: null,
    }), true);
    await Promise.all(fixture.pending.splice(0));

    const metadataValue = JSON.parse(fixture.kv.values.get(META_KEY));
    return {
        oldFiles,
        oldMetadata: fixture.kv.values.get(META_KEY),
        oldBucketKeys: Object.values(metadataValue.bucketKeys),
    };
}

function chunkData(chunkId, files, sessionId, overrides = {}) {
    return JSON.stringify({
        chunkId: String(chunkId),
        sessionId,
        data: files,
        checksum: '0'.repeat(64),
        storedAt: 1,
        recordCount: files.length,
        ...overrides,
    });
}

function storeChunk(fixture, sessionId, chunkId, files, overrides = {}) {
    fixture.kv.values.set(
        `chunk_${sessionId}_${chunkId}`,
        chunkData(chunkId, files, sessionId, overrides)
    );
}

function finalizeRequest(body) {
    return new Request('https://example.com/api/manage/batch/index/finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

async function finalize(fixture, body) {
    return onRequestPost({
        ...fixture.context,
        request: finalizeRequest(body),
    });
}

describe('legacy index finalize publication', () => {
    it('publishes the replacement only after all new buckets are staged', async () => {
        const fixture = createContext();
        const { oldMetadata, oldBucketKeys } = await seedOldIndex(fixture);
        const sessionId = 'rebuild_publication';
        const files = [
            { id: 'new/first.jpg', metadata: metadata('first.jpg', 200) },
            {
                id: 'new/second.jpg',
                metadata: {
                    ...metadata('second.jpg', 300),
                    TgBotToken: 'rebuild-test-token',
                    S3SecretAccessKey: 'rebuild-test-secret',
                    HfObjectRepo: 'fixtures/rebuild-index',
                    HfObjectPrivate: true,
                },
            },
        ];
        storeChunk(fixture, sessionId, 0, [files[0]]);
        storeChunk(fixture, sessionId, 1, [files[1]]);
        const supersededLegacyKeys = new Map([
            ['manage@index', 'superseded-monolithic-index'],
            ['manage@indexMeta', '{"chunkCount":2}'],
            ['manage@index_0', '[]'],
            ['manage@index_1', '[]'],
        ]);
        for (const [key, value] of supersededLegacyKeys) {
            fixture.kv.values.set(key, value);
        }
        fixture.kv.values.set('manage@index_notes', '{"keep":true}');
        fixture.kv.values.set('manage@index@bucket_keep_me', '[]');
        fixture.kv.values.set('chunk_other_0', 'other-session');

        let oldSnapshotWasVisibleAtCommit = false;
        fixture.kv.putHook = async name => {
            if (name === META_KEY) {
                oldSnapshotWasVisibleAtCommit =
                    fixture.kv.values.get(META_KEY) === oldMetadata &&
                    oldBucketKeys.every(key => fixture.kv.values.has(key));
            }
        };

        const response = await finalize(fixture, {
            sessionId,
            totalChunks: 2,
            totalFiles: 2,
        });
        fixture.kv.putHook = null;

        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true);
        assert.equal(body.indexedCount, 2);
        assert.equal(oldSnapshotWasVisibleAtCommit, true);
        await Promise.all(fixture.pending);

        const loaded = await loadChunkedIndex(fixture.context);
        assert.equal(loaded.success, true);
        assert.deepEqual(
            loaded.files.map(file => file.id).sort(),
            ['new/first.jpg', 'new/second.jpg']
        );
        assert.equal(oldBucketKeys.every(key => fixture.kv.values.has(key)), true);
        assert.equal(fixture.kv.values.get('manage@index_notes'), '{"keep":true}');
        assert.equal(fixture.kv.values.get('manage@index@bucket_keep_me'), '[]');
        assert.equal(fixture.kv.values.get('chunk_other_0'), 'other-session');
        assert.equal(fixture.kv.values.has(`chunk_${sessionId}_0`), false);
        assert.equal(fixture.kv.values.has(`chunk_${sessionId}_1`), false);
        for (const [key, value] of supersededLegacyKeys) {
            assert.equal(
                fixture.kv.values.get(key),
                value,
                `superseded legacy key must remain readable: ${key}`,
            );
        }

        const rebuiltSecond = loaded.files.find(file => file.id === 'new/second.jpg');
        assert.ok(rebuiltSecond);
        assert.equal(rebuiltSecond.metadata.TgBotToken, undefined);
        assert.equal(rebuiltSecond.metadata.S3SecretAccessKey, undefined);
        assert.equal(rebuiltSecond.metadata.HfObjectRepo, 'fixtures/rebuild-index');
        assert.equal(rebuiltSecond.metadata.HfObjectPrivate, true);
    });

    it('keeps the old metadata and buckets when a replacement bucket write fails', async () => {
        const fixture = createContext();
        const { oldMetadata, oldBucketKeys } = await seedOldIndex(fixture);
        const sessionId = 'rebuild_failure';
        storeChunk(fixture, sessionId, 0, [{
            id: 'new/image.jpg',
            metadata: metadata('image.jpg', 200),
        }]);
        fixture.kv.values.set('manage@index_0', '[]');

        fixture.kv.putHook = async name => {
            if (name.startsWith(BUCKET_PREFIX)) {
                throw new Error('simulated bucket write failure');
            }
        };

        const response = await finalize(fixture, {
            sessionId,
            totalChunks: 1,
            totalFiles: 1,
        });
        fixture.kv.putHook = null;

        assert.equal(response.status, 500);
        assert.equal(fixture.kv.values.get(META_KEY), oldMetadata);
        assert.equal(oldBucketKeys.every(key => fixture.kv.values.has(key)), true);
        assert.equal(fixture.kv.values.has('manage@index_0'), true);

        const loaded = await loadChunkedIndex(fixture.context);
        assert.equal(loaded.success, true);
        assert.deepEqual(loaded.files.map(file => file.id), ['old/image.jpg']);
    });

    it('supports an explicit empty rebuild without confusing it with an incomplete one', async () => {
        const fixture = createContext();
        await seedOldIndex(fixture);

        const response = await finalize(fixture, {
            sessionId: 'rebuild_empty',
            totalChunks: 0,
            totalFiles: 0,
        });

        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true);
        assert.equal(body.indexedCount, 0);
        await Promise.all(fixture.pending);

        const loaded = await loadChunkedIndex(fixture.context);
        assert.equal(loaded.success, true);
        assert.deepEqual(loaded.files, []);
        assert.equal(JSON.parse(fixture.kv.values.get(META_KEY)).totalCount, 0);
    });

    it('rejects a zero/non-zero rebuild count pair before mutating anything', async () => {
        const fixture = createContext();
        await seedOldIndex(fixture);
        const writesBefore = fixture.kv.putCount;
        const deletesBefore = fixture.kv.deleteCount;

        for (const [totalChunks, totalFiles] of [[0, 1], [1, 0]]) {
            const response = await finalize(fixture, {
                sessionId: `rebuild_count_${totalChunks}_${totalFiles}`,
                totalChunks,
                totalFiles,
            });
            assert.equal(response.status, 400);
            assert.equal((await response.json()).success, false);
        }

        assert.equal(fixture.kv.putCount, writesBefore);
        assert.equal(fixture.kv.deleteCount, deletesBefore);
    });

    it('rejects missing, malformed and count-mismatched chunks without mutation', async () => {
        const cases = [
            {
                sessionId: 'rebuild_missing',
                totalChunks: 2,
                totalFiles: 2,
                setup(fixture, sessionId) {
                    storeChunk(fixture, sessionId, 0, [{
                        id: 'new/image.jpg',
                        metadata: metadata('image.jpg', 200),
                    }]);
                },
            },
            {
                sessionId: 'rebuild_malformed',
                totalChunks: 1,
                totalFiles: 1,
                setup(fixture, sessionId) {
                    storeChunk(fixture, sessionId, 0, [{
                        id: 'new/image.jpg',
                        metadata: metadata('image.jpg', 200),
                    }], { chunkId: '1' });
                },
            },
            {
                sessionId: 'rebuild_count_mismatch',
                totalChunks: 1,
                totalFiles: 2,
                setup(fixture, sessionId) {
                    storeChunk(fixture, sessionId, 0, [{
                        id: 'new/image.jpg',
                        metadata: metadata('image.jpg', 200),
                    }]);
                },
            },
        ];

        for (const testCase of cases) {
            const fixture = createContext();
            const { oldMetadata } = await seedOldIndex(fixture);
            testCase.setup(fixture, testCase.sessionId);
            const writesBefore = fixture.kv.putCount;
            const deletesBefore = fixture.kv.deleteCount;

            const response = await finalize(fixture, {
                sessionId: testCase.sessionId,
                totalChunks: testCase.totalChunks,
                totalFiles: testCase.totalFiles,
            });

            assert.equal(response.status, 400);
            assert.equal(fixture.kv.values.get(META_KEY), oldMetadata);
            assert.equal(fixture.kv.putCount, writesBefore);
            assert.equal(fixture.kv.deleteCount, deletesBefore);
        }
    });

    it('rejects duplicate file ids before publishing a corrupt snapshot', async () => {
        const fixture = createContext();
        const { oldMetadata } = await seedOldIndex(fixture);
        const sessionId = 'rebuild_duplicate_file';
        const file = {
            id: 'new/duplicate.jpg',
            metadata: metadata('duplicate.jpg', 200),
        };
        storeChunk(fixture, sessionId, 0, [file]);
        storeChunk(fixture, sessionId, 1, [file]);
        const writesBefore = fixture.kv.putCount;
        const deletesBefore = fixture.kv.deleteCount;

        const response = await finalize(fixture, {
            sessionId,
            totalChunks: 2,
            totalFiles: 2,
        });

        assert.equal(response.status, 400);
        assert.equal(fixture.kv.values.get(META_KEY), oldMetadata);
        assert.equal(fixture.kv.putCount, writesBefore);
        assert.equal(fixture.kv.deleteCount, deletesBefore);
    });

    it('returns 503 and keeps the previous index when a chunk read fails temporarily', async () => {
        const fixture = createContext();
        const { oldMetadata, oldBucketKeys } = await seedOldIndex(fixture);
        const sessionId = 'rebuild_transient_read_failure';
        storeChunk(fixture, sessionId, 0, [{
            id: 'new/image.jpg',
            metadata: metadata('image.jpg', 200),
        }]);
        const writesBefore = fixture.kv.putCount;
        const deletesBefore = fixture.kv.deleteCount;
        fixture.kv.getHook = async name => {
            if (name.startsWith('chunk_')) {
                throw new Error('simulated transient storage failure');
            }
        };

        const response = await finalize(fixture, {
            sessionId,
            totalChunks: 1,
            totalFiles: 1,
        });
        fixture.kv.getHook = null;

        assert.equal(response.status, 503);
        assert.equal(fixture.kv.values.get(META_KEY), oldMetadata);
        assert.equal(oldBucketKeys.every(key => fixture.kv.values.has(key)), true);
        assert.equal(fixture.kv.putCount, writesBefore);
        assert.equal(fixture.kv.deleteCount, deletesBefore);
    });

    it('rejects the legacy finalizer while a dedicated D1 index is active', async () => {
        const indexDb = {
            prepare() {
                return {
                    bind() {
                        return {
                            async first() {
                                return {
                                    ready: 1,
                                    schema_version: 2,
                                    hybrid_enabled: 0,
                                    activated_at: 1,
                                };
                            },
                        };
                    },
                };
            },
        };
        const fixture = createContext({ img_index: indexDb });
        const { oldMetadata } = await seedOldIndex(fixture);
        const writesBefore = fixture.kv.putCount;
        const deletesBefore = fixture.kv.deleteCount;

        const response = await finalize(fixture, {
            sessionId: 'rebuild_dedicated_guard',
            totalChunks: 0,
            totalFiles: 0,
        });

        assert.equal(response.status, 409);
        assert.equal(fixture.kv.values.get(META_KEY), oldMetadata);
        assert.equal(fixture.kv.putCount, writesBefore);
        assert.equal(fixture.kv.deleteCount, deletesBefore);
    });
});
