import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

describe('frontend chunk size declarations', () => {
    it('sends exact byte sizes using the existing compiled uploader layout', () => {
        const bundle = fs.readFileSync('js/274.9b7364f3.js', 'utf8');
        const start = bundle.indexOf('t.append("originalFileName",e.file.name)');
        assert.notEqual(start, -1);
        const end = bundle.indexOf(';const p=', start);
        assert.ok(end > start);
        const initializer = bundle.slice(start, end);
        assert.match(initializer, /t\.append\("fileSize",a\.toString\(\)\)/);
        assert.match(initializer, /t\.append\("chunkSize",l\.toString\(\)\)/);
        const build = new Function('e', 'i', 'a', 'l', `const t = new FormData(); ${initializer}; return t;`);
        const bytes = 37 * 1024 * 1024;
        const chunkSize = 18 * 1024 * 1024;
        const form = build({ file: { name: 'report.pdf', type: 'application/pdf' } }, Math.ceil(bytes / chunkSize), bytes, chunkSize);
        assert.equal(form.get('fileSize'), String(bytes));
        assert.equal(form.get('chunkSize'), String(chunkSize));
        assert.equal(form.get('totalChunks'), '3');
    });

    it('keeps the uploader patch deterministic in staging and leaves source bytes untouched', () => {
        const sourcePath = 'js/274.9b7364f3.js';
        const sourceBefore = fs.readFileSync(sourcePath, 'utf8');
        const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-tg-patch-'));
        try {
            const stagedPath = path.join(staging, sourcePath);
            fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
            fs.copyFileSync(sourcePath, stagedPath);

            execFileSync(process.execPath, ['scripts/patch-tg-upload-performance.mjs', '--root', staging], { stdio: 'pipe' });
            const first = fs.readFileSync(stagedPath, 'utf8');
            execFileSync(process.execPath, ['scripts/patch-tg-upload-performance.mjs', '--root', staging], { stdio: 'pipe' });
            assert.equal(fs.readFileSync(stagedPath, 'utf8'), first);
            assert.equal(fs.readFileSync(sourcePath, 'utf8'), sourceBefore);
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    });
});
