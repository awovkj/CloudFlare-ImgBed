import {
    readIndex, mergeOperationsToIndex, deleteAllOperations, rebuildIndex,
    getIndexInfo, getIndexStorageStats
} from '../../utils/indexManager.js';
import { getDatabase } from '../../utils/databaseAdapter.js';
import { createMetadataViewContext, serializeFileRecordForManagement } from '../../utils/metadata/metadataView.js';
import { createServerErrorResponse } from '../../utils/response.js';
import { getIndexDb } from '../../utils/indexSql.js';
import { getWorkerIndexRebuildState } from '../../utils/indexWorkerRebuild.js';
import { getIndexCoverage } from '../../utils/indexMode.js';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export const MAX_MANAGE_LIST_COUNT = 200;

export function normalizeManageListCount(rawValue, sumOnly = false) {
    const parsed = Number.parseInt(rawValue, 10);
    if (parsed === -1) {
        return {
            count: sumOnly ? -1 : MAX_MANAGE_LIST_COUNT,
            limited: !sumOnly,
            allRequested: true,
        };
    }

    const requested = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 50;
    return {
        count: Math.min(requested, MAX_MANAGE_LIST_COUNT),
        limited: requested > MAX_MANAGE_LIST_COUNT,
        allRequested: false,
    };
}

export async function onRequest(context) {
    const { request, waitUntil } = context;
    const url = new URL(request.url);

    // 解析查询参数
    let start = Math.max(0, parseInt(url.searchParams.get('start'), 10) || 0);
    const sum = url.searchParams.get('sum') === 'true';
    const pageRequest = normalizeManageListCount(url.searchParams.get('count'), sum);
    const count = pageRequest.count;
    let recursive = url.searchParams.get('recursive') === 'true';
    let dir = url.searchParams.get('dir') || '';
    let search = url.searchParams.get('search') || '';
    let channel = url.searchParams.get('channel') || '';
    let listType = url.searchParams.get('listType') || '';
    let accessStatus = url.searchParams.get('accessStatus') || '';
    let action = url.searchParams.get('action') || '';
    let includeTags = url.searchParams.get('includeTags') || '';
    let excludeTags = url.searchParams.get('excludeTags') || '';
    let label = url.searchParams.get('label') || '';
    let fileType = url.searchParams.get('fileType') || '';
    let channelName = url.searchParams.get('channelName') || '';

    // 处理搜索关键字
    if (search) {
        search = decodeURIComponent(search).trim();
    }

    // 处理标签参数
    const includeTagsArray = includeTags ? includeTags.split(',').map(t => t.trim()).filter(t => t) : [];
    const excludeTagsArray = excludeTags ? excludeTags.split(',').map(t => t.trim()).filter(t => t) : [];

    // 处理筛选参数（支持逗号分隔的多选）
    const listTypeArray = listType ? listType.split(',').map(t => t.trim()).filter(t => t) : [];
    const accessStatusArray = accessStatus ? accessStatus.split(',').map(t => t.trim()).filter(t => t) : [];
    const labelArray = label ? label.split(',').map(t => t.trim()).filter(t => t) : [];
    const fileTypeArray = fileType ? fileType.split(',').map(t => t.trim()).filter(t => t) : [];
    const channelArray = channel ? channel.split(',').map(t => t.trim()).filter(t => t) : [];
    const channelNameArray = channelName ? channelName.split(',').map(t => t.trim()).filter(t => t) : [];

    // 处理目录参数
    if (dir) {
        // 路径安全处理：防止路径穿越
        dir = dir.replace(/\.\./g, '_').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    }
    if (dir.startsWith('/')) {
        dir = dir.substring(1);
    }
    if (dir && !dir.endsWith('/')) {
        dir += '/';
    }

    try {
        // 特殊操作：重建索引
        if (action === 'rebuild' || action === 'rebuild-kv') {
            const indexDb = getIndexDb(context.env);
            if (indexDb && (await getIndexCoverage(indexDb)).mode === 'hybrid') {
                return new Response(JSON.stringify({
                    success: false,
                    error: 'Full rebuild is disabled in hybrid mode to preserve existing KV data',
                    errorCode: 'HYBRID_FULL_REBUILD_DISABLED',
                }), {
                    status: 409,
                    headers: { 'Content-Type': 'application/json', ...corsHeaders },
                });
            }
            waitUntil(rebuildIndex(context, (processed) => {
                console.log(`Rebuilt ${processed} files...`);
            }, { kvOnly: action === 'rebuild-kv' }));

            return new Response(action === 'rebuild-kv'
                ? 'KV fallback rebuild scheduled; the dedicated index remains paused'
                : 'Index rebuild scheduled; large rebuilds continue during hourly maintenance', {
                headers: { "Content-Type": "text/plain", ...corsHeaders }
            });
        }

        if (action === 'rebuild-status') {
            const indexDb = getIndexDb(context.env);
            const state = await getWorkerIndexRebuildState(indexDb);
            const coverage = indexDb ? await getIndexCoverage(indexDb) : null;
            return new Response(JSON.stringify({ success: true, mode: coverage?.mode || 'kv', rebuild: state }), {
                headers: { "Content-Type": "application/json", ...corsHeaders },
            });
        }

        // 特殊操作：合并挂起的原子操作到索引
        if (action === 'merge-operations') {
            waitUntil(mergeOperationsToIndex(context));

            return new Response('Operations merged into index asynchronously', {
                headers: { "Content-Type": "text/plain", ...corsHeaders }
            });
        }

        // 特殊操作：分页清除 legacy 原子操作
        if (action === 'delete-operations') {
            waitUntil(deleteAllOperations(context));

            return new Response('Legacy operation cleanup scheduled asynchronously', {
                headers: { "Content-Type": "text/plain", ...corsHeaders }
            });
        }

        // 特殊操作：获取索引存储信息
        if (action === 'index-storage-stats') {
            const stats = await getIndexStorageStats(context);
            return new Response(JSON.stringify(stats), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 特殊操作：获取索引信息
        if (action === 'info') {
            const info = await getIndexInfo(context, {
                timezoneOffset: url.searchParams.get('timezoneOffset'),
                maxPoints: url.searchParams.get('trendMaxPoints'),
                seriesLimit: url.searchParams.get('trendSeriesLimit'),
                startDate: url.searchParams.get('trendStartDate'),
                endDate: url.searchParams.get('trendEndDate')
            });
            return new Response(JSON.stringify(info), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 普通查询：只返回总数
        if (count === -1 && sum) {
            const queryOptions = {
                search,
                directory: dir,
                channel: channelArray,
                listType: listTypeArray,
                accessStatus: accessStatusArray,
                label: labelArray,
                fileType: fileTypeArray,
                channelName: channelNameArray,
                includeTags: includeTagsArray,
                excludeTags: excludeTagsArray,
                countOnly: true,
            };
            let result = await readIndex(context, queryOptions);
            let isIndexedResponse = true;

            if (!result.success) {
                assertCompleteHybridRead(result);
                result = await getAllFileRecords(context.env, {
                    ...queryOptions,
                    recursive,
                });
                isIndexedResponse = false;
            }

            return new Response(JSON.stringify({
                sum: result.totalCount,
                indexLastUpdated: result.indexLastUpdated,
                isIndexedResponse,
            }), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 普通查询：返回数据
        const queryOptions = {
            search,
            directory: dir,
            start,
            count,
            channel: channelArray,
            listType: listTypeArray,
            accessStatus: accessStatusArray,
            label: labelArray,
            fileType: fileTypeArray,
            channelName: channelNameArray,
            includeTags: includeTagsArray,
            excludeTags: excludeTagsArray,
            includeSubdirFiles: recursive,
        };
        const result = await readIndex(context, queryOptions);

        // 索引读取失败，直接从 KV 中获取所有文件记录
        if (!result.success) {
            assertCompleteHybridRead(result);
            const dbRecords = await getAllFileRecords(context.env, {
                ...queryOptions,
                recursive,
            });

            return new Response(JSON.stringify({
                files: dbRecords.files,
                directories: dbRecords.directories,
                totalCount: dbRecords.totalCount,
                directFileCount: dbRecords.directFileCount,
                directFolderCount: dbRecords.directFolderCount,
                returnedCount: dbRecords.returnedCount,
                indexLastUpdated: dbRecords.indexLastUpdated,
                countLimited: pageRequest.limited,
                isIndexedResponse: false // 标记这是来自 KV 的响应
            }), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        const db = getDatabase(context.env);
        const metadataViewContext = await createMetadataViewContext(db, context.env);

        // 转换文件格式
        const compatibleFiles = await Promise.all(
            result.files.map(file => serializeFileRecordForManagement(db, context.env, file, metadataViewContext))
        );

        return new Response(JSON.stringify({
            files: compatibleFiles,
            directories: result.directories,
            totalCount: result.totalCount,
            directFileCount: result.directFileCount,
            directFolderCount: result.directFolderCount,
            returnedCount: result.returnedCount,
            indexLastUpdated: result.indexLastUpdated,
            countLimited: pageRequest.limited,
            isIndexedResponse: true // 标记这是来自索引的响应
        }), {
            headers: { "Content-Type": "application/json", ...corsHeaders }
        });

    } catch (error) {
        return createServerErrorResponse(context.env, error, { pathname: url.pathname, headers: corsHeaders });
    }
}

function assertCompleteHybridRead(result) {
    if (String(result.errorCode || '').startsWith('HYBRID_')) {
        const error = new Error(result.error || 'The hybrid index could not be read completely');
        error.code = result.errorCode;
        throw error;
    }
}

async function getAllFileRecords(env, options = {}) {
    const {
        directory: dir = '',
        start = 0,
        count = 50,
        recursive = false,
        search = '',
        channel = [],
        listType = [],
        accessStatus = [],
        label = [],
        fileType = [],
        channelName = [],
        includeTags = [],
        excludeTags = [],
        countOnly = false,
    } = options;
    const normalizedDir = dir ? (dir.endsWith('/') ? dir : `${dir}/`) : '';
    const filters = {
        directory: normalizedDir,
        search: String(search || '').trim().toLowerCase(),
        channel: normalizeFilterValues(channel).map(value => value.toLowerCase()),
        listType: normalizeFilterValues(listType),
        accessStatus: normalizeFilterValues(accessStatus),
        label: normalizeFilterValues(label),
        fileType: normalizeFilterValues(fileType),
        channelName: normalizeFilterValues(channelName),
        includeTags: normalizeFilterValues(includeTags).map(value => value.toLowerCase()),
        excludeTags: normalizeFilterValues(excludeTags).map(value => value.toLowerCase()),
    };
    const filteredRecords = [];
    const directRecords = [];
    const directories = new Set();
    let cursor = null;

    try {
        const db = getDatabase(env);

        while (true) {
            const response = await db.list({
                prefix: normalizedDir,
                limit: 1000,
                cursor,
            });

            if (!response || !response.keys || !Array.isArray(response.keys)) {
                throw new Error('Invalid database listing');
            }

            const previousCursor = cursor;
            cursor = response.cursor || null;
            if (response.list_complete === false &&
                (!cursor || cursor === previousCursor)) {
                throw new Error('Incomplete database listing');
            }

            for (const item of response.keys) {
                if (!item || typeof item.name !== 'string' ||
                    item.name.startsWith('manage@') ||
                    item.name.startsWith('chunk_') ||
                    !item.metadata ||
                    !item.metadata.TimeStamp) {
                    continue;
                }

                const metadataDirectory = typeof item.metadata.Directory === 'string'
                    ? item.metadata.Directory
                    : '';
                const fileDir = metadataDirectory || extractDirectory(item.name);
                if (!matchesManageListFilters(item, fileDir, filters)) {
                    continue;
                }

                filteredRecords.push(item);
                if (fileDir === normalizedDir) {
                    directRecords.push(item);
                }

                if (fileDir && fileDir.startsWith(normalizedDir)) {
                    const relativePath = fileDir.substring(normalizedDir.length);
                    const firstSlashIndex = relativePath.indexOf('/');
                    if (firstSlashIndex !== -1) {
                        directories.add(
                            normalizedDir + relativePath.substring(0, firstSlashIndex)
                        );
                    }
                }
            }

            if (!cursor) break;
        }

        filteredRecords.sort((left, right) =>
            (Number(right.metadata.TimeStamp) || 0) -
                (Number(left.metadata.TimeStamp) || 0) ||
            left.name.localeCompare(right.name)
        );

        const totalCount = filteredRecords.length;
        const directFileCount = directRecords.length;
        if (countOnly) {
            return {
                files: [],
                directories: [],
                totalCount,
                directFileCount,
                directFolderCount: directories.size,
                returnedCount: 0,
                indexLastUpdated: Date.now(),
            };
        }

        const resultRecords = recursive ? filteredRecords : directRecords;
        const normalizedStart = Math.max(0, Number(start) || 0);
        const pagedRecords = count === -1
            ? resultRecords.slice(normalizedStart)
            : resultRecords.slice(
                normalizedStart,
                normalizedStart + Math.max(1, Number(count) || 50)
            );
        let serializedRecords = [];
        if (pagedRecords.length > 0) {
            const metadataViewContext = await createMetadataViewContext(db, env);
            serializedRecords = await Promise.all(
                pagedRecords.map(item =>
                    serializeFileRecordForManagement(db, env, item, metadataViewContext)
                )
            );
        }

        return {
            files: serializedRecords,
            directories: Array.from(directories),
            totalCount,
            directFileCount,
            directFolderCount: directories.size,
            returnedCount: serializedRecords.length,
            indexLastUpdated: Date.now(),
        };
    } catch (error) {
        console.error('Error in getAllFileRecords:', error);
        throw error;
    }
}

function normalizeFilterValues(value) {
    return (Array.isArray(value) ? value : [value])
        .map(item => String(item || '').trim())
        .filter(Boolean);
}

function matchesManageListFilters(item, fileDir, filters) {
    const metadata = item.metadata;

    if (filters.directory &&
        !(fileDir.startsWith(filters.directory) ||
          metadata.Directory === filters.directory)) {
        return false;
    }

    if (filters.channel.length > 0) {
        const fileChannel = String(metadata.Channel || '').toLowerCase();
        if (!filters.channel.some(channel => fileChannel === channel)) {
            return false;
        }
    }

    if (filters.listType.length > 0) {
        const fileListType = metadata.ListType;
        const matchesListType = filters.listType.some(value => {
            if (value === 'None') {
                return !fileListType ||
                    fileListType === '' ||
                    fileListType === 'None';
            }
            return fileListType === value;
        });
        if (!matchesListType) return false;
    }

    if (filters.accessStatus.length > 0) {
        const blocked = metadata.ListType === 'Block' ||
            (metadata.Label === 'adult' && metadata.ListType !== 'White');
        const matchesAccessStatus = filters.accessStatus.some(status => {
            if (status === 'normal') return !blocked;
            if (status === 'blocked') return blocked;
            return false;
        });
        if (!matchesAccessStatus) return false;
    }

    if (filters.label.length > 0) {
        const fileLabel = metadata.Label;
        const matchesLabel = filters.label.some(value => {
            if (value === 'normal') {
                return !fileLabel ||
                    fileLabel === '' ||
                    fileLabel === 'None' ||
                    fileLabel === 'everyone';
            }
            return fileLabel === value;
        });
        if (!matchesLabel) return false;
    }

    if (filters.fileType.length > 0) {
        const mimeType = String(metadata.FileType || '');
        const matchesFileType = filters.fileType.some(value => {
            if (value === 'image') return mimeType.startsWith('image/');
            if (value === 'video') return mimeType.startsWith('video/');
            if (value === 'audio') return mimeType.startsWith('audio/');
            if (value === 'other') {
                return !mimeType.startsWith('image/') &&
                    !mimeType.startsWith('video/') &&
                    !mimeType.startsWith('audio/');
            }
            return false;
        });
        if (!matchesFileType) return false;
    }

    if (filters.channelName.length > 0) {
        const matchesChannelName = filters.channelName.some(value => {
            const delimiter = value.indexOf(':');
            if (delimiter === -1) {
                return metadata.ChannelName === value;
            }
            return metadata.Channel === value.slice(0, delimiter) &&
                metadata.ChannelName === value.slice(delimiter + 1);
        });
        if (!matchesChannelName) return false;
    }

    if (filters.includeTags.length > 0 || filters.excludeTags.length > 0) {
        const fileTags = (Array.isArray(metadata.Tags) ? metadata.Tags : [])
            .map(tag => String(tag || '').toLowerCase());
        if (filters.includeTags.some(tag => !fileTags.includes(tag))) {
            return false;
        }
        if (filters.excludeTags.some(tag => fileTags.includes(tag))) {
            return false;
        }
    }

    if (filters.search) {
        const fileName = String(metadata.FileName || '').toLowerCase();
        if (!fileName.includes(filters.search) &&
            !item.name.toLowerCase().includes(filters.search)) {
            return false;
        }
    }

    return true;
}

function extractDirectory(filePath) {
    const lastSlashIndex = filePath.lastIndexOf('/');
    return lastSlashIndex === -1
        ? ''
        : filePath.substring(0, lastSlashIndex + 1);
}
