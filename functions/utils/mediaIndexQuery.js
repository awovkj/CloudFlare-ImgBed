/**
 * Media-specific reads from the dedicated D1 index.
 *
 * This module is intentionally independent from the general index query layer.
 * Music needs SQL pagination over audio files even when their stored MIME type
 * did not identify them as audio. Video keeps its existing full-playlist
 * default while optionally supporting explicit pagination. Both routes fetch
 * only the exact companion IDs needed for the files they will return.
 */

import {
    INDEX_SCHEMA_VERSION,
    INDEX_STATE_ID,
} from './indexSql.js';
import { getIndexCoverage, isHybridCoverage } from './indexMode.js';
import { getD1BindingIdentity } from './d1QueryBudget.js';
import { sqliteTextLength } from './indexFilter.js';

const COUNT_CACHE_TTL_MS = 60_000;
const COUNT_CACHE_MAX_ENTRIES = 100;
const COMPANION_ID_BATCH_SIZE = 100;
const audioCountCaches = new WeakMap();
const videoCountCaches = new WeakMap();

/**
 * Audio extensions retained from functions/api/music/list.js. Browsers do not
 * reliably return audio/* for several of these formats.
 */
export const AUDIO_EXTENSIONS = Object.freeze([
    'mp3', 'flac', 'ape', 'wav', 'wma', 'ogg', 'oga', 'opus',
    'm4a', 'm4b', 'm4p', 'm4r', 'aac', 'aiff', 'aif', 'aifc',
    'alac', 'amr', 'au', 'snd', 'mid', 'midi', 'kar', 'rmi',
    'mp2', 'mp1', 'mpa', 'mpc', 'mpp', 'mp+', 'wv', 'dsf', 'dff',
    'ac3', 'ec3', 'eac3', 'truehd', 'tta', 'ofr', 'ofs', 'spx',
    '3gp', '3g2', 'gsm', 'vox', 'weba',
]);

const AUDIO_EXTENSION_SET = new Set(AUDIO_EXTENSIONS);
const AUDIO_EXTENSION_PLACEHOLDERS = AUDIO_EXTENSIONS.map(() => '?').join(',');

/**
 * Remove common numeric sorting prefixes from a display name.
 *
 * @param {string} name
 * @returns {string}
 */
export function cleanDisplayName(name) {
    const safeName = String(name || '');
    return safeName
        .replace(/^\d+[\s._\-]+/, '')
        .replace(/^\s*-\s*/, '')
        .trim() || safeName;
}

/**
 * Match the existing KV media route's audio detection exactly.
 *
 * @param {{id?: string, metadata?: Record<string, any>}} file
 * @returns {boolean}
 */
export function isAudioFile(file) {
    const mimeType = file?.metadata?.FileType || '';
    if (String(mimeType).startsWith('audio/')) return true;
    const fileName = file?.metadata?.FileName || file?.id || '';
    return AUDIO_EXTENSION_SET.has(getFileExtension(fileName));
}

/**
 * Query one music page and its exact lyrics/cover candidates.
 *
 * @param {{env: Record<string, any>}} context
 * @param {{directory?: string, page?: number, pageSize?: number}} options
 * @returns {Promise<{
 *   success: true,
 *   files: Array<object>,
 *   companionFiles: Array<object>,
 *   totalCount: number,
 *   page: number,
 *   pageSize: number,
 *   totalPages: number,
 *   hasMore: boolean,
 *   indexLastUpdated: number
 * }|null>}
 */
export async function queryMusicIndexPage(context, options = {}) {
    try {
        const ready = await getReadyIndex(context?.env);
        if (!ready) return null;

        const directory = normalizeDirectory(options.directory);
        const page = normalizePage(options.page);
        const pageSize = normalizePageSize(options.pageSize, 50);
        const filters = buildMusicFilters(directory);
        const totalCount = await queryCachedCount(
            ready.db,
            audioCountCaches,
            `${INDEX_SCHEMA_VERSION}:music:${directory}`,
            ready.revision,
            `SELECT COUNT(*) AS total_count
             FROM file_index AS f
             ${filters.whereSql}`,
            filters.params,
        );
        const offset = (page - 1) * pageSize;
        const rows = await ready.db.prepare(`
            SELECT f.*
            FROM file_index AS f
            ${filters.whereSql}
            ORDER BY f.ts DESC, f.id ASC
            LIMIT ? OFFSET ?
        `).bind(
            ...filters.params,
            pageSize,
            offset,
        ).all();
        const files = (rows?.results || []).map(toFileRecord);
        const candidateIds = buildMusicCompanionIds(files);
        const companionFiles = await queryExactCompanions(
            ready.db,
            candidateIds,
            'music',
        );
        const totalPages = Math.ceil(totalCount / pageSize) || 1;

        return {
            success: true,
            files,
            companionFiles,
            totalCount,
            page,
            pageSize,
            totalPages,
            hasMore: page < totalPages,
            indexLastUpdated: ready.lastUpdated,
        };
    } catch (error) {
        console.warn('SQL music index unavailable, falling back:', error?.message || error);
        return null;
    }
}

/**
 * Query a video playlist and its exact subtitle/poster candidates.
 *
 * Without explicit pagination the complete playlist is returned to preserve
 * the existing front end contract. Explicit page/pageSize requests use SQL
 * pagination and the same bounded count cache used for music.
 *
 * @param {{env: Record<string, any>}} context
 * @param {{
 *   directory?: string,
 *   paginated?: boolean,
 *   page?: number,
 *   pageSize?: number
 * }} options
 * @returns {Promise<{
 *   success: true,
 *   files: Array<object>,
 *   companionFiles: Array<object>,
 *   totalCount: number,
 *   paginated: boolean,
 *   page: number,
 *   pageSize: number|null,
 *   totalPages: number,
 *   hasMore: boolean,
 *   indexLastUpdated: number
 * }|null>}
 */
export async function queryVideoIndexPage(context, options = {}) {
    try {
        const ready = await getReadyIndex(context?.env);
        if (!ready) return null;

        const directory = normalizeDirectory(options.directory);
        const paginated = Boolean(options.paginated);
        const page = normalizePage(options.page);
        const pageSize = paginated
            ? normalizePageSize(options.pageSize, 50)
            : null;
        const filters = buildVideoFilters(directory);
        let totalCount;
        let limitSql;
        let limitParams;

        if (paginated) {
            totalCount = await queryCachedCount(
                ready.db,
                videoCountCaches,
                `${INDEX_SCHEMA_VERSION}:video:${directory}`,
                ready.revision,
                `SELECT COUNT(*) AS total_count
                 FROM file_index AS f
                 ${filters.whereSql}`,
                filters.params,
            );
            limitSql = 'LIMIT ? OFFSET ?';
            limitParams = [pageSize, (page - 1) * pageSize];
        } else {
            limitSql = '';
            limitParams = [];
        }

        const rows = await ready.db.prepare(`
            SELECT f.*
            FROM file_index AS f
            ${filters.whereSql}
            ORDER BY f.ts DESC, f.id ASC
            ${limitSql}
        `).bind(
            ...filters.params,
            ...limitParams,
        ).all();
        const files = (rows?.results || []).map(toFileRecord);
        if (!paginated) totalCount = files.length;

        const candidateIds = buildVideoCompanionIds(files);
        const companionFiles = await queryExactCompanions(
            ready.db,
            candidateIds,
            'video',
        );
        const totalPages = paginated
            ? Math.ceil(totalCount / pageSize) || 1
            : 1;

        return {
            success: true,
            files,
            companionFiles,
            totalCount,
            paginated,
            page,
            pageSize,
            totalPages,
            hasMore: paginated ? page < totalPages : false,
            indexLastUpdated: ready.lastUpdated,
        };
    } catch (error) {
        console.warn('SQL video index unavailable, falling back:', error?.message || error);
        return null;
    }
}

/**
 * Build the exact lyric and cover IDs used by the existing music matching
 * rules. Both the original and lowercase spellings are included because the
 * KV route historically matched companion IDs case-insensitively.
 *
 * @param {Array<{id?: string}>} files
 * @returns {Set<string>}
 */
export function buildMusicCompanionIds(files = []) {
    const ids = new Set();
    const add = value => addCandidate(ids, value);

    for (const file of files) {
        const location = splitFileId(file?.id);
        if (!location) continue;
        const { dir, baseName } = location;
        const displayBaseName = cleanDisplayName(baseName);

        for (const name of new Set([baseName, displayBaseName])) {
            for (const extension of ['.lrc', '.txt']) {
                add(`${dir}/${name}${extension}`);
            }
        }
        for (const extension of ['.jpg', '.jpeg', '.png', '.webp']) {
            add(`${dir}/${baseName}${extension}`);
        }
        for (const coverName of ['cover', 'folder', 'album', 'front']) {
            for (const extension of ['.jpg', '.jpeg', '.png', '.webp']) {
                add(`${dir}/${coverName}${extension}`);
            }
        }
    }
    return ids;
}

/**
 * Build the exact subtitle and poster IDs used by the existing video matching
 * rules.
 *
 * @param {Array<{id?: string}>} files
 * @returns {Set<string>}
 */
export function buildVideoCompanionIds(files = []) {
    const ids = new Set();
    const add = value => addCandidate(ids, value);

    for (const file of files) {
        const location = splitFileId(file?.id);
        if (!location) continue;
        const { dir, baseName } = location;

        for (const extension of ['.vtt', '.srt', '.ass']) {
            add(`${dir}/${baseName}${extension}`);
        }
        for (const extension of ['.jpg', '.jpeg', '.png', '.webp']) {
            add(`${dir}/${baseName}${extension}`);
        }
        for (const coverName of ['cover', 'poster', 'thumb', 'folder']) {
            for (const extension of ['.jpg', '.jpeg', '.png', '.webp']) {
                add(`${dir}/${coverName}${extension}`);
            }
        }
    }
    return ids;
}

async function getReadyIndex(env) {
    const db = env?.img_index;
    if (!db || typeof db.prepare !== 'function') return null;

    // Media's SQL fast path deliberately reads only file_index. A hybrid
    // index contains new writes while older KV entries remain unmigrated, so
    // use that path only when D1 is a complete snapshot. Returning null makes
    // the route use readIndex(), which merges both sources.
    const coverage = await getIndexCoverage(db);
    if (isHybridCoverage(coverage)) return null;

    const state = await db.prepare(`
        SELECT
            state.ready,
            state.schema_version,
            state.last_updated,
            totals.revision
        FROM index_state AS state
        LEFT JOIN index_totals AS totals ON totals.id = state.id
        WHERE state.id = ?
    `).bind(INDEX_STATE_ID).first();

    if (!state ||
        Number(state.ready) !== 1 ||
        Number(state.schema_version) !== INDEX_SCHEMA_VERSION) {
        return null;
    }

    return {
        db,
        lastUpdated: Number(state.last_updated) || 0,
        revision: Number(state.revision) || 0,
    };
}

async function queryCachedCount(
    db,
    cacheMap,
    key,
    revision,
    sql,
    params,
) {
    const now = Date.now();
    const cached = readCountCache(cacheMap, db, key, revision, now);
    if (cached !== null) return cached;

    const row = await db.prepare(sql).bind(...params).first();
    const value = Number(row?.total_count) || 0;
    writeCountCache(cacheMap, db, key, revision, value, now);
    return value;
}

function readCountCache(cacheMap, db, key, revision, now) {
    const cache = cacheMap.get(getD1BindingIdentity(db));
    const entry = cache?.get(key);
    if (!entry) return null;
    if (entry.revision === revision && entry.expiresAt > now) {
        return entry.value;
    }
    cache.delete(key);
    return null;
}

function writeCountCache(cacheMap, db, key, revision, value, now) {
    const cacheIdentity = getD1BindingIdentity(db);
    let cache = cacheMap.get(cacheIdentity);
    if (!cache) {
        cache = new Map();
        cacheMap.set(cacheIdentity, cache);
    }
    cache.delete(key);
    cache.set(key, {
        revision,
        expiresAt: now + COUNT_CACHE_TTL_MS,
        value,
    });
    while (cache.size > COUNT_CACHE_MAX_ENTRIES) {
        cache.delete(cache.keys().next().value);
    }
}

async function queryExactCompanions(db, candidateIds, mode) {
    if (!(candidateIds instanceof Set) || candidateIds.size === 0) return [];

    const ids = [...new Set(
        [...candidateIds].map(id => String(id || '').toLowerCase()).filter(Boolean)
    )];
    const files = [];
    const seen = new Set();
    for (let offset = 0; offset < ids.length; offset += COMPANION_ID_BATCH_SIZE) {
        const batch = ids.slice(offset, offset + COMPANION_ID_BATCH_SIZE);
        const placeholders = batch.map(() => '?').join(',');
        const rows = await db.prepare(`
            SELECT f.*
            FROM file_index AS f
            WHERE lower(f.id) IN (${placeholders})
              AND NOT (
                  f.list_type = 'Block'
                  OR (f.label = 'adult' AND f.list_type <> 'White')
              )
              AND substr(lower(f.mime), 1, 6) NOT IN ('audio/', 'video/')
        `).bind(...batch).all();

        for (const row of rows?.results || []) {
            const record = toFileRecord(row);
            if (seen.has(record.id)) continue;
            seen.add(record.id);
            files.push(record);
        }
    }

    // `mode` documents which route owns the candidate list and keeps the
    // public query contract explicit if media-specific filtering evolves.
    return mode === 'music' || mode === 'video' ? files : [];
}

function buildMusicFilters(directory) {
    const where = [
        `(lower(f.mime) LIKE 'audio/%'
          OR lower(f.extension) IN (${AUDIO_EXTENSION_PLACEHOLDERS}))`,
        // The old combined list requested audio/image/other, so a video MIME
        // never reached the extension-based audio fallback.
        `substr(lower(f.mime), 1, 6) <> 'video/'`,
        normalAccessSql(),
    ];
    const params = [...AUDIO_EXTENSIONS];
    addDirectoryFilter(where, params, directory);
    return {
        whereSql: `WHERE ${where.join(' AND ')}`,
        params,
    };
}

function buildVideoFilters(directory) {
    const where = [
        `substr(lower(f.mime), 1, 6) = 'video/'`,
        normalAccessSql(),
    ];
    const params = [];
    addDirectoryFilter(where, params, directory);
    return {
        whereSql: `WHERE ${where.join(' AND ')}`,
        params,
    };
}

function addDirectoryFilter(where, params, directory) {
    if (!directory) return;
    // D1 limits LIKE/GLOB patterns to 50 bytes. Use a parameter-length prefix
    // comparison so deeply nested media directories do not force KV fallback.
    where.push('(f.dir = ? OR substr(f.dir, 1, ?) = ?)');
    params.push(directory, sqliteTextLength(directory), directory);
}

function normalAccessSql() {
    return `NOT (
        f.list_type = 'Block'
        OR (f.label = 'adult' AND f.list_type <> 'White')
    )`;
}

function toFileRecord(row) {
    return {
        id: row.id,
        metadata: {
            FileName: row.name,
            Directory: row.dir,
            FileType: row.mime,
            Extension: row.extension,
            FileSize: Number(row.file_size_mb) || 0,
            FileSizeBytes: Number(row.size_bytes) || 0,
            Channel: row.channel,
            ChannelName: row.channel_name,
            ListType: row.list_type,
            Label: row.label,
            Tags: parseJsonArray(row.tags),
            Width: row.width ?? undefined,
            Height: row.height ?? undefined,
            IsChunked: Boolean(row.is_chunked),
            TimeStamp: Number(row.ts) || 0,
        },
    };
}

function splitFileId(fileId) {
    const safeId = String(fileId || '');
    if (!safeId) return null;
    const parts = safeId.split('/');
    const fileName = parts.pop() || '';
    const baseName = fileName.replace(/\.[^/.]+$/, '');
    return {
        dir: parts.join('/'),
        baseName,
    };
}

function addCandidate(ids, value) {
    const candidate = String(value || '').replace(/\\/g, '/');
    if (!candidate) return;
    ids.add(candidate);
    ids.add(candidate.toLowerCase());
}

function getFileExtension(fileName) {
    const safeName = String(fileName || '');
    const lastDot = safeName.lastIndexOf('.');
    if (lastDot === -1 || lastDot === safeName.length - 1) return '';
    return safeName.slice(lastDot + 1).toLowerCase();
}

function normalizeDirectory(directory) {
    const normalized = String(directory || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
    return normalized ? `${normalized}/` : '';
}

function normalizePage(value) {
    const page = Number.parseInt(value, 10);
    return Number.isFinite(page) ? Math.max(1, page) : 1;
}

function normalizePageSize(value, fallback) {
    const pageSize = Number.parseInt(value, 10);
    if (!Number.isFinite(pageSize)) return fallback;
    return Math.min(200, Math.max(1, pageSize));
}

function parseJsonArray(value) {
    try {
        const parsed = JSON.parse(value || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}
