/**
 * BatchIndexFinalizeAPI - finalize a chunked legacy KV index rebuild.
 *
 * Chunks are validated completely before the current index is touched. The
 * replacement snapshot is then published through saveChunkedIndex(), whose
 * metadata write is the commit point, so a failed bucket write cannot leave
 * metadata pointing at incomplete data.
 */

import { getDatabase } from '../../../../utils/databaseAdapter.js';
import { saveChunkedIndex } from '../../../../utils/indexManager.js';
import { getIndexDb } from '../../../../utils/indexSql.js';
import { getIndexCoverage } from '../../../../utils/indexMode.js';

const MAX_RECORDS_PER_CHUNK = 10000;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders,
    },
  });
}

function errorResponse(message, status = 400, details = null) {
  const responseData = { success: false, error: message };
  if (details) {
    responseData.details = details;
  }
  return jsonResponse(responseData, status);
}

function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return false;
  }
  if (sessionId.length > 100) {
    return false;
  }
  return /^[a-zA-Z0-9_-]+$/.test(sessionId);
}

function validateRequestBody(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be a JSON object' };
  }

  if (!isValidSessionId(body.sessionId)) {
    return { valid: false, error: 'sessionId must be a valid alphanumeric string' };
  }

  if (!Number.isSafeInteger(body.totalChunks) || body.totalChunks < 0) {
    return { valid: false, error: 'totalChunks must be a non-negative integer' };
  }

  if (!Number.isSafeInteger(body.totalFiles) || body.totalFiles < 0) {
    return { valid: false, error: 'totalFiles must be a non-negative integer' };
  }

  if (body.checksum !== undefined && body.checksum !== null &&
      typeof body.checksum !== 'string') {
    return { valid: false, error: 'checksum must be a string if provided' };
  }

  return { valid: true };
}

function parseChunkId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function validateChunkData(chunkData, expectedChunkId, sessionId) {
  if (!chunkData || typeof chunkData !== 'object' || !Array.isArray(chunkData.data)) {
    return 'chunk data must be an object containing a data array';
  }
  if (chunkData.data.length > MAX_RECORDS_PER_CHUNK) {
    return `chunk ${expectedChunkId} exceeds the maximum record count`;
  }

  const actualChunkId = parseChunkId(chunkData.chunkId);
  if (actualChunkId === null) {
    return 'chunkId must be a non-negative integer';
  }
  if (actualChunkId !== expectedChunkId) {
    return `chunkId ${actualChunkId} does not match the requested chunk ${expectedChunkId}`;
  }

  if (chunkData.sessionId !== undefined && chunkData.sessionId !== sessionId) {
    return `chunk ${expectedChunkId} belongs to a different session`;
  }

  if (chunkData.recordCount !== undefined &&
      (!Number.isSafeInteger(chunkData.recordCount) ||
       chunkData.recordCount !== chunkData.data.length)) {
    return `recordCount for chunk ${expectedChunkId} does not match its data length`;
  }

  return null;
}

async function readAllChunks(db, sessionId, totalChunks) {
  const chunks = [];
  const missingChunks = [];
  const invalidChunks = [];
  const readErrors = [];

  for (let chunkId = 0; chunkId < totalChunks; chunkId++) {
    const chunkKey = `chunk_${sessionId}_${chunkId}`;

    try {
      const chunkDataStr = await db.get(chunkKey);

      if (!chunkDataStr) {
        missingChunks.push(chunkId);
        continue;
      }

      let chunkData;
      try {
        chunkData = JSON.parse(chunkDataStr);
      } catch {
        invalidChunks.push(chunkId);
        continue;
      }

      const validationError = validateChunkData(chunkData, chunkId, sessionId);
      if (validationError) {
        invalidChunks.push(chunkId);
        console.warn(`Invalid index chunk ${chunkKey}: ${validationError}`);
        continue;
      }

      chunks.push({
        chunkId,
        data: chunkData.data,
        recordCount: chunkData.recordCount ?? chunkData.data.length,
      });
    } catch (error) {
      console.error(`Error reading chunk ${chunkId}:`, error);
      readErrors.push({
        chunkId,
        error: error?.message || String(error),
      });
    }
  }

  if (missingChunks.length > 0 || invalidChunks.length > 0 || readErrors.length > 0) {
    const errors = [];
    if (missingChunks.length > 0) {
      errors.push(`Missing chunks: ${missingChunks.join(', ')}`);
    }
    if (invalidChunks.length > 0) {
      errors.push(`Invalid chunks: ${invalidChunks.join(', ')}`);
    }
    if (readErrors.length > 0) {
      errors.push(`Failed to read chunks: ${readErrors.map(item => item.chunkId).join(', ')}`);
    }
    return {
      success: false,
      error: errors.join('; '),
      missingChunks,
      invalidChunks,
      readErrors,
    };
  }

  return { success: true, chunks };
}

function assembleChunks(chunks) {
  const allFiles = [];
  for (const chunk of chunks) {
    allFiles.push(...chunk.data);
  }
  return allFiles;
}

function validateAssembledFiles(files, totalFiles) {
  if (files.length !== totalFiles) {
    return `File count mismatch: expected ${totalFiles}, got ${files.length}`;
  }

  const seenIds = new Set();
  for (const file of files) {
    if (!file || typeof file !== 'object' ||
        typeof file.id !== 'string' || file.id.length === 0) {
      return 'Each index record must contain a non-empty string id';
    }
    if (seenIds.has(file.id)) {
      return `Duplicate file id in rebuild: ${file.id}`;
    }
    seenIds.add(file.id);
  }

  return null;
}

async function cleanupChunks(db, sessionId, totalChunks) {
  const deletePromises = [];

  for (let chunkId = 0; chunkId < totalChunks; chunkId++) {
    const chunkKey = `chunk_${sessionId}_${chunkId}`;
    deletePromises.push(
      db.delete(chunkKey).catch(error => {
        console.warn(`Failed to delete chunk ${chunkKey}:`, error);
      })
    );
  }

  await Promise.all(deletePromises);
  console.log(`Cleaned up ${totalChunks} temporary chunks for session ${sessionId}`);
}

async function publishIndex(context, files) {
  const lastUpdated = Date.now();
  const saved = await saveChunkedIndex(context, {
    files,
    lastUpdated,
    totalCount: files.length,
    lastOperationId: null,
  });

  return saved
    ? { success: true, lastUpdated }
    : { success: false };
}

async function getDedicatedIndexConflict(env) {
  const indexDb = getIndexDb(env);
  if (!indexDb) return null;

  let coverage;
  try {
    coverage = await getIndexCoverage(indexDb);
  } catch (error) {
    return errorResponse(
      'Unable to verify the dedicated index state; refusing to overwrite the KV index',
      503,
      error.message
    );
  }

  if (coverage.mode === 'hybrid' || coverage.ready) {
    return errorResponse(
      'The legacy KV index cannot be finalized while the dedicated D1 index is active',
      409,
      'Use the dedicated index rebuild workflow instead.'
    );
  }

  return null;
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return errorResponse('Invalid JSON in request body', 400);
    }

    const validation = validateRequestBody(body);
    if (!validation.valid) {
      return errorResponse('Invalid request body', 400, validation.error);
    }

    const { sessionId, totalChunks, totalFiles } = body;

    if ((totalChunks === 0) !== (totalFiles === 0)) {
      return errorResponse(
        'totalChunks and totalFiles must both be zero or both be positive',
        400
      );
    }

    const dedicatedIndexConflict = await getDedicatedIndexConflict(env);
    if (dedicatedIndexConflict) {
      return dedicatedIndexConflict;
    }

    const db = getDatabase(env);
    if (!db) {
      return errorResponse('Database is not configured', 500);
    }

    let allFiles = [];
    if (totalChunks > 0) {
      const chunksResult = await readAllChunks(db, sessionId, totalChunks);
      if (!chunksResult.success) {
        const status = chunksResult.readErrors?.length > 0 ? 503 : 400;
        return errorResponse('Failed to read chunks', status, chunksResult.error);
      }

      allFiles = assembleChunks(chunksResult.chunks);
      const fileValidationError = validateAssembledFiles(allFiles, totalFiles);
      if (fileValidationError) {
        return errorResponse('Invalid index rebuild', 400, fileValidationError);
      }
    }

    const saveResult = await publishIndex(context, allFiles);
    if (!saveResult.success) {
      return errorResponse('Failed to publish index', 500);
    }

    if (totalChunks > 0) {
      const cleanup = cleanupChunks(db, sessionId, totalChunks);
      if (typeof context.waitUntil === 'function') {
        context.waitUntil(cleanup);
      } else {
        await cleanup;
      }
    }

    return jsonResponse({
      success: true,
      indexedCount: allFiles.length,
      lastUpdated: saveResult.lastUpdated,
    });

  } catch (error) {
    console.error('Error in BatchIndexFinalizeAPI:', error);
    return errorResponse(`Server error: ${error.message}`, 500);
  }
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

export async function onRequest(context) {
  const { request } = context;

  if (request.method === 'POST') {
    return onRequestPost(context);
  }

  if (request.method === 'OPTIONS') {
    return onRequestOptions();
  }

  return errorResponse('Method not allowed', 405);
}
