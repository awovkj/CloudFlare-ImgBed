/**
 * Shared index filtering helpers.
 *
 * The original KV index and the hybrid reader must apply exactly the same
 * filter semantics. Keeping the in-memory implementation here also lets the
 * hybrid reader reuse the cached KV baseline without duplicating its list
 * traversal in indexManager.
 */

/** @typedef {import('./contracts.js').IndexFileRecord} IndexFileRecord */
/** @typedef {import('./contracts.js').IndexFilterOptions} IndexFilterOptions */
/** @typedef {import('./contracts.js').IndexPageOptions} IndexPageOptions */
/** @typedef {import('./contracts.js').IndexPageSide} IndexPageSide */

/** @param {IndexFileRecord[]} files @param {IndexFilterOptions} [options] */
export function filterIndexFiles(files, options = {}, lastUpdated = 0) {
    const indexedFiles = Array.isArray(files) ? files : [];
    const directory = normalizeDirectory(options.directory);
    const directoryPrefix = directory ? `${directory}/` : '';
    const recursive = Boolean(options.includeSubdirFiles);
    const channels = normalizeValues(options.channel).map(value => value.toLowerCase());
    const listTypes = normalizeValues(options.listType);
    const accessStatuses = normalizeValues(options.accessStatus);
    const labels = normalizeValues(options.label);
    const fileTypes = normalizeValues(options.fileType);
    const mimeContains = normalizeValues(options.mimeContains);
    const channelNames = normalizeValues(options.channelName);
    const includeTags = normalizeValues(options.includeTags).map(value => value.toLowerCase());
    const excludeTags = normalizeValues(options.excludeTags).map(value => value.toLowerCase());
    const search = String(options.search || '').trim().toLowerCase();
    const orientation = String(options.orientation || '');

    const filteredFiles = [];
    const directFiles = [];
    const directories = new Set();

    for (const file of indexedFiles) {
        if (!file?.id) continue;
        const metadata = file.metadata || {};
        const fileDirectory = normalizeFileDirectory(
            metadata.Directory || extractDirectory(file.id),
        );
        const mime = String(metadata.FileType || '');

        if (directoryPrefix &&
            !(fileDirectory.startsWith(directoryPrefix) ||
              metadata.Directory === options.directory ||
              metadata.Directory === directoryPrefix)) {
            continue;
        }

        if (channels.length > 0 &&
            !channels.includes(String(metadata.Channel || '').toLowerCase())) {
            continue;
        }

        if (listTypes.length > 0) {
            const listType = metadata.ListType;
            const matches = listTypes.some(value => {
                if (value === 'None') {
                    return !listType || listType === '' || listType === 'None';
                }
                return listType === value;
            });
            if (!matches) continue;
        }

        if (accessStatuses.length > 0) {
            const blocked = metadata.ListType === 'Block' ||
                (metadata.Label === 'adult' && metadata.ListType !== 'White');
            const matches = accessStatuses.some(value =>
                (value === 'normal' && !blocked) ||
                (value === 'blocked' && blocked)
            );
            if (!matches) continue;
        }

        if (labels.length > 0) {
            const label = metadata.Label;
            const matches = labels.some(value => {
                if (value === 'normal') {
                    return !label || label === '' || label === 'None' || label === 'everyone';
                }
                return value === 'teen' || value === 'adult' ? label === value : false;
            });
            if (!matches) continue;
        }

        if ((fileTypes.length > 0 || mimeContains.length > 0) &&
            !matchesMime(fileTypes, mimeContains, mime)) {
            continue;
        }

        if (channelNames.length > 0) {
            const matches = channelNames.some(value => {
                const delimiter = value.indexOf(':');
                if (delimiter === -1) return metadata.ChannelName === value;
                return metadata.Channel === value.slice(0, delimiter) &&
                    metadata.ChannelName === value.slice(delimiter + 1);
            });
            if (!matches) continue;
        }

        const fileTags = (Array.isArray(metadata.Tags) ? metadata.Tags : [])
            .map(tag => String(tag || '').toLowerCase());
        if (includeTags.some(tag => !fileTags.includes(tag))) continue;
        if (excludeTags.some(tag => fileTags.includes(tag))) continue;

        if (search &&
            !String(metadata.FileName || '').toLowerCase().includes(search) &&
            !String(file.id).toLowerCase().includes(search)) {
            continue;
        }

        if (!matchesOrientation(metadata.Width, metadata.Height, orientation)) continue;

        filteredFiles.push(file);
        if (fileDirectory === directoryPrefix) directFiles.push(file);

        if (fileDirectory && fileDirectory.startsWith(directoryPrefix)) {
            const relativePath = fileDirectory.substring(directoryPrefix.length);
            const slash = relativePath.indexOf('/');
            if (slash !== -1) {
                directories.add(`${directoryPrefix}${relativePath.substring(0, slash)}`);
            }
        }
    }

    const pageFiles = recursive ? filteredFiles : directFiles;
    return buildIndexResult({
        files: pageFiles,
        matchedFiles: filteredFiles,
        directories: [...directories],
        directFileCount: directFiles.length,
        lastUpdated,
        options,
    });
}

/** @param {{files?: IndexFileRecord[], matchedFiles?: IndexFileRecord[], directories?: string[], directFileCount?: number, lastUpdated?: number, options?: IndexPageOptions}} page */
export function buildIndexResult({
    files = [],
    matchedFiles = files,
    directories = [],
    directFileCount = 0,
    lastUpdated = 0,
    options = {},
}) {
    const start = Math.max(0, toInteger(options.start, 0));
    const count = toInteger(options.count, 50);

    if (options.countOnly) {
        return {
            success: true,
            files: [],
            directories: [],
            totalCount: matchedFiles.length,
            directFileCount,
            directFolderCount: directories.length,
            indexLastUpdated: Number(lastUpdated) || 0,
            returnedCount: 0,
        };
    }

    const resultFiles = count === -1
        ? files.slice(start)
        : files.slice(start, start + Math.max(1, count));
    return {
        success: true,
        files: resultFiles,
        directories,
        totalCount: matchedFiles.length,
        directFileCount,
        directFolderCount: directories.length,
        indexLastUpdated: Number(lastUpdated) || 0,
        returnedCount: resultFiles.length,
    };
}

/** @param {{legacyResult: IndexPageSide, legacyCandidateFiles: IndexFileRecord[], d1Result: IndexPageSide, options?: IndexPageOptions}} page */
export function mergeHybridResults({
    legacyResult,
    legacyCandidateFiles,
    d1Result,
    options = {},
}) {
    const legacyTotal = Number(legacyResult.totalCount) || 0;
    const d1Total = Number(d1Result.totalCount) || 0;
    const directFileCount =
        (Number(legacyResult.directFileCount) || 0) +
        (Number(d1Result.directFileCount) || 0);
    const directories = [...new Set([
        ...(legacyResult.directories || []),
        ...(d1Result.directories || []),
    ])].sort((left, right) => String(left).localeCompare(String(right)));

    const lastUpdated = Math.max(
        Number(legacyResult.indexLastUpdated) || 0,
        Number(d1Result.indexLastUpdated) || 0,
    );
    if (options.countOnly) {
        return {
            success: true,
            source: 'hybrid',
            files: [],
            directories: [],
            totalCount: legacyTotal + d1Total,
            directFileCount,
            directFolderCount: directories.length,
            indexLastUpdated: lastUpdated,
            returnedCount: 0,
        };
    }

    const merged = mergeSortedFiles(
        legacyCandidateFiles || [],
        d1Result.files || [],
    );
    const start = Math.max(0, toInteger(options.start, 0));
    const count = toInteger(options.count, 50);
    const files = count === -1
        ? merged.slice(start)
        : merged.slice(start, start + Math.max(1, count));

    return {
        success: true,
        source: 'hybrid',
        files,
        directories,
        totalCount: legacyTotal + d1Total,
        directFileCount,
        directFolderCount: directories.length,
        indexLastUpdated: lastUpdated,
        returnedCount: files.length,
    };
}

export function mergeSortedFiles(...groups) {
    const byId = new Map();
    for (const group of groups) {
        for (const file of group || []) {
            if (!file?.id) continue;
            if (!byId.has(file.id)) byId.set(file.id, file);
        }
    }
    return [...byId.values()].sort(compareIndexFiles);
}

export function compareIndexFiles(left, right) {
    return (Number(right?.metadata?.TimeStamp) || 0) -
        (Number(left?.metadata?.TimeStamp) || 0) ||
        compareBinaryStrings(left?.id, right?.id);
}

/** @param {IndexFilterOptions} [options] */
export function buildIndexWhere(options = {}) {
    const where = [];
    const params = [];
    const directory = normalizeDirectory(options.directory);
    const directoryPrefix = directory ? `${directory}/` : '';

    // D1 limits LIKE/GLOB patterns to 50 bytes, so compare prefixes using
    // substr with a parameterized length.
    where.push('(f.dir = ? OR substr(f.dir, 1, ?) = ?)');
    params.push(directoryPrefix, sqliteTextLength(directoryPrefix), directoryPrefix);

    const channels = normalizeValues(options.channel).map(value => value.toLowerCase());
    if (channels.length) {
        where.push(`lower(f.channel) IN (${channels.map(() => '?').join(',')})`);
        params.push(...channels);
    }

    addListTypeWhere(where, params, normalizeValues(options.listType));
    addAccessWhere(where, params, normalizeValues(options.accessStatus));
    addLabelWhere(where, params, normalizeValues(options.label));
    addFileTypeWhere(
        where,
        params,
        normalizeValues(options.fileType),
        normalizeValues(options.mimeContains),
    );
    addChannelNameWhere(where, params, normalizeValues(options.channelName));
    addOrientationWhere(where, options.orientation);

    const search = String(options.search || '').trim();
    if (search) {
        where.push('instr(f.search_text, ?) > 0');
        params.push(search.toLowerCase());
    }

    for (const tag of normalizeValues(options.includeTags)) {
        where.push(`EXISTS (
            SELECT 1 FROM json_each(f.tags_lower) AS included_tag
            WHERE included_tag.value = ?
        )`);
        params.push(String(tag).toLowerCase());
    }
    for (const tag of normalizeValues(options.excludeTags)) {
        where.push(`NOT EXISTS (
            SELECT 1 FROM json_each(f.tags_lower) AS excluded_tag
            WHERE excluded_tag.value = ?
        )`);
        params.push(String(tag).toLowerCase());
    }

    return {
        whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
        params,
    };
}

export function d1RowToFileRecord(row) {
    return {
        id: row.id,
        indexMetadataOnly: true,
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

export function normalizeDirectory(directory) {
    return String(directory || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
}

export function extractDirectory(fileId) {
    const slash = String(fileId || '').lastIndexOf('/');
    return slash === -1 ? '' : `${String(fileId).substring(0, slash)}/`;
}

export function toIndexInteger(value, fallback) {
    const number = Number.parseInt(value, 10);
    return Number.isFinite(number) ? number : fallback;
}

// SQLite TEXT length/substr count Unicode characters, while JavaScript
// string.length counts UTF-16 code units. Prefixes can contain emoji.
export function sqliteTextLength(value) {
    let count = 0;
    for (const character of String(value || '')) {
        if (character === '\0') break;
        count++;
    }
    return count;
}

function toInteger(value, fallback) {
    return toIndexInteger(value, fallback);
}

function matchesMime(fileTypes, mimeContains, mime) {
    const standard = fileTypes.some(value => {
        if (value === 'image') return mime.startsWith('image/');
        if (value === 'video') return mime.startsWith('video/');
        if (value === 'audio') return mime.startsWith('audio/');
        if (value === 'other') {
            return !mime.startsWith('image/') &&
                !mime.startsWith('video/') &&
                !mime.startsWith('audio/');
        }
        return false;
    });
    return standard || mimeContains.some(value => mime.includes(String(value || '')));
}

function matchesOrientation(width, height, orientation) {
    if (!orientation || orientation === 'auto') return true;
    const numericWidth = Number(width);
    const numericHeight = Number(height);
    if (!(numericWidth > 0 && numericHeight > 0)) return false;
    if (orientation === 'landscape') return numericWidth * 10 > numericHeight * 11;
    if (orientation === 'portrait') return numericWidth * 10 < numericHeight * 9;
    if (orientation === 'square') {
        return numericWidth * 10 >= numericHeight * 9 &&
            numericWidth * 10 <= numericHeight * 11;
    }
    return false;
}

function normalizeFileDirectory(directory) {
    const normalized = normalizeDirectory(directory);
    return normalized ? `${normalized}/` : '';
}

function normalizeValues(value) {
    if (Array.isArray(value)) {
        return value.filter(item => item !== null && item !== undefined && item !== '');
    }
    return value === null || value === undefined || value === '' ? [] : [value];
}

function compareBinaryStrings(leftValue, rightValue) {
    const left = String(leftValue || '');
    const right = String(rightValue || '');
    // SQLite BINARY orders UTF-8 text by Unicode code point. JavaScript's
    // string comparison orders UTF-16 code units, placing supplementary
    // characters before some BMP characters and breaking merged pagination.
    let leftOffset = 0;
    let rightOffset = 0;
    while (leftOffset < left.length && rightOffset < right.length) {
        const leftPoint = left.codePointAt(leftOffset);
        const rightPoint = right.codePointAt(rightOffset);
        if (leftPoint !== rightPoint) return leftPoint < rightPoint ? -1 : 1;
        leftOffset += leftPoint > 0xffff ? 2 : 1;
        rightOffset += rightPoint > 0xffff ? 2 : 1;
    }
    return leftOffset < left.length ? 1 : rightOffset < right.length ? -1 : 0;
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
    where.push(clauses.length ? `(${clauses.join(' OR ')})` : '0 = 1');
}

function addAccessWhere(where, params, values) {
    if (!values.length) return;
    const blocked = `(f.list_type = 'Block' OR (f.label = 'adult' AND f.list_type <> 'White'))`;
    const clauses = [];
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

function addFileTypeWhere(where, params, values, mimeContains) {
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

function parseJsonArray(value) {
    try {
        const parsed = JSON.parse(value || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}
