import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
    NEW_FETCH_SETTINGS,
    NEW_RESTORE_CHUNK,
    NEW_RESTORE_RETRY,
    OLD_FETCH_SETTINGS,
    OLD_RESTORE_CHUNK,
    OLD_RESTORE_RETRY,
    patchBackupSettings,
} from '../scripts/patch-backup-settings.mjs';

const bundlePath = 'js/128.a59bdcad.js';

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function loadFetchSettings(apiRequest) {
    const method = NEW_FETCH_SETTINGS.replaceAll('(0,Ut.A)', '(0,apiRequest)');
    return new Function('apiRequest', `return ({${method}}).fetchSettings;`)(apiRequest);
}

function extractBetween(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `Missing start marker: ${startMarker}`);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
    return source.slice(start, end);
}

function loadRestoreProcessorFromBundle(source, apiRequest) {
    const errorSource = extractBetween(source, 'class Wc extends Error{', 'const Bc=');
    const processorSource = extractBetween(source, 'class qc{constructor', 'var Kc=qc;')
        .replaceAll('await(0,Ut.A)', 'await apiRequest');
    const factorySource = `${errorSource}\n${processorSource}\n` +
        'return { RestoreProcessor: qc, BatchOperationError: Wc };';
    return new Function('apiRequest', factorySource)(apiRequest);
}

function loadRestoreProcessorFromStaging(apiRequest) {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-restore-partial-patch-'));
    try {
        const stagedPath = path.join(staging, bundlePath);
        fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
        fs.copyFileSync(bundlePath, stagedPath);

        const result = patchBackupSettings(staging);
        assert.equal(result.changed, true);
        assert.equal(result.skipped, false);

        return loadRestoreProcessorFromBundle(fs.readFileSync(stagedPath, 'utf8'), apiRequest);
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

function chunkResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function createRestoreBackup(fileIds, settingKeys = []) {
    return {
        timestamp: 123456789,
        data: {
            files: Object.fromEntries(fileIds.map(fileId => [fileId, {
                metadata: { FileName: fileId.split('/').pop() },
                value: 'body',
            }])),
            settings: Object.fromEntries(settingKeys.map(key => [key, { enabled: true }])),
        },
    };
}

describe('fail-closed settings backup frontend patch', () => {
    it('rejects HTTP, protocol, and network failures instead of returning an empty settings map', async () => {
        const fetchSettings = loadFetchSettings(async () => new Response(JSON.stringify({
            success: false,
            error: 'database unavailable',
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
        }));

        await assert.rejects(fetchSettings, error => {
            assert.equal(error.code, 'SETTINGS_FETCH_FAILED');
            assert.match(error.message, /database unavailable/);
            return true;
        });

        const missingSettings = loadFetchSettings(async () => new Response(JSON.stringify({
            success: true,
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }));
        await assert.rejects(missingSettings, /Failed to fetch settings/);

        const networkFailure = loadFetchSettings(async () => {
            throw new TypeError('fetch failed');
        });
        await assert.rejects(networkFailure, error => {
            assert.equal(error.code, 'SETTINGS_FETCH_FAILED');
            assert.match(error.message, /backup was not downloaded/);
            return true;
        });
    });

    it('returns a complete settings object without changing the success payload', async () => {
        const expected = { 'sysConfig@page': { config: [] } };
        const fetchSettings = loadFetchSettings(async () => new Response(JSON.stringify({
            success: true,
            settings: expected,
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }));

        assert.deepEqual(await fetchSettings(), expected);
    });

    it('patches staging idempotently and leaves the checked-in bundle byte-identical', () => {
        const sourceHash = sha256(bundlePath);
        const source = fs.readFileSync(bundlePath, 'utf8');
        assert.ok(source.includes(OLD_FETCH_SETTINGS));
        assert.ok(source.includes(OLD_RESTORE_CHUNK));
        assert.ok(source.includes(OLD_RESTORE_RETRY));
        assert.equal(source.includes(NEW_FETCH_SETTINGS), false);
        assert.equal(source.includes(NEW_RESTORE_CHUNK), false);
        assert.equal(source.includes(NEW_RESTORE_RETRY), false);

        const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-backup-settings-patch-'));
        try {
            const stagedPath = path.join(staging, bundlePath);
            fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
            fs.copyFileSync(bundlePath, stagedPath);

            const first = patchBackupSettings(staging);
            assert.equal(first.changed, true);
            assert.equal(first.skipped, false);
            const firstHash = sha256(stagedPath);
            const firstSource = fs.readFileSync(stagedPath, 'utf8');
            assert.ok(firstSource.includes(NEW_FETCH_SETTINGS));
            assert.ok(firstSource.includes(NEW_RESTORE_CHUNK));
            assert.ok(firstSource.includes(NEW_RESTORE_RETRY));

            const second = patchBackupSettings(staging);
            assert.equal(second.changed, false);
            assert.equal(second.skipped, true);
            assert.equal(sha256(stagedPath), firstHash);
            assert.equal(sha256(bundlePath), sourceHash);

            execFileSync(process.execPath, [
                'scripts/patch-backup-settings.mjs',
                '--root',
                staging,
            ], { stdio: 'pipe' });
            assert.equal(sha256(stagedPath), firstHash);
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    });

    it('adds the partial restore guard when only the settings backup patch is present', () => {
        const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-backup-upgrade-patch-'));
        try {
            const stagedPath = path.join(staging, bundlePath);
            fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
            const original = fs.readFileSync(bundlePath, 'utf8');
            fs.writeFileSync(
                stagedPath,
                original.replace(OLD_FETCH_SETTINGS, NEW_FETCH_SETTINGS),
                'utf8',
            );

            const result = patchBackupSettings(staging);
            assert.equal(result.changed, true);
            assert.equal(result.skipped, false);
            const patched = fs.readFileSync(stagedPath, 'utf8');
            assert.ok(patched.includes(NEW_FETCH_SETTINGS));
            assert.ok(patched.includes(NEW_RESTORE_CHUNK));
            assert.ok(patched.includes(NEW_RESTORE_RETRY));
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    });

    it('is wired into the deployment asset pipeline', () => {
        const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
        assert.equal(pkg.scripts['patch:backup-settings'], 'node scripts/patch-backup-settings.mjs');
        const pipeline = fs.readFileSync('scripts/apply-asset-patches.mjs', 'utf8');
        assert.match(pipeline, /patchBackupSettings/);
        assert.match(pipeline, /patch-backup-settings\.mjs/);
    });
});

describe('partial restore staging behavior', () => {
    it('stops the current batch and all later batches when a chunk reports partial success', async () => {
        const requests = [];
        let reportedError = null;
        const apiRequest = async (url, options = {}) => {
            requests.push({
                url,
                body: JSON.parse(options.body),
            });
            return chunkResponse({
                success: false,
                restoredCount: 1,
                failedCount: 1,
                error: 'Failed to restore 1 record(s)',
                errors: [{ key: 'photos/b.jpg', error: 'write failed' }],
            }, 207);
        };
        const { RestoreProcessor } = loadRestoreProcessorFromStaging(apiRequest);
        const processor = new RestoreProcessor({
            chunkSize: 2,
            maxRetries: 3,
            retryDelay: 0,
            onError: error => {
                reportedError = error;
            },
        });

        const backup = createRestoreBackup(
            ['photos/a.jpg', 'photos/b.jpg', 'photos/c.jpg', 'photos/d.jpg'],
            ['sysConfig@page'],
        );
        const error = await processor.restore(backup).then(
            () => null,
            restoreError => restoreError,
        );

        assert.ok(error);
        assert.equal(error.code, 'RESTORE_PARTIAL');
        assert.equal(error.partial, true);
        assert.equal(error.recoverable, false);
        assert.equal(error.restoredCount, 1);
        assert.equal(error.failedCount, 1);
        assert.deepEqual(error.failedItems, ['photos/b.jpg']);
        assert.match(error.message, /已恢复 1 条/);
        assert.match(error.message, /失败 1 条/);
        assert.match(error.message, /photos\/b\.jpg/);
        assert.match(error.suggestion, /仅核对失败项/);
        assert.equal(reportedError, error);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, '/api/manage/batch/restore/chunk');
        assert.equal(requests[0].body.type, 'files');
        assert.deepEqual(Object.keys(requests[0].body.data), [
            'photos/a.jpg',
            'photos/b.jpg',
        ]);
    });

    it('keeps normal full-success chunks unchanged', async () => {
        const requests = [];
        const apiRequest = async (url, options = {}) => {
            const body = JSON.parse(options.body);
            requests.push({ url, body });
            return chunkResponse({
                success: true,
                restoredCount: Object.keys(body.data).length,
                failedCount: 0,
            });
        };
        const { RestoreProcessor } = loadRestoreProcessorFromStaging(apiRequest);
        const processor = new RestoreProcessor({
            chunkSize: 1,
            maxRetries: 3,
            retryDelay: 0,
        });

        const result = await processor.restore(createRestoreBackup(
            ['photos/a.jpg', 'photos/b.jpg'],
            ['sysConfig@page'],
        ));

        assert.deepEqual(result, {
            success: true,
            restoredFiles: 2,
            restoredSettings: 1,
            failedFiles: 0,
            failedSettings: 0,
            backupTimestamp: 123456789,
        });
        assert.deepEqual(requests.map(request => request.body.type), [
            'files',
            'files',
            'settings',
        ]);
    });

    it('still retries retryable HTTP failures before succeeding', async () => {
        let requestCount = 0;
        const apiRequest = async () => {
            requestCount += 1;
            if (requestCount === 1) {
                return chunkResponse({ error: 'temporary database error' }, 500);
            }
            return chunkResponse({
                success: true,
                restoredCount: 1,
                failedCount: 0,
            });
        };
        const { RestoreProcessor } = loadRestoreProcessorFromStaging(apiRequest);
        const processor = new RestoreProcessor({
            chunkSize: 10,
            maxRetries: 2,
            retryDelay: 1,
        });

        const result = await processor.restore(createRestoreBackup(['photos/a.jpg']));

        assert.equal(result.success, true);
        assert.equal(result.restoredFiles, 1);
        assert.equal(requestCount, 2);
    });

    it('still retries a failed chunk when no records were committed', async () => {
        let requestCount = 0;
        const apiRequest = async () => {
            requestCount += 1;
            return chunkResponse({
                success: false,
                restoredCount: 0,
                failedCount: 1,
                error: 'temporary write failure',
            });
        };
        const { RestoreProcessor } = loadRestoreProcessorFromStaging(apiRequest);
        const processor = new RestoreProcessor({
            chunkSize: 10,
            maxRetries: 2,
            retryDelay: 1,
        });

        const error = await processor.restore(createRestoreBackup(['photos/a.jpg'])).then(
            () => null,
            restoreError => restoreError,
        );

        assert.ok(error);
        assert.equal(error.code, 'CHUNK_RESTORE_FAILED');
        assert.notEqual(error.code, 'RESTORE_PARTIAL');
        assert.equal(requestCount, 2);
    });
});
