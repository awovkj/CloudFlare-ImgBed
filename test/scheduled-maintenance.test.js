import assert from 'node:assert/strict';

import worker from '../src/worker.js';
import {
    COLD_ARCHIVE_MINUTE,
    INDEX_MAINTENANCE_CRON,
    runScheduledMaintenance,
} from '../functions/utils/scheduledMaintenance.js';

function scheduledContext() {
    const tasks = [];
    return {
        tasks,
        ctx: {
            waitUntil(promise) {
                tasks.push(Promise.resolve(promise));
            },
        },
    };
}

describe('scheduled free-tier maintenance', () => {
    it('exports a scheduled Worker handler', () => {
        assert.equal(typeof worker.scheduled, 'function');
    });

    it('flushes pending operations on every ten-minute trigger', async () => {
        const calls = { index: 0, archive: 0 };
        const { ctx, tasks } = scheduledContext();

        runScheduledMaintenance({
            cron: INDEX_MAINTENANCE_CRON,
            scheduledTime: Date.parse('2026-11-20T03:20:00Z'),
        }, { name: 'env' }, ctx, {
            async runIndexMaintenance(context, options) {
                calls.index++;
                assert.equal(context.env.name, 'env');
                assert.equal(options.includeLegacyOperations, false);
                assert.equal(options.reconcileMetadata, false);
                return { success: true };
            },
            async archiveColdFiles() {
                calls.archive++;
            },
        });

        await Promise.all(tasks);
        assert.deepEqual(calls, { index: 1, archive: 0 });
    });

    it('adds legacy and bounded metadata reconciliation on the hour', async () => {
        const { ctx, tasks } = scheduledContext();
        runScheduledMaintenance({
            cron: INDEX_MAINTENANCE_CRON,
            scheduledTime: Date.parse('2026-11-20T04:00:00Z'),
        }, {}, ctx, {
            async runIndexMaintenance(_context, options) {
                assert.equal(options.includeLegacyOperations, true);
                assert.equal(options.reconcileMetadata, true);
                assert.equal(options.reconcileMaxPages, 1);
                return { success: true };
            },
        });

        await Promise.all(tasks);
    });

    it('runs the cold archive hourly through the ten-minute trigger', async () => {
        const calls = { index: 0, archive: 0 };
        const { ctx, tasks } = scheduledContext();
        runScheduledMaintenance({
            cron: INDEX_MAINTENANCE_CRON,
            scheduledTime: Date.parse(
                `2026-11-20T03:${String(COLD_ARCHIVE_MINUTE).padStart(2, '0')}:00Z`
            ),
        }, { img_index: {}, img_r2: {} }, ctx, {
            async runIndexMaintenance() {
                calls.index++;
                return { success: true };
            },
            async archiveColdFiles(env) {
                calls.archive++;
                assert.ok(env.img_index);
                return { success: true };
            },
        });

        await Promise.all(tasks);
        assert.deepEqual(calls, { index: 1, archive: 1 });
    });

    it('keeps one failed maintenance job from cancelling the other', async () => {
        const previousError = console.error;
        console.error = () => {};
        try {
            const { ctx, tasks } = scheduledContext();
            runScheduledMaintenance({
                cron: INDEX_MAINTENANCE_CRON,
                scheduledTime: Date.parse(
                    `2026-11-20T03:${String(COLD_ARCHIVE_MINUTE).padStart(2, '0')}:00Z`
                ),
            }, {}, ctx, {
                async runIndexMaintenance() {
                    throw new Error('index failed');
                },
                async archiveColdFiles() {
                    return { success: true };
                },
            });

            const [result] = await Promise.all(tasks);
            assert.equal(result.archive.success, true);
            assert.deepEqual(result.errors, [{ job: 'index', error: 'index failed' }]);
        } finally {
            console.error = previousError;
        }
    });
});
