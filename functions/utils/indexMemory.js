import { cleanPersistedMetadata } from './metadata/metadataSecurity.js';

/**
 * @typedef {import('./contracts.js').AddIndexOperationData} AddIndexOperationData
 * @typedef {import('./contracts.js').BatchAddIndexOperationData} BatchAddIndexOperationData
 * @typedef {import('./contracts.js').BatchMoveIndexOperationData} BatchMoveIndexOperationData
 * @typedef {import('./contracts.js').BatchRemoveIndexOperationData} BatchRemoveIndexOperationData
 * @typedef {import('./contracts.js').IndexFileRecord} IndexFileRecord
 * @typedef {import('./contracts.js').IndexMemory} IndexMemory
 * @typedef {import('./contracts.js').MoveIndexOperationData} MoveIndexOperationData
 * @typedef {import('./contracts.js').RemoveIndexOperationData} RemoveIndexOperationData
 */

const INDEX_OPERATION_TYPES = new Set([
    'add',
    'remove',
    'move',
    'batch_add',
    'batch_remove',
    'batch_move',
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value, label) {
    if (!isRecord(value)) {
        throw new TypeError(`${label} must be an object`);
    }
    return value;
}

function requireArray(value, label) {
    if (!Array.isArray(value)) {
        throw new TypeError(`${label} must be an array`);
    }
    return value;
}

function requireFileId(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new TypeError(`${label} must be a non-empty string`);
    }
    return value;
}

function requireIndex(index) {
    requireRecord(index, 'index');
    requireArray(index.files, 'index.files');
}

function requireFileRecord(file) {
    requireRecord(file, 'file record');
    requireFileId(file.id, 'file record id');
    requireRecord(file.metadata, 'file record metadata');
}

function getTimestamp(file) {
    const timestamp = Number(file?.metadata?.TimeStamp);
    return Number.isFinite(timestamp) ? timestamp : 0;
}

function hasMetadata(metadata) {
    return metadata !== null
        && typeof metadata === 'object'
        && !Array.isArray(metadata)
        && Object.keys(metadata).length > 0;
}

function cleanMetadata(metadata, fallback = {}) {
    if (metadata === undefined || metadata === null) {
        return fallback;
    }
    requireRecord(metadata, 'metadata');
    return cleanPersistedMetadata(metadata) || fallback;
}

function createFileRecord(fileId, metadata, fallback = {}) {
    requireFileId(fileId, 'fileId');
    return {
        id: fileId,
        metadata: cleanMetadata(metadata, fallback),
    };
}

/**
 * Insert a file into a timestamp-descending array without rebuilding the list.
 * Files with equal timestamps are placed before existing files, matching the
 * newest-first ordering used by the index query path.
 *
 * @param {IndexFileRecord[]} sortedFiles
 * @param {IndexFileRecord} fileItem
 */
export function insertFileInOrder(sortedFiles, fileItem) {
    requireArray(sortedFiles, 'sortedFiles');
    requireFileRecord(fileItem);

    const timestamp = getTimestamp(fileItem);
    if (
        sortedFiles.length === 0
        || timestamp >= getTimestamp(sortedFiles[0])
    ) {
        sortedFiles.unshift(fileItem);
        return;
    }

    // Equal timestamps must still be inserted before the existing value. Using
    // <= here would place an equal-time file after the last equal-time record.
    if (timestamp < getTimestamp(sortedFiles[sortedFiles.length - 1])) {
        sortedFiles.push(fileItem);
        return;
    }

    let left = 0;
    let right = sortedFiles.length;
    while (left < right) {
        const middle = Math.floor((left + right) / 2);
        if (timestamp >= getTimestamp(sortedFiles[middle])) {
            right = middle;
        } else {
            left = middle + 1;
        }
    }

    sortedFiles.splice(left, 0, fileItem);
}

function replaceFileInOrder(sortedFiles, position, fileItem) {
    const previousTimestamp = getTimestamp(sortedFiles[position]);
    sortedFiles[position] = fileItem;
    if (previousTimestamp === getTimestamp(fileItem)) {
        return;
    }

    sortedFiles.splice(position, 1);
    insertFileInOrder(sortedFiles, fileItem);
}

/**
 * @param {IndexMemory} index
 * @param {AddIndexOperationData} data
 * @returns {{added: boolean, updated: boolean}}
 */
export function applyAddOperation(index, data) {
    requireRecord(data, 'add operation data');
    const fileId = requireFileId(data.fileId, 'fileId');
    const existingIndex = index.files.findIndex(file => file.id === fileId);
    const fileItem = createFileRecord(fileId, data.metadata);

    if (existingIndex !== -1) {
        replaceFileInOrder(index.files, existingIndex, fileItem);
        return { added: false, updated: true };
    }

    insertFileInOrder(index.files, fileItem);
    return { added: true, updated: false };
}

/**
 * @param {IndexMemory} index
 * @param {RemoveIndexOperationData} data
 * @returns {boolean}
 */
export function applyRemoveOperation(index, data) {
    requireRecord(data, 'remove operation data');
    const fileId = requireFileId(data.fileId, 'fileId');
    const initialLength = index.files.length;
    index.files = index.files.filter(file => file.id !== fileId);
    return index.files.length < initialLength;
}

/**
 * @param {IndexMemory} index
 * @param {MoveIndexOperationData} data
 * @returns {boolean}
 */
export function applyMoveOperation(index, data) {
    requireRecord(data, 'move operation data');
    const originalFileId = requireFileId(data.originalFileId, 'originalFileId');
    const newFileId = requireFileId(data.newFileId, 'newFileId');
    let originalIndex = index.files.findIndex(file => file.id === originalFileId);
    if (originalIndex === -1) {
        return false;
    }

    const previous = index.files[originalIndex];
    const fileItem = createFileRecord(
        newFileId,
        hasMetadata(data.metadata) ? data.metadata : previous.metadata,
    );

    if (originalFileId !== newFileId) {
        const targetIndex = index.files.findIndex(file => file.id === newFileId);
        if (targetIndex !== -1) {
            index.files.splice(targetIndex, 1);
            if (targetIndex < originalIndex) {
                originalIndex--;
            }
        }
    }

    replaceFileInOrder(index.files, originalIndex, fileItem);
    return true;
}

/**
 * @param {IndexMemory} index
 * @param {BatchAddIndexOperationData} data
 * @returns {{addedCount: number, updatedCount: number}}
 */
export function applyBatchAddOperation(index, data) {
    requireRecord(data, 'batch_add operation data');
    const files = requireArray(data.files, 'files');
    if (data.options !== undefined && data.options !== null) {
        requireRecord(data.options, 'batch_add options');
        if (
            data.options.skipExisting !== undefined
            && typeof data.options.skipExisting !== 'boolean'
        ) {
            throw new TypeError('batch_add options.skipExisting must be a boolean');
        }
    }
    const skipExisting = data.options?.skipExisting === true;

    let addedCount = 0;
    let updatedCount = 0;
    let needsReorder = false;
    const originalLength = index.files.length;
    const existingFilesMap = new Map();
    index.files.forEach((file, position) => {
        existingFilesMap.set(file.id, position);
    });

    /** @type {IndexFileRecord[]} */
    const filesToAdd = [];
    for (const fileData of files) {
        requireRecord(fileData, 'batch_add file');
        const fileItem = createFileRecord(fileData.fileId, fileData.metadata);
        const existingPosition = existingFilesMap.get(fileItem.id);

        if (existingPosition !== undefined) {
            if (skipExisting) {
                continue;
            }

            if (existingPosition >= originalLength) {
                filesToAdd[existingPosition - originalLength] = fileItem;
            } else {
                if (getTimestamp(index.files[existingPosition]) !== getTimestamp(fileItem)) {
                    needsReorder = true;
                }
                index.files[existingPosition] = fileItem;
            }
            updatedCount++;
            continue;
        }

        existingFilesMap.set(fileItem.id, originalLength + filesToAdd.length);
        filesToAdd.push(fileItem);
        addedCount++;
    }

    if (filesToAdd.length > 0) {
        filesToAdd.sort((left, right) => getTimestamp(right) - getTimestamp(left));
        const merged = new Array(index.files.length + filesToAdd.length);
        let existingPosition = 0;
        let newPosition = 0;
        let mergedPosition = 0;

        while (existingPosition < index.files.length && newPosition < filesToAdd.length) {
            merged[mergedPosition++] = getTimestamp(filesToAdd[newPosition])
                >= getTimestamp(index.files[existingPosition])
                ? filesToAdd[newPosition++]
                : index.files[existingPosition++];
        }
        while (existingPosition < index.files.length) {
            merged[mergedPosition++] = index.files[existingPosition++];
        }
        while (newPosition < filesToAdd.length) {
            merged[mergedPosition++] = filesToAdd[newPosition++];
        }
        index.files = merged;
    }

    if (needsReorder) {
        index.files.sort((left, right) =>
            getTimestamp(right) - getTimestamp(left)
        );
    }

    return { addedCount, updatedCount };
}

/**
 * @param {IndexMemory} index
 * @param {BatchRemoveIndexOperationData} data
 * @returns {number}
 */
export function applyBatchRemoveOperation(index, data) {
    requireRecord(data, 'batch_remove operation data');
    const fileIds = requireArray(data.fileIds, 'fileIds');
    const fileIdSet = new Set();
    for (const fileId of fileIds) {
        fileIdSet.add(requireFileId(fileId, 'fileIds entry'));
    }

    const initialLength = index.files.length;
    index.files = index.files.filter(file => !fileIdSet.has(file.id));
    return initialLength - index.files.length;
}

/**
 * @param {IndexMemory} index
 * @param {BatchMoveIndexOperationData} data
 * @returns {number}
 */
export function applyBatchMoveOperation(index, data) {
    requireRecord(data, 'batch_move operation data');
    const operations = requireArray(data.operations, 'operations');
    let movedCount = 0;
    let needsReorder = false;
    /** @type {Set<number>} */
    const removedPositions = new Set();

    const existingFilesMap = new Map();
    index.files.forEach((file, position) => {
        existingFilesMap.set(file.id, position);
    });

    for (const operation of operations) {
        requireRecord(operation, 'batch_move operation');
        const originalFileId = requireFileId(operation.originalFileId, 'originalFileId');
        const newFileId = requireFileId(operation.newFileId, 'newFileId');
        const originalPosition = existingFilesMap.get(originalFileId);
        if (originalPosition === undefined) {
            continue;
        }

        const previous = index.files[originalPosition];
        const fileItem = createFileRecord(
            newFileId,
            hasMetadata(operation.metadata) ? operation.metadata : previous.metadata,
        );

        if (originalFileId !== newFileId) {
            const targetPosition = existingFilesMap.get(newFileId);
            if (targetPosition !== undefined && targetPosition !== originalPosition) {
                removedPositions.add(targetPosition);
                existingFilesMap.delete(newFileId);
            }
            existingFilesMap.delete(originalFileId);
            existingFilesMap.set(newFileId, originalPosition);
        }

        if (getTimestamp(previous) !== getTimestamp(fileItem)) {
            needsReorder = true;
        }
        index.files[originalPosition] = fileItem;
        movedCount++;
    }

    if (removedPositions.size > 0) {
        index.files = index.files.filter((_file, position) =>
            !removedPositions.has(position)
        );
    }
    if (needsReorder) {
        index.files.sort((left, right) =>
            getTimestamp(right) - getTimestamp(left)
        );
    }

    return movedCount;
}

/**
 * Apply a single queued operation to an in-memory index.
 *
 * @param {IndexMemory} index
 * @param {string} type
 * @param {Record<string, any>} data
 * @returns {{added: boolean, updated: boolean}|boolean|{addedCount: number, updatedCount: number}|number|null}
 */
export function applyIndexOperationToMemory(index, type, data) {
    requireIndex(index);
    if (typeof type !== 'string') {
        throw new TypeError('operation type must be a string');
    }
    requireRecord(data, 'operation data');

    switch (type) {
        case 'add':
            return applyAddOperation(index, /** @type {AddIndexOperationData} */ (data));
        case 'remove':
            return applyRemoveOperation(index, /** @type {RemoveIndexOperationData} */ (data));
        case 'move':
            return applyMoveOperation(index, /** @type {MoveIndexOperationData} */ (data));
        case 'batch_add':
            return applyBatchAddOperation(index, /** @type {BatchAddIndexOperationData} */ (data));
        case 'batch_remove':
            return applyBatchRemoveOperation(index, /** @type {BatchRemoveIndexOperationData} */ (data));
        case 'batch_move':
            return applyBatchMoveOperation(index, /** @type {BatchMoveIndexOperationData} */ (data));
        default:
            if (!INDEX_OPERATION_TYPES.has(type)) {
                console.warn(`Unknown pending operation type: ${String(type)}`);
            }
            return null;
    }
}
