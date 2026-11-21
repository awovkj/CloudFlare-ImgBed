import { removeFileFromIndex, batchRemoveFilesFromIndex } from "../../../utils/indexManager.js";
import { requireIndexMutation } from '../../../utils/indexMutation.js';
import {
    deleteStoredFile,
    finalizeStoredFileDeletion,
    prepareStoredFileDeletion,
} from '../../../utils/deleteFile.js';
import { MAX_MANAGE_LIST_COUNT } from '../list.js';

export { deleteStoredFile as deleteFile } from '../../../utils/deleteFile.js';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env, params } = context;

    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (!['GET', 'DELETE'].includes(request.method)) {
        return jsonResponse({ success: false, error: 'Method not allowed' }, 405, { Allow: 'GET, DELETE, OPTIONS' });
    }

    // 读取folder参数，判断是否为文件夹删除请求
    const folder = url.searchParams.get('folder');
    if (folder === 'true') {
        const deletedFiles = [];
        const failedFiles = [];
        try {
            // 使用队列存储需要处理的文件夹
            const folderQueue = [{
                path: decodeURIComponent(params.path).split(',').join('/')
            }];
            const visitedFolders = new Set();
            const visitedFiles = new Set();

            while (folderQueue.length > 0) {
                const currentFolder = folderQueue.shift();
                if (visitedFolders.has(currentFolder.path)) continue;
                visitedFolders.add(currentFolder.path);

                // 获取指定目录下的所有文件
                // Collect every direct file before deleting any of them. Offset
                // pagination over a list that is being mutated can skip records.
                const { files, directories } = await listCompleteFolder(
                    request,
                    url,
                    currentFolder.path,
                );

                // 处理当前文件夹下的所有文件。 Remote deletion and index
                // mutation complete before any metadata key is removed.
                const preparedFiles = [];
                for (const file of files) {
                    const fileId = file.name;
                    if (typeof fileId !== 'string' || !fileId) throw new Error('Invalid listed file');
                    if (visitedFiles.has(fileId)) continue;
                    visitedFiles.add(fileId);
                    const cdnUrl = fileUrl(url, fileId);

                    const prepared = await prepareStoredFileDeletion(env, fileId);
                    if (!prepared.success) {
                        failedFiles.push(fileId);
                        continue;
                    }
                    preparedFiles.push({ fileId, cdnUrl, metadataPresent: prepared.metadataPresent });
                }

                let indexRemovalComplete = true;
                if (preparedFiles.length > 0) {
                    try {
                        await requireIndexMutation(
                            batchRemoveFilesFromIndex(
                                context,
                                preparedFiles.map(file => file.fileId),
                            ),
                            `folder deletion for ${files.length} files`,
                        );
                    } catch (error) {
                        failedFiles.push(...preparedFiles.map(file => file.fileId));
                        indexRemovalComplete = false;
                    }
                }

                if (indexRemovalComplete) {
                    for (const file of preparedFiles) {
                        if (!file.metadataPresent) {
                            deletedFiles.push(file.fileId);
                            continue;
                        }
                        const finalized = await finalizeStoredFileDeletion(
                            env,
                            file.fileId,
                            file.cdnUrl,
                            url,
                        );
                        if (finalized) {
                            deletedFiles.push(file.fileId);
                        } else {
                            failedFiles.push(file.fileId);
                        }
                    }
                }

                // 将子文件夹添加到队列
                for (const dir of directories) {
                    if (typeof dir !== 'string' || !dir) throw new Error('Invalid listed folder');
                    folderQueue.push({
                        path: dir
                    });
                }
            }

            return jsonResponse({
                success: failedFiles.length === 0,
                deleted: deletedFiles,
                failed: failedFiles
            });

        } catch (e) {
            console.error('Folder deletion failed:', e);
            return jsonResponse({
                success: false,
                error: 'Folder deletion failed',
                deleted: deletedFiles,
                failed: failedFiles,
            }, 400);
        }
    }

    // 单个文件删除处理
    try {
        // 解码params.path
        const fileId = decodeURIComponent(params.path).split(',').join('/');
        const cdnUrl = fileUrl(url, fileId);

        const success = await deleteStoredFile(env, fileId, cdnUrl, url, {
            beforeMetadataDelete: () => requireIndexMutation(
                removeFileFromIndex(context, fileId),
                `deleting ${fileId}`,
            ),
        });
        if (!success) throw new Error('Delete file failed');

        return jsonResponse({
            success: true,
            fileId: fileId
        });
    } catch (e) {
        console.error('File deletion failed:', e);
        return jsonResponse({
            success: false,
            error: 'Delete file failed'
        }, 400);
    }
}

export async function listCompleteFolder(request, url, dir) {
    const files = [];
    const seenFiles = new Set();
    const directories = new Set();
    let start = 0;

    while (true) {
        const listUrl = new URL('/api/manage/list', url.origin);
        listUrl.searchParams.set('dir', dir);
        listUrl.searchParams.set('start', String(start));
        listUrl.searchParams.set('count', String(MAX_MANAGE_LIST_COUNT));
        const listRequest = new Request(listUrl, {
            headers: request.headers,
        });
        const listResponse = await fetch(listRequest);
        if (!listResponse.ok) {
            throw new Error(`Failed to list folder contents: ${listResponse.status}`);
        }
        const listData = await listResponse.json();
        if (!listData || listData.success === false || listData.error ||
            !Array.isArray(listData.files) || !Array.isArray(listData.directories)) {
            throw new Error('Invalid folder listing');
        }

        for (const file of listData.files) {
            if (typeof file?.name !== 'string' || !file.name) {
                throw new Error('Invalid listed file');
            }
            if (seenFiles.has(file.name)) continue;
            seenFiles.add(file.name);
            files.push(file);
        }
        for (const directory of listData.directories) {
            if (typeof directory !== 'string' || !directory) {
                throw new Error('Invalid listed folder');
            }
            directories.add(directory);
        }

        const pageSize = listData.files.length;
        if (pageSize === 0) break;
        start += pageSize;
        const directFileCount = Number(listData.directFileCount);
        if (Number.isFinite(directFileCount) && start >= directFileCount) break;
        if (pageSize < MAX_MANAGE_LIST_COUNT) break;
    }

    return { files, directories: [...directories] };
}

function fileUrl(url, fileId) {
    return `${url.origin}/file/${fileId.split('/').map(encodeURIComponent).join('/')}`;
}

function jsonResponse(payload, status = 200, headers = {}) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders, ...headers },
    });
}
