import { readIndex } from '../../utils/indexManager.js';
import { fetchOthersConfig } from '../../utils/sysConfig.js';
import { getMusicAccessState } from '../../utils/auth/musicAuth.js';
import {
    buildMusicCompanionIds,
    cleanDisplayName,
    isAudioFile,
    queryMusicIndexPage,
} from '../../utils/mediaIndexQuery.js';

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
};

const musicResponseHeaders = {
    'Content-Type': 'application/json',
    ...corsHeaders,
    'Cache-Control': 'no-store',
};

function accessErrorResponse(state) {
    const status = state === 'disabled' ? 403 : state === 'unauthorized' ? 401 : 503;
    const error = state === 'disabled'
        ? 'Music player is disabled'
        : state === 'unauthorized'
            ? 'Unauthorized'
            : 'Music player configuration unavailable';
    return new Response(JSON.stringify({ error }), { status, headers: musicResponseHeaders });
}

export async function onRequest(context) {
    const { request, env } = context;

    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'GET') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
            status: 405,
            headers: musicResponseHeaders
        });
    }

    try {
        // 客户端认证检查
        const url = new URL(request.url);
        const access = await getMusicAccessState(env, request);
        if (!access.authorized) {
            return accessErrorResponse(access.state);
        }

        const othersConfig = await fetchOthersConfig(env);
        const musicConfig = othersConfig.musicPlayer || {};

        if (!musicConfig.enabled) {
            return new Response(JSON.stringify({ error: 'Music player is disabled', enabled: false }), {
                status: 403,
                headers: musicResponseHeaders
            });
        }

        let musicDir = musicConfig.musicDir || '';
        if (musicDir.startsWith('/')) {
            musicDir = musicDir.substring(1);
        }
        if (musicDir && !musicDir.endsWith('/')) {
            musicDir += '/';
        }

        // 分页参数
        const page = Math.max(1, parseInt(url.searchParams.get('page')) || 1);
        const pageSize = Math.min(200, Math.max(1, parseInt(url.searchParams.get('pageSize')) || 50));

        const indexedPage = await queryMusicIndexPage(context, {
            directory: musicDir,
            page,
            pageSize,
        });

        let audioFiles;
        let totalCount;
        let totalPages;
        let fileMap;

        if (indexedPage) {
            audioFiles = indexedPage.files;
            totalCount = indexedPage.totalCount;
            totalPages = indexedPage.totalPages;
            fileMap = new Map(
                indexedPage.companionFiles.map(file => [file.id.toLowerCase(), file])
            );
        } else {
            // KV fallback keeps the previous single full read. It remains
            // necessary when D1 is unbound, not ready, or the media query fails.
            const combinedResult = await readIndex(context, {
                directory: musicDir,
                start: 0,
                count: -1,
                includeSubdirFiles: true,
                accessStatus: 'normal',
                fileType: ['audio', 'image', 'other'],
            });

            if (!combinedResult.success) {
                return new Response(JSON.stringify({
                    error: 'Failed to load index',
                    message: 'Index loading failed, please try again later'
                }), {
                    status: 500,
                    headers: musicResponseHeaders
                });
            }

            const seenAudioIds = new Set();
            const allAudioFiles = [];
            const companionMap = new Map();
            for (const file of combinedResult.files || []) {
                if (!file || !file.id) continue;
                if (isAudioFile(file)) {
                    if (!seenAudioIds.has(file.id)) {
                        seenAudioIds.add(file.id);
                        allAudioFiles.push(file);
                    }
                } else {
                    companionMap.set(file.id.toLowerCase(), file);
                }
            }

            totalCount = allAudioFiles.length;
            totalPages = Math.ceil(totalCount / pageSize) || 1;
            const startIdx = (page - 1) * pageSize;
            audioFiles = allAudioFiles.slice(startIdx, startIdx + pageSize);
            fileMap = new Map();
            for (const key of buildMusicCompanionIds(audioFiles)) {
                if (companionMap.has(key)) {
                    fileMap.set(key, companionMap.get(key));
                }
            }
        }

        // 构建音乐文件列表
        const files = audioFiles.map(file => {
            const parts = file.id.split('/');
            const fileName = parts.pop();
            const dir = parts.join('/');
            const baseName = fileName.replace(/\.[^/.]+$/, '');
            const displayName = cleanDisplayName(baseName);

            let lrcUrl = null;
            for (const name of new Set([baseName, displayName])) {
                for (const ext of ['.lrc', '.txt']) {
                    const lrcKey = `${dir}/${name}${ext}`.toLowerCase();
                    if (fileMap.has(lrcKey)) {
                        lrcUrl = `/file/${fileMap.get(lrcKey).id}`;
                        break;
                    }
                }
                if (lrcUrl) break;
            }

            // 查找封面图片：优先同名图片，其次目录下的 cover/folder 图片
            let coverUrl = null;
            const imgExts = ['.jpg', '.jpeg', '.png', '.webp'];
            // 1. 同名图片
            for (const ext of imgExts) {
                const imgKey = `${dir}/${baseName}${ext}`.toLowerCase();
                if (fileMap.has(imgKey)) {
                    coverUrl = `/file/${fileMap.get(imgKey).id}`;
                    break;
                }
            }
            // 2. 目录下的 cover.* / folder.* / album.*
            if (!coverUrl) {
                const coverNames = ['cover', 'folder', 'album', 'front'];
                for (const cname of coverNames) {
                    for (const ext of imgExts) {
                        const coverKey = `${dir}/${cname}${ext}`.toLowerCase();
                        if (fileMap.has(coverKey)) {
                            coverUrl = `/file/${fileMap.get(coverKey).id}`;
                            break;
                        }
                    }
                    if (coverUrl) break;
                }
            }

            return {
                id: file.id,
                name: displayName,
                fileName: fileName,
                url: `/file/${file.id}`,
                fileType: file.metadata?.FileType || '',
                fileSize: file.metadata?.FileSize || 0,
                fileSizeBytes: file.metadata?.FileSizeBytes || 0,
                timestamp: file.metadata?.TimeStamp || 0,
                lrcUrl,
                coverUrl,
            };
        });

        return new Response(JSON.stringify({
            files,
            totalCount,
            page,
            pageSize,
            totalPages,
            hasMore: page < totalPages,
            musicDir: musicConfig.musicDir || '/',
        }), {
            headers: musicResponseHeaders
        });

    } catch (error) {
        console.error('Error in music list API:', error);
        return new Response(JSON.stringify({
            error: 'Internal server error',
            message: error.message
        }), {
            status: 500,
            headers: musicResponseHeaders
        });
    }
}
