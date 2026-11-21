import { getDatabase, checkDatabaseConfig } from './databaseAdapter.js';
import { getD1BindingIdentity, getD1QueryBudget, isD1QueryBudgetError, withD1QueryBudget } from './d1QueryBudget.js';
import {
    INDEX_SCHEMA_VERSION,
    applyIndexOperationsWithReceipts,
    isIndexReady,
} from './indexSql.js';
import { createIndexOperation } from './indexPending.js';
import { getIndexCoverage, isHybridCoverage } from './indexMode.js';
import { fetchUploadConfig } from './sysConfig.js';
import { cleanPersistedMetadataInPlace } from './metadata/metadataSecurity.js';
import { TelegramAPI } from './telegramAPI.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const TELEGRAM_CHUNK_BYTES = 16 * MIB;
const MIN_RUN_BYTES = 1 * MIB;
const MAX_MANIFEST_CHUNKS = 4096;
const DEFAULT_TARGET_BYTES = 8 * GIB;
const DEFAULT_MAX_RUN_BYTES = 32 * MIB;
const DEFAULT_MAX_FILE_BYTES = 2 * GIB;
const DEFAULT_COLD_FILE_BYTES = 20 * MIB;
const DEFAULT_MAX_FILES = 32;
const DEFAULT_FILE_AGE_DAYS = 90;
const DEFAULT_TELEGRAM_MIN_INTERVAL_MS = 1100;
const DEFAULT_TELEGRAM_MAX_ATTEMPTS = 2;
const DEFAULT_RECONCILE_LIMIT = 50;
const TELEGRAM_REQUEST_BUDGET = 40;
const ARCHIVE_OBJECTS_TABLE = 'cfbed_archive_objects';
const UPLOADING_STATE = 'uploading';
const METADATA_WRITTEN_STATE = 'metadata_written';
const COMPLETE_STATE = 'complete';

const schemaCache = new WeakMap();

function createTelegramRequestBudget() {
    return {
        used: 0,
        limit: TELEGRAM_REQUEST_BUDGET,
        get remaining() {
            return this.limit - this.used;
        },
        ensure(count = 1) {
            if (this.remaining < count) {
                const error = new Error('Telegram invocation request budget exhausted');
                error.code = 'TELEGRAM_REQUEST_BUDGET_EXHAUSTED';
                throw error;
            }
        },
        consume() {
            this.ensure();
            this.used++;
        },
    };
}

function isArchiveBudgetError(error) {
    return isD1QueryBudgetError(error) ||
        error?.code === 'TELEGRAM_REQUEST_BUDGET_EXHAUSTED';
}

function budgetStoppedReason(code) {
    if (code === 'D1_QUERY_BUDGET_EXHAUSTED') return 'D1_QUERY_BUDGET';
    if (code === 'TELEGRAM_REQUEST_BUDGET_EXHAUSTED') return 'TELEGRAM_REQUEST_BUDGET';
    return 'RUN_BUDGET';
}

function budgetExhaustedOutcome(error, consumedBytes = 0) {
    return {
        status: 'budget_exhausted',
        code: error.code || 'D1_QUERY_BUDGET_EXHAUSTED',
        error: error.message,
        consumedBytes,
    };
}

function invocationStopped(reason) {
    return ['TELEGRAM_RATE_LIMITED', 'RUN_BUDGET', 'D1_QUERY_BUDGET',
        'TELEGRAM_REQUEST_BUDGET'].includes(reason);
}

function isEnabled(value) {
    return String(value ?? '').trim().toLowerCase() === 'true';
}

function positiveNumber(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeNumber(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function configuredBytes(env, name, defaultBytes, multiplier = 1) {
    return positiveNumber(env?.[name], defaultBytes / multiplier) * multiplier;
}

function resolveOptions(env, options) {
    const maxAgeDays = positiveNumber(
        options.maxAgeDays ?? env.ARCHIVE_FILE_AGE_DAYS,
        DEFAULT_FILE_AGE_DAYS,
    );
    return {
        enabled: options.force === true || isEnabled(env.ARCHIVE_COLD_FILES),
        dryRun: options.dryRun === true,
        now: typeof options.now === 'function' ? options.now : Date.now,
        targetBytes: nonNegativeNumber(
            options.targetBytes ?? (env.ARCHIVE_R2_TARGET_GB !== undefined
                ? Number(env.ARCHIVE_R2_TARGET_GB) * GIB
                : undefined),
            DEFAULT_TARGET_BYTES,
        ),
        // Network waits are not CPU time, but every 16 MiB range creates a
        // Blob copy. Two chunks per scheduled run keeps the free-plan CPU and
        // Worker memory risk bounded while still leaving progress durable.
        maxRunBytes: Math.max(
            MIN_RUN_BYTES,
            positiveNumber(
                options.maxRunBytes,
                configuredBytes(env, 'ARCHIVE_MAX_RUN_MB', DEFAULT_MAX_RUN_BYTES, MIB),
            ),
        ),
        maxFileBytes: positiveNumber(
            options.maxFileBytes,
            configuredBytes(env, 'ARCHIVE_MAX_FILE_MB', DEFAULT_MAX_FILE_BYTES, MIB),
        ),
        maxFiles: Math.max(1, Math.floor(positiveNumber(
            options.maxFiles ?? env.ARCHIVE_MAX_FILES,
            DEFAULT_MAX_FILES,
        ))),
        maxAgeMs: maxAgeDays * 24 * 60 * 60 * 1000,
        minColdFileBytes: nonNegativeNumber(
            options.minColdFileBytes ??
            configuredBytes(env, 'ARCHIVE_COLD_FILE_MB', DEFAULT_COLD_FILE_BYTES, MIB),
            DEFAULT_COLD_FILE_BYTES,
        ),
        keepR2Source: options.deleteR2Source === undefined
            ? !isEnabled(env.ARCHIVE_DELETE_R2)
            : !options.deleteR2Source,
        telegramChannelName: options.telegramChannelName ?? env.ARCHIVE_TELEGRAM_CHANNEL ?? '',
        telegramMinIntervalMs: nonNegativeNumber(
            options.telegramMinIntervalMs ?? env.ARCHIVE_TELEGRAM_MIN_INTERVAL_MS,
            DEFAULT_TELEGRAM_MIN_INTERVAL_MS,
        ),
        telegramMaxAttempts: Math.max(1, Math.floor(positiveNumber(
            options.telegramMaxAttempts ?? env.ARCHIVE_TELEGRAM_MAX_ATTEMPTS,
            DEFAULT_TELEGRAM_MAX_ATTEMPTS,
        ))),
        sleep: typeof options.sleep === 'function'
            ? options.sleep
            : delayMs => new Promise(resolve => setTimeout(resolve, delayMs)),
    };
}

async function assertArchiveSchema(db) {
    const identity = getD1BindingIdentity(db);
    if (schemaCache.get(identity)) return;
    const result = await db.prepare(`PRAGMA table_info(${ARCHIVE_OBJECTS_TABLE})`).all();
    const columns = new Set((result?.results || []).map(row => String(row.name)));
    const required = [
        'id',
        'size_bytes',
        'archived_at',
        'source_deleted_at',
        'transfer_state',
        'transfer_next_chunk',
        'transfer_manifest',
        'updated_at',
    ];
    if (!required.every(column => columns.has(column))) {
        throw new Error('Archive ledger schema is unavailable; apply database/index.sql');
    }
    schemaCache.set(identity, true);
}

async function readPhysicalR2Bytes(db) {
    const row = await db.prepare(`SELECT
        COALESCE((
            SELECT SUM(CAST(f.size_bytes AS INTEGER))
            FROM file_index AS f
            WHERE f.channel = ?
        ), 0)
        + COALESCE((
            SELECT SUM(a.size_bytes)
            FROM ${ARCHIVE_OBJECTS_TABLE} AS a
            WHERE a.source_deleted_at IS NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM file_index AS f
                  WHERE f.id = a.id AND f.channel = ?
              )
        ), 0) AS bytes`)
        .bind('CloudflareR2', 'CloudflareR2')
        .first();
    return Math.max(0, Number(row?.bytes) || 0);
}

function normalizeCandidateRows(rows) {
    return (rows?.results || []).filter(row =>
        typeof row.id === 'string' &&
        row.id.length > 0 &&
        row.id.length <= 1024 &&
        !row.id.startsWith('manage@'));
}

async function readCandidates(db, cutoff, minColdFileBytes, limit) {
    const rows = await db.prepare(`SELECT
        f.id,
        CAST(f.size_bytes AS INTEGER) AS size,
        CAST(f.ts AS INTEGER) AS ts,
        a.transfer_state AS transfer_state,
        a.transfer_next_chunk AS transfer_next_chunk
        FROM file_index AS f
        LEFT JOIN ${ARCHIVE_OBJECTS_TABLE} AS a ON a.id = f.id
        WHERE f.channel = ? AND (f.ts < ? OR f.size_bytes >= ?)
        ORDER BY
            CASE WHEN a.transfer_state IN (?, ?) THEN 0 ELSE 1 END,
            f.ts ASC,
            f.id ASC
        LIMIT ?`)
        .bind(
            'CloudflareR2',
            cutoff,
            minColdFileBytes,
            UPLOADING_STATE,
            METADATA_WRITTEN_STATE,
            limit,
        )
        .all();
    return normalizeCandidateRows(rows);
}

async function readOldestCandidates(db, limit) {
    const rows = await db.prepare(`SELECT
        f.id,
        CAST(f.size_bytes AS INTEGER) AS size,
        CAST(f.ts AS INTEGER) AS ts,
        a.transfer_state AS transfer_state,
        a.transfer_next_chunk AS transfer_next_chunk
        FROM file_index AS f
        LEFT JOIN ${ARCHIVE_OBJECTS_TABLE} AS a ON a.id = f.id
        WHERE f.channel = ?
        ORDER BY
            CASE WHEN a.transfer_state IN (?, ?) THEN 0 ELSE 1 END,
            f.ts ASC,
            f.id ASC
        LIMIT ?`)
        .bind(
            'CloudflareR2',
            UPLOADING_STATE,
            METADATA_WRITTEN_STATE,
            limit,
        )
        .all();
    return normalizeCandidateRows(rows);
}

function selectTelegramChannel(uploadConfig, requestedName = '') {
    const channels = Array.isArray(uploadConfig?.telegram?.channels)
        ? uploadConfig.telegram.channels
        : [];
    if (requestedName) {
        return channels.find(channel => channel?.name === requestedName) || null;
    }
    return channels.find(channel => channel?.botToken && channel?.chatId) || null;
}

function createTelegramSendPolicy(options) {
    let lastStartedAt = Number.NEGATIVE_INFINITY;

    return async function send(tgApi, blob, chatId, fileName) {
        for (let attempt = 0; attempt < options.telegramMaxAttempts; attempt++) {
            // Leave one request for getFile if this attempt succeeds. Failed
            // attempts still consume the invocation's external-call budget.
            options.telegramRequests.ensure(2);
            const waitMs = Math.max(
                0,
                lastStartedAt + options.telegramMinIntervalMs - Date.now(),
            );
            if (waitMs > 0) await options.sleep(waitMs);
            lastStartedAt = Date.now();

            try {
                options.telegramRequests.consume();
                const response = await tgApi.sendFile(
                    blob,
                    chatId,
                    'sendDocument',
                    'document',
                    '',
                    fileName,
                );
                const fileInfo = tgApi.getFileInfo(response);
                if (!fileInfo?.file_id || !Number.isSafeInteger(Number(fileInfo.file_size))) {
                    return {
                        success: false,
                        retryable: false,
                        error: 'Telegram returned invalid file information',
                    };
                }
                return { success: true, fileInfo };
            } catch (error) {
                const retryAfter = Number(error?.retryAfter || 0);
                if (retryAfter > 0 || Number(error?.status) === 429) {
                    return {
                        success: false,
                        retryable: false,
                        rateLimited: true,
                        retryAfter,
                        error: `Telegram rate limit${retryAfter > 0 ? ` (retry_after=${retryAfter}s)` : ''}`,
                    };
                }

                const retryable = Number(error?.status || 0) >= 500 ||
                    /timeout|network|fetch|socket|econn|etimedout/i.test(String(error?.message || ''));
                if (!retryable || attempt === options.telegramMaxAttempts - 1) {
                    return {
                        success: false,
                        retryable,
                        status: Number(error?.status || 0),
                        error: String(error?.description || error?.message || 'Telegram upload failed').slice(0, 300),
                    };
                }
                await options.sleep(Math.min(4000, 500 * (2 ** attempt)));
            }
        }

        return { success: false, retryable: false, error: 'Telegram upload failed' };
    };
}

async function readR2Range(bucket, fileId, offset, length) {
    const object = await bucket.get(fileId, {
        range: { offset, length },
    });
    if (!object) throw new Error('R2 object not found');
    if (!object.body) throw new Error('R2 range response has no body');

    const buffer = typeof object.arrayBuffer === 'function'
        ? await object.arrayBuffer()
        : await new Response(object.body).arrayBuffer();
    if (buffer.byteLength !== length) {
        throw new Error(`R2 range size mismatch: expected ${length}, got ${buffer.byteLength}`);
    }
    return buffer;
}

function safeChunkFileName(fileName, index, totalChunks) {
    const base = String(fileName || 'archived-file').split('/').pop().slice(0, 180) || 'archived-file';
    if (totalChunks === 1) return base;
    return `${base}.part${String(index).padStart(3, '0')}`;
}

async function channelFingerprint(channel) {
    const value = [
        String(channel?.botToken || ''),
        String(channel?.chatId || ''),
        String(channel?.proxyUrl || ''),
    ].join('\0');

    if (globalThis.crypto?.subtle) {
        const digest = await globalThis.crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(value),
        );
        return [...new Uint8Array(digest)]
            .map(byte => byte.toString(16).padStart(2, '0'))
            .join('')
            .slice(0, 32);
    }

    let hash = 2166136261;
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return `fallback-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function parseTransferManifest(raw, fileSize) {
    let chunks;
    try {
        chunks = JSON.parse(raw || '[]');
    } catch {
        return null;
    }
    if (!Array.isArray(chunks) || chunks.length > MAX_MANIFEST_CHUNKS) return null;
    if (chunks.length === 0) {
        return {
            chunks: [],
            chunkBytes: null,
            channelKey: '',
            uploadedBytes: 0,
        };
    }

    // Older archive-checkpoint manifests omitted chunkBytes. A chunked
    // manifest still identifies that value through its first 16 MiB part.
    const chunkBytes = Number(chunks[0]?.chunkBytes ?? chunks[0]?.size);
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 ||
        chunkBytes > TELEGRAM_CHUNK_BYTES) {
        return null;
    }
    const totalChunks = Math.ceil(fileSize / chunkBytes);
    if (!Number.isSafeInteger(totalChunks) || totalChunks <= 0 ||
        totalChunks > MAX_MANIFEST_CHUNKS || chunks.length > totalChunks) {
        return null;
    }

    const channelKey = typeof chunks[0]?.channelKey === 'string'
        ? chunks[0].channelKey
        : '';
    let uploadedBytes = 0;
    for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index];
        const expectedSize = Math.min(
            chunkBytes,
            fileSize - index * chunkBytes,
        );
        if (Number(chunk?.index) !== index ||
            typeof chunk.fileId !== 'string' ||
            !chunk.fileId ||
            Number(chunk.size) !== expectedSize ||
            (chunk.verified !== undefined && typeof chunk.verified !== 'boolean') ||
            (chunk.chunkBytes !== undefined && Number(chunk.chunkBytes) !== chunkBytes) ||
            (chunk.channelKey !== undefined && String(chunk.channelKey) !== channelKey)) {
            return null;
        }
        uploadedBytes += expectedSize;
    }

    return {
        chunks: chunks.map(chunk => ({
            index: Number(chunk.index),
            fileId: chunk.fileId,
            size: Number(chunk.size),
            fileName: typeof chunk.fileName === 'string' ? chunk.fileName : '',
            chunkBytes,
            channelKey,
            // Manifests written before the two-phase checkpoint always reached
            // this point after getFile succeeded, so their default is verified.
            verified: chunk.verified !== false,
        })),
        chunkBytes,
        channelKey,
        uploadedBytes,
    };
}

async function readArchiveState(db, fileId) {
    const row = await db.prepare(`SELECT
        id,
        size_bytes,
        archived_at,
        source_deleted_at,
        transfer_state,
        transfer_next_chunk,
        transfer_manifest,
        updated_at
        FROM ${ARCHIVE_OBJECTS_TABLE}
        WHERE id = ?`)
        .bind(fileId)
        .first();
    if (!row) return null;

    const size = Number(row.size_bytes);
    const manifest = parseTransferManifest(row.transfer_manifest, size);
    return {
        id: row.id,
        size,
        archivedAt: Number(row.archived_at) || 0,
        sourceDeletedAt: row.source_deleted_at === null
            ? null
            : Number(row.source_deleted_at) || 0,
        state: String(row.transfer_state || ''),
        nextChunk: Number(row.transfer_next_chunk) || 0,
        manifest,
        updatedAt: Number(row.updated_at) || 0,
    };
}

async function createArchiveState(db, fileId, size, archivedAt, timestamp) {
    await db.prepare(`INSERT INTO ${ARCHIVE_OBJECTS_TABLE}
        (id, size_bytes, archived_at, source_deleted_at, transfer_state,
         transfer_next_chunk, transfer_manifest, updated_at)
        VALUES (?, ?, ?, NULL, ?, 0, '[]', ?)
        ON CONFLICT(id) DO NOTHING`)
        .bind(fileId, size, archivedAt, UPLOADING_STATE, timestamp)
        .run();
    return readArchiveState(db, fileId);
}

async function saveArchiveProgress(db, fileId, state, manifest, timestamp) {
    await db.prepare(`UPDATE ${ARCHIVE_OBJECTS_TABLE}
        SET transfer_state = ?,
            transfer_next_chunk = ?,
            transfer_manifest = ?,
            updated_at = ?
        WHERE id = ?`)
        .bind(
            state,
            manifest.length,
            JSON.stringify(manifest),
            timestamp,
            fileId,
        )
        .run();
}

async function markArchiveMetadataWritten(db, fileId, manifest, timestamp) {
    await saveArchiveProgress(
        db,
        fileId,
        METADATA_WRITTEN_STATE,
        manifest,
        timestamp,
    );
}

async function markArchiveComplete(db, fileId, manifest, timestamp) {
    await saveArchiveProgress(db, fileId, COMPLETE_STATE, manifest, timestamp);
}

async function markArchiveSourceDeleted(db, fileId, deletedAt) {
    await db.prepare(`UPDATE ${ARCHIVE_OBJECTS_TABLE}
        SET source_deleted_at = COALESCE(source_deleted_at, ?),
            updated_at = ?
        WHERE id = ?`)
        .bind(deletedAt, deletedAt, fileId)
        .run();
}

function buildArchivedMetadata({
    metadata,
    fileSize,
    channel,
    archivedAt,
    manifest,
}) {
    const updatedMetadata = {
        ...metadata,
        Channel: 'TelegramNew',
        ChannelName: channel.name,
        FileSize: (fileSize / MIB).toFixed(2),
        FileSizeBytes: fileSize,
        ArchivedFrom: 'CloudflareR2',
        ArchivedAt: archivedAt,
    };
    delete updatedMetadata.TgFileId;
    delete updatedMetadata.TotalChunks;
    delete updatedMetadata.IsChunked;

    let storedValue = '';
    if (manifest.length > 1) {
        updatedMetadata.IsChunked = true;
        updatedMetadata.TotalChunks = manifest.length;
        storedValue = JSON.stringify(manifest.map(chunk => ({
            index: chunk.index,
            fileId: chunk.fileId,
            size: chunk.size,
            chunkBytes: chunk.chunkBytes,
        })));
    } else {
        updatedMetadata.TgFileId = manifest[0].fileId;
    }

    cleanPersistedMetadataInPlace(updatedMetadata);
    return { metadata: updatedMetadata, value: storedValue };
}

async function persistFinalizedMetadata({
    db,
    dbIndex,
    coverage,
    fileId,
    fileSize,
    metadata,
    channel,
    archivedAt,
    manifest,
    timestamp,
}) {
    const finalized = buildArchivedMetadata({
        metadata,
        fileSize,
        channel,
        archivedAt,
        manifest,
    });

    // KV is the readable metadata source. D1 is updated only after KV points
    // at a complete Telegram identity so an interrupted finalization never
    // makes /file route through R2 and Telegram at the same time.
    await db.put(fileId, finalized.value, { metadata: finalized.metadata });
    await markArchiveMetadataWritten(
        dbIndex,
        fileId,
        manifest,
        timestamp,
    );
    await updateArchiveIndex(dbIndex, fileId, finalized.metadata, coverage);
    await markArchiveComplete(dbIndex, fileId, manifest, timestamp);
    return finalized.metadata;
}

async function updateArchiveIndex(dbIndex, fileId, metadata, coverage) {
    // Use the same transaction gate and mutation fence as online changes.
    // If migration pauses the index, the durable metadata_written checkpoint
    // keeps finalization retryable on the next enabled archive run.
    await applyIndexOperationsWithReceipts(dbIndex, [createIndexOperation('add', {
        fileId,
        metadata,
    })], { coverage });
}

function validArchivedIdentity(record, metadata) {
    if (metadata?.IsChunked === true) {
        const manifest = parseTransferManifest(
            typeof record?.value === 'string' ? record.value : '',
            Number(metadata.FileSizeBytes) || 0,
        );
        return Boolean(manifest && manifest.chunks.length === Number(metadata.TotalChunks));
    }
    return typeof metadata?.TgFileId === 'string' && metadata.TgFileId.length > 0;
}

async function transferToTelegram({
    db,
    dbIndex,
    bucket,
    fileId,
    metadata,
    fileSize,
    channel,
    options,
    send,
    transferState,
    runBudget,
}) {
    const timestamp = options.now();
    const credentialKey = await channelFingerprint(channel);
    let state = transferState;

    if (!state) {
        options.d1Budget.ensure(2 + 2 + options.finalizationQueries + 1);
        state = await createArchiveState(
            dbIndex,
            fileId,
            fileSize,
            timestamp,
            timestamp,
        );
    }
    if (!state) {
        return {
            status: 'failed',
            code: 'ARCHIVE_STATE_UNAVAILABLE',
            consumedBytes: 0,
        };
    }
    if (state.sourceDeletedAt !== null) {
        return {
            status: 'failed',
            code: 'SOURCE_ACCOUNTING_CONFLICT',
            consumedBytes: 0,
        };
    }
    if (state.size !== fileSize) {
        return {
            status: 'failed',
            code: 'ARCHIVE_CHECKPOINT_SIZE_MISMATCH',
            consumedBytes: 0,
            expectedSize: state.size,
            actualSize: fileSize,
        };
    }
    if (!state.manifest) {
        return {
            status: 'failed',
            code: 'ARCHIVE_CHECKPOINT_CORRUPT',
            consumedBytes: 0,
        };
    }
    if (state.manifest.chunks.length > 0 &&
        state.manifest.channelKey &&
        state.manifest.channelKey !== credentialKey) {
        return {
            status: 'failed',
            code: 'ARCHIVE_CHANNEL_CHANGED',
            consumedBytes: 0,
        };
    }

    const chunkBytes = state.manifest.chunkBytes ||
        Math.min(TELEGRAM_CHUNK_BYTES, options.maxRunBytes);
    const totalChunks = Math.ceil(fileSize / chunkBytes);
    if (!Number.isSafeInteger(totalChunks) || totalChunks <= 0 ||
        totalChunks > MAX_MANIFEST_CHUNKS) {
        return {
            status: 'failed',
            code: 'ARCHIVE_CHUNK_COUNT_LIMIT',
            consumedBytes: 0,
        };
    }

    const manifest = state.manifest.chunks.map(chunk => ({
        ...chunk,
        chunkBytes,
        channelKey: state.manifest.channelKey || credentialKey,
        verified: chunk.verified !== false,
    }));
    let uploadedThisRun = 0;
    const tgApi = new TelegramAPI(channel.botToken, channel.proxyUrl || '');

    // A Telegram document is accepted before getFile can verify it. Verify any
    // checkpointed upload first so an interrupted verification never causes the
    // same R2 range to be sent again.
    for (let index = 0; index < manifest.length; index++) {
        const chunk = manifest[index];
        if (chunk.verified) continue;

        options.d1Budget.ensure(1 + options.finalizationQueries + 1);
        options.telegramRequests.consume();
        const filePath = await tgApi.getFilePath(chunk.fileId);
        if (!filePath) {
            return {
                status: 'failed',
                code: 'TELEGRAM_GET_FILE_FAILED',
                error: `Telegram getFile verification failed for checkpointed chunk ${index}`,
                consumedBytes: uploadedThisRun,
                uploadedChunks: manifest.length,
                totalChunks,
            };
        }

        manifest[index] = { ...chunk, verified: true };
        try {
            await saveArchiveProgress(
                dbIndex,
                fileId,
                UPLOADING_STATE,
                manifest,
                options.now(),
            );
        } catch (error) {
            return {
                status: 'failed',
                code: 'ARCHIVE_CHECKPOINT_FAILED',
                error: errorMessage(error, channel),
                consumedBytes: uploadedThisRun,
                uploadedChunks: manifest.length,
                totalChunks,
            };
        }
    }

    while (manifest.length < totalChunks) {
        const index = manifest.length;
        const offset = index * chunkBytes;
        const length = Math.min(chunkBytes, fileSize - offset);
        if (runBudget.used + length > runBudget.limit) {
            return {
                status: 'budget_exhausted',
                code: 'CHUNK_EXCEEDS_RUN_BUDGET',
                consumedBytes: uploadedThisRun,
                chunkBytes,
                requiredBytes: length,
                remainingBytes: Math.max(0, runBudget.limit - runBudget.used),
                uploadedChunks: manifest.length,
                totalChunks,
                uploadedBytes: manifest.reduce((sum, chunk) => sum + chunk.size, 0),
            };
        }

        // The two checkpoint writes and publication tail must fit before
        // Telegram accepts a new reference. Scheduled index work has already
        // finished, so this remaining budget cannot be consumed in parallel.
        options.d1Budget.ensure(2 + options.finalizationQueries + 1);
        options.telegramRequests.ensure(2);

        const bytes = await readR2Range(bucket, fileId, offset, length);
        runBudget.used += length;
        uploadedThisRun += length;
        const blob = new Blob([bytes], { type: 'application/octet-stream' });
        const fileName = safeChunkFileName(metadata.FileName || fileId, index, totalChunks);
        const result = await send(tgApi, blob, channel.chatId, fileName);
        if (!result.success) {
            return {
                status: result.rateLimited ? 'rate_limited' : 'failed',
                code: result.rateLimited
                    ? 'TELEGRAM_RATE_LIMITED'
                    : 'TELEGRAM_UPLOAD_FAILED',
                error: result.error,
                retryAfter: result.retryAfter || 0,
                consumedBytes: uploadedThisRun,
                uploadedChunks: manifest.length,
                totalChunks,
            };
        }

        const uploadedSize = Number(result.fileInfo.file_size);
        if (uploadedSize !== length) {
            return {
                status: 'failed',
                code: 'TELEGRAM_CHUNK_SIZE_MISMATCH',
                error: `Telegram size mismatch for chunk ${index}: expected ${length}, got ${uploadedSize}`,
                consumedBytes: uploadedThisRun,
                uploadedChunks: manifest.length,
                totalChunks,
            };
        }

        // Persist the only copy of Telegram's returned file_id before any
        // verification or further R2 work. If getFile or the verification
        // checkpoint then fails, the next run resumes from this pending chunk.
        const uploadedChunk = {
            index,
            fileId: result.fileInfo.file_id,
            size: uploadedSize,
            fileName,
            chunkBytes,
            channelKey: credentialKey,
            verified: false,
        };
        manifest.push(uploadedChunk);
        try {
            await saveArchiveProgress(
                dbIndex,
                fileId,
                UPLOADING_STATE,
                manifest,
                options.now(),
            );
        } catch (error) {
            return {
                status: 'failed',
                code: 'ARCHIVE_CHECKPOINT_FAILED',
                error: errorMessage(error, channel),
                consumedBytes: uploadedThisRun,
                uploadedChunks: manifest.length,
                totalChunks,
            };
        }

        options.telegramRequests.consume();
        const filePath = await tgApi.getFilePath(result.fileInfo.file_id);
        if (!filePath) {
            return {
                status: 'failed',
                code: 'TELEGRAM_GET_FILE_FAILED',
                error: `Telegram getFile verification failed for chunk ${index}`,
                consumedBytes: uploadedThisRun,
                uploadedChunks: manifest.length,
                totalChunks,
            };
        }

        manifest[index] = { ...uploadedChunk, verified: true };
        try {
            await saveArchiveProgress(
                dbIndex,
                fileId,
                UPLOADING_STATE,
                manifest,
                options.now(),
            );
        } catch (error) {
            return {
                status: 'failed',
                code: 'ARCHIVE_CHECKPOINT_FAILED',
                error: errorMessage(error, channel),
                consumedBytes: uploadedThisRun,
                uploadedChunks: manifest.length,
                totalChunks,
            };
        }
    }

    const archivedAt = state.archivedAt || timestamp;
    options.d1Budget.ensure(options.finalizationQueries + 1);
    const archivedMetadata = await persistFinalizedMetadata({
        db,
        dbIndex,
        coverage: options.indexCoverage,
        fileId,
        fileSize,
        metadata,
        channel,
        archivedAt,
        manifest,
        timestamp: options.now(),
    });

    return {
        status: 'migrated',
        consumedBytes: uploadedThisRun,
        uploadedThisRun,
        uploadedChunks: manifest.length,
        totalChunks,
        chunkBytes,
        manifest,
        metadata: archivedMetadata,
        resumed: state.manifest.chunks.length > 0,
    };
}

function errorMessage(error, channel) {
    let message = String(error?.description || error?.message || error || 'Archive failed');
    if (channel?.botToken) {
        message = message.split(String(channel.botToken)).join('[redacted]');
    }
    return message.slice(0, 300);
}

async function ensureCompleteState({
    dbIndex,
    fileId,
    fileSize,
    archivedAt,
    manifest,
    timestamp,
}) {
    let state = await readArchiveState(dbIndex, fileId);
    if (!state) {
        await createArchiveState(
            dbIndex,
            fileId,
            fileSize,
            archivedAt,
            timestamp,
        );
        state = await readArchiveState(dbIndex, fileId);
    }
    if (!state || state.size !== fileSize || state.sourceDeletedAt !== null) {
        throw new Error('Archive ledger does not match the archived object');
    }
    await markArchiveComplete(dbIndex, fileId, manifest, timestamp);
}

async function removeR2Source({
    dbIndex,
    bucket,
    fileId,
    channel,
    budget = null,
}) {
    // Check accounting capacity before deleting a retained source.
    budget?.ensure();
    try {
        await bucket.delete(fileId);
    } catch (error) {
        return {
            deleted: false,
            error: errorMessage(error, channel),
        };
    }

    try {
        await markArchiveSourceDeleted(dbIndex, fileId, Date.now());
        return { deleted: true };
    } catch (error) {
        return {
            deleted: true,
            accountingError: errorMessage(error, channel),
        };
    }
}

function archivePlanFromState(state, fileSize, maxRunBytes) {
    const chunkBytes = state?.manifest?.chunkBytes ||
        Math.min(TELEGRAM_CHUNK_BYTES, maxRunBytes);
    const totalChunks = Math.ceil(fileSize / chunkBytes);
    const uploadedChunks = state?.manifest?.chunks.length || 0;
    let uploadBytes = 0;
    for (let index = uploadedChunks; index < totalChunks; index++) {
        uploadBytes += Math.min(chunkBytes, fileSize - index * chunkBytes);
    }
    return { chunkBytes, totalChunks, uploadedChunks, uploadBytes };
}

async function processCandidate({
    db,
    dbIndex,
    bucket,
    candidate,
    channel,
    options,
    send,
    remainingRunBytes,
}) {
    const record = await db.getWithMetadata(candidate.id);
    if (!record || (record.value === null && record.metadata === null)) {
        return { status: 'skipped', code: 'METADATA_MISSING', consumedBytes: 0 };
    }

    const metadata = record.metadata && typeof record.metadata === 'object'
        ? { ...record.metadata }
        : {};
    const archivedBefore = metadata.Channel === 'TelegramNew' &&
        metadata.ArchivedFrom === 'CloudflareR2';
    if (metadata.Channel !== 'CloudflareR2' && !archivedBefore) {
        return {
            status: 'skipped',
            code: 'CHANNEL_CHANGED',
            channel: String(metadata.Channel || ''),
            consumedBytes: 0,
        };
    }

    let head = null;
    if (typeof bucket.head === 'function') {
        head = await bucket.head(candidate.id);
        if (!head) return {
            status: 'skipped',
            code: 'R2_OBJECT_MISSING',
            consumedBytes: 0,
        };
    }

    const fileSize = Number(
        head?.size ??
        metadata.FileSizeBytes ??
        candidate.size,
    );
    if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
        return { status: 'skipped', code: 'INVALID_SIZE', consumedBytes: 0 };
    }
    if (fileSize > options.maxFileBytes) {
        return {
            status: 'skipped',
            code: 'FILE_EXCEEDS_ARCHIVE_LIMIT',
            size: fileSize,
            consumedBytes: 0,
        };
    }

    const state = await readArchiveState(dbIndex, candidate.id);
    if (state && state.size !== fileSize) {
        return {
            status: 'failed',
            code: 'ARCHIVE_CHECKPOINT_SIZE_MISMATCH',
            expectedSize: state.size,
            actualSize: fileSize,
            consumedBytes: 0,
        };
    }

    if (options.dryRun) {
        const plan = archivedBefore
            ? { chunkBytes: 0, totalChunks: 0, uploadedChunks: 0, uploadBytes: 0 }
            : archivePlanFromState(state, fileSize, options.maxRunBytes);
        return {
            status: 'planned',
            size: fileSize,
            mode: plan.totalChunks > 1 ? 'chunked' : 'direct',
            chunks: plan.totalChunks,
            uploadedChunks: plan.uploadedChunks,
            uploadBytes: plan.uploadBytes,
            withinRunBudget: plan.uploadBytes <= remainingRunBytes,
            consumedBytes: 0,
        };
    }

    if (archivedBefore) {
        if (!validArchivedIdentity(record, metadata)) {
            return {
                status: 'failed',
                code: 'ARCHIVED_METADATA_INCOMPLETE',
                consumedBytes: 0,
            };
        }
        const manifest = metadata.IsChunked === true
            ? parseTransferManifest(record.value, fileSize)?.chunks || []
            : [{
                index: 0,
                fileId: metadata.TgFileId,
                size: fileSize,
                fileName: metadata.FileName || candidate.id,
                chunkBytes: fileSize,
                channelKey: '',
            }];
        options.d1Budget.ensure(8 + (options.keepR2Source ? 0 : 1));
        await ensureCompleteState({
            dbIndex,
            fileId: candidate.id,
            fileSize,
            archivedAt: Number(metadata.ArchivedAt) || options.now(),
            manifest,
            timestamp: options.now(),
        });
        await updateArchiveIndex(
            dbIndex,
            candidate.id,
            metadata,
            options.indexCoverage,
        );

        let sourceDeleted = false;
        if (!options.keepR2Source) {
            const deleted = await removeR2Source({
                dbIndex,
                bucket,
                fileId: candidate.id,
                channel,
                budget: options.d1Budget,
            });
            if (!deleted.deleted) {
                return {
                    status: 'partial',
                    code: 'SOURCE_DELETE_FAILED',
                    size: fileSize,
                    sourceDeleted: false,
                    error: deleted.error,
                    consumedBytes: 0,
                    metadataUpdated: false,
                    indexUpdated: true,
                };
            }
            sourceDeleted = true;
        }

        return {
            status: 'migrated',
            size: fileSize,
            mode: metadata.IsChunked === true ? 'chunked' : 'direct',
            chunks: Number(metadata.TotalChunks) || 1,
            sourceDeleted,
            reconciled: true,
            resumed: true,
            consumedBytes: 0,
            uploadedThisRun: 0,
            metadataUpdated: false,
            indexUpdated: true,
        };
    }

    const runBudget = {
        used: 0,
        limit: remainingRunBytes,
    };
    let outcome;
    try {
        outcome = await transferToTelegram({
            db,
            dbIndex,
            bucket,
            fileId: candidate.id,
            metadata,
            fileSize,
            channel,
            options,
            send,
            transferState: state,
            runBudget,
        });
    } catch (error) {
        if (isArchiveBudgetError(error)) {
            return { ...budgetExhaustedOutcome(error, runBudget.used), size: fileSize };
        }
        return {
            status: 'failed',
            code: 'ARCHIVE_FAILED',
            error: errorMessage(error, channel),
            consumedBytes: runBudget.used,
        };
    }

    if (outcome.status !== 'migrated') {
        return { ...outcome, size: fileSize };
    }

    let sourceDeleted = false;
    if (!options.keepR2Source) {
        const deleted = await removeR2Source({
            dbIndex,
            bucket,
            fileId: candidate.id,
            channel,
            budget: options.d1Budget,
        });
        if (!deleted.deleted) {
            return {
                status: 'partial',
                code: 'SOURCE_DELETE_FAILED',
                size: fileSize,
                mode: outcome.totalChunks > 1 ? 'chunked' : 'direct',
                chunks: outcome.totalChunks,
                sourceDeleted: false,
                error: deleted.error,
                consumedBytes: outcome.consumedBytes,
                uploadedThisRun: outcome.uploadedThisRun,
                metadataUpdated: true,
                indexUpdated: true,
            };
        }
        if (deleted.accountingError) {
            return {
                status: 'partial',
                code: 'SOURCE_ACCOUNTING_UPDATE_FAILED',
                size: fileSize,
                mode: outcome.totalChunks > 1 ? 'chunked' : 'direct',
                chunks: outcome.totalChunks,
                sourceDeleted: true,
                error: deleted.accountingError,
                consumedBytes: outcome.consumedBytes,
                uploadedThisRun: outcome.uploadedThisRun,
                metadataUpdated: true,
                indexUpdated: true,
            };
        }
        sourceDeleted = true;
    }

    return {
        status: 'migrated',
        size: fileSize,
        mode: outcome.totalChunks > 1 ? 'chunked' : 'direct',
        chunks: outcome.totalChunks,
        sourceDeleted,
        reconciled: false,
        resumed: outcome.resumed,
        consumedBytes: outcome.consumedBytes,
        uploadedThisRun: outcome.uploadedThisRun,
        metadataUpdated: true,
        indexUpdated: true,
    };
}

/**
 * Move aged R2 files to Telegram. The task is opt-in and durable: the ledger
 * checkpoints every 16 MiB chunk, so a later Cron invocation resumes the same
 * object rather than skipping it because the whole file exceeds the run budget.
 *
 * ARCHIVE_COLD_FILES=true enables the task.
 * ARCHIVE_DELETE_R2=true is required to reclaim physical R2 capacity.
 */
export async function archiveColdFiles(env, options = {}) {
    env = withD1QueryBudget(env || {});
    const config = resolveOptions(env || {}, options);
    config.d1Budget = getD1QueryBudget(env);
    config.telegramRequests = createTelegramRequestBudget();
    config.mainMetadataUsesD1 = checkDatabaseConfig(env).usingD1;
    config.finalizationQueries = 4 + (config.mainMetadataUsesD1 ? 1 : 0) +
        (config.keepR2Source ? 0 : 1);
    const initialD1Queries = config.d1Budget.used;
    const startedAt = config.now();
    const result = {
        enabled: config.enabled,
        success: true,
        skipped: false,
        dryRun: config.dryRun,
        startedAt,
        finishedAt: startedAt,
        stoppedReason: config.enabled ? null : 'disabled',
        targetBytes: config.targetBytes,
        targetReachable: !config.keepR2Source,
        keepR2Source: config.keepR2Source,
        coldFileThresholdBytes: config.minColdFileBytes,
        maxFileBytes: config.maxFileBytes,
        maxFiles: config.maxFiles,
        budget: {
            maxRunBytes: config.maxRunBytes,
            chunkBytes: Math.min(TELEGRAM_CHUNK_BYTES, config.maxRunBytes),
            usedBytes: 0,
            remainingBytes: config.maxRunBytes,
            maxD1Queries: config.d1Budget.limit,
            usedD1Queries: 0,
            remainingD1Queries: config.d1Budget.remaining,
            maxTelegramRequests: config.telegramRequests.limit,
            usedTelegramRequests: 0,
        },
        r2BytesBefore: null,
        r2BytesAfter: null,
        logicalFreedBytes: 0,
        physicalReclaimedBytes: 0,
        sourceCleanup: null,
        indexCoverage: null,
        sourceAccounting: null,
        r2BytesCoverage: null,
        r2BytesComplete: null,
        migrated: [],
        inProgress: [],
        skippedCandidates: [],
        failed: [],
    };
    const finish = () => {
        result.budget.usedD1Queries = config.d1Budget.used - initialD1Queries;
        result.budget.remainingD1Queries = config.d1Budget.remaining;
        result.budget.usedTelegramRequests = config.telegramRequests.used;
        result.finishedAt = config.now();
        return result;
    };

    if (!config.enabled) return finish();
    if (!env?.img_index || typeof env.img_index.prepare !== 'function') {
        result.success = false;
        result.stoppedReason = 'D1_INDEX_UNAVAILABLE';
        result.finishedAt = config.now();
        return finish();
    }
    if (!env?.img_r2 || typeof env.img_r2.get !== 'function') {
        result.success = false;
        result.stoppedReason = 'R2_UNAVAILABLE';
        result.finishedAt = config.now();
        return finish();
    }

    try {
        config.d1Budget.ensure(5);
        const db = getDatabase(env);
        const dbIndex = env.img_index;

        const coverage = await getIndexCoverage(dbIndex);
        config.indexCoverage = coverage;
        result.indexCoverage = coverage.mode;
        const partialCoverage = isHybridCoverage(coverage);

        // Full mode retains the original complete-snapshot safety gate.
        // Hybrid mode can archive the rows D1 has indexed, but D1 cannot give
        // a complete R2 total and therefore must not drive the capacity target.
        if (!coverage.ready || coverage.schemaVersion !== INDEX_SCHEMA_VERSION) {
            result.skipped = true;
            result.stoppedReason = 'INDEX_NOT_READY';
            result.finishedAt = config.now();
            return finish();
        }
        await assertArchiveSchema(dbIndex);

        result.sourceAccounting = partialCoverage ? 'partial' : 'complete';
        result.r2BytesCoverage = partialCoverage ? 'partial' : 'complete';
        result.r2BytesComplete = !partialCoverage;
        if (partialCoverage) {
            result.capacitySelectionSkipped = 'INDEX_COVERAGE_PARTIAL';
        }
        result.r2BytesBefore = await readPhysicalR2Bytes(dbIndex);
        const uploadConfig = await fetchUploadConfig(env);
        const telegramChannel = selectTelegramChannel(
            uploadConfig,
            String(config.telegramChannelName || ''),
        );
        if (!telegramChannel?.botToken || !telegramChannel?.chatId) {
            result.success = false;
            result.stoppedReason = 'TELEGRAM_CHANNEL_UNAVAILABLE';
            result.finishedAt = config.now();
            return finish();
        }

        const cutoff = startedAt - config.maxAgeMs;
        const candidateLimit = Math.min(100, Math.max(10, config.maxFiles * 10));
        const agedCandidates = await readCandidates(
            dbIndex,
            cutoff,
            config.minColdFileBytes,
            candidateLimit,
        );
        const send = createTelegramSendPolicy(config);
        let runBytes = 0;
        let completedFiles = 0;
        const seen = new Set();

        const processCandidates = async (candidates, selection) => {
            for (const candidate of candidates) {
                if (seen.has(candidate.id)) continue;
                seen.add(candidate.id);
                if (completedFiles >= config.maxFiles) {
                    result.stoppedReason = 'MAX_FILES';
                    return;
                }

                const remainingRunBytes = Math.max(0, config.maxRunBytes - runBytes);
                if (remainingRunBytes < MIN_RUN_BYTES) {
                    result.stoppedReason = 'RUN_BUDGET';
                    return;
                }

                let outcome;
                try {
                    config.d1Budget.ensure(2 + (config.mainMetadataUsesD1 ? 2 : 0));
                    outcome = await processCandidate({
                        db,
                        dbIndex,
                        bucket: env.img_r2,
                        candidate,
                        channel: telegramChannel,
                        options: config,
                        send,
                        remainingRunBytes,
                    });
                } catch (error) {
                    outcome = isArchiveBudgetError(error)
                        ? budgetExhaustedOutcome(error)
                        : {
                            status: 'failed',
                            code: 'ARCHIVE_FAILED',
                            error: errorMessage(error, telegramChannel),
                            consumedBytes: 0,
                        };
                }

                const consumedBytes = Math.max(0, Number(outcome.consumedBytes) || 0);
                runBytes += consumedBytes;
                result.budget.usedBytes = runBytes;
                result.budget.remainingBytes = Math.max(0, config.maxRunBytes - runBytes);

                if (outcome.status === 'budget_exhausted') {
                    result.inProgress.push({
                        id: candidate.id,
                        selection,
                        ...outcome,
                    });
                    result.stoppedReason = budgetStoppedReason(outcome.code);
                    result.deferred = true;
                    return;
                }

                if (outcome.status === 'migrated' || outcome.status === 'partial') {
                    const size = Number(outcome.size) || Math.max(0, Number(candidate.size));
                    result.logicalFreedBytes += size;
                    completedFiles += 1;
                    if (outcome.sourceDeleted) result.physicalReclaimedBytes += size;
                    result.migrated.push({ id: candidate.id, selection, ...outcome });
                    if (outcome.status === 'partial') {
                        result.success = false;
                        result.failed.push({
                            id: candidate.id,
                            code: outcome.code,
                            error: outcome.error,
                        });
                    }
                    continue;
                }

                if (outcome.status === 'skipped' || outcome.status === 'planned') {
                    result.skippedCandidates.push({
                        id: candidate.id,
                        selection,
                        ...outcome,
                    });
                    if (outcome.status === 'planned') {
                        completedFiles += 1;
                        runBytes += Math.min(
                            Math.max(0, Number(outcome.uploadBytes) || 0),
                            Math.max(0, config.maxRunBytes - runBytes),
                        );
                        result.budget.usedBytes = runBytes;
                        result.budget.remainingBytes = Math.max(
                            0,
                            config.maxRunBytes - runBytes,
                        );
                    }
                    continue;
                }

                result.success = false;
                result.failed.push({ id: candidate.id, selection, ...outcome });
                if (outcome.status === 'rate_limited') {
                    result.stoppedReason = 'TELEGRAM_RATE_LIMITED';
                    return;
                }
            }
        };

        await processCandidates(agedCandidates, 'aged');

        if (!config.keepR2Source &&
            !invocationStopped(result.stoppedReason)) {
            // Finish source deletions left by a crash after metadata/index
            // finalization. Run this after candidate repair so a row whose SQL
            // index still says R2 is repaired before its source is removed.
            result.sourceCleanup = await reconcileRetainedSources(env, {
                deleteRetained: true,
                limit: Math.min(100, config.maxFiles * 2),
            });
            result.physicalReclaimedBytes +=
                Number(result.sourceCleanup.reclaimedBytes) || 0;
            if (result.sourceCleanup.success === false) {
                result.success = false;
            }
        }

        if (!partialCoverage &&
            !invocationStopped(result.stoppedReason) &&
            completedFiles < config.maxFiles) {
            config.d1Budget.ensure(2);
            const usedAfterAged = await readPhysicalR2Bytes(dbIndex);
            if (usedAfterAged > config.targetBytes && config.keepR2Source) {
                result.capacitySelectionSkipped = 'R2_SOURCE_RETAINED';
            } else if (usedAfterAged > config.targetBytes) {
                const capacityCandidates = await readOldestCandidates(
                    dbIndex,
                    Math.min(100, candidateLimit + seen.size),
                );
                await processCandidates(capacityCandidates, 'capacity');
            }
        }

        if (result.stoppedReason === null) {
            result.stoppedReason = result.failed.length > 0
                ? 'COMPLETED_WITH_FAILURES'
                : 'COMPLETED';
        }
        if (config.d1Budget.remaining > 0) {
            result.r2BytesAfter = await readPhysicalR2Bytes(dbIndex);
            result.targetMet = partialCoverage
                ? null
                : result.r2BytesAfter <= config.targetBytes;
        } else {
            result.targetMet = null;
        }
        if (!config.keepR2Source && result.targetMet === false &&
            result.stoppedReason === 'COMPLETED') {
            result.stoppedReason = 'TARGET_NOT_REACHED';
        }
    } catch (error) {
        if (isArchiveBudgetError(error)) {
            result.deferred = true;
            result.stoppedReason = budgetStoppedReason(error.code);
        } else {
            result.success = false;
            result.stoppedReason = 'ARCHIVE_JOB_FAILED';
            result.failed.push({ code: 'JOB_FAILED', error: errorMessage(error) });
        }
    }

    return finish();
}

/**
 * Delete the retained R2 source for one ledger entry. This is intentionally
 * explicit: metadata deletion and management-file deletion can call it, while
 * the normal hourly archive task keeps the source unless ARCHIVE_DELETE_R2 is
 * enabled.
 */
export async function deleteArchivedSource(env, fileId) {
    if (!env?.img_index || typeof env.img_index.prepare !== 'function') {
        return {
            success: true,
            deleted: false,
            skipped: true,
            reason: 'ARCHIVE_LEDGER_UNAVAILABLE',
        };
    }
    if (!env?.img_r2 || typeof env.img_r2.delete !== 'function') {
        return {
            success: true,
            deleted: false,
            skipped: true,
            reason: 'R2_UNAVAILABLE',
        };
    }
    if (typeof fileId !== 'string' || !fileId || fileId.startsWith('manage@')) {
        return { success: false, deleted: false, reason: 'INVALID_FILE_ID' };
    }

    try {
        await assertArchiveSchema(env.img_index);
        const state = await readArchiveState(env.img_index, fileId);
        if (!state) {
            return { success: true, deleted: false, skipped: true, reason: 'NOT_ARCHIVED' };
        }
        if (state.sourceDeletedAt !== null) {
            return { success: true, deleted: false, skipped: true, reason: 'ALREADY_DELETED' };
        }

        if (typeof env.img_r2.head === 'function') {
            const head = await env.img_r2.head(fileId);
            if (!head) {
                await markArchiveSourceDeleted(env.img_index, fileId, Date.now());
                return {
                    success: true,
                    deleted: false,
                    skipped: true,
                    reason: 'SOURCE_NOT_FOUND',
                    accountingRepaired: true,
                };
            }
        }

        const deleted = await removeR2Source({
            dbIndex: env.img_index,
            bucket: env.img_r2,
            fileId,
            channel: null,
            budget: getD1QueryBudget(env),
        });
        if (!deleted.deleted) {
            return { success: false, deleted: false, reason: deleted.error };
        }
        return {
            success: true,
            deleted: true,
            accountingError: deleted.accountingError || null,
        };
    } catch (error) {
        if (/archive ledger schema is unavailable|no such table/i.test(String(error?.message || ''))) {
            return {
                success: true,
                deleted: false,
                skipped: true,
                reason: 'ARCHIVE_LEDGER_UNAVAILABLE',
            };
        }
        return {
            success: false,
            deleted: false,
            reason: errorMessage(error),
        };
    }
}

/**
 * Reconcile retained R2 sources without rebuilding or reintroducing SQL index
 * rows. Defaults are non-destructive: a missing KV metadata key is reported,
 * while deletion requires deleteOrphans or deleteRetained explicitly.
 */
export async function reconcileRetainedSources(env, options = {}) {
    env = withD1QueryBudget(env || {});
    const budget = getD1QueryBudget(env);
    const result = {
        success: true,
        dryRun: options.dryRun === true,
        examined: 0,
        repairedAccounting: 0,
        retained: 0,
        deletedOrphans: 0,
        deletedRetained: 0,
        reclaimedBytes: 0,
        skipped: [],
        failed: [],
    };
    if (!env?.img_index || typeof env.img_index.prepare !== 'function') {
        result.success = false;
        result.reason = 'D1_INDEX_UNAVAILABLE';
        return result;
    }
    if (!env?.img_r2 || typeof env.img_r2.head !== 'function' ||
        typeof env.img_r2.delete !== 'function') {
        result.success = false;
        result.reason = 'R2_UNAVAILABLE';
        return result;
    }

    try {
        if (budget.remaining < 3) {
            return { ...result, deferred: true, reason: 'D1_QUERY_BUDGET' };
        }
        if (!(await isIndexReady(env.img_index))) {
            return {
                ...result,
                skipped: [{ code: 'INDEX_NOT_READY' }],
                reason: 'INDEX_NOT_READY',
            };
        }
        await assertArchiveSchema(env.img_index);
        const db = getDatabase(env);
        const limit = Math.min(
            500,
            Math.max(1, Math.floor(positiveNumber(
                options.limit,
                DEFAULT_RECONCILE_LIMIT,
            ))),
        );
        const rows = await env.img_index.prepare(`SELECT
            a.id,
            a.size_bytes,
            a.archived_at,
            a.source_deleted_at,
            a.transfer_state,
            a.transfer_next_chunk,
            a.transfer_manifest,
            a.updated_at,
            f.channel AS index_channel
            FROM ${ARCHIVE_OBJECTS_TABLE} AS a
            LEFT JOIN file_index AS f ON f.id = a.id
            WHERE a.source_deleted_at IS NULL
              AND a.transfer_state IN (?, ?)
            ORDER BY a.updated_at ASC, a.id ASC
            LIMIT ?`)
            .bind(METADATA_WRITTEN_STATE, COMPLETE_STATE, limit)
            .all();

        for (const row of rows?.results || []) {
            // A main-D1 read can also expire an old key. Leave capacity for
            // that read/delete pair and for source-accounting persistence.
            if (budget.remaining < (checkDatabaseConfig(env).usingD1 ? 3 : 1)) {
                result.deferred = true;
                result.reason = 'D1_QUERY_BUDGET';
                break;
            }
            result.examined += 1;
            const fileId = row.id;
            try {
                const head = await env.img_r2.head(fileId);
                if (!head) {
                    if (!result.dryRun) {
                        await markArchiveSourceDeleted(env.img_index, fileId, Date.now());
                    }
                    result.repairedAccounting += 1;
                    continue;
                }

                const record = await db.getWithMetadata(fileId);
                const metadata = record?.metadata && typeof record.metadata === 'object'
                    ? record.metadata
                    : null;
                if (!metadata) {
                    if (options.deleteOrphans === true) {
                        if (!result.dryRun) {
                            const deleted = await removeR2Source({
                                dbIndex: env.img_index,
                                bucket: env.img_r2,
                                fileId,
                                channel: null,
                                budget,
                            });
                            if (!deleted.deleted) {
                                result.success = false;
                                result.failed.push({ id: fileId, code: 'DELETE_FAILED', error: deleted.error });
                                continue;
                            }
                        }
                        result.deletedOrphans += 1;
                        result.reclaimedBytes += Math.max(
                            0,
                            Number(row.size_bytes) || 0,
                        );
                    } else {
                        result.skipped.push({ id: fileId, code: 'METADATA_MISSING' });
                    }
                    continue;
                }

                const isArchivedRecord = metadata.Channel === 'TelegramNew' &&
                    metadata.ArchivedFrom === 'CloudflareR2';
                if (!isArchivedRecord) {
                    if (options.deleteOrphans === true) {
                        if (!result.dryRun) {
                            const deleted = await removeR2Source({
                                dbIndex: env.img_index,
                                bucket: env.img_r2,
                                fileId,
                                channel: null,
                                budget,
                            });
                            if (!deleted.deleted) {
                                result.success = false;
                                result.failed.push({ id: fileId, code: 'DELETE_FAILED', error: deleted.error });
                                continue;
                            }
                        }
                        result.deletedOrphans += 1;
                        result.reclaimedBytes += Math.max(
                            0,
                            Number(row.size_bytes) || 0,
                        );
                    } else {
                        result.skipped.push({ id: fileId, code: 'METADATA_NOT_ARCHIVED' });
                    }
                    continue;
                }

                if (row.index_channel !== 'TelegramNew') {
                    result.skipped.push({
                        id: fileId,
                        code: 'INDEX_NOT_ARCHIVED',
                    });
                    continue;
                }

                if (options.deleteRetained === true) {
                    if (!result.dryRun) {
                        const deleted = await removeR2Source({
                            dbIndex: env.img_index,
                            bucket: env.img_r2,
                            fileId,
                            channel: null,
                            budget,
                        });
                        if (!deleted.deleted) {
                            result.success = false;
                            result.failed.push({ id: fileId, code: 'DELETE_FAILED', error: deleted.error });
                            continue;
                        }
                    }
                    result.deletedRetained += 1;
                    result.reclaimedBytes += Math.max(
                        0,
                        Number(row.size_bytes) || 0,
                    );
                } else {
                    result.retained += 1;
                }
            } catch (error) {
                result.success = false;
                result.failed.push({
                    id: fileId,
                    code: 'RECONCILE_FAILED',
                    error: errorMessage(error),
                });
            }
        }
    } catch (error) {
        result.success = false;
        result.reason = errorMessage(error);
    }
    return result;
}
