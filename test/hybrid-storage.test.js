import assert from 'node:assert/strict';

import {
    getIndexCoverage,
} from '../functions/utils/indexMode.js';
import {
    applyIndexOperationsWithReceipts,
    buildIndexOperationBatchStatements,
    getSqlIndexMeta,
} from '../functions/utils/indexSql.js';
import {
    INDEX_PENDING_KEY,
    createIndexOperation,
    readPendingOperations,
    splitIndexOperationForD1,
} from '../functions/utils/indexPending.js';
import {
    HybridTestD1,
    createHybridFixture,
    hybridMetadata,
} from './helpers/hybrid-fixture.js';

async function coverageFor(db) {
    const coverage = await getIndexCoverage(db);
    assert.equal(coverage.mode, 'hybrid');
    assert.equal(coverage.ready, true);
    return coverage;
}

function operation(type, data, id = `${type}-${Math.random().toString(36).slice(2)}`) {
    return createIndexOperation(type, data, id, 100);
}

describe('hybrid index storage', () => {
    const fixtures = [];

    afterEach(() => {
        for (const fixture of fixtures.splice(0)) fixture.indexDb.close();
    });

    async function fixture(files = []) {
        const created = await createHybridFixture(files);
        fixtures.push(created);
        return created;
    }

    it('falls back only for the optional mode table and requires schema version 2 for readiness', async () => {
        const rows = [
            { ready: 1, schema_version: 2 },
            { ready: 1, schema_version: 1 },
        ];
        let call = 0;
        const legacyDb = {
            prepare() {
                return {
                    bind() {
                        return {
                            async first() {
                                if (call++ === 0) {
                                    throw new Error('no such table: index_hybrid_state');
                                }
                                return rows[0];
                            },
                        };
                    },
                };
            },
        };
        assert.deepEqual(await getIndexCoverage(legacyDb), {
            mode: 'full',
            ready: true,
            schemaVersion: 2,
            activatedAt: 0,
            legacySchema: true,
        });

        call = 0;
        legacyDb.prepare = () => ({
            bind: () => ({
                async first() {
                    if (call++ === 0) {
                        throw new Error('no such table: index_hybrid_state');
                    }
                    return rows[1];
                },
            }),
        });
        const oldVersion = await getIndexCoverage(legacyDb);
        assert.equal(oldVersion.ready, false);
        assert.equal(oldVersion.schemaVersion, 1);

        const failingDb = {
            prepare: () => ({
                bind: () => ({
                    first: async () => {
                        throw new Error('D1 unavailable');
                    },
                }),
            }),
        };
        await assert.rejects(getIndexCoverage(failingDb), /D1 unavailable/);
    });

    it('activates a fresh empty index idempotently and rejects existing receipts', async () => {
        const fresh = new HybridTestD1();
        fixtures.push({ indexDb: fresh });
        fresh.activate();
        const first = fresh.raw.prepare(`
            SELECT hybrid.enabled, hybrid.activated_at, state.ready
            FROM index_hybrid_state AS hybrid
            JOIN index_state AS state ON state.id = hybrid.id
            WHERE hybrid.id = 'file_index'
        `).get();
        assert.equal(first.enabled, 1);
        assert.equal(first.ready, 1);
        assert.ok(first.activated_at > 0);

        fresh.activate();
        const repeated = fresh.raw.prepare(`
            SELECT hybrid.enabled, hybrid.activated_at, state.ready
            FROM index_hybrid_state AS hybrid
            JOIN index_state AS state ON state.id = hybrid.id
            WHERE hybrid.id = 'file_index'
        `).get();
        assert.deepEqual({ ...repeated }, { ...first });

        const rejected = new HybridTestD1();
        fixtures.push({ indexDb: rejected });
        rejected.raw.prepare(`
            INSERT INTO index_applied_ops (operation_id, applied_at)
            VALUES ('existing-receipt', 1)
        `).run();
        assert.throws(() => rejected.activate(), /CHECK constraint failed/);
        assert.equal(rejected.raw.prepare(`
            SELECT enabled
            FROM index_hybrid_state
            WHERE id = 'file_index'
        `).get().enabled, 0);
    });

    it('does not publish an empty hybrid index after it has been paused', async () => {
        const paused = new HybridTestD1();
        fixtures.push({ indexDb: paused });
        paused.activate();
        paused.raw.exec(`
            UPDATE index_state
            SET ready = 0
            WHERE id = 'file_index'
        `);

        assert.throws(() => paused.activate(), /CHECK constraint failed/);
        const state = paused.raw.prepare(`
            SELECT hybrid.enabled, state.ready
            FROM index_hybrid_state AS hybrid
            JOIN index_state AS state ON state.id = hybrid.id
            WHERE hybrid.id = 'file_index'
        `).get();
        assert.equal(state.enabled, 1);
        assert.equal(state.ready, 0);
    });

    it('writes tombstones for legacy-only removals and clears them on re-add', async () => {
        const legacyOnly = 'old/legacy.jpg';
        const { indexDb } = await fixture([{
            id: legacyOnly,
            metadata: hybridMetadata(legacyOnly, 100),
        }]);
        const coverage = await coverageFor(indexDb);

        await applyIndexOperationsWithReceipts(indexDb, [
            operation('remove', { fileId: legacyOnly }, 'remove-legacy'),
        ], { coverage });
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_hybrid_tombstones
            WHERE id = ?
        `).get(legacyOnly).count, 1);

        await applyIndexOperationsWithReceipts(indexDb, [
            operation('add', {
                fileId: legacyOnly,
                metadata: hybridMetadata(legacyOnly, 200),
            }, 'readd-legacy'),
        ], { coverage });
        assert.ok(indexDb.raw.prepare(`
            SELECT id FROM file_index WHERE id = ?
        `).get(legacyOnly));
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_hybrid_tombstones
            WHERE id = ?
        `).get(legacyOnly).count, 0);
    });

    it('moves a legacy-only source without requiring a D1 source row', async () => {
        const source = 'old/source.jpg';
        const target = 'new/target.jpg';
        const { indexDb } = await fixture([{
            id: source,
            metadata: hybridMetadata(source, 100),
        }]);
        const coverage = await coverageFor(indexDb);

        await applyIndexOperationsWithReceipts(indexDb, [
            operation('move', {
                originalFileId: source,
                newFileId: target,
                metadata: hybridMetadata(target, 200),
            }, 'move-legacy'),
        ], { coverage });

        assert.ok(indexDb.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(target));
        assert.equal(indexDb.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(source), undefined);
        assert.ok(indexDb.raw.prepare(`
            SELECT id FROM index_hybrid_tombstones WHERE id = ?
        `).get(source));
    });

    it('retains a legacy-only source when a metadata-free move cannot materialize its target', async () => {
        const source = 'legacy/only.jpg';
        const { kv, indexDb } = await fixture([{
            id: source,
            metadata: hybridMetadata(source, 100),
        }]);
        const coverage = await coverageFor(indexDb);
        const move = operation('move', {
            originalFileId: source,
            newFileId: 'legacy/moved.jpg',
        }, 'move-without-metadata');

        await assert.rejects(
            applyIndexOperationsWithReceipts(indexDb, [move], { coverage }),
            /receipt was not committed/,
        );
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_applied_ops
            WHERE operation_id = ?
        `).get(move.id).count, 0);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM file_index
            WHERE id = ?
        `).get(move.data.newFileId).count, 0);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_hybrid_tombstones
            WHERE id = ?
        `).get(source).count, 0);
        assert.equal(kv.values.get(source), 'source-reference');
    });

    it('uses target existence as the shared guard and receipt condition after recovery', async () => {
        const source = 'legacy/recovered.jpg';
        const target = 'recovered/target.jpg';
        const { indexDb } = await fixture([{
            id: source,
            metadata: hybridMetadata(source, 100),
        }]);
        const coverage = await coverageFor(indexDb);
        const move = operation('move', {
            originalFileId: source,
            newFileId: target,
        }, 'move-recovered-target');

        await applyIndexOperationsWithReceipts(indexDb, [
            operation('add', {
                fileId: target,
                metadata: hybridMetadata(target, 200),
            }, 'target-recovered'),
        ], { coverage });
        await applyIndexOperationsWithReceipts(indexDb, [move], { coverage });

        assert.ok(indexDb.raw.prepare('SELECT id FROM file_index WHERE id = ?').get(target));
        assert.ok(indexDb.raw.prepare(`
            SELECT id FROM index_hybrid_tombstones WHERE id = ?
        `).get(source));
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_applied_ops
            WHERE operation_id = ?
        `).get(move.id).count, 1);
    });

    it('uses one JSON statement per hybrid 99-id batch removal', async () => {
        const fileIds = Array.from({ length: 99 }, (_, index) => `remove/${index}.jpg`);
        const entries = fileIds.map((id, index) => ({
            id,
            metadata: hybridMetadata(id, index),
        }));
        const { indexDb } = await fixture(fileIds.map(id => ({
            id,
            metadata: hybridMetadata(id, 100),
        })));
        const coverage = await coverageFor(indexDb);
        for (const entry of entries) {
            indexDb.raw.prepare(`
                INSERT INTO file_index (id, name, dir, ts)
                VALUES (?, ?, 'remove/', ?)
                ON CONFLICT(id) DO NOTHING
            `).run(entry.id, entry.id, entry.metadata.TimeStamp);
        }
        const beforeSql = indexDb.preparedSql.length;

        await applyIndexOperationsWithReceipts(indexDb, [
            operation('batch_remove', { fileIds }, 'remove-99'),
        ], { coverage });

        const sql = indexDb.preparedSql.slice(beforeSql);
        assert.equal(sql.filter(text => /DELETE FROM file_index/i.test(text)).length, 1);
        assert.equal(sql.filter(text => /json_each\(\?\)/i.test(text)).length, 2);
        assert.equal(indexDb.batchSizes.at(-1), 3);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM file_index').get().count, 0);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_hybrid_tombstones
            WHERE id IN (SELECT value FROM json_each(?))
        `).get(JSON.stringify(fileIds)).count, 99);
    });

    it('keeps a 49-move hybrid batch under the D1 statement limit', async () => {
        const moves = Array.from({ length: 49 }, (_, index) => {
            const originalFileId = `source/${index}.jpg`;
            const newFileId = `target/${index}.jpg`;
            return {
                originalFileId,
                newFileId,
                metadata: hybridMetadata(newFileId, 200 + index),
            };
        });
        const { indexDb } = await fixture(moves.map(move => ({
            id: move.originalFileId,
            metadata: hybridMetadata(move.originalFileId, 100),
        })));
        const coverage = await coverageFor(indexDb);
        const parent = operation('batch_move', { operations: moves }, 'move-parent');
        const parts = splitIndexOperationForD1(parent, { coverage });
        assert.equal(parts.length, 1);
        assert.equal(parts[0].id, parent.id);

        await applyIndexOperationsWithReceipts(indexDb, parts, { coverage });

        assert.equal(indexDb.batchSizes.at(-1), 52);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM file_index
            WHERE id LIKE 'target/%'
        `).get().count, 49);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_hybrid_tombstones
            WHERE id LIKE 'source/%'
        `).get().count, 49);
    });

    it('hides only batch-move sources whose targets exist and replays after target recovery', async () => {
        const copiedSource = 'legacy/copied.jpg';
        const missingSource = 'legacy/missing.jpg';
        const copiedTarget = 'batch/copied.jpg';
        const missingTarget = 'batch/missing.jpg';
        const { kv, indexDb } = await fixture([
            { id: copiedSource, metadata: hybridMetadata(copiedSource, 100) },
            { id: missingSource, metadata: hybridMetadata(missingSource, 100) },
        ]);
        const coverage = await coverageFor(indexDb);
        indexDb.raw.prepare(`
            INSERT INTO file_index (id, name, dir, ts)
            VALUES (?, ?, 'legacy/', 100)
        `).run(copiedSource, copiedSource);
        const parent = operation('batch_move', {
            operations: [
                { originalFileId: copiedSource, newFileId: copiedTarget },
                { originalFileId: missingSource, newFileId: missingTarget },
            ],
        }, 'partial-parent');

        await assert.rejects(
            applyIndexOperationsWithReceipts(indexDb, [parent], { coverage }),
            /receipt was not committed/,
        );

        assert.ok(indexDb.raw.prepare(`
            SELECT id FROM file_index WHERE id = ?
        `).get(copiedTarget));
        assert.equal(indexDb.raw.prepare(`
            SELECT id FROM file_index WHERE id = ?
        `).get(copiedSource), undefined);
        assert.ok(indexDb.raw.prepare(`
            SELECT id FROM index_hybrid_tombstones WHERE id = ?
        `).get(copiedSource));
        assert.equal(indexDb.raw.prepare(`
            SELECT id FROM file_index WHERE id = ?
        `).get(missingTarget), undefined);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_hybrid_tombstones
            WHERE id = ?
        `).get(missingSource).count, 0);
        assert.equal(kv.values.get(missingSource), 'source-reference');
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_applied_ops
            WHERE operation_id = ?
        `).get(parent.id).count, 0);

        await applyIndexOperationsWithReceipts(indexDb, [
            operation('add', {
                fileId: missingTarget,
                metadata: hybridMetadata(missingTarget, 300),
            }, 'batch-target-recovered'),
        ], { coverage });
        await applyIndexOperationsWithReceipts(indexDb, [parent], { coverage });
        assert.deepEqual(indexDb.raw.prepare('SELECT id FROM file_index ORDER BY id').all().map(row => row.id), [copiedTarget, missingTarget]);
        assert.deepEqual(indexDb.raw.prepare('SELECT id FROM index_hybrid_tombstones ORDER BY id').all().map(row => row.id), [copiedSource, missingSource]);
        assert.equal(indexDb.raw.prepare('SELECT COUNT(*) AS count FROM index_applied_ops WHERE operation_id = ?').get(parent.id).count, 1);
    });

    it('rechecks hybrid readiness inside DML and receipt statements', async () => {
        const fileId = 'guard/race.jpg';
        const { indexDb } = await fixture();
        const coverage = await coverageFor(indexDb);
        const statements = buildIndexOperationBatchStatements(indexDb, [
            operation('add', {
                fileId,
                metadata: hybridMetadata(fileId, 100),
            }, 'guard-race'),
        ], { coverage });

        indexDb.raw.exec(`
            UPDATE index_state SET ready = 0 WHERE id = 'file_index'
        `);
        await indexDb.batch(statements);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count FROM file_index WHERE id = ?
        `).get(fileId).count, 0);
        assert.equal(indexDb.raw.prepare(`
            SELECT COUNT(*) AS count
            FROM index_applied_ops
            WHERE operation_id = 'guard-race'
        `).get().count, 0);
    });

    it('returns null for hybrid SQL metadata unless the caller requests the D1-only side', async () => {
        const { env, indexDb } = await fixture();
        assert.equal(await getSqlIndexMeta({ env }), null);
        const d1 = await getSqlIndexMeta({ env }, { d1Only: true });
        assert.equal(d1.success, true);
        assert.equal(d1.source, 'hybrid-d1');
        assert.equal(indexDb.raw.prepare(`
            SELECT enabled FROM index_hybrid_state WHERE id = 'file_index'
        `).get().enabled, 1);
    });

    it('keeps corrupt pending queues readable by default and rejects them in strict mode', async () => {
        const kv = {
            async get(key) {
                return key === INDEX_PENDING_KEY ? '{broken' : null;
            },
        };
        assert.deepEqual(await readPendingOperations({ env: { img_url: kv } }), []);
        await assert.rejects(
            readPendingOperations({ env: { img_url: kv } }, { strict: true }),
            /Pending index queue is corrupt/,
        );
    });
});
