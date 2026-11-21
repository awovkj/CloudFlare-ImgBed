import assert from 'node:assert/strict';

import { getDatabase } from '../functions/utils/databaseAdapter.js';
import {
    createD1QueryBudget,
    getD1BindingIdentity,
    getD1QueryBudget,
    withD1QueryBudget,
} from '../functions/utils/d1QueryBudget.js';

function countingBinding() {
    return {
        calls: 0,
        prepare(sql) {
            const binding = this;
            return {
                sql,
                bind() { return this; },
                async first() {
                    binding.calls++;
                    return { value: 'stored', metadata: '{"FileName":"file.bin"}' };
                },
                async all() {
                    binding.calls++;
                    return { results: [] };
                },
                async run() {
                    binding.calls++;
                    return { success: true };
                },
            };
        },
        async batch(statements) {
            this.calls++;
            assert.ok(statements.every(statement => typeof statement.sql === 'string'));
            return statements.map(() => ({ success: true, results: [] }));
        },
    };
}

describe('D1 invocation query budgets', () => {
    it('counts both bindings and native batches, then rejects before another API query', async () => {
        const index = countingBinding();
        const metadata = countingBinding();
        const budget = createD1QueryBudget(4);
        const env = withD1QueryBudget({ img_index: index, img_d1: metadata }, budget);

        await env.img_index.prepare('SELECT 1').bind(1).first();
        await env.img_index.prepare('UPDATE example SET value=1').run();
        await env.img_index.batch(Array.from({ length: 100 }, () =>
            env.img_index.prepare('SELECT 1')));
        await env.img_d1.prepare('SELECT 1').all();

        assert.equal(budget.used, 4);
        assert.equal(index.calls + metadata.calls, budget.used);
        assert.equal(getD1BindingIdentity(env.img_index), index);
        assert.equal(getD1BindingIdentity(env.img_d1), metadata);
        await assert.rejects(env.img_d1.prepare('SELECT 2').first(), {
            code: 'D1_QUERY_BUDGET_EXHAUSTED',
        });
        assert.equal(index.calls + metadata.calls, 4);
    });

    it('shares a nested scope while a new invocation starts with a fresh budget', async () => {
        const original = { img_index: countingBinding() };
        const first = withD1QueryBudget(original);
        await first.img_index.prepare('SELECT 1').first();
        assert.equal(withD1QueryBudget(first), first);

        const second = withD1QueryBudget(original);
        assert.equal(getD1QueryBudget(first).used, 1);
        assert.equal(getD1QueryBudget(second).used, 0);
        assert.equal(original.img_index.calls, 1);
    });

    it('keeps cached primary-D1 statements inside the invocation budget', async () => {
        const primary = countingBinding();
        const env = withD1QueryBudget({ img_d1: primary }, createD1QueryBudget(2));
        const db = getDatabase(env);

        assert.equal((await db.getWithMetadata('one.bin')).metadata.FileName, 'file.bin');
        assert.equal((await db.getWithMetadata('two.bin')).metadata.FileName, 'file.bin');
        await assert.rejects(db.getWithMetadata('three.bin'), {
            code: 'D1_QUERY_BUDGET_EXHAUSTED',
        });
        assert.equal(primary.calls, 2);
    });
});
