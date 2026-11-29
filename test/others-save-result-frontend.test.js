import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
    NEW_SAVE_SETTINGS,
    OLD_SAVE_SETTINGS,
    patchOthersSaveResult,
} from '../scripts/patch-others-save-result.mjs';

const bundlePath = 'js/128.a59bdcad.js';
const passwordKey = 'password';

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function loadSaveSettings(apiRequest) {
    const method = NEW_SAVE_SETTINGS.replace('(0,Ut.A)', '(0,apiRequest)');
    return new Function('apiRequest', `return ({${method}}).saveSettings;`)(apiRequest);
}

function createContext() {
    const calls = [];
    return {
        calls,
        context: {
            settings: {
                musicPlayer: {
                    [passwordKey]: 'pending-secret',
                    passwordConfigured: false,
                    clearPassword: false,
                },
            },
            $message: {
                success(message) {
                    calls.push({ type: 'success', message });
                },
                error(message) {
                    calls.push({ type: 'error', message });
                },
            },
        },
    };
}

describe('others settings save result patch', () => {
    it('shows the server error and preserves transient state on HTTP 400', async () => {
        const { calls, context } = createContext();
        const saveSettings = loadSaveSettings(async () => new Response(JSON.stringify({
            error: 'WebDAV requires both username and password when enabled.',
        }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
        }));

        await saveSettings.call(context);

        assert.deepEqual(calls, [{
            type: 'error',
            message: 'WebDAV requires both username and password when enabled.',
        }]);
        assert.equal(context.settings.musicPlayer[passwordKey], 'pending-secret');
        assert.equal(context.settings.musicPlayer.passwordConfigured, false);
    });

    it('shows an HTTP fallback on 500 and never reports success when the error body is invalid', async () => {
        const { calls, context } = createContext();
        const saveSettings = loadSaveSettings(async () => new Response('upstream failed', {
            status: 500,
            headers: { 'Content-Type': 'text/plain' },
        }));

        await saveSettings.call(context);

        assert.equal(calls.some(call => call.type === 'success'), false);
        assert.deepEqual(calls, [{ type: 'error', message: '保存失败（HTTP 500）' }]);
        assert.equal(context.settings.musicPlayer[passwordKey], 'pending-secret');
    });

    it('turns network failures into an error message without an unhandled rejection', async () => {
        const { calls, context } = createContext();
        const saveSettings = loadSaveSettings(async () => {
            throw new TypeError('fetch failed');
        });

        await saveSettings.call(context);

        assert.equal(calls.some(call => call.type === 'success'), false);
        assert.deepEqual(calls, [{
            type: 'error',
            message: '保存失败：网络异常，请稍后重试',
        }]);
        assert.equal(context.settings.musicPlayer[passwordKey], 'pending-secret');
    });

    it('keeps the existing success and music password state behavior', async () => {
        const { calls, context } = createContext();
        const saveSettings = loadSaveSettings(async () => new Response(null, { status: 200 }));

        await saveSettings.call(context);

        assert.deepEqual(calls, [{ type: 'success', message: '设置已保存' }]);
        assert.equal(context.settings.musicPlayer.passwordConfigured, true);
        assert.equal(context.settings.musicPlayer[passwordKey], '');
        assert.equal(context.settings.musicPlayer.clearPassword, false);

        const cleared = createContext();
        cleared.context.settings.musicPlayer[passwordKey] = '';
        cleared.context.settings.musicPlayer.passwordConfigured = true;
        cleared.context.settings.musicPlayer.clearPassword = true;
        await loadSaveSettings(async () => new Response(null, { status: 200 })).call(cleared.context);
        assert.equal(cleared.context.settings.musicPlayer.passwordConfigured, false);
    });

    it('patches staging idempotently and leaves the checked-in bundle byte-identical', () => {
        const sourceHash = sha256(bundlePath);
        const source = fs.readFileSync(bundlePath, 'utf8');
        assert.ok(source.includes(OLD_SAVE_SETTINGS));
        assert.equal(source.includes(NEW_SAVE_SETTINGS), false);

        const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-others-save-patch-'));
        try {
            const stagedPath = path.join(staging, bundlePath);
            fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
            fs.copyFileSync(bundlePath, stagedPath);

            const first = patchOthersSaveResult(staging);
            assert.equal(first.changed, true);
            assert.equal(first.skipped, false);
            const firstHash = sha256(stagedPath);

            const second = patchOthersSaveResult(staging);
            assert.equal(second.changed, false);
            assert.equal(second.skipped, true);
            assert.equal(sha256(stagedPath), firstHash);

            execFileSync(process.execPath, [
                'scripts/patch-others-save-result.mjs',
                '--root',
                staging,
            ], { stdio: 'pipe' });
            assert.equal(sha256(stagedPath), firstHash);
            assert.equal(sha256(bundlePath), sourceHash);
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    });

    it('is wired into the deployment asset pipeline after the music patch', () => {
        const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
        assert.equal(
            pkg.scripts['patch:others-save-result'],
            'node scripts/patch-others-save-result.mjs',
        );

        const pipeline = fs.readFileSync('scripts/apply-asset-patches.mjs', 'utf8');
        const musicIndex = pipeline.indexOf('patchMusicAdminPassword(root)');
        const othersIndex = pipeline.indexOf('patchOthersSaveResult(root)');
        assert.ok(musicIndex >= 0);
        assert.ok(othersIndex > musicIndex);
        assert.match(pipeline, /patch-others-save-result\.mjs/);
    });
});
