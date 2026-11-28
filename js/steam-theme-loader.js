/**
 * Steam Library theme loader
 *
 * The theme is opt-in from the backend (System Settings → Page Settings →
 * "Enable Steam Library Theme"). It is disabled by default, so this loader
 * must not add any visual style unless the saved page config explicitly
 * returns steamThemeEnabled === true.
 *
 * Flow:
 *   1. Apply the locally cached state immediately (avoids a flash for returning
 *      visitors when the theme is already enabled).
 *   2. Read /api/userConfig from the Worker, which is the source of truth.
 *   3. Wrap fetch so a successful page-config save immediately refreshes the
 *      active tab. localStorage + the storage event keeps other tabs in sync.
 */
(function attachSteamThemeLoader(global) {
    'use strict';

    var CSS_HREF = '/css/steam-library-theme.css';
    var CSS_ID = 'steam-library-theme-css';
    var CACHE_KEY = 'sanyue:steam-theme-enabled';
    var CONFIG_ENDPOINT = '/api/userConfig';
    var SAVE_ENDPOINT = '/api/manage/sysConfig/page';

    var currentEnabled = null;
    var requestSequence = 0;
    var refreshTimer = 0;
    var nativeFetch = typeof global.fetch === 'function'
        ? global.fetch.bind(global)
        : null;

    function readCache() {
        try {
            var value = global.localStorage.getItem(CACHE_KEY);
            if (value === '1') return true;
            if (value === '0') return false;
        } catch (error) {
            // Storage can be unavailable in private or locked-down contexts.
        }
        return null;
    }

    function writeCache(enabled) {
        try {
            global.localStorage.setItem(CACHE_KEY, enabled ? '1' : '0');
        } catch (error) {
            // Cache is an optimisation only.
        }
    }

    function ensureStyleLink() {
        var link = document.getElementById(CSS_ID);
        if (link) return link;

        link = document.createElement('link');
        link.id = CSS_ID;
        link.rel = 'stylesheet';
        link.href = CSS_HREF;
        link.setAttribute('data-steam-library-theme', 'true');
        (document.head || document.documentElement).appendChild(link);
        return link;
    }

    function removeStyleLink() {
        var link = document.getElementById(CSS_ID);
        if (link && link.parentNode) link.parentNode.removeChild(link);
    }

    function applyTheme(enabled, options) {
        var next = enabled === true;
        var changed = currentEnabled !== next;
        currentEnabled = next;

        if (next) {
            ensureStyleLink();
            document.documentElement.setAttribute('data-steam-theme', 'on');
        } else {
            removeStyleLink();
            document.documentElement.removeAttribute('data-steam-theme');
        }

        if (!options || options.persist !== false) writeCache(next);

        if (changed) {
            global.dispatchEvent(new CustomEvent('steam-theme-change', {
                detail: { enabled: next },
            }));
        }

        return next;
    }

    async function refreshTheme() {
        if (!nativeFetch) return currentEnabled;

        var sequence = ++requestSequence;
        try {
            var response = await nativeFetch(CONFIG_ENDPOINT, {
                cache: 'no-store',
                credentials: 'same-origin',
                headers: { Accept: 'application/json' },
            });
            if (!response.ok) return currentEnabled;

            var config = await response.json();
            if (sequence !== requestSequence) return currentEnabled;

            return applyTheme(config && config.steamThemeEnabled === true);
        } catch (error) {
            // Keep the cached state when the public config endpoint is
            // temporarily unavailable. A missing cache therefore stays off.
            return currentEnabled;
        }
    }

    function scheduleRefresh(delay) {
        global.clearTimeout(refreshTimer);
        refreshTimer = global.setTimeout(refreshTheme, delay || 0);
    }

    function requestPath(input) {
        try {
            if (typeof input === 'string') return input;
            if (input && typeof input.url === 'string') return input.url;
            if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
        } catch (error) {
            // Ignore malformed request descriptors.
        }
        return '';
    }

    function requestMethod(input, init) {
        var method = init && init.method;
        if (!method && input && typeof input.method === 'string') method = input.method;
        return String(method || 'GET').toUpperCase();
    }

    if (nativeFetch) {
        global.fetch = function wrappedFetch(input, init) {
            var promise = nativeFetch(input, init);
            try {
                var path = requestPath(input);
                if (path.indexOf(SAVE_ENDPOINT) !== -1 && requestMethod(input, init) === 'POST') {
                    promise.then(function (response) {
                        if (response && response.ok) scheduleRefresh(80);
                    }, function () {
                        // The caller still owns the original rejection.
                    });
                }
            } catch (error) {
                // Never alter the request/response contract.
            }
            return promise;
        };
    }

    if (global.addEventListener) {
        global.addEventListener('storage', function (event) {
            if (event.key !== CACHE_KEY) return;
            applyTheme(event.newValue === '1', { persist: false });
        });
    }

    // Reconcile when a bfcached page becomes visible again; this also picks up
    // changes saved from an admin tab without requiring a hard reload.
    if (document.addEventListener) {
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible') scheduleRefresh(120);
        });
    }

    var cached = readCache();
    if (cached === true) applyTheme(true, { persist: false });
    refreshTheme();

    global.SteamLibraryTheme = {
        refresh: refreshTheme,
        isEnabled: function () { return currentEnabled === true; },
    };
})(typeof globalThis !== 'undefined' ? globalThis : window);