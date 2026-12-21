import { readIndex } from '../../utils/indexManager.js';
import { fetchOthersConfig } from '../../utils/sysConfig.js';
import { userAuthCheck } from '../../utils/auth/userAuth.js';
import {
    buildVideoCompanionIds,
    cleanDisplayName,
    queryVideoIndexPage,
} from '../../utils/mediaIndexQuery.js';

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env } = context;

    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'GET') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
            status: 405,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    }

    try {
        // 客户端认证检查
        const url = new URL(request.url);
        if (!await userAuthCheck(env, url, request)) {
            return new Response(JSON.stringify({ error: 'Unauthorized' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json', ...corsHeaders }
            });
        }

        const othersConfig = await fetchOthersConfig(env);
        const videoConfig = othersConfig.videoPlayer || {};

        if (!videoConfig.enabled) {
            return new Response(JSON.stringify({ error: 'Video player is disabled', enabled: false }), {
                status: 403,
                headers: { 'Content-Type': 'application/json', ...corsHeaders }
            });
        }

        let videoDir = videoConfig.videoDir || '';
        if (videoDir.startsWith('/')) {
            videoDir = videoDir.substring(1);
        }
        if (videoDir && !videoDir.endsWith('/')) {
            videoDir += '/';
        }

        const paginationRequested =
            url.searchParams.has('page') || url.searchParams.has('pageSize');
        const page = Math.max(1, parseInt(url.searchParams.get('page')) || 1);
        const pageSize = Math.min(
            200,
            Math.max(1, parseInt(url.searchParams.get('pageSize')) || 50)
        );
        const indexedPage = await queryVideoIndexPage(context, {
            directory: videoDir,
            paginated: paginationRequested,
            page,
            pageSize,
        });

        let videoFiles;
        let totalCount;
        let totalPages;
        let fileMap;

        if (indexedPage) {
            videoFiles = indexedPage.files;
            totalCount = indexedPage.totalCount;
            totalPages = indexedPage.totalPages;
            fileMap = new Map(
                indexedPage.companionFiles.map(file => [file.id.toLowerCase(), file])
            );
        } else {
            // The original route loads the complete playlist. Keep that
            // fallback, then apply explicit pagination locally if requested.
            const videoResult = await readIndex(context, {
                directory: videoDir,
                start: 0,
                count: -1,
                includeSubdirFiles: true,
                accessStatus: 'normal',
                fileType: 'video',
            });

            if (!videoResult.success) {
                return new Response(JSON.stringify({
                    error: 'Failed to load index',
                    message: 'Index loading failed, please try again later'
                }), {
                    status: 500,
                    headers: { 'Content-Type': 'application/json', ...corsHeaders }
                });
            }

            const allVideoFiles = videoResult.files || [];
            totalCount = allVideoFiles.length;
            totalPages = Math.ceil(totalCount / pageSize) || 1;
            videoFiles = paginationRequested
                ? allVideoFiles.slice((page - 1) * pageSize, page * pageSize)
                : allVideoFiles;
            fileMap = new Map();

            // Companion lookup is retried only with the exact candidates for
            // the current response page (or the full list in legacy mode).
            try {
                const neededLookups = buildVideoCompanionIds(videoFiles);
                const companionResult = await readIndex(context, {
                    directory: videoDir,
                    start: 0,
                    count: -1,
                    includeSubdirFiles: true,
                    accessStatus: 'normal',
                    fileType: ['image', 'other'],
                });
                if (companionResult.success && companionResult.files) {
                    for (const file of companionResult.files) {
                        const key = file.id.toLowerCase();
                        if (neededLookups.has(key)) {
                            fileMap.set(key, file);
                        }
                    }
                }
            } catch (e) {
                console.warn('Failed to load companion files for subtitle/poster matching:', e.message);
            }
        }

        // 构建视频文件列表
        const files = videoFiles.map(file => {
            const parts = file.id.split('/');
            const fileName = parts.pop();
            const dir = parts.join('/');
            const baseName = fileName.replace(/\.[^/.]+$/, '');
            const displayName = cleanDisplayName(baseName);

            // 查找同名字幕文件
            let subtitleUrl = null;
            const subExts = ['.vtt', '.srt', '.ass'];
            for (const ext of subExts) {
                const subKey = `${dir}/${baseName}${ext}`.toLowerCase();
                if (fileMap.has(subKey)) {
                    subtitleUrl = `/file/${fileMap.get(subKey).id}`;
                    break;
                }
            }

            // 查找封面/海报图片
            let posterUrl = null;
            const imgExts = ['.jpg', '.jpeg', '.png', '.webp'];
            // 1. 同名图片
            for (const ext of imgExts) {
                const imgKey = `${dir}/${baseName}${ext}`.toLowerCase();
                if (fileMap.has(imgKey)) {
                    posterUrl = `/file/${fileMap.get(imgKey).id}`;
                    break;
                }
            }
            // 2. 目录下的 cover.* / poster.* / thumb.*
            if (!posterUrl) {
                const coverNames = ['cover', 'poster', 'thumb', 'folder'];
                for (const cname of coverNames) {
                    for (const ext of imgExts) {
                        const coverKey = `${dir}/${cname}${ext}`.toLowerCase();
                        if (fileMap.has(coverKey)) {
                            posterUrl = `/file/${fileMap.get(coverKey).id}`;
                            break;
                        }
                    }
                    if (posterUrl) break;
                }
            }

            return {
                id: file.id,
                name: displayName,
                fileName: fileName,
                url: `/file/${file.id}`,
                fileType: file.metadata?.FileType || '',
                fileSize: file.metadata?.FileSize || 0,
                fileSizeBytes: resolveFileSizeBytes(file.metadata),
                timestamp: file.metadata?.TimeStamp || 0,
                subtitleUrl,
                posterUrl,
            };
        });

        const payload = {
            files,
            totalCount,
            videoDir: videoConfig.videoDir || '/',
        };
        if (paginationRequested) {
            payload.page = page;
            payload.pageSize = pageSize;
            payload.totalPages = totalPages;
            payload.hasMore = page < totalPages;
        }

        return new Response(JSON.stringify(payload), {
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });

    } catch (error) {
        console.error('Error in video list API:', error);
        return new Response(JSON.stringify({
            error: 'Internal server error',
            message: error.message
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    }
}

// metadata.FileSize 是历史字段，单位 MB；FileSizeBytes 才是字节数。
// 两者都下发，前端优先使用 fileSizeBytes，缺失时再按 MB 换算。
function resolveFileSizeBytes(metadata) {
    const explicit = Number(metadata?.FileSizeBytes);
    if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
    const mb = Number(metadata?.FileSize);
    if (Number.isFinite(mb) && mb > 0) return Math.floor(mb * 1024 * 1024);
    return 0;
}
