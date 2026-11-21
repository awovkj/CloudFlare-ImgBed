/**
 * Dedicated D1 index helpers.
 *
 * Full file metadata remains in the primary KV/D1 metadata store. The D1
 * `img_index` binding only receives columns used by list, search, filtering
 * and directory navigation.
 */

import { getIndexCoverage, isHybridCoverage } from './indexMode.js';

export const INDEX_STATE_ID = 'file_index';
export const INDEX_SCHEMA_VERSION = 2;
export const INDEX_WRITE_BATCH_SIZE = 100;
export const INDEX_RECEIPT_RETENTION_MS = 31 * 24 * 60 * 60 * 1000;

const FILE_COLUMNS = [
    'id', 'name', 'dir', 'mime', 'extension', 'size_bytes', 'file_size_mb',
    'channel', 'channel_name', 'list_type', 'label', 'tags',
    'tags_lower', 'search_text', 'width', 'height', 'is_chunked', 'ts',
];
export const INDEX_FILE_COLUMNS = Object.freeze([...FILE_COLUMNS]);

const INSERT_PREFIX = `INSERT INTO file_index (${FILE_COLUMNS.join(',')})`;
const INSERT_VALUES = `VALUES (${FILE_COLUMNS.map(() => '?').join(',')})`;
const UPSERT_CONFLICT = `ON CONFLICT(id) DO UPDATE SET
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
    ts = excluded.ts`;

const INSERT_ONLY_CONFLICT = 'ON CONFLICT(id) DO NOTHING';
const UPSERT_PREFIX = `${INSERT_PREFIX}\n${INSERT_VALUES}\n${UPSERT_CONFLICT}`;
const INSERT_ONLY_PREFIX = `${INSERT_PREFIX}\n${INSERT_VALUES}\n${INSERT_ONLY_CONFLICT}`;

/**
 * Return the optional dedicated index D1 binding.
 *
 * @param {Record<string, any>} env
 * @returns {any|null}
 */
export function getIndexDb(env) {
    const db = env?.img_index;
    return db && typeof db.prepare === 'function' ? db : null;
}

/**
 * A successful migration is what flips `ready` to 1. Merely having a D1
 * binding or a couple of fresh rows must not make the KV path disappear.
 *
 * @param {any} db
 * @returns {Promise<boolean>}
 */
export async function isIndexReady(db) {
    return (await getIndexCoverage(db)).ready;
}

/** A monotonic fence for metadata scans and online index mutations. */
export async function getIndexMutationRevision(db) {
    const row = await db.prepare(
        'SELECT revision FROM index_mutation_state WHERE id = ?'
    ).bind(INDEX_STATE_ID).first();
    if (!Number.isSafeInteger(Number(row?.revision)) || Number(row.revision) < 0) {
        throw new Error('Dedicated index mutation state is unavailable');
    }
    return Number(row.revision);
}

function indexMutationGuard(options = {}) {
    const conditions = [];
    const params = [];
    if (options.workerRebuild) {
        conditions.push(`EXISTS (
            SELECT 1 FROM index_worker_rebuild_state
            WHERE id = '${INDEX_STATE_ID}' AND job_id = ? AND version = ? AND phase = 'import'
        ) AND EXISTS (
            SELECT 1 FROM index_state
            WHERE id = '${INDEX_STATE_ID}' AND ready = 0 AND schema_version = ${INDEX_SCHEMA_VERSION}
        )`);
        params.push(options.workerRebuild.jobId, options.workerRebuild.version);
    }
    if (options.operationId) {
        conditions.push('NOT EXISTS (SELECT 1 FROM index_applied_ops WHERE operation_id = ?)');
        params.push(options.operationId);
    }
    if (options.parentOperationId) {
        conditions.push('NOT EXISTS (SELECT 1 FROM index_applied_ops WHERE operation_id = ?)');
        params.push(options.parentOperationId);
    }
    if (options.operationId || options.mutationRevision !== undefined) {
        conditions.push(`EXISTS (
            SELECT 1 FROM index_state
            WHERE id = '${INDEX_STATE_ID}' AND ready = 1
                AND schema_version = ${INDEX_SCHEMA_VERSION}
        )`);
    }
    if (options.coverage && !options.coverage.legacySchema) {
        if (isHybridCoverage(options.coverage)) {
            conditions.push(`EXISTS (
                SELECT 1
                FROM index_hybrid_state AS hybrid
                JOIN index_state AS state ON state.id = hybrid.id
                WHERE hybrid.id = '${INDEX_STATE_ID}'
                    AND hybrid.enabled = 1
                    AND state.ready = 1
                    AND state.schema_version = ${INDEX_SCHEMA_VERSION}
            )`);
        } else {
            conditions.push(`NOT EXISTS (
                SELECT 1 FROM index_hybrid_state
                WHERE id = '${INDEX_STATE_ID}' AND enabled = 1
            )`);
            conditions.push(`EXISTS (
                SELECT 1 FROM index_state
                WHERE id = '${INDEX_STATE_ID}' AND ready = 1
                    AND schema_version = ${INDEX_SCHEMA_VERSION}
            )`);
        }
    }
    if (options.mutationRevision !== undefined) {
        const revision = Number(options.mutationRevision);
        if (!Number.isSafeInteger(revision) || revision < 0) {
            throw new Error('Invalid dedicated index mutation revision');
        }
        conditions.push(`EXISTS (
            SELECT 1 FROM index_mutation_state WHERE id = '${INDEX_STATE_ID}' AND revision = ?
        )`);
        params.push(revision);
    }
    return { sql: conditions.join(' AND '), params };
}

/** Preserve the current reconciliation cursor if its source changed. */
export async function assertIndexMutationRevision(db, revision) {
    if (!(await isIndexReady(db)) || await getIndexMutationRevision(db) !== revision) {
        throw new Error('Dedicated index changed during metadata reconciliation; retry the current page');
    }
}

function buildAggregateRebuildStatements(db, revision) {
    return [
        db.prepare('DELETE FROM index_totals'),
        db.prepare('DELETE FROM index_directory_stats'),
        db.prepare('DELETE FROM index_directory_access_stats'),
        db.prepare('DELETE FROM index_extension_stats'),
        db.prepare('DELETE FROM index_channel_stats'),
        db.prepare('DELETE FROM index_list_type_stats'),
        db.prepare(`
            INSERT INTO index_totals
                (id, total_count, total_size_mb, revision)
            SELECT ?, COUNT(*), COALESCE(SUM(file_size_mb), 0), ?
            FROM file_index
        `).bind(INDEX_STATE_ID, revision),
        db.prepare(`
            INSERT INTO index_directory_stats (dir, file_count, total_size_mb)
            SELECT dir, COUNT(*), COALESCE(SUM(file_size_mb), 0)
            FROM file_index
            GROUP BY dir
        `),
        db.prepare(`
            INSERT INTO index_directory_access_stats (dir, access_key, file_count)
            SELECT
                dir,
                CASE
                    WHEN list_type = 'Block' OR
                         (label = 'adult' AND list_type <> 'White')
                    THEN 'blocked'
                    ELSE 'normal'
                END AS access_key,
                COUNT(*)
            FROM file_index
            GROUP BY
                dir,
                CASE
                    WHEN list_type = 'Block' OR
                         (label = 'adult' AND list_type <> 'White')
                    THEN 'blocked'
                    ELSE 'normal'
                END
        `),
        db.prepare(`
            INSERT INTO index_extension_stats
                (extension, file_count, total_size_mb)
            SELECT extension, COUNT(*), COALESCE(SUM(file_size_mb), 0)
            FROM file_index
            GROUP BY extension
        `),
        db.prepare(`
            INSERT INTO index_channel_stats
                (channel, channel_name, file_count, total_size_mb)
            SELECT channel, channel_name, COUNT(*), COALESCE(SUM(file_size_mb), 0)
            FROM file_index
            GROUP BY channel, channel_name
        `),
        db.prepare(`
            INSERT INTO index_list_type_stats (list_type, label, file_count)
            SELECT list_type, label, COUNT(*)
            FROM file_index
            GROUP BY list_type, label
        `),
    ];
}

/**
 * Recompute every aggregate from file_index. The ready marker must already be
 * zero so incremental triggers cannot race the snapshot while it is rebuilt.
 */
export async function rebuildIndexAggregates(db) {
    if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
        throw new Error('Atomic aggregate rebuild requires D1 batch support');
    }
    if (await isIndexReady(db)) {
        throw new Error('Mark the dedicated index not ready before rebuilding aggregates');
    }

    const current = await db.prepare(`
        SELECT revision
        FROM index_totals
        WHERE id = ?
    `).bind(INDEX_STATE_ID).first();
    const revision = (Number(current?.revision) || 0) + 1;
    await db.batch(buildAggregateRebuildStatements(db, revision));
    return { revision };
}

/**
 * Mark a complete index snapshot as safe to serve.
 *
 * @param {any} db
 * @param {{totalCount?: number, lastUpdated?: number, sourceUpdated?: number}} [options]
 * @returns {Promise<{ready: true, totalCount: number, lastUpdated: number}>}
 */
export async function markIndexReady(db, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }

    const totalCount = normalizeNonNegativeInteger(options.totalCount);
    const lastUpdated = normalizeTimestamp(options.lastUpdated, Date.now());
    const sourceUpdated = normalizeTimestamp(options.sourceUpdated, lastUpdated);

    if (typeof db.batch !== 'function') {
        throw new Error('Atomic index publication requires D1 batch support');
    }

    // Stop online D1 reads and aggregate triggers first. Writes that checked
    // ready before this update commit before or after the final transaction:
    // the former are included in its aggregate rebuild, while the latter see
    // ready=1 and update aggregates normally.
    if (!options.alreadyPaused && !(await markIndexNotReady(db))) {
        throw new Error('Failed to mark the dedicated index unavailable for publication');
    }
    const currentTotals = await db.prepare(`
        SELECT revision
        FROM index_totals
        WHERE id = ?
    `).bind(INDEX_STATE_ID).first();
    const nextRevision = (Number(currentTotals?.revision) || 0) + 1;
    const readyStatement = db.prepare(`
        INSERT INTO index_state
            (id, schema_version, ready, last_updated, source_updated, total_count)
        VALUES (?, ?, 1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            schema_version = excluded.schema_version,
            ready = 1,
            last_updated = excluded.last_updated,
            source_updated = excluded.source_updated,
            total_count = excluded.total_count
    `).bind(
        INDEX_STATE_ID,
        INDEX_SCHEMA_VERSION,
        lastUpdated,
        sourceUpdated,
        totalCount
    );
    // One D1 transaction makes the aggregate snapshot, cache revision and
    // ready marker visible together. File DML is serialized against it by D1:
    // earlier writes are included, later writes see ready=1 and fire triggers.
    await db.batch([
        ...(options.publicationGuards || []),
        ...buildAggregateRebuildStatements(db, nextRevision),
        readyStatement,
        ...(options.completionStatements || []),
    ]);

    return { ready: true, totalCount, lastUpdated };
}

/**
 * Convert persisted metadata into the narrowed row shape stored in D1.
 * This is exported so migration scripts and tests use exactly the same
 * normalization as the Worker.
 */
export function extractIndexRow(fileId, metadata = {}) {
    const safeId = String(fileId || '');
    const source = metadata && typeof metadata === 'object' ? metadata : {};
    const name = stringValue(source.FileName);
    const directory = source.Directory
        ? String(source.Directory)
        : extractDirectory(safeId);
    const tags = normalizeTags(source.Tags);
    const tagsLower = [...new Set(tags.map(tag => tag.toLowerCase()))];
    const parsedSizeMB = parseFiniteNumber(source.FileSize);
    const explicitBytes = parseFiniteNumber(source.FileSizeBytes);
    const sizeBytes = explicitBytes !== null
        ? Math.max(0, Math.round(explicitBytes))
        : parsedSizeMB !== null
            ? Math.max(0, Math.round(parsedSizeMB * 1024 * 1024))
            : 0;
    const fileSizeMB = parsedSizeMB !== null
        ? Math.max(0, parsedSizeMB)
        : sizeBytes / (1024 * 1024);

    return {
        id: safeId,
        name,
        dir: directory,
        mime: stringValue(source.FileType),
        extension: extractFileExtension(name, source.FileType),
        size_bytes: sizeBytes,
        file_size_mb: fileSizeMB,
        channel: stringValue(source.Channel),
        channel_name: stringValue(source.ChannelName),
        list_type: stringValue(source.ListType),
        label: stringValue(source.Label),
        tags: JSON.stringify(tags),
        tags_lower: JSON.stringify(tagsLower),
        // SQLite LIKE stops matching after a NUL byte. Keep both searchable
        // fields in one text value with an ordinary separator.
        search_text: `${name} ${safeId}`.toLowerCase(),
        width: parseIntegerOrNull(source.Width),
        height: parseIntegerOrNull(source.Height),
        is_chunked: source.IsChunked === true || source.IsChunked === 1 ? 1 : 0,
        ts: normalizeTimestamp(source.TimeStamp, 0),
    };
}

/**
 * Keep writes within this project's 100-statement D1 batch budget.
 */
export function chunkStatements(statements, size = INDEX_WRITE_BATCH_SIZE) {
    const chunks = [];
    for (let i = 0; i < statements.length; i += size) {
        chunks.push(statements.slice(i, i + size));
    }
    return chunks;
}

async function runBatches(db, statements) {
    const results = [];
    for (const batch of chunkStatements(statements)) {
        if (typeof db.batch === 'function') {
            results.push(...await db.batch(batch));
        } else {
            for (const statement of batch) {
                results.push(await statement.run());
            }
        }
    }
    return results;
}

function upsertStatement(db, fileId, metadata, options = {}) {
    const { insertOnly = false } = options;
    const row = extractIndexRow(fileId, metadata);
    const params = FILE_COLUMNS.map(column => row[column]);
    let sql = insertOnly ? INSERT_ONLY_PREFIX : UPSERT_PREFIX;
    const guard = indexMutationGuard(options);
    if (guard.sql) {
        sql = `${INSERT_PREFIX}
            SELECT ${FILE_COLUMNS.map(() => '?').join(',')}
            WHERE ${guard.sql}
            ${insertOnly ? INSERT_ONLY_CONFLICT : UPSERT_CONFLICT}`;
        params.push(...guard.params);
    }
    return db.prepare(sql).bind(...params);
}

function deleteIndexStatement(db, fileId, options = {}) {
    const guard = indexMutationGuard(options);
    if (guard.sql) {
        return db.prepare(`DELETE FROM file_index
            WHERE id = ? AND ${guard.sql}`).bind(fileId, ...guard.params);
    }
    return db.prepare('DELETE FROM file_index WHERE id = ?').bind(fileId);
}

/**
 * Upsert one file without INSERT OR REPLACE's delete-plus-insert write cost.
 */
export async function upsertIndexRow(db, fileId, metadata) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }
    await upsertStatement(db, fileId, metadata).run();
}

/**
 * Prepare one upsert without executing it.
 */
export function prepareIndexUpsert(db, fileId, metadata, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }
    return upsertStatement(db, fileId, metadata, options);
}

export function prepareIndexDelete(db, fileId, options = {}) {
    return deleteIndexStatement(db, fileId, options);
}

/**
 * Batch upsert rows used during a full snapshot restore.
 *
 * @param {any} db
 * @param {Array<{id?: string, fileId?: string, metadata?: object}>} entries
 * @param {{skipExisting?: boolean, mutationRevision?: number}} [options]
 */
export async function putIndexRows(db, entries, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }

    const statements = [];
    for (const entry of entries || []) {
        const id = entry?.id ?? entry?.fileId;
        if (!id) continue;
        statements.push(upsertStatement(db, id, entry.metadata || {}, {
            insertOnly: Boolean(options.skipExisting),
            mutationRevision: options.mutationRevision,
        }));
    }
    const results = await runBatches(db, statements);
    if (options.mutationRevision !== undefined) {
        await assertIndexMutationRevision(db, options.mutationRevision);
        return results.reduce((total, result) => total + (Number(result?.meta?.changes) || 0), 0);
    }
    return statements.length;
}

export const upsertIndexRows = putIndexRows;

/**
 * Keep existing rows but stop serving them while a replacement is prepared.
 */
export async function markIndexNotReady(db) {
    if (!db || typeof db.prepare !== 'function') return false;
    try {
        await db.prepare(`
            UPDATE index_state
            SET ready = 0, last_updated = ?
            WHERE id = ?
        `).bind(Date.now(), INDEX_STATE_ID).run();
        return true;
    } catch {
        return false;
    }
}

export async function beginIndexRebuild(db) {
    return markIndexNotReady(db);
}

/**
 * Clear rows only after readers have been sent to the KV fallback.
 */
export async function clearFileIndex(db) {
    if (!db || typeof db.prepare !== 'function') return false;
    if (await isIndexReady(db)) {
        throw new Error('Mark the dedicated index not ready before clearing it');
    }

    try {
        await db.prepare('DELETE FROM file_index').run();
        // Old journal keys can outlive their cleanup. Keep their receipts so a
        // rebuild cannot make an already-consumed add/remove replayable again.
        // Both cache and mutation revisions must remain monotonic, too.
        await db.prepare('DELETE FROM index_directory_stats').run();
        await db.prepare('DELETE FROM index_directory_access_stats').run();
        await db.prepare('DELETE FROM index_extension_stats').run();
        await db.prepare('DELETE FROM index_channel_stats').run();
        await db.prepare('DELETE FROM index_list_type_stats').run();
        await db.prepare(`
            INSERT INTO index_totals (id, total_count, total_size_mb, revision)
            VALUES (?, 0, 0, 1)
            ON CONFLICT(id) DO UPDATE SET
                total_count = 0,
                total_size_mb = 0,
                revision = revision + 1
        `).bind(INDEX_STATE_ID).run();
        return true;
    } catch {
        return false;
    }
}

/**
 * Stage a complete snapshot. Any batch failure leaves ready=0, so readers
 * continue using the existing KV index instead of a partial D1 table.
 */
export async function replaceIndexRows(db, files, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }
    const entries = (files || []).filter(entry => entry && (entry.id || entry.fileId));
    if (!(await markIndexNotReady(db))) {
        throw new Error('Dedicated index schema is unavailable');
    }
    if (!(await clearFileIndex(db))) {
        throw new Error('Failed to clear dedicated index');
    }

    await putIndexRows(db, entries, { skipExisting: false });
    const uniqueCount = new Set(entries.map(entry => entry.id || entry.fileId)).size;
    if (options.markReady !== false) {
        await markIndexReady(db, {
            totalCount: options.totalCount ?? uniqueCount,
            lastUpdated: options.lastUpdated ?? Date.now(),
            sourceUpdated: options.sourceUpdated,
        });
    }
    return { success: true, totalCount: uniqueCount };
}

/**
 * Apply one legacy operation using idempotent DML. Add/remove operations can
 * be replayed safely. Moves check that the source still exists so a replay
 * cannot delete the already-moved destination.
 *
 * @param {any} db
 * @param {'add'|'remove'|'move'|'batch_add'|'batch_remove'|'batch_move'} type
 * @param {object} data
 */
export async function applyIndexOperation(db, type, data = {}, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }
    const statements = buildIndexOperationStatements(db, [{ type, data }], options);
    if (statements.length > INDEX_WRITE_BATCH_SIZE) {
        throw new Error(`Index operation statement expansion exceeds ${INDEX_WRITE_BATCH_SIZE}`);
    }
    if (statements.length === 0) return { applied: false };

    if (typeof db.batch === 'function') {
        await db.batch(statements);
    } else {
        for (const statement of statements) await statement.run();
    }
    return { applied: true };
}

/**
 * Build prepared statements for an ordered operation stream. Add/remove and
 * add batches are idempotent. A move is represented as INSERT…SELECT followed
 * by DELETE, which also makes replay safe: when the source is already gone,
 * the destination is never deleted.
 *
 * @param {any} db
 * @param {Array<{type: string, data?: object}>} operations
 * @param {{withReceipts?: boolean, coverage?: object}} [options]
 * @returns {any[]}
 */
export function buildIndexOperationStatements(db, operations = [], options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }

    const statements = [];
    for (const operation of operations) {
        appendOperationStatements(statements, db, operation?.type, operation?.data || {}, {
            ...options,
            operationId: options.withReceipts ? operation?.id || '' : '',
            parentOperationId: options.withReceipts ? operation?.parentOperationId || '' : '',
        });
    }
    return statements;
}

/**
 * Apply a bounded ordered operation stream in one D1 batch round trip.
 *
 * The caller contract is at most 100 operations and at most 100 expanded
 * prepared statements. This is intended for a Cron flush, where silently
 * splitting a batch would increase round trips and serialized work.
 */
export async function applyIndexOperations(db, operations = [], options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }
    if (operations.length > INDEX_WRITE_BATCH_SIZE) {
        throw new Error(`At most ${INDEX_WRITE_BATCH_SIZE} index operations are allowed per batch`);
    }

    const statements = buildIndexOperationStatements(db, operations, options);
    if (statements.length > INDEX_WRITE_BATCH_SIZE) {
        throw new Error(`Index operation statement expansion exceeds ${INDEX_WRITE_BATCH_SIZE}`);
    }
    if (statements.length === 0) return { applied: true, operationCount: 0, statementCount: 0 };

    if (typeof db.batch === 'function') {
        await db.batch(statements);
    } else {
        for (const statement of statements) await statement.run();
    }
    return {
        applied: true,
        operationCount: operations.length,
        statementCount: statements.length,
    };
}

/**
 * Return receipts already committed for the requested operation IDs.
 *
 * Receipts prevent an old add journal from being replayed after a later
 * remove. Reading them separately keeps each operation batch compact while
 * still letting the flush discard work that a different isolate committed.
 *
 * @param {any} db
 * @param {string[]} operationIds
 * @returns {Promise<Set<string>>}
 */
export async function getAppliedIndexOperationIds(db, operationIds = []) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }

    const ids = [...new Set(operationIds.filter(id => typeof id === 'string' && id))];
    const applied = new Set();
    const statements = [];
    for (let offset = 0; offset < ids.length; offset += INDEX_WRITE_BATCH_SIZE) {
        const chunk = ids.slice(offset, offset + INDEX_WRITE_BATCH_SIZE);
        if (chunk.length === 0) continue;
        const placeholders = chunk.map(() => '?').join(',');
        statements.push(db.prepare(`
            SELECT operation_id
            FROM index_applied_ops
            WHERE operation_id IN (${placeholders})
        `).bind(...chunk));
    }
    // D1 Free allows 50 API queries per invocation. A batch counts as one
    // query, so large historical journals must not spend one API call for
    // every 100 child receipts before they can make any replay progress.
    for (const chunk of chunkStatements(statements)) {
        const results = chunk.length > 1 && typeof db.batch === 'function'
            ? await db.batch(chunk)
            : await Promise.all(chunk.map(statement => statement.all()));
        for (const result of results) {
            for (const row of result?.results || []) {
                if (row?.operation_id) applied.add(row.operation_id);
            }
        }
    }
    return applied;
}

/**
 * Bound the idempotency ledger after the legacy journal scan has completed.
 * Receipts use their actual commit time so a replay of an old journal remains
 * protected for the full retention window.
 *
 * @param {any} db
 * @param {{now?: number, retentionMs?: number}} options
 * @returns {Promise<{deleted: number, cutoff: number}>}
 */
export async function pruneAppliedIndexOperationReceipts(db, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }

    const requestedNow = Number(options.now);
    const now = Number.isFinite(requestedNow) ? Math.round(requestedNow) : Date.now();
    const requestedRetention = Number(options.retentionMs);
    const retentionMs = Number.isFinite(requestedRetention) && requestedRetention >= 0
        ? Math.round(requestedRetention)
        : INDEX_RECEIPT_RETENTION_MS;
    const cutoff = now - retentionMs;
    const result = await db.prepare(`
        DELETE FROM index_applied_ops
        WHERE applied_at < ?
    `).bind(cutoff).run();

    return {
        deleted: Number(result?.meta?.changes) || 0,
        cutoff,
    };
}

/**
 * Build one atomic D1 batch containing the operation DML and its receipt.
 * D1 executes a batch transactionally, so a receipt is never visible unless
 * the corresponding index mutation also committed.
 *
 * @param {any} db
 * @param {Array<{id?: string, type: string, timestamp?: number, data?: object}>} operations
 * @param {{coverage?: object}} [options]
 * @returns {any[]}
 */
export function buildIndexOperationBatchStatements(db, operations = [], options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }

    const statements = [];
    for (const operation of operations) {
        const operationId = typeof operation?.id === 'string' ? operation.id : '';
        if (!operationId) {
            throw new Error('Index operations require a stable operation ID');
        }

        // Recheck receipts inside the transaction, too. Another isolate may
        // commit this operation and a later mutation after the flush's earlier
        // receipt lookup but before this batch executes.
        const operationStatements = buildIndexOperationStatements(db, [operation], {
            ...options,
            withReceipts: true,
        });
        statements.push(...operationStatements);
        statements.push(buildReceiptStatement(db, operation, options));
    }
    return statements;
}

function buildReceiptStatement(db, operation, options = {}) {
    const conditions = [];
    const params = [];

    if (isHybridCoverage(options.coverage) && !options.coverage.legacySchema) {
        conditions.push(`EXISTS (
            SELECT 1
            FROM index_hybrid_state AS hybrid
            JOIN index_state AS state ON state.id = hybrid.id
            WHERE hybrid.id = '${INDEX_STATE_ID}'
                AND hybrid.enabled = 1
                AND state.ready = 1
                AND state.schema_version = ${INDEX_SCHEMA_VERSION}
        )`);
    } else {
        conditions.push(`EXISTS (
            SELECT 1 FROM index_state
            WHERE id = '${INDEX_STATE_ID}' AND ready = 1
                AND schema_version = ${INDEX_SCHEMA_VERSION}
        )`);
        if (options.coverage && !options.coverage.legacySchema) {
            conditions.push(`NOT EXISTS (
                SELECT 1 FROM index_hybrid_state
                WHERE id = '${INDEX_STATE_ID}' AND enabled = 1
            )`);
        }
    }

    const effect = hybridMoveReceiptEffect(operation, options);
    if (effect?.sql) {
        conditions.push(effect.sql);
        params.push(...effect.params);
    }

    return db.prepare(`
        INSERT INTO index_applied_ops (operation_id, applied_at)
        SELECT ?, ?
        WHERE ${conditions.join(' AND ')}
        ON CONFLICT(operation_id) DO NOTHING
    `).bind(operation.id, Date.now(), ...params);
}

function hybridMoveReceiptEffect(operation, options = {}) {
    if (!isHybridCoverage(options.coverage) || options.coverage.legacySchema) {
        return null;
    }
    if (operation?.type !== 'move' && operation?.type !== 'batch_move') {
        return null;
    }

    const moves = operation.type === 'move'
        ? [operation.data || {}]
        : (operation.data?.operations || []);
    const targetIds = [...new Set(moves
        .map(move => move?.newFileId)
        .filter(id => typeof id === 'string' && id))];
    if (targetIds.length === 0) return { sql: '0', params: [] };

    const targetJson = JSON.stringify(targetIds);
    return {
        sql: `NOT EXISTS (
            SELECT 1
            FROM json_each(?) AS target
            WHERE NOT EXISTS (
                SELECT 1 FROM file_index WHERE id = target.value
            )
        )`,
        params: [targetJson],
    };
}

/**
 * Apply operations and their replay receipts in a single transaction.
 *
 * The caller is responsible for batching by the returned statement count.
 * Requiring D1's batch API keeps the receipt and index mutation atomic.
 *
 * @param {any} db
 * @param {Array<{id?: string, type: string, timestamp?: number, data?: object}>} operations
 * @param {{coverage?: object}} [options]
 * @returns {Promise<{applied: true, operationCount: number, statementCount: number}>}
 */
export async function applyIndexOperationsWithReceipts(db, operations = [], options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('Dedicated index D1 binding is unavailable');
    }
    if (typeof db.batch !== 'function') {
        throw new Error('Atomic index operation receipts require D1 batch support');
    }

    const statements = buildIndexOperationBatchStatements(db, operations, options);
    if (statements.length > INDEX_WRITE_BATCH_SIZE) {
        throw new Error(`Index operation batch exceeds ${INDEX_WRITE_BATCH_SIZE} statements`);
    }
    if (statements.length > 0) {
        await db.batch(statements);
        const confirmed = await getAppliedIndexOperationIds(db, operations.map(operation => operation.id));
        if (operations.some(operation => !confirmed.has(operation.id))) {
            throw new Error(isHybridCoverage(options.coverage)
                ? 'Hybrid index mutation receipt was not committed; retain the recovery journal'
                : 'Dedicated index paused before mutation commit; retain the recovery journal');
        }
    }
    return {
        applied: true,
        operationCount: operations.length,
        statementCount: statements.length,
    };
}

function appendOperationStatements(statements, db, type, data, options = {}) {
    const hybrid = isHybridCoverage(options.coverage) && !options.coverage.legacySchema;
    switch (type) {
        case 'add':
            if (data.fileId) {
                statements.push(upsertStatement(db, data.fileId, data.metadata || {}, options));
            }
            break;
        case 'remove':
            if (data.fileId) {
                statements.push(deleteIndexStatement(db, data.fileId, options));
                if (hybrid) {
                    statements.push(buildHybridTombstoneStatement(db, data.fileId, options));
                }
            }
            break;
        case 'move':
            appendMoveStatements(statements, db, data, options);
            break;
        case 'batch_add':
            for (const entry of data.files || []) {
                if (entry.fileId) {
                    statements.push(upsertStatement(
                        db,
                        entry.fileId,
                        entry.metadata || {},
                        { ...options, insertOnly: Boolean(data.options?.skipExisting) }
                    ));
                }
            }
            break;
        case 'batch_remove':
            if (hybrid) {
                appendHybridBatchRemoveStatements(
                    statements,
                    db,
                    data.fileIds || [],
                    options,
                );
            } else {
                for (const fileId of data.fileIds || []) {
                    if (fileId) {
                        statements.push(deleteIndexStatement(db, fileId, options));
                    }
                }
            }
            break;
        case 'batch_move':
            if (hybrid) {
                appendHybridBatchMoveStatements(
                    statements,
                    db,
                    data.operations || [],
                    options,
                );
            } else {
                for (const operation of data.operations || []) {
                    appendMoveStatements(statements, db, operation, options);
                }
            }
            break;
        default:
            throw new Error(`Unsupported index operation type: ${String(type)}`);
    }
}

function appendMoveStatements(statements, db, data, options = {}) {
    const { originalFileId, newFileId } = data;
    if (!originalFileId || !newFileId) return;

    if (isHybridCoverage(options.coverage) && !options.coverage.legacySchema) {
        appendHybridMoveStatements(statements, db, data, options);
        return;
    }

    if (originalFileId === newFileId) {
        if (data.metadata && Object.keys(data.metadata).length > 0) {
            statements.push(upsertStatement(db, newFileId, data.metadata, options));
        }
        return;
    }

    const guard = indexMutationGuard(options);
    const guardSql = guard.sql ? ` AND ${guard.sql}` : '';
    const guardParams = guard.params;

    if (data.metadata && Object.keys(data.metadata).length > 0) {
        // Copy an updated row into the destination, then remove the source.
        const row = extractIndexRow(newFileId, data.metadata);
        statements.push(db.prepare(`INSERT INTO file_index (${FILE_COLUMNS.join(',')})
            SELECT ${FILE_COLUMNS.map(() => '?').join(',')}
            FROM file_index WHERE id = ?${guardSql}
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
                ts = excluded.ts`).bind(
            ...FILE_COLUMNS.map(column => row[column]),
            originalFileId,
            ...guardParams
        ));
    } else {
        // Preserve all existing metadata while changing only the primary key.
        statements.push(db.prepare(`INSERT INTO file_index (${FILE_COLUMNS.join(',')})
            SELECT ?, name, dir, mime, extension, size_bytes, file_size_mb,
                   channel, channel_name, list_type, label, tags, tags_lower,
                   search_text, width, height, is_chunked, ts
            FROM file_index WHERE id = ?${guardSql}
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
                ts = excluded.ts`).bind(newFileId, originalFileId, ...guardParams));
    }

    statements.push(deleteIndexStatement(db, originalFileId, options));
}

function appendHybridMoveStatements(statements, db, data, options = {}) {
    const { originalFileId, newFileId } = data;
    if (!originalFileId || !newFileId) return;

    if (originalFileId === newFileId) {
        if (data.metadata && Object.keys(data.metadata).length > 0) {
            statements.push(upsertStatement(db, newFileId, data.metadata, options));
        }
        return;
    }

    appendHybridMoveTargetStatement(statements, db, data, options);
    appendHybridMoveRemovalStatements(
        statements,
        db,
        [data],
        options,
    );
}

function appendHybridMoveTargetStatement(statements, db, data, options = {}) {
    const { originalFileId, newFileId } = data;
    if (data.metadata && Object.keys(data.metadata).length > 0) {
        // In hybrid mode the source may exist only in the legacy KV snapshot.
        // The operation carries the authoritative post-move metadata, so write
        // the destination directly instead of requiring a D1 source row.
        statements.push(upsertStatement(db, newFileId, data.metadata, options));
        return;
    }

    // Preserve the historical replay behavior when metadata is absent: copy
    // the D1 source row if it still exists. The hybrid receipt requires the
    // destination row, so a legacy-only source cannot be reported as committed.
    const guard = indexMutationGuard(options);
    const guardSql = guard.sql ? ` AND ${guard.sql}` : '';
    statements.push(db.prepare(`INSERT INTO file_index (${FILE_COLUMNS.join(',')})
        SELECT ?, name, dir, mime, extension, size_bytes, file_size_mb,
               channel, channel_name, list_type, label, tags, tags_lower,
               search_text, width, height, is_chunked, ts
        FROM file_index WHERE id = ?${guardSql}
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
            ts = excluded.ts`).bind(
        newFileId,
        originalFileId,
        ...guard.params,
    ));
}

function appendHybridBatchMoveStatements(statements, db, operations, options = {}) {
    const removalMoves = [];
    for (const operation of operations) {
        const { originalFileId, newFileId } = operation || {};
        if (!originalFileId || !newFileId) continue;
        if (originalFileId === newFileId) {
            if (operation.metadata && Object.keys(operation.metadata).length > 0) {
                statements.push(upsertStatement(
                    db,
                    newFileId,
                    operation.metadata,
                    options,
                ));
            }
            continue;
        }
        appendHybridMoveTargetStatement(statements, db, operation, options);
        removalMoves.push(operation);
    }
    if (removalMoves.length === 0) return;

    // One JSON tombstone and one JSON delete keep a 49-move part at 52 total
    // statements. Both statements select only moves whose target exists by
    // this point in the transaction, so a missing metadata-free source cannot
    // hide its legacy row merely because another move in the part succeeded.
    appendHybridMoveRemovalStatements(
        statements,
        db,
        removalMoves,
        options,
    );
}

function appendHybridMoveRemovalStatements(statements, db, moves, options = {}) {
    const removalMoves = [];
    const seen = new Set();
    for (const move of moves) {
        if (!move?.originalFileId || !move?.newFileId ||
            move.originalFileId === move.newFileId) {
            continue;
        }
        const key = `${move.originalFileId}\u0000${move.newFileId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        removalMoves.push({
            source: move.originalFileId,
            target: move.newFileId,
        });
    }
    if (removalMoves.length === 0) return;

    statements.push(buildHybridMoveTombstoneStatement(
        db,
        removalMoves,
        options,
    ));
    statements.push(buildHybridMoveDeleteStatement(
        db,
        removalMoves,
        options,
    ));
}

function buildHybridMoveTombstoneStatement(db, moves, options = {}) {
    const guard = indexMutationGuard(options);
    const guardSql = guard.sql ? `AND ${guard.sql}` : '';
    return db.prepare(`
        INSERT OR IGNORE INTO index_hybrid_tombstones (id, removed_at)
        SELECT source, ?
        FROM (
            SELECT
                json_extract(value, '$.source') AS source,
                json_extract(value, '$.target') AS target
            FROM json_each(?)
        ) AS moves
        WHERE source IS NOT NULL AND source <> ''
            AND EXISTS (SELECT 1 FROM file_index WHERE id = moves.target)
            ${guardSql}
    `).bind(Date.now(), JSON.stringify(moves), ...guard.params);
}

function buildHybridMoveDeleteStatement(db, moves, options = {}) {
    const guard = indexMutationGuard(options);
    const guardSql = guard.sql ? `AND ${guard.sql}` : '';
    return db.prepare(`
        DELETE FROM file_index
        WHERE id IN (
            SELECT source
            FROM (
                SELECT
                    json_extract(value, '$.source') AS source,
                    json_extract(value, '$.target') AS target
                FROM json_each(?)
            ) AS moves
            WHERE source IS NOT NULL AND source <> ''
                AND EXISTS (SELECT 1 FROM file_index WHERE id = moves.target)
        )
            ${guardSql}
    `).bind(JSON.stringify(moves), ...guard.params);
}

function buildHybridTombstoneStatement(db, fileId, options = {}) {
    const guard = indexMutationGuard(options);
    const where = guard.sql ? `WHERE ${guard.sql}` : '';
    return db.prepare(`
        INSERT OR IGNORE INTO index_hybrid_tombstones (id, removed_at)
        SELECT ?, ?
        ${where}
    `).bind(fileId, Date.now(), ...guard.params);
}

function buildHybridBatchTombstoneStatement(db, fileIds, options = {}) {
    const guard = indexMutationGuard(options);
    const guardSql = guard.sql ? `AND ${guard.sql}` : '';
    return db.prepare(`
        INSERT OR IGNORE INTO index_hybrid_tombstones (id, removed_at)
        SELECT value, ?
        FROM json_each(?)
        WHERE value IS NOT NULL AND value <> ''
            ${guardSql}
    `).bind(Date.now(), JSON.stringify(fileIds), ...guard.params);
}

function buildHybridBatchDeleteStatement(db, fileIds, options = {}) {
    const guard = indexMutationGuard(options);
    const guardSql = guard.sql ? ` AND ${guard.sql}` : '';
    return db.prepare(`
        DELETE FROM file_index
        WHERE id IN (SELECT value FROM json_each(?))
            ${guardSql}
    `).bind(JSON.stringify(fileIds), ...guard.params);
}

function appendHybridBatchRemoveStatements(statements, db, fileIds, options = {}) {
    const uniqueIds = [...new Set(fileIds.filter(fileId =>
        typeof fileId === 'string' && fileId
    ))];
    if (uniqueIds.length === 0) return;
    statements.push(buildHybridBatchTombstoneStatement(db, uniqueIds, options));
    statements.push(buildHybridBatchDeleteStatement(db, uniqueIds, options));
}

async function applyMove(db, data) {
    const { originalFileId, newFileId } = data;
    if (!originalFileId || !newFileId) return { applied: false };

    const existing = await db.prepare('SELECT * FROM file_index WHERE id = ?')
        .bind(originalFileId).first();
    if (!existing) return { applied: false, replayed: true };

    const metadata = data.metadata && Object.keys(data.metadata).length > 0
        ? data.metadata
        : rowToMetadata(existing);
    const row = extractIndexRow(newFileId, metadata);

    const deleteTarget = originalFileId !== newFileId
        ? db.prepare('DELETE FROM file_index WHERE id = ?').bind(newFileId)
        : null;
    const update = db.prepare(`UPDATE file_index SET
        id = ?, name = ?, dir = ?, mime = ?, size_bytes = ?, file_size_mb = ?,
        channel = ?, channel_name = ?, list_type = ?, label = ?, tags = ?,
        tags_lower = ?, search_text = ?, width = ?, height = ?, is_chunked = ?, ts = ?
        WHERE id = ?`).bind(
        row.id, row.name, row.dir, row.mime, row.size_bytes, row.file_size_mb,
        row.channel, row.channel_name, row.list_type, row.label, row.tags,
        row.tags_lower, row.search_text, row.width, row.height, row.is_chunked,
        row.ts, originalFileId
    );

    await runBatches(db, deleteTarget ? [deleteTarget, update] : [update]);
    return { applied: true };
}

async function applyBatchAdd(db, data) {
    const skipExisting = Boolean(data.options?.skipExisting);
    const entries = Array.isArray(data.files) ? data.files : [];
    await putIndexRows(db, entries, { skipExisting });
    return { applied: true, totalProcessed: entries.length };
}

async function applyBatchRemove(db, data) {
    const fileIds = Array.isArray(data.fileIds) ? data.fileIds : [];
    const statements = fileIds
        .filter(Boolean)
        .map(fileId => db.prepare('DELETE FROM file_index WHERE id = ?').bind(fileId));
    await runBatches(db, statements);
    return { applied: true, totalProcessed: statements.length };
}

async function applyBatchMove(db, data) {
    const operations = Array.isArray(data.operations) ? data.operations : [];
    let applied = 0;
    for (const operation of operations) {
        const result = await applyMove(db, operation);
        if (result.applied) applied++;
    }
    return { applied: applied > 0, totalProcessed: applied };
}

/**
 * Apply an operation to a Map<fileId, {id, metadata}> for local migration.
 */
export function applyOperationToMap(fileMap, type, data = {}) {
    switch (type) {
        case 'add':
            if (data.fileId) {
                fileMap.set(data.fileId, {
                    id: data.fileId,
                    metadata: cloneMetadata(data.metadata),
                });
            }
            break;
        case 'remove':
            if (data.fileId) fileMap.delete(data.fileId);
            break;
        case 'move':
            if (data.originalFileId) {
                const previous = fileMap.get(data.originalFileId);
                if (previous) {
                    fileMap.delete(data.originalFileId);
                    fileMap.set(data.newFileId, {
                        id: data.newFileId,
                        metadata: data.metadata && Object.keys(data.metadata).length
                            ? cloneMetadata(data.metadata)
                            : previous.metadata,
                    });
                }
            }
            break;
        case 'batch_add':
            for (const entry of data.files || []) {
                if (!entry.fileId) continue;
                if (data.options?.skipExisting && fileMap.has(entry.fileId)) continue;
                fileMap.set(entry.fileId, {
                    id: entry.fileId,
                    metadata: cloneMetadata(entry.metadata),
                });
            }
            break;
        case 'batch_remove':
            for (const fileId of data.fileIds || []) fileMap.delete(fileId);
            break;
        case 'batch_move':
            for (const operation of data.operations || []) {
                applyOperationToMap(fileMap, 'move', operation);
            }
            break;
        default:
            throw new Error(`Unsupported index operation type: ${String(type)}`);
    }
    return fileMap;
}

/**
 * Index metadata used by quota checks and the migration path.
 */
export async function getSqlIndexMeta(context, options = {}) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    let coverage;
    try {
        coverage = await getIndexCoverage(db);
    } catch (error) {
        console.warn('SQL index coverage unavailable, falling back:', error?.message);
        return null;
    }
    if (!coverage.ready) return null;

    // D1 aggregates cover only rows written after hybrid activation. Quota
    // aggregation must add the legacy snapshot through queryHybridMeta first.
    if (isHybridCoverage(coverage) && options.d1Only !== true) return null;

    try {
        const state = await db.prepare(
            'SELECT * FROM index_state WHERE id = ?'
        ).bind(INDEX_STATE_ID).first();
        const totals = await db.prepare(`
            SELECT total_count,
                   total_size_mb
            FROM index_totals
            WHERE id = ?
        `).bind(INDEX_STATE_ID).first();
        const channelRows = await db.prepare(`
            SELECT channel_name,
                   SUM(file_count) AS file_count,
                   COALESCE(SUM(total_size_mb), 0) AS used_mb
            FROM index_channel_stats
            WHERE channel_name <> ''
            GROUP BY channel_name
        `).all();

        const channelStats = {};
        for (const row of channelRows?.results || []) {
            channelStats[row.channel_name] = {
                usedMB: roundToTwo(row.used_mb),
                fileCount: Number(row.file_count) || 0,
            };
        }

        return {
            success: true,
            lastUpdated: Number(state?.last_updated) || 0,
            sourceUpdated: Number(state?.source_updated) || 0,
            totalCount: Number(totals?.total_count) || 0,
            totalSizeMB: roundToTwo(totals?.total_size_mb),
            channelStats,
            source: isHybridCoverage(coverage) ? 'hybrid-d1' : 'd1',
        };
    } catch (error) {
        console.warn('SQL index metadata unavailable, falling back:', error?.message);
        return null;
    }
}

function rowToMetadata(row) {
    return {
        FileName: row.name,
        Directory: row.dir,
        FileType: row.mime,
        Extension: row.extension,
        FileSizeBytes: row.size_bytes,
        FileSize: row.file_size_mb,
        Channel: row.channel,
        ChannelName: row.channel_name,
        ListType: row.list_type,
        Label: row.label,
        Tags: parseJsonArray(row.tags),
        Width: row.width,
        Height: row.height,
        IsChunked: Boolean(row.is_chunked),
        TimeStamp: row.ts,
    };
}

function extractDirectory(fileId) {
    const lastSlash = fileId.lastIndexOf('/');
    return lastSlash === -1 ? '' : fileId.substring(0, lastSlash + 1);
}

function extractFileExtension(fileName, fileType) {
    const safeName = stringValue(fileName);
    const dotIndex = safeName.lastIndexOf('.');
    if (dotIndex !== -1 && dotIndex < safeName.length - 1) {
        return safeName.substring(dotIndex + 1).toLowerCase();
    }

    const mime = stringValue(fileType);
    if (mime.includes('/')) {
        const mimeExtension = mime.split('/').pop();
        if (mimeExtension && mimeExtension !== mime) return mimeExtension.toLowerCase();
    }
    return 'unknown';
}

function stringValue(value) {
    return value === null || value === undefined ? '' : String(value);
}

function normalizeTags(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value
        .filter(tag => typeof tag === 'string')
        .map(tag => tag.trim())
        .filter(Boolean))];
}

function parseJsonArray(value) {
    try {
        const parsed = JSON.parse(value || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function cloneMetadata(value) {
    if (!value || typeof value !== 'object') return {};
    return structuredClone(value);
}

function parseFiniteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function parseIntegerOrNull(value) {
    const number = parseFiniteNumber(value);
    return number === null ? null : Math.round(number);
}

function normalizeTimestamp(value, fallback) {
    const number = parseFiniteNumber(value);
    return number !== null && number >= 0 ? Math.round(number) : fallback;
}

function normalizeNonNegativeInteger(value) {
    const number = parseFiniteNumber(value);
    return number !== null && number >= 0 ? Math.round(number) : 0;
}

function roundToTwo(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}
