/**
 * Read-only SQL implementation of the index list contract.
 *
 * Both public entry points return null when the dedicated index is not
 * configured or has not completed migration. Callers can then use the
 * existing KV index unchanged.
 * Destructive readers can require the dedicated index and receive failures
 * instead of silently falling back to a retired KV snapshot.
 */

import {
    INDEX_SCHEMA_VERSION,
    INDEX_STATE_ID,
    getIndexDb,
} from './indexSql.js';
import { getIndexCoverage } from './indexMode.js';
import { getD1BindingIdentity } from './d1QueryBudget.js';
import {
    buildIndexWhere,
    d1RowToFileRecord,
    sqliteTextLength,
} from './indexFilter.js';
import {
    queryHybridIndex,
    queryHybridMeta,
    queryHybridStats,
} from './indexHybridQuery.js';

const FILTERED_COUNT_CACHE_TTL_MS = 60_000;
const FILTERED_COUNT_CACHE_MAX_ENTRIES = 200;
const filteredCountCaches = new WeakMap();

/**
 * @returns {Promise<object|null>} readIndex-compatible result, or null for KV fallback
 */
export async function queryIndex(context, options = {}) {
    const db = getIndexDb(context?.env);
    const requireDedicatedIndex = options.requireDedicatedIndex === true;
    if (!db) {
        if (requireDedicatedIndex) {
            const unavailable = new Error('Dedicated index binding is unavailable');
            unavailable.code = 'DEDICATED_INDEX_UNAVAILABLE';
            throw unavailable;
        }
        return null;
    }

    let coverage;
    try {
        coverage = await getIndexCoverage(db);
    } catch (error) {
        if (requireDedicatedIndex) {
            const queryError = new Error(
                `Dedicated index state query failed: ${error?.message || String(error)}`,
            );
            queryError.code = 'DEDICATED_INDEX_QUERY_FAILED';
            queryError.cause = error;
            throw queryError;
        }
        // Once an index binding exists, the coverage mode is part of the
        // result's correctness contract. Falling back to KV when that state
        // cannot be read can present only the retired historical snapshot as
        // if it were complete. Fail closed here; ordinary full-index file
        // query failures may still use the established KV fallback below.
        throw hybridError(
            'HYBRID_INDEX_QUERY_FAILED',
            `Index coverage query failed: ${error?.message || String(error)}`,
            error,
        );
    }

    if (coverage.mode === 'hybrid') {
        if (!coverage.ready) {
            throw hybridError('HYBRID_INDEX_NOT_READY', 'Hybrid index is not ready');
        }
        if (options.d1Only) {
            return queryD1ForHybrid(context, options);
        }
        if (options.requireFullMetadata) return null;
        return queryHybridIndex(context, options, {
            getCoverage: async () => coverage,
            queryD1Side: queryD1ForHybrid,
        });
    }

    if (!coverage.ready) {
        if (requireDedicatedIndex) {
            const unavailable = new Error('Dedicated index is not ready');
            unavailable.code = 'DEDICATED_INDEX_NOT_READY';
            throw unavailable;
        }
        return null;
    }
    if (options.requireFullMetadata) return null;

    return queryD1Index(context, options, {
        requireDedicatedIndex,
    });
}

async function queryD1ForHybrid(context, options) {
    try {
        return await queryD1Index(context, options, { throwOnError: true });
    } catch (error) {
        throw hybridError(
            'HYBRID_INDEX_QUERY_FAILED',
            `Hybrid D1 query failed: ${error?.message || String(error)}`,
            error,
        );
    }
}

async function queryD1Index(context, options, { throwOnError = false } = {}) {
    const db = requireIndexDb(context);
    const requireDedicatedIndex = options.requireDedicatedIndex === true;
    try {
        const state = await db.prepare(`
            SELECT state.last_updated, totals.revision
            FROM index_state AS state
            LEFT JOIN index_totals AS totals ON totals.id = state.id
            WHERE state.id = ?
        `).bind(INDEX_STATE_ID).first();
        const query = buildWhere(options);
        const normalizedDirectory = normalizeDirectory(options.directory);
        const requestedDirectory = normalizedDirectory ? `${normalizedDirectory}/` : '';
        const includeSubdirFiles = Boolean(options.includeSubdirFiles);
        const accessMode = directoryAccessMode(options);
        const useAggregates = canUseDirectoryAggregates(options);

        if (options.countOnly) {
            const countRow = useAggregates
                ? await queryDirectoryScopeCounts(db, requestedDirectory, accessMode)
                : await queryFilteredDirectoryCounts(
                    db,
                    query,
                    requestedDirectory,
                    state?.revision,
                    options
                );

            return {
                success: true,
                totalCount: Number(countRow?.total_count) || 0,
                indexLastUpdated: Number(state?.last_updated) || 0,
            };
        }

        const totalRow = useAggregates
            ? await queryDirectoryScopeCounts(db, requestedDirectory, accessMode)
            : await queryFilteredDirectoryCounts(
                db,
                query,
                requestedDirectory,
                state?.revision,
                options
            );

        const totalCount = Number(totalRow?.total_count) || 0;
        const directFileCount = Number(totalRow?.direct_file_count) || 0;
        const directories = options.skipDirectories
            ? []
            : useAggregates
                ? await queryDirectoriesFromStats(db, requestedDirectory, accessMode)
                : await queryDirectories(db, query, requestedDirectory);

        const start = Math.max(0, toInteger(options.start, 0));
        const requestedCount = toInteger(options.count, 50);
        const pageClause = includeSubdirFiles ? '' : 'AND f.dir = ?';
        const pageParams = includeSubdirFiles ? [] : [requestedDirectory];
        const limitClause = requestedCount === -1
            ? ''
            : 'LIMIT ? OFFSET ?';
        const limitParams = requestedCount === -1
            ? []
            : [Math.max(1, requestedCount), start];

        const rows = await db.prepare(`
            SELECT f.*
            FROM file_index AS f
            ${query.whereSql} ${pageClause}
            ORDER BY f.ts DESC, f.id ASC
            ${limitClause}
        `).bind(
            ...query.params,
            ...pageParams,
            ...limitParams
        ).all();

        const files = (rows?.results || []).map(toFileRecord);
        return {
            files,
            directories,
            totalCount,
            directFileCount,
            directFolderCount: directories.length,
            indexLastUpdated: Number(state?.last_updated) || 0,
            returnedCount: files.length,
            success: true,
        };
    } catch (error) {
        if (throwOnError) throw error;
        console.warn(
            requireDedicatedIndex
                ? 'SQL index query failed:'
                : 'SQL index query failed, falling back to KV:',
            error?.message,
        );
        if (requireDedicatedIndex) {
            const queryError = new Error(
                `Dedicated index query failed: ${error?.message || String(error)}`,
            );
            queryError.code = 'DEDICATED_INDEX_QUERY_FAILED';
            queryError.cause = error;
            throw queryError;
        }
        return null;
    }
}

/**
 * Return one random ready-index row without materializing the matching list.
 *
 * Exact rowid probes make dense indexes cheap and keep every matching file
 * equally likely. Sparse or narrow filters use a cached count and one paged
 * query after a bounded number of misses. A ready empty result is distinct
 * from null, which requests the caller's KV fallback.
 *
 * @param {{env: Record<string, any>}} context
 * @param {Record<string, any>} options
 * @returns {Promise<{success: true, file: object|null, indexLastUpdated: number}|null>}
 */
export async function queryRandomIndexCandidate(context, options = {}) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    try {
        const coverage = await getIndexCoverage(db);
        // A D1 row probe would omit the legacy KV side in hybrid mode.
        if (coverage.mode === 'hybrid') return null;
        const state = await db.prepare(`
            SELECT ready, schema_version, last_updated
            FROM index_state
            WHERE id = ?
        `).bind(INDEX_STATE_ID).first();
        if (!state ||
            Number(state.ready) !== 1 ||
            Number(state.schema_version) !== INDEX_SCHEMA_VERSION) {
            return null;
        }

        // SQLite optimizes each endpoint seek. MIN and MAX together would
        // scan the entire table on every random request.
        const [firstRow, lastRow] = await Promise.all([
            db.prepare('SELECT rowid FROM file_index ORDER BY rowid ASC LIMIT 1').first(),
            db.prepare('SELECT rowid FROM file_index ORDER BY rowid DESC LIMIT 1').first(),
        ]);
        const minRowId = Number(firstRow?.rowid);
        const maxRowId = Number(lastRow?.rowid);
        if (!Number.isFinite(minRowId) || !Number.isFinite(maxRowId)) {
            return {
                success: true,
                file: null,
                indexLastUpdated: Number(state.last_updated) || 0,
            };
        }

        const query = buildWhere({
            ...options,
            includeSubdirFiles: true,
        });
        const random = () => {
            const value = typeof options.random === 'function' ? Number(options.random()) : Math.random();
            return Number.isFinite(value) ? Math.min(0.999999999999, Math.max(0, value)) : Math.random();
        };
        const span = Math.max(1, maxRowId - minRowId + 1);
        const predicate = query.whereSql ? `${query.whereSql} AND` : 'WHERE';

        for (let attempt = 0; attempt < 8; attempt++) {
            const row = await db.prepare(`
                SELECT f.*
                FROM file_index AS f
                ${predicate} f.rowid = ?
            `).bind(...query.params, minRowId + Math.floor(random() * span)).first();
            if (row) {
                return {
                    success: true,
                    file: toFileRecord(row),
                    indexLastUpdated: Number(state.last_updated) || 0,
                };
            }
        }

        const count = await queryIndex(context, { ...options, countOnly: true });
        if (!count) return null;
        if (!count.totalCount) return { success: true, file: null, indexLastUpdated: count.indexLastUpdated };
        const page = await queryIndex(context, {
            ...options,
            countOnly: false,
            count: 1,
            start: Math.floor(random() * count.totalCount),
            includeSubdirFiles: true,
            skipDirectories: true,
        });
        if (!page) return null;
        return {
            success: true,
            file: page.files[0] || null,
            indexLastUpdated: page.indexLastUpdated,
        };
    } catch (error) {
        console.warn('SQL random index query failed, falling back to KV:', error?.message);
        return null;
    }
}

/**
 * Build the same nested directory tree shape as indexManager.getDirectoryTree.
 *
 * @returns {Promise<Array<object>|null>}
 */
export async function queryDirectoryTree(context) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    try {
        const coverage = await getIndexCoverage(db);
        // The caller's readIndex fallback builds the complete hybrid tree.
        if (coverage.mode === 'hybrid' || !coverage.ready) return null;
        const rows = await db.prepare(`
            SELECT DISTINCT dir
            FROM index_directory_stats
            WHERE file_count > 0 AND dir <> ''
            ORDER BY dir
        `).all();
        const paths = new Set();

        for (const row of rows?.results || []) {
            const normalized = String(row.dir || '')
                .replace(/^\/+/, '')
                .replace(/\/+$/, '');
            if (!normalized) continue;

            let current = '';
            for (const segment of normalized.split('/').filter(Boolean)) {
                current = current ? `${current}/${segment}` : segment;
                paths.add(current);
            }
        }

        const directoryPaths = [...paths].sort((a, b) => {
            const depth = a.split('/').length - b.split('/').length;
            return depth || a.localeCompare(b);
        });
        const nodes = new Map();

        for (const path of directoryPaths) {
            const segments = path.split('/');
            const name = segments.at(-1) || '';
            const value = `${path}/`;
            nodes.set(path, {
                name,
                title: name,
                label: name,
                key: value,
                value,
                path: value,
                children: [],
            });
        }

        const roots = [];
        for (const path of directoryPaths) {
            const node = nodes.get(path);
            const slash = path.lastIndexOf('/');
            const parent = slash === -1 ? null : nodes.get(path.substring(0, slash));
            if (parent) parent.children.push(node);
            else roots.push(node);
        }
        sortTree(roots);
        return roots;
    } catch (error) {
        console.warn('SQL directory tree failed, falling back to KV:', error?.message);
        return null;
    }
}

/**
 * SQL equivalent of indexManager.getIndexInfo.
 */
export async function queryIndexInfo(context) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    try {
        const coverage = await getIndexCoverage(db);
        // D1 aggregates alone omit the legacy side in hybrid mode.
        if (coverage.mode === 'hybrid' || !coverage.ready) return null;
        const state = await db.prepare(
            'SELECT last_updated FROM index_state WHERE id = ?'
        ).bind(INDEX_STATE_ID).first();
        const [channelRows, directoryRows, typeRows, oldest, newest, totalRow] = await Promise.all([
            db.prepare(`
                SELECT CASE
                    WHEN channel = 'TelegramNew' THEN 'Telegram'
                    WHEN channel = '' THEN 'Telegraph'
                    ELSE channel
                END AS channel, SUM(file_count) AS count
                FROM index_channel_stats
                GROUP BY CASE
                    WHEN channel = 'TelegramNew' THEN 'Telegram'
                    WHEN channel = '' THEN 'Telegraph'
                    ELSE channel
                END
            `).all(),
            db.prepare(`
                SELECT CASE WHEN dir = '' THEN '/' ELSE dir END AS dir,
                       SUM(file_count) AS count
                FROM index_directory_stats
                GROUP BY CASE WHEN dir = '' THEN '/' ELSE dir END
            `).all(),
            db.prepare(`
                SELECT CASE
                    WHEN list_type <> 'White' AND label = 'adult' THEN 'Block'
                    WHEN list_type = '' THEN 'None'
                    ELSE list_type
                END AS list_type, SUM(file_count) AS count
                FROM index_list_type_stats
                GROUP BY CASE
                    WHEN list_type <> 'White' AND label = 'adult' THEN 'Block'
                    WHEN list_type = '' THEN 'None'
                    ELSE list_type
                END
            `).all(),
            db.prepare('SELECT * FROM file_index ORDER BY ts ASC, id ASC LIMIT 1').first(),
            db.prepare('SELECT * FROM file_index ORDER BY ts DESC, id ASC LIMIT 1').first(),
            db.prepare(`
                SELECT total_count
                FROM index_totals
                WHERE id = ?
            `).bind(INDEX_STATE_ID).first(),
        ]);

        return {
            success: true,
            totalFiles: Number(totalRow?.total_count) || 0,
            lastUpdated: Number(state?.last_updated) || 0,
            channelStats: rowsToCountObject(channelRows?.results, 'channel'),
            directoryStats: rowsToCountObject(directoryRows?.results, 'dir'),
            typeStats: rowsToCountObject(typeRows?.results, 'list_type'),
            oldestFile: oldest ? toFileRecord(oldest) : undefined,
            newestFile: newest ? toFileRecord(newest) : undefined,
        };
    } catch (error) {
        console.warn('SQL index info failed, falling back to KV:', error?.message);
        return null;
    }
}

/**
 * SQL equivalent of the aggregate part of the management stats endpoint.
 */
export async function queryIndexStats(context) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    try {
        const coverage = await getIndexCoverage(db);
        if (coverage.mode === 'hybrid') {
            if (!coverage.ready) return null;
            return await queryHybridStats(context, {
                getCoverage: async () => coverage,
            });
        }
        if (!coverage.ready) return null;
        const [totalRow, fileTypeRows, channelRows] = await Promise.all([
            db.prepare(`
                SELECT total_count AS total_files,
                       COALESCE(total_size_mb, 0) AS total_size
                FROM index_totals
                WHERE id = ?
            `).bind(INDEX_STATE_ID).first(),
            db.prepare(`
                SELECT extension AS ext,
                       SUM(file_count) AS count,
                       COALESCE(SUM(total_size_mb), 0) AS size
                FROM index_extension_stats
                GROUP BY extension
            `).all(),
            db.prepare(`
                SELECT CASE
                    WHEN channel_name <> '' THEN channel_name
                    WHEN channel <> '' THEN channel
                    ELSE 'Unknown'
                END AS channel,
                SUM(file_count) AS count,
                COALESCE(SUM(total_size_mb), 0) AS size
                FROM index_channel_stats
                GROUP BY CASE
                    WHEN channel_name <> '' THEN channel_name
                    WHEN channel <> '' THEN channel
                    ELSE 'Unknown'
                END
            `).all(),
        ]);

        const fileTypes = (fileTypeRows?.results || []).map(row => ({
            ext: row.ext || 'unknown',
            count: Number(row.count) || 0,
            size: roundToTwo(row.size),
        }));
        const channels = (channelRows?.results || []).map(row => ({
            channel: row.channel || 'Unknown',
            count: Number(row.count) || 0,
            size: roundToTwo(row.size),
        }));

        return {
            totalFiles: Number(totalRow?.total_files) || 0,
            totalSize: roundToTwo(totalRow?.total_size),
            fileTypes,
            channels,
            fileTypesList: sortStatsEntries(fileTypes, 'count'),
            channelsList: sortStatsEntries(channels, 'count'),
        };
    } catch (error) {
        console.warn('SQL index stats failed, falling back to KV:', error?.message);
        return null;
    }
}

/**
 * Storage diagnostics for the dedicated D1 index. Reading the retired KV
 * bucket snapshot after D1 has taken over would spend KV reads on stale data,
 * so this path reports logical D1 totals instead.
 */
export async function queryIndexStorageStats(context) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    try {
        const coverage = await getIndexCoverage(db);
        if (coverage.mode === 'hybrid') {
            if (!coverage.ready) {
                throw hybridError(
                    'HYBRID_INDEX_NOT_READY',
                    'Hybrid index is not ready',
                );
            }
            const meta = await queryHybridMeta(context, {
                getCoverage: async () => coverage,
            });
            if (!meta?.success) {
                throw hybridError(
                    'HYBRID_INDEX_QUERY_FAILED',
                    meta?.error || 'Hybrid logical storage statistics are unavailable',
                );
            }
            const totalSizeMB = roundToTwo(meta.totalSizeMB);
            return {
                success: true,
                source: 'hybrid',
                isChunked: false,
                storageVersion: INDEX_SCHEMA_VERSION,
                totalCount: Number(meta.totalCount) || 0,
                totalSize: Math.round(totalSizeMB * 1024 * 1024),
                totalSizeMB,
                totalChunks: 0,
                existingChunks: 0,
                metadata: {
                    storageVersion: INDEX_SCHEMA_VERSION,
                    mode: coverage.mode,
                    legacyUnmigrated: true,
                    totalCount: Number(meta.totalCount) || 0,
                    totalSizeMB,
                    lastUpdated: Number(meta.lastUpdated) || 0,
                    sourceUpdated: Number(meta.sourceUpdated) || 0,
                    activatedAt: Number(coverage.activatedAt) || 0,
                },
            };
        }
        if (!coverage.ready) return null;
        const row = await db.prepare(`
            SELECT state.last_updated,
                   state.source_updated,
                   totals.total_count,
                   totals.total_size_mb,
                   totals.revision
            FROM index_state AS state
            LEFT JOIN index_totals AS totals ON totals.id = state.id
            WHERE state.id = ?
        `).bind(INDEX_STATE_ID).first();
        const totalCount = Number(row?.total_count) || 0;
        const totalSizeMB = roundToTwo(row?.total_size_mb);

        return {
            success: true,
            source: 'd1',
            isChunked: false,
            storageVersion: INDEX_SCHEMA_VERSION,
            totalCount,
            totalSize: Math.round(totalSizeMB * 1024 * 1024),
            totalSizeMB,
            totalChunks: 0,
            existingChunks: 0,
            metadata: {
                storageVersion: INDEX_SCHEMA_VERSION,
                totalCount,
                totalSizeMB,
                lastUpdated: Number(row?.last_updated) || 0,
                sourceUpdated: Number(row?.source_updated) || 0,
                revision: Number(row?.revision) || 0,
            },
        };
    } catch (error) {
        if (String(error?.code || '').startsWith('HYBRID_')) throw error;
        console.warn('SQL index storage stats failed, falling back to KV:', error?.message);
        return null;
    }
}

/**
 * Return a bounded set of distinct tags directly from the slim index.
 */
export async function queryTagSuggestions(context, options = {}) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    const prefix = String(options.prefix || '').trim().toLowerCase();
    const limit = Math.min(100, Math.max(1, toInteger(options.limit, 20)));

    try {
        const coverage = await getIndexCoverage(db);
        // The route falls back to its bounded complete hybrid sample.
        if (coverage.mode === 'hybrid' || !coverage.ready) return null;
        const rows = await db.prepare(`
            SELECT DISTINCT tag.value AS tag
            FROM file_index AS f, json_each(f.tags_lower) AS tag
            WHERE substr(tag.value, 1, ?) = ?
            ORDER BY tag.value
            LIMIT ?
        `).bind(sqliteTextLength(prefix), prefix, limit + 1).all();
        const values = (rows?.results || []).map(row => row.tag).filter(Boolean);
        const tags = values.slice(0, limit);
        return {
            success: true,
            prefix,
            tags,
            total: tags.length,
            hasMore: values.length > limit,
        };
    } catch (error) {
        console.warn('SQL tag suggestions failed, falling back to KV:', error?.message);
        return null;
    }
}

function rowsToCountObject(rows, key) {
    const result = {};
    for (const row of rows || []) {
        result[row[key] || ''] = Number(row.count) || 0;
    }
    return result;
}

function sortStatsEntries(entries, key) {
    return entries.sort((a, b) =>
        (b[key] - a[key]) ||
        String(a.ext || a.channel).localeCompare(String(b.ext || b.channel))
    );
}

function roundToTwo(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}

function buildWhere(options) {
    return buildIndexWhere(options);
}

function hasAdvancedFilters(options) {
    return Boolean(
        String(options.search || '').trim() ||
        toArray(options.channel).length ||
        toArray(options.listType).length ||
        toArray(options.label).length ||
        toArray(options.fileType).length ||
        toArray(options.channelName).length ||
        toArray(options.mimeContains).length ||
        toArray(options.includeTags).length ||
        toArray(options.excludeTags).length ||
        (options.orientation && options.orientation !== 'auto')
    );
}

function directoryAccessMode(options) {
    const values = [...new Set(toArray(options.accessStatus).map(value => String(value)))];
    if (values.length === 0) return 'all';
    if (values.every(value => value === 'normal' || value === 'blocked')) {
        if (values.includes('normal') && values.includes('blocked')) return 'all';
        return values[0];
    }
    return null;
}

function canUseDirectoryAggregates(options) {
    return !hasAdvancedFilters(options) && directoryAccessMode(options) !== null;
}

async function queryFilteredDirectoryCounts(
    db,
    query,
    requestedDirectory,
    revision,
    options
) {
    const cacheKey = filteredCountCacheKey(options);
    const cached = readFilteredCountCache(db, revision, cacheKey);
    if (cached) return cached;

    const row = await db.prepare(`
        SELECT
            COUNT(*) AS total_count,
            COALESCE(SUM(CASE WHEN f.dir = ? THEN 1 ELSE 0 END), 0)
                AS direct_file_count
        FROM file_index AS f
        ${query.whereSql}
    `).bind(requestedDirectory, ...query.params).first();
    const value = {
        total_count: Number(row?.total_count) || 0,
        direct_file_count: Number(row?.direct_file_count) || 0,
    };
    writeFilteredCountCache(db, revision, cacheKey, value);
    return value;
}

function filteredCountCacheKey(options) {
    const sortedValues = value => toArray(value)
        .map(item => String(item))
        .sort();
    return JSON.stringify({
        directory: normalizeDirectory(options.directory),
        includeSubdirFiles: Boolean(options.includeSubdirFiles),
        channel: sortedValues(options.channel).map(value => value.toLowerCase()),
        listType: sortedValues(options.listType),
        accessStatus: sortedValues(options.accessStatus),
        label: sortedValues(options.label),
        fileType: sortedValues(options.fileType),
        channelName: sortedValues(options.channelName),
        mimeContains: sortedValues(options.mimeContains),
        includeTags: sortedValues(options.includeTags).map(value => value.toLowerCase()),
        excludeTags: sortedValues(options.excludeTags).map(value => value.toLowerCase()),
        orientation: String(options.orientation || ''),
        search: String(options.search || '').trim().toLowerCase(),
    });
}

function readFilteredCountCache(db, revision, key) {
    const cache = filteredCountCaches.get(getD1BindingIdentity(db));
    const entry = cache?.get(key);
    if (!entry) return null;
    if (entry.revision === Number(revision) &&
        entry.expiresAt > Date.now()) {
        return entry.value;
    }
    cache.delete(key);
    return null;
}

function writeFilteredCountCache(db, revision, key, value) {
    const identity = getD1BindingIdentity(db);
    let cache = filteredCountCaches.get(identity);
    if (!cache) {
        cache = new Map();
        filteredCountCaches.set(identity, cache);
    }
    cache.delete(key);
    cache.set(key, {
        revision: Number(revision) || 0,
        expiresAt: Date.now() + FILTERED_COUNT_CACHE_TTL_MS,
        value,
    });
    while (cache.size > FILTERED_COUNT_CACHE_MAX_ENTRIES) {
        cache.delete(cache.keys().next().value);
    }
}

async function queryDirectoryScopeCounts(db, requestedDirectory, accessMode) {
    const useAccessStats = accessMode === 'normal' || accessMode === 'blocked';
    const sourceTable = useAccessStats
        ? 'index_directory_access_stats'
        : 'index_directory_stats';
    const sourceFilter = useAccessStats ? 'AND stats.access_key = ?' : '';
    const sourceParams = useAccessStats ? [accessMode] : [];
    const row = await db.prepare(`
        WITH RECURSIVE scope(dir) AS (
            SELECT ?
            UNION
            SELECT stats.dir
            FROM ${sourceTable} AS stats
            JOIN scope AS parent
              ON length(stats.dir) > length(parent.dir)
             AND substr(stats.dir, 1, length(parent.dir)) = parent.dir
            WHERE stats.file_count > 0 ${sourceFilter}
        )
        SELECT
            COALESCE(SUM(stats.file_count), 0) AS total_count,
            COALESCE(SUM(
                CASE WHEN stats.dir = ? THEN stats.file_count ELSE 0 END
            ), 0) AS direct_file_count
        FROM scope
        LEFT JOIN ${sourceTable} AS stats
          ON stats.dir = scope.dir
         ${useAccessStats ? 'AND stats.access_key = ?' : ''}
    `).bind(
        requestedDirectory,
        ...sourceParams,
        requestedDirectory,
        ...sourceParams
    ).first();

    return {
        total_count: Number(row?.total_count) || 0,
        direct_file_count: Number(row?.direct_file_count) || 0,
    };
}

async function queryDirectoriesFromStats(db, prefix, accessMode) {
    const prefixLength = sqliteTextLength(prefix);
    const offset = prefixLength + 1;
    const useAccessStats = accessMode === 'normal' || accessMode === 'blocked';
    const sourceTable = useAccessStats
        ? 'index_directory_access_stats'
        : 'index_directory_stats';
    const sourceFilter = useAccessStats ? 'AND access_key = ?' : '';
    const sourceParams = useAccessStats ? [accessMode] : [];
    const rows = await db.prepare(`
        SELECT DISTINCT substr(
            dir,
            ?,
            instr(substr(dir, ?), '/') - 1
        ) AS directory
        FROM ${sourceTable}
        WHERE file_count > 0
          AND dir <> ?
          AND substr(dir, 1, ?) = ?
          AND instr(substr(dir, ?), '/') > 0
          ${sourceFilter}
        ORDER BY directory
    `).bind(
        offset,
        offset,
        prefix,
        prefixLength,
        prefix,
        offset,
        ...sourceParams
    ).all();

    return (rows?.results || [])
        .map(row => row.directory)
        .filter(Boolean)
        .map(directory => `${prefix}${directory}`);
}

async function queryDirectories(db, query, prefix) {
    const prefixLength = sqliteTextLength(prefix);
    const offset = prefixLength + 1;
    const rows = await db.prepare(`
        SELECT DISTINCT substr(
            f.dir,
            ?,
            instr(substr(f.dir, ?), '/') - 1
        ) AS directory
        FROM file_index AS f
        ${query.whereSql}
          AND f.dir <> ?
          AND substr(f.dir, 1, ?) = ?
          AND instr(substr(f.dir, ?), '/') > 0
        ORDER BY directory
    `).bind(
        offset,
        offset,
        ...query.params,
        prefix,
        prefixLength,
        prefix,
        offset
    ).all();

    return (rows?.results || [])
        .map(row => row.directory)
        .filter(Boolean)
        .map(directory => `${prefix}${directory}`);
}

function addListTypeWhere(where, params, values) {
    if (!values.length) return;
    const clauses = [];
    for (const value of values) {
        if (value === 'None') {
            clauses.push(`(f.list_type IS NULL OR f.list_type = '' OR f.list_type = 'None')`);
        } else if (value === 'White' || value === 'Block') {
            clauses.push('f.list_type = ?');
            params.push(value);
        }
    }
    if (!clauses.length) {
        where.push('0 = 1');
    } else {
        where.push(`(${clauses.join(' OR ')})`);
    }
}

function addAccessWhere(where, params, values) {
    if (!values.length) return;
    const clauses = [];
    const blocked = `(f.list_type = 'Block' OR (f.label = 'adult' AND f.list_type <> 'White'))`;
    for (const value of values) {
        if (value === 'normal') clauses.push(`NOT ${blocked}`);
        if (value === 'blocked') clauses.push(blocked);
    }
    where.push(clauses.length ? `(${clauses.join(' OR ')})` : '0 = 1');
}

function addLabelWhere(where, params, values) {
    if (!values.length) return;
    const clauses = [];
    for (const value of values) {
        if (value === 'normal') {
            clauses.push(`(f.label IS NULL OR f.label IN ('', 'None', 'everyone'))`);
        } else if (value === 'teen' || value === 'adult') {
            clauses.push('f.label = ?');
            params.push(value);
        }
    }
    where.push(clauses.length ? `(${clauses.join(' OR ')})` : '0 = 1');
}

function addFileTypeWhere(where, params, values, mimeContains = []) {
    if (!values.length && !mimeContains.length) return;
    const clauses = [];
    for (const value of values) {
        if (value === 'image') clauses.push("substr(f.mime, 1, 6) = 'image/'");
        else if (value === 'video') clauses.push("substr(f.mime, 1, 6) = 'video/'");
        else if (value === 'audio') clauses.push("substr(f.mime, 1, 6) = 'audio/'");
        else if (value === 'other') {
            clauses.push(`(substr(f.mime, 1, 6) <> 'image/'
                AND substr(f.mime, 1, 6) <> 'video/'
                AND substr(f.mime, 1, 6) <> 'audio/')`);
        }
    }

    // Random image `content` accepts both standard type names and arbitrary
    // MIME substrings. KV applies one OR across the original values, so SQL
    // must not AND the two filter representations together.
    for (const value of mimeContains) {
        const mimePart = String(value || '');
        if (!mimePart) continue;
        clauses.push('instr(f.mime, ?) > 0');
        params.push(mimePart);
    }

    where.push(clauses.length ? `(${clauses.join(' OR ')})` : '0 = 1');
}

function addChannelNameWhere(where, params, values) {
    if (!values.length) return;
    const clauses = [];
    for (const value of values) {
        const delimiter = value.indexOf(':');
        if (delimiter === -1) {
            clauses.push('f.channel_name = ?');
            params.push(value);
        } else {
            clauses.push('(f.channel = ? AND f.channel_name = ?)');
            params.push(value.slice(0, delimiter), value.slice(delimiter + 1));
        }
    }
    where.push(`(${clauses.join(' OR ')})`);
}

function addOrientationWhere(where, orientation) {
    if (!orientation || orientation === 'auto') return;
    // Match random/index.js: missing dimensions are excluded.
    if (orientation === 'landscape') {
        where.push('(f.width > 0 AND f.height > 0 AND f.width * 10 > f.height * 11)');
    } else if (orientation === 'portrait') {
        where.push('(f.width > 0 AND f.height > 0 AND f.width * 10 < f.height * 9)');
    } else if (orientation === 'square') {
        where.push(`(f.width > 0 AND f.height > 0
            AND f.width * 10 >= f.height * 9
            AND f.width * 10 <= f.height * 11)`);
    } else {
        where.push('0 = 1');
    }
}

function toFileRecord(row) {
    return d1RowToFileRecord(row);
}

function normalizeDirectory(directory) {
    return String(directory || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
}

function toArray(value) {
    if (Array.isArray(value)) return value.filter(item => item !== null && item !== undefined);
    return value === null || value === undefined || value === '' ? [] : [value];
}

function toInteger(value, fallback) {
    const number = Number.parseInt(value, 10);
    return Number.isFinite(number) ? number : fallback;
}

function parseJsonArray(value) {
    try {
        const parsed = JSON.parse(value || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function sortTree(nodes) {
    nodes.sort((a, b) => a.title.localeCompare(b.title));
    for (const node of nodes) sortTree(node.children);
}

function requireIndexDb(context) {
    const db = getIndexDb(context?.env);
    if (!db) {
        throw hybridError(
            'HYBRID_INDEX_NOT_READY',
            'Dedicated index binding is unavailable',
        );
    }
    return db;
}

function hybridError(code, message, cause) {
    const error = new Error(message);
    error.code = code;
    if (cause) error.cause = cause;
    return error;
}
