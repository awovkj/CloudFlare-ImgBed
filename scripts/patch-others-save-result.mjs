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
const patchMarker = 'others-save-result-patch:v1';

export const OLD_SAVE_SETTINGS = 'saveSettings(){const t=this.settings.musicPlayer?.password||"",e=!0===this.settings.musicPlayer?.clearPassword;(0,Ut.A)("/api/manage/sysConfig/others",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(this.settings)}).then(()=>{this.$message.success("设置已保存"),this.settings.musicPlayer&&(this.settings.musicPlayer.passwordConfigured=e?!1:this.settings.musicPlayer.passwordConfigured||!!t,this.settings.musicPlayer.password="",this.settings.musicPlayer.clearPassword=!1)})}';

export const NEW_SAVE_SETTINGS = 'async saveSettings(){/* others-save-result-patch:v1 */const t=this.settings.musicPlayer?.password||"",e=!0===this.settings.musicPlayer?.clearPassword;let r;'
    + 'try{r=await(0,Ut.A)("/api/manage/sysConfig/others",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(this.settings)})}'
    + 'catch(i){this.$message.error("保存失败：网络异常，请稍后重试");return}'
    + 'if(!r.ok){let i="";try{const s=await r.json();i="string"==typeof s?.error?s.error:"string"==typeof s?.message?s.message:""}catch{}this.$message.error(i||"保存失败（HTTP "+r.status+"）");return}'
    + 'this.$message.success("设置已保存"),this.settings.musicPlayer&&(this.settings.musicPlayer.passwordConfigured=e?!1:this.settings.musicPlayer.passwordConfigured||!!t,this.settings.musicPlayer.password="",this.settings.musicPlayer.clearPassword=!1)}';

/**
 * Make the "other settings" save action surface HTTP and network failures.
 * The music patch runs first and owns the current save handler, so this patch
 * must replace its exact output and preserve the transient password handling.
 */
export function patchOthersSaveResult(root) {
    const bundlePath = path.join(root, bundleRelativePath);
    const original = fs.readFileSync(bundlePath, 'utf8');
    const markerCount = countOccurrences(original, patchMarker);

    if (markerCount === 1) {
        if (countOccurrences(original, NEW_SAVE_SETTINGS) !== 1) {
            throw new Error(`${bundleRelativePath}: others save patch marker is present without the expected handler`);
        }
        return { changed: false, skipped: true };
    }
    if (markerCount !== 0) {
        throw new Error(`${bundleRelativePath}: duplicate others save patch markers`);
    }

    const oldHandlerCount = countOccurrences(original, OLD_SAVE_SETTINGS);
    if (oldHandlerCount !== 1) {
        throw new Error(`${bundleRelativePath}: expected one music-patched save handler, found ${oldHandlerCount}`);
    }

    const patched = original.replace(OLD_SAVE_SETTINGS, NEW_SAVE_SETTINGS);
    if (countOccurrences(patched, NEW_SAVE_SETTINGS) !== 1 || countOccurrences(patched, patchMarker) !== 1) {
        throw new Error(`${bundleRelativePath}: failed to install others save patch`);
    }

    return {
        changed: writeIfChanged(bundlePath, original, patched),
        skipped: false,
    };
}

if (isDirectInvocation(import.meta.url)) {
    const root = resolvePatchTarget(import.meta.url);
    const result = patchOthersSaveResult(root);
    if (result.skipped) {
        console.log(`skip ${bundleRelativePath}: others save result patch already present`);
    } else {
        console.log(`patched ${bundleRelativePath} with others save result handling`);
    }
}
