import { getDatabase } from './databaseAdapter.js';
import { getD1QueryBudget, isD1QueryBudgetError, withD1QueryBudget } from './d1QueryBudget.js';
import { getIndexDb, INDEX_SCHEMA_VERSION, INDEX_STATE_ID, markIndexReady, prepareIndexUpsert } from './indexSql.js';
import { getIndexCoverage } from './indexMode.js';

// One page leaves room for its checkpoint in a 100-statement transaction.
// Cron advances at most five pages on the hour, rather than spending a full
// day's row-write allowance through all 144 ten-minute invocations.
export const WORKER_REBUILD_PAGE_SIZE = 90;
export const WORKER_REBUILD_MAX_PAGES = 5;

export const WORKER_REBUILD_SCHEMA = `CREATE TABLE IF NOT EXISTS index_worker_rebuild_state (
    id TEXT PRIMARY KEY NOT NULL,
    job_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('clear', 'import', 'publish', 'complete')),
    source_cursor TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 0,
    scanned_count INTEGER NOT NULL DEFAULT 0,
    written_count INTEGER NOT NULL DEFAULT 0,
    deleted_count INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    completed_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID`;

export async function getWorkerIndexRebuildState(indexDb) {
    if (!indexDb) return null;
    try {
        return await indexDb.prepare('SELECT * FROM index_worker_rebuild_state WHERE id = ?')
            .bind(INDEX_STATE_ID).first() || null;
    } catch (error) {
        // Existing version-2 databases gain this optional table on the first
        // management rebuild. An outage or exhausted budget must propagate.
        if (/no such table.*index_worker_rebuild_state/i.test(error?.message || '')) return null;
        throw error;
    }
}

export function isWorkerIndexRebuildPending(state) {
    return Boolean(state && state.phase !== 'complete');
}

function rebuildResult(state, env, extra = {}) {
    return {
        success: true,
        rebuildPending: isWorkerIndexRebuildPending(state),
        processedCount: Number(state?.scanned_count) || 0,
        indexedCount: Number(state?.written_count) || 0,
        rebuild: state ? {
            jobId: state.job_id,
            phase: state.phase,
            cursor: state.source_cursor || null,
            scannedCount: Number(state.scanned_count) || 0,
            writtenCount: Number(state.written_count) || 0,
            deletedCount: Number(state.deleted_count) || 0,
            startedAt: Number(state.started_at) || 0,
            updatedAt: Number(state.updated_at) || 0,
            completedAt: Number(state.completed_at) || 0,
        } : null,
        d1QueryBudget: getD1QueryBudget(env)?.snapshot(),
        ...extra,
    };
}

function stateGuard(state) {
    return `EXISTS (
        SELECT 1 FROM index_worker_rebuild_state
        WHERE id = '${INDEX_STATE_ID}' AND job_id = ? AND version = ?
            AND phase = '${state.phase}'
    ) AND EXISTS (
        SELECT 1 FROM index_state
        WHERE id = '${INDEX_STATE_ID}' AND ready = 0 AND schema_version = ${INDEX_SCHEMA_VERSION}
    )`;
}

async function startWorkerRebuild(indexDb) {
    const indexState = await indexDb.prepare('SELECT schema_version FROM index_state WHERE id = ?')
        .bind(INDEX_STATE_ID).first();
    if (Number(indexState?.schema_version) !== INDEX_SCHEMA_VERSION) {
        throw new Error('Initialize the dedicated index schema before starting a management rebuild');
    }
    await indexDb.prepare(WORKER_REBUILD_SCHEMA).run();
    const jobId = crypto.randomUUID();
    const now = Date.now();
    await indexDb.batch([
        indexDb.prepare(`INSERT INTO index_worker_rebuild_state
            (id, job_id, phase, started_at, updated_at)
            VALUES (?, ?, 'clear', ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                job_id = excluded.job_id, phase = 'clear', source_cursor = '',
                version = 0, scanned_count = 0, written_count = 0, deleted_count = 0,
                started_at = excluded.started_at, updated_at = excluded.updated_at, completed_at = 0
            WHERE index_worker_rebuild_state.phase = 'complete'
        `).bind(INDEX_STATE_ID, jobId, now, now),
        indexDb.prepare(`UPDATE index_state SET ready = 0, last_updated = ?
            WHERE id = ? AND EXISTS (
                SELECT 1 FROM index_worker_rebuild_state WHERE id = ? AND job_id = ?
            )`).bind(now, INDEX_STATE_ID, INDEX_STATE_ID, jobId),
    ]);
    return getWorkerIndexRebuildState(indexDb);
}

async function clearRebuildPage(indexDb, state) {
    const result = await indexDb.prepare('SELECT id FROM file_index ORDER BY id LIMIT ?')
        .bind(WORKER_REBUILD_PAGE_SIZE).all();
    const rows = result.results || [];
    const guard = stateGuard(state);
    const statements = rows.map(row => indexDb.prepare(
        `DELETE FROM file_index WHERE id = ? AND ${guard}`,
    ).bind(row.id, state.job_id, state.version));
    statements.push(indexDb.prepare(`UPDATE index_worker_rebuild_state
        SET phase = ?, deleted_count = deleted_count + ?, version = version + 1, updated_at = ?
        WHERE id = ? AND ${guard}
    `).bind(rows.length ? 'clear' : 'import', rows.length, Date.now(),
        INDEX_STATE_ID, state.job_id, state.version));
    await indexDb.batch(statements);
}

async function importRebuildPage(indexDb, db, state) {
    const page = await db.list({
        limit: WORKER_REBUILD_PAGE_SIZE,
        cursor: state.source_cursor || undefined,
    });
    if (!Array.isArray(page?.keys)) {
        throw new Error('Invalid metadata listing while rebuilding the dedicated index');
    }
    const keys = page.keys.filter(key =>
        !key.name.startsWith('manage@') && !key.name.startsWith('chunk_') &&
        key.metadata?.TimeStamp);
    const records = await db.getManyWithMetadata(keys.map(key => key.name));
    const files = keys.flatMap(key => {
        const record = records.get(key.name);
        return record?.metadata?.TimeStamp ? [{ id: key.name, metadata: record.metadata }] : [];
    });
    const statements = files.map(file => prepareIndexUpsert(indexDb, file.id, file.metadata, {
        workerRebuild: { jobId: state.job_id, version: state.version },
    }));
    const cursor = page.cursor || '';
    if (page.list_complete === false && (!cursor || cursor === state.source_cursor)) {
        throw new Error('Metadata listing did not provide a rebuild continuation cursor');
    }
    statements.push(indexDb.prepare(`UPDATE index_worker_rebuild_state
        SET phase = ?, source_cursor = ?, scanned_count = scanned_count + ?,
            written_count = written_count + ?, version = version + 1, updated_at = ?
        WHERE id = ? AND ${stateGuard(state)}
    `).bind(cursor ? 'import' : 'publish', cursor, keys.length, files.length,
        Date.now(), INDEX_STATE_ID, state.job_id, state.version));
    // Row changes and the exact source cursor commit together. A failed batch
    // is retried from this page; a concurrent stale page changes neither.
    await indexDb.batch(statements);
}

async function publishWorkerRebuild(indexDb, state) {
    const count = await indexDb.prepare('SELECT COUNT(*) AS total_count FROM file_index').first();
    const totalCount = Number(count?.total_count) || 0;
    const now = Date.now();
    // ready's CHECK constraint aborts the whole publication transaction when
    // another invocation already advanced this job or the index was enabled.
    const guardStatement = indexDb.prepare(`UPDATE index_state
        SET ready = CASE WHEN ${stateGuard(state)} THEN 0 ELSE 2 END
        WHERE id = ?
    `).bind(state.job_id, state.version, INDEX_STATE_ID);
    const completionStatement = indexDb.prepare(`UPDATE index_worker_rebuild_state
        SET phase = 'complete', written_count = ?, version = version + 1,
            updated_at = ?, completed_at = ?
        WHERE id = ? AND job_id = ? AND version = ? AND phase = 'publish'
    `).bind(totalCount, now, now, INDEX_STATE_ID, state.job_id, state.version);
    await markIndexReady(indexDb, {
        totalCount,
        lastUpdated: now,
        sourceUpdated: state.started_at,
        alreadyPaused: true,
        publicationGuards: [guardStatement],
        completionStatements: [completionStatement],
    });
}

/** Start or resume one bounded management rebuild invocation. */
export async function advanceWorkerIndexRebuild(context, options = {}) {
    context = { ...context, env: withD1QueryBudget(context.env) };
    const { env } = context;
    const indexDb = getIndexDb(env);
    if (!indexDb) return null;
    if ((await getIndexCoverage(indexDb)).mode === 'hybrid') {
        throw new Error('Full management rebuild is disabled in hybrid mode; legacy KV data must stay in place');
    }
    let state = options.state || await getWorkerIndexRebuildState(indexDb);
    if (!isWorkerIndexRebuildPending(state)) {
        if (options.resumeOnly) return null;
        state = await startWorkerRebuild(indexDb);
    }
    const db = getDatabase(env);
    try {
        for (let page = 0; page < WORKER_REBUILD_MAX_PAGES && isWorkerIndexRebuildPending(state); page++) {
            const budget = getD1QueryBudget(env);
            // Optional primary D1 list + bulk metadata, write batch and state
            // read use four calls. Reserve publication and error handling.
            if (budget && budget.remaining < 8) {
                return rebuildResult(state, env, { stopReason: 'D1_QUERY_BUDGET' });
            }
            if (state.phase === 'publish') break;
            const previous = state;
            if (state.phase === 'clear') await clearRebuildPage(indexDb, state);
            else await importRebuildPage(indexDb, db, state);
            state = await getWorkerIndexRebuildState(indexDb);
            if (!state || (state.job_id === previous.job_id && state.version === previous.version)) {
                throw new Error('Rebuild checkpoint did not advance; the dedicated index state changed');
            }
        }
        if (state.phase === 'publish') {
            getD1QueryBudget(env)?.ensure(4);
            await publishWorkerRebuild(indexDb, state);
            state = await getWorkerIndexRebuildState(indexDb);
        }
        return rebuildResult(state, env);
    } catch (error) {
        return rebuildResult(state, env, {
            success: isD1QueryBudgetError(error),
            error: error?.message || String(error),
            stopReason: isD1QueryBudgetError(error) ? 'D1_QUERY_BUDGET' : undefined,
        });
    }
}
