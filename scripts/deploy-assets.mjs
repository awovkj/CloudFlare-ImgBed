import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addCommonAssetIgnores, loadAssetIgnore, shouldIgnoreAsset } from './asset-ignore.mjs';

/**
 * Build a fresh asset tree in a private staging directory, optionally patch the
 * staged bytes, then publish it with a directory rename.
 *
 * The source tree (including checked-in hash-named bundles) is never modified.
 * A failed copy/patch leaves the previous published tree untouched.
 */
export function copyDeployAssets(sourceRoot, options = {}) {
    const root = fs.realpathSync(sourceRoot);
    const dest = path.resolve(root, '.wrangler-assets');
    const ignored = addCommonAssetIgnores(loadAssetIgnore(root));
    // Validate the exact deletion target before any recursive filesystem operation.
    if (path.dirname(dest) !== root || path.basename(dest) !== '.wrangler-assets') {
        throw new Error('Unsafe asset destination');
    }
    if (fs.existsSync(dest)) {
        assertNoLinks(dest);
        if (fs.realpathSync(dest) !== dest) throw new Error('Unsafe asset destination');
    }

    const staging = fs.mkdtempSync(path.join(root, '.wrangler-assets.staging-'));
    let copied = 0;
    try {
        for (const entry of fs.readdirSync(root)) {
            if (shouldIgnoreAsset(entry, ignored)) continue;
            const src = path.join(root, entry);
            if (fs.lstatSync(src).isSymbolicLink()) continue;
            fs.cpSync(src, path.join(staging, entry), {
                recursive: true,
                filter: candidate => !fs.lstatSync(candidate).isSymbolicLink()
                    && !shouldIgnoreAsset(path.relative(root, candidate).split(path.sep).join('/'), ignored),
            });
            copied++;
        }

        assertNoLinks(staging);
        if (typeof options.beforePublish === 'function') {
            options.beforePublish(staging);
        }
        assertNoLinks(staging);

        publishStagedAssets(root, staging, dest);
        return copied;
    } finally {
        if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    }
}

function publishStagedAssets(root, staging, dest) {
    const backup = path.join(root, `.wrangler-assets.backup-${process.pid}-${crypto.randomUUID()}`);
    const hadDestination = fs.existsSync(dest);

    if (hadDestination) fs.renameSync(dest, backup);
    try {
        fs.renameSync(staging, dest);
    } catch (error) {
        if (hadDestination && fs.existsSync(backup)) {
            fs.renameSync(backup, dest);
        }
        throw error;
    }

    if (hadDestination && fs.existsSync(backup)) {
        fs.rmSync(backup, { recursive: true, force: true });
    }
}

function assertNoLinks(directory) {
    if (fs.lstatSync(directory).isSymbolicLink()) {
        throw new Error('Asset destination contains a symbolic link: ' + directory);
    }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('Asset destination contains a symbolic link: ' + full);
        if (entry.isDirectory()) assertNoLinks(full);
    }
}