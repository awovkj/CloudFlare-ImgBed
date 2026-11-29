/**
 * @typedef {import('../utils/contracts.js').ChunkManifestState} ChunkManifestState
 * @typedef {import('../utils/contracts.js').ChunkManifestStateMap} ChunkManifestStateMap
 * @typedef {import('../utils/contracts.js').ChunkUploadStatus} ChunkUploadStatus
 * @typedef {import('../utils/contracts.js').UploadResult} UploadResult
 */

export const MERGE_LEASE_MS = 45 * 1000;
export const MERGE_HEARTBEAT_INTERVAL_MS = 10 * 1000;
export const MERGE_CLEANUP_PROTECTION_MS = 10 * 60 * 1000;
export const MERGE_BACKGROUND_RECOVERY_GRACE_MS = 10 * 1000;

const TERMINAL_MERGE_STATUSES = new Set(['merge_success', 'merge_failed']);

function toFiniteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
}

export function getEffectiveMergeLeaseUntil(session = {}) {
    const explicitLeaseUntil = toFiniteNumber(session.mergeLeaseUntil);
    if (explicitLeaseUntil) {
        return explicitLeaseUntil;
    }

    // Compatibility for sessions created before short leases existed. The old
    // ten-minute cleanup protection is deliberately not treated as a lock.
    const lastActivityAt = toFiniteNumber(
        session.mergeHeartbeatAt
        || session.lastUpdatedAt
        || session.updatedAt
        || session.mergeStartedAt,
    );
    return lastActivityAt ? lastActivityAt + MERGE_LEASE_MS : 0;
}

export function classifyMergeSession(session = {}, now = Date.now()) {
    if (session.status === 'merge_success') {
        return { kind: 'success' };
    }
    if (session.status === 'merge_failed') {
        return { kind: 'failed' };
    }
    if (session.status === 'merging') {
        const leaseUntil = getEffectiveMergeLeaseUntil(session);
        return {
            kind: leaseUntil > now ? 'active' : 'stale',
            leaseUntil,
        };
    }
    if (session.status === 'waiting_chunks') {
        const resumeAfter = toFiniteNumber(session.mergeResumeAfter);
        return {
            kind: resumeAfter > now ? 'waiting' : 'resumable',
            resumeAfter,
        };
    }
    return { kind: 'resumable' };
}

export function buildMergeLeasePatch(jobId, now = Date.now(), extra = {}) {
    return {
        ...extra,
        status: 'merging',
        mergeJobId: jobId,
        mergeHeartbeatAt: now,
        mergeLeaseUntil: now + MERGE_LEASE_MS,
        mergeProtectedUntil: now + MERGE_CLEANUP_PROTECTION_MS,
    };
}

export function buildWaitingForChunksPatch(jobId, now = Date.now(), retryAfterMs = 1000, extra = {}) {
    const safeRetryAfterMs = Math.max(0, Number(retryAfterMs) || 0);
    const mergeNextAttemptAt = now + safeRetryAfterMs;
    return {
        ...extra,
        status: 'waiting_chunks',
        mergeJobId: jobId,
        mergeLeaseUntil: 0,
        mergeNextAttemptAt,
        mergeResumeAfter: mergeNextAttemptAt + MERGE_BACKGROUND_RECOVERY_GRACE_MS,
        mergeProtectedUntil: now + MERGE_CLEANUP_PROTECTION_MS,
    };
}

export function isCleanupProtectedByMerge(session = {}, now = Date.now()) {
    if (session.status === 'merging') {
        return getEffectiveMergeLeaseUntil(session) > now;
    }
    if (session.status === 'waiting_chunks') {
        return toFiniteNumber(session.mergeResumeAfter) > now;
    }
    return false;
}

export function canApplyMergeSessionPatch(session = {}, patch = {}, options = {}) {
    const { expectedJobId, allowedStatuses, expectedRevision } = options;

    if (TERMINAL_MERGE_STATUSES.has(session.status) && patch.status !== session.status) {
        return false;
    }
    if (expectedRevision !== undefined && Number(session.revision || 0) !== Number(expectedRevision)) {
        return false;
    }
    if (expectedJobId && session.mergeJobId !== expectedJobId) {
        return false;
    }
    if (Array.isArray(allowedStatuses) && !allowedStatuses.includes(session.status)) {
        return false;
    }
    return true;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireChunkStatus(value, label) {
    if (!isRecord(value)) {
        throw new TypeError(`${label} must be an object`);
    }
    if (!Number.isSafeInteger(value.index) || value.index < 0) {
        throw new TypeError(`${label}.index must be a non-negative integer`);
    }
    if (typeof value.status !== 'string' || value.status.length === 0) {
        throw new TypeError(`${label}.status must be a non-empty string`);
    }
}

function requireManifestChunk(value, label) {
    if (!isRecord(value)) {
        throw new TypeError(`${label} must be an object`);
    }
}

/**
 * @param {unknown} uploadResult
 * @returns {boolean}
 */
export function isSuccessfulUploadResult(uploadResult) {
    return isRecord(uploadResult) && uploadResult.success === true;
}

/**
 * @param {unknown} uploadResult
 * @returns {boolean}
 */
export function isFailedUploadResult(uploadResult) {
    return isRecord(uploadResult) && uploadResult.success === false;
}

function normalizeRecordStatus(recordStatus) {
    if (isSuccessfulUploadResult(recordStatus.uploadResult)) {
        if (recordStatus.status === 'completed' && recordStatus.error == null) {
            return recordStatus;
        }
        return {
            ...recordStatus,
            status: 'completed',
            error: null,
            hasData: false,
            isTimeout: false,
        };
    }

    if (
        recordStatus.status === 'completed'
        && isFailedUploadResult(recordStatus.uploadResult)
    ) {
        return {
            ...recordStatus,
            status: 'failed',
            isTimeout: false,
        };
    }

    return recordStatus;
}

/**
 * Merge one independently written chunk record with its manifest entry.
 * A truthy failed result must never mask the other side's successful result.
 *
 * @param {ChunkUploadStatus} recordStatus
 * @param {ChunkManifestState} [manifestChunk]
 * @returns {ChunkUploadStatus}
 */
export function mergeChunkUploadStatus(recordStatus, manifestChunk) {
    requireChunkStatus(recordStatus, 'recordStatus');
    if (manifestChunk === undefined || manifestChunk === null) {
        return normalizeRecordStatus(recordStatus);
    }
    requireManifestChunk(manifestChunk, 'manifestChunk');

    const recordHasSuccess = isSuccessfulUploadResult(recordStatus.uploadResult);
    const manifestHasSuccess = isSuccessfulUploadResult(manifestChunk.uploadResult);
    if (recordHasSuccess || manifestHasSuccess) {
        return {
            ...recordStatus,
            ...manifestChunk,
            key: recordStatus.key,
            index: recordStatus.index,
            status: 'completed',
            uploadResult: recordHasSuccess
                ? recordStatus.uploadResult
                : manifestChunk.uploadResult,
            error: null,
            hasData: false,
            isTimeout: false,
        };
    }

    const manifestStatus = manifestChunk.status || recordStatus.status;
    const manifestExplicitlyFailed = isFailedUploadResult(manifestChunk.uploadResult);
    const recordCompleted = recordStatus.status === 'completed'
        && !isFailedUploadResult(recordStatus.uploadResult);
    const effectiveManifestStatus = manifestStatus === 'completed' && manifestExplicitlyFailed
        ? (recordCompleted ? 'completed' : 'failed')
        : manifestStatus;

    // Chunk records are written independently and are more reliable than the
    // manifest, which may lag behind due to waitUntil or concurrent updates.
    const shouldPreferManifest = effectiveManifestStatus === 'completed'
        || ['missing', 'error', 'unknown'].includes(recordStatus.status)
        || (
            !recordCompleted
            && Number(manifestChunk.updatedAt || 0)
                >= Number(recordStatus.uploadTime || recordStatus.uploadStartTime || 0)
        );

    if (!shouldPreferManifest) {
        return normalizeRecordStatus(recordStatus);
    }

    return {
        ...recordStatus,
        ...manifestChunk,
        key: recordStatus.key,
        index: recordStatus.index,
        status: effectiveManifestStatus,
        uploadResult: manifestChunk.uploadResult || recordStatus.uploadResult,
        error: manifestChunk.error || recordStatus.error,
        hasData: effectiveManifestStatus === 'completed'
            ? false
            : Boolean(manifestChunk.hasData || recordStatus.hasData),
        isTimeout: effectiveManifestStatus === 'timeout',
    };
}

/**
 * @param {ChunkUploadStatus[]} recordStatuses
 * @param {ChunkManifestStateMap | null} [manifestChunks]
 * @returns {ChunkUploadStatus[]}
 */
export function mergeChunkUploadStatuses(recordStatuses, manifestChunks = {}) {
    if (!Array.isArray(recordStatuses)) {
        throw new TypeError('recordStatuses must be an array');
    }
    if (!isRecord(manifestChunks)) {
        throw new TypeError('manifestChunks must be an object');
    }

    return recordStatuses
        .map(recordStatus => {
            requireChunkStatus(recordStatus, 'recordStatus');
            return mergeChunkUploadStatus(
                recordStatus,
                manifestChunks[String(recordStatus.index)],
            );
        })
        .sort((left, right) => left.index - right.index);
}
