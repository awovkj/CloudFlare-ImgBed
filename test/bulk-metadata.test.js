import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getDatabase } from '../functions/utils/databaseAdapter.js';

describe('bounded metadata bulk reads', () => {
    it('reads 1,000 KV keys in ten operations while preserving missing metadata', async () => {
        const calls = [];
        const kv = {
            async get() { return null; },
            async getWithMetadata(keys) {
                calls.push(keys);
                const record = key => key === 'file-999'
                    ? { value: null, metadata: null }
                    : { value: '', metadata: { TimeStamp: 1, FileName: key } };
                return Array.isArray(keys) ? new Map(keys.map(key => [key, record(key)])) : record(keys);
            },
        };
        const keys = Array.from({ length: 1_000 }, (_, index) => `file-${index}`);
        const records = await getDatabase({ img_url: kv }).getManyWithMetadata([...keys, keys[0]]);
        assert.equal(calls.length, 10);
        assert.ok(calls.every(keys => Array.isArray(keys) && keys.length === 100));
        assert.equal(records.size, 1_000);
        assert.equal(records.get('file-0').metadata.FileName, 'file-0');
        assert.equal(records.get('file-999').metadata, null);
    });

    it('splits an oversized KV response and preserves the full result', async () => {
        const calls = [];
        const kv = {
            async get() { return null; },
            async getWithMetadata(keys) {
                calls.push(keys);
                if (Array.isArray(keys) && keys.length > 2) {
                    throw Object.assign(new Error('bulk response too large'), { status: 413 });
                }
                const record = key => ({ value: key, metadata: { TimeStamp: 1 } });
                return Array.isArray(keys) ? new Map(keys.map(key => [key, record(key)])) : record(keys);
            },
        };
        const records = await getDatabase({ img_url: kv }).getManyWithMetadata(['a', 'b', 'c', 'd', 'e']);
        assert.deepEqual([...records.keys()], ['a', 'b', 'c', 'd', 'e']);
        assert.equal(records.get('e').value, 'e');
        assert.ok(calls.length < 10);
    });

    it('propagates storage outages without retrying them as individual reads', async () => {
        let calls = 0;
        const failure = new Error('KV unavailable');
        const db = getDatabase({ img_url: {
            async get() { return null; },
            async getWithMetadata() { calls++; throw failure; },
        } });
        await assert.rejects(db.getManyWithMetadata(['a', 'b']), error => error === failure);
        assert.equal(calls, 1);
    });

    it('keeps older adapters compatible with at most ten concurrent individual reads', async () => {
        let active = 0;
        let maximum = 0;
        const db = getDatabase({ img_url: {
            async get() { return null; },
            async getWithMetadata(key) {
                if (Array.isArray(key)) throw new TypeError('This adapter accepts string keys');
                active++;
                maximum = Math.max(maximum, active);
                await Promise.resolve();
                active--;
                return { value: key, metadata: { TimeStamp: 1 } };
            },
        } });
        const records = await db.getManyWithMetadata(Array.from({ length: 31 }, (_, index) => String(index)));
        assert.equal(records.size, 31);
        assert.ok(maximum <= 10);
    });

    it('batches optional D1 metadata reads and excludes expired records', async () => {
        const raw = new DatabaseSync(':memory:');
        raw.exec('CREATE TABLE files (id TEXT PRIMARY KEY, value TEXT, metadata TEXT)');
        const insert = raw.prepare('INSERT INTO files VALUES (?, ?, ?)');
        const now = Date.now();
        insert.run('current', '', JSON.stringify({ TimeStamp: 1, FileName: 'current' }));
        insert.run('expired', '', JSON.stringify({ TimeStamp: 1,
            __imgbedInternal: { marker: 'kv-expiry-v1', expiresAt: now - 1_000 } }));
        insert.run('future', '', JSON.stringify({ TimeStamp: 1,
            __imgbedInternal: { marker: 'kv-expiry-v1', expiresAt: now + 86_400_000 } }));
        let apiCalls = 0;
        const d1 = {
            prepare(sql) {
                return { bind(...params) {
                    assert.ok(params.length <= 100);
                    return { async all() { return { results: raw.prepare(sql).all(...params) }; } };
                } };
            },
            async batch(statements) {
                apiCalls++;
                assert.ok(statements.length <= 100);
                return Promise.all(statements.map(statement => statement.all()));
            },
        };
        try {
            const keys = ['current', 'expired', 'future', ...Array.from({ length: 1_000 }, (_, index) => `missing-${index}`)];
            const records = await getDatabase({ img_d1: d1 }).getManyWithMetadata(keys);
            assert.equal(apiCalls, 1);
            assert.equal(records.size, keys.length);
            assert.equal(records.get('current').metadata.FileName, 'current');
            assert.equal(records.get('expired'), null);
            assert.equal(records.get('missing-999'), null);
            assert.equal(records.get('future').metadata.__imgbedInternal, undefined);
        } finally {
            raw.close();
        }
    });

    it('reports exact per-key results when later native delete batches fail', async () => {
        const raw = new DatabaseSync(':memory:');
        raw.exec('CREATE TABLE files (id TEXT PRIMARY KEY, value TEXT, metadata TEXT)');
        const keys = Array.from({ length: 10_001 }, (_, index) => `delete-${index}`);
        const insert = raw.prepare('INSERT INTO files VALUES (?, ?, ?)');
        raw.exec('BEGIN');
        for (const key of keys) insert.run(key, '', '{}');
        raw.exec('COMMIT');
        const batchCalls = [];
        const d1 = {
            prepare(sql) {
                return {
                    bind(...params) {
                        return { sql, params };
                    },
                };
            },
            async batch(statements) {
                batchCalls.push(statements.length);
                if (batchCalls.length === 2) throw new Error('second native batch failed');
                raw.exec('BEGIN');
                try {
                    for (const statement of statements) {
                        raw.prepare(statement.sql).run(...statement.params);
                    }
                    raw.exec('COMMIT');
                    return [];
                } catch (error) {
                    raw.exec('ROLLBACK');
                    throw error;
                }
            },
        };
        try {
            const results = await getDatabase({ img_d1: d1 }).deleteMany(keys);
            assert.deepEqual(batchCalls, [100, 1]);
            assert.equal(results.get(keys[0]).success, true);
            assert.equal(results.get(keys[9_999]).success, true);
            assert.equal(results.get(keys[10_000]).success, false);
            assert.match(results.get(keys[10_000]).error.message, /second native batch failed/);
            assert.equal(raw.prepare('SELECT 1 FROM files WHERE id = ?').get(keys[0]), undefined);
            assert.ok(raw.prepare('SELECT 1 FROM files WHERE id = ?').get(keys[10_000]));
        } finally {
            raw.close();
        }
    });
});
