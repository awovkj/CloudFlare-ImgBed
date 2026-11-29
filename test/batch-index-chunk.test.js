import assert from 'node:assert/strict';

import { onRequestPost } from '../functions/api/manage/batch/index/chunk.js';

class TestKv {
    constructor() {
        this.values = new Map();
    }

    async get(name) {
        return this.values.get(name) ?? null;
    }

    async put(name, value) {
        this.values.set(name, String(value));
    }
}

function metadata() {
    return {
        FileName: 'sensitive.jpg',
        Directory: 'batch/',
        FileType: 'image/jpeg',
        FileSize: '0.25',
        FileSizeBytes: 262144,
        Channel: 'HuggingFace',
        ChannelName: 'HuggingFace_env',
        ListType: '',
        Label: 'everyone',
        Tags: [],
        TimeStamp: 100,
        TgBotToken: 'batch-test-token',
        S3SecretAccessKey: 'batch-test-secret',
        S3BucketName: 'batch-test-bucket',
        HfObjectRepo: 'fixtures/batch-rebuild',
        HfObjectPrivate: true,
    };
}

async function sha256(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)]
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');
}

describe('batch index chunk persistence', () => {
    it('stores only the rebuild metadata needed by the index', async () => {
        const kv = new TestKv();
        const data = [{
            id: 'batch/sensitive.jpg',
            metadata: metadata(),
        }];
        const request = new Request(
            'https://example.com/api/manage/batch/index/chunk',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chunkId: '0',
                    sessionId: 'rebuild_sensitive_metadata',
                    data,
                    checksum: await sha256(data),
                }),
            },
        );

        const response = await onRequestPost({
            request,
            env: { img_url: kv },
        });

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            success: true,
            chunkId: '0',
            storedCount: 1,
        });

        const stored = JSON.parse(
            kv.values.get('chunk_rebuild_sensitive_metadata_0'),
        );
        const cleanedData = [
            {
                id: 'batch/sensitive.jpg',
                metadata: {
                    FileName: 'sensitive.jpg',
                    Directory: 'batch/',
                    FileType: 'image/jpeg',
                    FileSize: '0.25',
                    FileSizeBytes: 262144,
                    Channel: 'HuggingFace',
                    ChannelName: 'HuggingFace_env',
                    ListType: '',
                    Label: 'everyone',
                    Tags: [],
                    TimeStamp: 100,
                    HfObjectRepo: 'fixtures/batch-rebuild',
                    HfObjectPrivate: true,
                },
            },
        ];
        assert.deepEqual(stored.data, cleanedData);
        assert.equal(stored.checksum, await sha256(cleanedData));
        assert.equal(stored.recordCount, 1);
        assert.equal(stored.data[0].metadata.TgBotToken, undefined);
        assert.equal(stored.data[0].metadata.S3SecretAccessKey, undefined);
        assert.equal(stored.data[0].metadata.S3BucketName, undefined);
        assert.equal(stored.data[0].metadata.HfObjectRepo, 'fixtures/batch-rebuild');
        assert.equal(stored.data[0].metadata.HfObjectPrivate, true);
    });
});
