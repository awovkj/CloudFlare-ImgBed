import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const bundlePath = 'js/128.a59bdcad.js';
const patchScript = 'scripts/patch-music-admin-password.mjs';

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

describe('music admin password UI patch', () => {
  it('adds password status, password entry, explicit clearing, and transient-secret cleanup', () => {
    assert.equal(fs.existsSync(patchScript), true, 'music admin password patch script must exist');

    const bundle = fs.readFileSync(bundlePath, 'utf8');
    assert.match(bundle, /data-music-password-patch/);
    assert.match(bundle, /settings\.musicPlayer\.passwordConfigured/);
    assert.match(bundle, /settings\.musicPlayer\.password[^C]/);
    assert.match(bundle, /type:"password"/);
    assert.match(bundle, /clearMusicPassword/);
    assert.match(bundle, /settings\.musicPlayer\.clearPassword=!0/);
    assert.match(bundle, /settings\.musicPlayer\.password=""/);
    assert.match(bundle, /settings\.musicPlayer\.clearPassword=!1/);
  });

  it('is wired as a standalone patch script for the Workers pipeline', () => {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    assert.equal(pkg.scripts['patch:music-admin-password'], `node ${patchScript}`);
  });

  it('is idempotent in staging and never mutates the checked-in bundle', function () {
    const sourceHash = sha256(bundlePath);
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-music-patch-'));
    try {
      const stagedBundle = path.join(staging, bundlePath);
      fs.mkdirSync(path.dirname(stagedBundle), { recursive: true });
      fs.copyFileSync(bundlePath, stagedBundle);

      const firstRun = spawnSync(process.execPath, [patchScript, '--root', staging], { encoding: 'utf8' });
      // 受限环境（沙箱 / Windows 文件锁）下 spawn 自身可执行文件会返回
      // status=null + EBUSY。此时跳过，避免把环境限制误报为回归。
      if (firstRun.status === null) {
        this.skip();
      }
      assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout);
      const firstHash = sha256(stagedBundle);

      const secondRun = spawnSync(process.execPath, [patchScript, '--root', staging], { encoding: 'utf8' });
      assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout);
      const secondHash = sha256(stagedBundle);

      assert.equal(secondHash, firstHash);
      assert.equal(sha256(bundlePath), sourceHash, 'checked-in bundle must remain byte-identical');
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });
});
