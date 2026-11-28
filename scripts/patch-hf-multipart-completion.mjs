#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { isDirectInvocation, resolvePatchTarget, writeIfChanged } from './patch-target.mjs';

const original = 'n.length>0&&(r.multipartParts=n,r.uploadAction=i.uploadAction);';
const patched = 'n.length>0&&(r.multipartParts=n);';
const originalLog = 'console.log("Upload info:",i)';
const patchedLog = 'console.log("LFS upload mode:",i.alreadyExists?"already-exists":i.uploadAction?.header?.chunk_size?"multipart":"basic")';

export function patchHfMultipartCommit(bundle) {
    const oldCount = bundle.split(original).length - 1;
    const newCount = bundle.split(patched).length - 1;
    if (oldCount === 0 && newCount === 1) return bundle;
    if (oldCount !== 1 || newCount !== 0) {
        throw new Error('HF multipart commit patch: expected exactly one supported commit expression');
    }
    // Completion uses the issued server session, not a replay of signed part URLs.
    return bundle.replace(original, patched);
}

export function redactHfUploadInfo(bundle) {
    const oldCount = bundle.split(originalLog).length - 1;
    const newCount = bundle.split(patchedLog).length - 1;
    if (oldCount === 0 && newCount === 1) return bundle;
    if (oldCount !== 1 || newCount !== 0) {
        throw new Error('HF upload log patch: expected exactly one supported log expression');
    }
    return bundle.replace(originalLog, patchedLog);
}

/**
 * Apply the HF commit/log patches to a staging asset root.
 * The checked-in uploader bundle is read-only input to this process.
 */
export function patchHfCompletionFiles(root) {
    const file = path.join(root, 'js', '274.9b7364f3.js');
    const before = fs.readFileSync(file, 'utf8');
    const after = redactHfUploadInfo(patchHfMultipartCommit(before));
    return writeIfChanged(file, before, after) ? 1 : 0;
}

if (isDirectInvocation(import.meta.url)) {
    const root = resolvePatchTarget(import.meta.url);
    const changed = patchHfCompletionFiles(root);
    console.log(`Applied HF multipart commit patch (${changed} files updated)`);
}