import { userAuthCheck, UnauthorizedResponse } from "../utils/auth/userAuth.js";
import { fetchUploadConfig, fetchSecurityConfig, fetchOthersConfig, fetchPageConfig } from "../utils/sysConfig.js";
import {
    createResponse, getUploadIp, getIPAddress, resolveFileExt,
    moderateContent, purgeCDNCache, isBlockedUploadIp, buildUniqueFileId, endUpload, getImageDimensions,
    sanitizeUploadFolder, buildReturnLink, selectChannel
} from "./uploadTools.js";
import { initializeChunkedUpload, handleChunkUpload, uploadLargeFileToTelegram, handleCleanupRequest } from "./chunkUpload.js";
import { handleChunkMerge } from "./chunkMerge.js";
import { TelegramAPI } from "../utils/telegramAPI.js";
import { DiscordAPI } from "../utils/discordAPI.js";
import { HuggingFaceAPI } from "../utils/huggingfaceAPI.js";
import { WebDAVAPI } from "../utils/storage/webdavAPI.js";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getDatabase } from '../utils/databaseAdapter.js';
import { buildUploadResults, createUploadJsonResponse, getNormalizedUploadFolder, resolveUploadChannel } from './uploadShared.js';
import { applyChatTransferMetadata, isChatRequestFromUrl, isChatUploadChannel } from '../utils/chat.js';
import { cleanPersistedMetadataInPlace } from '../utils/metadata/metadataSecurity.js';
import { createUploadPolicyResponse, validateUploadFile } from './uploadPolicy.js';
import { createServerErrorResponse } from '../utils/response.js';
import { validateHttpUrl } from '../utils/urlSafety.js';

export const TELEGRAM_METADATA_PERSIST_ATTEMPTS = 3;

// 持久化文件记录前统一清洗元数据：剥离 S3 密钥、Telegram/Discord/HF Token、WebDAV 凭据
// 等敏感字段（服务端读取时会从系统配置按渠道名重新解析，无需存储）。
async function persistMetadata(db, fullId, metadata) {
    cleanPersistedMetadataInPlace(metadata);
    await db.put(fullId, "", { metadata });
}

/**
 * Telegram accepts a file before the Worker can record its file_id. Retry the
 * metadata write a bounded number of times; if it still fails, remove that
 * newly-created message so an unreachable file_id is not left in the channel.
 */
export async function persistTelegramMetadata({
    db,
    fullId,
    metadata,
    telegramAPI,
    chatId,
    messageId,
}) {
    let lastWriteError = null;

    for (let attempt = 1; attempt <= TELEGRAM_METADATA_PERSIST_ATTEMPTS; attempt += 1) {
        try {
            await persistMetadata(db, fullId, metadata);
            return { attempts: attempt };
        } catch (error) {
            lastWriteError = error;
        }
    }

    let cleanupError = null;
    try {
        if (messageId === null || messageId === undefined || messageId === '') {
            throw new Error('Telegram response did not include a message id');
        }
        await telegramAPI.deleteMessage(chatId, messageId);
    } catch (error) {
        cleanupError = error;
    }

    const persistenceError = new Error(
        cleanupError
            ? 'Telegram metadata persistence failed and the remote message could not be removed'
            : 'Telegram metadata persistence failed; the remote message was removed',
    );
    persistenceError.name = 'TelegramMetadataPersistenceError';
    persistenceError.code = 'TELEGRAM_METADATA_PERSISTENCE_FAILED';
    persistenceError.status = 500;
    persistenceError.attempts = TELEGRAM_METADATA_PERSIST_ATTEMPTS;
    persistenceError.remoteCleanupSucceeded = cleanupError === null;
    persistenceError.cause = lastWriteError;
    if (cleanupError) persistenceError.cleanupCause = cleanupError;
    throw persistenceError;
}


export async function onRequest(context) {  // Contents of context object
    const { request, env, params, waitUntil, next, data } = context;

    // 解析请求的URL，存入 context
    const url = new URL(request.url);
    context.url = url;

    // 优化：并行读取安全配置和上传配置，节省一次网络往返
    const [securityConfig, uploadConfig] = await Promise.all([
        fetchSecurityConfig(env),
        fetchUploadConfig(env, context),
    ]);

    context.securityConfig = securityConfig;
    context.uploadConfig = uploadConfig;

    // 鉴权
    const requiredPermission = 'upload';
    if (!await userAuthCheck(env, url, request, requiredPermission)) {
        return UnauthorizedResponse('Unauthorized');
    }

    // 获得上传IP
    const uploadIp = getUploadIp(request);
    // 判断上传ip是否被封禁
    const isBlockedIp = await isBlockedUploadIp(env, uploadIp);
    if (isBlockedIp) {
        return createResponse('Error: Your IP is blocked', { status: 403 });
    }

    const isChatRequest = isChatRequestFromUrl(url);
    if (isChatRequest) {
        const othersConfig = await fetchOthersConfig(env);
        if (!othersConfig.chatPage?.enabled) {
            return createResponse('Error: Chat page is disabled', { status: 403 });
        }
    }

    // 检查是否为清理请求
    const cleanupRequest = url.searchParams.get('cleanup') === 'true';
    if (cleanupRequest) {
        const uploadId = url.searchParams.get('uploadId');
        const totalChunks = url.searchParams.get('totalChunks');
        return await handleCleanupRequest(context, uploadId, totalChunks);
    }

    // 检查是否为初始化分块上传请求
    const initChunked = url.searchParams.get('initChunked') === 'true';
    if (initChunked) {
        return await initializeChunkedUpload(context);
    }

    // 检查是否为分块上传
    const isChunked = url.searchParams.get('chunked') === 'true';
    const isMerge = url.searchParams.get('merge') === 'true';

    if (isChunked) {
        if (isMerge) {
            return await handleChunkMerge(context);
        } else {
            return await handleChunkUpload(context);
        }
    }

    // 处理非分块文件上传
    return await processFileUpload(context);
}


// 通用文件上传处理函数
async function processFileUpload(context, formdata = null) {
    const { request, url, env } = context;
    const HUGGINGFACE_DIRECT_THRESHOLD = 20 * 1024 * 1024;

    // 解析表单数据
    formdata = formdata || await request.formData();

    // 将 formdata 存储在 context 中
    context.formdata = formdata;

    // 获得上传渠道类型
    const urlParamUploadChannel = url.searchParams.get('uploadChannel');
    // 获得指定的渠道名称（可选）
    const urlParamChannelName = url.searchParams.get('channelName');

    // 获取IP地址
    const uploadIp = getUploadIp(request);
    // IP 地理位置查询走管理端可配置的自定义 API，仅用于 metadata 记录，不影响上传逻辑。
    // 使用 Promise 延迟求值，仅在构建 metadata 时才 await。
    const ipAddressPromise = getIPAddress(context.env, uploadIp, context.securityConfig);

    // 获取上传文件夹路径
    let uploadFolder = url.searchParams.get('uploadFolder') || '';
    uploadFolder = sanitizeUploadFolder(uploadFolder);

    const uploadChannel = resolveUploadChannel(urlParamUploadChannel);
    const isChatRequest = isChatRequestFromUrl(url);
    if (isChatRequest && !isChatUploadChannel(uploadChannel)) {
        return createResponse('Error: Chat uploads only support Telegram channels', { status: 400 });
    }

    // 将指定的渠道名称存入 context，供后续上传函数使用
    context.specifiedChannelName = urlParamChannelName || null;

    // 获取文件信息
    const time = new Date().getTime();
    const file = formdata.get('file');
    // 缺少 file 或类型不正确时返回 400，而不是在访问 file.type 时抛 500
    if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
        return createResponse('Error: No file provided', { status: 400 });
    }
    const policy = validateUploadFile({ fileName: file.name, fileType: file.type, fileSize: file.size }, env);
    if (!policy.ok) return createUploadPolicyResponse(policy);
    const fileType = policy.fileType;
    let fileName = file.name;
    const fileSizeBytes = file.size; // 文件大小，单位字节
    const fileSize = (fileSizeBytes / 1024 / 1024).toFixed(2); // 文件大小，单位MB

    // 检查fileType和fileName是否存在
    if (fileType === null || fileType === undefined || fileName === null || fileName === undefined) {
        return createResponse('Error: fileType or fileName is wrong, check the integrity of this file!', { status: 400 });
    }

    // 提取图片尺寸
    let imageDimensions = null;
    if (fileType.startsWith('image/')) {
        try {
            // 统一读取 64KB，足以覆盖 JPEG 的 EXIF 数据和其他格式
            const headerBuffer = await file.slice(0, 65536).arrayBuffer();
            imageDimensions = getImageDimensions(headerBuffer, fileType);
        } catch (error) {
            console.error('Error reading image dimensions:', error);
        }
    }

    // 如果上传文件夹路径为空，尝试从文件名中获取
    if (uploadFolder === '' || uploadFolder === null || uploadFolder === undefined) {
        const normalizedUpload = getNormalizedUploadFolder(url, fileName);
        uploadFolder = normalizedUpload.uploadFolder;
        fileName = normalizedUpload.fileName;
    }
    const normalizedFolder = uploadFolder;

    const metadata = {
        FileName: fileName,
        FileType: fileType,
        FileSize: fileSize,
        FileSizeBytes: fileSizeBytes,
        UploadIP: uploadIp,
        UploadAddress: await ipAddressPromise,
        ListType: "None",
        TimeStamp: time,
        Label: "None",
        Directory: normalizedFolder === '' ? '' : normalizedFolder + '/',
        Tags: []
    };

    if (isChatRequest) {
        applyChatTransferMetadata(metadata, url.searchParams.get('messageType') || 'file');
    }

    // 添加图片尺寸信息
    if (imageDimensions) {
        metadata.Width = imageDimensions.width;
        metadata.Height = imageDimensions.height;
    }

    const fileExt = resolveFileExt(fileName, fileType);

    // 构建文件ID
    const fullId = await buildUniqueFileId(context, fileName, fileType);

    // 获得返回链接
    const returnLink = buildReturnLink(url, fullId);

    const pageConfig = await fetchPageConfig(env);
    const urlPrefixConfig = pageConfig.config?.find((configItem) => configItem.id === 'urlPrefix');
    const urlPrefix = urlPrefixConfig?.value || '';
    context.publicUrl = urlPrefix ? `${urlPrefix.replace(/\/+$/, '')}/${fullId}` : '';

    /* ====================================不同渠道上传======================================= */
    // 出错是否切换渠道自动重试，默认开启
    const autoRetry = url.searchParams.get('autoRetry') !== 'false';

    // 优化：用调度表替代 if/else 链，消除重复代码
    const UPLOAD_DISPATCHERS = {
        'CloudflareR2': (ctx, id, meta, link) => uploadFileToCloudflareR2(ctx, id, meta, link),
        'S3':           (ctx, id, meta, link) => uploadFileToS3(ctx, id, meta, link),
        'Discord':      (ctx, id, meta, link) => uploadFileToDiscord(ctx, id, meta, link),
        'HuggingFace':  (ctx, id, meta, link) => uploadFileToHuggingFace(ctx, id, meta, link),
        'External':     (ctx, id, meta, link) => uploadFileToExternal(ctx, id, meta, link),
        'WebDAV':       (ctx, id, meta, link) => uploadFileToWebDAV(ctx, id, meta, link),
        'TelegramNew':  (ctx, id, meta, link) => uploadFileToTelegram(ctx, id, meta, fileExt, fileName, fileType, link),
    };

    const dispatcher = UPLOAD_DISPATCHERS[uploadChannel] || UPLOAD_DISPATCHERS['TelegramNew'];
    const res = await dispatcher(context, fullId, metadata, returnLink);

    // External 渠道不支持自动重试
    if (
        res.status === 200 ||
        !autoRetry ||
        uploadChannel === 'External' ||
        (uploadChannel === 'HuggingFace' && res.status === 413 && fileSizeBytes >= HUGGINGFACE_DIRECT_THRESHOLD)
    ) {
        return res;
    }

    const err = await res.text();

    // 上传失败，开始自动切换渠道重试
    return await tryRetry(err, context, uploadChannel, fullId, metadata, fileExt, fileName, fileType, returnLink);
}

// 上传到Cloudflare R2
async function uploadFileToCloudflareR2(context, fullId, metadata, returnLink) {
    const { env, waitUntil, uploadConfig, formdata, specifiedChannelName } = context;
    const db = getDatabase(env);

    // 检查R2数据库是否配置
    if (typeof env.img_r2 == "undefined" || env.img_r2 == null || env.img_r2 == "") {
        return createResponse('Error: Please configure R2 database', { status: 500 });
    }

    // 检查 R2 渠道是否启用
    const r2Settings = uploadConfig.cfr2;
    if (!r2Settings.channels || r2Settings.channels.length === 0) {
        return createResponse('Error: No R2 channel provided', { status: 400 });
    }

    // 选择渠道
    const r2Channel = selectChannel(r2Settings, specifiedChannelName);

    const R2DataBase = env.img_r2;

    // 写入R2数据库
    await R2DataBase.put(fullId, formdata.get('file'), {
        httpMetadata: { contentType: metadata.FileType },
    });

    // 更新metadata
    metadata.Channel = "CloudflareR2";
    metadata.ChannelName = r2Channel.name || "R2_env";

    // 图像审查，采用R2的publicUrl
    const R2PublicUrl = r2Channel.publicUrl;
    let moderateUrl = `${R2PublicUrl}/${fullId}`;
    metadata.Label = await moderateContent(env, moderateUrl, context.securityConfig);

    // 写入数据库
    try {
        await persistMetadata(db, fullId, metadata);
    } catch (error) {
        return createResponse('Error: Failed to write to database', { status: 500 });
    }

    // 结束上传
    waitUntil(endUpload(context, fullId, metadata));

    // 成功上传，将文件ID返回给客户端
    return createUploadJsonResponse(await buildUploadResults(context, returnLink));
}


// 上传到 S3（支持自定义端点）
async function uploadFileToS3(context, fullId, metadata, returnLink) {
    const { env, waitUntil, uploadConfig, securityConfig, url, formdata, specifiedChannelName } = context;
    const db = getDatabase(env);

    const uploadModerate = securityConfig.upload.moderate;

    const s3Settings = uploadConfig.s3;

    // 选择渠道
    const s3Channel = selectChannel(s3Settings, specifiedChannelName);

    if (!s3Channel) {
        return createResponse('Error: No S3 channel provided', { status: 400 });
    }

    const { endpoint, pathStyle, accessKeyId, secretAccessKey, bucketName, region, cdnDomain } = s3Channel;

    // 创建 S3 客户端
    const s3Client = new S3Client({
        region: region || "auto", // R2 可用 "auto"
        endpoint, // 自定义 S3 端点
        credentials: {
            accessKeyId,
            secretAccessKey
        },
        forcePathStyle: pathStyle // 是否启用路径风格
    });

    // 获取文件
    const file = formdata.get("file");
    if (!file) return createResponse("Error: No file provided", { status: 400 });

    // 转换 Blob 为 Uint8Array
    const arrayBuffer = await file.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);

    const s3FileName = fullId;

    try {
        // S3 上传参数
        const putObjectParams = {
            Bucket: bucketName,
            Key: s3FileName,
            Body: uint8Array, // 直接使用 Blob
            ContentType: file.type
        };

        // 执行上传
        await s3Client.send(new PutObjectCommand(putObjectParams));

        // 更新 metadata
        metadata.Channel = "S3";
        metadata.ChannelName = s3Channel.name;

        const s3ServerDomain = endpoint.replace(/https?:\/\//, "");
        if (pathStyle) {
            metadata.S3Location = `https://${s3ServerDomain}/${bucketName}/${s3FileName}`; // 采用路径风格的 URL
        } else {
            metadata.S3Location = `https://${bucketName}.${s3ServerDomain}/${s3FileName}`; // 采用虚拟主机风格的 URL
        }
        metadata.S3Endpoint = endpoint;
        metadata.S3PathStyle = pathStyle;
        metadata.S3AccessKeyId = accessKeyId;
        metadata.S3SecretAccessKey = secretAccessKey;
        metadata.S3Region = region || "auto";
        metadata.S3BucketName = bucketName;
        metadata.S3FileKey = s3FileName;
        // 保存 CDN 文件完整路径（如果配置了 CDN 域名）
        if (cdnDomain) {
            // 存储完整的 CDN 文件路径，而不是仅存储域名
            metadata.S3CdnFileUrl = `${cdnDomain.replace(/\/$/, '')}/${s3FileName}`;
        }

        // 图像审查
        if (uploadModerate && uploadModerate.enabled) {
            try {
                await persistMetadata(db, fullId, metadata);
            } catch {
                return createResponse("Error: Failed to write to KV database", { status: 500 });
            }

            const moderateUrl = `https://${url.hostname}/file/${fullId}`;
            await purgeCDNCache(env, moderateUrl, url);
            metadata.Label = await moderateContent(env, moderateUrl, context.securityConfig);
        }

        // 写入数据库
        try {
            await persistMetadata(db, fullId, metadata);
        } catch {
            return createResponse("Error: Failed to write to database", { status: 500 });
        }

        // 结束上传
        waitUntil(endUpload(context, fullId, metadata));

        return createUploadJsonResponse(await buildUploadResults(context, returnLink));
    } catch (error) {
        return createServerErrorResponse(env, error, { pathname: url.pathname });
    }
}


// 上传到Telegram
async function uploadFileToTelegram(context, fullId, metadata, fileExt, fileName, fileType, returnLink) {
    const { env, waitUntil, uploadConfig, url, formdata, specifiedChannelName } = context;
    const db = getDatabase(env);

    // 选择一个 Telegram 渠道上传
    const tgSettings = uploadConfig.telegram;

    const tgChannel = selectChannel(tgSettings, specifiedChannelName);
    if (!tgChannel) {
        return createResponse('Error: No Telegram channel provided', { status: 400 });
    }

    const tgBotToken = tgChannel.botToken;
    const tgChatId = tgChannel.chatId;
    const tgProxyUrl = tgChannel.proxyUrl || '';
    const file = formdata.get('file');
    const fileSize = file.size;

    const telegramAPI = new TelegramAPI(tgBotToken, tgProxyUrl);

    const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB (TG Bot getFile 下载限制 20MB，预留 4MB 余量)

    if (fileSize > CHUNK_SIZE) {
        // 大文件分片上传
        return await uploadLargeFileToTelegram(context, file, fullId, metadata, fileName, fileType, returnLink, tgBotToken, tgChatId, tgChannel);
    }

    // 由于TG会把gif后缀的文件转为视频，所以需要修改后缀名绕过限制
    if (fileExt === 'gif') {
        const newFileName = fileName.replace(/\.gif$/, '.jpeg');
        const newFile = new File([formdata.get('file')], newFileName, { type: fileType });
        formdata.set('file', newFile);
    } else if (fileExt === 'webp') {
        const newFileName = fileName.replace(/\.webp$/, '.jpeg');
        const newFile = new File([formdata.get('file')], newFileName, { type: fileType });
        formdata.set('file', newFile);
    }

    // 选择对应的发送接口
    const fileTypeMap = {
        'image/': { 'url': 'sendPhoto', 'type': 'photo' },
        'video/': { 'url': 'sendVideo', 'type': 'video' },
        'audio/': { 'url': 'sendAudio', 'type': 'audio' },
        'application/pdf': { 'url': 'sendDocument', 'type': 'document' },
    };

    const defaultType = { 'url': 'sendDocument', 'type': 'document' };

    let sendFunction = Object.keys(fileTypeMap).find(key => fileType.startsWith(key))
        ? fileTypeMap[Object.keys(fileTypeMap).find(key => fileType.startsWith(key))]
        : defaultType;

    // GIF ICO 等发送接口特殊处理
    if (fileType === 'image/gif' || fileType === 'image/webp' || fileExt === 'gif' || fileExt === 'webp') {
        sendFunction = { 'url': 'sendAnimation', 'type': 'animation' };
    } else if (fileType === 'image/svg+xml' || fileType === 'image/x-icon') {
        sendFunction = { 'url': 'sendDocument', 'type': 'document' };
    }

    // 根据服务端压缩设置处理接口：从参数中获取serverCompress，如果为false，则使用sendDocument接口
    if (url.searchParams.get('serverCompress') === 'false') {
        sendFunction = { 'url': 'sendDocument', 'type': 'document' };
    }

    // 上传文件到 Telegram
    let res = createResponse('upload error, check your environment params about telegram channel!', { status: 400 });
    let telegramMessageId = null;
    let metadataPersisted = false;
    try {
        const response = await telegramAPI.sendFile(formdata.get('file'), tgChatId, sendFunction.url, sendFunction.type);
        telegramMessageId = response?.result?.message_id;
        const fileInfo = telegramAPI.getFileInfo(response);
        if (!fileInfo?.file_id) {
            throw new Error('Telegram response did not contain file metadata');
        }
        const id = fileInfo.file_id;
        // 更新FileSize
        metadata.FileSize = (fileInfo.file_size / 1024 / 1024).toFixed(2);

        // 写入基本 metadata 到数据库（同步，确保文件记录立即可查）
        metadata.Channel = "TelegramNew";
        metadata.ChannelName = tgChannel.name;
        metadata.TgFileId = id;
        metadata.TgChatId = tgChatId;
        metadata.TgBotToken = tgBotToken;
        if (tgProxyUrl) {
            metadata.TgProxyUrl = tgProxyUrl;
        }
        await persistTelegramMetadata({
            db,
            fullId,
            metadata,
            telegramAPI,
            chatId: tgChatId,
            messageId: telegramMessageId,
        });
        metadataPersisted = true;

        // 立即返回响应给客户端，不再等待 getFilePath + moderateContent
        res = createUploadJsonResponse(await buildUploadResults(context, returnLink));

        const moderateEnabled = context.securityConfig?.upload?.moderate?.enabled;
        if (!moderateEnabled) {
            waitUntil(endUpload(context, fullId, metadata));
        } else {
            // The review result rewrites the metadata record. Publish the index
            // only after that write, otherwise D1 can permanently retain the
            // initial Label even though KV contains the reviewed value.
            waitUntil(finalizeTelegramUpload(context, fullId, metadata, {
                telegramAPI,
                telegramFileId: id,
                botToken: tgBotToken,
                proxyUrl: tgProxyUrl,
            }));
        }

    } catch (error) {
        console.log('Telegram upload error:', error.message);
        if (telegramMessageId && !metadataPersisted
            && error?.code !== 'TELEGRAM_METADATA_PERSISTENCE_FAILED') {
            try {
                await telegramAPI.deleteMessage(tgChatId, telegramMessageId);
            } catch (cleanupError) {
                console.error('Failed to remove Telegram message after upload finalization failed:', cleanupError.message);
            }
        }
        res = error?.code === 'TELEGRAM_METADATA_PERSISTENCE_FAILED'
            ? createResponse('upload error, failed to persist Telegram file metadata', { status: 500 })
            : createResponse('upload error, check your environment params about telegram channel!', { status: 400 });
    } finally {
        return res;
    }
}

/** Publish only the metadata version whose write actually succeeded. */
export async function finalizeTelegramUpload(context, fullId, metadata, {
    telegramAPI,
    telegramFileId,
    botToken,
    proxyUrl = '',
}) {
    const db = getDatabase(context.env);
    let persistedIndexMetadata = metadata;
    try {
        const filePath = await telegramAPI.getFilePath(telegramFileId);
        if (filePath) {
            const moderateDomain = proxyUrl ? `https://${proxyUrl}` : 'https://api.telegram.org';
            const moderateUrl = `${moderateDomain}/file/bot${botToken}/${filePath}`;
            const reviewedMetadata = {
                ...metadata,
                Label: await moderateContent(context.env, moderateUrl, context.securityConfig),
            };
            await persistMetadata(db, fullId, reviewedMetadata);
            persistedIndexMetadata = reviewedMetadata;
        }
    } catch (moderateError) {
        console.error('Async moderate failed:', moderateError.message);
    }

    try {
        await endUpload(context, fullId, persistedIndexMetadata);
    } catch (indexError) {
        console.error('Failed to finalize Telegram upload index:', indexError?.message || indexError);
    }
}


// 外链渠道
async function uploadFileToExternal(context, fullId, metadata, returnLink) {
    const { env, waitUntil, formdata } = context;
    const db = getDatabase(env);

    // 直接将外链写入metadata
    metadata.Channel = "External";
    metadata.ChannelName = "External";
    // 从 formdata 中获取外链
    const extUrl = formdata.get('url');
    if (extUrl === null || extUrl === undefined) {
        return createResponse('Error: No url provided', { status: 400 });
    }
    const validation = validateHttpUrl(String(extUrl), { allowedHosts: env.EXTERNAL_ALLOWED_HOSTS });
    if (!validation.ok) return createResponse(`Error: ${validation.error}`, { status: 400 });
    metadata.ExternalLink = validation.parsed.toString();
    // 写入KV数据库
    try {
        await persistMetadata(db, fullId, metadata);
    } catch (error) {
        return createResponse('Error: Failed to write to KV database', { status: 500 });
    }

    // 结束上传
    waitUntil(endUpload(context, fullId, metadata));

    // 返回结果
    return createUploadJsonResponse(await buildUploadResults(context, returnLink));
}


// 上传到 Discord
async function uploadFileToDiscord(context, fullId, metadata, returnLink) {
    const { env, waitUntil, uploadConfig, url, formdata, specifiedChannelName } = context;
    const db = getDatabase(env);

    // 获取 Discord 渠道配置
    const discordSettings = uploadConfig.discord;
    if (!discordSettings || !discordSettings.channels || discordSettings.channels.length === 0) {
        return createResponse('Error: No Discord channel configured', { status: 400 });
    }

    // 选择渠道
    const discordChannel = selectChannel(discordSettings, specifiedChannelName);

    if (!discordChannel || !discordChannel.botToken || !discordChannel.channelId) {
        return createResponse('Error: Discord channel not properly configured', { status: 400 });
    }

    const file = formdata.get('file');
    const fileName = metadata.FileName;

    const discordAPI = new DiscordAPI(discordChannel.botToken);

    try {
        // 上传文件到 Discord
        const response = await discordAPI.sendFile(file, discordChannel.channelId, fileName);
        const fileInfo = discordAPI.getFileInfo(response);

        if (!fileInfo) {
            throw new Error('Failed to get file info from Discord response');
        }

        // 更新 metadata
        metadata.Channel = "Discord";
        metadata.ChannelName = discordChannel.name || "Discord_env";
        metadata.FileSize = (fileInfo.file_size / 1024 / 1024).toFixed(2);
        metadata.DiscordMessageId = fileInfo.message_id;
        metadata.DiscordChannelId = discordChannel.channelId;
        metadata.DiscordBotToken = discordChannel.botToken;
        // 注意：不存储 DiscordAttachmentUrl，因为 Discord 附件 URL 会在约24小时后过期
        // 读取时会通过 API 获取新的 URL

        // 如果配置了代理 URL，保存代理信息
        if (discordChannel.proxyUrl) {
            metadata.DiscordProxyUrl = discordChannel.proxyUrl;
        }

        // 图像审查（使用 Discord CDN URL 或代理 URL）
        let moderateUrl = fileInfo.url;
        if (discordChannel.proxyUrl) {
            moderateUrl = fileInfo.url.replace('https://cdn.discordapp.com', `https://${discordChannel.proxyUrl}`);
        }
        metadata.Label = await moderateContent(env, moderateUrl, context.securityConfig);

        // 写入 KV 数据库
        try {
            await persistMetadata(db, fullId, metadata);
        } catch (error) {
            return createResponse('Error: Failed to write to KV database', { status: 500 });
        }

        // 结束上传
        waitUntil(endUpload(context, fullId, metadata));

        // 返回成功响应
        return createUploadJsonResponse(await buildUploadResults(context, returnLink));

    } catch (error) {
        console.error('Discord upload error:', error.message);
        return createServerErrorResponse(env, error, { pathname: url.pathname });
    }
}


// 上传到 HuggingFace
async function uploadFileToHuggingFace(context, fullId, metadata, returnLink) {
    const { env, waitUntil, uploadConfig, url, formdata, specifiedChannelName } = context;
    const db = getDatabase(env);
    const HUGGINGFACE_DIRECT_THRESHOLD = 20 * 1024 * 1024;

    // 获取 HuggingFace 渠道配置
    const hfSettings = uploadConfig.huggingface;
    if (!hfSettings || !hfSettings.channels || hfSettings.channels.length === 0) {
        return createResponse('Error: No HuggingFace channel configured', { status: 400 });
    }

    // 选择渠道
    const hfChannel = selectChannel(hfSettings, specifiedChannelName);

    if (!hfChannel || !hfChannel.token || !hfChannel.repo) {
        return createResponse('Error: HuggingFace channel not properly configured', { status: 400 });
    }

    const file = formdata.get('file');
    const fileName = metadata.FileName;

    if (file.size >= HUGGINGFACE_DIRECT_THRESHOLD) {
        return createUploadJsonResponse({
            error: 'HuggingFace large files must use the direct upload flow',
            requiresDirectUpload: true,
            channel: 'HuggingFace',
            thresholdBytes: HUGGINGFACE_DIRECT_THRESHOLD,
            endpoints: {
                getUploadUrl: '/api/huggingface/getUploadUrl',
                commitUpload: '/api/huggingface/commitUpload'
            }
        }, 413);
    }

    // 获取前端预计算的 SHA256（如果有）
    const precomputedSha256 = formdata.get('sha256') || null;
    // 构建文件路径：直接使用 fullId（与其他渠道保持一致）
    const hfFilePath = fullId;
    const huggingfaceAPI = new HuggingFaceAPI(hfChannel.token, hfChannel.repo, hfChannel.isPrivate || false);

    try {
        // 上传文件到 HuggingFace（传入预计算的 SHA256）
        const result = await huggingfaceAPI.uploadFile(file, hfFilePath, `Upload ${fileName}`, precomputedSha256);
        if (!result.success) {
            throw new Error('Failed to upload file to HuggingFace');
        }

        // 更新 metadata
        metadata.Channel = "HuggingFace";
        metadata.ChannelName = hfChannel.name || "HuggingFace_env";
        metadata.HfRepo = hfChannel.repo;
        metadata.HfObjectRepo = hfChannel.repo;
        metadata.HfObjectPrivate = Boolean(hfChannel.isPrivate);
        metadata.HfFilePath = hfFilePath;
        metadata.HfIsPrivate = hfChannel.isPrivate || false;
        metadata.HfFileUrl = result.fileUrl;

        // 图像审查
        const securityConfig = context.securityConfig;
        const uploadModerate = securityConfig.upload?.moderate;
        
        if (uploadModerate && uploadModerate.enabled) {
            if (!hfChannel.isPrivate) {
                // 公开仓库：直接通过公开URL访问进行审查，只写入1次KV
                metadata.Label = await moderateContent(env, result.fileUrl, context.securityConfig);
            } else {
                // 私有仓库：先写入KV，再通过自己的域名访问进行审查
                try {
                    await persistMetadata(db, fullId, metadata);
                } catch (error) {
                    return createResponse('Error: Failed to write to KV database', { status: 500 });
                }
                
                const moderateUrl = `https://${context.url.hostname}/file/${fullId}`;
                await purgeCDNCache(env, moderateUrl, context.url);
                metadata.Label = await moderateContent(env, moderateUrl, context.securityConfig);
            }
        }

        // 写入 KV 数据库
        try {
            await persistMetadata(db, fullId, metadata);
        } catch (error) {
            return createResponse('Error: Failed to write to KV database', { status: 500 });
        }

        // 结束上传
        waitUntil(endUpload(context, fullId, metadata));

        // 返回成功响应
        return createUploadJsonResponse(await buildUploadResults(context, returnLink));

    } catch (error) {
        console.error('HuggingFace upload error:', error.message);
        return createServerErrorResponse(env, error, { pathname: url.pathname });
    }
}


// 上传到 WebDAV
async function uploadFileToWebDAV(context, fullId, metadata, returnLink) {
    const { env, waitUntil, uploadConfig, securityConfig, url, formdata, specifiedChannelName } = context;
    const db = getDatabase(env);

    const webdavSettings = uploadConfig.webdav;
    if (!webdavSettings || !webdavSettings.channels || webdavSettings.channels.length === 0) {
        return createResponse('Error: No WebDAV channel configured', { status: 400 });
    }

    const webdavChannel = selectChannel(webdavSettings, specifiedChannelName);
    if (!webdavChannel || !webdavChannel.baseUrl) {
        return createResponse('Error: WebDAV channel not properly configured', { status: 400 });
    }

    const file = formdata.get('file');
    if (!file) {
        return createResponse('Error: No file provided', { status: 400 });
    }

    try {
        const webdavAPI = new WebDAVAPI(webdavChannel);
        await webdavAPI.putFile(fullId, file, file.type || metadata.FileType || 'application/octet-stream');

        metadata.Channel = "WebDAV";
        metadata.ChannelName = webdavChannel.name || "WebDAV_env";
        metadata.WebDAVFilePath = fullId;
        const webdavPublicUrl = webdavChannel.publicUrl
            ? webdavAPI.buildPublicUrl(fullId, webdavChannel.publicUrl)
            : '';

        const uploadModerate = securityConfig.upload?.moderate;
        if (uploadModerate && uploadModerate.enabled) {
            if (webdavPublicUrl) {
                metadata.Label = await moderateContent(env, webdavPublicUrl, context.securityConfig);
            } else {
                // 无公开直链时先落库，再通过自身域名代理访问进行审查
                try {
                    await persistMetadata(db, fullId, metadata);
                } catch {
                    return createResponse('Error: Failed to write to database', { status: 500 });
                }

                const moderateUrl = `https://${url.hostname}/file/${fullId}`;
                await purgeCDNCache(env, moderateUrl, url);
                metadata.Label = await moderateContent(env, moderateUrl, context.securityConfig);
            }
        }

        try {
            await persistMetadata(db, fullId, metadata);
        } catch {
            return createResponse('Error: Failed to write to database', { status: 500 });
        }

        waitUntil(endUpload(context, fullId, metadata));

        return createUploadJsonResponse(await buildUploadResults(context, returnLink));
    } catch (error) {
        console.error('WebDAV upload error:', error.message);
        return createServerErrorResponse(env, error, { pathname: url.pathname });
    }
}


// 自动切换渠道重试
// 优化：用调度表消除重复 if/else，减少代码体积（影响冷启动解析时间）
// 优化：基于 uploadConfig 实际配置的渠道构建候选列表，跳过未配置渠道避免无效调用
async function tryRetry(err, context, uploadChannel, fullId, metadata, fileExt, fileName, fileType, returnLink) {
    const { url, uploadConfig, env } = context;

    const RETRY_DISPATCHERS = {
        'CloudflareR2': (ctx, id, meta, link) => uploadFileToCloudflareR2(ctx, id, meta, link),
        'TelegramNew':  (ctx, id, meta, link) => uploadFileToTelegram(ctx, id, meta, fileExt, fileName, fileType, link),
        'S3':           (ctx, id, meta, link) => uploadFileToS3(ctx, id, meta, link),
        'HuggingFace':  (ctx, id, meta, link) => uploadFileToHuggingFace(ctx, id, meta, link),
        'WebDAV':       (ctx, id, meta, link) => uploadFileToWebDAV(ctx, id, meta, link),
        'Discord':      (ctx, id, meta, link) => uploadFileToDiscord(ctx, id, meta, link),
    };

    // 基于 uploadConfig 构建已配置的渠道集合，未配置的渠道不参与重试
    const configuredChannels = new Set();
    if (uploadConfig) {
        if (uploadConfig.cfr2?.channels?.length > 0) configuredChannels.add('CloudflareR2');
        if (uploadConfig.telegram?.channels?.length > 0) configuredChannels.add('TelegramNew');
        if (uploadConfig.s3?.channels?.length > 0) configuredChannels.add('S3');
        if (uploadConfig.huggingface?.channels?.length > 0) configuredChannels.add('HuggingFace');
        if (uploadConfig.webdav?.channels?.length > 0) configuredChannels.add('WebDAV');
        if (uploadConfig.discord?.channels?.length > 0) configuredChannels.add('Discord');
    }

    // 渠道优先级（Discord 因 10MB 限制放最后）；仅保留已配置的渠道
    const PREFERRED_ORDER = ['CloudflareR2', 'TelegramNew', 'S3', 'HuggingFace', 'WebDAV', 'Discord'];
    const channelList = PREFERRED_ORDER.filter(ch => configuredChannels.has(ch));

    const errMessages = { [uploadChannel]: 'Error: ' + uploadChannel + err };

    // 先用原渠道再试一次（关闭服务端压缩）
    url.searchParams.set('serverCompress', 'false');
    const retryDispatcher = RETRY_DISPATCHERS[uploadChannel];
    if (retryDispatcher && configuredChannels.has(uploadChannel)) {
        const retryRes = await retryDispatcher(context, fullId, metadata, returnLink);
        if (retryRes && retryRes.status === 200) {
            return retryRes;
        }
        if (retryRes) {
            errMessages[uploadChannel + '_retry'] = 'Error: ' + uploadChannel + ' retry - ' + await retryRes.text();
        }
    }

    // 原渠道重试失败，切换到其他已配置渠道
    for (const channel of channelList) {
        if (channel === uploadChannel) continue;
        const dispatcher = RETRY_DISPATCHERS[channel];
        if (!dispatcher) continue;

        const res = await dispatcher(context, fullId, metadata, returnLink);
        if (res && res.status === 200) {
            return res;
        }
        if (res) {
            errMessages[channel] = 'Error: ' + channel + await res.text();
        }
    }

    return createServerErrorResponse(env, Object.assign(new Error('All configured upload channels failed'), { channels: errMessages }), {
        pathname: url.pathname,
    });
}
