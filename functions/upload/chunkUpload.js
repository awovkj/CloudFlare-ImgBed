/* ======= 客户端分块上传处理 ======= */
import { createResponse, selectConsistentChannel, getUploadIp, getIPAddress, buildUniqueFileId, endUpload } from './uploadTools.js';
import { buildUploadResults, createUploadJsonResponse } from './uploadShared.js';
import { MAX_MULTIPART_CHUNKS, uploadError, validateChunkInitialization, validateChunkRequest } from './chunkProtocol.js';
import { TelegramAPI } from '../utils/telegramAPI.js';
import { DiscordAPI } from '../utils/discordAPI.js';
import { S3Client, CreateMultipartUploadCommand, UploadPartCommand, AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { getDatabase, checkDatabaseConfig } from '../utils/databaseAdapter.js';
import { fetchUploadConfig } from '../utils/sysConfig.js';
import { applyChatTransferMetadata, isChatRequestFromUrl, isChatUploadChannel } from '../utils/chat.js';
import { cleanPersistedMetadataInPlace } from '../utils/metadata/metadataSecurity.js';
import { assertRouteUploadIdMatches, createRouteUploadIdMismatchResponse } from '../../src/uploadRequestRouting.js';
import { getEffectiveMergeLeaseUntil, isCleanupProtectedByMerge } from './chunkMergeState.js';
import { resolveContentType } from '../utils/fileTypes.js';
import { createRequestBodyTooLargeResponse, isRequestBodyTooLargeError } from '../utils/requestLimits.js';
import { createServerErrorResponse } from '../utils/response.js';
import {
    createUploadPolicyResponse, normalizeUploadChannel, validateChunkUploadLayout,
    validateUploadChunk, validateUploadSessionBinding,
} from './uploadPolicy.js';

const CHUNK_UPLOAD_TIMEOUT_MS = 60000;
// Telegram 分片的兜底超时。取值远大于单次 retry_after（Telegram 的 429 退避可达
// 数十秒），确保正常重试不会被误切；仅用于兜住「上游挂起 / retry_after 异常长」
// 导致的无限等待。
const TELEGRAM_CHUNK_UPLOAD_TIMEOUT_MS = 180000;
const CHUNK_STATUS_TIMEOUT_GRACE_MS = 20000;
// 上传会话 TTL。原值 3600s（1 小时）对 1GB+ 大文件偏紧：5 Mbps 上行传 16MB 需
// 约 26 秒，64 片需 28 分钟；叠加 Telegram 单 chat 的 ~1 msg/s 限速后，1GB 总时长
// 接近 1.5 小时 —— 会越过 TTL，导致剩余分片全部返回 400/410、整个上传作废。
// 调整为 6 小时，覆盖慢速上行与「中断后隔段时间续传」的场景。
const DEFAULT_UPLOAD_SESSION_TTL_SECONDS = 6 * 60 * 60;
const CHAT_UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const CHAT_UPLOAD_SESSION_TTL_SECONDS = 24 * 60 * 60;
export const TELEGRAM_LARGE_FILE_CONCURRENCY = 4;
export const TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS = 3;
export const TELEGRAM_CHUNK_CLEANUP_MAX_ATTEMPTS = 2;
export const TELEGRAM_CHUNK_CLEANUP_MAX_CALLS = 8;
const CLEANUP_DELETE_CONCURRENCY = 8;
const CLEANUP_SESSION_STATUSES = new Set(['initialized', 'merging', 'waiting_chunks', 'merge_success', 'merge_failed']);

// Direct callers (and a few background/retry paths) do not always pass the
// request-level uploadConfig that upload/index.js normally attaches. Resolve it
// lazily and retain it on the context so all operations in one request share a
// single config read. This also keeps the normal route path allocation-free.
async function ensureUploadConfig(context) {
    if (!context) return {};
    if (context.uploadConfig && typeof context.uploadConfig === 'object') {
        return context.uploadConfig;
    }

    try {
        context.uploadConfig = await fetchUploadConfig(context.env);
    } catch (error) {
        // Configuration lookup must not hide the more useful storage error. The
        // storage helpers will return a channel-not-configured result below.
        console.warn('Failed to resolve upload config for chunk operation:', error?.message || error);
        context.uploadConfig = {};
    }

    return context.uploadConfig;
}

// Telegram 大文件分片会直接发送到 Telegram。成功后只需要保存 file_id，
// 原始分片数据仅在发送失败时才用于合并阶段的补偿重试。
// 因此 Telegram 不必在每个成功分片上先做一次 16~18 MiB 的 KV 写入，
// 这项写入在高延迟/低带宽 KV 绑定下会与 Telegram 上传争用时间和吞吐。
export function shouldPersistChunkDataBeforeUpload(uploadChannel) {
    return String(uploadChannel || '').toLowerCase() !== 'telegram';
}

export function getChunkRecordTtlSeconds(contextOrUrl) {
    const url = contextOrUrl?.url || contextOrUrl;
    const hasSearchParams = url && typeof url.searchParams?.get === 'function';
    return hasSearchParams && isChatRequestFromUrl(url)
        ? CHAT_UPLOAD_SESSION_TTL_SECONDS
        : DEFAULT_UPLOAD_SESSION_TTL_SECONDS;
}

function getUploadManifestKey(uploadId) {
    return `upload_manifest_${uploadId}`;
}

function summarizeManifestChunks(chunks = {}) {
    return Object.values(chunks).reduce((acc, chunk) => {
        const status = chunk?.status || 'unknown';
        acc[status] = (acc[status] || 0) + 1;
        return acc;
    }, {});
}

export async function getUploadManifest(env, uploadId) {
    try {
        const db = getDatabase(env);
        const manifestData = await db.get(getUploadManifestKey(uploadId));
        return manifestData ? JSON.parse(manifestData) : null;
    } catch (error) {
        console.warn(`Failed to read upload manifest for ${uploadId}:`, error);
        return null;
    }
}

async function putUploadManifest(env, uploadId, manifest, contextOrUrl = null) {
    const db = getDatabase(env);
    const chunks = manifest.chunks || {};
    const updatedManifest = {
        ...manifest,
        uploadId,
        chunks,
        statusSummary: summarizeManifestChunks(chunks),
        updatedAt: Date.now()
    };

    await db.put(getUploadManifestKey(uploadId), JSON.stringify(updatedManifest), {
        expirationTtl: getChunkRecordTtlSeconds(contextOrUrl)
    });

    return updatedManifest;
}

function selectConfiguredChannel(settings = {}, requestedName = '', uploadId = '') {
    const channels = Array.isArray(settings.channels) ? settings.channels : [];
    if (requestedName) {
        const requested = channels.find(channel => channel?.name === requestedName);
        if (requested) return requested;
    }

    if (channels.length === 0) return null;
    const loadBalanceEnabled = settings.loadBalance?.enabled === true;
    return selectConsistentChannel(channels, String(uploadId || ''), loadBalanceEnabled) || channels[0];
}

async function abortMultipartResource(context, multipartInfo) {
    if (!multipartInfo) return;

    try {
        if (multipartInfo.backend === 'cfr2') {
            const r2 = context?.env?.img_r2;
            if (r2?.resumeMultipartUpload) {
                await r2.resumeMultipartUpload(multipartInfo.key, multipartInfo.uploadId).abort();
            }
            return;
        }

    } catch {
        // Rollback is best effort. Never replace the original initialization
        // error with a cleanup failure (and do not leak storage credentials).
    }
}

/**
 * Establish an R2 multipart upload before persisting the session. Doing this
 * once at initialization makes chunk zero deterministic and lets a later
 * persistence failure cleanly abort the remote upload.
 */
async function createInitialMultipart(context, uploadId, originalFileName, originalFileType, uploadChannel, channelName) {
    const { env } = context;
    const db = getDatabase(env);
    const multipartKey = `multipart_${uploadId}`;
    const uploadConfig = await ensureUploadConfig(context);

    if (uploadChannel === 'cfr2') {
        const r2 = env?.img_r2;
        if (!r2?.createMultipartUpload || !r2?.resumeMultipartUpload) return null;

        const finalFileId = await buildUniqueFileId(context, originalFileName, originalFileType);
        let remoteUpload = null;
        try {
            remoteUpload = await r2.createMultipartUpload(finalFileId, {
                httpMetadata: { contentType: resolveContentType(originalFileName, originalFileType) },
            });
            if (!remoteUpload?.uploadId) {
                throw new Error('R2 did not return a multipart upload id');
            }

            const channel = selectConfiguredChannel(uploadConfig.cfr2, channelName, uploadId);
            // Keep the requested name even when a direct caller supplied only an
            // env binding and the generated config names the channel R2_env.
            const multipartInfo = {
                backend: 'cfr2',
                uploadId: remoteUpload.uploadId,
                key: finalFileId,
                channelName: channelName || channel?.name || ''
            };
            await db.put(multipartKey, JSON.stringify(multipartInfo), {
                expirationTtl: getChunkRecordTtlSeconds(context)
            });
            return multipartInfo;
        } catch (error) {
            await abortMultipartResource(context, {
                backend: 'cfr2',
                key: finalFileId,
                uploadId: remoteUpload?.uploadId
            });
            throw error;
        }
    }

    return null;
}

export async function updateUploadManifestChunk(env, uploadId, chunkIndex, patch = {}, contextOrUrl = null) {
    try {
        const manifest = await getUploadManifest(env, uploadId) || {
            uploadId,
            totalChunks: patch.totalChunks || 0,
            originalFileName: patch.originalFileName || '',
            originalFileType: patch.originalFileType || 'application/octet-stream',
            uploadChannel: patch.uploadChannel || '',
            chunks: {},
            createdAt: Date.now()
        };

        const key = String(chunkIndex);
        manifest.chunks = manifest.chunks || {};
        const existingChunk = manifest.chunks[key];
        // 防止 waitUntil 延迟写入的 'uploading' 状态覆盖已写入的 'completed' 终态。
        // 'completed' 是终态，不应被回退为 'uploading'/'retrying' 等中间态。
        if (existingChunk
            && existingChunk.status === 'completed'
            && patch.status
            && patch.status !== 'completed') {
            console.warn(`Skipping manifest update for chunk ${chunkIndex}: cannot regress 'completed' to '${patch.status}'`);
            return manifest;
        }
        manifest.chunks[key] = {
            ...(manifest.chunks[key] || {}),
            ...patch,
            index: chunkIndex,
            updatedAt: Date.now()
        };

        if (patch.totalChunks && !manifest.totalChunks) manifest.totalChunks = patch.totalChunks;
        if (patch.originalFileName && !manifest.originalFileName) manifest.originalFileName = patch.originalFileName;
        if (patch.originalFileType && !manifest.originalFileType) manifest.originalFileType = patch.originalFileType;
        if (patch.uploadChannel && !manifest.uploadChannel) manifest.uploadChannel = patch.uploadChannel;

        return await putUploadManifest(env, uploadId, manifest, contextOrUrl);
    } catch (error) {
        console.warn(`Failed to update upload manifest for ${uploadId} chunk ${chunkIndex}:`, error);
        return null;
    }
}

// 初始化分块上传
export async function initializeChunkedUpload(context) {
    const { request, env, url } = context;
    const db = getDatabase(env);
    let createdMultipart = null;
    const initializationKeys = new Set();

    try {
        // 解析表单数据
        const formdata = await request.formData();

        const originalFileName = formdata.get('originalFileName');
        let originalFileType = formdata.get('originalFileType') || 'application/octet-stream';
        const uploadChannel = normalizeUploadChannel(url.searchParams.get('uploadChannel') || 'telegram');
        const initialization = validateChunkInitialization({
            totalChunks: formdata.get('totalChunks'),
            fileSize: formdata.get('fileSize'),
            chunkSize: formdata.get('chunkSize'),
            fileFingerprint: formdata.get('fileFingerprint')
        });

        if (!originalFileName) {
            return createUploadJsonResponse(uploadError(
                'INVALID_CHUNK_REQUEST',
                'Invalid chunk upload initialization parameters'
            ), 400);
        }

        if (!initialization.ok) {
            return createUploadJsonResponse(uploadError(
                initialization.code,
                'Invalid chunk upload initialization parameters'
            ), 400);
        }

        const { totalChunks, fileSize, chunkSize, fileFingerprint } = initialization;
        const policy = validateChunkUploadLayout({
            ...initialization, originalFileName, originalFileType, uploadChannel,
        }, env);
        if (!policy.ok) return createUploadPolicyResponse(policy);
        originalFileType = policy.fileType;
        const optionalInitializationMetadata = {
            ...(fileSize !== undefined ? { fileSize } : {}),
            ...(chunkSize !== undefined ? { chunkSize } : {}),
            ...(fileFingerprint !== undefined ? { fileFingerprint } : {})
        };

        // 断点续传：基于 fileFingerprint 查找未过期的已有会话
        // 客户端中断后重新初始化时，若文件指纹匹配且会话未过期，复用原 uploadId 并返回已完成分片列表
        if (fileFingerprint) {
            const fingerprintIndexKey = `upload_fp_${fileFingerprint}`;
            try {
                const existingUploadId = await db.get(fingerprintIndexKey);
                if (existingUploadId) {
                    const existingSessionData = await db.get(`upload_session_${existingUploadId}`);
                    if (existingSessionData) {
                        const existingSession = JSON.parse(existingSessionData);
                        // 校验会话未过期且参数匹配（防止不同文件撞指纹）
                        if (Date.now() < existingSession.expiresAt
                            && !['merge_success', 'merge_failed'].includes(existingSession.status)
                            && existingSession.totalChunks === totalChunks
                            && existingSession.originalFileName === originalFileName
                            && resolveContentType(existingSession.originalFileName, existingSession.originalFileType) === originalFileType
                            && normalizeUploadChannel(existingSession.uploadChannel) === uploadChannel
                            && (existingSession.fileSize ?? null) === (fileSize ?? null)
                            && (existingSession.chunkSize ?? null) === (chunkSize ?? null)) {
                            // 复用已有会话，查询已完成分片
                            const chunkStatuses = await getChunkUploadStatusesWithManifest(env, existingUploadId, totalChunks);
                            const uploadedChunks = chunkStatuses
                                .filter(c => c.status === 'completed')
                                .map(c => c.index);
                            const failedChunks = chunkStatuses
                                .filter(c => ['failed', 'timeout', 'retry_failed'].includes(c.status))
                                .map(c => c.index);

                            return createUploadJsonResponse({
                                success: true,
                                uploadId: existingUploadId,
                                resumed: true,
                                message: 'Resumed existing upload session',
                                sessionInfo: {
                                    uploadId: existingUploadId,
                                    originalFileName,
                                    totalChunks,
                                    uploadChannel: existingSession.uploadChannel,
                                    channelName: existingSession.channelName
                                },
                                uploadedChunks,
                                failedChunks
                            });
                        }
                    }
                }
            } catch (resumeError) {
                // 断点续传查询失败时降级为创建新会话，不阻塞上传
                console.warn('Failed to resume upload session:', resumeError.message);
            }
        }

        // 生成唯一的 uploadId
        const timestamp = Date.now();
        const uploadId = `upload_${crypto.randomUUID()}`;

        // 获取上传IP
        const uploadIp = getUploadIp(request);
        const ipAddress = await getIPAddress(env, uploadIp, context.securityConfig);

        // 获取上传渠道
        // 获取指定的渠道名称
        let channelName = url.searchParams.get('channelName') || '';

        // The normal route populates uploadConfig before reaching this function,
        // while direct/background callers may only provide env. Resolve it once
        // so channel selection and provider setup use the same snapshot.
        await ensureUploadConfig(context);

        // 历史行为：把自动选中的 Telegram bot pin 到上传会话，保证同一文件的所有分片
        // 使用同一个 bot（file_id 是 bot-scoped）。
        //
        // 现在不再 pin：分片改为按 chunkIndex 轮询分散到 bot 池（见
        // selectTelegramChunkChannel），以绕开 Telegram 对单个 chat 的 ~1 msg/s 限速。
        // 每片在 uploadResult 中记录自己所用 bot 的 token，读取端
        // （functions/file/[[path]].js 的 handleTelegramChunkedFile）与合并端
        // （functions/upload/chunkMerge.js 的 mergeTelegramChunksInfo）均逐片取回。
        //
        // 用户显式指定 channelName 时仍然生效（经 context.specifiedChannelName），
        // 那种情况下不做分散 —— 尊重显式选择。

        if (isChatRequestFromUrl(url) && !isChatUploadChannel(uploadChannel)) {
            return createUploadJsonResponse(uploadError(
                'INVALID_UPLOAD_CHANNEL',
                'Chat uploads only support Telegram channels'
            ), 400);
        }

        // WebDAV 渠道不支持分块上传（PUT 单请求写入，无法合并分块）
        if (uploadChannel === 'webdav') {
            return createUploadJsonResponse(uploadError(
                'INVALID_UPLOAD_CHANNEL',
                'WebDAV channel does not support chunked uploads. Please use non-chunked upload within your Cloudflare request body limit.'
            ), 400);
        }

        context.specifiedChannelName = channelName;

        // Create provider multipart state before the session is visible. If any
        // subsequent KV write fails, the catch block aborts this remote upload
        // and removes every initialization record.
        createdMultipart = await createInitialMultipart(
            context,
            uploadId,
            originalFileName,
            originalFileType,
            uploadChannel,
            channelName
        );
        if (createdMultipart) {
            initializationKeys.add(`multipart_${uploadId}`);
        }

        const isChatUpload = isChatRequestFromUrl(url);
        // 与 KV 记录的 expirationTtl 保持一致：否则会出现「记录还在（6h）但
        // expiresAt 已过（1h）」的错配，请求在 handleChunkUpload 的 expiresAt
        // 检查处返回 410，大文件上传照样中断。
        const sessionTtlMs = isChatUpload
            ? CHAT_UPLOAD_SESSION_TTL_MS
            : DEFAULT_UPLOAD_SESSION_TTL_SECONDS * 1000;
        const sessionTtlSeconds = getChunkRecordTtlSeconds(url);

        // 存储上传会话信息
        const sessionInfo = {
            schemaVersion: 2,
            revision: 0,
            uploadId,
            originalFileName,
            originalFileType,
            totalChunks,
            ...optionalInitializationMetadata,
            uploadChannel,
            channelName,
            uploadIp,
            ipAddress,
            status: 'initialized',
            createdAt: timestamp,
            updatedAt: timestamp,
            expiresAt: timestamp + sessionTtlMs
        };

        // 保存会话信息
        const sessionKey = `upload_session_${uploadId}`;
        initializationKeys.add(sessionKey);
        await db.put(sessionKey, JSON.stringify(sessionInfo), {
            expirationTtl: sessionTtlSeconds
        });

        // 写入指纹索引（用于断点续传查找），TTL 与会话一致
        if (fileFingerprint) {
            const fingerprintIndexKey = `upload_fp_${fileFingerprint}`;
            initializationKeys.add(fingerprintIndexKey);
            await db.put(fingerprintIndexKey, uploadId, {
                expirationTtl: sessionTtlSeconds
            });
        }

        initializationKeys.add(getUploadManifestKey(uploadId));
        await putUploadManifest(env, uploadId, {
            schemaVersion: 2,
            revision: 0,
            uploadId,
            originalFileName,
            originalFileType,
            totalChunks,
            ...optionalInitializationMetadata,
            uploadChannel,
            channelName,
            status: 'initialized',
            chunks: {},
            createdAt: timestamp,
            updatedAt: timestamp,
            expiresAt: timestamp + sessionTtlMs
        }, url);

        return createUploadJsonResponse({
            success: true,
            uploadId,
            message: 'Chunked upload initialized successfully',
            sessionInfo: {
                uploadId,
                originalFileName,
                totalChunks,
                uploadChannel,
                channelName
            }
        });

    } catch (error) {
        if (isRequestBodyTooLargeError(error)) return createRequestBodyTooLargeResponse();
        await abortMultipartResource(context, createdMultipart);
        // Best-effort rollback. Keep this silent so the original, sanitized
        // initialization error remains the only server error emitted.
        await Promise.allSettled([...initializationKeys].map(key => (
            Promise.resolve().then(() => db.delete(key))
        )));
        console.error('Failed to initialize chunked upload:', error);
        return createUploadJsonResponse(uploadError(
            'CHUNK_INITIALIZATION_FAILED',
            'Failed to initialize chunked upload'
        ), 500);
    }
}

// 处理客户端分块上传
export async function handleChunkUpload(context) {
    const { env, request, url, waitUntil } = context;
    const db = getDatabase(env);

    try {
        const formdata = await request.formData();
        context.formdata = formdata;
        const chunk = formdata.get('file');
        const parameters = validateChunkRequest({
            chunkIndex: formdata.get('chunkIndex'), totalChunks: formdata.get('totalChunks'),
        });
        if (!parameters.ok) return createUploadJsonResponse(uploadError(parameters.code, 'Invalid chunk upload parameters'), 400);
        const { chunkIndex, totalChunks } = parameters;
        const uploadId = formdata.get('uploadId');
        const originalFileName = formdata.get('originalFileName');
        let originalFileType = formdata.get('originalFileType') || 'application/octet-stream';

        try {
            assertRouteUploadIdMatches(context.data?.routeUploadId, uploadId);
        } catch (error) {
            return createRouteUploadIdMismatchResponse(error);
        }

        if (!chunk || typeof chunk === 'string' || typeof chunk.arrayBuffer !== 'function' || !uploadId || !originalFileName) {
            return createResponse('Error: Missing chunk upload parameters', { status: 400 });
        }

        // 验证上传会话
        const sessionKey = `upload_session_${uploadId}`;
        const sessionData = await db.get(sessionKey);
        if (!sessionData) {
            return createResponse('Error: Invalid or expired upload session', { status: 400 });
        }

        const sessionInfo = JSON.parse(sessionData);

        // 验证会话信息
        const binding = validateUploadSessionBinding(sessionInfo, {
            originalFileName, originalFileType, totalChunks, uploadChannel: url.searchParams.get('uploadChannel'),
        });
        if (!binding.ok) return createUploadPolicyResponse(binding);
        const policy = validateUploadChunk(sessionInfo, chunkIndex, chunk.size, env);
        if (!policy.ok) return createUploadPolicyResponse(policy);
        originalFileType = resolveContentType(sessionInfo.originalFileName, sessionInfo.originalFileType);

        // 检查会话是否过期
        if (Date.now() > sessionInfo.expiresAt) {
            return createResponse('Error: Upload session expired', { status: 410 });
        }

        // 获取上传渠道
        const uploadChannel = normalizeUploadChannel(sessionInfo.uploadChannel || 'telegram');
        // 获取指定的渠道名称
        const channelName = sessionInfo.channelName || url.searchParams.get('channelName') || '';

        if (isChatRequestFromUrl(url) && !isChatUploadChannel(uploadChannel)) {
            return createResponse('Error: Chat uploads only support Telegram channels', { status: 400 });
        }

        // WebDAV 渠道不支持分块上传
        if (uploadChannel === 'webdav') {
            return createResponse('Error: WebDAV channel does not support chunked uploads. Please use non-chunked upload within your Cloudflare request body limit.', { status: 400 });
        }

        // 将渠道名称存入 context
        context.specifiedChannelName = channelName;

        // The Pages/Worker route normally attaches uploadConfig before this
        // handler runs, but direct callers and Durable Object retries may only
        // provide env. Resolve it once here so provider helpers never receive
        // an undefined configuration object.
        await ensureUploadConfig(context);

        // 立即创建分块记录，标记为"uploading"状态
        const chunkKey = `chunk_${uploadId}_${chunkIndex.toString().padStart(3, '0')}`;
        const chunkData = await chunk.arrayBuffer();
        const uploadStartTime = Date.now();
        const initialChunkMetadata = {
            uploadId,
            chunkIndex,
            totalChunks,
            originalFileName,
            originalFileType,
            chunkSize: chunkData.byteLength,
            uploadTime: uploadStartTime,
            uploadStartTime: uploadStartTime,
            status: 'uploading',
            uploadChannel,
            timeoutThreshold: uploadStartTime + CHUNK_UPLOAD_TIMEOUT_MS + CHUNK_STATUS_TIMEOUT_GRACE_MS
        };

        // 立即保存分块记录，设置过期时间。
        // Telegram 成功路径只需要 file_id；失败路径由
        // uploadChunkToStorageWithTimeout 使用内存中的 chunkData 回写，
        // 因而跳过成功分片的巨型 KV value 写入。
        const { usingD1 } = checkDatabaseConfig(env);
        const chunkTtlSeconds = getChunkRecordTtlSeconds(url);

        const initialChunkValue = usingD1 || !shouldPersistChunkDataBeforeUpload(uploadChannel)
            ? ''
            : chunkData;
        await db.put(chunkKey, initialChunkValue, {
            metadata: initialChunkMetadata,
            expirationTtl: chunkTtlSeconds
        });

        // manifest 更新为状态记录（非关键路径）：用 waitUntil 后台执行，不阻塞上传主流程。
        if (waitUntil) {
            waitUntil(updateUploadManifestChunk(env, uploadId, chunkIndex, initialChunkMetadata, context));
        } else {
            updateUploadManifestChunk(env, uploadId, chunkIndex, initialChunkMetadata, context).catch(() => {});
        }

        // 始终使用内存中的 chunkData，避免 KV 读取的一致性问题。
        // 同时传入 initialChunkMetadata，让下游失败/超时路径直接用内存快照写回状态，
        // 不必再读 KV（KV 最终一致性下刚写入的记录可能读不到）。
        const uploadOutcome = await uploadChunkToStorageWithTimeout(
            context,
            chunkIndex,
            totalChunks,
            uploadId,
            originalFileName,
            originalFileType,
            uploadChannel,
            chunkData,
            initialChunkMetadata
        );

        if (!uploadOutcome.success) {
            // 数据未落盘时不能返回 success:true —— merge 阶段的 retryFailedChunks
            // 只重试 hasData 的分片，这些分片会被跳过，最终以 CHUNKS_FAILED 收场，
            // 而前端一直以为全部成功。如实返回失败让前端重传该分片
            // （前端对分片请求本就有重试），这是唯一能真正恢复的路径。
            if (!uploadOutcome.dataPersisted) {
                return createServerErrorResponse(env, new Error(uploadOutcome.error || 'Chunk upload failed without persisted retry data'), {
                    pathname: url.pathname,
                });
            }

            return createUploadJsonResponse({
                success: true,
                message: `Chunk ${chunkIndex + 1}/${totalChunks} received; storage upload will be retried during merge`,
                uploadId,
                chunkIndex,
                deferred: true,
                deferredReason: 'Storage upload failed; retry scheduled during merge'
            });
        }

        return createUploadJsonResponse({
            success: true,
            message: `Chunk ${chunkIndex + 1}/${totalChunks} received and being uploaded`,
            uploadId,
            chunkIndex
        });

    } catch (error) {
        if (isRequestBodyTooLargeError(error)) return createRequestBodyTooLargeResponse();
        return createServerErrorResponse(env, error, { pathname: url.pathname });
    }
}

// 处理清理请求
export async function handleCleanupRequest(context, uploadId, totalChunks) {
    const { env } = context;

    try {
        // 强制清理所有相关数据
        const cleanupResult = await forceCleanupUpload(context, uploadId, totalChunks);
        if (cleanupResult.ok === false) return createUploadPolicyResponse(cleanupResult);

        if (cleanupResult?.skipped && cleanupResult.reason === 'MERGE_IN_PROGRESS') {
            return createUploadJsonResponse({
                success: false,
                code: 'MERGE_IN_PROGRESS',
                message: 'Merge is still in progress, cleanup skipped to avoid upload loop',
                uploadId,
                retryAfterMs: 5000,
                mergeLastStatusSummary: cleanupResult.sessionInfo?.mergeLastStatusSummary || {}
            }, 409, { 'Cache-Control': 'no-store' });
        }

        return createUploadJsonResponse({
            success: true,
            message: `Cleanup completed for upload ${uploadId}`,
            uploadId: uploadId,
            cleanedChunks: cleanupResult.cleanedChunks
        }, 200, { 'Cache-Control': 'no-store' });

    } catch (error) {
        return createServerErrorResponse(env, error, { pathname: context.url?.pathname || '/upload' });
    }
}

/* ======= 单个分块上传到不同渠道的存储端 ======= */

// 带超时保护的异步上传分块到存储端
// initialChunkMetadata 由 handleChunkUpload 传入，是刚写入 KV 的最新 metadata 内存快照，
// 用于失败/超时时直接写回状态，避免再读 KV 因最终一致性读不到记录而导致 chunk 卡在 'uploading'。
async function uploadChunkToStorageWithTimeout(context, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType, uploadChannel, chunkData, initialChunkMetadata = null) {
    const { env } = context;
    const db = getDatabase(env);
    const chunkKey = `chunk_${uploadId}_${chunkIndex.toString().padStart(3, '0')}`;

    let timer = null;
    const cleanupTimer = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    try {
        const uploadPromise = uploadChunkToStorage(
            context, chunkIndex, totalChunks, uploadId,
            originalFileName, originalFileType, uploadChannel,
            chunkData, initialChunkMetadata
        );
        // race 未消费 uploadPromise 的 rejection 时，避免 unhandled rejection
        uploadPromise.catch(() => {});

        let uploadResult;
        if (uploadChannel === 'telegram') {
            // Telegram sendDocument has no idempotency key. If a local timeout
            // wins this race, Telegram may still accept the file while we lose
            // its file_id and later upload a duplicate. Wait for it to settle.
            //
            // 但「无限等待」本身是更糟的失败模式：当上游连接挂起、或 429 的
            // retry_after 异常长时，请求会一直挂着直到被 Cloudflare 切断，客户端
            // 只看到 net::ERR_CONNECTION_CLOSED，服务端没有任何可诊断信息。
            // 因此用远大于正常重试窗口的上限兜底：宁可让这一片走「失败 → 重传」，
            // 也不要让整个请求无声挂死。
            const tgTimeoutPromise = new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('Telegram upload timeout')),
                    TELEGRAM_CHUNK_UPLOAD_TIMEOUT_MS,
                );
            });

            try {
                uploadResult = await Promise.race([uploadPromise, tgTimeoutPromise]);
            } finally {
                cleanupTimer();
            }
        } else {
            const timeoutPromise = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Upload timeout')), CHUNK_UPLOAD_TIMEOUT_MS);
            });

            try {
                uploadResult = await Promise.race([uploadPromise, timeoutPromise]);
            } finally {
                cleanupTimer();
            }
        }

        if (!uploadResult || !uploadResult.success) {
            throw new Error(uploadResult?.error || 'Chunk upload failed');
        }

        return { success: true };

    } catch (error) {
        cleanupTimer();
        console.error(`Chunk ${chunkIndex} upload failed or timed out:`, error);

        // 失败时优先用内存中的 chunkData 和已知 metadata 写回，
        // 不再读 KV：KV 最终一致性下刚写入的记录可能读不到，
        // 会导致无法更新为 timeout/failed，chunk 卡在 'uploading' → merge 报错。
        // dataPersisted 表示「原始分片数据是否已落到存储」，它决定 merge 阶段能否补偿：
        // retryFailedChunks 只重试 hasData 的分片。若为 false，服务端已无数据可重放，
        // 只能让客户端重传（见 handleChunkUpload 的失败分支）。
        let dataPersisted = false;
        try {
            // 两种超时都要识别：通用分支抛 'Upload timeout'，
            // Telegram 分支抛 'Telegram upload timeout'。漏掉后者会让超时分片
            // 被标记为普通 'failed'，丢失 isTimeout 语义（影响排查与后续判定）。
            const isTimeout = /timeout/i.test(String(error.message || ''));
            const baseMetadata = initialChunkMetadata || {};
            const errorMetadata = {
                ...baseMetadata,
                status: isTimeout ? 'timeout' : 'failed',
                error: error.message,
                failedTime: Date.now(),
                isTimeout: isTimeout
            };

            const { usingD1 } = checkDatabaseConfig(env);
            const fallbackChunkValue = usingD1 ? '' : (chunkData || '');

            await db.put(chunkKey, fallbackChunkValue, {
                metadata: errorMetadata,
                expirationTtl: getChunkRecordTtlSeconds(context)
            });
            dataPersisted = Boolean(fallbackChunkValue && fallbackChunkValue.byteLength > 0);
            await updateUploadManifestChunk(env, uploadId, chunkIndex, {
                ...errorMetadata,
                hasData: dataPersisted
            }, context);
        } catch (metaError) {
            console.error('Failed to save timeout/error metadata:', metaError);
            dataPersisted = false;
        }

        return { success: false, error: error.message, dataPersisted };
    }
}

// 异步上传分块到存储端，失败自动重试
// initialChunkMetadata 由 handleChunkUpload 传入，避免 chunkData 已在内存时还要读 KV 获取 metadata，
// 既省一次 I/O，又规避 KV 最终一致性导致 metadata 读不到的问题。
async function uploadChunkToStorage(context, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType, uploadChannel, chunkData, initialChunkMetadata = null) {
    const { env } = context;
    const db = getDatabase(env);

    const chunkKey = `chunk_${uploadId}_${chunkIndex.toString().padStart(3, '0')}`;

    // Telegram already has API-aware retries in uploadChunkToTelegramWithRetry.
    // Avoid multiplying one chunk into 3 x 3 sendDocument requests.
    const maxStorageRetries = uploadChannel === 'telegram' ? 1 : 3;

    // chunkMetadata 提到 try 外声明，确保 catch 块也能访问（异常路径写回状态时复用）
    let chunkMetadata = null;

    try {

        if (chunkData !== undefined) {
            // chunkData 已在内存中：优先用传入的 metadata，缺失时才降级读 KV。
            // handleChunkUpload 路径会传入 initialChunkMetadata，避免读 KV 的一致性问题。
            chunkMetadata = initialChunkMetadata
                || (await (async () => {
                    const chunkRecord = await db.getWithMetadata(chunkKey);
                    return (chunkRecord && chunkRecord.metadata) ? chunkRecord.metadata : {};
                })());
        } else {
            // retryFailedChunks 路径：chunkData 未传入，从 KV 读分块数据和 metadata
            const chunkRecord = await db.getWithMetadata(chunkKey, { type: 'arrayBuffer' });
            if (!chunkRecord || !chunkRecord.value) {
                console.error(`Chunk ${chunkIndex} data not found in database`);
                return {
                    success: false,
                    error: 'Chunk data not found in database'
                };
            }

            chunkData = chunkRecord.value;
            chunkMetadata = chunkRecord.metadata || {};
        }

        for (let retry = 0; retry < maxStorageRetries; retry++) {
            if (retry > 0) {
                const delay = Math.min(300 * Math.pow(2, retry - 1), 2000);
                console.log(`Chunk ${chunkIndex} retry ${retry}/${maxStorageRetries}, waiting ${delay}ms...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }

            // 根据渠道上传分块
            let uploadResult = null;

            try {
                if (uploadChannel === 'cfr2') {
                    uploadResult = await uploadSingleChunkToR2Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
                } else if (uploadChannel === 's3') {
                    uploadResult = await uploadSingleChunkToS3Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
                } else if (uploadChannel === 'telegram') {
                    uploadResult = await uploadSingleChunkToTelegram(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
                } else if (uploadChannel === 'discord') {
                    uploadResult = await uploadSingleChunkToDiscord(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
                }
            } catch (uploadError) {
                console.warn(`Chunk ${chunkIndex} attempt ${retry + 1} threw error: ${uploadError.message}`);
                uploadResult = { success: false, error: uploadError.message };
            }

            if (uploadResult && uploadResult.success) {
                // 上传成功，更新状态并保存上传信息
                const updatedMetadata = {
                    ...chunkMetadata,
                    status: 'completed',
                    uploadResult: uploadResult,
                    retryCount: retry,
                    completedTime: Date.now()
                };

                // 只保存metadata，不保存原始数据，设置过期时间
                await db.put(chunkKey, '', {
                    metadata: updatedMetadata,
                    expirationTtl: getChunkRecordTtlSeconds(context)                });
                await updateUploadManifestChunk(env, uploadId, chunkIndex, {
                    ...updatedMetadata,
                    hasData: false
                }, context);

                console.log(`Chunk ${chunkIndex} uploaded successfully to ${uploadChannel}${retry > 0 ? ` (after ${retry} retries)` : ''}`);

                return {
                    success: true,
                    uploadResult
                };
            } else if (retry === maxStorageRetries - 1) {
                // 最后一次上传失败，标记为失败状态并保留原始数据以便重试
                const failedMetadata = {
                    ...chunkMetadata,
                    status: 'failed',
                    error: uploadResult ? uploadResult.error : 'Unknown error',
                    retryCount: retry + 1,
                    failedTime: Date.now()
                };

                // 保留原始数据以便重试，设置过期时间（D1模式下不保存二进制数据，避免SQLITE_TOOBIG）
                const { usingD1: failPathUsingD1 } = checkDatabaseConfig(env);
                await db.put(chunkKey, failPathUsingD1 ? '' : chunkData, {
                    metadata: failedMetadata,
                    expirationTtl: getChunkRecordTtlSeconds(context)                });
                await updateUploadManifestChunk(env, uploadId, chunkIndex, {
                    ...failedMetadata,
                    hasData: !failPathUsingD1 && Boolean(chunkData && chunkData.byteLength > 0)
                }, context);

                console.warn(`Chunk ${chunkIndex} upload failed after ${maxStorageRetries} attempts: ${failedMetadata.error}`);

                return {
                    success: false,
                    error: failedMetadata.error || 'Unknown error'
                };
            }

            console.warn(`Chunk ${chunkIndex} attempt ${retry + 1} failed: ${uploadResult?.error || 'Unknown error'}`);
        }

        return {
            success: false,
            error: `Chunk ${chunkIndex} upload exhausted retries`
        };

    } catch (error) {
        console.error(`Error uploading chunk ${chunkIndex}:`, error);

        // 发生异常时，优先用内存中的 chunkData 和已知 metadata 写回，不依赖 KV 读取。
        // 读 KV 在最终一致性下可能拿不到刚写入的记录，会导致状态无法更新、chunk 卡住。
        try {
            const errorMetadata = {
                ...(initialChunkMetadata || chunkMetadata || {}),
                status: 'failed',
                error: error.message,
                failedTime: Date.now(),
                retryCount: 0
            };

            const { usingD1 } = checkDatabaseConfig(env);
            const fallbackChunkValue = usingD1 ? '' : (chunkData || '');

            await db.put(chunkKey, fallbackChunkValue, {
                metadata: errorMetadata,
                expirationTtl: getChunkRecordTtlSeconds(context)                });
            await updateUploadManifestChunk(env, uploadId, chunkIndex, {
                ...errorMetadata,
                hasData: Boolean(fallbackChunkValue && fallbackChunkValue.byteLength > 0)
            }, context);
        } catch (metaError) {
            console.error('Failed to save error metadata:', metaError);
        }

        return {
            success: false,
            error: error.message
        };
    }
}

// 上传单个分块到R2 (Multipart Upload)
async function uploadSingleChunkToR2Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        const uploadConfig = await ensureUploadConfig(context);
        const r2Settings = uploadConfig.cfr2 || {};
        if (!r2Settings.channels || r2Settings.channels.length === 0) {
            return { success: false, error: 'No R2 channel provided' };
        }

        const R2DataBase = env.img_r2;
        const multipartKey = `multipart_${uploadId}`;

        let multipartInfoData = await db.get(multipartKey);

        // Initialization writes can be briefly invisible on eventually
        // consistent KV. Give the eagerly-created record a short window to
        // appear before falling back to the legacy lazy path; otherwise a
        // fast chunk-0 request could create a second remote multipart upload.
        if (!multipartInfoData && chunkIndex === 0) {
            let visibilityDelay = 50;
            for (let attempt = 0; attempt < 4 && !multipartInfoData; attempt++) {
                await new Promise(resolve => setTimeout(resolve, visibilityDelay));
                multipartInfoData = await db.get(multipartKey);
                visibilityDelay *= 2;
            }
        }

        // Eager initialization normally creates this record before the first
        // chunk arrives. Keep a lazy fallback for legacy sessions created by
        // older versions, but never create a second multipart when state is
        // already present.
        if (!multipartInfoData && chunkIndex === 0) {
            const finalFileId = await buildUniqueFileId(context, originalFileName, originalFileType);
            const multipartUpload = await R2DataBase.createMultipartUpload(finalFileId, {
                httpMetadata: { contentType: resolveContentType(originalFileName, originalFileType) },
            });
            const multipartInfo = {
                backend: 'cfr2',
                uploadId: multipartUpload.uploadId,
                key: finalFileId,
                status: 'initialized',
                createdAt: Date.now()
            };

            await db.put(multipartKey, JSON.stringify(multipartInfo), {
                expirationTtl: getChunkRecordTtlSeconds(context)
            });
            multipartInfoData = JSON.stringify(multipartInfo);
            console.log(`R2 multipart upload initialized for ${finalFileId}`);
        }

        if (!multipartInfoData) {
            let retryCount = 0;
            const maxRetries = 60;
            // 指数退避轮询：200ms 起步，每次 ×1.5，上限 1000ms
            let pollInterval = 200;

            while (!multipartInfoData && retryCount < maxRetries) {
                await new Promise(resolve => setTimeout(resolve, pollInterval));
                multipartInfoData = await db.get(multipartKey);
                retryCount++;
                pollInterval = Math.min(pollInterval * 1.5, 1000);
                if (retryCount % 10 === 0) {
                    console.log(`R2 chunk ${chunkIndex} waiting for multipart initialization... (${retryCount}/${maxRetries})`);
                }
            }
        }

        if (!multipartInfoData) {
            return { success: false, error: 'Multipart upload not initialized after waiting 30 seconds' };
        }

        const multipartInfo = JSON.parse(multipartInfoData);
        const finalFileId = multipartInfo.key;
        if (!finalFileId || !multipartInfo.uploadId) {
            return { success: false, error: 'Invalid multipart upload metadata' };
        }

        console.log(`R2 chunk ${chunkIndex} found multipart info for ${finalFileId}`);

        const multipartUpload = R2DataBase.resumeMultipartUpload(finalFileId, multipartInfo.uploadId);
        const uploadedPart = await multipartUpload.uploadPart(chunkIndex + 1, chunkData);

        if (!uploadedPart || !uploadedPart.etag) {
            throw new Error(`Failed to upload part ${chunkIndex + 1} to R2`);
        }

        return {
            success: true,
            partNumber: chunkIndex + 1,
            etag: uploadedPart.etag,
            size: chunkData.byteLength,
            uploadTime: Date.now(),
            multipartUploadId: multipartInfo.uploadId,
            key: finalFileId
        };

    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
}

// 上传单个分块到S3 (Multipart Upload)
async function uploadSingleChunkToS3Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { env, uploadConfig, specifiedChannelName } = context;
    const db = getDatabase(env);

    try {
        const s3Settings = uploadConfig.s3;
        const s3Channels = s3Settings.channels;
        
        // 优先使用指定的渠道名称
        let s3Channel;
        if (specifiedChannelName) {
            s3Channel = s3Channels.find(ch => ch.name === specifiedChannelName);
        }
        if (!s3Channel) {
            s3Channel = selectConsistentChannel(s3Channels, uploadId, s3Settings.loadBalance.enabled);
        }

        if (!s3Channel) {
            return { success: false, error: 'No S3 channel provided' };
        }

        console.log(`Uploading S3 chunk ${chunkIndex} for uploadId: ${uploadId}, selected channel: ${s3Channel.name || 'default'}`);

        const { endpoint, pathStyle, accessKeyId, secretAccessKey, bucketName, region } = s3Channel;

        const s3Client = new S3Client({
            region: region || "auto",
            endpoint,
            credentials: { accessKeyId, secretAccessKey },
            forcePathStyle: pathStyle
        });

        const multipartKey = `multipart_${uploadId}`;


        let finalFileId;

        // 如果是第一个分块，生成并保存 finalFileId
        if (chunkIndex === 0) {
            finalFileId = await buildUniqueFileId(context, originalFileName, originalFileType);

            const createResponse = await s3Client.send(new CreateMultipartUploadCommand({
                Bucket: bucketName,
                Key: finalFileId,
                ContentType: originalFileType || 'application/octet-stream'
            }));

            const multipartInfo = {
                uploadId: createResponse.UploadId,
                key: finalFileId,
                status: 'initialized',
                createdAt: Date.now()
            };

            await db.put(multipartKey, JSON.stringify(multipartInfo), {
                expirationTtl: getChunkRecordTtlSeconds(context)
            });
            
            console.log(`S3 multipart upload initialized for ${finalFileId}`);
        } else {
            let multipartInfoData = null;
            let retryCount = 0;
            const maxRetries = 60;
            // 指数退避轮询：200ms 起步，每次 ×1.5，上限 1000ms
            let pollInterval = 200;

            while (!multipartInfoData && retryCount < maxRetries) {
                multipartInfoData = await db.get(multipartKey);
                if (!multipartInfoData) {
                    await new Promise(resolve => setTimeout(resolve, pollInterval));
                    retryCount++;
                    pollInterval = Math.min(pollInterval * 1.5, 1000);
                    if (retryCount % 10 === 0) {
                        console.log(`S3 chunk ${chunkIndex} waiting for multipart initialization... (${retryCount}/${maxRetries})`);
                    }
                }
            }

            if (!multipartInfoData) {
                return { success: false, error: 'Multipart upload not initialized after waiting 30 seconds' };
            }

            const multipartInfo = JSON.parse(multipartInfoData);
            finalFileId = multipartInfo.key;
            
            console.log(`S3 chunk ${chunkIndex} found multipart info for ${finalFileId}`);

            const uploadResponse = await s3Client.send(new UploadPartCommand({
                Bucket: bucketName,
                Key: finalFileId,
                PartNumber: chunkIndex + 1,
                UploadId: multipartInfo.uploadId,
                Body: new Uint8Array(chunkData)
            }));

            if (!uploadResponse || !uploadResponse.ETag) {
                throw new Error(`Failed to upload part ${chunkIndex + 1} to S3`);
            }

            return {
                success: true,
                partNumber: chunkIndex + 1,
                etag: uploadResponse.ETag,
                size: chunkData.byteLength,
                uploadTime: Date.now(),
                s3Channel: s3Channel.name,
                multipartUploadId: multipartInfo.uploadId,
                key: finalFileId
            };
        }

        const multipartInfoData = await db.get(multipartKey);
        if (!multipartInfoData) {
            return { success: false, error: 'Multipart upload not initialized' };
        }

        const multipartInfo = JSON.parse(multipartInfoData);

        const uploadResponse = await s3Client.send(new UploadPartCommand({
            Bucket: bucketName,
            Key: finalFileId,
            PartNumber: chunkIndex + 1,
            UploadId: multipartInfo.uploadId,
            Body: new Uint8Array(chunkData)
        }));

        if (!uploadResponse || !uploadResponse.ETag) {
            throw new Error(`Failed to upload part ${chunkIndex + 1} to S3`);
        }

        return {
            success: true,
            partNumber: chunkIndex + 1,
            etag: uploadResponse.ETag,
            size: chunkData.byteLength,
            uploadTime: Date.now(),
            s3Channel: s3Channel.name,
            multipartUploadId: multipartInfo.uploadId,
            key: finalFileId
        };

    } catch (error) {
        console.error(`S3 chunk upload error (chunk ${chunkIndex}):`, error.message, error.name, error.$metadata);
        return {
            success: false,
            error: error.message
        };
    }
}

// 上传单个分块到Telegram
export function selectTelegramChunkChannel(context, uploadId, chunkIndex, fallbackChannel = null) {
    const { uploadConfig = {}, specifiedChannelName } = context || {};
    const tgSettings = uploadConfig.telegram || {};
    const tgChannels = tgSettings.channels || [];

    if (tgChannels.length === 0) {
        return null;
    }

    if (specifiedChannelName) {
        return tgChannels.find(ch => ch.name === specifiedChannelName) || null;
    }

    if (!tgSettings.loadBalance?.enabled || tgChannels.length === 1) {
        return fallbackChannel || tgChannels[0];
    }

    // 分片按序号轮询分散到 bot 池。
    //
    // 为什么要分散：Telegram 对同一 chat 的消息速率约 1 条/秒。若同一文件的所有
    // 分片固定使用一个 bot（历史行为），并发上传必然触发 429 —— 并发在此不产生
    // 任何吞吐收益，只制造限流与重试。分散后每个 bot 独立限速，总吞吐随 bot 数提升。
    //
    // 为什么可以分散：file_id 是 bot-scoped，因此每片必须记录自己所用 bot 的 token。
    // 读取端（functions/file/[[path]].js 的 handleTelegramChunkedFile）与合并端
    // （functions/upload/chunkMerge.js）均已按 chunk.tgBotToken 逐片取回，链路完整。
    //
    // 轮询而非哈希：chunkIndex 连续且已知，取模分布最均匀；哈希在分片数较少时可能倾斜。
    const index = Number.isInteger(chunkIndex) && chunkIndex >= 0 ? chunkIndex : 0;
    return tgChannels[index % tgChannels.length];
}

async function uploadSingleChunkToTelegram(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { uploadConfig } = context;

    try {
        const tgChannel = selectTelegramChunkChannel(context, uploadId, chunkIndex);

        if (!tgChannel) {
            return { success: false, error: 'No Telegram channel provided' };
        }

        console.log(`Uploading Telegram chunk ${chunkIndex} for uploadId: ${uploadId}, selected channel: ${tgChannel.name || 'default'}`);

        const tgBotToken = tgChannel.botToken;
        const tgChatId = tgChannel.chatId;
        const tgProxyUrl = tgChannel.proxyUrl || '';

        // 创建分块文件名
        const chunkFileName = `${originalFileName}.part${chunkIndex.toString().padStart(3, '0')}`;
        const chunkBlob = new Blob([chunkData], { type: 'application/octet-stream' });

        // 上传分块到Telegram（支持代理域名）
        const chunkUploadResult = await uploadChunkToTelegramWithRetry(
            tgBotToken,
            tgChatId,
            tgProxyUrl,
            chunkBlob,
            chunkFileName,
            chunkIndex,
            totalChunks, // 传入正确的totalChunks
            3
        );

        if (!chunkUploadResult.success) {
            return {
                success: false,
                error: chunkUploadResult.error || 'Failed to upload chunk to Telegram'
            };
        }

        const chunkInfo = chunkUploadResult.fileInfo;
        const uploadedSize = Number(chunkInfo?.file_size);

        if (!chunkInfo?.file_id || !Number.isFinite(uploadedSize) || uploadedSize <= 0) {
            return {
                success: false,
                error: 'Telegram returned invalid chunk file info'
            };
        }

        return {
            success: true,
            fileId: chunkInfo.file_id,
            size: uploadedSize,
            fileName: chunkFileName,
            uploadTime: Date.now(),
            tgChannel: tgChannel.name,
            tgBotToken,
            tgChatId,
            tgProxyUrl
        };

    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
}

// 上传单个分块到Discord
async function uploadSingleChunkToDiscord(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { uploadConfig, specifiedChannelName } = context;

    try {
        const discordSettings = uploadConfig.discord;
        const discordChannels = discordSettings.channels;
        
        // 优先使用指定的渠道名称
        let discordChannel;
        if (specifiedChannelName) {
            discordChannel = discordChannels.find(ch => ch.name === specifiedChannelName);
        }
        if (!discordChannel) {
            discordChannel = selectConsistentChannel(discordChannels, uploadId, discordSettings.loadBalance?.enabled);
        }

        if (!discordChannel) {
            return { success: false, error: 'No Discord channel provided' };
        }

        console.log(`Uploading Discord chunk ${chunkIndex} for uploadId: ${uploadId}, selected channel: ${discordChannel.name || 'default'}`);

        const botToken = discordChannel.botToken;
        const channelId = discordChannel.channelId;

        // 创建分块文件名
        const chunkFileName = `${originalFileName}.part${chunkIndex.toString().padStart(3, '0')}`;
        const chunkBlob = new Blob([chunkData], { type: 'application/octet-stream' });

        // 上传分块到Discord（带重试）
        const chunkInfo = await uploadChunkToDiscordWithRetry(
            botToken,
            channelId,
            chunkBlob,
            chunkFileName,
            chunkIndex,
            totalChunks,
            2 // maxRetries
        );

        if (!chunkInfo) {
            return { success: false, error: 'Failed to upload chunk to Discord' };
        }

        return {
            success: true,
            messageId: chunkInfo.message_id,
            // 注意：不存储 attachmentId 和 url，因为它们会在约24小时后过期
            // 读取时会通过 messageId 获取新的 URL
            size: chunkInfo.file_size,
            fileName: chunkFileName,
            uploadTime: Date.now(),
            discordChannel: discordChannel.name
        };

    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
}

// 将每个分块上传至Discord，支持失败重试和 rate limit 处理
async function uploadChunkToDiscordWithRetry(botToken, channelId, chunkBlob, chunkFileName, chunkIndex, totalChunks, maxRetries = 2) {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            const discordAPI = new DiscordAPI(botToken);

            const response = await discordAPI.sendFile(chunkBlob, channelId, chunkFileName);

            if (!response || !response.id) {
                throw new Error('Invalid Discord response');
            }

            const fileInfo = discordAPI.getFileInfo(response);
            if (!fileInfo) {
                throw new Error('Failed to extract file info from response');
            }

            return fileInfo;

        } catch (error) {
            console.warn(`Discord chunk ${chunkIndex} upload attempt ${attempt + 1} failed:`, error.message);

            // 检查是否是 rate limit (429)
            if (error.message && error.message.includes('429')) {
                // 从错误消息中提取 retry_after，或使用默认值
                const retryAfter = 5000; // 默认等待 5 秒
                console.log(`Discord rate limited, waiting ${retryAfter}ms...`);
                await new Promise(resolve => setTimeout(resolve, retryAfter));
                continue; // 不计入重试次数
            }

            if (attempt === maxRetries - 1) {
                return null;
            }

            await new Promise(resolve => setTimeout(resolve, 800 * (attempt + 1)));
        }
    }

    return null;
}

/* ======== 分块合并时与上传相关的工具函数 ======= */

// 重传失败的分块
// 并发重试失败的分块
export async function retryFailedChunks(context, failedChunks, uploadChannel, options = {}) {
    const {
        maxRetries = 5,
        retryTimeout = 90000,
        maxConcurrency = 6,
        batchSize = 10
    } = options;

    if (!failedChunks || failedChunks.length === 0) {
        console.log('No failed chunks to retry');
        return { success: true, results: [] };
    }

    console.log(`Starting concurrent retry for ${failedChunks.length} failed chunks with max concurrency: ${maxConcurrency}`);

    const results = [];
    const chunksToRetry = failedChunks.filter(chunk =>
        chunk.hasData &&
        chunk.status !== 'uploading' &&
        chunk.status !== 'completed'
    );

    // 数据未持久化、又未完成的分片：既无法重放，也不在重试范围内。
    // 必须显式区分出来 —— 否则它们会被「无需重试」的日志掩盖，让调用方以为
    // 一切正常，直到最终完整性校验才以 CHUNKS_INCOMPLETE 这类笼统错误暴露。
    // 这类分片唯一的补救手段是客户端重传（服务端已无原始数据）。
    const unrecoverableChunks = failedChunks.filter(chunk =>
        !chunk.hasData &&
        chunk.status !== 'uploading' &&
        chunk.status !== 'completed'
    );

    if (unrecoverableChunks.length > 0) {
        console.error(
            `[retryFailedChunks] ${unrecoverableChunks.length} chunk(s) have no persisted data and cannot be retried: `
            + unrecoverableChunks.map(c => `#${c.index}(${c.status})`).join(', ')
            + ' — the server has no payload to replay; the client must re-upload these chunks.'
        );
    }

    if (chunksToRetry.length === 0) {
        console.log(`No retryable chunks (retryable=0, unrecoverable=${unrecoverableChunks.length})`);
        return {
            success: true,
            results: [],
            unrecoverable: unrecoverableChunks.map(c => c.index),
        };
    }

    // 分批处理以控制并发
    for (let i = 0; i < chunksToRetry.length; i += batchSize) {
        const batch = chunksToRetry.slice(i, i + batchSize);
        console.log(`Processing batch ${Math.floor(i / batchSize) + 1}: chunks ${batch.map(c => c.index).join(', ')}`);

        // 创建并发控制的重试任务
        const retryTaskFactories = batch.map((chunk) => {
            return () => retrySingleChunk(context, chunk, uploadChannel, maxRetries, retryTimeout);
        });

        // 限制并发数量
        const batchResults = [];
        for (let j = 0; j < retryTaskFactories.length; j += maxConcurrency) {
            const concurrentTaskFactories = retryTaskFactories.slice(j, j + maxConcurrency);
            const concurrentResults = await Promise.allSettled(
                concurrentTaskFactories.map(taskFactory => taskFactory())
            );

            for (const result of concurrentResults) {
                if (result.status === 'fulfilled') {
                    batchResults.push(result.value);
                } else {
                    console.error('Retry task failed:', result.reason);
                    batchResults.push({
                        success: false,
                        chunk: null,
                        error: result.reason?.message || 'Task failed',
                        reason: 'task_error'
                    });
                }
            }
        }

        results.push(...batchResults);

        // 批次间不再固定 sleep 200ms：maxConcurrency 已通过 Promise.allSettled 控制并发，
        // 上一批完成后立即处理下一批，减少大量失败块时的总重试耗时
    }

    const successCount = results.filter(r => r.success).length;
    const failureCount = results.filter(r => !r.success).length;

    console.log(`Retry completed: ${successCount} successful, ${failureCount} failed out of ${results.length} chunks`);

    // 记录失败的分块信息
    const failedResults = results.filter(r => !r.success);
    if (failedResults.length > 0) {
        console.warn('Failed chunks:', failedResults.map(r => ({
            index: r.chunk?.index,
            reason: r.reason,
            error: r.error
        })));
    }

    return {
        success: failureCount === 0,
        results,
        summary: {
            total: results.length,
            successful: successCount,
            failed: failureCount,
            failedChunks: failedResults.map(r => r.chunk?.index).filter(Boolean)
        }
    };
}

// 重试单个失败的分块
async function retrySingleChunk(context, chunk, uploadChannel, maxRetries = 5, retryTimeout = 60000) {
    const { env } = context;
    const db = getDatabase(env);

    let retryCount = 0;
    let lastError = null;

    // 读取分块数据
    const chunkRecord = await db.getWithMetadata(chunk.key, { type: 'arrayBuffer' });
    // D1模式下失败分块不保留二进制数据，此处按数据缺失终止重试
    if (!chunkRecord || !chunkRecord.value || chunkRecord.value.byteLength === 0) {
        console.error(`Chunk ${chunk.index} data missing for retry`);
        return { success: false, chunk, reason: 'data_missing', error: 'Chunk data not found' };
    }

    const chunkData = chunkRecord.value;
    const originalFileName = chunkRecord.metadata?.originalFileName || 'unknown';
    const originalFileType = chunkRecord.metadata?.originalFileType || 'application/octet-stream';
    const uploadId = chunkRecord.metadata?.uploadId;
    const totalChunks = chunkRecord.metadata?.totalChunks || 1;

    // 更新重试状态
    const retryMetadata = {
        ...chunkRecord.metadata,
        status: 'retrying',
    };

    // D1模式下不保存二进制数据，避免SQLITE_TOOBIG
    const { usingD1: retryUsingD1 } = checkDatabaseConfig(env);
    await db.put(chunk.key, retryUsingD1 ? '' : chunkData, {
        metadata: retryMetadata,
        expirationTtl: getChunkRecordTtlSeconds(context)
    });
    await updateUploadManifestChunk(env, uploadId, chunk.index, {
        ...retryMetadata,
        hasData: !retryUsingD1
    }, context);

    while (retryCount < maxRetries) {
        if (retryCount > 0) {
            const delay = Math.min(300 * Math.pow(2, retryCount - 1), 3000);
            console.log(`Chunk ${chunk.index} retry ${retryCount + 1}/${maxRetries}, waiting ${delay}ms...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }

        try {
            // 根据渠道重新上传，添加超时保护
            const retryPromise = (async () => {
                if (uploadChannel === 'cfr2') {
                    return await uploadSingleChunkToR2Multipart(context, chunkData, chunk.index, totalChunks, uploadId, originalFileName, originalFileType);
                } else if (uploadChannel === 's3') {
                    return await uploadSingleChunkToS3Multipart(context, chunkData, chunk.index, totalChunks, uploadId, originalFileName, originalFileType);
                } else if (uploadChannel === 'telegram') {
                    return await uploadSingleChunkToTelegram(context, chunkData, chunk.index, totalChunks, uploadId, originalFileName, originalFileType);
                } else if (uploadChannel === 'discord') {
                    return await uploadSingleChunkToDiscord(context, chunkData, chunk.index, totalChunks, uploadId, originalFileName, originalFileType);
                }
                return null;
            })();
            // 防止 race 未消费 retryPromise 的 rejection 导致 unhandled rejection
            retryPromise.catch(() => {});

            let uploadResult;
            if (uploadChannel === 'telegram') {
                // Do not detach an in-flight sendDocument request and discard a
                // file_id that may arrive after the local retry timeout.
                uploadResult = await retryPromise;
            } else {
                let retryTimer = null;
                const timeoutPromise = new Promise((resolve) => {
                    retryTimer = setTimeout(() => resolve({
                        success: false,
                        error: 'Retry timeout'
                    }), retryTimeout);
                });

                try {
                    uploadResult = await Promise.race([retryPromise, timeoutPromise]);
                } finally {
                    if (retryTimer !== null) clearTimeout(retryTimer);
                }
            }

            if (uploadResult && uploadResult.success) {
                // 更新状态为成功
                const updatedMetadata = {
                    ...chunkRecord.metadata,
                    status: 'completed',
                    uploadResult: uploadResult,
                    retryCount: retryCount + 1,
                    completedTime: Date.now()
                };

                // 删除原始数据，只保留上传结果，设置过期时间
                await db.put(chunk.key, '', {
                    metadata: updatedMetadata,
                    expirationTtl: getChunkRecordTtlSeconds(context)
                });
                await updateUploadManifestChunk(env, uploadId, chunk.index, {
                    ...updatedMetadata,
                    hasData: false
                }, context);

                console.log(`Chunk ${chunk.index} retry successful after ${retryCount + 1} attempts`);
                return { success: true, chunk, retryCount: retryCount + 1 };
            }

            lastError = uploadResult?.error || 'Unknown error';
            console.warn(`Chunk ${chunk.index} retry ${retryCount + 1}/${maxRetries} failed: ${lastError}`);
        } catch (error) {
            lastError = error.message || 'Unknown error';
            const isTimeout = error.message === 'Retry timeout';
            console.warn(`Chunk ${chunk.index} retry ${retryCount + 1}/${maxRetries} ${isTimeout ? 'timed out' : 'threw error'}: ${lastError}`);
        }

        retryCount++;
    }

    // 所有重试耗尽，更新最终失败状态。
    // 直接用内存中的 chunkData 和 chunkRecord.metadata 写回，不再读 KV：
    // retry 循环没有修改过这两者，KV 最终一致性下重读可能拿到空值/旧值。
    try {
        const failedRetryMetadata = {
            ...(chunkRecord.metadata || {}),
            status: 'retry_failed',
            retryCount: retryCount,
            error: lastError,
            failedTime: Date.now()
        };

        const { usingD1: failUsingD1 } = checkDatabaseConfig(env);
        const fallbackValue = failUsingD1 ? '' : (chunkData || '');

        await db.put(chunk.key, fallbackValue, {
            metadata: failedRetryMetadata,
            expirationTtl: getChunkRecordTtlSeconds(context)
        });
        await updateUploadManifestChunk(env, uploadId, chunk.index, {
            ...failedRetryMetadata,
            hasData: Boolean(fallbackValue && fallbackValue.byteLength > 0)
        }, context);
    } catch (metaError) {
        console.error(`Failed to update retry error metadata for chunk ${chunk.index}:`, metaError);
    }

    console.error(`Chunk ${chunk.index} failed after ${maxRetries} retry attempts`);
    return { success: false, chunk, retryCount, error: lastError || 'Max retries exceeded' };
}


// 清理失败的multipart upload
export async function cleanupFailedMultipartUploads(context, uploadId, uploadChannel) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        const multipartKey = `multipart_${uploadId}`;
        const multipartInfoData = await db.get(multipartKey);

        if (!multipartInfoData) {
            return; // 没有multipart upload需要清理
        }

        const multipartInfo = JSON.parse(multipartInfoData);
        if (!multipartInfo || typeof multipartInfo.key !== 'string' || !multipartInfo.key
            || typeof multipartInfo.uploadId !== 'string' || !multipartInfo.uploadId) {
            throw new Error('Invalid stored multipart upload');
        }

        if (uploadChannel === 'cfr2') {
            // 清理R2 multipart upload
            const R2DataBase = env.img_r2;
            const multipartUpload = R2DataBase.resumeMultipartUpload(multipartInfo.key, multipartInfo.uploadId);
            await multipartUpload.abort();

        } else if (uploadChannel === 's3') {
            // 清理S3 multipart upload
            const uploadConfig = await ensureUploadConfig(context);
            const s3Settings = uploadConfig.s3;
            const s3Channels = s3Settings?.channels || [];
            
            // 优先使用指定的渠道名称
            let s3Channel;
            const specifiedChannelName = multipartInfo.channelName || context.specifiedChannelName;
            if (specifiedChannelName) {
                s3Channel = s3Channels.find(ch => ch.name === specifiedChannelName);
            } else {
                s3Channel = selectConsistentChannel(s3Channels, uploadId, s3Settings?.loadBalance?.enabled);
            }

            if (!s3Channel) {
                throw new Error('The multipart upload channel is no longer available');
            } else {
                const { endpoint, pathStyle, accessKeyId, secretAccessKey, bucketName, region } = s3Channel;

                const s3Client = new S3Client({
                    region: region || "auto",
                    endpoint,
                    credentials: { accessKeyId, secretAccessKey },
                    forcePathStyle: pathStyle
                });

                await s3Client.send(new AbortMultipartUploadCommand({
                    Bucket: bucketName,
                    Key: multipartInfo.key,
                    UploadId: multipartInfo.uploadId
                }));
            }
        } else {
            throw new Error('Invalid stored multipart upload channel');
        }

        // 清理multipart info
        await db.delete(multipartKey);
        console.log(`Cleaned up failed multipart upload for ${uploadId}`);

    } catch (error) {
        // A previous abort may have succeeded before deleting the state failed.
        if (error?.name === 'NoSuchUpload' || error?.code === 'NoSuchUpload') {
            await db.delete(`multipart_${uploadId}`);
            return;
        }
        throw error;
    }
}


// 检查分块上传状态
export async function checkChunkUploadStatuses(env, uploadId, totalChunks) {
    const chunkStatuses = [];
    const currentTime = Date.now();

    const db = getDatabase(env);

    // Failed parts may still hold 25 MiB values; twelve reads exceed isolate memory.
    const CHUNK_STATUS_CONCURRENCY = 2;
    for (let offset = 0; offset < totalChunks; offset += CHUNK_STATUS_CONCURRENCY) {
        const indices = [];
        for (let i = offset; i < Math.min(offset + CHUNK_STATUS_CONCURRENCY, totalChunks); i++) {
            indices.push(i);
        }

        const batchResults = await Promise.all(indices.map(async (i) => {
            const chunkKey = `chunk_${uploadId}_${i.toString().padStart(3, '0')}`;
            try {
                const chunkRecord = await db.getWithMetadata(chunkKey, { type: 'arrayBuffer' });
                if (chunkRecord && chunkRecord.metadata) {
                    let status = chunkRecord.metadata.status || 'unknown';

                    // 如果 chunk 已有 uploadResult（上传到 TG/R2/S3 成功的产物），
                    // 无论 status 字段是什么，都视为 'completed'。
                    // 这修复了 KV 最终一致性导致 status 回退为 'uploading'，
                    // 进而被超时检查标记为 'timeout' → 终态失败 → 合并 500 的问题。
                    if (chunkRecord.metadata.uploadResult && chunkRecord.metadata.uploadResult.success) {
                        status = 'completed';
                    } else if (status === 'uploading' && chunkRecord.metadata.timeoutThreshold && currentTime > chunkRecord.metadata.timeoutThreshold) {
                        status = 'timeout';

                        const timeoutMetadata = {
                            ...chunkRecord.metadata,
                            status: 'timeout',
                            error: 'Upload timeout detected',
                            timeoutDetectedTime: currentTime
                        };

                        // D1模式下不保存二进制数据，避免SQLITE_TOOBIG
                        const { usingD1 } = checkDatabaseConfig(env);
                        await db.put(chunkKey, usingD1 ? '' : chunkRecord.value, {
                            metadata: timeoutMetadata,
                            expirationTtl: getChunkRecordTtlSeconds(uploadId)
                        }).catch(err => console.warn(`Failed to update timeout status for chunk ${i}:`, err));
                        await updateUploadManifestChunk(env, uploadId, i, {
                            ...timeoutMetadata,
                            hasData: !usingD1 && Boolean(chunkRecord.value && chunkRecord.value.byteLength > 0)
                        }).catch(err => console.warn(`Failed to update timeout manifest for chunk ${i}:`, err));
                    }

                    const hasData = status === 'completed'
                        ? false
                        : Boolean(chunkRecord.value && chunkRecord.value.byteLength > 0);

                    return {
                        index: i,
                        key: chunkKey,
                        status: status,
                        uploadResult: chunkRecord.metadata.uploadResult,
                        error: chunkRecord.metadata.error,
                        hasData: hasData,
                        chunkSize: chunkRecord.metadata.chunkSize,
                        uploadTime: chunkRecord.metadata.uploadTime,
                        uploadStartTime: chunkRecord.metadata.uploadStartTime,
                        timeoutThreshold: chunkRecord.metadata.timeoutThreshold,
                        uploadChannel: chunkRecord.metadata.uploadChannel,
                        isTimeout: status === 'timeout'
                    };
                }

                return {
                    index: i,
                    key: chunkKey,
                    status: 'missing',
                    hasData: false
                };
            } catch (error) {
                return {
                    index: i,
                    key: chunkKey,
                    status: 'error',
                    error: error.message,
                    hasData: false
                };
            }
        }));

        chunkStatuses.push(...batchResults);
    }

    chunkStatuses.sort((a, b) => a.index - b.index);
    return chunkStatuses;
}

export async function getChunkUploadStatusesWithManifest(env, uploadId, totalChunks) {
    const recordStatuses = await checkChunkUploadStatuses(env, uploadId, totalChunks);
    const manifest = await getUploadManifest(env, uploadId);
    const manifestChunks = manifest?.chunks || {};

    const mergedStatuses = recordStatuses.map((recordStatus) => {
        const manifestChunk = manifestChunks[String(recordStatus.index)];
        if (!manifestChunk) {
            return recordStatus;
        }

        // 如果 record 或 manifest 中任一已有 uploadResult.success，
        // 说明分块已成功上传到存储端，直接视为 'completed'。
        // 这修复了 KV 最终一致性导致 status 回退的问题。
        const recordHasSuccess = Boolean(recordStatus.uploadResult && recordStatus.uploadResult.success);
        const manifestHasSuccess = Boolean(manifestChunk.uploadResult && manifestChunk.uploadResult.success);
        if (recordHasSuccess || manifestHasSuccess) {
            return {
                ...recordStatus,
                ...manifestChunk,
                key: recordStatus.key,
                index: recordStatus.index,
                status: 'completed',
                uploadResult: recordStatus.uploadResult || manifestChunk.uploadResult,
                error: null,
                hasData: false,
                isTimeout: false
            };
        }

        const manifestStatus = manifestChunk.status || recordStatus.status;
        // chunk record 是按分片独立写入的（无并发覆盖问题），比 manifest 更可靠。
        // 当 record 已是 'completed'（终态）时，不应被 manifest 中过时的非 'completed'
        // 状态覆盖——后者可能因 waitUntil 延迟写入或 manifest 并发读写丢失而被回退为 'uploading'。
        const recordCompleted = recordStatus.status === 'completed';
        const shouldPreferManifest = manifestStatus === 'completed'
            || ['missing', 'error', 'unknown'].includes(recordStatus.status)
            || (!recordCompleted && Number(manifestChunk.updatedAt || 0) >= Number(recordStatus.uploadTime || recordStatus.uploadStartTime || 0));

        if (!shouldPreferManifest) {
            return recordStatus;
        }

        return {
            ...recordStatus,
            ...manifestChunk,
            key: recordStatus.key,
            index: recordStatus.index,
            status: manifestStatus,
            uploadResult: manifestChunk.uploadResult || recordStatus.uploadResult,
            error: manifestChunk.error || recordStatus.error,
            hasData: manifestStatus === 'completed' ? false : Boolean(manifestChunk.hasData || recordStatus.hasData),
            isTimeout: manifestStatus === 'timeout'
        };
    });

    mergedStatuses.sort((a, b) => a.index - b.index);
    return mergedStatuses;
}


async function isCleanupBlockedByActiveMerge(env, uploadId) {
    try {
        const db = getDatabase(env);
        const sessionKey = `upload_session_${uploadId}`;
        const sessionData = await db.get(sessionKey);

        if (!sessionData) {
            return { blocked: false, sessionInfo: null };
        }

        const sessionInfo = JSON.parse(sessionData);
        return {
            blocked: isCleanupProtectedByMerge(sessionInfo, Date.now()),
            sessionInfo
        };
    } catch (error) {
        console.warn(`Failed to inspect merge cleanup guard for ${uploadId}:`, error);
        return { blocked: false, sessionInfo: null };
    }
}


// 清理临时分块数据
export async function cleanupChunkData(env, uploadId, totalChunks, options = {}) {
    const { ignoreMergeProtection = false } = options;

    try {
        if (!ignoreMergeProtection) {
            const { blocked } = await isCleanupBlockedByActiveMerge(env, uploadId);
            if (blocked) {
                console.log(`Skip cleanupChunkData for ${uploadId}: merge is still in progress`);
                return {
                    skipped: true,
                    reason: 'MERGE_IN_PROGRESS'
                };
            }
        }

        const db = getDatabase(env);

        for (let i = 0; i < totalChunks; i++) {
            const chunkKey = `chunk_${uploadId}_${i.toString().padStart(3, '0')}`;

            // 删除数据库中的分块记录
            await db.delete(chunkKey);
        }

        // 清理multipart info（如果存在）
        const multipartKey = `multipart_${uploadId}`;
        await db.delete(multipartKey);
        await db.delete(getUploadManifestKey(uploadId));

        return {
            skipped: false
        };

    } catch (cleanupError) {
        console.warn('Failed to cleanup chunk data:', cleanupError);
        return {
            skipped: false,
            error: cleanupError.message
        };
    }
}

// 清理上传会话
export async function cleanupUploadSession(env, uploadId) {
    try {
        const db = getDatabase(env);

        const sessionKey = `upload_session_${uploadId}`;
        await db.delete(sessionKey);
        await db.delete(getUploadManifestKey(uploadId));
        console.log(`Cleaned up upload session for ${uploadId}`);
    } catch (cleanupError) {
        console.warn('Failed to cleanup upload session:', cleanupError);
    }
}

function validateCleanupParameters(uploadId, totalChunks) {
    if (typeof uploadId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uploadId)) {
        return { ok: false, status: 400, code: 'INVALID_UPLOAD_ID', message: 'A valid uploadId is required' };
    }
    if (totalChunks === undefined || totalChunks === null) return { ok: true };
    const count = typeof totalChunks === 'number' || (typeof totalChunks === 'string' && /^\d+$/.test(totalChunks))
        ? Number(totalChunks) : NaN;
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_MULTIPART_CHUNKS) {
        return { ok: false, status: 400, code: 'INVALID_TOTAL_CHUNKS', message: 'Invalid cleanup chunk count' };
    }
    // Older clients send zero when the count is unknown. Never use it as a deletion bound.
    return { ok: true, requestedChunks: count || undefined };
}

async function deleteStoredChunkRecords(db, uploadId, totalChunks) {
    for (let offset = 0; offset < totalChunks; offset += CLEANUP_DELETE_CONCURRENCY) {
        const pending = [];
        for (let i = offset; i < Math.min(offset + CLEANUP_DELETE_CONCURRENCY, totalChunks); i++) {
            pending.push(Promise.resolve().then(() => db.delete(`chunk_${uploadId}_${i.toString().padStart(3, '0')}`)));
        }
        const results = await Promise.allSettled(pending);
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
    }
}

// Caller metadata can only validate a cleanup, never determine its workload.
export async function forceCleanupUpload(context, uploadId, totalChunks, options = {}) {
    const parameters = validateCleanupParameters(uploadId, totalChunks);
    if (!parameters.ok) return parameters;
    const { env } = context;
    const db = getDatabase(env);
    const { ignoreMergeProtection = false } = options;

    const sessionKey = `upload_session_${uploadId}`;
    const sessionRecord = await db.get(sessionKey);
    if (!sessionRecord) return { skipped: false, cleanedChunks: 0 };
    const sessionInfo = JSON.parse(sessionRecord);
    const layout = validateChunkInitialization(sessionInfo);
    if (!sessionInfo || Array.isArray(sessionInfo) || sessionInfo.uploadId !== uploadId || !layout.ok
        || !CLEANUP_SESSION_STATUSES.has(sessionInfo.status)) {
        throw new Error('Invalid stored upload session');
    }
    for (const field of ['mergeLeaseUntil', 'mergeHeartbeatAt', 'mergeResumeAfter', 'lastUpdatedAt', 'updatedAt', 'mergeStartedAt']) {
        const value = sessionInfo[field];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
            throw new Error('Invalid stored upload merge timing');
        }
    }
    if ((sessionInfo.status === 'merging' && !getEffectiveMergeLeaseUntil(sessionInfo))
        || (sessionInfo.status === 'waiting_chunks' && !sessionInfo.mergeResumeAfter)) {
        throw new Error('Missing stored upload merge timing');
    }
    if (parameters.requestedChunks !== undefined && parameters.requestedChunks !== layout.totalChunks) {
        return {
            ok: false, status: 400, code: 'SESSION_PARAMETERS_MISMATCH',
            message: 'Cleanup chunk count does not match the upload session',
        };
    }
    if (!ignoreMergeProtection && isCleanupProtectedByMerge(sessionInfo, Date.now())) {
        return { skipped: true, reason: 'MERGE_IN_PROGRESS', sessionInfo };
    }

    // Keep successful sessions/receipts for idempotent merge retries, and never abort a finalized upload.
    const merged = sessionInfo.status === 'merge_success';
    if (!merged) {
        await cleanupFailedMultipartUploads({
            ...context, specifiedChannelName: sessionInfo.channelName || context.specifiedChannelName,
        }, uploadId, normalizeUploadChannel(sessionInfo.uploadChannel || 'telegram'));
    }
    await deleteStoredChunkRecords(db, uploadId, layout.totalChunks);
    if (merged) await db.delete(`multipart_${uploadId}`);
    await db.delete(getUploadManifestKey(uploadId));
    // Delete the session last so failed cleanup remains discoverable and retryable.
    if (!merged) await db.delete(sessionKey);
    return { skipped: false, cleanedChunks: layout.totalChunks };
}

/* ======= 单个大文件大文件分块上传到Telegram ======= */
function isTelegramMessageAlreadyGone(error) {
    const description = String(error?.description || error?.message || '').toLowerCase();
    return Number(error?.status) === 400 && description.includes('message to delete not found');
}

function normalizePositiveInteger(value, fallback, maximum) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) return fallback;
    return Math.min(number, maximum);
}

/**
 * Remove accepted Telegram chunk messages in reverse acceptance order. This
 * cleanup runs only on a failed upload and has both per-message and total-call
 * budgets so a large file cannot turn one failed request into an unbounded
 * burst of Telegram API calls.
 */
export async function deleteTelegramChunkMessages(receipts = [], options = {}) {
    const maxAttempts = normalizePositiveInteger(
        options.maxAttempts,
        TELEGRAM_CHUNK_CLEANUP_MAX_ATTEMPTS,
        5,
    );
    const maxCalls = normalizePositiveInteger(
        options.maxCalls,
        TELEGRAM_CHUNK_CLEANUP_MAX_CALLS,
        20,
    );
    const deleteMessage = options.deleteMessage || (async receipt => {
        const telegramAPI = new TelegramAPI(receipt.tgBotToken, receipt.tgProxyUrl || '');
        return telegramAPI.deleteMessage(receipt.tgChatId, receipt.messageId);
    });

    const removed = [];
    const failed = [];
    let unattempted = [];
    let deleteCalls = 0;

    for (let position = receipts.length - 1; position >= 0; position -= 1) {
        const receipt = receipts[position] || {};
        const chunkIndex = Number.isSafeInteger(receipt.chunkIndex) ? receipt.chunkIndex : null;

        if (receipt.messageId === null || receipt.messageId === undefined || receipt.messageId === '') {
            failed.push({
                chunkIndex,
                messageId: receipt.messageId ?? null,
                attempts: 0,
                status: null,
                error: 'Telegram did not return a message id',
            });
            continue;
        }

        if (deleteCalls >= maxCalls) {
            unattempted = receipts.slice(0, position + 1).map(item => ({
                chunkIndex: Number.isSafeInteger(item?.chunkIndex) ? item.chunkIndex : null,
                messageId: item?.messageId ?? null,
            }));
            break;
        }

        let lastError = null;
        let attempts = 0;
        let removedSuccessfully = false;

        while (attempts < maxAttempts && deleteCalls < maxCalls) {
            attempts += 1;
            deleteCalls += 1;
            try {
                await deleteMessage(receipt);
                removedSuccessfully = true;
                break;
            } catch (error) {
                lastError = error;
                if (isTelegramMessageAlreadyGone(error)) {
                    removedSuccessfully = true;
                    break;
                }
                if (!isTelegramRetryableError(error)) {
                    break;
                }
            }
        }

        if (removedSuccessfully) {
            removed.push({ chunkIndex, messageId: receipt.messageId });
        } else {
            failed.push({
                chunkIndex,
                messageId: receipt.messageId,
                attempts,
                status: Number(lastError?.status) || null,
                error: lastError?.description || lastError?.message || 'Telegram message deletion failed',
            });
        }
    }

    return {
        complete: unattempted.length === 0 && failed.length === 0,
        deleteCalls,
        removed,
        failed,
        unattempted,
    };
}

export async function persistTelegramLargeFileMetadata(db, fullId, chunksData, metadata) {
    cleanPersistedMetadataInPlace(metadata);
    let lastWriteError = null;

    for (let attempt = 1; attempt <= TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS; attempt += 1) {
        try {
            await db.put(fullId, chunksData, { metadata });
            return { attempts: attempt };
        } catch (error) {
            lastWriteError = error;
        }
    }

    const persistenceError = new Error(
        `Telegram large-file metadata persistence failed after ${TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS} attempts`,
    );
    persistenceError.name = 'TelegramLargeFileMetadataPersistenceError';
    persistenceError.code = 'TELEGRAM_LARGE_FILE_METADATA_PERSIST_FAILED';
    persistenceError.attempts = TELEGRAM_LARGE_METADATA_WRITE_ATTEMPTS;
    persistenceError.cause = lastWriteError;
    throw persistenceError;
}

export async function uploadLargeFileToTelegram(context, file, fullId, metadata, fileName, fileType, returnLink, tgBotToken, tgChatId, tgChannel) {
    const { env, waitUntil } = context;
    const db = getDatabase(env);

    const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB (TG Bot getFile 下载限制 20MB，预留 4MB 余量)
    // 分片按 chunkIndex 轮询分散到 bot 池（见 selectTelegramChunkChannel），
    // 每个 bot 独立受 Telegram 的 ~1 msg/s 限速约束。workerCount 取
    // TELEGRAM_LARGE_FILE_CONCURRENCY；并发数不应超过可用 bot 数，
    // 否则请求会在同一 bot 上堆积并触发 429。
    const fileSize = file.size;
    const totalChunks = Math.ceil(fileSize / CHUNK_SIZE);

    const chunks = new Array(totalChunks);
    const uploadedChunks = [];
    const acceptedMessages = [];
    let metadataPersisted = false;

    try {
        let nextChunkIndex = 0;
        let uploadFailure = null;
        const workerCount = Math.min(TELEGRAM_LARGE_FILE_CONCURRENCY, totalChunks);

        const uploadChunkWorker = async () => {
            while (true) {
                if (uploadFailure) {
                    return;
                }

                const i = nextChunkIndex;
                nextChunkIndex += 1;

                if (i >= totalChunks) {
                    return;
                }

                const start = i * CHUNK_SIZE;
                const end = Math.min(start + CHUNK_SIZE, fileSize);
                const chunkBlob = file.slice(start, end);
                const chunkChannel = selectTelegramChunkChannel(context, fullId, i, tgChannel);

                if (!chunkChannel) {
                    uploadFailure = new Error('No Telegram channel provided');
                    return;
                }

                const chunkBotToken = chunkChannel.botToken;
                const chunkChatId = chunkChannel.chatId;
                const chunkProxyUrl = chunkChannel.proxyUrl || '';

                // 生成分片文件名
                const chunkFileName = `${fileName}.part${i.toString().padStart(3, '0')}`;

                // 上传分片（带重试机制）
                const chunkUploadResult = await uploadChunkToTelegramWithRetry(
                    chunkBotToken,
                    chunkChatId,
                    chunkProxyUrl,
                    chunkBlob,
                    chunkFileName,
                    i,
                    totalChunks
                );

                if (chunkUploadResult.acceptedMessage) {
                    acceptedMessages.push(chunkUploadResult.acceptedMessage);
                }

                if (!chunkUploadResult.success) {
                    uploadFailure = new Error(chunkUploadResult.error || `Failed to upload chunk ${i + 1}/${totalChunks} after retries`);
                    return;
                }

                const chunkInfo = chunkUploadResult.fileInfo;

                // 验证分片信息完整性
                if (!chunkInfo.file_id || !chunkInfo.file_size) {
                    uploadFailure = new Error(`Invalid chunk info for chunk ${i + 1}/${totalChunks}`);
                    return;
                }

                chunks[i] = {
                    index: i,
                    fileId: chunkInfo.file_id,
                    size: chunkInfo.file_size,
                    fileName: chunkFileName,
                    messageId: chunkUploadResult.acceptedMessage?.messageId ?? null,
                    tgChannel: chunkChannel.name,
                    tgBotToken: chunkBotToken,
                    tgChatId: chunkChatId,
                    tgProxyUrl: chunkProxyUrl
                };

                uploadedChunks[i] = chunkInfo.file_id;
            }
        };

        const workerResults = await Promise.allSettled(
            Array.from({ length: workerCount }, () => uploadChunkWorker())
        );
        const rejectedWorker = workerResults.find(result => result.status === 'rejected');
        if (rejectedWorker) {
            uploadFailure = uploadFailure || rejectedWorker.reason;
        }

        if (uploadFailure) {
            throw uploadFailure;
        }

        const primaryChunk = chunks[0] || null;

        // 所有分片上传成功，更新metadata
        if (isChatRequestFromUrl(context.url)) {
            applyChatTransferMetadata(metadata, 'file');
        }
        metadata.Channel = "TelegramNew";
        if (primaryChunk?.tgChannel) {
            metadata.ChannelName = primaryChunk.tgChannel;
        }
        if (primaryChunk?.tgChatId) {
            metadata.TgChatId = primaryChunk.tgChatId;
        }
        if (primaryChunk?.tgBotToken) {
            metadata.TgBotToken = primaryChunk.tgBotToken;
        }
        if (primaryChunk?.tgProxyUrl) {
            metadata.TgProxyUrl = primaryChunk.tgProxyUrl;
        }
        metadata.IsChunked = true;
        metadata.TotalChunks = totalChunks;
        metadata.FileSize = (fileSize / 1024 / 1024).toFixed(2);


        // 将分片信息存储到value中
        const chunksData = JSON.stringify(chunks);

        // 验证分片完整性
        if (chunks.length !== totalChunks) {
            throw new Error(`Chunk count mismatch: expected ${totalChunks}, got ${chunks.length}`);
        }

        // 写入最终的数据库记录，分片信息作为value
        await persistTelegramLargeFileMetadata(db, fullId, chunksData, metadata);
        metadataPersisted = true;

        // 异步结束上传
        waitUntil(endUpload(context, fullId, metadata));

        return createUploadJsonResponse(await buildUploadResults(context, returnLink));

    } catch (error) {
        let cleanup = null;
        if (!metadataPersisted && acceptedMessages.length > 0) {
            cleanup = await deleteTelegramChunkMessages(acceptedMessages);
            error.telegramChunkCleanup = cleanup;
            if (!cleanup.complete) {
                error.code = 'TELEGRAM_LARGE_FILE_CLEANUP_INCOMPLETE';
            }
        }
        error.metadataPersisted = metadataPersisted;

        console.error('Telegram large file upload failed:', {
            code: error.code || 'TELEGRAM_LARGE_FILE_UPLOAD_FAILED',
            message: error.message,
            metadataPersisted,
            acceptedMessages: acceptedMessages.length,
            cleanup: cleanup ? {
                complete: cleanup.complete,
                deleteCalls: cleanup.deleteCalls,
                removed: cleanup.removed.length,
                failed: cleanup.failed.length,
                unattempted: cleanup.unattempted.length,
            } : null,
        });

        const cleanupSummary = cleanup
            ? cleanup.complete
                ? `; removed ${cleanup.removed.length} accepted Telegram chunk(s)`
                : `; Telegram chunk cleanup incomplete (removed ${cleanup.removed.length}, failed ${cleanup.failed.length}, unattempted ${cleanup.unattempted.length})`
            : '';
        return createResponse(
            `Telegram Channel Error: Large file upload failed - ${error.message}${cleanupSummary}`,
            { status: 500 },
        );
    }
}

// 将每个分块上传至Telegram，支持失败重试（支持代理域名）
function isTelegramRetryableError(error) {
    const status = Number(error?.status || 0);
    if (status === 429 || status >= 500) {
        return true;
    }

    const message = (error?.message || '').toLowerCase();
    const retryableKeywords = [
        'timeout',
        'network',
        'fetch',
        'temporarily',
        'econn',
        'etimedout',
        'socket'
    ];

    return retryableKeywords.some(keyword => message.includes(keyword));
}

export function calculateTelegramRetryDelayMs(error, attempt) {
    const retryAfterSeconds = Number(error?.retryAfter || 0);
    if (retryAfterSeconds > 0) {
        // Telegram requires callers to wait the full retry_after interval.
        return retryAfterSeconds * 1000 + 150;
    }

    // 指数退避上限 4s + 较大 jitter（0~800ms），防止多个分片同步重试形成共振 429
    const exponentialBackoffMs = Math.min(800 * Math.pow(2, attempt), 4000);
    const jitterMs = Math.floor(Math.random() * 800);
    return exponentialBackoffMs + jitterMs;
}

function buildTelegramChunkErrorMessage(error, chunkIndex, attempt, maxRetries) {
    const status = Number(error?.status || 0);
    const retryAfterSeconds = Number(error?.retryAfter || 0);
    const message = error?.description || error?.message || 'Unknown Telegram upload error';
    const statusPrefix = status ? `[status:${status}] ` : '';
    const retryAfterPrefix = retryAfterSeconds > 0 ? `[retry_after:${retryAfterSeconds}s] ` : '';
    return `Chunk ${chunkIndex + 1} upload attempt ${attempt}/${maxRetries} failed ${statusPrefix}${retryAfterPrefix}${message}`;
}

async function uploadChunkToTelegramWithRetry(tgBotToken, tgChatId, tgProxyUrl, chunkBlob, chunkFileName, chunkIndex, totalChunks, maxRetries = 3) {
    // 第一次上传不等待，只有失败重试时才等待
    // Telegram 429 必须完整等待 retry_after；本函数是 Telegram 唯一的上传重试层。
    let lastError = null;
    
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        // 只有在重试时才等待（attempt > 0 表示是重试）
        if (attempt > 0) {
            const delayMs = calculateTelegramRetryDelayMs(lastError, attempt - 1);
            console.log(`Chunk ${chunkIndex + 1} retry ${attempt}/${maxRetries - 1}, waiting ${delayMs}ms...`);
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }

        try {
            const tgAPI = new TelegramAPI(tgBotToken, tgProxyUrl);
            // 不传 caption：减少请求体大小和 TG 服务端处理开销，分片信息已通过文件名 .partNNN 体现
            const response = await tgAPI.sendFile(chunkBlob, tgChatId, 'sendDocument', 'document', '', chunkFileName);
            if (!response.ok) {
                throw new Error(response.description || 'Telegram API error');
            }

            const acceptedMessage = {
                chunkIndex,
                messageId: response?.result?.message_id ?? null,
                tgBotToken,
                tgChatId,
                tgProxyUrl,
            };
            const fileInfo = tgAPI.getFileInfo(response);
            if (!fileInfo) {
                return {
                    success: false,
                    error: `Chunk ${chunkIndex + 1} was accepted by Telegram but its file info was invalid`,
                    acceptedMessage,
                };
            }
            if (!fileInfo.file_id || !fileInfo.file_size) {
                return {
                    success: false,
                    error: `Chunk ${chunkIndex + 1} was accepted by Telegram but its file info was incomplete`,
                    acceptedMessage,
                };
            }
            if (acceptedMessage.messageId === null) {
                return {
                    success: false,
                    error: `Chunk ${chunkIndex + 1} was accepted by Telegram without a message id`,
                    acceptedMessage,
                };
            }

            return {
                success: true,
                fileInfo,
                acceptedMessage,
            };

        } catch (error) {
            lastError = error;
            const currentAttempt = attempt + 1;
            const retryable = isTelegramRetryableError(error);
            const errorMessage = buildTelegramChunkErrorMessage(error, chunkIndex, currentAttempt, maxRetries);
            console.warn(errorMessage);

            // 不可重试的错误或已达到最大重试次数，直接返回失败
            if (!retryable || attempt === maxRetries - 1) {
                return {
                    success: false,
                    error: errorMessage
                };
            }
        }
    }

    return {
        success: false,
        error: `Chunk ${chunkIndex + 1} upload exhausted retries (${maxRetries})`
    };
}
