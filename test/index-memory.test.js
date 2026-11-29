import assert from 'node:assert/strict';

import {
    applyIndexOperationToMemory,
    insertFileInOrder,
} from '../functions/utils/indexMemory.js';

function record(id, timestamp) {
    return {
        id,
        metadata: {
            FileName: id,
            TimeStamp: timestamp,
        },
    };
}

function ids(index) {
    return index.files.map(file => file.id);
}

describe('in-memory index operations', () => {
    it('inserts records by descending timestamp with equal times before existing records', () => {
        const files = [
            record('newest', 300),
            record('middle', 200),
            record('oldest', 100),
        ];

        insertFileInOrder(files, record('front', 400));
        insertFileInOrder(files, record('middle-tie', 200));
        insertFileInOrder(files, record('oldest-tie', 100));

        assert.deepEqual(
            files.map(file => file.id),
            ['front', 'newest', 'middle-tie', 'middle', 'oldest-tie', 'oldest'],
        );
    });

    it('updates duplicate add and batch-add ids without creating duplicate records', () => {
        const index = {
            files: [record('existing', 100)],
        };

        assert.deepEqual(
            applyIndexOperationToMemory(index, 'add', {
                fileId: 'existing',
                metadata: { FileName: 'updated', TimeStamp: 120 },
            }),
            { added: false, updated: true },
        );

        const result = applyIndexOperationToMemory(index, 'batch_add', {
            files: [
                { fileId: 'new', metadata: { FileName: 'first', TimeStamp: 50 } },
                { fileId: 'new', metadata: { FileName: 'last', TimeStamp: 150 } },
                { fileId: 'existing', metadata: { FileName: 'batched', TimeStamp: 110 } },
            ],
        });

        assert.deepEqual(result, { addedCount: 1, updatedCount: 2 });
        assert.deepEqual(ids(index), ['new', 'existing']);
        assert.equal(index.files[0].metadata.FileName, 'last');
        assert.equal(index.files[1].metadata.FileName, 'batched');
        assert.equal(new Set(ids(index)).size, index.files.length);
    });

    it('repositions updated entries when their timestamps change', () => {
        const index = {
            files: [
                record('newest', 300),
                record('middle', 200),
                record('oldest', 100),
            ],
        };

        assert.deepEqual(
            applyIndexOperationToMemory(index, 'add', {
                fileId: 'middle',
                metadata: { FileName: 'middle-older', TimeStamp: 50 },
            }),
            { added: false, updated: true },
        );
        assert.deepEqual(ids(index), ['newest', 'oldest', 'middle']);

        assert.deepEqual(
            applyIndexOperationToMemory(index, 'batch_add', {
                files: [
                    { fileId: 'newest', metadata: { FileName: 'newest-older', TimeStamp: 150 } },
                    { fileId: 'middle', metadata: { FileName: 'middle-newer', TimeStamp: 250 } },
                    { fileId: 'new', metadata: { FileName: 'new-first', TimeStamp: 200 } },
                    { fileId: 'new', metadata: { FileName: 'new-last', TimeStamp: 350 } },
                ],
            }),
            { addedCount: 1, updatedCount: 3 },
        );
        assert.deepEqual(ids(index), ['new', 'middle', 'newest', 'oldest']);
        assert.equal(
            index.files.map(file => file.metadata.TimeStamp).join(','),
            '350,250,150,100',
        );
        assert.equal(new Set(ids(index)).size, index.files.length);
    });

    it('applies remove, move and batch operations in memory', () => {
        const index = {
            files: [
                record('a', 300),
                record('b', 200),
                record('c', 100),
            ],
        };

        assert.equal(
            applyIndexOperationToMemory(index, 'remove', { fileId: 'missing' }),
            false,
        );
        assert.equal(
            applyIndexOperationToMemory(index, 'remove', { fileId: 'b' }),
            true,
        );
        assert.deepEqual(ids(index), ['a', 'c']);

        assert.equal(
            applyIndexOperationToMemory(index, 'move', {
                originalFileId: 'missing',
                newFileId: 'never',
            }),
            false,
        );
        assert.equal(
            applyIndexOperationToMemory(index, 'move', {
                originalFileId: 'a',
                newFileId: 'renamed',
                metadata: { FileName: 'renamed', TimeStamp: 300 },
            }),
            true,
        );
        assert.deepEqual(ids(index), ['renamed', 'c']);

        assert.deepEqual(
            applyIndexOperationToMemory(index, 'batch_remove', {
                fileIds: ['c', 'c', 'missing'],
            }),
            1,
        );
        assert.deepEqual(
            applyIndexOperationToMemory(index, 'batch_add', {
                files: [
                    { fileId: 'd', metadata: { FileName: 'd', TimeStamp: 50 } },
                    { fileId: 'e', metadata: { FileName: 'e', TimeStamp: 50 } },
                ],
            }),
            { addedCount: 2, updatedCount: 0 },
        );
        assert.equal(
            applyIndexOperationToMemory(index, 'batch_move', {
                operations: [
                    {
                        originalFileId: 'd',
                        newFileId: 'd2',
                        metadata: { FileName: 'd2', TimeStamp: 50 },
                    },
                    {
                        originalFileId: 'missing',
                        newFileId: 'never',
                    },
                ],
            }),
            1,
        );
        assert.deepEqual(ids(index), ['renamed', 'd2', 'e']);
    });

    it('overwrites an existing move destination instead of duplicating its id', () => {
        const index = {
            files: [
                record('a', 300),
                record('b', 200),
                record('c', 100),
            ],
        };

        assert.equal(
            applyIndexOperationToMemory(index, 'move', {
                originalFileId: 'a',
                newFileId: 'b',
                metadata: {
                    FileName: 'moved-onto-b',
                    TimeStamp: 250,
                },
            }),
            true,
        );
        assert.deepEqual(ids(index), ['b', 'c']);
        assert.equal(index.files[0].metadata.FileName, 'moved-onto-b');

        assert.equal(
            applyIndexOperationToMemory(index, 'move', {
                originalFileId: 'c',
                newFileId: 'c-renamed',
                metadata: {},
            }),
            true,
        );
        assert.deepEqual(ids(index), ['b', 'c-renamed']);
        assert.equal(index.files[1].metadata.FileName, 'c');
        assert.equal(new Set(ids(index)).size, index.files.length);
    });

    it('applies batch moves sequentially with target replacement and renaming', () => {
        const index = {
            files: [
                record('a', 300),
                record('b', 200),
                record('c', 100),
                record('d', 50),
            ],
        };

        assert.equal(
            applyIndexOperationToMemory(index, 'batch_move', {
                operations: [
                    {
                        originalFileId: 'a',
                        newFileId: 'b',
                        metadata: { FileName: 'a-to-b', TimeStamp: 300 },
                    },
                    {
                        originalFileId: 'c',
                        newFileId: 'd',
                        metadata: { FileName: 'c-to-d', TimeStamp: 100 },
                    },
                    {
                        originalFileId: 'b',
                        newFileId: 'e',
                        metadata: { FileName: 'b-to-e', TimeStamp: 200 },
                    },
                    {
                        originalFileId: 'missing',
                        newFileId: 'never',
                    },
                ],
            }),
            3,
        );
        assert.deepEqual(ids(index), ['e', 'd']);
        assert.equal(index.files[0].metadata.FileName, 'b-to-e');
        assert.equal(index.files[1].metadata.FileName, 'c-to-d');
        assert.equal(new Set(ids(index)).size, index.files.length);
    });

    it('rejects malformed index operations before mutating the index', () => {
        const index = { files: [] };

        assert.throws(
            () => applyIndexOperationToMemory({}, 'add', { fileId: 'a' }),
            /index\.files/,
        );
        assert.throws(
            () => applyIndexOperationToMemory(index, 'add', { fileId: '' }),
            /fileId/,
        );
        assert.throws(
            () => applyIndexOperationToMemory(index, 'batch_add', { files: 'nope' }),
            /files/,
        );
        assert.throws(
            () => insertFileInOrder([], { id: 'missing-metadata' }),
            /metadata/,
        );
        assert.deepEqual(index.files, []);
    });
});
