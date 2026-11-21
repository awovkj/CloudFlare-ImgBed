#!/usr/bin/env node

/**
 * Resumable migration from KV v3/v2 buckets, the previous chunk index, or the
 * original single-key index into the dedicated D1 index database. Current KV
 * metadata is the file inventory; the old snapshot supplies legacy metadata.
 *
 * Usage:
 *   node scripts/migrate-index-to-d1.mjs --remote
 *   node scripts/migrate-index-to-d1.mjs --local
 *   node scripts/migrate-index-to-d1.mjs --remote --env dev
 *
 * The target D1 database must be bound to the Worker as `img_index` and passed
 * to `--database` if its name is not `cfbed-index`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
    INDEX_FILE_COLUMNS,
    INDEX_SCHEMA_VERSION,
    applyOperationToMap,
    extractIndexRow,
} from '../functions/utils/indexSql.js';

const INDEX_META_KEY = 'manage@index@meta';
const INDEX_KEY_PREFIX = 'manage@index';
const OPERATION_PREFIX = 'manage@index@operation_';
const PENDING_KEY = 'manage@index@pending';
const BUCKET_KEY_PREFIX = 'manage@index@bucket_';
const MIGRATION_STATE_ID = 'file_index';
const IMPORT_BATCH_SIZE = 100;
export const DEFAULT_MAX_FILES_PER_RUN = 10_000;
const DEFAULT_FILE_INDEX_COUNT = 6;
const DESTINATION_QUERY_PAGE_SIZE = 1000;
const MAX_D1_STATEMENT_BYTES = 90 * 1024;
const VALID_OPERATION_TYPES = new Set([
    'add',
    'remove',
    'move',
    'batch_add',
    'batch_remove',
    'batch_move',
]);

const isMainModule = process.argv[1] &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
    try {
        const args = parseArgs(process.argv.slice(2));
        if (args.help) {
            printHelp();
            process.exit(0);
        }
        if (args.local && args.remote) {
            throw new Error('Use either --local or --remote, not both.');
        }
        await main(args);
    } catch (error) {
        console.error(`\nMigration failed: ${error.message}`);
        console.error('No new ready marker was published. An active import stays at ready=0; rerun the same command to resume.');
        process.exitCode = 1;
    }
}

async function main(args) {
    const maxFilesPerRun = normalizeRunLimit(args.maxFilesPerRun);
    const scope = args.local ? '--local' : '--remote';
    const binding = args.kvBinding || 'img_url';
    const database = args.database || 'cfbed-index';
    const config = args.config ? ['--config', args.config] : [];
    const environment = args.env ? ['--env', args.env] : [];
    const persist = args.persistTo ? ['--persist-to', args.persistTo] : [];
    const wrangler = { scope, binding, database, config, environment, persist, rowsWritten: 0 };

    await assertFullIndexMigrationAllowed(wrangler);

    console.log(`Migrating KV binding ${binding} to D1 database ${database} (${args.local ? 'local' : 'remote'}).`);
    console.log('Migration reads every KV index chunk and writes every file index row; remote runs count against Cloudflare quotas.');

    executeSqlFile(wrangler, 'database/index.sql', 'create the dedicated index schema');

    const source = await disableDestinationAndReadSource(wrangler, args);
    // A ready D1 deployment deliberately stops updating KV buckets. An old
    // bucket/journal therefore cannot prove that a deleted file still exists.
    const initialInventory = await readCurrentKvFiles(wrangler, source.files);
    const files = initialInventory.files;
    if (files.length === 0 && !args.allowEmpty) {
        throw new Error('The current KV inventory contains 0 files; use --allow-empty only for an intentionally empty deployment');
    }
    console.log(`Loaded ${files.length} current files; legacy metadata source: ${source.format}.`);
    const indexes = await executeD1Query(wrangler, 'PRAGMA index_list(file_index)');
    const fileIndexCount = Array.isArray(indexes) && indexes.length >= DEFAULT_FILE_INDEX_COUNT
        ? indexes.length
        : DEFAULT_FILE_INDEX_COUNT;
    const estimate = estimateMigrationRowWrites(files, { fileIndexCount });
    console.log(
        `Full-import row-write estimate: about ${estimate.approxWrites} ` +
        `(${estimate.fileRows} table rows + ${estimate.fileIndexRows} primary/secondary index entries, ` +
        `${estimate.checkpointRows} checkpoints, about ${estimate.aggregateRewriteRows} aggregate rebuild rows).`
    );
    console.log(
        'This estimate excludes schema upgrades, reconciliation, receipts and other account usage. ' +
        'Incremental aggregate triggers are paused while ready=0; indexes still count as writes.'
    );

    const checkpoint = await prepareMigration(wrangler, files, source);
    const imported = await importRows(wrangler, files, checkpoint, maxFilesPerRun);
    const importedRowWrites = estimateFileMutationRows(imported.processed, fileIndexCount).approxWrites;
    if (!imported.complete) {
        reportPausedMigration(wrangler, {
            detail: `import checkpoint ${imported.nextOffset}/${files.length}`,
            filesCompleted: imported.nextOffset,
            totalFiles: files.length,
            estimatedRowsWritten: importedRowWrites,
        });
        return;
    }
    const {
        files: currentFiles,
        operationIds,
        destinationRows,
    } = await readFinalMigrationSnapshot(wrangler, files);
    const reconcile = buildReconcilePlan(currentFiles, destinationRows);
    console.log(
        `Final reconciliation: ${reconcile.upserts.length} upserts, ` +
        `${reconcile.deletes.length} deletes, ${reconcile.unchanged} unchanged.`
    );
    const reconciled = await applyReconcilePlan(
        wrangler,
        reconcile,
        currentFiles.length,
        Math.max(0, maxFilesPerRun - imported.processed),
    );
    if (!reconciled.complete) {
        reportPausedMigration(wrangler, {
            detail: `reconciliation (${reconciled.processed}/${reconcile.upserts.length + reconcile.deletes.length} changes committed)`,
            filesCompleted: currentFiles.length,
            totalFiles: currentFiles.length,
            estimatedRowsWritten: importedRowWrites +
                estimateFileMutationRows(reconciled.processed, fileIndexCount).approxWrites,
        });
        return;
    }
    await markReady(wrangler, source.sourceUpdated, operationIds);

    console.log(
        `Migration complete: ${currentFiles.length} reconciled files. D1 index is now ready.`
    );
    reportMeasuredWrites(wrangler);
}

/** Refuse a full import before it pauses or writes a hybrid deployment. */
export async function assertFullIndexMigrationAllowed(wrangler, query = executeD1Query) {
    let rows;
    try {
        rows = await query(wrangler, "SELECT enabled FROM index_hybrid_state WHERE id = 'file_index'");
    } catch (error) {
        // A new or pre-hybrid database legitimately lacks this optional table.
        // Connection, permissions and quota failures must not be treated as a
        // disabled hybrid mode.
        if (/no such table.*index_hybrid_state/i.test(error?.message || '')) return;
        throw error;
    }
    if (rows?.some(row => Number(row.enabled) === 1)) {
        throw new Error('Full migration is disabled in hybrid mode; existing KV data stays in place');
    }
}

export function normalizeRunLimit(value = DEFAULT_MAX_FILES_PER_RUN) {
    if (value === null || (typeof value === 'string' && value.trim() === '')) {
        throw new Error('--max-files-per-run must be a non-negative integer (0 means unlimited)');
    }
    const limit = Number(value);
    if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new Error('--max-files-per-run must be a non-negative integer (0 means unlimited)');
    }
    return limit === 0 ? Infinity : limit;
}

function reportMeasuredWrites(wrangler) {
    if (wrangler.scope === '--remote') {
        console.log(`D1 reported ${wrangler.rowsWritten} rows_written for this command's SQL files; other account activity is additional.`);
    }
}

export function reportPausedMigration(wrangler, progress = {}) {
    const detail = progress.detail ? ` at ${progress.detail}` : '';
    const filesCompleted = Number(progress.filesCompleted);
    const totalFiles = Number(progress.totalFiles);
    const completed = Number.isSafeInteger(filesCompleted) &&
        Number.isSafeInteger(totalFiles) &&
        totalFiles >= 0
        ? ` ${filesCompleted}/${totalFiles} files completed;`
        : '';
    console.log(`Migration paused${detail}:${completed} ready=0 and durable checkpoints are preserved.`);
    if (Number.isFinite(progress.estimatedRowsWritten) && progress.estimatedRowsWritten >= 0) {
        console.log(
            `Estimated rows_written for this run: about ${Math.round(progress.estimatedRowsWritten)} ` +
            '(table rows + primary/secondary index entries + checkpoints).'
        );
    }
    reportMeasuredWrites(wrangler);
    console.log('Check remaining account quotas before rerunning. Free daily quotas reset at 00:00 UTC (08:00 Asia/Shanghai).');
}

/**
 * Read either the current v2 bucket layout, the previous chunk layout, or the
 * original single-key index. Pending operations are overlaid after the
 * snapshot so an upload that has not entered the index yet is not lost.
 */
export async function readIndexSource(input, options = {}) {
    const {
        metaRaw = null,
        legacyRaw = null,
        pendingRaw = null,
        operations: suppliedOperations,
        appliedOperationIds = [],
        keys = [],
        readKv,
    } = input || {};
    if (typeof readKv !== 'function') {
        throw new Error('readIndexSource requires a readKv function');
    }

    const fileMap = new Map();
    const listedKeys = new Set(Array.isArray(keys) ? keys : []);
    const appliedIds = new Set(appliedOperationIds.map(String));
    let sourceUpdated = Date.now();
    let format = 'legacy single-key';
    let parsedMeta = null;

    if (metaRaw) {
        parsedMeta = parseJson(metaRaw, 'index metadata');
        sourceUpdated = Number(parsedMeta.lastUpdated) || sourceUpdated;
        const chunkDescriptors = getIndexChunkDescriptors(parsedMeta);
        format = Number(parsedMeta.storageVersion) >= 3
            ? 'KV v3 staged buckets'
            : Number(parsedMeta.storageVersion) === 2
                ? 'KV v2 buckets'
                : 'KV v1 chunks';

        for (const { bucketId, key } of chunkDescriptors) {
            if (listedKeys.size > 0 && !listedKeys.has(key)) {
                throw new Error(`Index metadata references a missing key: ${key}`);
            }
            const chunkRaw = await readKv(key);
            if (!chunkRaw) {
                throw new Error(`Index metadata references an empty or missing key: ${key}`);
            }
            const chunk = parseJson(chunkRaw, key);
            if (!Array.isArray(chunk)) {
                throw new Error(`Index key ${key} is not an array`);
            }
            addFilesToMap(fileMap, chunk, key, bucketId);
        }

        if (Number(parsedMeta.storageVersion) === 3 && parsedMeta.totalCount !== undefined) {
            const totalCount = Number(parsedMeta.totalCount);
            if (!Number.isSafeInteger(totalCount) || totalCount < 0) {
                throw new Error(`Invalid v3 index totalCount: ${String(parsedMeta.totalCount)}`);
            }
            if (totalCount !== fileMap.size) {
                throw new Error(
                    `v3 index totalCount ${totalCount} does not match ${fileMap.size} unique files`
                );
            }
        }
    } else {
        if (!legacyRaw) {
            if (!options.allowEmpty) {
                throw new Error('No KV bucket index, chunk index, or legacy index was found; rebuild the KV index before migrating');
            }
            format = 'empty/metadata-only KV namespace';
        } else {
            const legacy = parseJson(legacyRaw, 'legacy index');
            addFilesToMap(
                fileMap,
                Array.isArray(legacy?.files) ? legacy.files : [],
                'legacy index'
            );
            sourceUpdated = Number(legacy.lastUpdated) || sourceUpdated;
        }
    }

    const operations = suppliedOperations ? [...suppliedOperations] : [];
    if (!suppliedOperations) {
        const operationKeys = [...listedKeys]
            .filter(key => key.startsWith(OPERATION_PREFIX))
            .sort();
        for (const key of operationKeys) {
            const raw = await readKv(key);
            if (!raw) {
                throw new Error(`Operation journal ${key} disappeared during migration; D1 remains unavailable`);
            }
            operations.push(parseOperationJournal(raw, key, key.slice(OPERATION_PREFIX.length)));
        }
        if (pendingRaw) {
            for (const entry of parsePendingEntries(pendingRaw, PENDING_KEY)) {
                operations.push(pendingEntryToOperation(entry, PENDING_KEY));
            }
        }
    }
    operations.sort((left, right) =>
        (Number(left.timestamp) || 0) - (Number(right.timestamp) || 0) ||
        String(left.id || '').localeCompare(String(right.id || ''))
    );
    for (const operation of operations) {
        if (!appliedIds.has(String(operation.id || ''))) {
            applyOperationToMap(fileMap, operation.type, operation.data || {});
        }
    }

    const files = [...fileMap.values()].sort(compareFiles);
    if (files.length === 0 && !options.allowEmpty) {
        throw new Error(
            'The KV source contains 0 files. If this is an intentional new deployment, rerun with --allow-empty.'
        );
    }
    return {
        files,
        sourceUpdated,
        format,
    };
}

/**
 * Stop serving the target before taking the KV snapshot. Without this ordering,
 * an upload can write the old target snapshot after it was read but before the
 * destination is cleared.
 */
export async function disableDestinationAndReadSource(wrangler, args = {}, hooks = {}) {
    const disable = hooks.disable || (() => markDestinationUnavailable(wrangler));
    await disable();
    if (typeof hooks.readSource === 'function') {
        return hooks.readSource();
    }

    const binding = args.kvBinding || wrangler.binding || 'img_url';
    const scopedWrangler = {
        ...wrangler,
        binding,
    };
    const listedKeys = await listKvEntries(scopedWrangler, INDEX_KEY_PREFIX);
    const keys = listedKeys.map(item => item.name);
    const metaRaw = await readKv(scopedWrangler, INDEX_META_KEY);
    const legacyRaw = metaRaw ? null : await readKv(scopedWrangler, INDEX_KEY_PREFIX);
    const pendingRaw = await readKv(scopedWrangler, PENDING_KEY);
    const values = new Map([[PENDING_KEY, pendingRaw]]);
    const cachedRead = async (_wrangler, key) => {
        if (!values.has(key)) values.set(key, await readKv(scopedWrangler, key));
        return values.get(key);
    };
    const operations = await readMigrationOperations(scopedWrangler, {
        listKvEntries: async (_wrangler, prefix) => listedKeys.filter(item => item.name.startsWith(prefix)),
        readKv: cachedRead,
    });
    const appliedOperationIds = await readAppliedMigrationOperationIds(scopedWrangler, operations);
    return readIndexSource({
        metaRaw,
        legacyRaw,
        operations,
        appliedOperationIds,
        keys,
        readKv: key => cachedRead(scopedWrangler, key),
    }, {
        allowEmpty: args.allowEmpty,
    });
}

export async function markDestinationUnavailable(wrangler, execute = executeSqlFile) {
    const file = writeTemporarySql(`
UPDATE index_state
SET ready = CASE WHEN EXISTS (
        SELECT 1 FROM index_hybrid_state
        WHERE id = 'file_index' AND enabled = 1
    ) THEN 2 ELSE 0 END,
    last_updated = ${quoteSql(Date.now())},
    source_updated = 0,
    total_count = 0
WHERE id = 'file_index';
`, 'unavailable');

    try {
        execute(wrangler, file, 'disable the incomplete dedicated index');
    } finally {
        removeTemporarySql(file);
    }
    console.log('Destination disabled; readers will use the KV fallback during the snapshot.');
}

function getIndexChunkDescriptors(meta) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        throw new Error('Index metadata must be a JSON object');
    }
    if (Number(meta.storageVersion) >= 3) {
        if (Number(meta.storageVersion) !== 3) {
            throw new Error(`Unsupported index storageVersion: ${String(meta.storageVersion)}`);
        }
        const bucketKeys = meta.bucketKeys;
        if (!bucketKeys || typeof bucketKeys !== 'object' || Array.isArray(bucketKeys)) {
            throw new Error('Index metadata declares staged buckets but has no bucketKeys map');
        }
        const seenIds = new Set();
        const seenKeys = new Set();
        const entries = Object.entries(bucketKeys)
            .map(([rawId, key]) => {
                const bucketId = Number(rawId);
                if (!Number.isInteger(bucketId) || bucketId < 0 || bucketId > 63 || String(bucketId) !== rawId) {
                    throw new Error(`Invalid staged index bucket id: ${String(rawId)}`);
                }
                if (typeof key !== 'string' || !key.startsWith(BUCKET_KEY_PREFIX)) {
                    throw new Error(`Invalid staged index bucket key for id ${bucketId}`);
                }
                const match = /^(\d+)(?:_v.+)?$/.exec(key.slice(BUCKET_KEY_PREFIX.length));
                if (!match || Number(match[1]) !== bucketId) {
                    throw new Error(`Staged index bucket key ${key} does not belong to bucket id ${bucketId}`);
                }
                if (seenIds.has(bucketId) || seenKeys.has(key)) {
                    throw new Error(`Duplicate staged index bucket reference: ${key}`);
                }
                seenIds.add(bucketId);
                seenKeys.add(key);
                return [bucketId, key];
            })
            .sort(([left], [right]) => left - right);
        if (!Array.isArray(meta.bucketIds)) {
            throw new Error('Index metadata declares storageVersion 3 but has no bucketIds array');
        }
        const ids = meta.bucketIds.map(rawId => {
            if (!Number.isInteger(rawId) || rawId < 0 || rawId > 63) {
                throw new Error(`Invalid staged index bucketIds value: ${String(rawId)}`);
            }
            return rawId;
        });
        if (new Set(ids).size !== ids.length) {
            throw new Error('Duplicate staged index bucketIds value');
        }
        ids.sort((left, right) => left - right);
        if (ids.length !== entries.length || ids.some((id, index) => id !== entries[index][0])) {
            throw new Error('Staged index bucketIds do not match bucketKeys');
        }
        if (meta.chunkCount !== undefined &&
            (!Number.isInteger(meta.chunkCount) || meta.chunkCount !== entries.length)) {
            throw new Error('Staged index chunkCount does not match bucketKeys');
        }
        return entries.map(([bucketId, key]) => ({ bucketId, key }));
    }
    if (Number(meta.storageVersion) === 2) {
        if (!Array.isArray(meta.bucketIds)) {
            throw new Error('Index metadata declares storageVersion 2 but has no bucketIds array');
        }
        const seen = new Set();
        const bucketIds = meta.bucketIds.map(rawId => {
            const bucketId = Number(rawId);
            if (!Number.isInteger(bucketId) || bucketId < 0 || bucketId > 63) {
                throw new Error(`Invalid v2 index bucket id: ${String(rawId)}`);
            }
            if (seen.has(bucketId)) {
                throw new Error(`Duplicate v2 index bucket id: ${bucketId}`);
            }
            seen.add(bucketId);
            return bucketId;
        });
        return bucketIds.map(bucketId => ({
            bucketId: null,
            key: `${BUCKET_KEY_PREFIX}${bucketId}`,
        }));
    }

    const chunkCount = Number(meta.chunkCount) || 0;
    if (!Number.isInteger(chunkCount) || chunkCount < 0) {
        throw new Error(`Invalid legacy index chunkCount: ${String(meta.chunkCount)}`);
    }
    return Array.from(
        { length: chunkCount },
        (_, chunkId) => `${INDEX_KEY_PREFIX}_${chunkId}`
    ).map(key => ({ bucketId: null, key }));
}

function getIndexBucketId(fileId) {
    let hash = 0x811c9dc5;
    const value = String(fileId || '');
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % 64;
}

function addFilesToMap(fileMap, files, sourceLabel, bucketId = null) {
    for (const file of files) {
        if (!file?.id) continue;
        const id = String(file.id);
        if (fileMap.has(id)) {
            throw new Error(`Index contains duplicate file id: ${id} in ${sourceLabel}`);
        }
        if (bucketId !== null && getIndexBucketId(id) !== bucketId) {
            throw new Error(`Index file ${id} is stored in the wrong bucket ${bucketId}`);
        }
        fileMap.set(id, {
            id,
            metadata: cloneObject(file.metadata),
        });
    }
}

/**
 * Estimate D1 row writes without pretending block/statement counts equal row
 * counts. Bulk migration pauses aggregate triggers, but still maintains the
 * TEXT primary-key index and all five secondary indexes in the current schema.
 * Custom destination indexes are included through fileIndexCount. Existing
 * aggregates, schema changes, reconciliation and receipts cost extra.
 */
export function estimateMigrationRowWrites(
    files = [],
    { fileIndexCount = DEFAULT_FILE_INDEX_COUNT } = {},
) {
    const directories = new Set();
    const accessGroups = new Set();
    const extensions = new Set();
    const channels = new Set();
    const listTypes = new Set();

    for (const file of files) {
        const row = file?.row || extractIndexRow(file.id, file.metadata || {});
        directories.add(row.dir);
        const blocked = row.list_type === 'Block' ||
            (row.label === 'adult' && row.list_type !== 'White');
        accessGroups.add(`${row.dir}\0${blocked ? 'blocked' : 'normal'}`);
        extensions.add(row.extension);
        channels.add(`${row.channel}\0${row.channel_name}`);
        listTypes.add(`${row.list_type}\0${row.label}`);
    }

    const mutation = estimateFileMutationRows(files.length, fileIndexCount);
    const fileRows = mutation.fileRows;
    const fileIndexRows = mutation.fileIndexRows;
    const checkpointRows = mutation.checkpointRows;
    const aggregateRows = 1 + directories.size + accessGroups.size +
        extensions.size + channels.size + listTypes.size;
    const aggregateRewriteRows = aggregateRows * 2 + 3;
    return {
        fileRows,
        fileIndexCount: mutation.fileIndexCount,
        fileIndexRows,
        checkpointRows,
        approxImportWrites: mutation.approxWrites,
        aggregateRows,
        aggregateRewriteRows,
        approxWrites: mutation.approxWrites + aggregateRewriteRows,
        // Heuristic for separate online inserts: file row, six aggregate
        // rows, state marker, receipt plus its PK entry, and mutation fence.
        // Real rows_written also depends on existing groups and D1 accounting.
        approxOnlineInsertWrites: fileRows * 11 + fileIndexRows,
    };
}

function estimateFileMutationRows(rowCount, fileIndexCount) {
    const fileRows = Math.max(0, Math.floor(Number(rowCount) || 0));
    const fileIndexCountNormalized =
        Math.max(0, Math.floor(Number(fileIndexCount) || 0));
    const fileIndexRows = fileRows * fileIndexCountNormalized;
    const checkpointRows = Math.ceil(fileRows / IMPORT_BATCH_SIZE);
    return {
        fileRows,
        fileIndexCount: fileIndexCountNormalized,
        fileIndexRows,
        checkpointRows,
        approxWrites: fileRows + fileIndexRows + checkpointRows,
    };
}

export function resolveMigrationResume(existing, fileCount) {
    const totalFiles = Math.max(0, Math.floor(Number(fileCount) || 0));
    const completed = existing?.phase === 'completed';
    const resume = Boolean(existing) && !completed &&
        (existing.phase === 'importing' || existing.phase === 'reconciling');
    return {
        completed,
        resume,
        nextOffset: resume
            ? Math.min(totalFiles, Math.max(0, Number(existing.next_offset) || 0))
            : completed
                ? totalFiles
                : 0,
    };
}

export async function prepareMigration(wrangler, files, source, hooks = {}) {
    const readExisting = hooks.readExisting || (async () =>
        (await executeD1Query(wrangler, `
SELECT phase, next_offset, started_at
FROM index_migration_state
WHERE id = ${quoteSql(MIGRATION_STATE_ID)}
`))[0] || null
    );
    const execute = hooks.executeSqlFile || executeSqlFile;
    const existing = await readExisting();
    const { completed, resume, nextOffset } = resolveMigrationResume(existing, files.length);
    const startedAt = resume
        ? Math.max(0, Number(existing.started_at) || Date.now())
        : Date.now();

    const file = writeTemporarySql(`
INSERT INTO index_migration_state
    (id, phase, next_offset, total_files, source_updated, started_at, updated_at, completed_at)
VALUES
    (${quoteSql(MIGRATION_STATE_ID)}, 'importing', ${quoteSql(nextOffset)},
     ${quoteSql(files.length)}, ${quoteSql(source.sourceUpdated)}, ${quoteSql(startedAt)},
     ${quoteSql(Date.now())}, 0)
ON CONFLICT(id) DO UPDATE SET
    phase = 'importing',
    next_offset = excluded.next_offset,
    total_files = excluded.total_files,
    source_updated = excluded.source_updated,
    started_at = excluded.started_at,
    updated_at = excluded.updated_at,
    completed_at = 0;
`, 'checkpoint');
    try {
        execute(wrangler, file, 'prepare a resumable D1 index import');
    } finally {
        removeTemporarySql(file);
    }
    console.log(
        resume
            ? `Resuming import at ${nextOffset}/${files.length}; existing D1 rows and checkpoint are preserved.`
            : completed
                ? `Rechecking a completed migration against ${files.length} current files; import is skipped and final reconciliation remains bounded by the current run limit.`
            : 'Starting a new import; existing D1 rows are kept and reconciled at the end.'
    );
    return {
        nextOffset,
        startedAt,
        sourceUpdated: source.sourceUpdated,
        totalFiles: files.length,
    };
}

export function renderImportBatchSql(files, totalFiles, nextOffset, options = {}) {
    const rows = files.map(file =>
        file?.row || extractIndexRow(file.id, file.metadata || {})
    );
    const upserts = rows.map(row => `${renderUpsertSql(row)};`).join('\n');
    return `${upserts}
UPDATE index_migration_state
SET phase = 'importing',
    next_offset = ${quoteSql(nextOffset)},
    total_files = ${quoteSql(totalFiles)},
    source_updated = ${quoteSql(options.sourceUpdated || 0)},
    updated_at = ${quoteSql(Date.now())}
WHERE id = ${quoteSql(MIGRATION_STATE_ID)};
`;
}

export async function importRows(wrangler, files, checkpoint, maxFilesPerRun = Infinity, hooks = {}) {
    const execute = hooks.executeSqlFile || executeSqlFile;
    let offset = checkpoint.nextOffset;
    const initialOffset = offset;
    const endOffset = Math.min(files.length, offset + maxFilesPerRun);
    while (offset < endOffset) {
        const batch = files.slice(offset, Math.min(endOffset, offset + IMPORT_BATCH_SIZE));
        const nextOffset = offset + batch.length;
        const sqlFile = writeTemporarySql(
            renderImportBatchSql(batch, files.length, nextOffset, checkpoint),
            'rows'
        );
        try {
            execute(
                wrangler,
                sqlFile,
                `import and checkpoint rows ${offset + 1}-${nextOffset}`
            );
        } finally {
            removeTemporarySql(sqlFile);
        }
        offset = nextOffset;
        process.stdout.write(`\rImported and checkpointed ${offset}/${files.length}`);
    }
    if (offset > initialOffset) process.stdout.write('\n');
    const complete = offset >= files.length;
    if (complete) {
        await setMigrationPhase(wrangler, 'reconciling', files.length, checkpoint, execute);
    }
    return { complete, nextOffset: offset, processed: offset - initialOffset };
}

async function setMigrationPhase(wrangler, phase, nextOffset, checkpoint, execute = executeSqlFile) {
    const file = writeTemporarySql(`
UPDATE index_migration_state
SET phase = ${quoteSql(phase)},
    next_offset = ${quoteSql(nextOffset)},
    total_files = ${quoteSql(checkpoint.totalFiles)},
    source_updated = ${quoteSql(checkpoint.sourceUpdated)},
    updated_at = ${quoteSql(Date.now())}
WHERE id = ${quoteSql(MIGRATION_STATE_ID)};
`, 'phase');
    try {
        execute(wrangler, file, `mark migration phase ${phase}`);
    } finally {
        removeTemporarySql(file);
    }
}

async function readCurrentKvFiles(wrangler, baselineFiles = []) {
    const state = await readCurrentKvState(wrangler);
    return buildCurrentKvSnapshot(state, baselineFiles);
}

async function readCurrentKvState(wrangler) {
    const listed = await listKvEntries(wrangler, '');
    const operations = await readMigrationOperations(wrangler);
    const appliedOperationIds = await readAppliedMigrationOperationIds(wrangler, operations);
    return {
        listed,
        operations,
        appliedOperationIds,
    };
}

function buildCurrentKvSnapshot(state, baselineFiles) {
    return {
        files: buildCurrentKvFiles(
            state.listed,
            baselineFiles,
            state.operations,
            {
                appliedOperationIds: state.appliedOperationIds,
            },
        ),
        operationIds: [...new Set(state.operations
            .map(operation => String(operation.id || ''))
            .filter(Boolean))],
    };
}

/**
 * Read the current metadata inventory and the journals before the destination
 * snapshot. The imported destination may contain obsolete legacy rows, so it
 * is used only for calculating the final reconciliation, never as inventory.
 * A newer journal remains durable for the post-ready maintenance pass.
 */
export async function readFinalMigrationSnapshot(wrangler, baselineFiles = [], hooks = {}) {
    const readState = hooks.readCurrentKvState || readCurrentKvState;
    const readDestination = hooks.readDestinationRows || readDestinationRows;
    const state = await readState(wrangler);
    const destinationRows = await readDestination(wrangler);
    const current = buildCurrentKvSnapshot(state, baselineFiles);
    return {
        ...current,
        destinationRows,
    };
}

export function buildCurrentKvFiles(
    listedEntries = [],
    baselineFiles = [],
    operations = [],
    options = {},
) {
    const baseline = new Map();
    for (const file of baselineFiles || []) {
        if (file?.id) {
            baseline.set(String(file.id), {
                id: String(file.id),
                metadata: cloneObject(file.metadata),
            });
        }
    }

    const files = new Map();
    for (const item of listedEntries) {
        const metadata = parseKvMetadata(item.metadata);
        if (!item.name || item.name.startsWith('manage@') || item.name.startsWith('chunk_')) {
            continue;
        }
        if (metadata && !isStoredFileKey(item.name, metadata)) continue;

        // Legacy Telegraph rows can have an index entry but no KV metadata.
        // The key itself is the durable storage fact during this final pass,
        // while the initial index snapshot supplies columns that KV list omits.
        const previous = baseline.get(String(item.name));
        if (!metadata && !previous) continue;
        files.set(item.name, {
            id: item.name,
            metadata: metadata || previous?.metadata || {},
        });
    }

    // Current metadata is the inventory. The destination may already have
    // been polluted by an interrupted import of obsolete KV buckets; using it
    // to restore receipted add/move journals would resurrect deleted IDs.
    const appliedOperationIds = new Set(
        Array.isArray(options.appliedOperationIds)
            ? options.appliedOperationIds.filter(Boolean).map(String)
            : []
    );
    // Receipt-bearing journals are cleanup residue. Apply only uncommitted
    // operations, in order, over the current source inventory.
    for (const operation of operations) {
        if (appliedOperationIds.has(String(operation.id || '')) ||
            appliedOperationIds.has(String(operation.parentOperationId || ''))) {
            continue;
        }
        applyOperationToMap(files, operation.type, operation.data || {});
    }
    return [...files.values()].sort(compareFiles);
}

async function readAppliedMigrationOperationIds(wrangler, operations = []) {
    const ids = [...new Set(operations
        .flatMap(operation => [operation?.id, operation?.parentOperationId])
        .filter(id => typeof id === 'string')
        .filter(Boolean))];
    const applied = [];
    for (let offset = 0; offset < ids.length; offset += IMPORT_BATCH_SIZE) {
        const chunk = ids.slice(offset, offset + IMPORT_BATCH_SIZE);
        const placeholders = chunk.map(quoteSql).join(', ');
        const rows = await executeD1Query(wrangler, `
SELECT operation_id
FROM index_applied_ops
WHERE operation_id IN (${placeholders})
`);
        for (const row of rows) {
            if (row?.operation_id) applied.push(String(row.operation_id));
        }
    }
    return applied;
}

export async function readMigrationOperations(wrangler, hooks = {}) {
    const listEntries = hooks.listKvEntries || listKvEntries;
    const readValue = hooks.readKv || readKv;
    const operations = [];
    const listed = await listEntries(wrangler, OPERATION_PREFIX);
    for (const item of listed) {
        if (!item.name?.startsWith(OPERATION_PREFIX)) continue;
        const raw = await readValue(wrangler, item.name);
        if (!raw) {
            throw new Error(
                `Operation journal ${item.name} disappeared during final reconciliation; D1 remains unavailable`
            );
        }
        operations.push(parseOperationJournal(
            raw,
            item.name,
            item.name.slice(OPERATION_PREFIX.length),
        ));
    }

    const pendingRaw = await readValue(wrangler, PENDING_KEY);
    if (pendingRaw) {
        const entries = parsePendingEntries(pendingRaw, PENDING_KEY);
        for (const entry of entries) {
            operations.push(pendingEntryToOperation(entry, PENDING_KEY));
        }
    }

    const deduplicated = new Map();
    for (const operation of operations) {
        const id = operation.id || `${operation.timestamp || 0}:${operation.type}:${operation.data?.fileId || ''}`;
        deduplicated.set(id, operation);
    }
    return [...deduplicated.values()].sort((left, right) =>
        (Number(left.timestamp) || 0) - (Number(right.timestamp) || 0) ||
        String(left.id || '').localeCompare(String(right.id || ''))
    );
}

function parseKvMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
    return metadata;
}

function parseOperationJournal(raw, label, fallbackId = '') {
    let operation;
    try {
        operation = JSON.parse(raw);
    } catch (error) {
        throw new Error(
            `Malformed operation journal ${label}: ${error?.message || error}; D1 remains unavailable`
        );
    }
    if (!operation ||
        typeof operation !== 'object' ||
        !VALID_OPERATION_TYPES.has(operation.type) ||
        !operation.data ||
        typeof operation.data !== 'object' ||
        Array.isArray(operation.data)) {
        throw new Error(
            `Malformed operation journal ${label}: expected a supported type and object data; D1 remains unavailable`
        );
    }
    return {
        ...operation,
        // Runtime journal readers use the immutable KV key as identity.
        id: fallbackId || operation.id || `${operation.timestamp || 0}:${operation.type}`,
    };
}

function parsePendingEntries(raw, label) {
    let pending;
    try {
        pending = JSON.parse(raw);
    } catch (error) {
        throw new Error(
            `Malformed pending queue ${label}: ${error?.message || error}; D1 remains unavailable`
        );
    }
    if (Array.isArray(pending)) return pending;
    if (Array.isArray(pending?.operations)) return pending.operations;
    if (Array.isArray(pending?.files)) return pending.files;
    throw new Error(
        `Malformed pending queue ${label}: expected an array, operations array, or files array; D1 remains unavailable`
    );
}

function pendingEntryToOperation(entry, label) {
    if (entry?.type) {
        if (!VALID_OPERATION_TYPES.has(entry.type) ||
            !entry.data ||
            typeof entry.data !== 'object' ||
            Array.isArray(entry.data)) {
            throw new Error(
                `Malformed pending operation in ${label}: expected a supported type and object data; D1 remains unavailable`
            );
        }
        return entry;
    }

    const fileId = entry?.fileId || entry?.id;
    if (!fileId) {
        throw new Error(
            `Malformed pending entry in ${label}: expected an operation or file id; D1 remains unavailable`
        );
    }
    return {
        id: `pending-file:${fileId}`,
        type: 'add',
        timestamp: Number(entry.timestamp) || 0,
        data: {
            fileId,
            metadata: cloneObject(entry.metadata || entry.meta || {}),
        },
    };
}

function isStoredFileKey(name, metadata) {
    if (name.startsWith('manage@')) return false;
    if (name.startsWith('chunk_')) return false;
    return Boolean(metadata.FileName || metadata.FileType || metadata.TimeStamp);
}

async function readDestinationRows(wrangler) {
    const rows = [];
    let cursor = '';
    while (true) {
        const page = await executeD1Query(wrangler, `
SELECT ${INDEX_FILE_COLUMNS.join(', ')}
FROM file_index
WHERE id > ${quoteSql(cursor)}
ORDER BY id
LIMIT ${DESTINATION_QUERY_PAGE_SIZE}
`);
        rows.push(...page);
        if (page.length < DESTINATION_QUERY_PAGE_SIZE) break;
        cursor = String(page[page.length - 1].id || '');
    }
    return rows;
}

export function buildReconcilePlan(files, destinationRows) {
    const destination = new Map();
    for (const row of destinationRows || []) {
        if (row?.id) destination.set(String(row.id), canonicalStoredRow(row));
    }

    const expected = new Map();
    const upserts = [];
    const unchangedIds = new Set();
    for (const file of files || []) {
        if (!file?.id) continue;
        const row = canonicalStoredRow(file.row || extractIndexRow(file.id, file.metadata || {}));
        expected.set(String(row.id), row);
        const current = destination.get(String(row.id));
        if (!current || JSON.stringify(current) !== JSON.stringify(row)) {
            upserts.push(row);
        } else {
            unchangedIds.add(String(row.id));
        }
    }
    const deletes = [...destination.keys()].filter(id => !expected.has(id));
    return {
        upserts,
        deletes,
        unchanged: unchangedIds.size,
    };
}

function canonicalStoredRow(row) {
    const integerColumns = new Set(['size_bytes', 'width', 'height', 'is_chunked', 'ts']);
    const realColumns = new Set(['file_size_mb']);
    const result = {};
    for (const column of INDEX_FILE_COLUMNS) {
        const value = row?.[column];
        if (integerColumns.has(column)) {
            result[column] = value === null || value === undefined
                ? null
                : Math.round(Number(value) || 0);
        } else if (realColumns.has(column)) {
            result[column] = Number(value) || 0;
        } else {
            result[column] = value === null || value === undefined ? '' : String(value);
        }
    }
    result.width = row?.width === null || row?.width === undefined ? null : result.width;
    result.height = row?.height === null || row?.height === undefined ? null : result.height;
    return result;
}

export async function applyReconcilePlan(wrangler, plan, totalFiles, maxChanges = Infinity, execute = executeSqlFile) {
    const changes = [
        ...plan.upserts.map(row => ({ type: 'upsert', row })),
        ...plan.deletes.map(id => ({ type: 'delete', id })),
    ];
    const endOffset = Math.min(changes.length, maxChanges);
    for (let offset = 0; offset < endOffset; offset += IMPORT_BATCH_SIZE) {
        const batch = changes.slice(offset, Math.min(endOffset, offset + IMPORT_BATCH_SIZE));
        const sql = batch.map(change =>
            change.type === 'upsert'
                ? `${renderUpsertSql(change.row)};`
                : `DELETE FROM file_index WHERE id = ${quoteSql(change.id)};`
        ).join('\n');
        const file = writeTemporarySql(`${sql}
UPDATE index_migration_state
SET phase = 'reconciling',
    next_offset = ${quoteSql(totalFiles)},
    updated_at = ${quoteSql(Date.now())}
WHERE id = ${quoteSql(MIGRATION_STATE_ID)};
`, 'reconcile');
        try {
            execute(
                wrangler,
                file,
                `reconcile rows ${offset + 1}-${offset + batch.length}`
            );
        } finally {
            removeTemporarySql(file);
        }
    }
    return { complete: endOffset >= changes.length, processed: endOffset };
}

async function markReady(wrangler, sourceUpdated, operationIds = []) {
    const file = writeTemporarySql(renderReadySql(sourceUpdated, operationIds), 'ready');
    try {
        executeSqlFile(wrangler, file, 'rebuild aggregates and publish the complete index');
    } finally {
        removeTemporarySql(file);
    }
}

export function renderReadySql(sourceUpdated = 0, operationIds = []) {
    const receipts = [];
    const ids = [...new Set(operationIds.filter(Boolean).map(String))];
    for (let offset = 0; offset < ids.length; offset += IMPORT_BATCH_SIZE) {
        receipts.push(`INSERT OR IGNORE INTO index_applied_ops (operation_id, applied_at) VALUES\n${
            ids.slice(offset, offset + IMPORT_BATCH_SIZE)
                .map(id => `(${quoteSql(id)}, ${quoteSql(Date.now())})`).join(',\n')
        };`);
    }
    return `
UPDATE index_state
SET ready = 0
WHERE id = ${quoteSql(MIGRATION_STATE_ID)};
CREATE TABLE IF NOT EXISTS index_rebuild_guard (
    id                 TEXT PRIMARY KEY NOT NULL,
    previous_revision  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
INSERT OR REPLACE INTO index_rebuild_guard (id, previous_revision)
SELECT ${quoteSql(MIGRATION_STATE_ID)}, COALESCE((
    SELECT revision FROM index_totals WHERE id = ${quoteSql(MIGRATION_STATE_ID)}
), 0);
DELETE FROM index_totals;
DELETE FROM index_directory_stats;
DELETE FROM index_directory_access_stats;
DELETE FROM index_extension_stats;
DELETE FROM index_channel_stats;
DELETE FROM index_list_type_stats;
INSERT INTO index_totals (id, total_count, total_size_mb, revision)
SELECT
    ${quoteSql(MIGRATION_STATE_ID)},
    COUNT(*),
    COALESCE(SUM(file_size_mb), 0),
    COALESCE((
        SELECT previous_revision + 1
        FROM index_rebuild_guard
        WHERE id = ${quoteSql(MIGRATION_STATE_ID)}
    ), 1)
FROM file_index;
INSERT INTO index_directory_stats (dir, file_count, total_size_mb)
SELECT dir, COUNT(*), COALESCE(SUM(file_size_mb), 0)
FROM file_index
GROUP BY dir;
INSERT INTO index_directory_access_stats (dir, access_key, file_count)
SELECT
    dir,
    CASE
        WHEN list_type = 'Block' OR (label = 'adult' AND list_type <> 'White')
        THEN 'blocked'
        ELSE 'normal'
    END,
    COUNT(*)
FROM file_index
GROUP BY
    dir,
    CASE
        WHEN list_type = 'Block' OR (label = 'adult' AND list_type <> 'White')
        THEN 'blocked'
        ELSE 'normal'
    END;
INSERT INTO index_extension_stats (extension, file_count, total_size_mb)
SELECT extension, COUNT(*), COALESCE(SUM(file_size_mb), 0)
FROM file_index
GROUP BY extension;
INSERT INTO index_channel_stats (channel, channel_name, file_count, total_size_mb)
SELECT channel, channel_name, COUNT(*), COALESCE(SUM(file_size_mb), 0)
FROM file_index
GROUP BY channel, channel_name;
INSERT INTO index_list_type_stats (list_type, label, file_count)
SELECT list_type, label, COUNT(*)
FROM file_index
GROUP BY list_type, label;
${receipts.join('\n')}
UPDATE index_migration_state
SET phase = 'completed',
    completed_at = ${quoteSql(Date.now())},
    updated_at = ${quoteSql(Date.now())}
WHERE id = ${quoteSql(MIGRATION_STATE_ID)};
DROP TABLE IF EXISTS index_rebuild_guard;
-- Wrangler --file executes atomically (local batch / remote import). Keep
-- publication last so readers never observe partially rebuilt aggregates or
-- imported journals without their corresponding replay receipts.
UPDATE index_state
SET schema_version = ${INDEX_SCHEMA_VERSION},
    ready = 1,
    last_updated = ${quoteSql(Date.now())},
    source_updated = ${quoteSql(sourceUpdated)},
    total_count = (SELECT COUNT(*) FROM file_index)
WHERE id = ${quoteSql(MIGRATION_STATE_ID)};
`;
}

function renderUpsertSql(row) {
    const prefix = `INSERT INTO file_index (${INDEX_FILE_COLUMNS.join(',')})
VALUES (${INDEX_FILE_COLUMNS.map(column => quoteSql(row[column])).join(',')})`;
    const conflict = `
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    dir = excluded.dir,
    mime = excluded.mime,
    extension = excluded.extension,
    size_bytes = excluded.size_bytes,
    file_size_mb = excluded.file_size_mb,
    channel = excluded.channel,
    channel_name = excluded.channel_name,
    list_type = excluded.list_type,
    label = excluded.label,
    tags = excluded.tags,
    tags_lower = excluded.tags_lower,
    search_text = excluded.search_text,
    width = excluded.width,
    height = excluded.height,
    is_chunked = excluded.is_chunked,
    ts = excluded.ts
WHERE ${INDEX_FILE_COLUMNS.filter(column => column !== 'id')
        .map(column => `file_index.${column} IS NOT excluded.${column}`)
        .join(' OR ')};
`;
    const sql = `${prefix}${conflict}`;
    const statementBytes = Buffer.byteLength(sql, 'utf8');
    if (statementBytes > MAX_D1_STATEMENT_BYTES) {
        throw new Error(
            `D1 statement for file ${String(row.id)} is ${statementBytes} bytes, ` +
            `above the ${MAX_D1_STATEMENT_BYTES}-byte safety limit; shorten its metadata before migration`
        );
    }
    return sql;
}

async function listKvEntries(wrangler, prefix) {
    const output = runWrangler([
        'kv', 'key', 'list',
        '--binding', wrangler.binding,
        '--prefix', prefix,
        wrangler.scope,
        ...wrangler.config,
        ...wrangler.environment,
        ...wrangler.persist,
    ], `list KV keys with prefix ${prefix}`);
    const parsed = parseJsonOutput(output, 'KV key list');
    const values = Array.isArray(parsed) ? parsed : parsed?.keys;
    if (!Array.isArray(values)) throw new Error('Unexpected KV key list response');
    return values
        .map(value => {
            if (typeof value === 'string') {
                return { name: value, metadata: null };
            }
            return {
                name: value?.name || value?.key || '',
                metadata: value?.metadata ?? null,
            };
        })
        .filter(value => value.name);
}

export async function readKv(wrangler, key, run = runWrangler) {
    try {
        const output = run([
            'kv', 'key', 'get', key,
            '--binding', wrangler.binding,
            '--text',
            wrangler.scope,
            ...wrangler.config,
            ...wrangler.environment,
            ...wrangler.persist,
        ], `read KV key ${key}`);
        // Wrangler's local get command reports a missing key as successful
        // text output. Optional legacy/pending keys are normally absent.
        return output.length && output.trim() !== 'Value not found' ? output : null;
    } catch (error) {
        // Remote get reports the same condition as an HTTP 404. Preserve all
        // auth, namespace-list, network and quota errors instead of pretending
        // a failed source read is an empty deployment.
        if (/Failed to fetch https?:\/\/\S+\/storage\/kv\/namespaces\/\S+\/values\/\S+ - 404:/.test(
            error?.message || '',
        )) return null;
        throw error;
    }
}

function executeD1Query(wrangler, sql) {
    const output = runWrangler([
        'd1', 'execute', wrangler.database,
        '--command', sql,
        '--json',
        '--yes',
        wrangler.scope,
        ...wrangler.config,
        ...wrangler.environment,
        ...wrangler.persist,
    ], `query D1 database ${wrangler.database}`);
    return parseD1QueryOutput(output);
}

export function parseD1QueryOutput(output) {
    const parsed = parseJsonOutput(output, 'D1 query');
    const groups = Array.isArray(parsed) ? parsed : [parsed];
    const rows = [];
    for (const group of groups) {
        const resultRows = Array.isArray(group?.results)
            ? group.results
            : Array.isArray(group?.result)
                ? group.result
                : [];
        rows.push(...resultRows);
    }
    return rows;
}

function executeSqlFile(wrangler, file, purpose) {
    const output = runWrangler([
        'd1', 'execute', wrangler.database,
        '--file', file,
        '--yes',
        '--json',
        wrangler.scope,
        ...wrangler.config,
        ...wrangler.environment,
        ...wrangler.persist,
    ], purpose);
    const results = parseJsonOutput(output, 'D1 SQL file execution');
    for (const result of Array.isArray(results) ? results : [results]) {
        const writes = Number(result?.meta?.rows_written);
        if (Number.isFinite(writes)) wrangler.rowsWritten = (wrangler.rowsWritten || 0) + writes;
    }
}

function runWrangler(commandArgs, purpose) {
    const wranglerBin = path.resolve('node_modules/wrangler/bin/wrangler.js');
    if (!fs.existsSync(wranglerBin)) {
        throw new Error('Wrangler is not installed; run npm install first');
    }

    const result = spawnSync(process.execPath, [wranglerBin, ...commandArgs], {
        cwd: process.cwd(),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        const stderr = String(result.stderr || '').trim();
        const stdout = String(result.stdout || '').trim();
        throw new Error(`${purpose} failed${stderr || stdout ? `: ${stderr || stdout}` : ''}`);
    }
    return String(result.stdout || '').trim();
}

function parseJsonOutput(output, label) {
    const startArray = output.indexOf('[');
    const startObject = output.indexOf('{');
    const start = startArray === -1
        ? startObject
        : startObject === -1
            ? startArray
            : Math.min(startArray, startObject);
    const end = Math.max(output.lastIndexOf(']'), output.lastIndexOf('}'));
    if (start === -1 || end < start) throw new Error(`Unexpected ${label} output`);
    return JSON.parse(output.slice(start, end + 1));
}

function parseJson(value, label) {
    try {
        return JSON.parse(value);
    } catch {
        throw new Error(`Invalid JSON in ${label}`);
    }
}

function compareFiles(a, b) {
    const difference = Number(b.metadata?.TimeStamp || 0) - Number(a.metadata?.TimeStamp || 0);
    return difference || String(a.id).localeCompare(String(b.id));
}

function cloneObject(value) {
    return value && typeof value === 'object' ? structuredClone(value) : {};
}

export function quoteSql(value) {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
    if (typeof value === 'boolean') return value ? '1' : '0';
    const text = String(value);
    if (text.includes('\0')) {
        // SQL text files cannot contain a raw NUL reliably. indexSql.search_text
        // uses one as a field separator, so reconstruct it with SQLite's
        // char(0) while keeping the SQL file portable.
        return text
            .split('\0')
            .map(part => quoteSqlString(part))
            .join(' || char(0) || ');
    }
    return quoteSqlString(text);
}

function quoteSqlString(value) {
    return `'${String(value).replace(/'/g, "''")}'`;
}

function writeTemporarySql(sql, label) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cfbed-index-'));
    const file = path.join(directory, `${label}.sql`);
    fs.writeFileSync(file, sql, 'utf8');
    return file;
}

function removeTemporarySql(file) {
    const directory = path.resolve(path.dirname(file));
    const temporaryRoot = path.resolve(os.tmpdir());
    if (path.dirname(directory) !== temporaryRoot || !path.basename(directory).startsWith('cfbed-index-')) {
        throw new Error(`Refusing to remove a SQL temporary directory outside ${temporaryRoot}`);
    }
    fs.rmSync(file, { force: true });
    fs.rmdirSync(directory);
}

export function parseArgs(argv) {
    const result = {
        local: false,
        remote: false,
        help: false,
        config: '',
        env: '',
        persistTo: '',
        database: '',
        kvBinding: '',
        allowEmpty: false,
        maxFilesPerRun: DEFAULT_MAX_FILES_PER_RUN,
    };
    for (let i = 0; i < argv.length; i++) {
        const argument = argv[i];
        if (argument === '--local') result.local = true;
        else if (argument === '--remote') result.remote = true;
        else if (argument === '--help' || argument === '-h') result.help = true;
        else if (argument === '--config') result.config = argv[++i];
        else if (argument === '--env') result.env = argv[++i];
        else if (argument === '--persist-to') result.persistTo = argv[++i];
        else if (argument === '--database') result.database = argv[++i];
        else if (argument === '--kv-binding') result.kvBinding = argv[++i];
        else if (argument === '--allow-empty') result.allowEmpty = true;
        else if (argument === '--max-files-per-run') {
            const value = argv[++i];
            if (value === undefined || value.startsWith('--')) {
                throw new Error('--max-files-per-run requires a value');
            }
            result.maxFilesPerRun = value;
        }
        else throw new Error(`Unknown argument: ${argument}`);
    }
    return result;
}

function printHelp() {
    console.log(`Usage: node scripts/migrate-index-to-d1.mjs [--local|--remote] [options]

Options:
  --local               Migrate between Wrangler's local KV and D1 stores
  --remote              Migrate the deployed KV and D1 stores (default)
  --database <name>     D1 database/binding name (default: cfbed-index)
  --kv-binding <name>   KV binding name (default: img_url)
  --env <name>          Wrangler environment
  --config <path>       Wrangler configuration path
  --persist-to <path>   Local Wrangler persistence directory
  --allow-empty         Permit a zero-file source (intentional new deployment only)
  --max-files-per-run <n>  Import/reconcile at most n files per run (default: 10000; 0: unlimited)
`);
}

function fail(message) {
    console.error(message);
    process.exit(1);
}
