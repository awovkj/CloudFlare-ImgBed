import { archiveColdFiles } from './archiveColdFiles.js';
import { runIndexMaintenance } from './indexManager.js';
import { getD1QueryBudget, withD1QueryBudget } from './d1QueryBudget.js';

// Cloudflare interprets Cron expressions in UTC. The hourly and cold-archive
// branches are derived from scheduledTime so one ten-minute trigger can drive
// every maintenance task without multiplying Worker invocations.
export const INDEX_MAINTENANCE_CRON = '*/10 * * * *';
export const COLD_ARCHIVE_MINUTE = 10;

function isHourlyMaintenance(scheduledTime) {
    const timestamp = Number(scheduledTime);
    return Number.isFinite(timestamp) &&
        new Date(timestamp).getUTCMinutes() === 0;
}

function isColdArchiveMaintenance(scheduledTime) {
    const timestamp = Number(scheduledTime);
    return Number.isFinite(timestamp) &&
        new Date(timestamp).getUTCMinutes() === COLD_ARCHIVE_MINUTE;
}

/**
 * Run all jobs for one Cron invocation. Dependencies are injectable so the
 * scheduling contract can be tested without Cloudflare bindings.
 */
export async function executeScheduledMaintenance(event, env, dependencies = {}) {
    env = withD1QueryBudget(env);
    const runIndex = dependencies.runIndexMaintenance || runIndexMaintenance;
    const runArchive = dependencies.archiveColdFiles || archiveColdFiles;
    const hourly = isHourlyMaintenance(event?.scheduledTime);
    const archiveScheduled = String(event?.cron || '') === INDEX_MAINTENANCE_CRON &&
        isColdArchiveMaintenance(event?.scheduledTime);
    const jobs = [
        {
            name: 'index',
            run: () => runIndex({ env }, {
                includeLegacyOperations: hourly,
                reconcileMetadata: hourly,
                reconcileMaxPages: 1,
            }),
        },
    ];

    if (archiveScheduled) {
        jobs.push({
            name: 'archive',
            run: () => runArchive(env),
        });
    }

    // Finish index work before sending Telegram data. The shared remaining
    // budget then stays stable between a send precheck and its checkpoints.
    // Failure is still isolated so the other job can inspect its own state.
    const settled = [];
    for (const job of jobs) {
        try {
            settled.push({ status: 'fulfilled', value: await job.run() });
        } catch (reason) {
            settled.push({ status: 'rejected', reason });
        }
    }
    const result = {
        cron: event?.cron || null,
        hourly,
        archiveScheduled,
        index: null,
        archive: null,
        errors: [],
        d1QueryBudget: getD1QueryBudget(env)?.snapshot(),
    };

    for (let index = 0; index < settled.length; index++) {
        const job = jobs[index];
        const outcome = settled[index];
        if (outcome.status === 'fulfilled') {
            result[job.name] = outcome.value;
            continue;
        }
        const error = outcome.reason?.message || String(outcome.reason);
        result.errors.push({ job: job.name, error });
        console.error(`[scheduled] ${job.name} maintenance failed:`, outcome.reason);
    }

    return result;
}

/**
 * Register scheduled work with the Worker execution context. Returning the
 * same promise also makes local invocation and tests deterministic.
 */
export function runScheduledMaintenance(event, env, ctx, dependencies = {}) {
    const task = executeScheduledMaintenance(event, env, dependencies);
    if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(task);
    }
    return task;
}
