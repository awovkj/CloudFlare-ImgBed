import assert from 'node:assert/strict';
import fs from 'node:fs';

describe('chat clear UI authorization', () => {
    const source = fs.readFileSync('chat.html', 'utf8');

    function loadClearHistory(responseData, refreshResult) {
        const start = source.indexOf('async function clearHistory()');
        const end = source.indexOf('async function uploadFiles', start);
        assert.ok(start >= 0 && end > start, 'clearHistory must remain extractable');
        const clearHistorySource = source.slice(start, end);
        const existingItem = { id: 'server-before' };
        const pendingItem = { localId: 'pending-unsent', status: 'error' };
        const calls = { refresh: 0, render: 0 };
        const statuses = [];
        const state = {
            busy: false,
            canClear: true,
            items: [existingItem],
            pendingItems: [pendingItem],
        };

        const clearHistory = new Function(
            'state',
            'window',
            'setBusy',
            'clearStatus',
            'authedFetch',
            'parseErrorResponse',
            'refreshHistory',
            'setStatus',
            'renderMessages',
            `${clearHistorySource}; return clearHistory;`,
        )(
            state,
            { confirm: () => true },
            busy => { state.busy = busy; },
            () => {},
            async () => new Response(JSON.stringify(responseData), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            }),
            async () => 'request failed',
            async () => {
                calls.refresh++;
                if (refreshResult) state.items = [];
                return refreshResult;
            },
            (message, type) => { statuses.push({ message, type }); },
            () => { calls.render++; },
        );

        return {
            state,
            calls,
            statuses,
            pendingItem,
            existingItem,
            clearHistory,
        };
    }

    it('renders the clear action only after the server reports admin access', () => {
        assert.match(source, /canClear:\s*false/);
        assert.match(source, /state\.canClear\s*=\s*data\.canClear\s*===\s*true/);
        assert.match(
            source,
            /\$\{state\.canClear \? '<button class="danger-btn" id="clearBtn">清空记录<\/button>' : ''\}/,
        );
        assert.match(source, /if \(!state\.canClear\)/);
    });

    it('cookie-authenticates clear requests and keeps records on partial failure', () => {
        assert.equal(source.includes('getAuthHeaders'), false);
        assert.match(source, /authedFetch\('\/api\/chat\/clear', \{/);
        assert.match(source, /if \(!response\.ok\)/);
        assert.match(source, /if \(data\.success !== true\)/);
        assert.ok(
            source.indexOf('state.items = []') > source.indexOf('if (data.success !== true)'),
            'local records must only be cleared after a fully successful response',
        );
        assert.equal(/state\.pendingItems\s*=\s*\[\]/.test(source), false);
    });

    it('reports a partial clear and failed refresh without discarding local items', async () => {
        const run = loadClearHistory({
            success: false,
            deletedCount: 2,
            failedCount: 3,
            retainedCount: 1,
        }, false);

        await run.clearHistory();

        assert.equal(run.calls.refresh, 1);
        assert.deepEqual(run.state.items, [run.existingItem]);
        assert.deepEqual(run.state.pendingItems, [run.pendingItem]);
        assert.equal(run.statuses.length, 1);
        assert.match(run.statuses[0].message, /部分记录未能清空/);
        assert.match(run.statuses[0].message, /失败 3 条/);
        assert.match(run.statuses[0].message, /保留 1 条/);
        assert.match(run.statuses[0].message, /刷新记录失败/);
        assert.doesNotMatch(run.statuses[0].message, /已刷新记录/);
    });

    it('does not claim a full clear when concurrent records are retained', async () => {
        const run = loadClearHistory({
            success: true,
            deletedCount: 4,
            failedCount: 0,
            retainedCount: 2,
        }, false);

        await run.clearHistory();

        assert.equal(run.calls.refresh, 1);
        assert.deepEqual(run.state.pendingItems, [run.pendingItem]);
        assert.equal(run.statuses.length, 1);
        assert.match(run.statuses[0].message, /仍有 2 条记录保留/);
        assert.match(run.statuses[0].message, /刷新记录失败/);
        assert.doesNotMatch(run.statuses[0].message, /^已清空 4 条记录。$/);
    });

    it('reports a successful full clear only after its history refresh succeeds', async () => {
        const run = loadClearHistory({
            success: true,
            deletedCount: 4,
            failedCount: 0,
            retainedCount: 0,
        }, true);

        await run.clearHistory();

        assert.equal(run.calls.refresh, 1);
        assert.deepEqual(run.state.pendingItems, [run.pendingItem]);
        assert.deepEqual(run.state.items, []);
        assert.equal(run.statuses[0].message, '已清空 4 条记录。');
    });

    it('keeps pending records when a confirmed full clear cannot refresh history', async () => {
        const run = loadClearHistory({
            success: true,
            deletedCount: 4,
            failedCount: 0,
            retainedCount: 0,
        }, false);

        await run.clearHistory();

        assert.equal(run.calls.refresh, 1);
        assert.equal(run.calls.render, 1);
        assert.deepEqual(run.state.pendingItems, [run.pendingItem]);
        assert.deepEqual(run.state.items, []);
        assert.match(run.statuses[0].message, /刷新记录失败/);
        assert.doesNotMatch(run.statuses[0].message, /已刷新记录/);
    });
});
