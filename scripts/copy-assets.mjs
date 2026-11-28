#!/usr/bin/env node
/** Build deployable assets in staging, patch the copy, then publish atomically. */
import path from 'path';
import { fileURLToPath } from 'url';
import { copyDeployAssets } from './deploy-assets.mjs';
import { applyAssetPatches } from './apply-asset-patches.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// copyDeployAssets copies source assets to a private staging directory, applies
// patches only to that copy through beforePublish, and atomically swaps the
// completed tree into .wrangler-assets. Checked-in hash bundles stay untouched.
const copied = copyDeployAssets(root, {
    beforePublish: applyAssetPatches,
});
console.log(`Copied ${copied} entries to .wrangler-assets`);