/* 索引管理器 */

/**
 * 文件索引结构（分块存储）：
 * 
 * 索引元数据：
 * - key: manage@index@meta
 * - value: JSON.stringify(metadata)
 * - metadata: {
 *     lastUpdated: 1640995200000,
 *     totalCount: 1000,
 *     lastOperationId: "operation_timestamp_uuid",
 *     chunkCount: 3,
 *     chunkSize: 10000
 *   }
 * 
 * 索引分块：
 * - key: manage@index_${chunkId} (例如: manage@index_0, manage@index_1, ...)
 * - value: JSON.stringify(filesChunk)
 * - filesChunk: [
 *     {
 *       id: "file_unique_id",
 *       metadata: {}
 *     },
 *     ...
 *   ]
 * 
 * 原子操作结构（保持不变）：
 * - key: manage@index@operation_${timestamp}_${uuid}
 * - value: JSON.stringify(operation)
 * - operation: {
 *     type: "add" | "remove" | "move" | "batch_add" | "batch_remove" | "batch_move",
 *     timestamp: 1640995200000,
 *     data: {
 *       // 根据操作类型包含不同的数据
 *     }
 *   }
 */

import { getDatabase, checkDatabaseConfig } from './databaseAdapter.js';
import { getD1BindingIdentity, getD1QueryBudget, isD1QueryBudgetError, withD1QueryBudget } from './d1QueryBudget.js';
import { getIndexCoverage } from './indexMode.js';
import { cleanPersistedMetadata } from './metadata/metadataSecurity.js';
import {
    applyIndexOperationsWithReceipts,
    assertIndexMutationRevision,
    extractIndexRow,
    getIndexDb,
    getIndexMutationRevision,
    getSqlIndexMeta,
    INDEX_FILE_COLUMNS,
    INDEX_WRITE_BATCH_SIZE,
    INDEX_STATE_ID,
    isIndexReady,
    markIndexNotReady,
    prepareIndexDelete,
    putIndexRows,
} from './indexSql.js';
import {
    advanceWorkerIndexRebuild,
    getWorkerIndexRebuildState,
    isWorkerIndexRebuildPending,
} from './indexWorkerRebuild.js';
import * as sqlIndexQuery from './indexQuery.js';
import { queryHybridMeta } from './indexHybridQuery.js';
import { filterIndexFiles } from './indexFilter.js';
import {
    appendPendingOperations,
    createIndexOperation,
    flushPendingOperations,
    readLegacyIndexOperations,
    readPendingOperations,
    removePendingOperations,
    splitIndexOperationForD1,
} from './indexPending.js';

const INDEX_KEY = 'manage@index';
const INDEX_META_KEY = 'manage@index@meta'; // 索引元数据键
// D1 单字段限制 2MB，KV 限制 25MB，根据数据库类型动态设置
const INDEX_CHUNK_SIZE_D1 = 500; // D1 数据库分块大小
const INDEX_CHUNK_SIZE_KV = 5000; // KV 存储分块大小
const BATCH_SIZE = 10; // 批量处理大小
const INDEX_MEMORY_CACHE_TTL_MS = 60_000;
const INDEX_STORAGE_VERSION = 3;
const INDEX_BUCKET_COUNT = 64;
const INDEX_BUCKET_KEY_PREFIX = 'manage@index@bucket_';
const INDEX_BUCKET_RETIREMENT_DELAY_MS = 5 * 60 * 1000;
const INDEX_BUCKET_RETIREMENT_CLEANUP_LIMIT = 16;
const INDEX_BUCKET_RETIREMENT_LEDGER_LIMIT = 512;
const LEGACY_OPERATION_KEY_PREFIX = 'manage@index@operation_';
const INDEX_REPAIR_KEY = 'manage@index@repair';
const D1_INDEX_REPAIR_KEY = 'manage@index@d1_repair_cursor_v1';
const KV_LIST_LIMIT = 1000;
const MAX_LEGACY_OPERATION_COUNT = 200;
const DEFAULT_FALLBACK_LEGACY_BATCHES = 5;
const DEFAULT_RECONCILE_PAGES = 1;
const DEDICATED_RECONCILE_STATE_VERSION = 2;
const DEDICATED_RECONCILE_WRITE_ATTEMPTS = 3;
const REBUILD_PENDING_DRAIN_LIMIT = 500;
const REBUILD_PENDING_DRAIN_MAX_ROUNDS = 40;
const OPERATION_CLEANUP_BATCH = 200;
// 合并协作点间隔：每处理 N 条操作让出一次事件循环
const MERGE_YIELD_INTERVAL = 50;

const indexMemoryCaches = new WeakMap();
const indexMutationLocks = new WeakMap();

function getIndexCacheKey(env) {
    return env.img_url || getD1BindingIdentity(env.img_d1) || env;
}

function getIndexMemoryCache(env) {
    return indexMemoryCaches.get(getIndexCacheKey(env)) || null;
}

function setIndexMemoryCache(env, value) {
    indexMemoryCaches.set(getIndexCacheKey(env), {
        value,
        expiresAt: Date.now() + INDEX_MEMORY_CACHE_TTL_MS,
    });
}

function invalidateIndexMemoryCache(env) {
    indexMemoryCaches.delete(getIndexCacheKey(env));
}

function withIndexMutationLock(env, task) {
    const key = getIndexCacheKey(env);
    const previous = indexMutationLocks.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    indexMutationLocks.set(key, next);
    const cleanup = () => {
        if (indexMutationLocks.get(key) === next) {
            indexMutationLocks.delete(key);
        }
    };
    next.then(cleanup, cleanup);
    return next;
}

/**
 * 根据数据库类型获取索引分块大小
 * @param {Object} env - 环境变量
 * @returns {number} 分块大小
 */
export function getIndexChunkSize(env) {
    const config = checkDatabaseConfig(env);
    return config.usingD1 ? INDEX_CHUNK_SIZE_D1 : INDEX_CHUNK_SIZE_KV;
}

function getIndexBucketId(fileId) {
    // FNV-1a is deterministic across isolates and keeps a file in the same
    // bucket as the index grows. Bucket count stays fixed while only non-empty
    // buckets are listed in metadata.
    let hash = 0x811c9dc5;
    const value = String(fileId || '');
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % INDEX_BUCKET_COUNT;
}

function createIndexRevision() {
    const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2, 14);
    return `${Date.now()}_${random}`;
}

function getMetadataBucketKeys(metadata) {
    if (!metadata || typeof metadata !== 'object') return null;
    if (metadata.bucketKeys && typeof metadata.bucketKeys === 'object' &&
        !Array.isArray(metadata.bucketKeys)) {
        return metadata.bucketKeys;
    }
    if (Array.isArray(metadata.bucketIds)) {
        return Object.fromEntries(metadata.bucketIds.map(bucketId =>
            [String(bucketId), `${INDEX_BUCKET_KEY_PREFIX}${bucketId}`]
        ));
    }
    return null;
}

function validateVersionedBucketLayout(metadata) {
    if (!metadata || metadata.storageVersion !== INDEX_STORAGE_VERSION) {
        return null;
    }

    const bucketKeys = getMetadataBucketKeys(metadata);
    if (!bucketKeys) {
        throw new Error('Index metadata declares v3 storage without bucketKeys');
    }

    const seenBucketIds = new Set();
    const seenBucketKeys = new Set();
    const entries = Object.entries(bucketKeys).map(([rawBucketId, key]) => {
        const bucketId = Number(rawBucketId);
        if (!Number.isInteger(bucketId) ||
            bucketId < 0 ||
            bucketId >= INDEX_BUCKET_COUNT ||
            String(bucketId) !== rawBucketId) {
            throw new Error(`Index metadata contains an invalid bucket id: ${rawBucketId}`);
        }
        if (typeof key !== 'string' || !key.startsWith(INDEX_BUCKET_KEY_PREFIX)) {
            throw new Error(`Index metadata contains an invalid bucket key for id ${bucketId}`);
        }

        const suffix = key.slice(INDEX_BUCKET_KEY_PREFIX.length);
        const keyMatch = /^(\d+)(?:_v.+)?$/.exec(suffix);
        if (!keyMatch || Number(keyMatch[1]) !== bucketId) {
            throw new Error(
                `Index bucket key ${key} does not belong to bucket id ${bucketId}`
            );
        }
        if (seenBucketIds.has(bucketId)) {
            throw new Error(`Index metadata contains duplicate bucket id: ${bucketId}`);
        }
        if (seenBucketKeys.has(key)) {
            throw new Error(`Index metadata references bucket key more than once: ${key}`);
        }

        seenBucketIds.add(bucketId);
        seenBucketKeys.add(key);
        return { bucketId, key };
    }).sort((left, right) => left.bucketId - right.bucketId);

    if (metadata.bucketIds !== undefined) {
        if (!Array.isArray(metadata.bucketIds)) {
            throw new Error('Index metadata contains an invalid bucketIds list');
        }
        const bucketIds = metadata.bucketIds.map(rawBucketId => {
            const bucketId = Number(rawBucketId);
            if (!Number.isInteger(bucketId) ||
                bucketId < 0 ||
                bucketId >= INDEX_BUCKET_COUNT) {
                throw new Error(`Index metadata contains an invalid bucketIds value: ${rawBucketId}`);
            }
            return bucketId;
        });
        const uniqueBucketIds = [...new Set(bucketIds)].sort((left, right) => left - right);
        if (uniqueBucketIds.length !== bucketIds.length ||
            uniqueBucketIds.length !== entries.length ||
            uniqueBucketIds.some((bucketId, index) => bucketId !== entries[index].bucketId)) {
            throw new Error('Index metadata bucketIds do not match bucketKeys');
        }
    }

    return entries;
}

function getCurrentBucketKeys(metadata) {
    const bucketKeys = getMetadataBucketKeys(metadata);
    if (!bucketKeys) return [];
    return [...new Set(Object.values(bucketKeys)
        .filter(key => typeof key === 'string' && key.startsWith(INDEX_BUCKET_KEY_PREFIX))
    )];
}

function getRetiredBucketKeys(metadata) {
    const retired = metadata?.retiredBucketKeys;
    if (!retired || typeof retired !== 'object' || Array.isArray(retired)) {
        return {};
    }

    return Object.fromEntries(Object.entries(retired)
        .filter(([key, timestamp]) =>
            typeof key === 'string' &&
            key.startsWith(INDEX_BUCKET_KEY_PREFIX) &&
            Number.isFinite(Number(timestamp)) &&
            Number(timestamp) > 0
        )
        .map(([key, timestamp]) => [key, Math.round(Number(timestamp))])
        .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0]))
        .slice(-INDEX_BUCKET_RETIREMENT_LEDGER_LIMIT)
    );
}

function boundRetiredBucketKeys(retired) {
    return Object.fromEntries(Object.entries(retired)
        .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0]))
        .slice(-INDEX_BUCKET_RETIREMENT_LEDGER_LIMIT)
    );
}

/**
 * Retire old bucket revisions only after every current reader has had ample
 * time to finish. Cleanup uses the latest metadata as a fence so a stale
 * writer's key is never deleted while its committed snapshot references it.
 * Deletion work is bounded and adds one metadata read only when cleanup is due.
 */
async function cleanupRetiredBucketKeys(db, retired, referencedKeys, now) {
    for (const key of Object.keys(retired)) {
        if (referencedKeys.has(key)) delete retired[key];
    }

    const eligible = Object.entries(retired)
        .filter(([key, timestamp]) =>
            !referencedKeys.has(key) &&
            now - timestamp >= INDEX_BUCKET_RETIREMENT_DELAY_MS
        )
        .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0]));
    if (eligible.length === 0) {
        return { deleted: 0 };
    }

    let latestMetadata;
    try {
        const raw = await db.get(INDEX_META_KEY);
        latestMetadata = raw ? JSON.parse(raw) : null;
        validateVersionedBucketLayout(latestMetadata);
    } catch (error) {
        console.warn('Skipping retired index bucket cleanup:', error?.message || error);
        return { deleted: 0 };
    }

    const latestRetired = getRetiredBucketKeys(latestMetadata);
    for (const [key, timestamp] of Object.entries(latestRetired)) {
        retired[key] = Math.min(Number(retired[key]) || timestamp, timestamp);
    }

    const latestReferencedKeys = new Set(getCurrentBucketKeys(latestMetadata));
    const candidates = Object.entries(retired)
        .filter(([key, timestamp]) =>
            !referencedKeys.has(key) &&
            !latestReferencedKeys.has(key) &&
            now - timestamp >= INDEX_BUCKET_RETIREMENT_DELAY_MS
        )
        .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0]))
        .slice(0, INDEX_BUCKET_RETIREMENT_CLEANUP_LIMIT);

    const results = await Promise.allSettled(candidates.map(([key]) => db.delete(key)));
    let deleted = 0;
    results.forEach((result, index) => {
        if (result.status !== 'fulfilled') return;
        delete retired[candidates[index][0]];
        deleted++;
    });
    return { deleted };
}

/**
 * 添加文件到索引
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {string} fileId - 文件 ID
 * @param {Object} metadata - 文件元数据
 */
export async function addFileToIndex(context, fileId, metadata = null) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        if (metadata === null) {
            // 如果未传入metadata，尝试从数据库中获取
            const fileData = await db.getWithMetadata(fileId);
            metadata = fileData.metadata || {};
        }

        // 记录原子操作
        const operationId = await recordOperation(context, 'add', {
            fileId,
            metadata: cleanPersistedMetadata(metadata)
        });

        console.log(`File ${fileId} add operation recorded with ID: ${operationId}`);
        return { success: true, operationId };
    } catch (error) {
        console.error('Error recording add file operation:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 批量添加文件到索引
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {Array} files - 文件数组，每个元素包含 { fileId, metadata }
 * @param {Object} options - 选项
 * @param {boolean} options.skipExisting - 是否跳过已存在的文件，默认为 false（更新已存在的文件）
 * @returns {Object} 返回操作结果 { operationId, totalProcessed }
 */
export async function batchAddFilesToIndex(context, files, options = {}) {
    try {
        const { env } = context;
        const { skipExisting = false } = options;
        const db = getDatabase(env);

        // 处理每个文件的metadata
        const processedFiles = [];
        for (const fileItem of files) {
            const { fileId, metadata } = fileItem;
            let finalMetadata = metadata;

            // 如果没有提供metadata，尝试从数据库中获取
            if (!finalMetadata) {
                try {
                    const fileData = await db.getWithMetadata(fileId);
                    finalMetadata = fileData.metadata || {};
                } catch (error) {
                    console.warn(`Failed to get metadata for file ${fileId}:`, error);
                    finalMetadata = {};
                }
            }

            processedFiles.push({
                fileId,
                metadata: cleanPersistedMetadata(finalMetadata)
            });
        }

        // 记录批量添加操作
        const operationId = await recordOperation(context, 'batch_add', {
            files: processedFiles,
            options: { skipExisting }
        });

        console.log(`Batch add operation recorded with ID: ${operationId}, ${files.length} files`);
        return {
            success: true,
            operationId,
            totalProcessed: files.length
        };
    } catch (error) {
        console.error('Error recording batch add files operation:', error);
        return {
            success: false,
            error: error.message,
            totalProcessed: 0
        };
    }
}

/**
 * 从索引中删除文件
 * @param {Object} context - 上下文对象
 * @param {string} fileId - 文件 ID
 */
export async function removeFileFromIndex(context, fileId) {
    try {
        // 记录删除操作
        const operationId = await recordOperation(context, 'remove', {
            fileId
        });

        console.log(`File ${fileId} remove operation recorded with ID: ${operationId}`);
        return { success: true, operationId };
    } catch (error) {
        console.error('Error recording remove file operation:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 批量删除文件
 * @param {Object} context - 上下文对象
 * @param {Array} fileIds - 文件 ID 数组
 */
export async function batchRemoveFilesFromIndex(context, fileIds) {
    try {
        // 记录批量删除操作
        const operationId = await recordOperation(context, 'batch_remove', {
            fileIds
        });

        console.log(`Batch remove operation recorded with ID: ${operationId}, ${fileIds.length} files`);
        return {
            success: true,
            operationId,
            totalProcessed: fileIds.length
        };
    } catch (error) {
        console.error('Error recording batch remove files operation:', error);
        return {
            success: false,
            error: error.message,
            totalProcessed: 0
        };
    }
}

/**
 * 移动文件（修改文件ID）
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {string} originalFileId - 原文件 ID
 * @param {string} newFileId - 新文件 ID
 * @param {Object} newMetadata - 新的元数据，如果为null则获取原文件的metadata
 * @returns {Object} 返回操作结果 { success, operationId?, error? }
 */
export async function moveFileInIndex(context, originalFileId, newFileId, newMetadata = null) {
    try {
        const { env } = context;
        const db = getDatabase(env);

        // 确定最终的metadata
        let finalMetadata = newMetadata;
        if (finalMetadata === null) {
            // 如果没有提供新metadata，尝试从数据库中获取
            try {
                const fileData = await db.getWithMetadata(newFileId);
                finalMetadata = fileData.metadata || {};
            } catch (error) {
                console.warn(`Failed to get metadata for new file ${newFileId}:`, error);
                finalMetadata = {};
            }
        }

        // 记录移动操作
        const operationId = await recordOperation(context, 'move', {
            originalFileId,
            newFileId,
            metadata: cleanPersistedMetadata(finalMetadata)
        });

        console.log(`File move operation from ${originalFileId} to ${newFileId} recorded with ID: ${operationId}`);
        return { success: true, operationId };
    } catch (error) {
        console.error('Error recording move file operation:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 批量移动文件
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {Array} moveOperations - 移动操作数组，每个元素包含 { originalFileId, newFileId, metadata? }
 * @returns {Object} 返回操作结果 { operationId, totalProcessed }
 */
export async function batchMoveFilesInIndex(context, moveOperations) {
    try {
        const { env } = context;
        const db = getDatabase(env);

        // 处理每个移动操作的metadata
        const processedOperations = [];
        for (const operation of moveOperations) {
            const { originalFileId, newFileId, metadata } = operation;

            // 确定最终的metadata
            let finalMetadata = metadata;
            if (finalMetadata === null || finalMetadata === undefined) {
                // 如果没有提供新metadata，尝试从数据库中获取
                try {
                    const fileData = await db.getWithMetadata(newFileId);
                    finalMetadata = fileData.metadata || {};
                } catch (error) {
                    console.warn(`Failed to get metadata for new file ${newFileId}:`, error);
                    finalMetadata = {};
                }
            }

            processedOperations.push({
                originalFileId,
                newFileId,
                metadata: cleanPersistedMetadata(finalMetadata)
            });
        }

        // 记录批量移动操作
        const operationId = await recordOperation(context, 'batch_move', {
            operations: processedOperations
        });

        console.log(`Batch move operation recorded with ID: ${operationId}, ${moveOperations.length} operations`);
        return {
            success: true,
            operationId,
            totalProcessed: moveOperations.length
        };
    } catch (error) {
        console.error('Error recording batch move files operation:', error);
        return {
            success: false,
            error: error.message,
            totalProcessed: 0
        };
    }
}

/**
 * 合并所有挂起的操作到索引中
 * @param {Object} context - 上下文对象
 * @param {Object} options - 选项
 * @param {boolean} options.cleanupAfterMerge - 合并后是否清理操作记录，默认为 true
 * @returns {Object} 合并结果
 */
export async function mergeOperationsToIndex(context, options = {}) {
    return withIndexMutationLock(context?.env || context, () =>
        mergeOperationsToIndexUnlocked(context, options)
    );
}

async function mergeOperationsToIndexUnlocked(context, options = {}) {
    const {
        cleanupAfterMerge = true,
        includeLegacyOperations = false,
        legacyLimit = MAX_LEGACY_OPERATION_COUNT,
    } = options;
    const normalizedLegacyLimit = Number.isSafeInteger(Number(legacyLimit)) &&
        Number(legacyLimit) > 0
        ? Math.min(Number(legacyLimit), MAX_LEGACY_OPERATION_COUNT)
        : MAX_LEGACY_OPERATION_COUNT;
    
    try {
        console.log('Starting operations merge...');

        const indexDb = getIndexDb(context.env);
        const coverage = indexDb ? await getIndexCoverage(indexDb) : null;
        if (coverage?.ready) {
            return await flushPendingOperations(context, 500, {
                includeLegacyOperations,
            });
        }
        if (coverage?.mode === 'hybrid') {
            return { success: true, skipped: true, reason: 'HYBRID_INDEX_PAUSED' };
        }
        if (indexDb && isWorkerIndexRebuildPending(await getWorkerIndexRebuildState(indexDb))) {
            return {
                success: true,
                skipped: true,
                rebuildPending: true,
                message: 'Pending journals retained until the dedicated index rebuild completes',
            };
        }
        
        // 获取当前索引
        const currentIndex = await getIndex(context);
        if (currentIndex.success === false) {
            console.error('Failed to get current index for merge');
            return {
                success: false,
                error: 'Failed to get current index'
            };
        }

        // New single-key operations are always processed. When D1 is
        // unavailable, runIndexMaintenance drives bounded per-operation scans
        // so changes made in another isolate are not hidden until an hourly
        // maintenance pass.
        const [pendingOperations, legacyOperations] = await Promise.all([
            readPendingOperations(context).catch(error => {
                console.warn('Failed to read pending index operations:', error?.message || error);
                return [];
            }),
            includeLegacyOperations
                ? readLegacyIndexOperations(context, {
                    limit: normalizedLegacyLimit,
                }).catch(error => {
                    console.warn('Failed to read legacy index operations:', error?.message || error);
                    return [];
                })
                : Promise.resolve([]),
        ]);
        const operationMap = new Map();
        for (const operation of [...pendingOperations, ...legacyOperations]) {
            operationMap.set(operation.id, operation);
        }
        const allOperations = [...operationMap.values()].sort((a, b) =>
            (a.timestamp || 0) - (b.timestamp || 0) || a.id.localeCompare(b.id)
        );
        const operations = allOperations.slice(0, normalizedLegacyLimit);
        const isALLOperations = operations.length === allOperations.length;
        const legacyHasMore = includeLegacyOperations &&
            legacyOperations.length >= normalizedLegacyLimit;

        if (operations.length === 0) {
            console.log('No pending operations to merge');
            return {
                success: true,
                processedOperations: 0,
                message: 'No pending operations'
            };
        }

        console.log(`Found ${operations.length} pending operations to merge. Is all operations: ${isALLOperations}, if there are remaining operations they will be processed in the next merge.`);

        // 创建索引的副本进行操作
        const workingIndex = currentIndex;
        let operationsProcessed = 0;
        let addedCount = 0;
        let removedCount = 0;
        let movedCount = 0;
        let updatedCount = 0;
        const processedOperationIds = [];
        const dirtyFileIds = new Set();

        // 应用每个操作
        for (const operation of operations) {
            try {
                switch (operation.type) {
                    case 'add':
                        const addResult = applyAddOperation(workingIndex, operation.data);
                        if (addResult.added) addedCount++;
                        if (addResult.updated) updatedCount++;
                        if (operation.data.fileId) dirtyFileIds.add(operation.data.fileId);
                        break;
                        
                    case 'remove':
                        if (applyRemoveOperation(workingIndex, operation.data)) {
                            removedCount++;
                        }
                        if (operation.data.fileId) dirtyFileIds.add(operation.data.fileId);
                        break;
                        
                    case 'move':
                        if (applyMoveOperation(workingIndex, operation.data)) {
                            movedCount++;
                        }
                        if (operation.data.originalFileId) dirtyFileIds.add(operation.data.originalFileId);
                        if (operation.data.newFileId) dirtyFileIds.add(operation.data.newFileId);
                        break;
                        
                    case 'batch_add':
                        const batchAddResult = applyBatchAddOperation(workingIndex, operation.data);
                        addedCount += batchAddResult.addedCount;
                        updatedCount += batchAddResult.updatedCount;
                        for (const file of operation.data.files || []) {
                            if (file.fileId) dirtyFileIds.add(file.fileId);
                        }
                        break;
                        
                    case 'batch_remove':
                        removedCount += applyBatchRemoveOperation(workingIndex, operation.data);
                        for (const fileId of operation.data.fileIds || []) {
                            if (fileId) dirtyFileIds.add(fileId);
                        }
                        break;
                        
                    case 'batch_move':
                        movedCount += applyBatchMoveOperation(workingIndex, operation.data);
                        for (const move of operation.data.operations || []) {
                            if (move.originalFileId) dirtyFileIds.add(move.originalFileId);
                            if (move.newFileId) dirtyFileIds.add(move.newFileId);
                        }
                        break;
                        
                    default:
                        console.warn(`Unknown operation type: ${operation.type}`);
                        continue;
                }
                
                operationsProcessed++;
                processedOperationIds.push(operation.id);

                // 协作点：每 MERGE_YIELD_INTERVAL 条操作让出一次事件循环
                if (operationsProcessed % MERGE_YIELD_INTERVAL === 0) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
                
            } catch (error) {
                console.error(`Error applying operation ${operation.id}:`, error);
            }
        }

        // 如果有任何修改，保存索引
        if (operationsProcessed > 0) {
            workingIndex.lastUpdated = Date.now();
            workingIndex.totalCount = workingIndex.files.length;
            
            // 记录最后处理的操作ID
            if (processedOperationIds.length > 0) {
                workingIndex.lastOperationId = processedOperationIds[processedOperationIds.length - 1];
            }

            // 保存更新后的索引（使用分块格式）
            const saveSuccess = await saveChunkedIndex(context, workingIndex, {
                dirtyFileIds: [...dirtyFileIds],
            });
            if (!saveSuccess) {
                console.error('Failed to save chunked index');
                return {
                    success: false,
                    error: 'Failed to save index'
                };
            }

            console.log(`Index updated: ${addedCount} added, ${updatedCount} updated, ${removedCount} removed, ${movedCount} moved`);
        }

        // 清理已处理的操作记录
        if (cleanupAfterMerge && processedOperationIds.length > 0) {
            await Promise.all([
                removePendingOperations(context, processedOperationIds),
                cleanupOperations(context, processedOperationIds),
            ]);
        }

        // Remaining operations are left for the next scheduled merge.
        if (!isALLOperations || legacyHasMore) {
            return {
                success: true,
                processedOperations: operationsProcessed,
                addedCount,
                updatedCount,
                removedCount,
                movedCount,
                totalFiles: workingIndex.totalCount,
                hasRemainingOperations: true,
                legacyHasMore,
            };
        }

        const result = {
            success: true,
            processedOperations: operationsProcessed,
            addedCount,
            updatedCount,
            removedCount,
            movedCount,
            totalFiles: workingIndex.totalCount,
            hasRemainingOperations: false,
        };

        console.log('Operations merge completed:', result);
        return result;

    } catch (error) {
        console.error('Error merging operations:', error);
        return {
            success: false,
            error: error.message
        };
    }
}

/**
 * Scheduled entry point for the bounded pending journal queue.
 */
export async function flushPending(contextOrEnv) {
    return flushPendingOperations(contextOrEnv, 500);
}

/**
 * Cron entry point. New operations are flushed every 10 minutes. A ready D1
 * index scans per-operation journals hourly; without a ready index, the
 * fallback KV path drains bounded journal batches every 10 minutes.
 */
export async function runIndexMaintenance(context, options = {}) {
    context = { ...context, env: withD1QueryBudget(context.env) };
    const includeLegacyOperations = Boolean(options.includeLegacyOperations);
    const reconcileMetadata = Boolean(options.reconcileMetadata);
    const indexDb = getIndexDb(context.env);
    const coverage = indexDb ? await getIndexCoverage(indexDb) : null;
    if (coverage?.mode === 'hybrid') {
        if (!coverage.ready) {
            return { success: true, skipped: true, reason: 'HYBRID_INDEX_PAUSED' };
        }
        // Keep the legacy snapshot in place. A full metadata scan here would
        // gradually import every old file, defeating the no-migration mode.
        const result = await flushPendingOperations(context, 500, { includeLegacyOperations });
        return {
            ...result,
            source: 'hybrid',
            reconciliationSkipped: true,
            reconciliationReason: 'LEGACY_DATA_NOT_MIGRATED',
        };
    }
    const rebuildState = indexDb ? await getWorkerIndexRebuildState(indexDb) : null;
    if (isWorkerIndexRebuildPending(rebuildState)) {
        if (!includeLegacyOperations) {
            return {
                success: true,
                skipped: true,
                rebuildPending: true,
                rebuildPhase: rebuildState.phase,
                d1QueryBudget: getD1QueryBudget(context.env)?.snapshot(),
            };
        }
        const result = await advanceWorkerIndexRebuild(context, { state: rebuildState, resumeOnly: true });
        return finishWorkerIndexRebuild(context, indexDb, result);
    }
    if (!coverage?.ready) {
        const mergeResult = await drainFallbackIndexOperations(context, {
            legacyLimit: options.legacyLimit,
            maxBatches: options.fallbackLegacyBatches,
        });
        if (!reconcileMetadata || !mergeResult.success) return mergeResult;

        const reconciliation = await reconcileIndexMetadata(context, {
            maxPages: options.reconcileMaxPages,
            pageSize: options.reconcilePageSize,
            restartIntervalMs: options.reconcileRestartIntervalMs,
        });
        return {
            ...mergeResult,
            success: reconciliation.success,
            metadataScanned: reconciliation.scanned,
            indexScanned: reconciliation.indexScanned,
            metadataAdded: reconciliation.added,
            metadataUpdated: reconciliation.updated,
            metadataRemoved: reconciliation.removed,
            repairCursor: reconciliation.cursor,
            repairComplete: reconciliation.complete,
            reconciliationError: reconciliation.error,
        };
    }

    const mergeResult = await flushPendingOperations(context, 500, {
        includeLegacyOperations,
    });
    if (!reconcileMetadata || !mergeResult.success) return mergeResult;

    const reconciliation = await reconcileIndexMetadata(context, {
        maxPages: options.reconcileMaxPages,
        pageSize: options.reconcilePageSize,
        restartIntervalMs: options.reconcileRestartIntervalMs,
    });
    return {
        ...mergeResult,
        success: reconciliation.success,
        metadataScanned: reconciliation.scanned,
        indexScanned: reconciliation.indexScanned,
        metadataAdded: reconciliation.added,
        metadataUpdated: reconciliation.updated,
        metadataRemoved: reconciliation.removed,
        reconciliationSkipped: reconciliation.skipped,
        repairCursor: reconciliation.cursor,
        repairComplete: reconciliation.complete,
        reconciliationError: reconciliation.error,
    };
}

async function drainFallbackIndexOperations(context, options = {}) {
    const maxBatches = Number.isSafeInteger(Number(options.maxBatches)) &&
        Number(options.maxBatches) > 0
        ? Math.min(Number(options.maxBatches), DEFAULT_FALLBACK_LEGACY_BATCHES)
        : DEFAULT_FALLBACK_LEGACY_BATCHES;
    const aggregateKeys = [
        'processedOperations',
        'addedCount',
        'updatedCount',
        'removedCount',
        'movedCount',
    ];
    let aggregate = null;
    let batches = 0;

    while (batches < maxBatches) {
        const result = await mergeOperationsToIndex(context, {
            includeLegacyOperations: true,
            legacyLimit: options.legacyLimit,
        });
        batches += 1;
        if (!aggregate) {
            aggregate = {
                ...result,
                ...Object.fromEntries(aggregateKeys.map(key => [
                    key,
                    Number(result?.[key]) || 0,
                ])),
            };
        } else {
            aggregate = {
                ...aggregate,
                ...result,
                ...Object.fromEntries(aggregateKeys.map(key => [
                    key,
                    (Number(aggregate[key]) || 0) +
                        (Number(result?.[key]) || 0),
                ])),
            };
        }

        if (!result?.success || !result.hasRemainingOperations) break;
    }

    return {
        ...(aggregate || {}),
        fallbackBatches: batches,
    };
}

/**
 * Reconcile the fallback KV index with file metadata in bounded pages.
 *
 * This is a Cron-only repair path. It adds files that reached KV while the
 * dedicated D1 index was enabled but never made it into the older base index.
 * A durable cursor lets large bindings finish over several scheduled runs.
 */
export async function reconcileIndexMetadata(context, options = {}) {
    const { env } = context;
    const indexDb = getIndexDb(env);
    const coverage = indexDb ? await getIndexCoverage(indexDb) : null;
    if (coverage?.mode === 'hybrid') {
        return {
            success: true,
            skipped: true,
            scanned: 0,
            added: 0,
            updated: 0,
            removed: 0,
            complete: true,
            reason: 'LEGACY_DATA_NOT_MIGRATED',
        };
    }
    if (coverage?.ready) {
        return reconcileDedicatedIndexMetadata(context, options);
    }

    const db = getDatabase(env);
    const maxPages = Number.isSafeInteger(Number(options.maxPages)) && Number(options.maxPages) > 0
        ? Math.min(Number(options.maxPages), 100)
        : DEFAULT_RECONCILE_PAGES;
    const pageSize = Number.isSafeInteger(Number(options.pageSize)) && Number(options.pageSize) > 0
        ? Math.min(Number(options.pageSize), KV_LIST_LIMIT)
        : KV_LIST_LIMIT;
    const restartIntervalMs = Number.isFinite(Number(options.restartIntervalMs)) &&
        Number(options.restartIntervalMs) > 0
        ? Number(options.restartIntervalMs)
        : 24 * 60 * 60 * 1000;
    const now = Date.now();

    let repairState = null;
    try {
        const rawState = await db.get(INDEX_REPAIR_KEY);
        repairState = rawState ? JSON.parse(rawState) : null;
    } catch {
        repairState = null;
    }
    const restart = Boolean(options.restart) ||
        !repairState ||
        (repairState.complete && now - (Number(repairState.completedAt) || 0) >= restartIntervalMs);
    if (repairState?.complete && !restart) {
        return {
            success: true,
            skipped: true,
            scanned: Math.max(0, Number(repairState.scanned) || 0),
            added: 0,
            cursor: null,
            complete: true,
        };
    }
    let cursor = restart ? null : repairState.cursor || null;
    let scanned = restart ? 0 : Math.max(0, Number(repairState.scanned) || 0);
    let added = restart ? 0 : Math.max(0, Number(repairState.added) || 0);
    const startedAt = restart ? now : Number(repairState.startedAt) || now;

    const currentIndex = await getIndex(context);
    if (!currentIndex.success) {
        return {
            success: false,
            scanned,
            added,
            cursor,
            complete: false,
            error: 'Failed to load the fallback index',
        };
    }

    const workingIndex = {
        ...currentIndex,
        files: currentIndex.files.slice(),
    };
    const existingIds = new Set(workingIndex.files.map(file => file.id));
    const addedFileIds = [];
    let pagesScanned = 0;
    let complete = false;
    let retriedFromStart = false;
    let listError = null;

    while (pagesScanned < maxPages) {
        let response;
        try {
            response = await db.list({
                limit: pageSize,
                ...(cursor ? { cursor } : {}),
            });
        } catch (error) {
            if (cursor && !retriedFromStart) {
                cursor = null;
                scanned = 0;
                added = 0;
                addedFileIds.length = 0;
                existingIds.clear();
                for (const file of currentIndex.files) existingIds.add(file.id);
                retriedFromStart = true;
                continue;
            }
            listError = error?.message || String(error);
            break;
        }
        if (!response || !Array.isArray(response.keys)) {
            listError = 'Invalid database listing';
            break;
        }

        pagesScanned++;
        scanned += response.keys.length;
        for (const item of response.keys) {
            if (item.name.startsWith('manage@') || item.name.startsWith('chunk_')) continue;
            if (!item.metadata || !item.metadata.TimeStamp) continue;
            if (existingIds.has(item.name)) continue;
            existingIds.add(item.name);
            workingIndex.files.push({
                id: item.name,
                metadata: cleanPersistedMetadata(item.metadata),
            });
            added++;
            addedFileIds.push(item.name);
        }

        cursor = response.cursor || null;
        if (response.list_complete !== false) {
            complete = true;
            break;
        }
        if (!cursor) {
            listError = 'Incomplete database listing';
            break;
        }
    }

    if (addedFileIds.length > 0) {
        workingIndex.files.sort((left, right) =>
            (right.metadata?.TimeStamp || 0) - (left.metadata?.TimeStamp || 0) ||
            left.id.localeCompare(right.id)
        );
        workingIndex.totalCount = workingIndex.files.length;
        workingIndex.lastUpdated = now;
    }

    const needsPersist = addedFileIds.length > 0 || currentIndex.ephemeral === true;
    if (needsPersist) {
        const saved = await saveChunkedIndex(context, workingIndex, {
            ...(currentIndex.ephemeral === true
                ? {}
                : { dirtyFileIds: addedFileIds }),
        });
        if (!saved) {
            return {
                success: false,
                scanned,
                added,
                cursor,
                complete,
                error: 'Failed to save reconciled fallback index',
            };
        }
    }

    const nextRepairState = {
        version: 1,
        startedAt,
        updatedAt: now,
        cursor: complete || listError ? null : cursor,
        scanned,
        added,
        complete,
        ...(complete ? { completedAt: now } : {}),
    };
    try {
        await db.put(INDEX_REPAIR_KEY, JSON.stringify(nextRepairState));
    } catch (error) {
        return {
            success: false,
            scanned,
            added,
            cursor,
            complete,
            error: error?.message || String(error),
        };
    }

    if (listError) {
        return {
            success: false,
            scanned,
            added,
            cursor,
            complete: false,
            error: listError,
        };
    }
    return {
        success: true,
        scanned,
        added,
        cursor: nextRepairState.cursor,
        complete,
    };
}

/**
 * Reconcile both directions in bounded passes:
 *
 * 1. KV metadata -> D1: insert missing rows and refresh stale search columns.
 * 2. D1 -> KV metadata: remove rows whose metadata key no longer exists.
 *
 * The first pass uses the KV list cursor. The second pass uses an `id` keyset
 * cursor and checks each candidate with a metadata read. Two durable cursors
 * let a large binding finish over several Cron runs without materializing the
 * library in one invocation. Only after both passes complete is the repair
 * marked complete and eligible for the daily restart interval.
 */
async function reconcileDedicatedIndexMetadata(context, options = {}) {
    const { env } = context;
    const indexDb = getIndexDb(env);
    const db = getDatabase(env);
    const maxPages = Number.isSafeInteger(Number(options.maxPages)) && Number(options.maxPages) > 0
        ? Math.min(Number(options.maxPages), 100)
        : DEFAULT_RECONCILE_PAGES;
    const pageSize = Number.isSafeInteger(Number(options.pageSize)) && Number(options.pageSize) > 0
        ? Math.min(Number(options.pageSize), KV_LIST_LIMIT)
        : KV_LIST_LIMIT;
    const restartIntervalMs = Number.isFinite(Number(options.restartIntervalMs)) &&
        Number(options.restartIntervalMs) > 0
        ? Number(options.restartIntervalMs)
        : 24 * 60 * 60 * 1000;
    const now = typeof options.now === 'function' ? options.now() : Date.now();

    let previousState = null;
    try {
        const rawState = await db.get(D1_INDEX_REPAIR_KEY);
        previousState = rawState ? JSON.parse(rawState) : null;
    } catch {
        previousState = null;
    }

    const previousVersion = Number(previousState?.version) || 1;
    const compatibleState = previousVersion === DEDICATED_RECONCILE_STATE_VERSION
        ? previousState
        : null;
    const completedRecently = compatibleState?.complete === true &&
        !options.restart &&
        now - (Number(compatibleState.completedAt) || 0) < restartIntervalMs;
    if (completedRecently) {
        return {
            success: true,
            skipped: true,
            scanned: Math.max(0, Number(compatibleState.scanned) || 0),
            indexScanned: Math.max(0, Number(compatibleState.indexScanned) || 0),
            added: Math.max(0, Number(compatibleState.added) || 0),
            updated: Math.max(0, Number(compatibleState.updated) || 0),
            removed: Math.max(0, Number(compatibleState.removed) || 0),
            cursor: null,
            complete: true,
            source: 'd1',
        };
    }

    // A version upgrade forces a new two-pass sweep. Reusing v1's single
    // metadata cursor would skip the newly introduced ghost audit.
    const restart = Boolean(options.restart) ||
        !compatibleState ||
        (compatibleState.complete &&
            now - (Number(compatibleState.completedAt) || 0) >= restartIntervalMs);
    let kvCursor = restart ? null : compatibleState?.kvCursor || null;
    let ghostCursor = restart ? null : compatibleState?.ghostCursor || null;
    let metadataComplete = restart ? false : compatibleState?.metadataComplete === true;
    let scanned = restart ? 0 : Math.max(0, Number(compatibleState?.scanned) || 0);
    let indexScanned = restart
        ? 0
        : Math.max(0, Number(compatibleState?.indexScanned) || 0);
    let added = restart ? 0 : Math.max(0, Number(compatibleState?.added) || 0);
    let updated = restart ? 0 : Math.max(0, Number(compatibleState?.updated) || 0);
    let removed = restart ? 0 : Math.max(0, Number(compatibleState?.removed) || 0);
    const startedAt = restart
        ? now
        : Number(compatibleState?.startedAt) || now;
    let pagesScanned = 0;
    let ghostPagesScanned = 0;
    let complete = false;

    try {
        while (!metadataComplete && pagesScanned < maxPages) {
            const mutationRevision = await getIndexMutationRevision(indexDb);
            const response = await db.list({
                limit: pageSize,
                ...(kvCursor ? { cursor: kvCursor } : {}),
            });
            if (!response || !Array.isArray(response.keys)) {
                throw new Error('Invalid metadata listing');
            }

            pagesScanned++;
            scanned += response.keys.length;
            const entries = response.keys
                .filter(item =>
                    typeof item?.name === 'string' &&
                    !item.name.startsWith('manage@') &&
                    !item.name.startsWith('chunk_') &&
                    item.metadata &&
                    typeof item.metadata === 'object' &&
                    item.metadata.TimeStamp
                )
                .map(item => ({
                    id: item.name,
                    metadata: cleanPersistedMetadata(item.metadata),
                }));

            const existingRows = await getExistingIndexRows(
                indexDb,
                entries.map(entry => entry.id),
            );
            const candidates = entries.filter(entry => {
                const current = existingRows.get(entry.id);
                return !current || !indexRowsMatchMetadata(current, entry.id, entry.metadata);
            });
            if (candidates.length > 0) {
                const result = await reconcileDedicatedEntries(
                    db,
                    indexDb,
                    candidates,
                    existingRows,
                    mutationRevision,
                );
                added += result.added;
                updated += result.updated;
                removed += result.removed;
            }
            await assertIndexMutationRevision(indexDb, mutationRevision);

            const nextCursor = response.cursor || null;
            if (response.list_complete !== false) {
                kvCursor = null;
                metadataComplete = true;
                break;
            }
            if (!nextCursor || nextCursor === kvCursor) {
                throw new Error('Incomplete metadata listing');
            }
            kvCursor = nextCursor;
        }

        while (metadataComplete && ghostPagesScanned < maxPages) {
            const mutationRevision = await getIndexMutationRevision(indexDb);
            const query = ghostCursor
                ? `
                    SELECT id
                    FROM file_index
                    WHERE id > ?
                    ORDER BY id
                    LIMIT ?
                `
                : `
                    SELECT id
                    FROM file_index
                    ORDER BY id
                    LIMIT ?
                `;
            const limit = pageSize + 1;
            const statement = ghostCursor
                ? indexDb.prepare(query).bind(ghostCursor, limit)
                : indexDb.prepare(query).bind(limit);
            const response = await statement.all();
            const rows = (response?.results || [])
                .filter(row => typeof row?.id === 'string' && row.id);
            const pageRows = rows.slice(0, pageSize);
            const hasMore = rows.length > pageSize;
            ghostPagesScanned++;
            indexScanned += pageRows.length;

            if (pageRows.length > 0) {
                const missingIds = await findMetadataMissingIds(
                    db,
                    pageRows.map(row => row.id),
                );
                if (missingIds.length > 0) {
                    await removeIndexRows(indexDb, missingIds, mutationRevision);
                    removed += missingIds.length;
                }
            }
            await assertIndexMutationRevision(indexDb, mutationRevision);
            if (pageRows.length > 0) ghostCursor = pageRows[pageRows.length - 1].id;

            if (!hasMore) {
                ghostCursor = null;
                complete = true;
                break;
            }
        }

        const nextState = {
            version: DEDICATED_RECONCILE_STATE_VERSION,
            startedAt,
            updatedAt: now,
            kvCursor: metadataComplete ? null : kvCursor,
            ghostCursor: complete ? null : ghostCursor,
            metadataComplete,
            scanned,
            indexScanned,
            added,
            updated,
            removed,
            complete,
            ...(complete ? { completedAt: now } : {}),
        };
        await db.put(D1_INDEX_REPAIR_KEY, JSON.stringify(nextState));
        return {
            success: true,
            skipped: false,
            scanned,
            indexScanned,
            added,
            updated,
            removed,
            cursor: nextState.kvCursor || nextState.ghostCursor,
            kvCursor: nextState.kvCursor,
            ghostCursor: nextState.ghostCursor,
            complete,
            source: 'd1',
        };
    } catch (error) {
        return {
            success: false,
            skipped: false,
            scanned,
            indexScanned,
            added,
            updated,
            removed,
            cursor: metadataComplete ? ghostCursor : kvCursor,
            kvCursor,
            ghostCursor,
            complete: false,
            source: 'd1',
            error: error?.message || String(error),
        };
    }
}

async function reconcileDedicatedEntries(db, indexDb, entries, existingRows, mutationRevision) {
    const confirmed = await confirmMetadataStillExists(db, entries);
    const confirmedById = new Map(confirmed.map(entry => [entry.id, entry]));
    const vanishedExistingIds = entries
        .filter(entry => existingRows.has(entry.id) && !confirmedById.has(entry.id))
        .map(entry => entry.id);
    if (vanishedExistingIds.length > 0) {
        await removeIndexRows(indexDb, vanishedExistingIds, mutationRevision);
    }

    let currentRows = await getExistingIndexRows(
        indexDb,
        confirmed.map(entry => entry.id),
    );
    let pending = confirmed.filter(entry => {
        const current = currentRows.get(entry.id);
        return !current || !indexRowsMatchMetadata(current, entry.id, entry.metadata);
    });
    const pendingIds = new Set(pending.map(entry => entry.id));
    await putIndexRows(indexDb, pending, { mutationRevision });

    let removed = vanishedExistingIds.length;
    for (let attempt = 0; attempt <= DEDICATED_RECONCILE_WRITE_ATTEMPTS; attempt++) {
        if (pending.length === 0) break;
        const latest = await confirmMetadataStillExists(db, pending);
        const latestById = new Map(latest.map(entry => [entry.id, entry]));
        const vanishedAfterWrite = pending
            .filter(entry => !latestById.has(entry.id))
            .map(entry => entry.id);
        if (vanishedAfterWrite.length > 0) {
            await removeIndexRows(indexDb, vanishedAfterWrite, mutationRevision);
            removed += vanishedAfterWrite.length;
            for (const fileId of vanishedAfterWrite) pendingIds.delete(fileId);
        }

        currentRows = await getExistingIndexRows(
            indexDb,
            latest.map(entry => entry.id),
        );
        pending = latest.filter(entry => {
            const current = currentRows.get(entry.id);
            return !current || !indexRowsMatchMetadata(current, entry.id, entry.metadata);
        });
        if (pending.length > 0 && attempt < DEDICATED_RECONCILE_WRITE_ATTEMPTS) {
            await putIndexRows(indexDb, pending, { mutationRevision });
        }
    }

    if (pending.length > 0) {
        throw new Error('Metadata kept changing while the D1 index was reconciled');
    }

    let added = 0;
    let updated = 0;
    for (const entry of confirmed) {
        if (!pendingIds.has(entry.id)) continue;
        const before = existingRows.get(entry.id);
        if (!before) {
            added++;
        } else if (!indexRowsMatchMetadata(before, entry.id, entry.metadata)) {
            updated++;
        }
    }
    return {
        added,
        updated,
        removed,
    };
}

async function confirmMetadataStillExists(db, entries) {
    const records = await db.getManyWithMetadata(entries.map(entry => entry.id));
    return entries.flatMap(entry => {
        const metadata = records.get(entry.id)?.metadata;
        return metadata && typeof metadata === 'object' && metadata.TimeStamp
            ? [{ id: entry.id, metadata: cleanPersistedMetadata(metadata) }]
            : [];
    });
}

async function findMetadataMissingIds(db, fileIds) {
    const present = await confirmMetadataStillExists(
        db,
        fileIds.map(id => ({ id })),
    );
    const presentIds = new Set(present.map(entry => entry.id));
    return fileIds.filter(id => !presentIds.has(id));
}

async function removeIndexRows(indexDb, fileIds, mutationRevision) {
    // A batch_remove expands to one DELETE per ID. Keep each D1 batch within
    // the 100-statement limit while preserving idempotent replay semantics.
    for (let offset = 0; offset < fileIds.length; offset += INDEX_WRITE_BATCH_SIZE) {
        await indexDb.batch(fileIds.slice(offset, offset + INDEX_WRITE_BATCH_SIZE)
            .map(fileId => prepareIndexDelete(indexDb, fileId, { mutationRevision })));
    }
    await assertIndexMutationRevision(indexDb, mutationRevision);
}

async function getExistingIndexRows(indexDb, fileIds) {
    const existing = new Map();
    const statements = [];
    for (let offset = 0; offset < fileIds.length; offset += INDEX_WRITE_BATCH_SIZE) {
        const chunk = fileIds.slice(offset, offset + INDEX_WRITE_BATCH_SIZE);
        if (chunk.length === 0) continue;
        const placeholders = chunk.map(() => '?').join(',');
        statements.push(indexDb.prepare(`
            SELECT ${INDEX_FILE_COLUMNS.join(',')}
            FROM file_index
            WHERE id IN (${placeholders})
        `).bind(...chunk));
    }
    for (let offset = 0; offset < statements.length; offset += INDEX_WRITE_BATCH_SIZE) {
        const batch = statements.slice(offset, offset + INDEX_WRITE_BATCH_SIZE);
        const results = batch.length > 1 && typeof indexDb.batch === 'function'
            ? await indexDb.batch(batch)
            : await Promise.all(batch.map(statement => statement.all()));
        for (const result of results) {
            for (const row of result?.results || []) {
                if (row?.id) existing.set(row.id, row);
            }
        }
    }
    return existing;
}

function indexRowsMatchMetadata(row, fileId, metadata) {
    const expected = extractIndexRow(fileId, metadata || {});
    for (const column of INDEX_FILE_COLUMNS) {
        const actualValue = row?.[column];
        const expectedValue = expected[column];
        if (column === 'file_size_mb') {
            if ((Number(actualValue) || 0) !== (Number(expectedValue) || 0)) return false;
        } else if (column === 'width' || column === 'height') {
            if ((actualValue ?? null) !== (expectedValue ?? null)) return false;
        } else if (column === 'size_bytes' || column === 'is_chunked' || column === 'ts') {
            if ((Number(actualValue) || 0) !== (Number(expectedValue) || 0)) return false;
        } else if (String(actualValue ?? '') !== String(expectedValue ?? '')) {
            return false;
        }
    }
    return true;
}

/**
 * 读取文件索引，支持搜索和分页
 * @param {Object} context - 上下文对象
 * @param {Object} options - 查询选项
 * @param {string} options.search - 搜索关键字
 * @param {string} options.directory - 目录过滤
 * @param {number} options.start - 起始位置
 * @param {number} options.count - 返回数量，-1 表示返回所有
 * @param {Array<string>|string} options.channel - 渠道过滤（支持数组多选）
 * @param {Array<string>|string} options.listType - 列表类型过滤（支持数组多选）
 * @param {Array<string>|string} options.accessStatus - 访问状态筛选（支持数组多选）：'normal'=正常, 'blocked'=已屏蔽
 * @param {Array<string>|string} options.label - 审查结果筛选（支持数组多选）
 * @param {Array<string>|string} options.fileType - 文件类型筛选（支持数组多选）
 * @param {Array<string>|string} options.channelName - 渠道名称筛选（支持数组多选）
 * @param {Array<string>} options.includeTags - 必须包含的标签数组
 * @param {Array<string>} options.excludeTags - 必须排除的标签数组
 * @param {boolean} options.countOnly - 仅返回总数
 * @param {boolean} options.includeSubdirFiles - 是否包含子目录下的文件
 * @param {boolean} options.requireFullMetadata - 从元数据存储补齐 SQL 查询返回的文件
 * @param {boolean} options.requireDedicatedIndex - 用于清空等操作，专用 D1 读取失败时拒绝 KV 回退
 */
export async function readIndex(context, options = {}) {
    try {
        const sqlResult = await sqlIndexQuery.queryIndex(context, {
            ...options,
            requireFullMetadata: false,
        });
        if (sqlResult !== null && sqlResult !== undefined) {
            if (options.requireFullMetadata && sqlResult.files?.length) {
                // The KV bucket snapshot is no longer maintained after D1
                // takes over. Keep its current IDs and hydrate only the SQL
                // result, so chat/provider-specific views cannot miss uploads
                // by accidentally falling back to that older snapshot.
                const db = getDatabase(context.env);
                const records = await db.getManyWithMetadata(sqlResult.files.map(file => file.id));
                const files = sqlResult.files.flatMap(file => {
                    const record = records.get(file.id);
                    if (!record || (record.value == null && !record.metadata)) return [];
                    const { indexMetadataOnly, ...fullFile } = file;
                    return [{
                        ...fullFile,
                        metadata: record.metadata || file.metadata,
                    }];
                });
                return { ...sqlResult, files, returnedCount: files.length };
            }
            return sqlResult;
        }
        if (options.requireDedicatedIndex) {
            throw new Error('Dedicated index query did not return a complete result');
        }

        const index = await readLegacyIndex(context);
        if (!index.success) {
            throw new Error('Failed to get index');
        }
        return filterIndexFiles(index.files, options, index.lastUpdated);

    } catch (error) {
        console.error('Error reading index:', error);
        return {
            files: [],
            directories: [],
            totalCount: 0,
            indexLastUpdated: Date.now(),
            returnedCount: 0,
            success: false,
            error: error?.message || String(error),
            errorCode: error?.code,
        };
    }
}

export async function getDirectoryTree(context) {
    const sqlTree = await sqlIndexQuery.queryDirectoryTree(context);
    if (sqlTree !== null && sqlTree !== undefined) {
        return sqlTree;
    }

    const result = await readIndex(context, {
        count: -1,
        includeSubdirFiles: true
    });

    if (!result.success || !Array.isArray(result.files)) {
        if (String(result.errorCode || '').startsWith('HYBRID_')) {
            const error = new Error(result.error || 'Complete hybrid directory index is unavailable');
            error.code = result.errorCode;
            throw error;
        }
        return [];
    }

    const directorySet = new Set();

    result.files.forEach(file => {
        const rawDir = file?.metadata?.Directory || extractDirectory(file.id);
        const normalizedDir = normalizeDirectoryPath(rawDir);

        if (!normalizedDir) {
            return;
        }

        const segments = normalizedDir.split('/').filter(Boolean);
        let currentPath = '';

        segments.forEach(segment => {
            currentPath = currentPath ? `${currentPath}/${segment}` : segment;
            directorySet.add(currentPath);
        });
    });

    if (directorySet.size === 0) {
        return [];
    }

    const treeNodeMap = new Map();
    const sortedDirectories = Array.from(directorySet).sort((a, b) => {
        const depthDiff = getDirectoryDepth(a) - getDirectoryDepth(b);
        return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
    });

    sortedDirectories.forEach(dirPath => {
        const name = getDirectoryName(dirPath);
        const value = `${dirPath}/`;
        treeNodeMap.set(dirPath, {
            name,
            title: name,
            label: name,
            key: value,
            value,
            path: value,
            children: []
        });
    });

    const rootNodes = [];

    sortedDirectories.forEach(dirPath => {
        const node = treeNodeMap.get(dirPath);
        const parentPath = getParentDirectoryPath(dirPath);

        if (parentPath && treeNodeMap.has(parentPath)) {
            treeNodeMap.get(parentPath).children.push(node);
        } else {
            rootNodes.push(node);
        }
    });

    sortDirectoryTree(rootNodes);
    return rootNodes;
}

/**
 * 重建索引（从数据库中的所有文件重新构建索引）
 * @param {Object} context - 上下文对象
 * @param {Function} progressCallback - 进度回调函数
 */
export async function rebuildIndex(context, progressCallback = null, options = {}) {
    context = { ...context, env: withD1QueryBudget(context.env) };
    const { env, waitUntil } = context;
    const db = getDatabase(env);
    const indexDb = getIndexDb(env);

    try {
        console.log('Starting index rebuild...');

        if (indexDb && (await getIndexCoverage(indexDb)).mode === 'hybrid') {
            throw new Error('Full rebuild is disabled in hybrid mode to keep existing KV data unmigrated');
        }

        if (indexDb && !options.kvOnly) {
            const result = await advanceWorkerIndexRebuild(context);
            progressCallback?.(result.processedCount);
            return finishWorkerIndexRebuild(context, indexDb, result);
        }
        if (indexDb && options.kvOnly) {
            if (isWorkerIndexRebuildPending(await getWorkerIndexRebuildState(indexDb))) {
                throw new Error('Finish the dedicated index rebuild before rebuilding the KV fallback');
            }
            if (!(await markIndexNotReady(indexDb))) {
                throw new Error('Failed to pause the dedicated index before rebuilding the KV fallback');
            }
        }
        
        let cursor = null;
        let processedCount = 0;
        const newIndex = {
            files: [],
            lastUpdated: Date.now(),
            totalCount: 0,
            lastOperationId: null
        };

        // 分批读取所有文件
        while (true) {
            const response = await db.list({
                limit: KV_LIST_LIMIT,
                cursor: cursor
            });

            cursor = response.cursor;

            for (const item of response.keys) {
                // 跳过管理相关的键
                if (item.name.startsWith('manage@') || item.name.startsWith('chunk_')) {
                    continue;
                }

                // 跳过没有元数据的文件
                if (!item.metadata || !item.metadata.TimeStamp) {
                    continue;
                }

                // 构建文件索引项
                const fileItem = {
                    id: item.name,
                    metadata: item.metadata || {}
                };

                newIndex.files.push(fileItem);
                processedCount++;

                // 报告进度
                if (progressCallback && processedCount % 100 === 0) {
                    progressCallback(processedCount);
                }
            }

            if (!cursor) break;
            
            // 添加协作点
            await new Promise(resolve => setTimeout(resolve, 10));
        }

        // 按时间戳倒序排序
        newIndex.files.sort((a, b) =>
            (b.metadata.TimeStamp || 0) - (a.metadata.TimeStamp || 0) ||
            a.id.localeCompare(b.id)
        );

        newIndex.totalCount = newIndex.files.length;

        // 保存新索引（使用分块格式）
        const saveSuccess = await saveChunkedIndex(context, newIndex);
        if (!saveSuccess) {
            console.error('Failed to save chunked index during rebuild');
            return {
                success: false,
                error: 'Failed to save rebuilt index'
            };
        }

        // 清除旧的操作记录和多余索引
        waitUntil?.(clearChunkedIndex(context, true));

        console.log(`Index rebuild completed. Processed ${processedCount} files, indexed ${newIndex.totalCount} files.`);
        return {
            success: true,
            processedCount,
            indexedCount: newIndex.totalCount,
            pendingDrainDeferred: false,
            d1QueryBudget: getD1QueryBudget(env)?.snapshot(),
        };
        
    } catch (error) {
        console.error('Error rebuilding index:', error);
        return {
            success: false,
            error: error.message
        };
    }
}

async function finishWorkerIndexRebuild(context, indexDb, result) {
    if (!result?.success || result.rebuildPending) return result;
    let pendingDrain;
    try {
        pendingDrain = await drainPendingAfterRebuild(context, indexDb);
    } catch (error) {
        pendingDrain = { success: false, error: error?.message || String(error) };
    }
    if (!pendingDrain.success) {
        // The replacement and its completed checkpoint are already committed.
        // Closing it here would strand a complete job in ready=0, where normal
        // maintenance cannot replay its remaining journals into D1.
        console.warn('Published index rebuild deferred journal drain:', pendingDrain.error);
    }
    const deferred = Boolean(pendingDrain.deferred || !pendingDrain.success || pendingDrain.cleanupFailures);
    return {
        ...result,
        success: true,
        pendingDrainDeferred: deferred,
        pendingDrainComplete: !deferred,
        pendingDrainError: pendingDrain.error,
        d1QueryBudget: getD1QueryBudget(context.env)?.snapshot(),
    };
}

/**
 * 获取索引信息
 * @param {Object} context - 上下文对象
 */
async function drainPendingAfterRebuild(context, indexDb) {
    let processed = 0;
    const cleanupFailures = [];

    for (let round = 0; round < REBUILD_PENDING_DRAIN_MAX_ROUNDS; round++) {
        const budget = getD1QueryBudget(context.env);
        if (budget && budget.remaining < 15) {
            // The complete replacement was already published. Leave its
            // ready state intact and let later Cron invocations finish the
            // receipted journals instead of starting an over-budget pass.
            return { success: true, processed, deferred: true };
        }
        const result = await flushPendingOperations(context, {
            limit: REBUILD_PENDING_DRAIN_LIMIT,
            includeLegacyOperations: true,
            legacyLimit: REBUILD_PENDING_DRAIN_LIMIT,
        });
        if (isD1QueryBudgetError(result.error) ||
            (result.skipped && budget?.remaining === 0)) {
            return { success: true, processed, deferred: true };
        }
        if (!result.success || result.skipped) {
            return {
                success: false,
                processed,
                error: result.error || 'Dedicated index is not ready while draining pending operations',
            };
        }

        processed += Number(result.processed) || 0;
        if (Array.isArray(result.cleanupFailures)) {
            cleanupFailures.push(...result.cleanupFailures);
        }

        const hasMore = Number(result.remaining) > 0 || result.legacyHasMore || result.deferredParts;
        if (!hasMore) {
            if (cleanupFailures.length > 0) {
                console.warn(
                    `Rebuild flush committed D1 rows but left ${cleanupFailures.length} journal cleanup item(s):`,
                    cleanupFailures,
                );
            }
            return {
                success: true,
                processed,
                cleanupFailures: cleanupFailures.length,
            };
        }
    }

    // A very large burst can exceed this one-time drain allowance. D1 is
    // internally consistent, and the hourly receipt-backed scan finishes the
    // remaining journals without rewriting the whole index.
    return {
        success: await isIndexReady(indexDb),
        processed,
        deferred: true,
        error: 'Pending index drain exceeded the rebuild bound',
    };
}

export async function getIndexInfo(context) {
    try {
        if (typeof sqlIndexQuery.queryIndexInfo === 'function') {
            const sqlInfo = await sqlIndexQuery.queryIndexInfo(context);
            if (sqlInfo !== null && sqlInfo !== undefined) {
                return sqlInfo;
            }
        }

        const result = await readIndex(context, { count: -1, includeSubdirFiles: true });
        const index = {
            ...result,
            totalCount: result.totalCount,
            lastUpdated: result.indexLastUpdated,
        };

        // 检查索引是否成功获取
        if (index.success === false) {
            return {
                success: false,
                error: 'Failed to retrieve index',
                message: 'Index is not available or corrupted'
            }
        }

        // 统计各渠道文件数量
        const channelStats = {};
        const directoryStats = {};
        const typeStats = {};
        
        index.files.forEach(file => {
            // 渠道统计
            let channel = file.metadata.Channel || 'Telegraph';
            if (channel === 'TelegramNew') {
                channel = 'Telegram';
            }
            channelStats[channel] = (channelStats[channel] || 0) + 1;

            // 目录统计
            const dir = file.metadata.Directory || extractDirectory(file.id) || '/';
            directoryStats[dir] = (directoryStats[dir] || 0) + 1;
            
            // 类型统计
            let listType = file.metadata.ListType || 'None';
            const label = file.metadata.Label || 'None';
            if (listType !== 'White' && label === 'adult') {
                listType = 'Block';
            }
            typeStats[listType] = (typeStats[listType] || 0) + 1;
        });

        return {
            success: true,
            totalFiles: index.totalCount,
            lastUpdated: index.lastUpdated,
            channelStats,
            directoryStats,
            typeStats,
            oldestFile: index.files[index.files.length - 1],
            newestFile: index.files[0]
        };
    } catch (error) {
        console.error('Error getting index info:', error);
        return null;
    }
}

/**
 * 获取完整索引容量元数据。
 * 完整模式读取小聚合；混合模式合并旧 KV 基线与 D1 聚合，不加载全部新文件行。
 * @param {Object} context - 上下文对象
 * @returns {Object} 索引元数据，包含 totalCount, totalSizeMB, channelStats 等
 */
export async function getIndexMeta(context) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        const indexDb = getIndexDb(env);
        if (indexDb) {
            const coverage = await getIndexCoverage(indexDb);
            if (coverage.mode === 'hybrid') {
                return await queryHybridMeta(context, { getCoverage: async () => coverage });
            }
        }

        const sqlMeta = await getSqlIndexMeta(context);
        if (sqlMeta !== null && sqlMeta !== undefined) {
            return sqlMeta;
        }

        const metadataStr = await db.get(INDEX_META_KEY);
        if (!metadataStr) {
            return {
                success: false,
                totalCount: 0,
                totalSizeMB: 0,
                channelStats: {}
            };
        }

        const metadata = JSON.parse(metadataStr);
        return {
            success: true,
            totalCount: metadata.totalCount || 0,
            totalSizeMB: metadata.totalSizeMB || 0,
            channelStats: metadata.channelStats || {},
            lastUpdated: metadata.lastUpdated
        };
    } catch (error) {
        console.error('Error getting index meta:', error);
        return {
            success: false,
            totalCount: 0,
            totalSizeMB: 0,
            channelStats: {},
            error: error?.message || String(error),
            errorCode: error?.code,
        };
    }
}

/* ============= 原子操作相关函数 ============= */

/**
 * 记录原子操作
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {string} type - 操作类型
 * @param {Object} data - 操作数据
 */
async function recordOperation(context, type, data) {
    const { env } = context;
    const operation = createIndexOperation(type, data);
    const operationParts = splitIndexOperationForD1(operation);
    const indexDb = getIndexDb(env);
    let coverage = null;
    if (indexDb) {
        try {
            coverage = await getIndexCoverage(indexDb);
        } catch (error) {
            console.warn(`D1 index state unavailable, retaining an operation journal: ${error?.message || error}`);
        }
    }

    if (coverage?.ready) {
        try {
            for (const part of operationParts) {
                await applyIndexOperationsWithReceipts(indexDb, [part], { coverage });
            }
            if (coverage.mode !== 'hybrid') invalidateIndexMemoryCache(env);

            // Rebuild or migration can flip ready=0 after the first check but
            // before the DML lands. Persist a recovery journal for that rare
            // window so a snapshot replacement cannot erase the row.
            if (await isIndexReady(indexDb)) {
                return operation.id;
            }
            console.warn('Dedicated index paused during mutation; persisting recovery journal');
        } catch (error) {
            console.warn(`D1 index operation failed, queueing for retry: ${error?.message || error}`);
        }
    }

    const pendingResult = await appendPendingOperations(context, operationParts);
    if (!pendingResult.success) {
        throw new Error(pendingResult.error || 'Failed to append pending index operation');
    }

    if (coverage?.mode !== 'hybrid') invalidateIndexMemoryCache(env);

    // Close the inverse migration race: the worker can observe ready=0,
    // persist its journal, and then the migration publishes ready=1. Apply the
    // operation immediately instead of waiting for the next legacy scan.
    if (indexDb) {
        try {
            const latestCoverage = await getIndexCoverage(indexDb);
            if (latestCoverage.ready) {
                for (const part of operationParts) {
                    // This operation already has a durable KV journal. Commit
                    // its receipt with the DML so a later direct delete/move
                    // cannot be undone when that journal is scanned again.
                    await applyIndexOperationsWithReceipts(indexDb, [part], { coverage: latestCoverage });
                }
            }
        } catch (error) {
            console.warn(`Journaled index operation could not be published immediately: ${error?.message || error}`);
        }
    }

    return operation.id;
}

/**
 * 应用添加操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyAddOperation(index, data) {
    const { fileId, metadata } = data;
    
    // 检查文件是否已存在
    const existingIndex = index.files.findIndex(file => file.id === fileId);
    
    const fileItem = {
        id: fileId,
        metadata: cleanPersistedMetadata(metadata) || {}
    };
    
    if (existingIndex !== -1) {
        // 更新现有文件
        index.files[existingIndex] = fileItem;
        return { added: false, updated: true };
    } else {
        // 添加新文件
        insertFileInOrder(index.files, fileItem);
        return { added: true, updated: false };
    }
}

/**
 * 应用删除操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyRemoveOperation(index, data) {
    const { fileId } = data;
    const initialLength = index.files.length;
    index.files = index.files.filter(file => file.id !== fileId);
    return index.files.length < initialLength;
}

/**
 * 应用移动操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyMoveOperation(index, data) {
    const { originalFileId, newFileId, metadata } = data;
    
    const originalIndex = index.files.findIndex(file => file.id === originalFileId);
    if (originalIndex === -1) {
        return false; // 原文件不存在
    }
    
    // 更新文件ID和元数据
    index.files[originalIndex] = {
        id: newFileId,
        metadata: cleanPersistedMetadata(metadata) || index.files[originalIndex].metadata
    };
    
    return true;
}

/**
 * 应用批量添加操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyBatchAddOperation(index, data) {
    const { files, options } = data;
    const { skipExisting = false } = options || {};

    let addedCount = 0;
    let updatedCount = 0;

    // 创建现有文件 ID 的映射以提高查找效率
    const existingFilesMap = new Map();
    index.files.forEach((file, idx) => {
        existingFilesMap.set(file.id, idx);
    });

    // 分离更新和新增操作，将新增文件收集后批量处理，避免 O(n²) 复杂度
    const filesToAdd = [];

    for (const fileData of files) {
        const { fileId, metadata } = fileData;
        const fileItem = {
            id: fileId,
            metadata: cleanPersistedMetadata(metadata) || {}
        };

        const existingIndex = existingFilesMap.get(fileId);

        if (existingIndex !== undefined) {
            if (!skipExisting) {
                // 直接更新现有文件，不需要重建 Map
                index.files[existingIndex] = fileItem;
                updatedCount++;
            }
        } else {
            // 收集新增文件，延迟插入
            filesToAdd.push(fileItem);
        }
    }

    // 批量插入新文件：排序后与现有有序数组单次归并，避免逐条 splice 的 O(k·n)
    if (filesToAdd.length > 0) {
        // 与 insertFileInOrder 一致：按时间戳降序，时间戳相同时新文件排在前面
        filesToAdd.sort((a, b) => (b.metadata.TimeStamp || 0) - (a.metadata.TimeStamp || 0));
        const existing = index.files;
        const merged = new Array(existing.length + filesToAdd.length);
        let i = 0, j = 0, k = 0;
        while (i < existing.length && j < filesToAdd.length) {
            const existingTs = existing[i].metadata.TimeStamp || 0;
            const newTs = filesToAdd[j].metadata.TimeStamp || 0;
            merged[k++] = newTs >= existingTs ? filesToAdd[j++] : existing[i++];
        }
        while (i < existing.length) merged[k++] = existing[i++];
        while (j < filesToAdd.length) merged[k++] = filesToAdd[j++];
        index.files = merged;
        addedCount = filesToAdd.length;
    }

    return { addedCount, updatedCount };
}

/**
 * 应用批量删除操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyBatchRemoveOperation(index, data) {
    const { fileIds } = data;
    const fileIdSet = new Set(fileIds);
    const initialLength = index.files.length;
    
    index.files = index.files.filter(file => !fileIdSet.has(file.id));
    
    return initialLength - index.files.length;
}

/**
 * 应用批量移动操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyBatchMoveOperation(index, data) {
    const { operations } = data;
    let movedCount = 0;
    
    // 创建现有文件ID的映射以提高查找效率
    const existingFilesMap = new Map();
    index.files.forEach((file, idx) => {
        existingFilesMap.set(file.id, idx);
    });
    
    for (const operation of operations) {
        const { originalFileId, newFileId, metadata } = operation;
        
        const originalIndex = existingFilesMap.get(originalFileId);
        if (originalIndex !== undefined) {
            // 更新映射
            existingFilesMap.delete(originalFileId);
            existingFilesMap.set(newFileId, originalIndex);
            
            // 更新文件信息
            index.files[originalIndex] = {
                id: newFileId,
                metadata: cleanPersistedMetadata(metadata) || index.files[originalIndex].metadata
            };
            
            movedCount++;
        }
    }
    
    return movedCount;
}

function applyIndexOperationToMemory(index, type, data) {
    switch (type) {
        case 'add':
            return applyAddOperation(index, data);
        case 'remove':
            return applyRemoveOperation(index, data);
        case 'move':
            return applyMoveOperation(index, data);
        case 'batch_add':
            return applyBatchAddOperation(index, data);
        case 'batch_remove':
            return applyBatchRemoveOperation(index, data);
        case 'batch_move':
            return applyBatchMoveOperation(index, data);
        default:
            console.warn(`Unknown pending operation type: ${String(type)}`);
            return null;
    }
}

/**
 * 并发清理指定的原子操作记录
 * @param {Object} context - 上下文对象
 * @param {Array} operationIds - 要清理的操作ID数组
 * @param {number} concurrency - 并发数量，默认为10
 */
async function cleanupOperations(context, operationIds, concurrency = 10) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        console.log(`Cleaning up ${operationIds.length} processed operations with concurrency ${concurrency}...`);
        
        let deletedCount = 0;
        let errorCount = 0;
        
        // 创建删除任务数组
        const deleteTasks = operationIds.map(operationId => {
            const operationKey = LEGACY_OPERATION_KEY_PREFIX + operationId;
            return async () => {
                try {
                    await db.delete(operationKey);
                    deletedCount++;
                } catch (error) {
                    console.error(`Error deleting operation ${operationId}:`, error);
                    errorCount++;
                }
            };
        });
        
        // 使用并发控制执行删除操作
        await promiseLimit(deleteTasks, concurrency);

        console.log(`Successfully cleaned up ${deletedCount} operations, ${errorCount} operations failed.`);
        return {
            success: errorCount === 0,
            deletedCount: deletedCount,
            errorCount: errorCount,
        };

    } catch (error) {
        console.error('Error cleaning up operations:', error);
    }
}

/**
 * 删除一页 legacy 原子操作记录。
 *
 * Workers 免费额度按 Worker 请求和 KV 删除分别计费，因此这里不再通过
 * fetch() 递归请求当前 API。每次调用最多删除 OPERATION_CLEANUP_BATCH 个
 * key；失败或仍有剩余时可以安全地再次调用。immutable journal 的常规消费
 * 由 Cron 的 flushPendingOperations 完成，此函数只负责显式清理 legacy key。
 *
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @returns {Object} 删除结果 { success, deletedCount, errorCount, scannedCount, hasMore }
 */
export async function deleteAllOperations(context) {
    context = { ...context, env: withD1QueryBudget(context.env) };
    const { env } = context;
    const db = getDatabase(env);
    
    try {
        console.log('Starting a bounded legacy operation cleanup...');
        const indexDb = getIndexDb(env);
        const coverage = indexDb ? await getIndexCoverage(indexDb) : null;
        if (coverage?.mode === 'hybrid') {
            if (!coverage.ready) {
                return {
                    success: false,
                    deletedCount: 0,
                    errorCount: 0,
                    hasMore: true,
                    reason: 'HYBRID_INDEX_PAUSED',
                    error: 'Retain operation journals until the hybrid index is ready',
                };
            }
            // Hybrid has no full metadata reconciliation. Never discard an
            // uncommitted journal: the bounded replay confirms receipts
            // before cleaning keys, including historical parent/child parts.
            const result = await flushPendingOperations(context, {
                limit: OPERATION_CLEANUP_BATCH,
                includeLegacyOperations: true,
                legacyLimit: OPERATION_CLEANUP_BATCH,
            });
            return {
                ...result,
                deletedCount: Math.max(0,
                    (Number(result.processed) || 0) - (result.cleanupFailures?.length || 0)),
                errorCount: result.cleanupFailures?.length || 0,
                hasMore: Boolean(!result.success || result.skipped || Number(result.remaining) > 0 || result.legacyHasMore || result.deferredParts),
                source: 'hybrid',
            };
        }
        if (indexDb && isWorkerIndexRebuildPending(await getWorkerIndexRebuildState(indexDb))) {
            throw new Error('Retain operation journals until the dedicated index rebuild completes');
        }
        
        const operationIds = [];
        let cursor = null;
        let hasMore = false;
        
        // Stop after one bounded page rather than issuing a recursive Worker
        // request. Deleting while a cursor page is still being read can move
        // keys out from under that cursor, so collect first and delete after.
        while (operationIds.length < OPERATION_CLEANUP_BATCH) {
            const pageLimit = Math.min(
                KV_LIST_LIMIT,
                OPERATION_CLEANUP_BATCH - operationIds.length
            );
            const response = await db.list({
                prefix: LEGACY_OPERATION_KEY_PREFIX,
                limit: pageLimit,
                ...(cursor ? { cursor } : {})
            });

            if (!response || !Array.isArray(response.keys)) {
                throw new Error('Invalid operation journal listing');
            }
            for (const item of response.keys.slice(0, pageLimit)) {
                operationIds.push(
                    item.name.substring(LEGACY_OPERATION_KEY_PREFIX.length)
                );
            }

            cursor = response.cursor || null;
            if (response.list_complete === false && !cursor) {
                throw new Error('Incomplete operation journal listing');
            }
            hasMore = response.list_complete === false || Boolean(cursor);
            if (!cursor) break;
        }
        
        if (operationIds.length === 0) {
            console.log('No atomic operations found to delete');
            return {
                success: true,
                deletedCount: 0,
                errorCount: 0,
                scannedCount: 0,
                hasMore: false,
                message: 'No operations to delete'
            };
        }
        
        console.log(`Found ${operationIds.length} atomic operations in this cleanup batch`);

        const cleanupResult = await cleanupOperations(context, operationIds);
        const result = {
            success: cleanupResult?.success === true,
            deletedCount: Number(cleanupResult?.deletedCount) || 0,
            errorCount: Number(cleanupResult?.errorCount) || 0,
            scannedCount: operationIds.length,
            hasMore,
        };
        if (hasMore || result.errorCount > 0) {
            console.warn(
                `Legacy operation cleanup is incomplete: ${result.deletedCount} deleted, ` +
                `${result.errorCount} failed, hasMore=${hasMore}. ` +
                'Invoke the same action again after checking quota and logs.'
            );
        }
        return result;

    } catch (error) {
        console.error('Error deleting all operations:', error);
        return {
            success: false,
            deletedCount: 0,
            errorCount: 1,
            scannedCount: 0,
            hasMore: true,
            error: error?.message || String(error),
        };
    }
}

/* ============= 工具函数 ============= */

/**
 * 获取索引（内部函数）
 * @param {Object} context - 上下文对象
 */
/**
 * Read the existing KV snapshot without importing or rewriting it. Hybrid
 * queries overlay this view with D1 rows; pending operations are applied to a
 * copy so the cached legacy baseline remains reusable across new uploads.
 */
export async function readLegacyIndex(context, options = {}) {
    const baseline = await getIndex(context);
    if (!baseline.success) return baseline;
    const index = { ...baseline, files: baseline.files.slice() };
    try {
        const pending = await readPendingOperations(context, { strict: Boolean(options.strictPending) });
        const operations = options.hybrid
            ? await resolveHybridPendingMoves(context, pending)
            : pending;
        for (const operation of operations) {
            applyIndexOperationToMemory(index, operation.type, operation.data);
            index.lastUpdated = Math.max(Number(index.lastUpdated) || 0, Number(operation.timestamp) || 0);
        }
        index.totalCount = index.files.length;
        index.pendingOperationCount = pending.length;
    } catch (error) {
        if (options.strictPending) throw error;
        console.warn('Failed to overlay pending legacy index operations:', error?.message || error);
    }
    return index;
}

async function resolveHybridPendingMoves(context, operations) {
    const carriesMetadata = move => move?.metadata && Object.keys(move.metadata).length > 0;
    const targetIds = [...new Set(operations.flatMap(operation => {
        const moves = operation.type === 'move'
            ? [operation.data]
            : operation.type === 'batch_move'
                ? operation.data.operations || []
                : [];
        return moves.filter(move => !carriesMetadata(move))
            .map(move => move?.newFileId)
            .filter(id => typeof id === 'string' && id);
    }))];
    if (targetIds.length === 0) return operations;

    const db = getIndexDb(context.env);
    const statements = [];
    for (let offset = 0; offset < targetIds.length; offset += 100) {
        const ids = targetIds.slice(offset, offset + 100);
        statements.push(db.prepare(`
            SELECT id FROM file_index
            WHERE id IN (${ids.map(() => '?').join(',')})
        `).bind(...ids));
    }
    const existingTargets = new Set();
    for (let offset = 0; offset < statements.length; offset += INDEX_WRITE_BATCH_SIZE) {
        const results = await db.batch(statements.slice(offset, offset + INDEX_WRITE_BATCH_SIZE));
        for (const result of results || []) {
            for (const row of result?.results || []) existingTargets.add(row.id);
        }
    }

    // A metadata-free move cannot create a D1 target from a KV-only source.
    // Keep the historical source visible until replay confirms a target,
    // matching the write guard without mutating or discarding its journal.
    const canApply = move => carriesMetadata(move) || existingTargets.has(move?.newFileId);
    return operations.flatMap(operation => {
        if (operation.type === 'move') return canApply(operation.data) ? [operation] : [];
        if (operation.type !== 'batch_move') return [operation];
        return [{
            ...operation,
            data: {
                ...operation.data,
                operations: (operation.data.operations || []).filter(canApply),
            },
        }];
    });
}

async function getIndex(context) {
    const { env } = context;
    try {
        const cached = getIndexMemoryCache(env);
        if (cached?.value && cached.expiresAt > Date.now()) {
            return cached.value;
        }

        // 首先尝试加载分块索引
        const index = await loadChunkedIndex(context);
        if (index.success) {
            setIndexMemoryCache(env, index);
            return index;
        }

        // Compatibility fallback: derive a read-only view from file records.
        // A list/read request must never enqueue a full index rebuild or mutate
        // KV; an administrator can trigger that explicitly.
        const databaseView = await loadDatabaseIndex(context);
        if (databaseView.success) {
            setIndexMemoryCache(env, databaseView);
            return databaseView;
        }
    } catch (error) {
        console.warn('Error reading index without mutating storage:', error?.message || error);
    }
    
    // 返回空的索引结构
    return {
        files: [],
        lastUpdated: Date.now(),
        totalCount: 0,
        lastOperationId: null,
        success: false,
    };
}

async function loadDatabaseIndex(context) {
    const { env } = context;
    const db = getDatabase(env);
    const files = [];
    let cursor = null;

    try {
        do {
            const response = await db.list({
                limit: KV_LIST_LIMIT,
                ...(cursor ? { cursor } : {}),
            });
            if (!response || !Array.isArray(response.keys)) {
                throw new Error('Invalid database listing');
            }

            for (const item of response.keys) {
                if (item.name.startsWith('manage@') || item.name.startsWith('chunk_')) continue;
                if (!item.metadata || !item.metadata.TimeStamp) continue;
                files.push({ id: item.name, metadata: item.metadata });
            }

            cursor = response.cursor || null;
            if (response.list_complete !== false) break;
            if (response.list_complete === false && !cursor) {
                throw new Error('Incomplete database listing');
            }
        } while (cursor);

        files.sort((left, right) =>
            (right.metadata?.TimeStamp || 0) - (left.metadata?.TimeStamp || 0) ||
            left.id.localeCompare(right.id)
        );
        return {
            files,
            lastUpdated: Date.now(),
            totalCount: files.length,
            lastOperationId: null,
            success: true,
            ephemeral: true,
        };
    } catch (error) {
        console.warn('Database index fallback failed:', error?.message || error);
        return {
            files: [],
            lastUpdated: Date.now(),
            totalCount: 0,
            lastOperationId: null,
            success: false,
        };
    }
}

/**
 * 从文件路径提取目录（内部函数）
 * @param {string} filePath - 文件路径
 */
function extractDirectory(filePath) {
    const lastSlashIndex = filePath.lastIndexOf('/');
    if (lastSlashIndex === -1) {
        return ''; // 根目录
    }
    return filePath.substring(0, lastSlashIndex + 1); // 包含最后的斜杠
}

function normalizeDirectoryPath(directory) {
    if (!directory || typeof directory !== 'string') {
        return '';
    }
    return directory.replace(/^\/+/, '').replace(/\/+$/, '');
}

function getDirectoryDepth(dirPath) {
    if (!dirPath) {
        return 0;
    }
    return dirPath.split('/').filter(Boolean).length;
}

function getDirectoryName(dirPath) {
    const segments = dirPath.split('/').filter(Boolean);
    return segments[segments.length - 1] || '';
}

function getParentDirectoryPath(dirPath) {
    const lastSlashIndex = dirPath.lastIndexOf('/');
    if (lastSlashIndex === -1) {
        return '';
    }
    return dirPath.substring(0, lastSlashIndex);
}

function sortDirectoryTree(nodes) {
    nodes.sort((a, b) => a.title.localeCompare(b.title));
    nodes.forEach(node => {
        if (Array.isArray(node.children) && node.children.length > 0) {
            sortDirectoryTree(node.children);
        }
    });
}

/**
 * 将文件按时间戳倒序插入到已排序的数组中
 * @param {Array} sortedFiles - 已按时间戳倒序排序的文件数组
 * @param {Object} fileItem - 要插入的文件项
 */
function insertFileInOrder(sortedFiles, fileItem) {
    const fileTimestamp = fileItem.metadata.TimeStamp || 0;
    
    // 如果数组为空或新文件时间戳比第一个文件更新，直接插入到开头
    if (sortedFiles.length === 0 || fileTimestamp >= (sortedFiles[0].metadata.TimeStamp || 0)) {
        sortedFiles.unshift(fileItem);
        return;
    }
    
    // 如果新文件时间戳比最后一个文件更旧，直接添加到末尾
    if (fileTimestamp <= (sortedFiles[sortedFiles.length - 1].metadata.TimeStamp || 0)) {
        sortedFiles.push(fileItem);
        return;
    }
    
    // 使用二分查找找到正确的插入位置
    let left = 0;
    let right = sortedFiles.length;
    
    while (left < right) {
        const mid = Math.floor((left + right) / 2);
        const midTimestamp = sortedFiles[mid].metadata.TimeStamp || 0;
        
        if (fileTimestamp >= midTimestamp) {
            right = mid;
        } else {
            left = mid + 1;
        }
    }
    
    // 在找到的位置插入文件
    sortedFiles.splice(left, 0, fileItem);
}

/**
 * 并发控制工具函数 - 限制同时执行的Promise数量
 * @param {Array} tasks - 任务数组，每个任务是一个返回Promise的函数
 * @param {number} concurrency - 并发数量
 * @returns {Promise<Array>} 所有任务的结果数组
 */
async function promiseLimit(tasks, concurrency = BATCH_SIZE) {
    const results = [];
    const executing = [];
    
    for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        const promise = Promise.resolve().then(() => task()).then(result => {
            results[i] = result;
            return result;
        }).finally(() => {
            const index = executing.indexOf(promise);
            if (index >= 0) {
                executing.splice(index, 1);
            }
        });
        
        executing.push(promise);
        
        if (executing.length >= concurrency) {
            await Promise.race(executing);
        }
    }
    
    // 等待所有剩余的Promise完成
    await Promise.all(executing);
    return results;
}

/**
 * 保存分块索引到数据库
 * @param {Object} context - 上下文对象，包含 env
 * @param {Object} index - 完整的索引对象
 * @returns {Promise<boolean>} 是否保存成功
 */
export async function saveChunkedIndex(context, index, options = {}) {
    const { env } = context;
    const db = getDatabase(env);
    const stagedKeysWritten = [];
    let metadataCommitted = false;
    
    try {
        const files = index.files || [];
        const dirtyFileIds = Array.isArray(options.dirtyFileIds)
            ? [...new Set(options.dirtyFileIds.filter(Boolean))]
            : null;
        const existingMetadataStr = await db.get(INDEX_META_KEY);
        let existingMetadata = null;
        try {
            existingMetadata = existingMetadataStr ? JSON.parse(existingMetadataStr) : null;
        } catch {
            existingMetadata = null;
        }

        let existingVersionedEntries = null;
        try {
            existingVersionedEntries = validateVersionedBucketLayout(existingMetadata);
        } catch (error) {
            console.warn('Ignoring invalid v3 bucket metadata and rebuilding all buckets:', error.message);
        }

        // Hash buckets keep incremental merges small. Every changed bucket is
        // staged under a unique key so a failed write cannot corrupt the
        // previous metadata snapshot. A same-isolate merge lock removes local
        // read/modify/write races; KV has no compare-and-swap for the residual
        // cross-isolate last-writer window.
        const requireFullWrite = !dirtyFileIds ||
            existingVersionedEntries === null;
        const buckets = new Map();
        for (const file of files) {
            const bucketId = getIndexBucketId(file.id);
            if (!buckets.has(bucketId)) buckets.set(bucketId, []);
            buckets.get(bucketId).push(file);
        }
        const bucketIds = [...buckets.keys()].sort((left, right) => left - right);
        const dirtyBucketIds = requireFullWrite
            ? bucketIds
            : [...new Set(dirtyFileIds.map(getIndexBucketId))]
                .sort((left, right) => left - right);
        const previousBucketKeys = Object.fromEntries(
            (existingVersionedEntries || []).map(entry => [String(entry.bucketId), entry.key])
        );
        const revision = createIndexRevision();
        const bucketKeys = {};

        for (const bucketId of bucketIds) {
            const previousKey = previousBucketKeys[String(bucketId)];
            bucketKeys[String(bucketId)] = dirtyBucketIds.includes(bucketId) || requireFullWrite
                ? `${INDEX_BUCKET_KEY_PREFIX}${bucketId}_v${revision}`
                : typeof previousKey === 'string' && previousKey.startsWith(INDEX_BUCKET_KEY_PREFIX)
                    ? previousKey
                    : `${INDEX_BUCKET_KEY_PREFIX}${bucketId}`;
        }
        
        // 计算各渠道容量统计
        const channelStats = {};
        let totalSizeMB = 0;
        
        for (const file of files) {
            const channelName = file.metadata?.ChannelName;
            const fileSize = parseFloat(file.metadata?.FileSize) || 0;
            
            totalSizeMB += fileSize;
            
            if (channelName) {
                if (!channelStats[channelName]) {
                    channelStats[channelName] = { usedMB: 0, fileCount: 0 };
                }
                channelStats[channelName].usedMB += fileSize;
                channelStats[channelName].fileCount += 1;
            }
        }
        
        for (const bucketId of dirtyBucketIds) {
            if (!buckets.has(bucketId)) continue;
            const bucketKey = bucketKeys[String(bucketId)];
            await db.put(
                bucketKey,
                JSON.stringify(buckets.get(bucketId))
            );
            stagedKeysWritten.push(bucketKey);
        }

        const now = Date.now();
        const referencedKeys = new Set(Object.values(bucketKeys));
        const retiredBucketKeys = getRetiredBucketKeys(existingMetadata);
        for (const key of getCurrentBucketKeys(existingMetadata)) {
            if (!referencedKeys.has(key) && !retiredBucketKeys[key]) {
                retiredBucketKeys[key] = now;
            }
        }
        await cleanupRetiredBucketKeys(db, retiredBucketKeys, referencedKeys, now);

        // Metadata is the commit point. If any staged bucket write fails, the
        // old metadata still references its complete previous key set.
        const metadata = {
            lastUpdated: index.lastUpdated,
            totalCount: index.totalCount,
            totalSizeMB: Math.round(totalSizeMB * 100) / 100,
            channelStats,
            lastOperationId: index.lastOperationId,
            chunkCount: bucketIds.length,
            chunkSize: getIndexChunkSize(env),
            storageVersion: INDEX_STORAGE_VERSION,
            bucketIds,
            bucketKeys,
            retiredBucketKeys: boundRetiredBucketKeys(retiredBucketKeys),
        };
        
        await db.put(INDEX_META_KEY, JSON.stringify(metadata));
        metadataCommitted = true;

        setIndexMemoryCache(env, {
            files: files.slice(),
            lastUpdated: index.lastUpdated,
            totalCount: index.totalCount,
            lastOperationId: index.lastOperationId,
            success: true
        });

        console.log(`Saved chunked index: ${dirtyBucketIds.length}/${bucketIds.length} buckets, ${files.length} total files, ${totalSizeMB.toFixed(2)} MB`);
        return true;
        
    } catch (error) {
        if (!metadataCommitted) {
            await Promise.allSettled(stagedKeysWritten.map(key =>
                db.delete(key)
            ));
        }
        console.error('Error saving chunked index:', error);
        return false;
    }
}

/**
 * 从数据库加载分块索引
 * @param {Object} context - 上下文对象，包含 env
 * @returns {Promise<Object>} 完整的索引对象
 */
export async function loadChunkedIndex(context) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        // 首先获取元数据
        const metadataStr = await db.get(INDEX_META_KEY);
        if (!metadataStr) {
            throw new Error('Index metadata not found');
        }
        
        const metadata = JSON.parse(metadataStr);
        const files = [];
        
        const metadataBucketKeys = getMetadataBucketKeys(metadata);
        const isVersioned = metadata.storageVersion === INDEX_STORAGE_VERSION &&
            metadataBucketKeys !== null;
        const chunkDescriptors = isVersioned
            ? validateVersionedBucketLayout(metadata)
            : metadata.storageVersion === 2 && Array.isArray(metadata.bucketIds)
                ? metadata.bucketIds.map(bucketId => ({
                    bucketId: null,
                    key: `${INDEX_BUCKET_KEY_PREFIX}${bucketId}`,
                }))
                : Array.from(
                    { length: Math.max(0, Number(metadata.chunkCount) || 0) },
                    (_, chunkId) => ({
                        bucketId: null,
                        key: `${INDEX_KEY}_${chunkId}`,
                    })
                );
        const loadPromises = chunkDescriptors.map(({ bucketId, key }) =>
            db.get(key).then(chunkStr => {
                if (!chunkStr) {
                    throw new Error(`Index bucket is missing: ${key}`);
                }
                const parsed = JSON.parse(chunkStr);
                if (!Array.isArray(parsed)) {
                    throw new Error(`Index bucket is not an array: ${key}`);
                }
                return { bucketId, chunk: parsed };
            })
        );
        
        const chunks = await Promise.all(loadPromises);
        
        const filesById = new Map();
        chunks.forEach(({ bucketId, chunk }) => {
            for (const file of chunk) {
                if (!file?.id) continue;
                if (filesById.has(file.id)) {
                    throw new Error(`Index contains duplicate file id: ${file.id}`);
                }
                if (bucketId !== null && getIndexBucketId(file.id) !== bucketId) {
                    throw new Error(
                        `Index file ${file.id} is stored in the wrong bucket ${bucketId}`
                    );
                }
                filesById.set(file.id, file);
            }
        });
        files.push(...filesById.values());
        files.sort((left, right) =>
            (right.metadata?.TimeStamp || 0) - (left.metadata?.TimeStamp || 0) ||
            left.id.localeCompare(right.id)
        );
        
        const index = {
            files,
            lastUpdated: metadata.lastUpdated,
            totalCount: metadata.totalCount,
            lastOperationId: metadata.lastOperationId,
            success: true
        };
        
        console.log(`Loaded chunked index: ${chunkDescriptors.length} chunks, ${files.length} total files`);
        return index;
        
    } catch (error) {
        console.error('Error loading chunked index:', error);
        // 返回空的索引结构
        return {
            files: [],
            lastUpdated: Date.now(),
            totalCount: 0,
            lastOperationId: null,
            success: false,
        };
    }
}

/**
 * 清理分块索引
 * @param {Object} context - 上下文对象，包含 env
 * @param {boolean} onlyNonUsed - 是否仅清理未使用的分块索引，默认为 false
 * @returns {Promise<boolean>} 是否清理成功
 */
export async function clearChunkedIndex(context, onlyNonUsed = false) {
    const { env } = context;
    const db = getDatabase(env);
    
    try {
        console.log('Starting chunked index cleanup...');
        
        // 获取元数据
        const metadataStr = await db.get(INDEX_META_KEY);
        let chunkCount = 0;
        let bucketIds = [];
        let bucketKeys = [];
        
        if (metadataStr) {
            const metadata = JSON.parse(metadataStr);
            chunkCount = metadata.chunkCount || 0;
            bucketIds = Array.isArray(metadata.bucketIds) ? metadata.bucketIds : [];
            bucketKeys = getCurrentBucketKeys(metadata);

            if (!onlyNonUsed) {
                // 删除元数据
                await db.delete(INDEX_META_KEY).catch(() => {});
            }
        }

        // 删除分块
        const recordedChunks = []; // 现有的索引分块键
        let cursor = null;
        while (true) {
            const response = await db.list({
                prefix: INDEX_KEY,
                limit: KV_LIST_LIMIT,
                cursor: cursor
            });
            
            for (const item of response.keys) {
                recordedChunks.push(item.name);
            }

            cursor = response.cursor;
            if (!cursor) break;
        }

        const reservedChunks = new Set();
        if (onlyNonUsed) {
            // 如果仅清理未使用的分块索引，保留当前在使用的分块
            for (let chunkId = 0; chunkId < chunkCount; chunkId++) {
                reservedChunks.add(`${INDEX_KEY}_${chunkId}`);
            }
            for (const bucketId of bucketIds) {
                reservedChunks.add(`${INDEX_BUCKET_KEY_PREFIX}${bucketId}`);
            }
            for (const bucketKey of bucketKeys) {
                reservedChunks.add(bucketKey);
            }

            // The first metadata read can become stale while the bounded key
            // scan runs. Re-read it immediately before deleting bucket data and
            // protect the committed snapshot plus the deferred-retirement
            // ledger. A missing or invalid snapshot skips bucket deletion;
            // legacy chunks can still be cleaned safely.
            let latestMetadataIsValid = false;
            try {
                const latestMetadataStr = await db.get(INDEX_META_KEY);
                const latestMetadata = latestMetadataStr
                    ? JSON.parse(latestMetadataStr)
                    : null;
                const layout = validateVersionedBucketLayout(latestMetadata);
                if (!layout) {
                    throw new Error('Latest index metadata is not a v3 snapshot');
                }

                for (const bucketKey of getCurrentBucketKeys(latestMetadata)) {
                    reservedChunks.add(bucketKey);
                }
                for (const bucketId of Array.isArray(latestMetadata.bucketIds)
                    ? latestMetadata.bucketIds
                    : []) {
                    reservedChunks.add(`${INDEX_BUCKET_KEY_PREFIX}${bucketId}`);
                }
                for (const bucketKey of Object.keys(getRetiredBucketKeys(latestMetadata))) {
                    reservedChunks.add(bucketKey);
                }
                latestMetadataIsValid = true;
            } catch (error) {
                console.warn(
                    'Skipping index bucket cleanup because latest metadata is unavailable:',
                    error?.message || error,
                );
            }

            if (!latestMetadataIsValid) {
                // Revisioned bucket pointers cannot be removed safely without
                // a current metadata fence.
                for (const chunkKey of recordedChunks) {
                    if (chunkKey.startsWith(INDEX_BUCKET_KEY_PREFIX)) {
                        reservedChunks.add(chunkKey);
                    }
                }
            }
        }

        const deletePromises = [];
        for (let chunkKey of recordedChunks) {
            const isLegacyChunk = chunkKey.startsWith(INDEX_KEY + '_');
            const isBucketChunk = chunkKey.startsWith(INDEX_BUCKET_KEY_PREFIX);
            if (chunkKey === 'manage@index@pending' ||
                reservedChunks.has(chunkKey) ||
                (!isLegacyChunk && !isBucketChunk)) {
                // 保留 pending 队列、正在使用的分块和非分块键
                continue;
            }

            deletePromises.push(
                db.delete(chunkKey).catch(() => {})
            );
        }

        if (recordedChunks.includes(INDEX_KEY)) {
            deletePromises.push(
                db.delete(INDEX_KEY).catch(() => {})
            );
        }

        await Promise.all(deletePromises);

        invalidateIndexMemoryCache(env);
        
        console.log(`Chunked index cleanup completed. Attempted to delete ${chunkCount} chunks.`);
        return true;
        
    } catch (error) {
        console.error('Error during chunked index cleanup:', error);
        return false;
    }
}

/**
 * 获取索引的存储统计信息
 * @param {Object} context - 上下文对象，包含 env
 * @returns {Object} 存储统计信息
 */
export async function getIndexStorageStats(context) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        const sqlStats = await sqlIndexQuery.queryIndexStorageStats(context);
        if (sqlStats !== null && sqlStats !== undefined) {
            return sqlStats;
        }
        const indexDb = getIndexDb(env);
        if (indexDb && (await getIndexCoverage(indexDb)).mode === 'hybrid') {
            throw new Error('Hybrid index storage diagnostics could not read both data sources');
        }

        // 获取元数据
        const metadataStr = await db.get(INDEX_META_KEY);
        if (!metadataStr) {
            return {
                success: false,
                error: 'No chunked index metadata found',
                isChunked: false
            };
        }
        
        const metadata = JSON.parse(metadataStr);
        
        // 检查各个分块的存在情况
        const chunkEntries = Number(metadata.storageVersion) >= INDEX_STORAGE_VERSION
            ? Object.entries(getMetadataBucketKeys(metadata) || {})
                .sort(([left], [right]) => Number(left) - Number(right))
                .map(([bucketId, chunkKey]) => ({ chunkId: bucketId, chunkKey }))
            : Number(metadata.storageVersion) === 2 && Array.isArray(metadata.bucketIds)
                ? metadata.bucketIds.map(bucketId => ({
                    chunkId: bucketId,
                    chunkKey: `${INDEX_BUCKET_KEY_PREFIX}${bucketId}`,
                }))
                : Array.from(
                    { length: Math.max(0, Number(metadata.chunkCount) || 0) },
                    (_, chunkId) => ({
                        chunkId,
                        chunkKey: `${INDEX_KEY}_${chunkId}`,
                    })
                );
        const chunkChecks = [];
        for (const { chunkId, chunkKey } of chunkEntries) {
            chunkChecks.push(
                db.get(chunkKey).then(data => ({
                    chunkId,
                    exists: !!data,
                    size: data ? data.length : 0
                }))
            );
        }
        
        const chunkResults = await Promise.all(chunkChecks);
        
        const stats = {
            success: true,
            isChunked: true,
            metadata,
            chunks: chunkResults,
            totalChunks: metadata.chunkCount,
            existingChunks: chunkResults.filter(c => c.exists).length,
            totalSize: chunkResults.reduce((sum, c) => sum + c.size, 0)
        };
        
        return stats;
        
    } catch (error) {
        console.error('Error getting index storage stats:', error);
        return {
            success: false,
            error: error.message,
            isChunked: false
        };
    }
}
