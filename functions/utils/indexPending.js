import { getDatabase } from './databaseAdapter.js';
import { getD1BindingIdentity } from './d1QueryBudget.js';
import {
    applyIndexOperationsWithReceipts,
    buildIndexOperationStatements,
    getAppliedIndexOperationIds,
    pruneAppliedIndexOperationReceipts,
} from './indexSql.js';
import {
    getIndexCoverage,
    isHybridCoverage,
} from './indexMode.js';

export const INDEX_PENDING_KEY = 'manage@index@pending';
export const INDEX_OPERATION_KEY_PREFIX = 'manage@index@operation_';
export const INDEX_PENDING_VERSION = 1;
export const INDEX_PENDING_MAX_BATCH = 100;
// Leave room within D1 Free's 50 API calls for receipt checks and the hourly
// two-way metadata audit. Each write batch also needs a receipt confirmation.
export const INDEX_PENDING_MAX_WRITE_BATCHES = 5;
export const LEGACY_OPERATION_SCAN_LIMIT = 200;
const OPERATION_RECEIPT_STATEMENTS = 1;

// Workers KV has no compare-and-swap. Serialising read/modify/write operations
// inside one isolate prevents the common same-isolate race at no extra KV cost.
// New fallback writes use one immutable journal key per operation, so
// cross-isolate callers do not depend on the legacy single-key read/modify/write
// path. The lock remains for flushing and cleaning that legacy queue safely.
const pendingLocks = new WeakMap();
const pendingHints = new WeakMap();

function normalizeLegacyScanLimit(value) {
    const number = Number(value ?? LEGACY_OPERATION_SCAN_LIMIT);
    return Number.isSafeInteger(number) && number > 0
        ? Math.min(number, 1000)
        : LEGACY_OPERATION_SCAN_LIMIT;
}

function createOperationId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${Date.now()}_${crypto.randomUUID()}`;
    }
    return `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export function createIndexOperation(type, data, operationId = createOperationId(), timestamp = Date.now()) {
    return {
        id: operationId,
        type,
        timestamp,
        data,
    };
}

/**
 * New writes are split before they reach KV. The same deterministic split is
 * also applied when older journals are replayed because they may contain one
 * operation that expands beyond D1's 100-statement batch ceiling.
 */
export function splitIndexOperationForD1(operation, options = {}) {
    let parts;
    switch (operation.type) {
        case 'batch_add':
            parts = chunkArray(operation.data?.files || [], 99).map(files => ({
                files,
                options: operation.data?.options || {},
            }));
            break;
        case 'batch_remove':
            parts = chunkArray(operation.data?.fileIds || [], 99).map(fileIds => ({ fileIds }));
            break;
        case 'batch_move':
            // A move expands to two DML statements plus one replay receipt.
            parts = chunkArray(operation.data?.operations || [], 49).map(operations => ({ operations }));
            break;
        default:
            parts = [operation.data];
    }

    if (parts.length <= 1) return [operation];
    return parts.map((data, index) => ({
        ...createIndexOperation(operation.type, data, `${operation.id}_${index}`, operation.timestamp),
        parentOperationId: operation.parentOperationId || operation.id,
    }));
}

function chunkArray(values, size) {
    const chunks = [];
    for (let index = 0; index < values.length; index += size) {
        chunks.push(values.slice(index, index + size));
    }
    return chunks;
}

function getOperationStatementBound(indexDb, operation, options = {}) {
    // Counting a large legacy batch must not prepare SQL for every historical
    // row. Only the bounded parts selected for this invocation build DML.
    switch (operation.type) {
        case 'batch_add': return (operation.data?.files || []).length;
        case 'batch_remove':
            return isHybridCoverage(options.coverage)
                ? ((operation.data?.fileIds || []).length > 0 ? 2 : 0)
                : (operation.data?.fileIds || []).length;
        case 'batch_move':
            return isHybridCoverage(options.coverage)
                ? (operation.data?.operations || []).length + 2
                : (operation.data?.operations || []).length * 2;
        default:
            return buildIndexOperationStatements(indexDb, [operation], options).length;
    }
}

function getQueueKey(env) {
    return env.img_url || getD1BindingIdentity(env.img_d1) || env;
}

function getPendingHints(env) {
    return pendingHints.get(getQueueKey(env)) || null;
}

function addPendingHints(env, operations) {
    const key = getQueueKey(env);
    const hints = pendingHints.get(key) || new Map();
    for (const operation of operations) hints.set(operation.id, operation);
    pendingHints.set(key, hints);
}

function removePendingHints(env, operationIds) {
    const hints = getPendingHints(env);
    if (!hints) return;
    for (const operationId of operationIds) hints.delete(operationId);
    if (hints.size === 0) pendingHints.delete(getQueueKey(env));
}

function readPendingHints(env) {
    const hints = getPendingHints(env);
    return hints ? [...hints.values()] : [];
}

function withPendingLock(env, task) {
    const key = getQueueKey(env);
    const previous = pendingLocks.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    pendingLocks.set(key, next);
    const cleanup = () => {
        if (pendingLocks.get(key) === next) {
            pendingLocks.delete(key);
        }
    };
    // Attach success and failure handlers separately. A bare `.finally()`
    // creates another rejected promise when `task` fails.
    next.then(cleanup, cleanup);
    return next;
}

function normalizePendingValue(raw) {
    if (!raw) {
        return { version: INDEX_PENDING_VERSION, updatedAt: 0, operations: [] };
    }

    try {
        const parsed = JSON.parse(raw);
        const operations = Array.isArray(parsed) ? parsed : parsed?.operations;
        if (!Array.isArray(operations)) {
            return { version: INDEX_PENDING_VERSION, updatedAt: 0, operations: [], corrupt: true };
        }
        return {
            version: Number(parsed?.version) || INDEX_PENDING_VERSION,
            updatedAt: Number(parsed?.updatedAt) || 0,
            operations: operations.filter(operation =>
                operation &&
                typeof operation === 'object' &&
                typeof operation.id === 'string' &&
                typeof operation.type === 'string' &&
                operation.data &&
                typeof operation.data === 'object'
            ),
        };
    } catch {
        return { version: INDEX_PENDING_VERSION, updatedAt: 0, operations: [], corrupt: true };
    }
}

function serializePending(operations, timestamp = Date.now()) {
    return JSON.stringify({
        version: INDEX_PENDING_VERSION,
        updatedAt: timestamp,
        operations,
    });
}

async function readPendingState(env) {
    const db = getDatabase(env);
    const raw = await db.get(INDEX_PENDING_KEY);
    return normalizePendingValue(raw);
}

function normalizeOperations(operations) {
    const byId = new Map();
    for (const operation of operations || []) {
        if (!operation?.id || !operation.type || !operation.data || typeof operation.data !== 'object') {
            continue;
        }
        byId.set(operation.id, {
            ...operation,
            timestamp: Number(operation.timestamp) || 0,
        });
    }
    return [...byId.values()].sort((left, right) =>
        left.timestamp - right.timestamp || left.id.localeCompare(right.id)
    );
}

async function writeOperationJournals(env, operations) {
    const db = getDatabase(env);
    const results = await Promise.allSettled(operations.map(operation =>
        db.put(
            `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`,
            JSON.stringify(operation)
        )
    ));
    const failures = results
        .map((result, index) => result.status === 'rejected'
            ? {
                operationId: operations[index].id,
                error: result.reason?.message || String(result.reason),
            }
            : null)
        .filter(Boolean);
    return {
        success: failures.length === 0,
        failures,
    };
}

async function deleteOperationJournalsUnsafe(env, operationIds) {
    const ids = [...new Set(operationIds.filter(Boolean))];
    if (ids.length === 0) return [];
    const db = getDatabase(env);
    const results = await Promise.allSettled(ids.map(operationId =>
        db.delete(`${INDEX_OPERATION_KEY_PREFIX}${operationId}`)
    ));
    return results
        .map((result, index) => result.status === 'rejected'
            ? {
                operationId: ids[index],
                error: result.reason?.message || String(result.reason),
            }
            : null)
        .filter(Boolean);
}

async function removePendingIdsUnsafe(env, operationIds) {
    const db = getDatabase(env);
    removePendingHints(env, operationIds);
    const state = await readPendingState(env);
    if (state.corrupt) {
        return {
            success: false,
            error: 'Pending index queue is corrupt',
            remaining: null,
        };
    }

    const ids = new Set(operationIds);
    const remainingOperations = state.operations.filter(operation => !ids.has(operation.id));
    if (remainingOperations.length !== state.operations.length) {
        await db.put(INDEX_PENDING_KEY, serializePending(remainingOperations));
    }
    return {
        success: true,
        removed: state.operations.length - remainingOperations.length,
        remaining: remainingOperations.length,
    };
}

/**
 * Read pending operations without mutating KV. Callers can overlay these on
 * the legacy chunked index so an upload remains visible before the next merge.
 */
export async function readPendingOperations(contextOrEnv, options = {}) {
    const env = contextOrEnv.env || contextOrEnv;
    const state = await readPendingState(env);
    if (state.corrupt && options.strict === true) {
        const error = new Error('Pending index queue is corrupt');
        error.code = 'INDEX_PENDING_CORRUPT';
        throw error;
    }
    return normalizeOperations([
        ...readPendingHints(env),
        ...state.operations,
    ]).sort((left, right) =>
        (left.timestamp || 0) - (right.timestamp || 0) || left.id.localeCompare(right.id)
    );
}

/**
 * Append an operation to the single pending key. There is deliberately no
 * list() call and no fixed 200-record truncation: dropping a valid operation is
 * worse than writing a larger value when D1 is temporarily unavailable.
 */
export async function appendPendingOperation(contextOrEnv, operation) {
    const result = await appendPendingOperations(contextOrEnv, [operation]);
    return result.success
        ? {
            success: true,
            operationId: operation.id,
            pendingCount: result.pendingCount,
        }
        : result;
}

/**
 * Append an ordered operation group using only immutable journal keys. This is
 * one KV write per operation and avoids the cross-isolate lost update in the
 * legacy single-key queue. A same-isolate memory hint keeps the operation
 * visible until the next flush; another isolate picks it up during the hourly
 * journal scan.
 */
export async function appendPendingOperations(contextOrEnv, operations) {
    const env = contextOrEnv.env || contextOrEnv;
    const accepted = (operations || []).filter(operation =>
        operation?.id && operation.type && operation.data
    );
    if (accepted.length === 0 || accepted.length !== (operations || []).length) {
        return { success: false, error: 'Invalid index operation' };
    }

    const journalResult = await writeOperationJournals(env, accepted);
    if (!journalResult.success) {
        return {
            success: false,
            error: 'Failed to persist one or more operation journals',
            journalFailures: journalResult.failures,
        };
    }

    addPendingHints(env, accepted);
    return {
        success: true,
        operationIds: accepted.map(operation => operation.id),
        pendingCount: accepted.length,
        journalOnly: true,
        journalFailures: [],
    };
}

/**
 * Apply pending operations to D1 and remove only the IDs that were committed.
 * Idempotent operations and cleanup-after-success make an interrupted flush
 * safe to replay.
 */
export async function flushPendingOperations(contextOrEnv, limit = 500, options = {}) {
    if (limit && typeof limit === 'object') {
        options = limit;
        limit = options.limit ?? 500;
    }
    const env = contextOrEnv.env || contextOrEnv;
    const indexDb = contextOrEnv.indexDb || env.img_index;
    if (!indexDb || typeof indexDb.prepare !== 'function') {
        return { success: true, skipped: true, processed: 0, remaining: null };
    }

    let coverage;
    try {
        coverage = await getIndexCoverage(indexDb);
    } catch {
        coverage = null;
    }
    if (!coverage?.ready) {
        return { success: true, skipped: true, processed: 0, remaining: null };
    }

    return withPendingLock(env, async () => {
        const includeLegacyOperations = Boolean(options.includeLegacyOperations);
        let state;
        try {
            state = await readPendingState(env);
        } catch (error) {
            return {
                success: false,
                skipped: false,
                processed: 0,
                remaining: null,
                error: error?.message || String(error),
            };
        }

        const requestedLimit = Number.isSafeInteger(limit) && limit > 0
            ? Math.min(limit, 10_000)
            : 500;
        let legacyOperations = [];
        let legacyReadError = null;
        const legacyScanStatus = {
            complete: false,
            readErrors: [],
            cleanupErrors: [],
        };
        const legacyScanLimit = normalizeLegacyScanLimit(options.legacyLimit);
        if (includeLegacyOperations) {
            try {
                legacyOperations = await readLegacyIndexOperations(contextOrEnv, {
                    limit: legacyScanLimit,
                    deleteCorrupt: true,
                    status: legacyScanStatus,
                });
            } catch (error) {
                legacyReadError = error?.message || String(error);
            }
            const scanErrors = [
                ...legacyScanStatus.readErrors,
                ...legacyScanStatus.cleanupErrors,
            ];
            if (!legacyReadError && scanErrors.length > 0) {
                legacyReadError = scanErrors.join('; ');
            }
        }
        const legacyScanComplete = includeLegacyOperations &&
            !legacyReadError &&
            !state.corrupt &&
            legacyScanStatus.complete;
        const addReceiptPrune = async (result, cleanupFailures = []) => {
            if (!legacyScanComplete || cleanupFailures.length > 0 ||
                result.legacyHasMore || result.deferredParts || Number(result.remaining) > 0) return result;
            try {
                const pruned = await pruneAppliedIndexOperationReceipts(indexDb);
                result.receiptsPruned = pruned.deleted;
            } catch (error) {
                result.receiptCleanupError = error?.message || String(error);
            }
            return result;
        };

        const pendingOperations = normalizeOperations([
            ...readPendingHints(env),
            ...(state.corrupt ? [] : state.operations),
        ]);
        const selected = normalizeOperations([
            ...legacyOperations,
            ...pendingOperations,
        ]).slice(0, requestedLimit);
        if (selected.length === 0) {
            if (state.corrupt) {
                return {
                    success: false,
                    skipped: false,
                    processed: 0,
                    remaining: null,
                    error: 'Pending index queue is corrupt',
                };
            }
            if (legacyReadError) {
                return {
                    success: false,
                    skipped: false,
                    processed: 0,
                    remaining: pendingOperations.length,
                    error: `Failed to read operation journals: ${legacyReadError}`,
                };
            }
            return addReceiptPrune({
                success: true,
                skipped: false,
                processed: 0,
                remaining: pendingOperations.length,
                applied: 0,
                legacyProcessed: 0,
                legacyScanned: legacyOperations.length,
                legacyHasMore: false,
            });
        }

        const candidateExecutionParts = [];
        const sourcePartGroups = new Map();
        try {
            for (const sourceOperation of selected) {
                const parts = splitIndexOperationForD1(sourceOperation, {
                    coverage,
                });
                sourcePartGroups.set(sourceOperation.id, {
                    sourceOperationId: sourceOperation.id,
                    partIds: parts.map(part => part.id),
                });

                for (const part of parts) {
                    const operationStatementCount =
                        getOperationStatementBound(indexDb, part, {
                            coverage,
                        }) +
                        OPERATION_RECEIPT_STATEMENTS;
                    if (operationStatementCount > INDEX_PENDING_MAX_BATCH) {
                        return {
                            success: false,
                            skipped: false,
                            error: `Pending operation ${part.id} expands beyond the ${INDEX_PENDING_MAX_BATCH}-statement D1 batch limit`,
                            processed: 0,
                            remaining: state.corrupt ? null : pendingOperations.length,
                        };
                    }

                    candidateExecutionParts.push({
                        operation: part,
                        sourceOperationId: sourceOperation.id,
                        statementCount: operationStatementCount,
                    });
                }
            }
        } catch (error) {
            return {
                success: false,
                skipped: false,
                error: error?.message || String(error),
                processed: 0,
                remaining: state.corrupt ? null : pendingOperations.length,
            };
        }

        let alreadyApplied;
        try {
            alreadyApplied = await getAppliedIndexOperationIds(
                indexDb,
                [
                    ...selected.map(operation => operation.id),
                    ...candidateExecutionParts.flatMap(({ operation }) =>
                        [operation.id, operation.parentOperationId].filter(Boolean)),
                ]
            );
        } catch (error) {
            return {
                success: false,
                skipped: false,
                error: error?.message || String(error),
                processed: 0,
                remaining: state.corrupt ? null : pendingOperations.length,
            };
        }

        // A migration can receipt the original oversized journal in one
        // publication. That receipt covers every deterministic child part.
        for (const executionPart of candidateExecutionParts) {
            if (alreadyApplied.has(executionPart.sourceOperationId) ||
                alreadyApplied.has(executionPart.operation.parentOperationId)) {
                alreadyApplied.add(executionPart.operation.id);
            }
        }

        // Bound one historical journal's work without losing progress. Read
        // receipts first so later passes skip committed parts and select new
        // work rather than repeatedly picking the same leading part.
        const pendingExecutionParts = candidateExecutionParts.filter(executionPart =>
            !alreadyApplied.has(executionPart.operation.id)
        );
        const executionParts = pendingExecutionParts.slice(0, requestedLimit);
        const batches = [];
        let currentBatch = [];
        let currentStatementCount = 0;
        for (const executionPart of executionParts) {
            const operationStatementCount = executionPart.statementCount;
            if (currentBatch.length > 0 &&
                currentStatementCount + operationStatementCount > INDEX_PENDING_MAX_BATCH) {
                batches.push(currentBatch);
                currentBatch = [];
                currentStatementCount = 0;
            }
            currentBatch.push(executionPart);
            currentStatementCount += operationStatementCount;
        }
        if (currentBatch.length > 0) batches.push(currentBatch);
        const writeBatches = batches.slice(0, INDEX_PENDING_MAX_WRITE_BATCHES);
        const executionPartCount = writeBatches.reduce((count, batch) => count + batch.length, 0);
        const deferredPartCount = Math.max(0, pendingExecutionParts.length - executionPartCount);

        const legacyIds = new Set(legacyOperations.map(operation => operation.id));
        const cleanupFailures = [];
        const cleanupCommitted = async operationIds => {
            if (operationIds.length === 0) return;
            if (!state.corrupt) {
                try {
                    const cleanup = await removePendingIdsUnsafe(env, operationIds);
                    if (!cleanup.success) cleanupFailures.push(cleanup.error);
                } catch (error) {
                    cleanupFailures.push(error?.message || String(error));
                }
            }
            if (includeLegacyOperations) {
                try {
                    cleanupFailures.push(...await deleteOperationJournalsUnsafe(env, operationIds));
                } catch (error) {
                    cleanupFailures.push(error?.message || String(error));
                }
            }
        };

        let processed = 0;
        let applied = 0;
        const confirmedOperationIds = new Set(alreadyApplied);
        const completedSourceIds = new Set();
        const completeReadySources = async sourceOperationIds => {
            const readySourceIds = [];
            for (const sourceOperationId of new Set(sourceOperationIds)) {
                if (completedSourceIds.has(sourceOperationId)) continue;
                const group = sourcePartGroups.get(sourceOperationId);
                if (!group || !group.partIds.every(id => confirmedOperationIds.has(id))) continue;
                readySourceIds.push(sourceOperationId);
            }
            if (readySourceIds.length === 0) return;

            await cleanupCommitted(readySourceIds);
            for (const sourceOperationId of readySourceIds) {
                completedSourceIds.add(sourceOperationId);
                processed += 1;
            }
        };

        await completeReadySources(selected.map(operation => operation.id));

        for (const chunk of writeBatches) {
            const pendingChunk = chunk.filter(executionPart =>
                !alreadyApplied.has(executionPart.operation.id)
            );
            if (pendingChunk.length === 0) continue;
            try {
                await applyIndexOperationsWithReceipts(
                    indexDb,
                    pendingChunk.map(executionPart => executionPart.operation),
                    { coverage },
                );
            } catch (error) {
                const latestRemaining = await readRemainingCount(env);
                return {
                    success: false,
                    skipped: false,
                    error: error?.message || String(error),
                    processed,
                    remaining: latestRemaining,
                    applied,
                    legacyProcessed: countLegacyProcessed(legacyIds, completedSourceIds),
                };
            }

            applied += pendingChunk.length;
            for (const executionPart of pendingChunk) {
                confirmedOperationIds.add(executionPart.operation.id);
            }
            await completeReadySources(
                pendingChunk.map(executionPart => executionPart.sourceOperationId)
            );
        }

        const remaining = await readRemainingCount(env);
        const legacyProcessed = countLegacyProcessed(legacyIds, completedSourceIds);
        const result = {
            success: true,
            skipped: false,
            processed,
            remaining,
            applied,
            legacyProcessed,
            legacyScanned: legacyOperations.length,
            legacyHasMore: includeLegacyOperations &&
                (legacyOperations.length >= legacyScanLimit || deferredPartCount > 0),
            executionParts: executionPartCount,
            deferredParts: deferredPartCount,
        };
        if (cleanupFailures.length > 0) {
            result.cleanupFailures = cleanupFailures;
        }
        if (state.corrupt) {
            return {
                ...result,
                success: false,
                error: 'Pending index queue is corrupt; operation journals were still processed',
            };
        }
        if (legacyReadError) {
            return {
                ...result,
                success: false,
                error: `Failed to read operation journals: ${legacyReadError}`,
            };
        }
        return addReceiptPrune(result, cleanupFailures);
    });
}

async function readRemainingCount(env) {
    try {
        const state = await readPendingState(env);
        return state.corrupt
            ? null
            : normalizeOperations([
                ...readPendingHints(env),
                ...state.operations,
            ]).length;
    } catch {
        return null;
    }
}

function countLegacyProcessed(legacyIds, confirmedOperationIds) {
    let count = 0;
    for (const operationId of confirmedOperationIds) {
        if (legacyIds.has(operationId)) count++;
    }
    return count;
}

/**
 * Remove only committed operation IDs. A later read-modify-write can add new
 * operations while a legacy KV merge is in flight; those IDs are preserved.
 */
export async function removePendingOperations(contextOrEnv, operationIds) {
    const env = contextOrEnv.env || contextOrEnv;
    const ids = new Set((operationIds || []).filter(Boolean));
    if (ids.size === 0) return { success: true, removed: 0 };

    return withPendingLock(env, async () => {
        const db = getDatabase(env);
        removePendingHints(env, ids);
        const state = await readPendingState(env);
        if (state.corrupt) {
            return { success: false, error: 'Pending index queue is corrupt', removed: 0 };
        }
        const remaining = state.operations.filter(operation => !ids.has(operation.id));
        const removed = state.operations.length - remaining.length;
        if (removed > 0) {
            await db.put(INDEX_PENDING_KEY, serializePending(remaining));
        }
        return { success: true, removed, remaining: remaining.length };
    });
}

/**
 * Read all legacy per-operation keys. This is only for Cron/explicit repair,
 * never for a normal list/read request.
 */
export async function readLegacyIndexOperations(context, options = {}) {
    const env = context?.env || context;
    const db = getDatabase(env);
    const operationPrefix = INDEX_OPERATION_KEY_PREFIX;
    const operations = [];
    const limit = normalizeLegacyScanLimit(options.limit);
    const status = options.status && typeof options.status === 'object'
        ? options.status
        : null;
    if (status) {
        status.complete = false;
        status.readErrors = [];
        status.cleanupErrors = [];
    }
    let scannedKeyCount = 0;
    let cursor = null;

    do {
        const pageLimit = Math.min(1000, limit - scannedKeyCount);
        if (pageLimit <= 0) break;
        const response = await db.list({
            prefix: operationPrefix,
            limit: pageLimit,
            ...(cursor ? { cursor } : {}),
        });
        const keys = Array.isArray(response?.keys)
            ? response.keys.slice(0, pageLimit)
            : [];
        scannedKeyCount += keys.length;
        const values = await Promise.all(keys.map(async item => {
            let raw;
            try {
                raw = await db.get(item.name);
            } catch (error) {
                if (status) {
                    status.readErrors.push(
                        `${item.name}: ${error?.message || String(error)}`
                    );
                }
                return null;
            }
            if (!raw) return null;
            try {
                const value = JSON.parse(raw);
                const valid = value &&
                    typeof value === 'object' &&
                    typeof value.type === 'string' &&
                    value.data &&
                    typeof value.data === 'object';
                if (!valid && options.deleteCorrupt) {
                    await db.delete(item.name).catch(error => {
                        if (status) {
                            status.cleanupErrors.push(
                                `${item.name}: ${error?.message || String(error)}`
                            );
                        }
                    });
                }
                return valid ? { key: item.name, value } : { corrupt: true };
            } catch {
                if (options.deleteCorrupt) {
                    await db.delete(item.name).catch(error => {
                        if (status) {
                            status.cleanupErrors.push(
                                `${item.name}: ${error?.message || String(error)}`
                            );
                        }
                    });
                }
                return null;
            }
        }));
        for (const item of values) {
            if (!item?.value) continue;
            operations.push({
                ...item.value,
                id: item.key.slice(operationPrefix.length),
            });
        }
        cursor = response?.cursor || null;
        if (response?.list_complete !== false) {
            if (status) status.complete = true;
            break;
        }
        if (!cursor && keys.length === 0) break;
    } while (cursor);

    return operations
        .filter(operation =>
            operation &&
            typeof operation.type === 'string' &&
            operation.data &&
            typeof operation.data === 'object'
        )
        .sort((left, right) =>
            (Number(left.timestamp) || 0) - (Number(right.timestamp) || 0) ||
            left.id.localeCompare(right.id)
        );
}
