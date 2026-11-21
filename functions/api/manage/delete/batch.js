import { batchRemoveFilesFromIndex } from '../../../utils/indexManager.js';
import { requireIndexMutation } from '../../../utils/indexMutation.js';
import { mapConcurrent, normalizeBatchFileIds } from '../../../utils/deleteBatch.js';
import {
    finalizeStoredFileDeletion,
    prepareStoredFileDeletion,
} from '../../../utils/deleteFile.js';

const MAX_BATCH_SIZE = 500;
const DELETE_CONCURRENCY = 10;

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    if (context.request.method !== 'POST') {
        return jsonResponse({ success: false, error: 'Method not allowed' }, 405);
    }

    try {
        const payload = await context.request.json();
        const fileIds = normalizeBatchFileIds(payload?.fileIds, MAX_BATCH_SIZE);
        if (fileIds.length === 0) {
            return jsonResponse({ success: false, error: 'fileIds is required' }, 400);
        }
        const url = new URL(context.request.url);
        const results = await mapConcurrent(fileIds, DELETE_CONCURRENCY, async (fileId) => {
            try {
                const cdnUrl = `${url.origin}/file/${fileId.split('/').map(encodeURIComponent).join('/')}`;
                const prepared = await prepareStoredFileDeletion(context.env, fileId);
                return {
                    fileId,
                    cdnUrl,
                    success: prepared.success,
                    metadataPresent: prepared.metadataPresent,
                    error: prepared.success ? '' : 'Delete file failed',
                };
            } catch (err) {
                console.error('Batch file deletion failed:', err);
                return { fileId, success: false, metadataPresent: true, error: 'Delete file failed' };
            }
        });

        const prepared = results.filter((item) => item.success);
        if (prepared.length > 0) {
            await requireIndexMutation(
                batchRemoveFilesFromIndex(context, prepared.map(item => item.fileId)),
                `batch deleting ${prepared.length} files`
            );
        }

        const finalized = await mapConcurrent(prepared, DELETE_CONCURRENCY, async (item) => {
            if (!item.metadataPresent) return { ...item, finalized: true };
            const finalized = await finalizeStoredFileDeletion(
                context.env,
                item.fileId,
                item.cdnUrl,
                url,
            );
            return { ...item, finalized };
        });
        const successful = finalized.filter(item => item.finalized);
        const deleted = successful.map((item) => item.fileId);
        const failed = [
            ...results.filter((item) => !item.success)
                .map(({ fileId, error }) => ({ fileId, error })),
            ...finalized.filter(item => !item.finalized)
                .map(({ fileId }) => ({ fileId, error: 'Delete metadata failed' })),
        ];
        return jsonResponse({ success: failed.length === 0, deleted, failed });
    } catch (error) {
        return jsonResponse({ success: false, error: error.message }, 400);
    }
}

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders },
    });
}
