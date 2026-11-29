export interface UploadLimits {
    maxSingleBytes: number;
    maxTotalBytes: number;
    maxChunkBytes: number;
}

export interface UploadPolicyConfiguration {
    /** @deprecated Ignored: application file-size caps are disabled. */
    UPLOAD_MAX_SINGLE_BYTES?: string | number;
    /** @deprecated Ignored: application file-size caps are disabled. */
    UPLOAD_MAX_TOTAL_BYTES?: string | number;
    /** @deprecated Ignored: application file-size caps are disabled. */
    UPLOAD_MAX_CHUNK_BYTES?: string | number;
    /** @deprecated Ignored: all upload extensions are accepted. */
    UPLOAD_ALLOWED_EXTENSIONS?: string;
    /** @deprecated Ignored: all upload MIME types are accepted. */
    UPLOAD_ALLOWED_MIME_TYPES?: string;
    UPLOAD_ALLOW_LEGACY_CHUNKS?: string;
}

export interface UploadFileInput {
    fileName?: unknown;
    fileType?: unknown;
    fileSize?: unknown;
}

export type UploadPolicyResult =
    | { ok: true; fileType: string }
    | { ok: false; status: number; code: string; message: string };

export interface UrlValidationOptions {
    allowedHosts?: string | string[];
    requireAllowlist?: boolean;
}

export type UrlValidationResult =
    | { ok: true; parsed: URL }
    | { ok: false; error: string };

export interface CorsConfiguration {
    CORS_ALLOWED_ORIGINS?: string;
    CORS_ALLOW_CREDENTIALS?: string;
}

export interface CorsOptions {
    methods?: string;
    headers?: string;
    maxAge?: string;
    exposeHeaders?: string;
    request?: Request;
    env?: CorsConfiguration;
}

export type IndexOperationType =
    | 'add'
    | 'remove'
    | 'move'
    | 'batch_add'
    | 'batch_remove'
    | 'batch_move';

export interface IndexFileMetadata {
    TimeStamp?: number | string;
    [key: string]: unknown;
}

export interface IndexFileRecord {
    id: string;
    metadata: IndexFileMetadata;
}

export interface IndexPageOptions {
    start?: number | string;
    count?: number | string;
    countOnly?: boolean;
}

type FilterValues = string | string[];

export interface IndexFilterOptions extends IndexPageOptions {
    directory?: string;
    includeSubdirFiles?: boolean;
    search?: string;
    channel?: FilterValues;
    channelName?: FilterValues;
    listType?: FilterValues;
    accessStatus?: FilterValues;
    label?: FilterValues;
    fileType?: FilterValues;
    mimeContains?: FilterValues;
    includeTags?: FilterValues;
    excludeTags?: FilterValues;
    orientation?: string;
}

export interface IndexPageSide {
    files?: IndexFileRecord[];
    directories?: string[];
    totalCount: number;
    directFileCount?: number;
    indexLastUpdated?: number;
}

export interface IndexMemory {
    files: IndexFileRecord[];
    [key: string]: unknown;
}

export interface AddIndexOperationData {
    fileId: string;
    metadata?: IndexFileMetadata | null;
}

export interface RemoveIndexOperationData {
    fileId: string;
}

export interface MoveIndexOperationData {
    originalFileId: string;
    newFileId: string;
    metadata?: IndexFileMetadata | null;
}

export interface BatchAddFileInput {
    fileId: string;
    metadata?: IndexFileMetadata | null;
}

export interface BatchAddIndexOperationData {
    files: BatchAddFileInput[];
    options?: {
        skipExisting?: boolean;
    };
}

export interface BatchRemoveIndexOperationData {
    fileIds: string[];
}

export interface BatchMoveIndexOperationData {
    operations: MoveIndexOperationData[];
}

export type IndexMemoryOperationResult =
    | { added: boolean; updated: boolean }
    | { addedCount: number; updatedCount: number }
    | boolean
    | number
    | null;

export interface UploadResult {
    success?: boolean;
    error?: string;
    [key: string]: unknown;
}

export interface ChunkUploadStatus {
    index: number;
    key?: string;
    status: string;
    uploadResult?: UploadResult | null;
    error?: string | null;
    hasData?: boolean;
    isTimeout?: boolean;
    [key: string]: unknown;
}

export interface ChunkManifestState {
    index?: number;
    status?: string;
    uploadResult?: UploadResult | null;
    error?: string | null;
    hasData?: boolean;
    isTimeout?: boolean;
    updatedAt?: number;
    [key: string]: unknown;
}

export interface ChunkManifestStateMap {
    [index: string]: ChunkManifestState;
}
