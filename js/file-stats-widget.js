/**
 * 文件统计小部件 - 侧边栏嵌入式数据面板
 * 使用方法：在页面中添加 <div id="file-stats-widget"></div>
 * 然后引入此脚本即可
 */

(() => {

    const style = document.createElement('style');
    style.textContent = `
        .file-stats-widget {
            --file-stats-hint: #5f7992;
            background: var(--theme-surface, rgba(255, 255, 255, 0.74));
            border-radius: var(--theme-radius-lg, 20px);
            padding: 18px;
            color: var(--theme-text, #15314b);
            box-sizing: border-box;
            box-shadow: var(--theme-shadow, 0 18px 50px rgba(44, 88, 140, 0.12));
            backdrop-filter: blur(22px) saturate(150%);
            -webkit-backdrop-filter: blur(22px) saturate(150%);
            border: 1px solid var(--theme-border, rgba(123, 164, 220, 0.22));
            margin: 20px 0;
            animation: widgetFadeIn 0.5s ease;
            font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
            position: relative;
            overflow: hidden;
        }

        html.dark .file-stats-widget {
            --file-stats-hint: #cbd5e1;
        }

        .file-stats-widget::before {
            content: '';
            position: absolute;
            inset: 0;
            pointer-events: none;
            background: linear-gradient(135deg, rgba(255, 255, 255, 0.08), transparent 60%);
            border-radius: var(--theme-radius-lg, 24px);
        }

        @keyframes widgetFadeIn {
            from { opacity: 0; transform: translateY(16px); }
            to { opacity: 1; transform: translateY(0); }
        }

        .file-stats-header {
            display: flex;
            align-items: flex-start;
            justify-content: space-between;
            gap: 12px;
            margin-bottom: 14px;
            position: relative;
            z-index: 1;
        }

        .file-stats-heading {
            min-width: 0;
        }

        .file-stats-widget h3 {
            margin: 0;
            font-size: 16px;
            font-weight: 700;
            display: flex;
            align-items: center;
            gap: 7px;
            color: var(--theme-text, #15314b);
            line-height: 1.25;
            white-space: nowrap;
        }

        .file-stats-subtitle {
            margin-top: 3px;
            color: var(--file-stats-hint, #5f7992);
            font-size: 10px;
            font-weight: 700;
            letter-spacing: 0.03em;
            white-space: nowrap;
        }

        .file-stats-type-panel {
            display: flex;
            flex-direction: column;
            min-width: 0;
            min-height: 0;
        }

        .file-stats-type-panel .file-stats-donut-container {
            flex: 1;
            justify-content: center;
        }

        .file-stats-widget--share {
            display: flex;
            flex-direction: column;
        }

        .file-stats-widget--share .file-stats-header {
            align-items: flex-start;
        }

        .file-stats-widget--share .file-stats-bar-list {
            max-height: clamp(220px, calc(100vh - 440px), 360px);
        }

        .file-stats-widget--share .file-stats-count {
            border: 1px solid var(--theme-border, rgba(123, 164, 220, 0.28));
            border-radius: 999px;
            padding: 2px 7px;
            background: var(--theme-surface-strong, rgba(255, 255, 255, 0.8));
        }

        .file-stats-channel-strip {
            display: flex;
            align-items: center;
            gap: 7px;
            min-width: 0;
            margin-top: 10px;
            padding-top: 9px;
            border-top: 1px dashed var(--theme-border, rgba(123, 164, 220, 0.28));
            position: relative;
            z-index: 1;
        }

        .file-stats-channel-strip-title {
            flex: 0 0 auto;
            color: var(--file-stats-hint, #5f7992);
            font-size: 10px;
            font-weight: 700;
            letter-spacing: 0.03em;
        }

        .file-stats-channel-list {
            display: flex;
            align-items: center;
            gap: 5px;
            min-width: 0;
            overflow-x: auto;
            scrollbar-width: none;
            padding-bottom: 1px;
        }

        .file-stats-channel-list::-webkit-scrollbar {
            display: none;
        }

        .file-stats-channel-chip {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            flex: 0 0 auto;
            max-width: 132px;
            padding: 3px 6px;
            border-radius: 999px;
            background: var(--theme-surface-strong, rgba(255, 255, 255, 0.8));
            color: var(--theme-text, #15314b);
            font-size: 8.5px;
            font-weight: 700;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .file-stats-channel-chip .file-stats-legend-dot {
            width: 6px;
            height: 6px;
        }

        .file-stats-channel-chip strong {
            color: var(--file-stats-hint, #5f7992);
            font-size: 8.5px;
            font-weight: 700;
        }

        .file-stats-count {
            color: var(--file-stats-hint, #5f7992);
            font-size: 9.5px;
            font-weight: 700;
            white-space: nowrap;
        }

        .file-stats-live {
            display: inline-flex;
            align-items: center;
            padding: 2px 6px;
            border-radius: 999px;
            background: rgba(52, 143, 255, 0.1);
            color: var(--theme-primary, #348fff);
            font-size: 8px;
            font-weight: 700;
            letter-spacing: 0.04em;
        }

        /* ---- 汇总卡片 ---- */
        .file-stats-grid {
            display: grid;
            grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
            gap: 8px;
            margin-bottom: 12px;
            position: relative;
            z-index: 1;
            min-width: 0;
        }

        .file-stats-item {
            position: relative;
            overflow: hidden;
            background: var(--md-primary, #3b66d6);
            padding: 12px 8px;
            border-radius: var(--theme-radius-md, 12px);
            text-align: center;
            color: var(--md-on-primary, #fff);
            box-shadow: var(--md-elev-1, 0 1px 3px rgba(0,0,0,.08));
            border: none;
            min-width: 0;
        }

        .file-stats-item::before { display: none; }

        .file-stats-item.alt {
            background: var(--md-secondary, #3a8a82);
            color: var(--md-on-secondary, #fff);
        }

        .file-stats-value {
            font-size: clamp(17px, 1.2vw, 22px);
            font-weight: 800;
            margin-bottom: 3px;
            letter-spacing: -0.5px;
            position: relative;
            z-index: 1;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .file-stats-label {
            font-size: 9px;
            opacity: 0.88;
            font-weight: 600;
            text-transform: uppercase;
            letter-spacing: 1px;
            position: relative;
            z-index: 1;
        }

        /* ---- 环形图面板 ---- */
        .file-stats-chart-section {
            background: var(--theme-surface-strong, rgba(255, 255, 255, 0.88));
            border-radius: var(--theme-radius-md, 14px);
            padding: 12px;
            margin-top: 0;
            border: 1px solid var(--theme-border, rgba(123, 164, 220, 0.16));
            box-shadow: 0 8px 20px rgba(38, 86, 150, 0.05);
            position: relative;
            z-index: 1;
            min-width: 0;
        }

        .file-stats-chart-title {
            font-size: 10px;
            font-weight: 700;
            margin-bottom: 8px;
            text-align: left;
            letter-spacing: 0.03em;
            color: var(--file-stats-hint, #5f7992);
        }

        /* 环形图 */
        .file-stats-donut-container {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 10px;
        }

        .file-stats-donut-wrap {
            position: relative;
            width: 110px;
            height: 110px;
            flex-shrink: 0;
        }

        .file-stats-donut-wrap svg {
            width: 100%;
            height: 100%;
            transform: rotate(-90deg);
        }

        .file-stats-donut-center {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-direction: column;
        }

        .file-stats-donut-center-value {
            font-size: 16px;
            font-weight: 800;
            color: var(--theme-text, #15314b);
            letter-spacing: -0.5px;
        }

        .file-stats-donut-center-label {
            font-size: 9px;
            color: var(--file-stats-hint, #5f7992);
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.4px;
        }

        .file-stats-donut-legend {
            display: flex;
            flex-wrap: wrap;
            gap: 4px 8px;
            justify-content: center;
        }

        .file-stats-legend-item {
            display: flex;
            align-items: center;
            gap: 4px;
            font-size: 10px;
            font-weight: 600;
            color: var(--theme-text, #15314b);
        }

        .file-stats-legend-dot {
            width: 7px;
            height: 7px;
            border-radius: 50%;
            flex-shrink: 0;
            box-shadow: 0 1px 4px rgba(0,0,0,0.15);
        }

        .file-stats-legend-value {
            color: var(--file-stats-hint, #5f7992);
            font-weight: 700;
            font-size: 9px;
            margin-left: 1px;
        }

        /* ---- 类型存储占比（右侧列表） ---- */
        .file-stats-bar-list {
            display: flex;
            flex-direction: column;
            max-height: 218px;
            overflow-y: auto;
            overscroll-behavior: contain;
            padding-right: 4px;
            margin-top: 4px;
            scrollbar-width: thin;
        }

        .file-stats-bar-list::-webkit-scrollbar {
            width: 4px;
        }

        .file-stats-bar-list::-webkit-scrollbar-thumb {
            background: var(--md-outline-variant, rgba(0,0,0,.18));
            border-radius: 999px;
        }

        .file-stats-bar-list::-webkit-scrollbar-track {
            background: transparent;
            border-radius: 999px;
        }

        .file-stats-bar-row {
            display: block;
            padding: 7px 0;
            border-bottom: 1px dashed var(--theme-border, rgba(123, 164, 220, 0.22));
        }

        .file-stats-bar-row:last-child {
            border-bottom: 0;
            padding-bottom: 2px;
        }

        .file-stats-bar-meta {
            display: flex;
            align-items: baseline;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 5px;
        }

        .file-stats-bar-label {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: 10px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.02em;
            color: var(--theme-text, #15314b);
        }

        .file-stats-bar-track {
            width: 100%;
            background: rgba(52, 143, 255, 0.08);
            border-radius: 999px;
            height: 10px;
            overflow: hidden;
            position: relative;
            min-width: 0;
        }

        .file-stats-bar-fill {
            height: 100%;
            border-radius: 999px;
            transition: width 0.8s cubic-bezier(0.34, 1.56, 0.64, 1);
            box-shadow: 0 3px 10px rgba(0, 0, 0, 0.12);
            min-width: 0;
        }

        .file-stats-bar-size {
            font-size: 9.5px;
            font-weight: 700;
            color: var(--file-stats-hint, #5f7992);
            flex-shrink: 0;
            white-space: nowrap;
            text-align: right;
        }

        .file-stats-empty {
            padding: 18px 8px;
            text-align: center;
            color: var(--file-stats-hint, #5f7992);
            font-size: 11px;
            font-weight: 700;
        }

        /* ---- 顶部刷新操作 ---- */
        .file-stats-refresh-btn {
            flex: 0 0 auto;
            background: var(--md-primary, #3b66d6);
            color: var(--md-on-primary, #fff);
            border: none;
            padding: 6px 12px;
            border-radius: 999px;
            font-size: 10px;
            font-weight: 700;
            cursor: pointer;
            transition: box-shadow 0.2s, background-color 0.2s;
            box-shadow: var(--md-elev-1, 0 1px 3px rgba(0,0,0,.08));
            letter-spacing: 0.03em;
            white-space: nowrap;
        }

        .file-stats-refresh-btn:hover {
            box-shadow: var(--md-elev-2, 0 2px 6px rgba(0,0,0,.1));
        }

        .file-stats-refresh-btn:active {
            box-shadow: var(--md-elev-1, 0 1px 3px rgba(0,0,0,.08));
        }

        /* ---- Loading / Error ---- */
        .file-stats-loading {
            text-align: center;
            padding: 24px 14px;
            font-size: 13px;
            font-weight: 600;
            color: var(--file-stats-hint, #5f7992);
            position: relative;
            z-index: 1;
        }

        .file-stats-loading::after {
            content: '';
            display: inline-block;
            width: 14px;
            height: 14px;
            margin-left: 8px;
            border: 2px solid rgba(52, 143, 255, 0.2);
            border-top-color: var(--theme-primary, #348fff);
            border-radius: 50%;
            animation: loadingSpin 0.8s linear infinite;
            vertical-align: middle;
        }

        @keyframes loadingSpin {
            to { transform: rotate(360deg); }
        }

        .file-stats-error {
            background: rgba(255, 87, 87, 0.1);
            padding: 12px;
            border-radius: var(--theme-radius-sm, 14px);
            font-size: 12px;
            text-align: center;
            border: 1px solid rgba(255, 87, 87, 0.18);
            font-weight: 600;
            color: #d13448;
        }

        @media (max-width: 560px) {
            .file-stats-widget--share .file-stats-bar-list {
                max-height: 320px;
            }

            .file-stats-subtitle {
                white-space: normal;
            }
        }
    `;
    document.head.appendChild(style);

    const COLORS = [
        '#ff8fab', '#72b7ef', '#ffd23f', '#8ed7b0', '#b69cff', '#ffb45e',
        '#ff6b6b', '#4ecdc4', '#f6a6d8', '#9eb6ff', '#f2c45d', '#92d0a8',
        '#d7a2ff', '#7ad1d1', '#f7a072'
    ];
    const STORAGE_PANEL_CONFIG_URL = '/api/site/storage-panel';
    const STORAGE_OVERVIEW_URL = '/api/site/storage-overview';

    class FileStatsWidget {
        constructor(containerId) {
            this.container = document.getElementById(containerId);
            this.containerWrapper = this.container ? this.container.parentElement : null;
            this.shareContainer = document.getElementById('file-stats-share');
            this.shareContainerWrapper = this.shareContainer ? this.shareContainer.parentElement : null;
            this.currentAbortController = null;
            this.inflightPromise = null;
            this.cacheKey = 'file-stats-widget-cache-v2';
            this.cacheTTL = 60 * 1000;
            this.backgroundRefreshThreshold = 15 * 1000;
            this.statsDisabled = false;
            this.initialized = false;
            if (!this.container) {
                return;
            }

            this.init();
            this.setupRouteListener();
        }

        setPendingState() {
            for (const wrapper of [this.containerWrapper, this.shareContainerWrapper]) {
                if (wrapper) {
                    wrapper.classList.add('is-pending');
                    wrapper.classList.remove('is-ready');
                }
            }
            if (this.container) this.container.style.display = 'none';
            if (this.shareContainer) this.shareContainer.style.display = 'none';
        }

        setReadyState() {
            for (const wrapper of [this.containerWrapper, this.shareContainerWrapper]) {
                if (wrapper) {
                    wrapper.classList.remove('is-pending');
                    wrapper.classList.add('is-ready');
                }
            }
        }

        renderLoadingSkeleton() {
            if (!this.container) return;
            this.container.className = 'file-stats-widget';
            this.container.innerHTML = `
                <div class="file-stats-header">
                    <div class="file-stats-heading">
                        <h3>📊 存储统计</h3>
                        <div class="file-stats-subtitle">正在汇总存储数据</div>
                    </div>
                </div>
                <div class="file-stats-loading">正在加载统计数据...</div>
            `;
            if (this.shareContainer) {
                this.shareContainer.className = 'file-stats-widget file-stats-widget--share';
                this.shareContainer.innerHTML = `
                    <div class="file-stats-header">
                        <div class="file-stats-heading">
                            <h3>📊 类型存储占比</h3>
                            <div class="file-stats-subtitle">正在汇总占用空间</div>
                        </div>
                    </div>
                    <div class="file-stats-loading">正在加载...</div>
                `;
            }
        }

        shouldShowWidget() {
            const currentPath = window.location.pathname;
            const hash = window.location.hash;
            const isHomePage = currentPath === '/' || currentPath === '/index.html' || currentPath.endsWith('/index.html');
            const isHashHome = hash === '' || hash === '#' || hash === '#/';
            return isHomePage && isHashHome;
        }

        updateVisibility() {
            if (this.statsDisabled || !this.container) {
                this.cleanup();
                return;
            }
            if (this.shouldShowWidget()) {
                this.container.style.display = 'block';
                if (this.shareContainer) this.shareContainer.style.display = 'block';
                this.setReadyState();
                const html = this.container.innerHTML || '';
                if (!html || html.includes('正在加载统计数据') || html.includes('加载失败')) {
                    this.renderLoadingSkeleton();
                    this.loadStats();
                }
            } else {
                this.container.style.display = 'none';
                if (this.shareContainer) this.shareContainer.style.display = 'none';
            }
        }

        setupRouteListener() {
            if (this.statsDisabled) return;

            const checkRoute = () => {
                if (!this.statsDisabled) {
                    this.updateVisibility();
                }
            };
            // 保存引用，便于 cleanup 时移除，避免实例随监听器泄漏
            this._checkRoute = checkRoute;

            window.addEventListener('popstate', checkRoute);
            window.addEventListener('hashchange', checkRoute);

            if (!window.__fileStatsHistoryPatched) {
                const originalPushState = history.pushState;
                history.pushState = function(...args) {
                    originalPushState.apply(this, args);
                    setTimeout(checkRoute, 0);
                };

                const originalReplaceState = history.replaceState;
                history.replaceState = function(...args) {
                    originalReplaceState.apply(this, args);
                    setTimeout(checkRoute, 0);
                };

                window.__fileStatsHistoryPatched = true;
            }
        }

        init() {
            this.setPendingState();
            this.checkConfigAndShow();
        }

        async checkConfigAndShow() {
            try {
                const resp = await fetch(STORAGE_PANEL_CONFIG_URL, { cache: 'no-store' });
                if (resp.ok) {
                    const data = await resp.json();
                    if (data.enabled === false) {
                        this.statsDisabled = true;
                        this.cleanup();
                        try {
                            localStorage.removeItem(this.cacheKey);
                        } catch (_e) {}
                        return;
                    }
                }
                this.updateVisibility();
            } catch (_e) {
                this.updateVisibility();
            }
        }

        cleanup() {
            // 移除路由监听，避免被禁用后实例仍被 window 监听器持有而泄漏
            if (this._checkRoute) {
                window.removeEventListener('popstate', this._checkRoute);
                window.removeEventListener('hashchange', this._checkRoute);
                this._checkRoute = null;
            }
            if (this.container) {
                this.container.innerHTML = '';
                this.container.style.display = 'none';
            }
            if (this.containerWrapper) {
                this.containerWrapper.innerHTML = '';
                this.containerWrapper.style.display = 'none';
                this.containerWrapper.remove();
            }
            if (this.shareContainer) {
                this.shareContainer.innerHTML = '';
                this.shareContainer.style.display = 'none';
            }
            if (this.shareContainerWrapper) {
                this.shareContainerWrapper.innerHTML = '';
                this.shareContainerWrapper.style.display = 'none';
                this.shareContainerWrapper.remove();
            }
            this.container = null;
            this.containerWrapper = null;
            this.shareContainer = null;
            this.shareContainerWrapper = null;
        }

        getCache() {
            try {
                const raw = localStorage.getItem(this.cacheKey);
                if (!raw) return null;
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed.timestamp !== 'number' || !parsed.data) return null;
                return parsed;
            } catch (_error) {
                return null;
            }
        }

        setCache(stats) {
            try {
                localStorage.setItem(this.cacheKey, JSON.stringify({
                    timestamp: Date.now(),
                    data: stats
                }));
            } catch (_error) {}
        }

        normalizeStats(rawStats) {
            const stats = rawStats && typeof rawStats === 'object' ? rawStats : {};
            const totalFiles = Number(stats.totalFiles) || 0;
            const totalSize = Number(stats.totalSize) || 0;

            const fileTypesList = Array.isArray(stats.fileTypesList)
                ? stats.fileTypesList
                    .map((item) => ({
                        ext: String(item?.ext ? item.ext : 'unknown'),
                        count: Number(item?.count) || 0,
                        size: Number(item?.size) || 0
                    }))
                    .filter((item) => item.count > 0 || item.size > 0)
                : [];

            const channelsList = Array.isArray(stats.channelsList)
                ? stats.channelsList
                    .map((item) => ({
                        channel: String(item?.channel || 'unknown'),
                        count: Number(item?.count) || 0,
                        size: Number(item?.size) || 0
                    }))
                    .filter((item) => item.count > 0 || item.size > 0)
                : [];

            return { totalFiles, totalSize, fileTypesList, channelsList };
        }

        isFreshCache(cache) {
            if (!cache || typeof cache.timestamp !== 'number') return false;
            return Date.now() - cache.timestamp <= this.cacheTTL;
        }

        async fetchStats({ forceRefresh = false } = {}) {
            if (!forceRefresh && this.inflightPromise) {
                return this.inflightPromise;
            }

            if (forceRefresh && this.currentAbortController) {
                this.currentAbortController.abort();
            }

            const controller = new AbortController();
            this.currentAbortController = controller;

            const fetchPromise = (async () => {
                const response = await fetch(STORAGE_OVERVIEW_URL, {
                    signal: controller.signal,
                    cache: 'no-store'
                });

                if (!response.ok) {
                    throw new Error(`获取数据失败(${response.status})`);
                }

                const stats = await response.json();
                const normalized = this.normalizeStats(stats);
                this.setCache(normalized);
                return normalized;
            })();

            this.inflightPromise = fetchPromise;

            try {
                return await fetchPromise;
            } catch (error) {
                if (error.name === 'AbortError') return null;
                throw error;
            } finally {
                if (this.currentAbortController === controller) this.currentAbortController = null;
                if (this.inflightPromise === fetchPromise) this.inflightPromise = null;
            }
        }

        async loadStats(forceRefresh = false) {
            if (this.statsDisabled || !this.container) return;
            const cache = this.getCache();
            const cacheExists = !!cache && !!cache.data;
            const cacheIsFresh = cacheExists && this.isFreshCache(cache);

            if (!forceRefresh && cacheExists) {
                if (this.container) {
                    this.container.style.display = 'block';
                }
                this.setReadyState();
                this.renderStats(cache.data);

                const cacheAge = Date.now() - cache.timestamp;
                if (cacheIsFresh && cacheAge < this.backgroundRefreshThreshold) return;
            }

            try {
                const stats = await this.fetchStats({ forceRefresh });
                if (stats && this.container) {
                    this.container.style.display = 'block';
                    this.setReadyState();
                    this.renderStats(stats);
                }
            } catch (error) {
                console.error('Error loading stats:', error);

                if (cacheExists && this.container) {
                    this.container.style.display = 'block';
                    this.setReadyState();
                    this.renderStats(cache.data);
                    return;
                }

                if (this.container) {
                    this.container.style.display = 'block';
                    this.setReadyState();
                    this.container.innerHTML = `
                        <div class="file-stats-header">
                            <div class="file-stats-heading">
                                <h3>📊 存储统计</h3>
                                <div class="file-stats-subtitle">数据读取失败</div>
                            </div>
                            <button class="file-stats-refresh-btn" onclick="fileStatsWidget.loadStats(true)">重试</button>
                        </div>
                        <div class="file-stats-error">${this.escapeHtml(error.message)}</div>
                    `;
                }
                if (this.shareContainer) {
                    this.shareContainer.className = 'file-stats-widget file-stats-widget--share';
                    this.shareContainer.style.display = 'block';
                    this.shareContainer.innerHTML = `
                        <div class="file-stats-header">
                            <div class="file-stats-heading">
                                <h3>📊 类型存储占比</h3>
                                <div class="file-stats-subtitle">数据读取失败</div>
                            </div>
                        </div>
                        <div class="file-stats-empty">暂不可用</div>
                    `;
                }
            }
        }

        /* ---- SVG 环形图 ---- */
        buildDonutSVG(items, centerValue, centerLabel) {
            const total = items.reduce((s, i) => s + i.value, 0);
            if (total === 0) return '<div class="file-stats-empty">暂无数据</div>';

            const radius = 42;
            const circumference = 2 * Math.PI * radius;
            let offset = 0;

            const slices = items.map((item, idx) => {
                const pct = item.value / total;
                const dash = pct * circumference;
                const gap = circumference - dash;
                const slice = `<circle cx="55" cy="55" r="${radius}" fill="none" stroke="${COLORS[idx % COLORS.length]}" stroke-width="12" stroke-dasharray="${dash} ${gap}" stroke-dashoffset="${-offset}" stroke-linecap="round"/>`;
                offset += dash;
                return slice;
            });

            const legend = items.map((item, idx) => `
                <span class="file-stats-legend-item">
                    <span class="file-stats-legend-dot" style="background:${COLORS[idx % COLORS.length]}"></span>
                    ${this.escapeHtml(item.label)}
                    <span class="file-stats-legend-value">${item.display}</span>
                </span>
            `).join('');

            return `
                <div class="file-stats-donut-container">
                    <div class="file-stats-donut-wrap">
                        <svg viewBox="0 0 110 110">${slices.join('')}</svg>
                        <div class="file-stats-donut-center">
                            <div class="file-stats-donut-center-value">${centerValue}</div>
                            <div class="file-stats-donut-center-label">${centerLabel}</div>
                        </div>
                    </div>
                    <div class="file-stats-donut-legend">${legend}</div>
                </div>
            `;
        }

        groupDonutItems(rows, valueOf, labelOf, displayOf, limit = 5) {
            const positive = rows
                .filter((row) => valueOf(row) > 0)
                .sort((a, b) => valueOf(b) - valueOf(a));
            const visible = positive.slice(0, limit).map((row) => ({
                label: labelOf(row),
                value: valueOf(row),
                display: displayOf(valueOf(row)),
            }));
            const restTotal = positive.slice(limit).reduce((sum, row) => sum + valueOf(row), 0);
            if (restTotal > 0) {
                visible.push({ label: '其他', value: restTotal, display: displayOf(restTotal) });
            }
            return visible;
        }

        renderStats(rawStats) {
            if (this.statsDisabled || !this.container) return;
            const stats = this.normalizeStats(rawStats);

            /* 右侧：类型存储占比。按大小降序，列表限高滚动，避免类型过多撑高面板。 */
            const allSizeTypes = stats.fileTypesList
                .filter(t => t.size > 0)
                .sort((a, b) => b.size - a.size);
            const visibleSizeTypes = allSizeTypes.slice(0, 20);
            const sizeTotal = allSizeTypes.reduce((sum, type) => sum + type.size, 0) || stats.totalSize || 0;

            const barsHTML = visibleSizeTypes.map((type, index) => {
                const percent = sizeTotal > 0 ? (type.size / sizeTotal) * 100 : 0;
                const percentLabel = percent >= 10 ? percent.toFixed(0) : percent.toFixed(1);
                const width = Math.max(4, Math.min(100, percent));
                const color = COLORS[index % COLORS.length];
                const label = this.escapeHtml(type.ext.toUpperCase());
                return `
                    <div class="file-stats-bar-row">
                        <div class="file-stats-bar-meta">
                            <span class="file-stats-bar-label" title="${label}">${label}</span>
                            <span class="file-stats-bar-size">${this.formatSize(type.size)} · ${percentLabel}%</span>
                        </div>
                        <div class="file-stats-bar-track" role="img" aria-label="${label} ${percentLabel}%">
                            <div class="file-stats-bar-fill" style="width:${width}%; background:linear-gradient(90deg,${color},${color}cc);"></div>
                        </div>
                    </div>
                `;
            }).join('');

            /* 左侧：文件类型数量分布（前五类 + 其他） */
            const typeDonutItems = this.groupDonutItems(
                stats.fileTypesList,
                (item) => item.count,
                (item) => item.ext.toUpperCase(),
                (value) => String(value)
            );
            const typeDonut = this.buildDonutSVG(
                typeDonutItems,
                this.formatNumber(stats.totalFiles),
                '文件总数'
            );

            /* 底部：压缩后的存储渠道条，渠道再多也不会撑高面板 */
            const allChannels = stats.channelsList
                .filter(channel => channel.size > 0)
                .sort((a, b) => b.size - a.size);
            const visibleChannels = allChannels.slice(0, 1);
            const hiddenChannelCount = Math.max(0, allChannels.length - visibleChannels.length);
            const channelChips = visibleChannels.map((channel, index) => `
                <span class="file-stats-channel-chip" title="${this.escapeHtml(channel.channel)} · ${this.formatSize(channel.size)}">
                    <span class="file-stats-legend-dot" style="background:${COLORS[index % COLORS.length]}"></span>
                    <span>${this.escapeHtml(channel.channel)}</span>
                    <strong>${this.formatSize(channel.size)}</strong>
                </span>
            `).join('');
            const channelStrip = allChannels.length > 0
                ? `
                    <div class="file-stats-channel-strip">
                        <span class="file-stats-channel-strip-title">存储渠道</span>
                        <div class="file-stats-channel-list">
                            ${channelChips}
                            ${hiddenChannelCount > 0 ? `<span class="file-stats-channel-chip">+${hiddenChannelCount} 个渠道</span>` : ''}
                        </div>
                    </div>
                `
                : '';

            this.container.className = 'file-stats-widget';
            this.container.style.display = 'block';
            this.container.innerHTML = `
                <div class="file-stats-header">
                    <div class="file-stats-heading">
                        <h3>📊 存储统计 <span class="file-stats-live">实时</span></h3>
                        <div class="file-stats-subtitle">文件类型、容量与渠道概览</div>
                    </div>
                    <button class="file-stats-refresh-btn" onclick="fileStatsWidget.loadStats(true)">刷新</button>
                </div>

                <div class="file-stats-grid">
                    <div class="file-stats-item">
                        <div class="file-stats-value">${this.formatNumber(stats.totalFiles)}</div>
                        <div class="file-stats-label">文件总数</div>
                    </div>
                    <div class="file-stats-item alt">
                        <div class="file-stats-value">${this.formatSize(stats.totalSize)}</div>
                        <div class="file-stats-label">总大小</div>
                    </div>
                </div>

                <div class="file-stats-chart-section file-stats-type-panel">
                    <div class="file-stats-chart-title">文件类型分布</div>
                    ${typeDonut}
                </div>

                ${channelStrip}
            `;

            if (this.shareContainer) {
                this.shareContainer.className = 'file-stats-widget file-stats-widget--share';
                this.shareContainer.style.display = 'block';
                this.shareContainer.innerHTML = `
                    <div class="file-stats-header">
                        <div class="file-stats-heading">
                            <h3>📊 类型存储占比 <span class="file-stats-live">实时</span></h3>
                            <div class="file-stats-subtitle">按占用空间从高到低</div>
                        </div>
                        <span class="file-stats-count">${allSizeTypes.length} 种</span>
                    </div>
                    <div class="file-stats-bar-list">${barsHTML || '<div class="file-stats-empty">暂无数据</div>'}</div>
                `;
            }
            this.setReadyState();
        }

        escapeHtml(text) {
            return String(text || '')
                .replaceAll('&', '&amp;')
                .replaceAll('<', '&lt;')
                .replaceAll('>', '&gt;')
                .replaceAll('"', '&quot;')
                .replaceAll("'", '&#39;');
        }

        formatNumber(num) {
            if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
            if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
            return num.toLocaleString();
        }

        formatSize(size) {
            if (size >= 1024) return `${(size / 1024).toFixed(2)} GB`;
            if (size >= 1) return `${size.toFixed(2)} MB`;
            return `${(size * 1024).toFixed(0)} KB`;
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            window.fileStatsWidget = new FileStatsWidget('file-stats-widget');
        });
    } else {
        window.fileStatsWidget = new FileStatsWidget('file-stats-widget');
    }

})();
