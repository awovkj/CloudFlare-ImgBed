import assert from 'node:assert/strict';

import {
    clearChunkedIndex,
    loadChunkedIndex,
    mergeOperationsToIndex,
    readIndex,
    reconcileIndexMetadata,
    runIndexMaintenance,
    saveChunkedIndex,
} from '../functions/utils/indexManager.js';
import {
    INDEX_OPERATION_KEY_PREFIX,
    appendPendingOperations,
    createIndexOperation,
} from '../functions/utils/indexPending.js';

const META_KEY = 'manage@index@meta';
const BUCKET_PREFIX = 'manage@index@bucket_';

class TestKv {
    constructor() {
        this.values = new Map();
        this.metadata = new Map();
        this.putCount = 0;
        this.deleteCount = 0;
        this.putHook = null;
        this.deleteHook = null;
        this.listHook = null;
    }

    async put(name, value, options = {}) {
        this.putCount++;
        if (this.putHook) await this.putHook(name, value, options);
        this.values.set(name, value);
        if (options.metadata) this.metadata.set(name, options.metadata);
    }

    async get(name) {
        return this.values.get(name) ?? null;
    }

    async getWithMetadata(name) {
        return {
            value: this.values.get(name) ?? null,
            metadata: this.metadata.get(name) ?? null,
        };
    }

    async delete(name) {
        this.deleteCount++;
        if (this.deleteHook) await this.deleteHook(name);
        this.values.delete(name);
        this.metadata.delete(name);
    }

    async list(options = {}) {
        if (this.listHook) await this.listHook(options);
        const prefix = options.prefix || '';
        const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
        const start = Number(options.cursor) || 0;
        const names = [...this.values.keys()]
            .filter(name => name.startsWith(prefix))
            .sort();
        const page = names.slice(start, start + limit);
        const next = start + page.length;
        return {
            keys: page.map(name => ({
                name,
                ...(this.metadata.has(name) ? { metadata: this.metadata.get(name) } : {}),
            })),
            cursor: next < names.length ? String(next) : null,
            list_complete: next >= names.length,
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

function createContext() {
    const kv = new TestKv();
    const pending = [];
    return {
        kv,
        pending,
        context: {
            env: { img_url: kv },
            waitUntil(promise) {
                pending.push(Promise.resolve(promise));
            },
        },
    };
}

function getBucketId(fileId) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < fileId.length; index++) {
        hash ^= fileId.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % 64;
}

function twoFileIdsInDifferentBuckets() {
    const ids = [];
    const buckets = new Set();
    for (let index = 0; ids.length < 2; index++) {
        const id = `staged-${index}.jpg`;
        const bucketId = getBucketId(id);
        if (buckets.has(bucketId)) continue;
        buckets.add(bucketId);
        ids.push(id);
    }
    return ids;
}

function fileIdForBucket(targetBucketId) {
    for (let index = 0; ; index++) {
        const id = `bucket-${targetBucketId}-candidate-${index}.jpg`;
        if (getBucketId(id) === targetBucketId) return id;
    }
}

function setVersionedMetadata(kv, bucketKeys, bucketIds = Object.keys(bucketKeys).map(Number)) {
    kv.values.set(META_KEY, JSON.stringify({
        lastUpdated: 400,
        totalCount: 4,
        totalSizeMB: 1,
        lastOperationId: null,
        chunkCount: bucketIds.length,
        chunkSize: 5000,
        storageVersion: 3,
        bucketIds,
        bucketKeys,
    }));
}

describe('staged KV index storage', () => {
    it('loads v3 boundary buckets and sorts files by timestamp', async () => {
        const { kv, pending, context } = createContext();
        const oldestId = fileIdForBucket(0);
        const newestId = fileIdForBucket(63);

        assert.equal(await saveChunkedIndex(context, {
            files: [
                { id: oldestId, metadata: metadata('oldest.jpg', 100) },
                { id: newestId, metadata: metadata('newest.jpg', 300) },
            ],
            lastUpdated: 300,
            totalCount: 2,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const savedMetadata = JSON.parse(kv.values.get(META_KEY));
        assert.equal(savedMetadata.storageVersion, 3);
        assert.deepEqual(savedMetadata.bucketIds, [0, 63]);
        assert.match(savedMetadata.bucketKeys['0'], /^manage@index@bucket_0_v/);
        assert.match(savedMetadata.bucketKeys['63'], /^manage@index@bucket_63_v/);

        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, true);
        assert.deepEqual(loaded.files.map(file => file.id), [newestId, oldestId]);
    });

    it('sanitizes an incrementally written bucket without rewriting untouched buckets', async () => {
        const { kv, pending, context } = createContext();
        const [firstId, secondId] = twoFileIdsInDifferentBuckets();
        assert.equal(await saveChunkedIndex(context, {
            files: [
                { id: firstId, metadata: metadata('first.jpg', 100) },
                { id: secondId, metadata: metadata('second.jpg', 200) },
            ],
            lastUpdated: 200,
            totalCount: 2,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const initialMetadata = JSON.parse(kv.values.get(META_KEY));
        const secondBucketKey = initialMetadata.bucketKeys[String(getBucketId(secondId))];
        const secondBucketValue = kv.values.get(secondBucketKey);

        assert.equal(await saveChunkedIndex(context, {
            files: [
                {
                    id: firstId,
                    metadata: {
                        ...metadata('first-updated.jpg', 300),
                        S3SecretAccessKey: 'must-not-persist',
                        HfRepo: 'config-derived',
                        HfObjectRepo: 'immutable-object-repo',
                        HfObjectPrivate: true,
                    },
                },
                { id: secondId, metadata: metadata('second.jpg', 200) },
            ],
            lastUpdated: 300,
            totalCount: 2,
            lastOperationId: null,
        }, {
            dirtyFileIds: [firstId],
        }), true);

        const updatedMetadata = JSON.parse(kv.values.get(META_KEY));
        assert.equal(
            updatedMetadata.bucketKeys[String(getBucketId(secondId))],
            secondBucketKey,
        );
        assert.equal(kv.values.get(secondBucketKey), secondBucketValue);

        const firstBucketKey = updatedMetadata.bucketKeys[String(getBucketId(firstId))];
        const firstBucket = JSON.parse(kv.values.get(firstBucketKey));
        assert.equal(firstBucket[0].metadata.S3SecretAccessKey, undefined);
        assert.equal(firstBucket[0].metadata.HfRepo, undefined);
        assert.equal(firstBucket[0].metadata.HfObjectRepo, 'immutable-object-repo');
        assert.equal(firstBucket[0].metadata.HfObjectPrivate, true);

        const loaded = await loadChunkedIndex(context);
        assert.deepEqual(
            loaded.files.map(file => file.metadata.FileName),
            ['first-updated.jpg', 'second.jpg'],
        );
    });

    it('rejects a v3 bucket whose map id is inconsistent with its key', async () => {
        const { kv, context } = createContext();
        setVersionedMetadata(kv, {
            '0': `${BUCKET_PREFIX}1_vrevision`,
        }, [0]);
        kv.values.set(`${BUCKET_PREFIX}1_vrevision`, '[]');

        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, false);
        assert.equal(loaded.files.length, 0);
    });

    it('rejects duplicate v3 bucket key references', async () => {
        const { kv, context } = createContext();
        const duplicateKey = `${BUCKET_PREFIX}0_vrevision`;
        setVersionedMetadata(kv, {
            '0': duplicateKey,
            '1': duplicateKey,
        }, [0, 1]);
        kv.values.set(duplicateKey, '[]');

        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, false);
        assert.equal(loaded.files.length, 0);
    });

    it('rejects v3 bucketIds that do not match bucketKeys', async () => {
        const { kv, context } = createContext();
        setVersionedMetadata(kv, {
            '0': `${BUCKET_PREFIX}0_vrevision`,
        }, [0, 1]);
        kv.values.set(`${BUCKET_PREFIX}0_vrevision`, '[]');

        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, false);
        assert.equal(loaded.files.length, 0);
    });

    it('rejects a file stored in a v3 bucket selected by a different hash', async () => {
        const { kv, context } = createContext();
        const wrongBucketKey = `${BUCKET_PREFIX}0_vrevision`;
        setVersionedMetadata(kv, {
            '0': wrongBucketKey,
        }, [0]);
        kv.values.set(wrongBucketKey, JSON.stringify([
            {
                id: fileIdForBucket(63),
                metadata: metadata('wrong-bucket.jpg', 100),
            },
        ]));

        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, false);
        assert.equal(loaded.files.length, 0);
    });

    it('keeps the previous metadata snapshot readable when a staged bucket write fails', async () => {
        const { kv, pending, context } = createContext();
        const [firstId, secondId] = twoFileIdsInDifferentBuckets();
        const initialFiles = [
            { id: firstId, metadata: metadata('first-old.jpg', 100) },
            { id: secondId, metadata: metadata('second-old.jpg', 200) },
        ];

        assert.equal(await saveChunkedIndex(context, {
            files: initialFiles,
            lastUpdated: 200,
            totalCount: 2,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const oldMetadata = kv.values.get(META_KEY);
        const oldMetadataValue = JSON.parse(oldMetadata);
        assert.equal(Object.keys(oldMetadataValue.bucketKeys).length, 2);

        let revisionWriteCount = 0;
        kv.putHook = async name => {
            if (!name.startsWith(BUCKET_PREFIX) || !name.includes('_v')) return;
            revisionWriteCount++;
            if (revisionWriteCount === 2) {
                throw new Error('simulated second bucket failure');
            }
        };

        const saved = await saveChunkedIndex(context, {
            files: [
                { id: firstId, metadata: metadata('first-new.jpg', 300) },
                { id: secondId, metadata: metadata('second-new.jpg', 400) },
            ],
            lastUpdated: 400,
            totalCount: 2,
            lastOperationId: null,
        }, {
            dirtyFileIds: [firstId, secondId],
        });

        assert.equal(saved, false);
        assert.equal(kv.values.get(META_KEY), oldMetadata);
        kv.putHook = null;

        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, true);
        assert.deepEqual(
            loaded.files.map(file => file.metadata.FileName),
            ['second-old.jpg', 'first-old.jpg'],
        );
    });

    it('serializes concurrent fallback merges within one isolate', async () => {
        const { kv, pending, context } = createContext();
        assert.equal(await saveChunkedIndex(context, {
            files: [{ id: 'base.jpg', metadata: metadata('base.jpg', 100) }],
            lastUpdated: 100,
            totalCount: 1,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const [firstId, secondId] = twoFileIdsInDifferentBuckets();
        await appendPendingOperations(context, [
            createIndexOperation('add', {
                fileId: firstId,
                metadata: metadata('first.jpg', 200),
            }, 'concurrent-first', 200),
            createIndexOperation('add', {
                fileId: secondId,
                metadata: metadata('second.jpg', 300),
            }, 'concurrent-second', 300),
        ]);
        let metadataWrites = 0;
        kv.putHook = async name => {
            if (name === META_KEY) metadataWrites++;
        };

        const [first, second] = await Promise.all([
            mergeOperationsToIndex(context),
            mergeOperationsToIndex(context),
        ]);
        assert.deepEqual(
            [first.processedOperations, second.processedOperations].sort((left, right) =>
                left - right
            ),
            [0, 2],
        );

        const loaded = await loadChunkedIndex(context);
        assert.deepEqual(
            loaded.files.map(file => file.id),
            [secondId, firstId, 'base.jpg'],
        );
        assert.equal(kv.values.has(META_KEY), true);
        assert.equal(metadataWrites, 1);
    });

    it('drains more than one bounded journal page during a ten-minute fallback run', async () => {
        const { kv, pending, context } = createContext();
        assert.equal(await saveChunkedIndex(context, {
            files: [{ id: 'base.jpg', metadata: metadata('base.jpg', 100) }],
            lastUpdated: 100,
            totalCount: 1,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const operations = Array.from({ length: 205 }, (_, index) =>
            createIndexOperation('remove', {
                fileId: `missing-${String(index).padStart(3, '0')}.jpg`,
            }, `fallback-${String(index).padStart(3, '0')}`, index)
        );
        await appendPendingOperations(context, operations);

        const result = await runIndexMaintenance(context, {
            includeLegacyOperations: false,
            reconcileMetadata: false,
        });

        assert.equal(result.success, true);
        assert.equal(result.processedOperations, 205);
        assert.equal(result.fallbackBatches, 2);
        assert.equal(result.hasRemainingOperations, false);
        assert.equal(
            [...kv.values.keys()].some(name =>
                name.startsWith(INDEX_OPERATION_KEY_PREFIX)
            ),
            false,
        );
    });

    it('retires old buckets for a grace period before reclaiming them', async () => {
        const { kv, pending, context } = createContext();
        const [firstId, secondId] = twoFileIdsInDifferentBuckets();
        assert.equal(await saveChunkedIndex(context, {
            files: [
                { id: firstId, metadata: metadata('first-old.jpg', 100) },
                { id: secondId, metadata: metadata('second-old.jpg', 200) },
            ],
            lastUpdated: 200,
            totalCount: 2,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const initialMetadata = JSON.parse(kv.values.get(META_KEY));
        const initialKeys = Object.values(initialMetadata.bucketKeys).sort();
        assert.equal(await saveChunkedIndex(context, {
            files: [
                { id: firstId, metadata: metadata('first-new.jpg', 300) },
                { id: secondId, metadata: metadata('second-new.jpg', 400) },
            ],
            lastUpdated: 400,
            totalCount: 2,
            lastOperationId: null,
        }, {
            dirtyFileIds: [firstId, secondId],
        }), true);

        const stagedMetadata = JSON.parse(kv.values.get(META_KEY));
        assert.deepEqual(
            Object.keys(stagedMetadata.retiredBucketKeys).sort(),
            initialKeys,
        );
        assert.equal(initialKeys.every(key => kv.values.has(key)), true);

        stagedMetadata.retiredBucketKeys = Object.fromEntries(
            Object.keys(stagedMetadata.retiredBucketKeys).map(key => [
                key,
                Date.now() - 6 * 60 * 1000,
            ]),
        );
        kv.values.set(META_KEY, JSON.stringify(stagedMetadata));
        assert.equal(await saveChunkedIndex(context, {
            files: [
                { id: firstId, metadata: metadata('first-third.jpg', 500) },
                { id: secondId, metadata: metadata('second-new.jpg', 400) },
            ],
            lastUpdated: 500,
            totalCount: 2,
            lastOperationId: null,
        }, {
            dirtyFileIds: [firstId],
        }), true);

        assert.equal(initialKeys.every(key => !kv.values.has(key)), true);
        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, true);
        assert.deepEqual(
            loaded.files.map(file => file.metadata.FileName),
            ['first-third.jpg', 'second-new.jpg'],
        );
        assert.equal(kv.values.has(META_KEY), true);
    });

    it('does not delete a retiring bucket that latest metadata still references', async () => {
        const { kv, pending, context } = createContext();
        const [firstId, secondId] = twoFileIdsInDifferentBuckets();
        assert.equal(await saveChunkedIndex(context, {
            files: [
                { id: firstId, metadata: metadata('first-old.jpg', 100) },
                { id: secondId, metadata: metadata('second-old.jpg', 200) },
            ],
            lastUpdated: 200,
            totalCount: 2,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const metadataValue = JSON.parse(kv.values.get(META_KEY));
        const firstBucketId = String(Object.entries(metadataValue.bucketKeys)
            .find(([, key]) => {
                const files = JSON.parse(kv.values.get(key));
                return files.some(file => file.id === firstId);
            })[0]);
        const retiringKey = metadataValue.bucketKeys[firstBucketId];
        metadataValue.retiredBucketKeys = {
            [retiringKey]: Date.now() - 6 * 60 * 1000,
        };
        kv.values.set(META_KEY, JSON.stringify(metadataValue));

        assert.equal(await saveChunkedIndex(context, {
            files: [
                { id: firstId, metadata: metadata('first-new.jpg', 300) },
                { id: secondId, metadata: metadata('second-old.jpg', 200) },
            ],
            lastUpdated: 300,
            totalCount: 2,
            lastOperationId: null,
        }, {
            dirtyFileIds: [firstId],
        }), true);

        assert.equal(kv.values.has(retiringKey), true);
        const savedMetadata = JSON.parse(kv.values.get(META_KEY));
        assert.equal(
            Number.isFinite(Number(savedMetadata.retiredBucketKeys[retiringKey])),
            true,
        );
    });

    it('bounds deferred bucket cleanup work per metadata commit', async () => {
        const { kv, pending, context } = createContext();
        assert.equal(await saveChunkedIndex(context, {
            files: [{ id: 'bounded.jpg', metadata: metadata('bounded.jpg', 100) }],
            lastUpdated: 100,
            totalCount: 1,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const oldTimestamp = Date.now() - 6 * 60 * 1000;
        const metadataValue = JSON.parse(kv.values.get(META_KEY));
        metadataValue.retiredBucketKeys = Object.fromEntries(
            Array.from({ length: 20 }, (_, index) => [
                `${BUCKET_PREFIX}0_vretired_orphan_${String(index).padStart(2, '0')}`,
                oldTimestamp + index,
            ]),
        );
        kv.values.set(META_KEY, JSON.stringify(metadataValue));
        let retiredDeletes = 0;
        kv.deleteHook = async name => {
            if (name.includes('_orphan_')) retiredDeletes++;
        };

        assert.equal(await saveChunkedIndex(context, {
            files: [{ id: 'bounded.jpg', metadata: metadata('bounded-2.jpg', 200) }],
            lastUpdated: 200,
            totalCount: 1,
            lastOperationId: null,
        }, {
            dirtyFileIds: ['bounded.jpg'],
        }), true);

        assert.equal(retiredDeletes, 16);
        const savedMetadata = JSON.parse(kv.values.get(META_KEY));
        assert.equal(
            Object.keys(savedMetadata.retiredBucketKeys)
                .filter(key => key.includes('_orphan_')).length,
            4,
        );
    });

    it('does not delete staged buckets after metadata commits', async () => {
        const { kv, pending, context } = createContext();
        assert.equal(await saveChunkedIndex(context, {
            files: [{ id: 'committed.jpg', metadata: metadata('committed.jpg', 100) }],
            lastUpdated: 100,
            totalCount: 1,
            lastOperationId: null,
        }), true);
        await Promise.all(pending);

        const originalLog = console.log;
        console.log = (...args) => {
            if (String(args[0] || '').startsWith('Saved chunked index:')) {
                throw new Error('simulated post-commit failure');
            }
            originalLog(...args);
        };
        let saved;
        try {
            saved = await saveChunkedIndex(context, {
                files: [{
                    id: 'committed.jpg',
                    metadata: metadata('committed-updated.jpg', 200),
                }],
                lastUpdated: 200,
                totalCount: 1,
                lastOperationId: null,
            }, {
                dirtyFileIds: ['committed.jpg'],
            });
        } finally {
            console.log = originalLog;
        }

        assert.equal(saved, false);
        const loaded = await loadChunkedIndex(context);
        assert.equal(loaded.success, true);
        assert.equal(loaded.files[0].metadata.FileName, 'committed-updated.jpg');
    });

    it('protects a concurrently committed bucket during non-used cleanup', async () => {
        const { kv, pending, context } = createContext();
        const fileId = fileIdForBucket(0);
        await saveChunkedIndex(context, {
            files: [{ id: fileId, metadata: metadata('old.jpg', 100) }],
            lastUpdated: 100,
            totalCount: 1,
            lastOperationId: null,
        });
        await Promise.all(pending);

        const initialMetadata = JSON.parse(kv.values.get(META_KEY));
        const oldBucketKey = initialMetadata.bucketKeys['0'];
        const concurrentBucketKey = `${BUCKET_PREFIX}0_vconcurrent`;
        kv.values.set(concurrentBucketKey, JSON.stringify([
            { id: fileId, metadata: metadata('concurrent.jpg', 200) },
        ]));

        let injected = false;
        kv.listHook = async () => {
            if (injected) return;
            injected = true;
            kv.values.set(META_KEY, JSON.stringify({
                ...initialMetadata,
                lastUpdated: 200,
                bucketKeys: { '0': concurrentBucketKey },
                bucketIds: [0],
                chunkCount: 1,
                retiredBucketKeys: {
                    [oldBucketKey]: Date.now(),
                },
            }));
        };

        assert.equal(await clearChunkedIndex(context, true), true);
        assert.equal(kv.values.has(concurrentBucketKey), true);
        assert.equal(kv.values.has(oldBucketKey), true);
    });

    it('skips bucket deletion when latest metadata becomes unavailable', async () => {
        for (const replacement of [null, '{malformed']) {
            const { kv, pending, context } = createContext();
            await saveChunkedIndex(context, {
                files: [{ id: fileIdForBucket(0), metadata: metadata('base.jpg', 100) }],
                lastUpdated: 100,
                totalCount: 1,
                lastOperationId: null,
            });
            await Promise.all(pending);

            const orphanKey = `${BUCKET_PREFIX}0_vorphan`;
            kv.values.set(orphanKey, JSON.stringify([]));
            let injected = false;
            kv.listHook = async () => {
                if (injected) return;
                injected = true;
                if (replacement === null) kv.values.delete(META_KEY);
                else kv.values.set(META_KEY, replacement);
            };

            assert.equal(await clearChunkedIndex(context, true), true);
            assert.equal(kv.values.has(orphanKey), true);
        }
    });

    it('repairs files missing from the base index with one bounded metadata page', async () => {
        const { kv, pending, context } = createContext();
        const existingId = 'existing.jpg';
        await saveChunkedIndex(context, {
            files: [{ id: existingId, metadata: metadata('existing.jpg', 100) }],
            lastUpdated: 100,
            totalCount: 1,
            lastOperationId: null,
        });
        await Promise.all(pending);

        kv.put('recovered.jpg', 'file-body', {
            metadata: metadata('recovered.jpg', 300),
        });

        const reconciliation = await reconcileIndexMetadata(context, {
            maxPages: 1,
            pageSize: 100,
        });
        assert.equal(reconciliation.success, true);
        assert.equal(reconciliation.scanned, 3);
        assert.equal(reconciliation.added, 1);
        assert.equal(reconciliation.complete, true);

        const loaded = await loadChunkedIndex(context);
        assert.deepEqual(
            loaded.files.map(file => file.id),
            ['recovered.jpg', existingId],
        );

        const repeated = await reconcileIndexMetadata(context, {
            maxPages: 1,
            pageSize: 100,
        });
        assert.equal(repeated.success, true);
        assert.equal(repeated.skipped, true);
        assert.equal(repeated.added, 0);
    });

    it('keeps list reads side-effect free and preserves pending visibility locally', async () => {
        const { kv, pending, context } = createContext();
        await saveChunkedIndex(context, {
            files: [{ id: 'base.jpg', metadata: metadata('base.jpg', 100) }],
            lastUpdated: 100,
            totalCount: 1,
            lastOperationId: null,
        });
        await Promise.all(pending);

        const writesBeforeRead = kv.putCount;
        const result = await readIndex(context, {
            count: -1,
            includeSubdirFiles: true,
        });
        assert.equal(result.success, true);
        assert.deepEqual(result.files.map(file => file.id), ['base.jpg']);
        assert.equal(kv.putCount, writesBeforeRead);
    });
});
