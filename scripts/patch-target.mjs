import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve the asset root a patch may modify.
 *
 * Builds always pass the staging directory explicitly. Standalone patch
 * commands default to the generated `.wrangler-assets` tree, never the
 * checked-in, content-addressed bundles under `js/`.
 */
export function resolvePatchTarget(scriptUrl, args = process.argv.slice(2)) {
    let requested = '';
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '--root') {
            requested = args[index + 1] || '';
            break;
        }
        if (arg.startsWith('--root=')) {
            requested = arg.slice('--root='.length);
            break;
        }
        if (!arg.startsWith('-') && !requested) requested = arg;
    }

    const defaultRoot = path.resolve(path.dirname(fileURLToPath(scriptUrl)), '..', '.wrangler-assets');
    const target = path.resolve(requested || defaultRoot);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        throw new Error(`Patch target is not a directory: ${target}`);
    }
    return fs.realpathSync(target);
}

export function isDirectInvocation(scriptUrl) {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(scriptUrl);
}

export function countOccurrences(text, needle) {
    if (!needle) return 0;
    let count = 0;
    let offset = 0;
    while ((offset = text.indexOf(needle, offset)) !== -1) {
        count += 1;
        offset += needle.length;
    }
    return count;
}

export function writeIfChanged(file, before, after) {
    if (after === before) return false;
    fs.writeFileSync(file, after, 'utf8');
    return true;
}