#!/usr/bin/env node

import { patchAdminSession } from './patch-admin-session.mjs';
import { patchMusicAdminPassword } from './patch-music-admin-password.mjs';
import { patchTgUploadPerformance } from './patch-tg-upload-performance.mjs';
import { patchHfCompletionFiles } from './patch-hf-multipart-completion.mjs';
import { isDirectInvocation, resolvePatchTarget } from './patch-target.mjs';

/**
 * Apply every maintained frontend patch to an isolated asset staging root.
 * This function is synchronous so the staging tree can be published atomically
 * after all patches succeed.
 */
export function applyAssetPatches(root) {
    const adminChanged = patchAdminSession(root);
    console.log(`Applied admin session logout patch (${adminChanged} file${adminChanged === 1 ? '' : 's'} updated)`);

    const music = patchMusicAdminPassword(root);
    if (music.skipped) {
        console.log('skip js/128.a59bdcad.js: music admin password patch already present');
    } else {
        console.log('patched js/128.a59bdcad.js with music admin password controls');
    }

    const tgChanged = patchTgUploadPerformance(root);
    console.log(`✓ Applied Telegram large-upload performance patch (${tgChanged} file${tgChanged === 1 ? '' : 's'} updated)`);

    const hfChanged = patchHfCompletionFiles(root);
    console.log(`Applied HF multipart commit patch (${hfChanged} file${hfChanged === 1 ? '' : 's'} updated)`);

    return {
        adminSession: adminChanged,
        musicAdminPassword: music,
        telegramUpload: tgChanged,
        huggingFaceMultipart: hfChanged,
    };
}

if (isDirectInvocation(import.meta.url)) {
    const root = resolvePatchTarget(import.meta.url);
    applyAssetPatches(root);
}