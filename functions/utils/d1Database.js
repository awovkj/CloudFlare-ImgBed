/**
 * D1 数据库操作工具类
 * 优化：缓存 prepared statements，减少重复解析开销
 */
class D1Database {
    constructor(db, now) {
        this.db = db;
        this.now = now || Date.now;
        this._stmtCache = new Map();
    }

    _prepare(sql) {
        if (!this._stmtCache.has(sql)) {
            this._stmtCache.set(sql, this.db.prepare(sql));
        }
        return this._stmtCache.get(sql);
    }
}

// ==================== 文件操作 ====================

/**
 * 保存文件记录 (替代 KV.put)
 */
D1Database.prototype.putFile = function(fileId, value, options) {
    value = value || '';
    options = options || {};
    var metadata = options.metadata || {};
    var fields = this.extractMetadataFields(metadata);
    
    return this._prepare(
        'INSERT OR REPLACE INTO files (id, value, metadata, file_name, file_type, file_size, upload_ip, upload_address, list_type, timestamp, label, directory, channel, channel_name, tg_file_id, tg_chat_id, tg_bot_token, is_chunked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(fileId, value, JSON.stringify(metadata), fields.fileName, fields.fileType, fields.fileSize, fields.uploadIP, fields.uploadAddress, fields.listType, fields.timestamp, fields.label, fields.directory, fields.channel, fields.channelName, fields.tgFileId, fields.tgChatId, fields.tgBotToken, fields.isChunked).run();
};

/**
 * 获取文件记录 (替代 KV.get)
 */
D1Database.prototype.getFile = function(fileId) {
    var self = this;
    return this._prepare('SELECT * FROM files WHERE id = ?').bind(fileId).first().then(function(result) {
        if (!result) return null;
        var metadata = JSON.parse(result.metadata || '{}');
        var envelope = metadata.__imgbedInternal;
        if (envelope && envelope.marker === 'kv-expiry-v1' && self.now() >= envelope.expiresAt) {
            return self.deleteFile(fileId).then(function() { return null; });
        }
        if (envelope && envelope.marker === 'kv-expiry-v1') delete metadata.__imgbedInternal;
        return {
            value: result.value,
            metadata: metadata
        };
    });
};

D1Database.prototype.getFileWithMetadata = function(fileId) {
    return this.getFile(fileId);
};

D1Database.prototype.deleteFile = function(fileId) {
    return this._prepare('DELETE FROM files WHERE id = ?').bind(fileId).run();
};

/**
 * 列出文件 (替代 KV.list)
 */
D1Database.prototype.listFiles = function(options) {
    options = options || {};
    var self = this;
    var prefix = options.prefix || '';
    var limit = options.limit || 1000;
    var cursor = options.cursor || null;
    
    var query = "SELECT id, metadata FROM files WHERE (json_extract(metadata, '$.__imgbedInternal.marker') IS NULL OR json_extract(metadata, '$.__imgbedInternal.marker') != ? OR json_extract(metadata, '$.__imgbedInternal.expiresAt') IS NULL OR CAST(json_extract(metadata, '$.__imgbedInternal.expiresAt') AS INTEGER) > ?)";
    var params = ['kv-expiry-v1', this.now()];
    
    if (prefix) {
        // D1 limits LIKE/GLOB patterns to 50 bytes. Parameter-length prefix
        // comparison keeps long KV-style prefixes valid.
        query += ' AND substr(id, 1, ?) = ?';
        params.push(prefix.length, prefix);
    }
    
    if (cursor) {
        query += ' AND';
        query += ' id > ?';
        params.push(cursor);
    }
    
    query += ' ORDER BY id LIMIT ?';
    params.push(limit + 1);
    
    var stmt = this._prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var results = response.results || [];
        var hasMore = results.length > limit;
        if (hasMore) results.pop();

        return {
            keys: results.map(function(row) {
                var metadata = JSON.parse(row.metadata || '{}');
                var env = metadata.__imgbedInternal;
                if (env && env.marker === 'kv-expiry-v1') delete metadata.__imgbedInternal;
                return { name: row.id, metadata: metadata };
            }),
            cursor: hasMore && results.length > 0 ? results[results.length - 1].id : null,
            list_complete: !hasMore
        };
    });
};

// ==================== 设置操作 ====================

/**
 * 保存设置 (替代 KV.put)
 */
D1Database.prototype.putSetting = function(key, value, category) {
    if (!category && key.startsWith('manage@sysConfig@')) {
        category = key.split('@')[2];
    }
    return this._prepare('INSERT OR REPLACE INTO settings (key, value, category) VALUES (?, ?, ?)').bind(key, value, category).run();
};

D1Database.prototype.getSetting = function(key) {
    return this._prepare('SELECT value FROM settings WHERE key = ?').bind(key).first().then(function(result) {
        return result ? result.value : null;
    });
};

D1Database.prototype.deleteSetting = function(key) {
    return this._prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
};

D1Database.prototype.listSettings = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var limit = options.limit || 1000;
    var cursor = options.cursor || null;
    
    var query = 'SELECT key, value FROM settings';
    var params = [];
    
    if (prefix) {
        query += ' WHERE substr(key, 1, ?) = ?';
        params.push(prefix.length, prefix);
    }

    if (cursor) {
        query += prefix ? ' AND' : ' WHERE';
        query += ' key > ?';
        params.push(cursor);
    }
    
    query += ' ORDER BY key LIMIT ?';
    params.push(limit + 1);
    
    var stmt = this._prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var rows = response.results || [];
        var hasMore = rows.length > limit;
        if (hasMore) rows.pop();
        return {
            keys: rows.map(function(row) {
                return { name: row.key, value: row.value };
            }),
            cursor: hasMore && rows.length > 0 ? rows[rows.length - 1].key : null,
            list_complete: !hasMore
        };
    });
};

// ==================== 索引操作 ====================

/**
 * 保存索引操作记录
 */
D1Database.prototype.putIndexOperation = function(operationId, operation) {
    return this._prepare('INSERT OR REPLACE INTO index_operations (id, type, timestamp, data) VALUES (?, ?, ?, ?)').bind(operationId, operation.type, operation.timestamp, JSON.stringify(operation.data)).run();
};

D1Database.prototype.getIndexOperation = function(operationId) {
    return this._prepare('SELECT * FROM index_operations WHERE id = ?').bind(operationId).first().then(function(result) {
        if (!result) return null;
        return {
            type: result.type,
            timestamp: result.timestamp,
            data: JSON.parse(result.data)
        };
    });
};

D1Database.prototype.deleteIndexOperation = function(operationId) {
    return this._prepare('DELETE FROM index_operations WHERE id = ?').bind(operationId).run();
};

D1Database.prototype.listIndexOperations = function(options) {
    options = options || {};
    var limit = options.limit || 1000;
    var processed = options.processed;
    
    var query = 'SELECT * FROM index_operations';
    var params = [];
    
    if (processed !== null && processed !== undefined) {
        query += ' WHERE processed = ?';
        params.push(processed);
    }
    
    query += ' ORDER BY timestamp LIMIT ?';
    params.push(limit);
    
    var stmt = this._prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        return (response.results || []).map(function(row) {
            return {
                id: row.id,
                type: row.type,
                timestamp: row.timestamp,
                data: JSON.parse(row.data),
                processed: row.processed
            };
        });
    });
};

// ==================== 工具方法 ====================

/**
 * 从metadata中提取字段用于索引
 */
D1Database.prototype.extractMetadataFields = function(metadata) {
    return {
        fileName: metadata.FileName || null,
        fileType: metadata.FileType || null,
        fileSize: metadata.FileSize || null,
        uploadIP: metadata.UploadIP || null,
        uploadAddress: metadata.UploadAddress || null,
        listType: metadata.ListType || null,
        timestamp: metadata.TimeStamp || null,
        label: metadata.Label || null,
        directory: metadata.Directory || null,
        channel: metadata.Channel || null,
        channelName: metadata.ChannelName || null,
        tgFileId: metadata.TgFileId || null,
        tgChatId: metadata.TgChatId || null,
        tgBotToken: metadata.TgBotToken || null,
        isChunked: metadata.IsChunked || false
    };
};

// ==================== 通用方法 ====================

/**
 * 通用的put方法，根据key类型自动选择存储位置
 */
D1Database.prototype.put = function(key, value, options) {
    options = options || {};

    if (key.startsWith('manage@sysConfig@')) {
        return this.putSetting(key, value);
    } else if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        var operation = JSON.parse(value);
        return this.putIndexOperation(operationId, operation);
    } else {
        if (options.expirationTtl !== undefined || options.expiration !== undefined) {
            options = Object.assign({}, options, { metadata: Object.assign({}, options.metadata || {}) });
            options.metadata.__imgbedInternal = { marker: 'kv-expiry-v1', expiresAt: options.expiration !== undefined
                ? options.expiration * 1000
                : this.now() + options.expirationTtl * 1000 };
        }
        return this.putFile(key, value, options);
    }
};

/**
 * 通用的get方法，根据key类型自动选择获取位置
 */
D1Database.prototype.get = function(key) {
    var self = this;

    if (key.startsWith('manage@sysConfig@')) {
        return this.getSetting(key);
    } else if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        return this.getIndexOperation(operationId).then(function(operation) {
            return operation ? JSON.stringify(operation) : null;
        });
    } else {
        return this.getFile(key).then(function(file) {
            return file ? file.value : null;
        });
    }
};

/**
 * 通用的getWithMetadata方法
 */
D1Database.prototype.getWithMetadata = function(key) {
    var self = this;

    if (key.startsWith('manage@sysConfig@')) {
        return this.getSetting(key).then(function(value) {
            return value ? { value: value, metadata: {} } : null;
        });
    } else {
        return this.getFileWithMetadata(key);
    }
};

/** Read file metadata in one API batch while retaining KV-style expiry. */
D1Database.prototype.getManyWithMetadata = async function(keys) {
    var records = new Map(keys.map(function(key) { return [key, null]; }));
    var statements = [];
    for (var offset = 0; offset < keys.length; offset += 100) {
        var batch = keys.slice(offset, offset + 100);
        var statement = this._prepare(
            'SELECT id, value, metadata FROM files WHERE id IN (' + batch.map(function() { return '?'; }).join(',') + ')'
        );
        statements.push(statement.bind.apply(statement, batch));
    }
    if (statements.length === 0) return records;
    var responses = typeof this.db.batch === 'function'
        ? await this.db.batch(statements)
        : await Promise.all(statements.map(function(statement) { return statement.all(); }));
    for (var response of responses) {
        for (var row of response.results || []) {
            var metadata = JSON.parse(row.metadata || '{}');
            var envelope = metadata.__imgbedInternal;
            if (envelope && envelope.marker === 'kv-expiry-v1') {
                if (this.now() >= envelope.expiresAt) continue;
                delete metadata.__imgbedInternal;
            }
            records.set(row.id, { value: row.value, metadata: metadata });
        }
    }
    return records;
};

/** Delete KV-style records in bounded native batches. */
D1Database.prototype.deleteMany = async function(keys) {
    var groups = [
        { table: 'files', column: 'id', entries: [] },
        { table: 'settings', column: 'key', entries: [] },
        { table: 'index_operations', column: 'id', entries: [] },
    ];
    for (var key of keys) {
        if (key.startsWith('manage@sysConfig@')) {
            groups[1].entries.push({ key: key, id: key });
        }
        else if (key.startsWith('manage@index@operation_')) {
            groups[2].entries.push({
                key: key,
                id: key.slice('manage@index@operation_'.length)
            });
        } else groups[0].entries.push({ key: key, id: key });
    }
    var batches = [];
    for (var group of groups) {
        for (var offset = 0; offset < group.entries.length; offset += 100) {
            var entries = group.entries.slice(offset, offset + 100);
            var ids = entries.map(function(entry) { return entry.id; });
            batches.push({
                statement: this._prepare('DELETE FROM ' + group.table + ' WHERE ' + group.column +
                    ' IN (' + ids.map(function() { return '?'; }).join(',') + ')').bind(...ids),
                entries: entries
            });
        }
    }
    var results = new Map(keys.map(function(key) {
        return [key, { success: false }];
    }));
    for (var batchOffset = 0; batchOffset < batches.length; batchOffset += 100) {
        var batch = batches.slice(batchOffset, batchOffset + 100);
        try {
            if (typeof this.db.batch === 'function') {
                // A native D1 batch is transactional. A failed batch commits
                // none of its DELETE statements, while earlier project-level
                // batches remain committed.
                await this.db.batch(batch.map(function(item) { return item.statement; }));
                for (var item of batch) {
                    for (var entry of item.entries) {
                        results.set(entry.key, { success: true });
                    }
                }
            } else {
                for (var item of batch) {
                    try {
                        await item.statement.run();
                        for (var entry of item.entries) {
                            results.set(entry.key, { success: true });
                        }
                    } catch (error) {
                        for (var entry of item.entries) {
                            results.set(entry.key, { success: false, error: error });
                        }
                    }
                }
            }
        } catch (error) {
            // The current native batch rolled back atomically. Later project
            // batches were never attempted, so report the same first failure
            // instead of leaving those keys with an empty false result.
            for (var pending of batches.slice(batchOffset)) {
                for (var entry of pending.entries) {
                    if (!results.get(entry.key)?.success) {
                        results.set(entry.key, { success: false, error: error });
                    }
                }
            }
            var detailedError = new Error(String(error?.message || error || 'D1 batch delete failed'));
            detailedError.cause = error;
            detailedError.deleteManyResults = results;
            throw detailedError;
        }
    }
    return results;
};

/**
 * 通用的delete方法
 */
D1Database.prototype.delete = function(key) {
    if (key.startsWith('manage@sysConfig@')) {
        return this.deleteSetting(key);
    } else if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        return this.deleteIndexOperation(operationId);
    } else {
        return this.deleteFile(key);
    }
};

/**
 * 通用的list方法
 */
D1Database.prototype.list = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var self = this;

    if (prefix.startsWith('manage@sysConfig@')) {
        return this.listSettings(options);
    } else if (prefix.startsWith('manage@index@operation_')) {
        return this.listIndexOperations(options).then(function(operations) {
            var keys = operations.map(function(op) {
                return {
                    name: 'manage@index@operation_' + op.id
                };
            });
            return { keys: keys };
        });
    } else {
        return this.listFiles(options);
    }
};

// 导出构造函数
export { D1Database };
