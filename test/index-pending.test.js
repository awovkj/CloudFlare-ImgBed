import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
    INDEX_OPERATION_KEY_PREFIX,
    INDEX_PENDING_KEY,
    INDEX_PENDING_MAX_WRITE_BATCHES,
    appendPendingOperation,
    appendPendingOperations,
    createIndexOperation,
    flushPendingOperations,
    readLegacyIndexOperations,
    readPendingOperations,
    splitIndexOperationForD1,
} from '../functions/utils/indexPending.js';
import { queryIndex } from '../functions/utils/indexQuery.js';
import {
    INDEX_RECEIPT_RETENTION_MS,
    buildIndexOperationBatchStatements,
    getAppliedIndexOperationIds,
    markIndexReady,
} from '../functions/utils/indexSql.js';

const indexSchema = fs.readFileSync(
    new URL('../database/index.sql', import.meta.url),
    'utf8'
);

class TestStatement {
    constructor(db, sql, params = []) {
        this.db = db;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        return new TestStatement(this.db, this.sql, params);
    }

    all() {
        this.db.recordApiCall();
        return {
            success: true,
            results: this.db.raw.prepare(this.sql).all(...this.params),
        };
    }

    first() {
        this.db.recordApiCall();
        return this.db.raw.prepare(this.sql).get(...this.params) ?? null;
    }

    run() {
        this.db.recordApiCall();
        return {
            success: true,
            meta: this.db.raw.prepare(this.sql).run(...this.params),
        };
    }
}

class TestD1 {
    constructor() {
        this.raw = new DatabaseSync(':memory:');
        this.raw.exec(indexSchema);
        this.appliedBatches = 0;
        this.batchSizes = [];
        this.apiCalls = 0;
        this.apiCallLimit = Infinity;
        this.inBatch = false;
    }

    recordApiCall() {
        if (this.inBatch) return;
        if (++this.apiCalls > this.apiCallLimit) throw new Error('D1 Free invocation exceeded 50 API queries');
    }

    prepare(sql) {
        return new TestStatement(this, sql);
    }

    async batch(statements) {
        this.recordApiCall();
        this.batchSizes.push(statements.length);
        this.raw.exec('BEGIN');
        this.inBatch = true;
        try {
            const results = statements.map(statement => /^\s*SELECT\b/i.test(statement.sql)
                ? statement.all() : statement.run());
            this.raw.exec('COMMIT');
            this.appliedBatches++;
            return results;
        } catch (error) {
            this.raw.exec('ROLLBACK');
            throw error;
        } finally {
            this.inBatch = false;
        }
    }

    close() {
        this.raw.close();
    }
}

class TestKv {
    constructor(entries = []) {
        this.values = new Map();
        this.metadata = new Map();
        this.putCount = 0;
        this.deleteCount = 0;
        this.putHook = null;
        this.deleteHook = null;
        for (const [name, value, metadata] of entries) {
            this.values.set(name, value);
            if (metadata) this.metadata.set(name, metadata);
        }
    }

    async put(name, value, options = {}) {
        this.putCount++;
        if (this.putHook) await this.putHook(name, value, options, this.putCount);
        this.values.set(name, value);
        if (options.metadata) this.metadata.set(name, options.metadata);
    }

    async get(name) {
        return this.values.get(name) ?? null;
    }

    async delete(name) {
        this.deleteCount++;
        if (this.deleteHook) await this.deleteHook(name, this.deleteCount);
        this.values.delete(name);
        this.metadata.delete(name);
    }

    async list(options = {}) {
        const prefix = options.prefix || '';
        const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
        const start = Number(options.cursor) || 0;
        const names = [...this.values.keys()]
            .filter(name => name.startsWith(prefix))
            .sort();
        const page = names.slice(start, start + limit);
        const next = start + page.length;
        return {
            keys: page.map(name => ({
                name,
                ...(this.metadata.has(name) ? { metadata: this.metadata.get(name) } : {}),
            })),
            cursor: next < names.length ? String(next) : null,
            list_complete: next >= names.length,
        };
    }
}

function queueValue(operations) {
    return JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        operations,
    });
}

async function createContext() {
    const kv = new TestKv();
    const db = new TestD1();
    await markIndexReady(db, {
        totalCount: 0,
        lastUpdated: Date.now(),
    });
    return {
        kv,
        db,
        context: { env: { img_url: kv, img_index: db } },
    };
}

function addOperation(id, fileId, timestamp) {
    return createIndexOperation('add', {
        fileId,
        metadata: {
            FileName: fileId,
            Directory: '',
            FileType: 'image/jpeg',
            FileSize: 0.1,
            TimeStamp: timestamp,
        },
    }, id, timestamp);
}

function removeOperation(id, fileId, timestamp) {
    return createIndexOperation('remove', { fileId }, id, timestamp);
}

function batchAddOperation(id, fileIds, timestamp) {
    return createIndexOperation('batch_add', {
        files: fileIds.map((fileId, index) => ({
            fileId,
            metadata: {
                FileName: fileId,
                Directory: 'history/',
                FileType: 'image/jpeg',
                FileSize: 0.1,
                TimeStamp: timestamp + index,
            },
        })),
    }, id, timestamp);
}

function batchMoveOperation(id, operations, timestamp) {
    return createIndexOperation('batch_move', { operations }, id, timestamp);
}

function insertIndexRows(db, fileIds) {
    const statement = db.raw.prepare(`
        INSERT INTO file_index (id, name, dir, ts)
        VALUES (?, ?, ?, 1)
    `);
    db.raw.exec('BEGIN');
    try {
        for (const fileId of fileIds) statement.run(fileId, fileId, 'history/');
        db.raw.exec('COMMIT');
    } catch (error) {
        db.raw.exec('ROLLBACK');
        throw error;
    }
}

function createKvWithOperations(count) {
    const names = Array.from(
        { length: count },
        (_, index) => `manage@index@operation_${String(index).padStart(4, '0')}`,
    );
    const listLimits = [];

    return {
        listLimits,
        async list(options = {}) {
            const start = Number(options.cursor) || 0;
            const limit = Math.min(1000, Number(options.limit) || 1000);
            listLimits.push(limit);
            const keys = names
                .slice(start, start + limit)
                .map(name => ({ name }));
            const next = start + keys.length;
            return {
                keys,
                cursor: next < names.length ? String(next) : null,
                list_complete: next >= names.length,
            };
        },
        async get(name) {
            const id = name.slice('manage@index@operation_'.length);
            return JSON.stringify({
                timestamp: Number(id),
                type: 'remove',
                data: { fileId: `file-${id}` },
            });
        },
    };
}

describe('bounded legacy index maintenance', () => {
    it('scans at most the requested number of legacy operation keys', async () => {
        const kv = createKvWithOperations(25);
        const operations = await readLegacyIndexOperations(
            { env: { img_url: kv } },
            { limit: 7 },
        );

        assert.equal(operations.length, 7);
        assert.deepEqual(
            operations.map(operation => operation.id),
            ['0000', '0001', '0002', '0003', '0004', '0005', '0006'],
        );
        assert.deepEqual(kv.listLimits, [7]);
    });

    it('keeps a durable operation journal when the single pending key is overwritten', async () => {
        const { kv, db, context } = await createContext();
        const operation = addOperation('journal-1', 'journal.jpg', 100);

        await appendPendingOperations(context, [operation]);
        kv.values.set(INDEX_PENDING_KEY, queueValue([]));

        const journals = await readLegacyIndexOperations(context);
        assert.deepEqual(journals.map(item => item.id), ['journal-1']);

        const result = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
        });
        assert.equal(result.success, true);
        assert.equal(result.skipped, false);
        assert.equal(result.processed, 1);
        assert.equal(result.legacyProcessed, 1);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 1);
        assert.equal(kv.values.has(`${INDEX_OPERATION_KEY_PREFIX}journal-1`), false);
    });

    it('applies queued operations by timestamp instead of raw queue order', async () => {
        const { kv, db, context } = await createContext();
        const add = addOperation('order-add', 'ordered.jpg', 100);
        const remove = removeOperation('order-remove', 'ordered.jpg', 200);
        kv.values.set(INDEX_PENDING_KEY, queueValue([remove, add]));

        const result = await flushPendingOperations(context, 10);

        assert.equal(result.success, true);
        assert.equal(result.processed, 2);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index WHERE id = ?')
                .get('ordered.jpg').count,
            0,
        );
    });

    it('preserves an operation appended by another isolate during a D1 batch', async () => {
        const { kv, db, context } = await createContext();
        const first = addOperation('during-first', 'first.jpg', 100);
        const second = addOperation('during-second', 'second.jpg', 200);
        kv.values.set(INDEX_PENDING_KEY, queueValue([first]));

        let injected = false;
        const originalBatch = db.batch.bind(db);
        db.batch = async statements => {
            const result = await originalBatch(statements);
            if (!injected) {
                injected = true;
                kv.values.set(INDEX_PENDING_KEY, queueValue([first, second]));
                kv.values.set(
                    `${INDEX_OPERATION_KEY_PREFIX}${second.id}`,
                    JSON.stringify(second),
                );
            }
            return result;
        };

        const firstFlush = await flushPendingOperations(context, 10);
        assert.equal(firstFlush.processed, 1);
        assert.equal(firstFlush.remaining, 1);
        assert.deepEqual(
            JSON.parse(kv.values.get(INDEX_PENDING_KEY)).operations.map(item => item.id),
            ['during-second'],
        );

        const secondFlush = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
        });
        assert.equal(secondFlush.processed, 1);
        assert.equal(secondFlush.remaining, 0);
        assert.equal(secondFlush.legacyProcessed, 1);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            2,
        );
    });

    it('processes every journal across bounded scans without dropping operations', async () => {
        const { kv, db, context } = await createContext();
        for (let index = 0; index < 205; index++) {
            const id = String(index).padStart(4, '0');
            const operation = removeOperation(id, `missing-${id}.jpg`, index);
            kv.values.set(`${INDEX_OPERATION_KEY_PREFIX}${id}`, JSON.stringify(operation));
        }

        const firstFlush = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
            legacyLimit: 200,
        });
        assert.equal(firstFlush.success, true);
        assert.equal(firstFlush.processed, 200);
        assert.equal(firstFlush.legacyProcessed, 200);
        assert.equal(firstFlush.legacyHasMore, true);

        const secondFlush = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
            legacyLimit: 200,
        });
        assert.equal(secondFlush.success, true);
        assert.equal(secondFlush.processed, 5);
        assert.equal(secondFlush.legacyProcessed, 5);
        assert.equal(secondFlush.legacyHasMore, false);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops').get().count,
            205,
        );
    });

    it('splits an oversized historical batch_remove across bounded D1 batches', async () => {
        const { kv, db, context } = await createContext();
        const fileIds = Array.from(
            { length: 205 },
            (_, index) => `history/remove-${String(index).padStart(3, '0')}.jpg`,
        );
        insertIndexRows(db, fileIds);
        const operation = createIndexOperation(
            'batch_remove',
            { fileIds },
            'historical-large-remove',
            100,
        );
        const operationKey = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        kv.values.set(operationKey, JSON.stringify(operation));

        const result = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });

        assert.equal(result.success, true);
        assert.equal(result.processed, 1);
        assert.equal(result.applied, 3);
        assert.equal(result.executionParts, 3);
        assert.equal(result.deferredParts, 0);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            0,
        );
        assert.equal(kv.values.has(operationKey), false);
        assert.ok(db.batchSizes.length >= 3);
        assert.ok(db.batchSizes.every(size => size <= 100));
    });

    it('splits a historical batch_add and never lets a stale replay resurrect removed rows', async () => {
        const { kv, db, context } = await createContext();
        const fileIds = Array.from(
            { length: 205 },
            (_, index) => `history/add-${String(index).padStart(3, '0')}.jpg`,
        );
        const add = batchAddOperation('historical-large-add', fileIds, 100);
        const addKey = `${INDEX_OPERATION_KEY_PREFIX}${add.id}`;
        kv.values.set(addKey, JSON.stringify(add));

        const first = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });
        assert.equal(first.success, true);
        assert.equal(first.applied, 3);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            fileIds.length,
        );

        const remove = createIndexOperation(
            'batch_remove',
            { fileIds },
            'historical-large-remove-after-add',
            200,
        );
        kv.values.set(`${INDEX_OPERATION_KEY_PREFIX}${remove.id}`, JSON.stringify(remove));
        await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            0,
        );

        kv.values.set(addKey, JSON.stringify(add));
        const replay = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });
        assert.equal(replay.success, true);
        assert.equal(replay.processed, 1);
        assert.equal(replay.applied, 0);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            0,
        );
        assert.equal(kv.values.has(addKey), false);
    });

    it('honors a migrated parent receipt when an oversized add journal survives a later delete', async () => {
        const { kv, db, context } = await createContext();
        const ids = Array.from({ length: 205 }, (_, index) => `history/migrated-${index}.jpg`);
        const operation = batchAddOperation('migrated-parent-add', ids, 100);
        insertIndexRows(db, ids);
        db.raw.prepare('INSERT INTO index_applied_ops (operation_id, applied_at) VALUES (?, ?)')
            .run(operation.id, Date.now());
        db.raw.exec('DELETE FROM file_index');
        const key = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        kv.values.set(key, JSON.stringify(operation));

        const result = await flushPendingOperations(context, 500, { includeLegacyOperations: true });
        assert.equal(result.success, true);
        assert.equal(result.processed, 1);
        assert.equal(result.applied, 0);
        assert.equal(kv.values.has(key), false);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
    });

    it('checks a late parent receipt inside the child DML transaction', async () => {
        const { db } = await createContext();
        const operation = batchAddOperation('late-parent-add',
            Array.from({ length: 205 }, (_, index) => `history/late-${index}.jpg`), 100);
        const part = splitIndexOperationForD1(operation)[0];
        const delayedBatch = buildIndexOperationBatchStatements(db, [part]);
        db.raw.prepare('INSERT INTO index_applied_ops (operation_id, applied_at) VALUES (?, ?)')
            .run(operation.id, Date.now());
        await db.batch(delayedBatch);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
        assert.ok(db.raw.prepare('SELECT operation_id FROM index_applied_ops WHERE operation_id = ?').get(part.id));
    });

    it('reads thousands of receipts as one D1 API batch within the free invocation limit', async () => {
        const { db } = await createContext();
        const ids = Array.from({ length: 5_001 }, (_, index) => `receipt-${index}`);
        const insert = db.raw.prepare('INSERT INTO index_applied_ops (operation_id, applied_at) VALUES (?, ?)');
        insert.run(ids[0], Date.now());
        insert.run(ids.at(-1), Date.now());
        db.apiCalls = 0;
        db.apiCallLimit = 50;
        const applied = await getAppliedIndexOperationIds(db, ids);
        assert.deepEqual([...applied].sort(), [ids[0], ids.at(-1)].sort());
        assert.equal(db.apiCalls, 1);
        assert.ok(db.batchSizes.every(size => size <= 100));
    });

    it('keeps a large replay within the free D1 query budget and resumes the remaining parts', async function() {
        // This covers several invocations and thousands of real SQLite writes.
        this.timeout(10_000);
        const { kv, db, context } = await createContext();
        const ids = Array.from({ length: 3_000 }, (_, index) => `history/quota-${index}.jpg`);
        insertIndexRows(db, ids);
        const operation = createIndexOperation('batch_remove', { fileIds: ids }, 'quota-parent-remove', 100);
        const key = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        kv.values.set(key, JSON.stringify(operation));
        let passes = 0;
        do {
            db.apiCalls = 0;
            db.apiCallLimit = 50;
            const result = await flushPendingOperations(context, 500, { includeLegacyOperations: true });
            assert.equal(result.success, true, result.error);
            assert.ok(result.applied <= INDEX_PENDING_MAX_WRITE_BATCHES);
            assert.ok(db.apiCalls <= 50);
            if (++passes === 1) {
                assert.ok(result.deferredParts > 0);
                assert.equal(kv.values.has(key), true);
            }
            assert.ok(passes <= 10, 'replay must advance on every bounded pass');
        } while (kv.values.has(key));
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
        assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops').get().count, 31);
    });

    it('splits an oversized historical batch_move and moves every row once', async () => {
        const { kv, db, context } = await createContext();
        const fileIds = Array.from(
            { length: 205 },
            (_, index) => `history/move-${String(index).padStart(3, '0')}.jpg`,
        );
        const newIds = fileIds.map(fileId => fileId.replace('history/move-', 'history/moved-'));
        insertIndexRows(db, fileIds);
        const operation = batchMoveOperation(
            'historical-large-move',
            fileIds.map((originalFileId, index) => ({
                originalFileId,
                newFileId: newIds[index],
            })),
            100,
        );
        const operationKey = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        kv.values.set(operationKey, JSON.stringify(operation));

        const result = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });

        assert.equal(result.success, true);
        assert.equal(result.processed, 1);
        assert.equal(result.applied, 5);
        assert.equal(result.executionParts, 5);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            fileIds.length,
        );
        assert.equal(
            db.raw.prepare(`
                SELECT COUNT(*) AS count
                FROM file_index
                WHERE id LIKE 'history/moved-%'
            `).get().count,
            fileIds.length,
        );
        assert.equal(kv.values.has(operationKey), false);
        assert.ok(db.batchSizes.every(size => size <= 100));
    });

    it('keeps an oversized source journal until every committed part can be confirmed', async () => {
        const { kv, db, context } = await createContext();
        const fileIds = Array.from(
            { length: 205 },
            (_, index) => `history/resume-${String(index).padStart(3, '0')}.jpg`,
        );
        insertIndexRows(db, fileIds);
        const operation = createIndexOperation(
            'batch_remove',
            { fileIds },
            'historical-large-resume',
            100,
        );
        const operationKey = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        kv.values.set(operationKey, JSON.stringify(operation));

        const originalBatch = db.batch.bind(db);
        let batches = 0;
        db.batch = async statements => {
            if (statements.every(statement => /^\s*SELECT\b/i.test(statement.sql))) {
                return originalBatch(statements);
            }
            batches += 1;
            if (batches === 2) {
                throw new Error('simulated second batch failure');
            }
            return originalBatch(statements);
        };

        const failed = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });
        assert.equal(failed.success, false);
        assert.match(failed.error, /simulated second batch failure/);
        assert.equal(failed.processed, 0);
        assert.equal(failed.applied, 1);
        assert.equal(kv.values.has(operationKey), true);

        db.batch = originalBatch;
        const resumed = await flushPendingOperations(context, 500, {
            includeLegacyOperations: true,
        });
        assert.equal(resumed.success, true);
        assert.equal(resumed.processed, 1);
        assert.equal(resumed.applied, 2);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            0,
        );
        assert.equal(kv.values.has(operationKey), false);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops').get().count,
            3,
        );
    });

    it('selects uncommitted parts on later passes when history exceeds the per-flush bound', async () => {
        const { kv, db, context } = await createContext();
        const fileIds = Array.from(
            { length: 205 },
            (_, index) => `history/bounded-${String(index).padStart(3, '0')}.jpg`,
        );
        insertIndexRows(db, fileIds);
        const operation = createIndexOperation(
            'batch_remove',
            { fileIds },
            'historical-bounded-progress',
            100,
        );
        const operationKey = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        kv.values.set(operationKey, JSON.stringify(operation));

        const first = await flushPendingOperations(context, 2, {
            includeLegacyOperations: true,
        });
        assert.equal(first.success, true);
        assert.equal(first.applied, 2);
        assert.equal(first.deferredParts, 1);
        assert.equal(first.processed, 0);
        assert.equal(kv.values.has(operationKey), true);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            7,
        );

        const second = await flushPendingOperations(context, 2, {
            includeLegacyOperations: true,
        });
        assert.equal(second.success, true);
        assert.equal(second.applied, 1);
        assert.equal(second.deferredParts, 0);
        assert.equal(second.processed, 1);
        assert.equal(kv.values.has(operationKey), false);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count,
            0,
        );
    });

    it('prunes expired receipts after exhausting the legacy journal scan', async () => {
        const { db, context } = await createContext();
        const expiredAt = Date.now() - INDEX_RECEIPT_RETENTION_MS - 1_000;
        db.raw.prepare(`
            INSERT INTO index_applied_ops (operation_id, applied_at)
            VALUES (?, ?)
        `).run('expired-receipt', expiredAt);

        const result = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
            legacyLimit: 20,
        });

        assert.equal(result.success, true);
        assert.equal(result.receiptsPruned, 1);
        assert.equal(
            db.raw.prepare(`
                SELECT COUNT(*) AS count
                FROM index_applied_ops
                WHERE operation_id = ?
            `).get('expired-receipt').count,
            0,
        );
    });

    it('keeps receipts when the legacy journal scan is incomplete', async () => {
        const { kv, db, context } = await createContext();
        const expiredAt = Date.now() - INDEX_RECEIPT_RETENTION_MS - 1_000;
        db.raw.prepare(`
            INSERT INTO index_applied_ops (operation_id, applied_at)
            VALUES (?, ?)
        `).run('retained-receipt', expiredAt);
        for (let index = 0; index < 2; index++) {
            const operation = removeOperation(
                `incomplete-${index}`,
                `missing-${index}.jpg`,
                index,
            );
            kv.values.set(
                `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`,
                JSON.stringify(operation),
            );
        }

        const result = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
            legacyLimit: 1,
        });

        assert.equal(result.success, true);
        assert.equal(result.legacyHasMore, true);
        assert.equal(result.receiptsPruned, undefined);
        assert.equal(
            db.raw.prepare(`
                SELECT COUNT(*) AS count
                FROM index_applied_ops
                WHERE operation_id = ?
            `).get('retained-receipt').count,
            1,
        );
    });

    it('keeps receipts when a journal cannot be read', async () => {
        const { kv, db, context } = await createContext();
        const operation = addOperation('unreadable', 'unreadable.jpg', 100);
        const operationKey = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        const expiredAt = Date.now() - INDEX_RECEIPT_RETENTION_MS - 1_000;
        kv.values.set(operationKey, JSON.stringify(operation));
        db.raw.prepare(`
            INSERT INTO index_applied_ops (operation_id, applied_at)
            VALUES (?, ?)
        `).run('retained-after-read-error', expiredAt);

        const originalGet = kv.get.bind(kv);
        kv.get = async name => {
            if (name === operationKey) throw new Error('simulated journal read failure');
            return originalGet(name);
        };

        const result = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
        });

        assert.equal(result.success, false);
        assert.match(result.error, /simulated journal read failure/);
        assert.equal(result.receiptsPruned, undefined);
        assert.equal(
            db.raw.prepare(`
                SELECT COUNT(*) AS count
                FROM index_applied_ops
                WHERE operation_id = ?
            `).get('retained-after-read-error').count,
            1,
        );
    });

    it('keeps receipts when committed journal cleanup fails', async () => {
        const { kv, db, context } = await createContext();
        const operation = addOperation('cleanup-failed', 'cleanup.jpg', 100);
        await appendPendingOperations(context, [operation]);
        const operationKey = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        const expiredAt = Date.now() - INDEX_RECEIPT_RETENTION_MS - 1_000;
        db.raw.prepare(`
            INSERT INTO index_applied_ops (operation_id, applied_at)
            VALUES (?, ?)
        `).run('retained-after-cleanup-error', expiredAt);
        kv.deleteHook = async name => {
            if (name === operationKey) throw new Error('simulated cleanup failure');
        };

        const result = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
        });

        assert.equal(result.success, true);
        assert.equal(result.cleanupFailures.length, 1);
        assert.equal(result.receiptsPruned, undefined);
        assert.equal(
            db.raw.prepare(`
                SELECT COUNT(*) AS count
                FROM index_applied_ops
                WHERE operation_id = ?
            `).get('retained-after-cleanup-error').count,
            1,
        );
    });

    it('does not replay an old add journal after a later remove was committed', async () => {
        const { kv, db, context } = await createContext();
        const add = addOperation('replay-add', 'resurrect.jpg', 100);
        const remove = removeOperation('replay-remove', 'resurrect.jpg', 200);
        const addKey = `${INDEX_OPERATION_KEY_PREFIX}${add.id}`;

        kv.values.set(addKey, JSON.stringify(add));
        await flushPendingOperations(context, 10, { includeLegacyOperations: true });

        kv.values.set(
            `${INDEX_OPERATION_KEY_PREFIX}${remove.id}`,
            JSON.stringify(remove),
        );
        await flushPendingOperations(context, 10, { includeLegacyOperations: true });
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index WHERE id = ?')
                .get('resurrect.jpg').count,
            0,
        );

        kv.values.set(addKey, JSON.stringify(add));
        const replay = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
        });
        assert.equal(replay.success, true);
        assert.equal(replay.processed, 1);
        assert.equal(replay.applied, 0);
        assert.equal(
            db.raw.prepare('SELECT COUNT(*) AS count FROM file_index WHERE id = ?')
                .get('resurrect.jpg').count,
            0,
        );
        assert.equal(kv.values.has(addKey), false);
    });

    it('serializes concurrent appends within one isolate', async () => {
        const { kv, context } = await createContext();
        const first = addOperation('concurrent-first', 'first.jpg', 100);
        const second = addOperation('concurrent-second', 'second.jpg', 200);

        await Promise.all([
            appendPendingOperation(context, first),
            appendPendingOperations(context, [second]),
        ]);

        const operations = await readPendingOperations(context);
        assert.deepEqual(
            operations.map(operation => operation.id).sort(),
            ['concurrent-first', 'concurrent-second'],
        );
        assert.equal(
            kv.values.has(`${INDEX_OPERATION_KEY_PREFIX}${first.id}`),
            true,
        );
        assert.equal(
            kv.values.has(`${INDEX_OPERATION_KEY_PREFIX}${second.id}`),
            true,
        );
    });

    it('replays an already committed operation without applying it twice', async () => {
        const { kv, db, context } = await createContext();
        const operation = addOperation('cleanup-replay', 'retry.jpg', 100);
        await appendPendingOperations(context, [operation]);

        const operationKey = `${INDEX_OPERATION_KEY_PREFIX}${operation.id}`;
        let failCleanup = true;
        kv.deleteHook = async name => {
            if (name === operationKey && failCleanup) {
                failCleanup = false;
                throw new Error('simulated cleanup failure');
            }
        };

        const first = await flushPendingOperations(context, 10, {
            includeLegacyOperations: true,
        });
        assert.equal(first.success, true);
        assert.equal(first.applied, 1);
        assert.equal(first.remaining, 0);
        assert.equal(kv.values.has(operationKey), true);
        assert.equal(first.cleanupFailures?.length, 1);
        const committedBatchCount = db.appliedBatches;

        const replayContext = {
            env: context.env,
            indexDb: {
                prepare: db.prepare.bind(db),
                batch: db.batch.bind(db),
            },
        };
        const replay = await flushPendingOperations(replayContext, 10, {
            includeLegacyOperations: true,
        });

        assert.equal(kv.values.has(operationKey), false);
        assert.equal(db.appliedBatches, committedBatchCount);
        assert.equal(
            db.raw.prepare(
                'SELECT COUNT(*) AS count FROM index_applied_ops WHERE operation_id = ?',
            ).get(operation.id).count,
            1,
        );
        assert.equal(replay.applied, 0);
    });

    it('returns null to the existing KV loader when the dedicated index is absent', async () => {
        const { context } = await createContext();
        const kvOnly = { env: { img_url: context.env.img_url } };

        assert.equal(await queryIndex(kvOnly, {}), null);
        assert.deepEqual(
            await flushPendingOperations(kvOnly),
            { success: true, skipped: true, processed: 0, remaining: null },
        );
    });
});
