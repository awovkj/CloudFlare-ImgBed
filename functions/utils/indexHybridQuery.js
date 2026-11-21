/**
 * Query the hybrid index.
 *
 * Hybrid coverage keeps the completed KV index as an immutable legacy base.
 * D1 stores only files created or changed after activation, plus tombstones
 * for legacy deletions. A hybrid read therefore overlays D1 onto the cached
 * KV baseline without importing historical rows.
 */

import {
    INDEX_STATE_ID,
    getIndexDb,
} from './indexSql.js';
import { getIndexCoverage } from './indexMode.js';
import {
    buildIndexResult,
    compareIndexFiles,
    extractDirectory,
    filterIndexFiles,
    mergeHybridResults,
    mergeSortedFiles,
    normalizeDirectory,
} from './indexFilter.js';

const SUPPRESSION_IDS_PER_STATEMENT = 90;
const SUPPRESSION_STATEMENTS_PER_BATCH = 45;

/**
 * @param {{env: Record<string, any>}} context
 * @param {Record<string, any>} options
 * @param {{
 *   queryD1Side?: Function,
 *   getLegacyIndex?: Function,
 *   getCoverage?: Function
 * }} dependencies
 */
export async function queryHybridIndex(context, options = {}, dependencies = {}) {
    try {
        await assertHybridReady(context, dependencies.getCoverage);
        const legacy = await readHybridLegacy(
            context,
            options,
            dependencies.getLegacyIndex,
        );
        const start = Math.max(0, toInteger(options.start, 0));
        const count = toInteger(options.count, 50);
        if (!dependencies.queryD1Side) {
            throw createHybridError(
                'HYBRID_INDEX_QUERY_FAILED',
                'Hybrid D1 query dependency is unavailable',
            );
        }
        // Internal maintenance paths can explicitly read only rows that this
        // deployment has written to D1. Keep that mode strict: it neither
        // projects legacy KV rows into the result nor returns null fallback.
        if (options.d1Only) {
            const d1OnlyResult = await dependencies.queryD1Side(context, options);
            if (!d1OnlyResult?.success) {
                throw createHybridError(
                    'HYBRID_INDEX_QUERY_FAILED',
                    d1OnlyResult?.error || 'Hybrid D1-only query failed',
                );
            }
            return d1OnlyResult;
        }
        const candidateOptions = {
            ...options,
            start: 0,
            count: count === -1 ? -1 : start + Math.max(1, count),
        };
        const d1Result = await dependencies.queryD1Side(context, candidateOptions);
        if (!d1Result?.success) {
            throw createHybridError(
                'HYBRID_INDEX_QUERY_FAILED',
                d1Result?.error || 'Hybrid D1 query failed',
            );
        }
        return mergeHybridResults({
            legacyResult: legacy.result,
            legacyCandidateFiles: legacy.candidateFiles,
            d1Result,
            options,
        });
    } catch (error) {
        if (String(error?.code || '').startsWith('HYBRID_')) throw error;
        throw createHybridError(
            'HYBRID_INDEX_QUERY_FAILED',
            error?.message || String(error),
            error,
        );
    }
}

/**
 * Return the legacy portion after D1 overrides and tombstones are removed.
 * This is exported for statistics consumers that need to merge the same side.
 */
export async function getHybridLegacyFiles(
    context,
    options = {},
    dependencies = {},
) {
    await assertHybridReady(context, dependencies.getCoverage);
    return readHybridLegacy(context, options, dependencies.getLegacyIndex);
}

/**
 * Complete quota/channel metadata for hybrid coverage. Only the cached legacy
 * baseline and bounded D1 aggregate tables are read; D1 file rows are queried
 * only by the legacy IDs that need suppression.
 */
export async function queryHybridMeta(context, dependencies = {}) {
    try {
        const coverage = await resolveOptionalHybridCoverage(
            context,
            dependencies.getCoverage,
        );
        // Keep the helper directly usable from full/no-binding metadata
        // callers without making them handle an exception reserved for a
        // configured hybrid index that is paused or broken.
        if (!coverage) return null;
        const db = requireIndexDb(context);
        const legacy = await readHybridLegacy(
            context,
            { count: -1, includeSubdirFiles: true },
            dependencies.getLegacyIndex,
        );
        const d1 = await readD1Meta(db);
        const legacyMeta = summarizeLegacyMeta(legacy.matchedFiles);

        return {
            success: true,
            lastUpdated: Math.max(
                Number(legacy.index?.lastUpdated) || 0,
                d1.lastUpdated,
            ),
            sourceUpdated: Math.max(
                Number(legacy.index?.sourceUpdated) || 0,
                d1.sourceUpdated,
            ),
            totalCount: legacyMeta.totalCount + d1.totalCount,
            totalSizeMB: roundToTwo(legacyMeta.totalSizeMB + d1.totalSizeMB),
            channelStats: mergeChannelStats(
                legacyMeta.channelStats,
                d1.channelStats,
            ),
            source: 'hybrid',
        };
    } catch (error) {
        if (String(error?.code || '').startsWith('HYBRID_')) throw error;
        throw createHybridError(
            'HYBRID_INDEX_QUERY_FAILED',
            error?.message || String(error),
            error,
        );
    }
}

/**
 * Full hybrid storage statistics, composed from the legacy baseline and D1
 * aggregate tables. It never materializes the D1 file table.
 */
export async function queryHybridStats(context, dependencies = {}) {
    try {
        await assertHybridReady(context, dependencies.getCoverage);
        const db = requireIndexDb(context);
        const legacy = await readHybridLegacy(
            context,
            { count: -1, includeSubdirFiles: true },
            dependencies.getLegacyIndex,
        );
        const [legacyStats, d1Stats] = await Promise.all([
            Promise.resolve(summarizeLegacyStats(legacy.matchedFiles)),
            readD1Stats(db),
        ]);

        const fileTypes = mergeTypeStats(legacyStats.fileTypes, d1Stats.fileTypes);
        const channels = mergeNamedStats(legacyStats.channels, d1Stats.channels, 'channel');
        return {
            totalFiles: legacyStats.totalFiles + d1Stats.totalFiles,
            totalSize: roundToTwo(legacyStats.totalSize + d1Stats.totalSize),
            fileTypes,
            channels,
            fileTypesList: sortStatsEntries(fileTypes, 'count'),
            channelsList: sortStatsEntries(channels, 'count'),
            source: 'hybrid',
        };
    } catch (error) {
        if (String(error?.code || '').startsWith('HYBRID_')) throw error;
        throw createHybridError(
            'HYBRID_INDEX_QUERY_FAILED',
            error?.message || String(error),
            error,
        );
    }
}

async function readHybridLegacy(context, options, getLegacyIndex) {
    let index;
    try {
        if (getLegacyIndex) {
            index = await getLegacyIndex(context);
        } else {
            const module = await import('./indexManager.js');
            index = await module.readLegacyIndex(context, {
                strictPending: true,
                hybrid: true,
            });
        }
    } catch (error) {
        throw createHybridError(
            'HYBRID_LEGACY_INDEX_UNAVAILABLE',
            `Hybrid legacy index is unavailable: ${error?.message || String(error)}`,
            error,
        );
    }
    if (!index?.success || !Array.isArray(index.files)) {
        throw createHybridError(
            'HYBRID_LEGACY_INDEX_UNAVAILABLE',
            index?.error || 'Hybrid legacy index is unavailable',
        );
    }

    const allOptions = {
        ...options,
        start: 0,
        count: -1,
        includeSubdirFiles: true,
        countOnly: false,
    };
    const all = filterIndexFiles(index.files, allOptions, index.lastUpdated);
    const suppressedIds = await readSuppressedIds(
        requireIndexDb(context),
        all.files.map(file => file.id),
    );
    const matchedFiles = suppressedIds.size > 0
        ? all.files.filter(file => !suppressedIds.has(file.id))
        : all.files;
    const filtered = filterIndexFiles(
        matchedFiles,
        {
            ...options,
            start: 0,
            count: -1,
            includeSubdirFiles: true,
            countOnly: false,
        },
        index.lastUpdated,
    );
    // filterIndexFiles preserves the KV snapshot's original order. D1 pages
    // use SQLite's binary ORDER BY contract, so normalize the legacy side
    // before either pagination or the two-way merge consumes it.
    const sortedFiles = filtered.files.slice().sort(compareIndexFiles);
    const normalizedDirectory = normalizeDirectory(options.directory);
    const directPrefix = normalizedDirectory ? `${normalizedDirectory}/` : '';
    const directFiles = sortedFiles.filter(file => {
        const directory = normalizeLegacyDirectory(
            file?.metadata?.Directory || extractDirectory(file?.id),
        );
        return directory === directPrefix;
    });
    const candidateFiles = options.includeSubdirFiles
        ? sortedFiles
        : directFiles;
    const result = buildIndexResult({
        files: sortedFiles,
        matchedFiles: sortedFiles,
        directories: filtered.directories,
        directFileCount: directFiles.length,
        lastUpdated: index.lastUpdated,
        options,
    });

    return {
        index,
        matchedFiles,
        filtered,
        candidateFiles,
        result,
    };
}

async function resolveOptionalHybridCoverage(context, getCoverage = getIndexCoverage) {
    const db = getIndexDb(context?.env);
    if (!db) return null;

    let coverage;
    try {
        coverage = await getCoverage(db);
    } catch (error) {
        throw createHybridError(
            'HYBRID_INDEX_QUERY_FAILED',
            error?.message || String(error),
            error,
        );
    }
    if (coverage?.mode !== 'hybrid') return null;
    if (!coverage.ready) {
        throw createHybridError(
            'HYBRID_INDEX_NOT_READY',
            'Hybrid index is not ready',
        );
    }
    return coverage;
}

async function assertHybridReady(context, getCoverage = getIndexCoverage) {
    const db = requireIndexDb(context);
    let coverage;
    try {
        coverage = await getCoverage(db);
    } catch (error) {
        throw createHybridError(
            'HYBRID_INDEX_QUERY_FAILED',
            error?.message || String(error),
            error,
        );
    }
    if (coverage?.mode !== 'hybrid') {
        throw createHybridError(
            'HYBRID_INDEX_NOT_READY',
            'Dedicated index is not configured for hybrid coverage',
        );
    }
    if (!coverage.ready) {
        throw createHybridError(
            'HYBRID_INDEX_NOT_READY',
            'Hybrid index is not ready',
        );
    }
    return coverage;
}

async function readSuppressedIds(db, ids) {
    const uniqueIds = [...new Set(ids.filter(id => typeof id === 'string' && id))];
    if (uniqueIds.length === 0) return new Set();

    const statements = [];
    for (
        let offset = 0;
        offset < uniqueIds.length;
        offset += SUPPRESSION_IDS_PER_STATEMENT
    ) {
        const batch = uniqueIds.slice(offset, offset + SUPPRESSION_IDS_PER_STATEMENT);
        const values = batch.map(() => '(?)').join(',');
        statements.push(db.prepare(`
            WITH ids(id) AS (VALUES ${values})
            SELECT DISTINCT ids.id
            FROM ids
            WHERE EXISTS (
                SELECT 1 FROM file_index AS f WHERE f.id = ids.id
            ) OR EXISTS (
                SELECT 1 FROM index_hybrid_tombstones AS t WHERE t.id = ids.id
            )
        `).bind(...batch));
    }

    const suppressed = new Set();
    for (
        let offset = 0;
        offset < statements.length;
        offset += SUPPRESSION_STATEMENTS_PER_BATCH
    ) {
        const results = await db.batch(
            statements.slice(offset, offset + SUPPRESSION_STATEMENTS_PER_BATCH),
        );
        for (const result of results || []) {
            for (const row of result?.results || []) {
                if (row?.id) suppressed.add(row.id);
            }
        }
    }
    return suppressed;
}

async function readD1Meta(db) {
    const [state, totals, channels] = await Promise.all([
        db.prepare('SELECT last_updated, source_updated FROM index_state WHERE id = ?')
            .bind(INDEX_STATE_ID)
            .first(),
        db.prepare(`
            SELECT total_count, total_size_mb
            FROM index_totals
            WHERE id = ?
        `).bind(INDEX_STATE_ID).first(),
        db.prepare(`
            SELECT channel_name,
                   SUM(file_count) AS file_count,
                   COALESCE(SUM(total_size_mb), 0) AS used_mb
            FROM index_channel_stats
            WHERE channel_name <> ''
            GROUP BY channel_name
        `).all(),
    ]);
    const channelStats = {};
    for (const row of channels?.results || []) {
        channelStats[row.channel_name] = {
            usedMB: roundToTwo(row.used_mb),
            fileCount: Number(row.file_count) || 0,
        };
    }
    return {
        lastUpdated: Number(state?.last_updated) || 0,
        sourceUpdated: Number(state?.source_updated) || 0,
        totalCount: Number(totals?.total_count) || 0,
        totalSizeMB: roundToTwo(totals?.total_size_mb),
        channelStats,
    };
}

async function readD1Stats(db) {
    const [total, fileTypes, channels] = await Promise.all([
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
    return {
        totalFiles: Number(total?.total_files) || 0,
        totalSize: roundToTwo(total?.total_size),
        fileTypes: (fileTypes?.results || []).map(row => ({
            ext: row.ext || 'unknown',
            count: Number(row.count) || 0,
            size: roundToTwo(row.size),
        })),
        channels: (channels?.results || []).map(row => ({
            channel: row.channel || 'Unknown',
            count: Number(row.count) || 0,
            size: roundToTwo(row.size),
        })),
    };
}

function summarizeLegacyMeta(files) {
    let totalSizeMB = 0;
    const channelStats = {};
    for (const file of files || []) {
        const metadata = file?.metadata || {};
        const size = Number(metadata.FileSize) || 0;
        totalSizeMB += size;
        const channelName = String(metadata.ChannelName || '');
        if (!channelName) continue;
        if (!channelStats[channelName]) {
            channelStats[channelName] = { usedMB: 0, fileCount: 0 };
        }
        channelStats[channelName].usedMB += size;
        channelStats[channelName].fileCount += 1;
    }
    for (const value of Object.values(channelStats)) {
        value.usedMB = roundToTwo(value.usedMB);
    }
    return {
        totalCount: files?.length || 0,
        totalSizeMB: roundToTwo(totalSizeMB),
        channelStats,
    };
}

function summarizeLegacyStats(files) {
    let totalSize = 0;
    const typeMap = new Map();
    const channelMap = new Map();
    for (const file of files || []) {
        const metadata = file?.metadata || {};
        const size = Number(metadata.FileSize) || 0;
        const extension = getFileExtension(
            metadata.FileName || file.id,
            metadata.FileType || '',
        );
        const channel = metadata.ChannelName || metadata.Channel || 'Unknown';
        totalSize += size;
        addStatsEntry(typeMap, extension, size, 'ext');
        addStatsEntry(channelMap, channel, size, 'channel');
    }
    return {
        totalFiles: files?.length || 0,
        totalSize: roundToTwo(totalSize),
        fileTypes: [...typeMap.values()],
        channels: [...channelMap.values()],
    };
}

function mergeChannelStats(left = {}, right = {}) {
    const merged = {};
    for (const source of [left, right]) {
        for (const [channel, value] of Object.entries(source)) {
            if (!merged[channel]) merged[channel] = { usedMB: 0, fileCount: 0 };
            merged[channel].usedMB += Number(value?.usedMB) || 0;
            merged[channel].fileCount += Number(value?.fileCount) || 0;
        }
    }
    for (const value of Object.values(merged)) {
        value.usedMB = roundToTwo(value.usedMB);
    }
    return merged;
}

function mergeTypeStats(left, right) {
    return mergeNamedStats(left, right, 'ext');
}

function mergeNamedStats(left, right, key) {
    const merged = new Map();
    for (const entry of [...(left || []), ...(right || [])]) {
        const name = entry?.[key] || 'unknown';
        addStatsEntry(
            merged,
            name,
            Number(entry?.size) || 0,
            key,
            Number(entry?.count) || 0,
        );
    }
    return [...merged.values()];
}

function addStatsEntry(map, name, size, key, count = 1) {
    if (!map.has(name)) {
        map.set(name, { [key]: name, count: 0, size: 0 });
    }
    const entry = map.get(name);
    entry.count += count;
    entry.size = roundToTwo(entry.size + size);
}

function sortStatsEntries(entries, key) {
    return entries.sort((left, right) =>
        (right[key] - left[key]) ||
        String(left.ext || left.channel).localeCompare(
            String(right.ext || right.channel),
        )
    );
}

function getFileExtension(fileName, fileType) {
    const safeName = String(fileName || '');
    const dot = safeName.lastIndexOf('.');
    if (dot !== -1 && dot < safeName.length - 1) {
        return safeName.substring(dot + 1).toLowerCase();
    }
    const slash = String(fileType || '').indexOf('/');
    return slash !== -1 ? String(fileType).substring(slash + 1).toLowerCase() : 'unknown';
}

function normalizeLegacyDirectory(directory) {
    const normalized = normalizeDirectory(directory);
    return normalized ? `${normalized}/` : '';
}

function requireIndexDb(context) {
    const db = getIndexDb(context?.env);
    if (!db) {
        throw createHybridError(
            'HYBRID_INDEX_NOT_READY',
            'Dedicated index binding is unavailable',
        );
    }
    return db;
}

function createHybridError(code, message, cause) {
    const error = new Error(message);
    error.code = code;
    if (cause) error.cause = cause;
    return error;
}

function toInteger(value, fallback) {
    const number = Number.parseInt(value, 10);
    return Number.isFinite(number) ? number : fallback;
}

function roundToTwo(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}
