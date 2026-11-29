import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { saveChunkedIndex } from '../../functions/utils/indexManager.js';

export class HybridTestD1 {
    constructor() {
        this.raw = new DatabaseSync(':memory:');
        this.raw.exec(fs.readFileSync(new URL('../../database/index.sql', import.meta.url), 'utf8'));
        this.apiCalls = 0;
        this.batchSizes = [];
        this.preparedSql = [];
        this.failWrites = false;
        this.batchHook = null;
    }

    prepare(sql) {
        this.preparedSql.push(sql);
        return new HybridTestStatement(this, sql);
    }

    async batch(statements) {
        this.apiCalls++;
        this.batchSizes.push(statements.length);
        if (statements.length > 100) throw new Error('fixture D1 statement budget exceeded');
        if (this.batchHook) await this.batchHook(statements);
        if (this.failWrites && statements.some(statement => /(?:INSERT INTO|DELETE FROM)\s+file_index/i.test(statement.sql))) {
            throw new Error('fixture D1 mutation failure');
        }
        this.raw.exec('BEGIN');
        try {
            const results = statements.map(statement => statement.execute());
            this.raw.exec('COMMIT');
            return results;
        } catch (error) {
            this.raw.exec('ROLLBACK');
            throw error;
        }
    }

    activate() {
        this.raw.exec(fs.readFileSync(new URL('../../database/index-hybrid.sql', import.meta.url), 'utf8'));
    }

    close() {
        this.raw.close();
    }
}

class HybridTestStatement {
    constructor(db, sql, params = []) {
        this.db = db;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        if (params.length > 100) throw new Error('fixture D1 binding budget exceeded');
        return new HybridTestStatement(this.db, this.sql, params);
    }

    execute() {
        const statement = this.db.raw.prepare(this.sql);
        if (statement.columns().length) {
            return { success: true, results: statement.all(...this.params) };
        }
        return { success: true, meta: statement.run(...this.params) };
    }

    async all() {
        this.db.apiCalls++;
        return this.execute();
    }

    async first() {
        this.db.apiCalls++;
        return this.db.raw.prepare(this.sql).get(...this.params) || null;
    }

    async run() {
        this.db.apiCalls++;
        return this.execute();
    }
}

export class HybridTestKv {
    constructor() {
        this.values = new Map();
        this.metadata = new Map();
        this.getCalls = [];
        this.putCalls = [];
        this.deleteCalls = [];
        this.listCalls = [];
        this.listHook = null;
    }

    async get(key) {
        this.getCalls.push(key);
        return this.values.get(key) ?? null;
    }

    async getWithMetadata(key) {
        if (Array.isArray(key)) {
            return new Map(await Promise.all(key.map(async id => [id, await this.getWithMetadata(id)])));
        }
        return { value: this.values.get(key) ?? null, metadata: this.metadata.get(key) ?? null };
    }

    async put(key, value, options = {}) {
        this.putCalls.push(key);
        this.values.set(key, value);
        if (options.metadata) this.metadata.set(key, options.metadata);
    }

    async delete(key) {
        this.deleteCalls.push(key);
        this.values.delete(key);
        this.metadata.delete(key);
    }

    async list(options = {}) {
        this.listCalls.push(options);
        if (this.listHook) await this.listHook(options);
        const names = [...this.values.keys()].filter(key => key.startsWith(options.prefix || '')).sort();
        const start = Number(options.cursor) || 0;
        const limit = Number(options.limit) || 1000;
        const page = names.slice(start, start + limit);
        const next = start + page.length;
        return {
            keys: page.map(name => ({ name, metadata: this.metadata.get(name) })),
            list_complete: next >= names.length,
            cursor: next < names.length ? String(next) : null,
        };
    }

    indexSnapshot() {
        return [...this.values].filter(([key]) =>
            key === 'manage@index' || key === 'manage@index@meta' ||
            key.startsWith('manage@index_') || key.startsWith('manage@index@bucket_'));
    }
}

export function hybridMetadata(id, timestamp = 100, overrides = {}) {
    const slash = id.lastIndexOf('/');
    return {
        FileName: slash === -1 ? id : id.slice(slash + 1),
        Directory: slash === -1 ? '' : id.slice(0, slash + 1),
        FileType: 'image/jpeg',
        FileSize: 1,
        FileSizeBytes: 1048576,
        Channel: 'CloudflareR2',
        ChannelName: 'R2_env',
        ListType: '',
        Label: 'everyone',
        Tags: [],
        TimeStamp: timestamp,
        ...overrides,
    };
}

export async function createHybridFixture(files = []) {
    const kv = new HybridTestKv();
    const indexDb = new HybridTestD1();
    const pending = [];
    const env = { img_url: kv, img_index: indexDb };
    const context = { env, waitUntil: promise => pending.push(Promise.resolve(promise)) };
    for (const file of files) {
        await kv.put(file.id, 'source-reference', { metadata: file.metadata });
    }
    await saveChunkedIndex({ ...context, env: { img_url: kv } }, {
        files,
        totalCount: files.length,
        lastUpdated: 100,
        lastOperationId: null,
    });
    await Promise.all(pending);
    indexDb.activate();
    return { kv, indexDb, env, context, pending };
}
