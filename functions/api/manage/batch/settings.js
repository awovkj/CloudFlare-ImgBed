/**
 * BatchSettingsAPI - 批量读取系统设置的 API 端点
 * 
 * 读取所有 `manage@` 前缀的设置（排除索引相关键）
 * 用于备份功能获取系统设置数据
 */

import { getDatabase } from '../../../utils/databaseAdapter.js';

// CORS 跨域响应头
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

/**
 * 创建 JSON 响应
 * @param {Object} data - 响应数据
 * @param {number} status - HTTP 状态码
 * @returns {Response}
 */
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders,
    },
  });
}

/**
 * 创建错误响应
 * @param {string} message - 错误消息
 * @param {number} status - HTTP 状态码
 * @returns {Response}
 */
function errorResponse(message, status = 400) {
  return jsonResponse({ success: false, error: message }, status);
}

/**
 * 检查键是否为索引相关键或会话键（需要排除）
 * 
 * 排除的键模式：
 * - manage@index (主索引)
 * - manage@index_* (索引分块)
 * - manage@index@meta (索引元数据)
 * - manage@indexMeta (旧版索引元数据)
 * - manage@session@* (会话数据)
 * 
 * @param {string} key - KV 键名
 * @returns {boolean} 是否为需要排除的键
 */
function isIndexRelatedKey(key) {
  // 精确匹配 manage@index
  if (key === 'manage@index') {
    return true;
  }
  
  // 匹配 manage@index_ 开头的分块键 (manage@index_0, manage@index_1, ...)
  if (key.startsWith('manage@index_')) {
    return true;
  }
  
  // 匹配 manage@index@ 开头的元数据键 (manage@index@meta, manage@index@operation_*)
  if (key.startsWith('manage@index@')) {
    return true;
  }
  
  // 匹配旧版索引元数据键
  if (key === 'manage@indexMeta') {
    return true;
  }

  // 匹配会话数据键 (manage@session@*)
  if (key.startsWith('manage@session@')) {
    return true;
  }
  
  return false;
}

/**
 * 从键名中移除 manage@ 前缀
 * 
 * @param {string} key - 完整的 KV 键名
 * @returns {string} 移除前缀后的键名
 */
function stripManagePrefix(key) {
  const prefix = 'manage@';
  if (key.startsWith(prefix)) {
    return key.slice(prefix.length);
  }
  return key;
}

async function listKeysForPrefix(db, prefix) {
  const keys = new Set();
  let cursor = null;
  const seenCursors = new Set();

  do {
    const listOptions = {
      prefix,
      limit: 1000,
    };

    if (cursor) {
      listOptions.cursor = cursor;
    }

    const listResult = await db.list(listOptions);
    if (!listResult || !Array.isArray(listResult.keys)) {
      throw new Error(`Database list operation failed for prefix ${prefix}`);
    }

    for (const item of listResult.keys) {
      if (item && typeof item.name === 'string' && item.name) {
        keys.add(item.name);
      }
    }

    const nextCursor = listResult.cursor || null;
    if (listResult.list_complete === false && !nextCursor) {
      throw new Error(`Database list operation reported incomplete results without a cursor for prefix ${prefix}`);
    }
    if (nextCursor !== null) {
      if (typeof nextCursor !== 'string') {
        throw new Error(`Database list operation returned an invalid cursor for prefix ${prefix}`);
      }
      if (seenCursors.has(nextCursor)) {
        throw new Error(`Database list cursor did not advance for prefix ${prefix}`);
      }
      seenCursors.add(nextCursor);
    }
    cursor = nextCursor;
  } while (cursor);

  return keys;
}

/**
 * 处理 GET 请求 - 读取所有系统设置
 * 
 * @param {Object} context - Cloudflare Workers 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestGet(context) {
  const { env } = context;

  try {
    // 获取数据库实例（认证已由 _middleware.js 处理）
    const db = getDatabase(env);

    const allKeys = new Set();
    for (const prefix of ['manage@sysConfig@', 'manage@']) {
      const keys = await listKeysForPrefix(db, prefix);
      for (const key of keys) {
        allKeys.add(key);
      }
    }

    const settings = {};
    const readErrors = [];

    for (const key of [...allKeys].sort()) {
      // 跳过索引相关键
      if (isIndexRelatedKey(key)) {
        continue;
      }

      // 读取设置值
      try {
        const value = await db.get(key);

        if (value === null || value === undefined) {
          throw new Error('Setting value is missing');
        }

        // 尝试解析 JSON，如果失败则保留原始字符串
        let parsedValue;
        try {
          parsedValue = JSON.parse(value);
        } catch {
          parsedValue = value;
        }

        // 使用移除前缀后的键名
        const settingKey = stripManagePrefix(key);
        settings[settingKey] = parsedValue;
      } catch (valueError) {
        console.error(`Failed to read value for ${key}:`, valueError);
        readErrors.push({
          key,
          error: valueError?.message || String(valueError),
        });
      }
    }

    if (readErrors.length > 0) {
      return jsonResponse({
        success: false,
        error: `Failed to read ${readErrors.length} setting(s)`,
        errors: readErrors.slice(0, 10),
      }, 500);
    }

    // 返回成功响应
    return jsonResponse({
      success: true,
      settings,
    });

  } catch (error) {
    console.error('Error in BatchSettingsAPI:', error);
    return errorResponse(`Database read error: ${error.message}`, 500);
  }
}

/**
 * 处理 OPTIONS 请求 - CORS 预检
 * 
 * @returns {Response}
 */
export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

/**
 * 默认请求处理器
 * 
 * @param {Object} context - Cloudflare Workers 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const { request } = context;
  
  if (request.method === 'GET') {
    return onRequestGet(context);
  }
  
  if (request.method === 'OPTIONS') {
    return onRequestOptions();
  }
  
  return errorResponse('Method not allowed', 405);
}
