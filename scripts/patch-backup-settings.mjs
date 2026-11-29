#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import {
    countOccurrences,
    isDirectInvocation,
    resolvePatchTarget,
    writeIfChanged,
} from './patch-target.mjs';

const bundleRelativePath = 'js/128.a59bdcad.js';
const patchMarker = 'no partial backup was downloaded.';
const partialRestoreMarker = '自动重试已停止。请仅核对失败项';

export const OLD_FETCH_SETTINGS = 'async fetchSettings(){try{const t=await(0,Ut.A)("/api/manage/batch/settings");if(!t.ok)return console.warn("Failed to fetch settings:",t.status),{};const e=await t.json();return e.settings||{}}catch(t){return console.warn("Failed to fetch settings:",t),{}}}';

export const NEW_FETCH_SETTINGS = 'async fetchSettings(){let t;try{t=await(0,Ut.A)("/api/manage/batch/settings")}catch(e){const i=new Error("Failed to fetch settings; backup was not downloaded.");i.code="SETTINGS_FETCH_FAILED";i.recoverable=!0;i.suggestion="Check your network connection and retry.";i.cause=e;throw i}let e=null;try{e=await t.json()}catch{}if(!t.ok||!e||e.success!==!0||!e.settings||"object"!==typeof e.settings||Array.isArray(e.settings)){const i=new Error(e?.error||"Failed to fetch settings: "+t.status);i.code="SETTINGS_FETCH_FAILED";i.recoverable=!0;i.suggestion="Fix the server error and retry; no partial backup was downloaded.";throw i}return e.settings}';

export const OLD_RESTORE_CHUNK = 'const s=await i.json();if(!s.success)throw new Wc(s.error||"恢复分块失败","CHUNK_RESTORE_FAILED",!0,"请稍后重试");return s';

export const NEW_RESTORE_CHUNK = 'const s=await i.json();if(!s.success){const partialRestoredCount=Number(s.restoredCount)||0;if(partialRestoredCount>0){const partialFailedCount=Number(s.failedCount)||0;const partialFailedItems=(Array.isArray(s.errors)?s.errors:[]).map(item=>item&&"string"==typeof item.key?item.key:"").filter(Boolean);const partialDetails=partialFailedItems.length?"；失败项："+partialFailedItems.join("、"):"";const partialError=new Wc("恢复部分完成：已恢复 "+partialRestoredCount+" 条，失败 "+partialFailedCount+" 条"+partialDetails,"RESTORE_PARTIAL",!1,"自动重试已停止。请仅核对失败项并重新导入这些记录，已成功恢复的记录不要重放。");partialError.partial=!0;partialError.restoredCount=partialRestoredCount;partialError.failedCount=partialFailedCount;partialError.failedItems=partialFailedItems;throw partialError}throw new Wc(s.error||"恢复分块失败","CHUNK_RESTORE_FAILED",!0,"请稍后重试")}return s';

export const OLD_RESTORE_RETRY = 'catch(s){if(i=s,s instanceof Wc&&("AUTH_FAILED"===s.code||"FORBIDDEN"===s.code||"ABORTED"===s.code))throw s;if(n<this.maxRetries){const t=this.retryDelay*Math.pow(2,n-1);await this.sleep(t)}}throw i}async uploadChunk(t,e){try{const i=await(0,Ut.A)("/api/manage/batch/restore/chunk",';

export const NEW_RESTORE_RETRY = 'catch(s){if(i=s,s instanceof Wc&&("AUTH_FAILED"===s.code||"FORBIDDEN"===s.code||"ABORTED"===s.code||"RESTORE_PARTIAL"===s.code))throw s;if(n<this.maxRetries){const t=this.retryDelay*Math.pow(2,n-1);await this.sleep(t)}}throw i}async uploadChunk(t,e){try{const i=await(0,Ut.A)("/api/manage/batch/restore/chunk",';

/**
 * Apply the fail-closed backup and restore safety patches to the staging
 * bundle. A missing/partial settings response must abort backup generation,
 * and a restore chunk that committed some records must never be replayed
 * automatically as if none of its writes had succeeded.
 */
export function patchBackupSettings(root) {
    const bundlePath = path.join(root, bundleRelativePath);
    const original = fs.readFileSync(bundlePath, 'utf8');
    let patched = original;
    let changed = false;

    if (patched.includes(NEW_FETCH_SETTINGS)) {
        if (countOccurrences(patched, patchMarker) !== 1) {
            throw new Error(`${bundleRelativePath}: invalid duplicate settings backup patch marker`);
        }
    } else {
        const markerCount = countOccurrences(patched, patchMarker);
        if (markerCount !== 0) {
            throw new Error(`${bundleRelativePath}: settings backup patch marker is present without the expected handler`);
        }

        const matches = countOccurrences(patched, OLD_FETCH_SETTINGS);
        if (matches !== 1) {
            throw new Error(`${bundleRelativePath}: expected one settings fetch handler, found ${matches}`);
        }

        patched = patched.replace(OLD_FETCH_SETTINGS, NEW_FETCH_SETTINGS);
        if (countOccurrences(patched, patchMarker) !== 1) {
            throw new Error(`${bundleRelativePath}: failed to install settings backup patch marker`);
        }
        changed = true;
    }

    const partialRestoreInstalled =
        patched.includes(NEW_RESTORE_CHUNK) && patched.includes(NEW_RESTORE_RETRY);

    if (partialRestoreInstalled) {
        if (countOccurrences(patched, partialRestoreMarker) !== 1) {
            throw new Error(`${bundleRelativePath}: invalid partial restore patch marker`);
        }
        if (countOccurrences(patched, OLD_RESTORE_CHUNK) !== 0 ||
            countOccurrences(patched, OLD_RESTORE_RETRY) !== 0) {
            throw new Error(`${bundleRelativePath}: partial restore patch is present alongside unpatched restore handlers`);
        }
    } else {
        if (countOccurrences(patched, partialRestoreMarker) !== 0) {
            throw new Error(`${bundleRelativePath}: partial restore patch marker is present without the expected handlers`);
        }

        const chunkMatches = countOccurrences(patched, OLD_RESTORE_CHUNK);
        if (chunkMatches !== 1) {
            throw new Error(`${bundleRelativePath}: expected one restore chunk response handler, found ${chunkMatches}`);
        }

        const retryMatches = countOccurrences(patched, OLD_RESTORE_RETRY);
        if (retryMatches !== 1) {
            throw new Error(`${bundleRelativePath}: expected one restore retry handler, found ${retryMatches}`);
        }

        patched = patched
            .replace(OLD_RESTORE_CHUNK, NEW_RESTORE_CHUNK)
            .replace(OLD_RESTORE_RETRY, NEW_RESTORE_RETRY);
        if (countOccurrences(patched, partialRestoreMarker) !== 1) {
            throw new Error(`${bundleRelativePath}: failed to install partial restore patch marker`);
        }
        changed = true;
    }

    if (!changed) {
        return { changed: false, skipped: true };
    }

    return {
        changed: writeIfChanged(bundlePath, original, patched),
        skipped: false,
    };
}

if (isDirectInvocation(import.meta.url)) {
    const root = resolvePatchTarget(import.meta.url);
    const result = patchBackupSettings(root);
    if (result.skipped) {
        console.log(`skip ${bundleRelativePath}: backup and partial restore patches already present`);
    } else {
        console.log(`patched ${bundleRelativePath} with fail-closed backup and partial restore guard`);
    }
}
