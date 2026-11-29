import assert from 'node:assert/strict';

import {
    mergeChunkUploadStatus,
    mergeChunkUploadStatuses,
} from '../functions/upload/chunkMergeState.js';

function record(overrides = {}) {
    return {
        index: 0,
        key: 'chunk-record-0',
        status: 'failed',
        uploadResult: { success: false, error: 'record failure' },
        error: 'record failure',
        hasData: true,
        uploadTime: 100,
        ...overrides,
    };
}

describe('chunk upload status merging', () => {
    it('selects a manifest success even when the record has a truthy failed result', () => {
        const merged = mergeChunkUploadStatus(record(), {
            status: 'completed',
            uploadResult: { success: true, fileId: 'telegram-file' },
            updatedAt: 200,
        });

        assert.equal(merged.status, 'completed');
        assert.equal(merged.uploadResult.success, true);
        assert.equal(merged.uploadResult.fileId, 'telegram-file');
        assert.equal(merged.key, 'chunk-record-0');
        assert.equal(merged.index, 0);
        assert.equal(merged.error, null);
        assert.equal(merged.hasData, false);
        assert.equal(merged.isTimeout, false);
    });

    it('keeps a record success when the manifest contains a failed result', () => {
        const merged = mergeChunkUploadStatus(
            record({
                status: 'completed',
                uploadResult: { success: true, fileId: 'record-file' },
                error: null,
                hasData: false,
            }),
            {
                status: 'failed',
                uploadResult: { success: false, error: 'stale manifest failure' },
                error: 'stale manifest failure',
                updatedAt: 200,
            },
        );

        assert.equal(merged.status, 'completed');
        assert.equal(merged.uploadResult.success, true);
        assert.equal(merged.uploadResult.fileId, 'record-file');
        assert.equal(merged.error, null);
    });

    it('does not report completion when both sources failed', () => {
        const manifestResult = { success: false, error: 'manifest failure' };
        const merged = mergeChunkUploadStatus(record(), {
            status: 'completed',
            uploadResult: manifestResult,
            error: 'manifest failure',
            updatedAt: 200,
        });

        assert.notEqual(merged.status, 'completed');
        assert.equal(merged.status, 'failed');
        assert.equal(merged.uploadResult, manifestResult);
        assert.equal(merged.isTimeout, false);
    });

    it('normalizes a contradictory completed record without a manifest', () => {
        const merged = mergeChunkUploadStatus(record({
            status: 'completed',
            uploadResult: { success: false, error: 'provider rejected part' },
        }));

        assert.equal(merged.status, 'failed');
        assert.equal(merged.isTimeout, false);
    });

    it('merges collections in chunk order and counts only true completions', () => {
        const recordStatuses = [
            record({
                index: 1,
                key: 'chunk-record-1',
                uploadResult: { success: false },
            }),
            record({
                index: 0,
                key: 'chunk-record-0',
                uploadResult: { success: false },
            }),
            record({
                index: 2,
                key: 'chunk-record-2',
                status: 'completed',
                uploadResult: { success: true, fileId: 'record-file' },
                error: null,
                hasData: false,
            }),
        ];
        const merged = mergeChunkUploadStatuses(recordStatuses, {
            0: {
                uploadResult: { success: true, fileId: 'manifest-file' },
            },
            1: {
                status: 'completed',
                uploadResult: { success: false, error: 'manifest failure' },
                updatedAt: 200,
            },
        });

        assert.deepEqual(merged.map(item => item.index), [0, 1, 2]);
        assert.equal(merged[0].status, 'completed');
        assert.equal(merged[0].uploadResult.fileId, 'manifest-file');
        assert.equal(merged[1].status, 'failed');
        assert.equal(merged[2].status, 'completed');
        assert.equal(
            merged.filter(item => item.status === 'completed').length,
            2,
        );
    });

    it('rejects malformed status collections', () => {
        assert.throws(
            () => mergeChunkUploadStatuses({}, {}),
            /recordStatuses/,
        );
        assert.throws(
            () => mergeChunkUploadStatuses([{ index: -1, status: 'failed' }], {}),
            /index/,
        );
        assert.throws(
            () => mergeChunkUploadStatus({ index: 0, status: 'failed' }, []),
            /manifestChunk/,
        );
    });
});
