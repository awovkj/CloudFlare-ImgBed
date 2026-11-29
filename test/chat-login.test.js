import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { onRequest as chatPage } from '../functions/chat/index.js';
import { onRequest as config } from '../functions/api/chat/config.js';
import { onRequest as history } from '../functions/api/chat/history.js';
import { onRequest as sendText } from '../functions/api/chat/sendText.js';
import { onRequestPost as login } from '../functions/api/login.js';
import { HybridTestKv } from './helpers/hybrid-fixture.js';

const origin = 'https://example.test';
const source = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const code = 'fixture user passphrase';

function createEnv(enabled = true) {
    const kv = new HybridTestKv();
    kv.values.set('manage@sysConfig@others', JSON.stringify({ chatPage: { enabled } }));
    kv.values.set('manage@sysConfig@security', JSON.stringify({ auth: { user: { authCode: code } } }));
    return { img_url: kv, ASSETS: { fetch(request) {
        assert.equal(request.url, `${origin}/chat.html`);
        assert.equal(request.headers.has('Cookie'), false);
        return new Response(source);
    } } };
}

describe('chat session login', () => {
    it('serves the HTML login shell, keeps APIs protected and submits credentials only in the login body', async () => {
        const env = createEnv();
        const routes = { '/api/chat/config': config, '/api/chat/history': history, '/api/login': login };
        const request = new Request(`${origin}/chat`);
        const page = await chatPage({ env, request });
        assert.equal(page.status, 401);
        assert.match(page.headers.get('Content-Type'), /text\/html/);
        assert.equal(page.headers.get('Cache-Control'), 'no-store');
        assert.equal(page.headers.get('Referrer-Policy'), 'no-referrer');
        assert.equal((await history({ env, request: new Request(`${origin}/api/chat/history`) })).status, 401);
        assert.equal((await sendText({ env, request: new Request(`${origin}/api/chat/sendText`, { method: 'POST' }) })).status, 401);

        let cookie = '';
        let submitForm;
        let signalReady;
        const formReady = new Promise(resolve => { signalReady = resolve; });
        const elements = new Map();
        const getElementById = id => {
            if (!elements.has(id)) elements.set(id, {
                value: '', focus() {}, addEventListener(event, callback) {
                    if (id === 'authForm' && event === 'submit') { submitForm = callback; signalReady(); }
                },
            });
            return elements.get(id);
        };
        const requests = [];
        async function fetchFromPage(path, options) {
            const headers = new Headers(options.headers);
            assert.equal(headers.has('authCode'), false);
            if (cookie) headers.set('Cookie', cookie);
            const apiRequest = new Request(new URL(path, origin), { ...options, headers });
            requests.push(apiRequest.url);
            const response = await routes[path]({ env, request: apiRequest });
            if (response.headers.has('Set-Cookie')) {
                assert.equal(options.credentials, 'same-origin');
                assert.match(response.headers.get('Set-Cookie'), /HttpOnly/);
                cookie = response.headers.get('Set-Cookie').split(';')[0];
            }
            return response;
        }
        const html = await page.text();
        const script = html.match(/<script>\s*(\(function\(\)\{[\s\S]*?)<\/script>/)[1];
        runInNewContext(script, {
            document: { getElementById }, window: { location: Object.freeze({ href: request.url, origin }) },
            fetch: fetchFromPage, localStorage: { getItem() {}, setItem() {} }, requestAnimationFrame: callback => callback(),
        });
        await formReady;
        getElementById('authInput').value = 'wrong';
        await submitForm({ preventDefault() {} });
        assert.equal(cookie, '');
        assert.match(getElementById('authMessage').textContent, /密码不正确/);
        getElementById('authInput').value = code;
        await submitForm({ preventDefault() {} });
        assert.match(cookie, /^user_session=/);
        assert.equal(getElementById('authInput').value, '');
        assert.match(getElementById('app').innerHTML, /id="messageInput"/);
        assert.deepEqual(requests.map(url => new URL(url).pathname), ['/api/chat/config', '/api/login', '/api/login', '/api/chat/config', '/api/chat/history']);
        assert.ok(requests.every(url => !new URL(url).search));
        assert.equal((await chatPage({ env, request: new Request(request, { headers: { Cookie: cookie } }) })).status, 200);
    });

    it('does not offer to resend text already delivered when its history write fails', async () => {
        const kv = new HybridTestKv();
        kv.values.set('manage@sysConfig@others', JSON.stringify({ chatPage: { enabled: true } }));
        const env = { img_url: kv, TG_BOT_TOKEN: 'fixture-token', TG_CHAT_ID: 'fixture-chat' };
        const originalPut = kv.put.bind(kv);
        kv.put = async (key, ...args) => {
            if (key.startsWith('manage@index@operation_')) throw new Error('fixture journal unavailable');
            return originalPut(key, ...args);
        };
        const routes = { '/api/chat/config': config, '/api/chat/history': history, '/api/chat/sendText': sendText };
        const elements = new Map();
        function getElementById(id) {
            if (!elements.has(id)) elements.set(id, { addEventListener(event, callback) { this[event] = callback; } });
            return elements.get(id);
        }
        const upstream = globalThis.fetch;
        let deliveries = 0;
        globalThis.fetch = async (_url, options) => {
            assert.equal(JSON.parse(options.body).text, 'hello');
            deliveries++;
            return Response.json({ ok: true });
        };
        try {
            const script = source.match(/<script>\s*(\(function\(\)\{[\s\S]*?)<\/script>/)[1];
            await runInNewContext(script, {
                document: { getElementById }, window: { location: { origin } },
                fetch: (path, options) => routes[path]({ env, request: new Request(new URL(path, origin), options) }),
                requestAnimationFrame: callback => callback(), localStorage: { getItem() {}, setItem() {} },
            });
            getElementById('messageInput').value = 'hello';
            await getElementById('sendBtn').click();
            assert.equal(deliveries, 1);
            assert.match(getElementById('statusText').textContent, /不要直接重发/);
            assert.match(getElementById('messageScroll').innerHTML, /已送达，历史未同步/);
            assert.doesNotMatch(getElementById('messageScroll').innerHTML, /retry-text/);
        } finally {
            globalThis.fetch = upstream;
        }
    });

    it('removes credentials from legacy links and never serves a disabled page', async () => {
        const env = createEnv(false);
        for (const path of ['/chat.html', '/chat', '/chat/']) {
            const redirect = await chatPage({ env, request: new Request(`${origin}${path}?authCode=fixture&view=small`) });
            assert.equal(redirect.status, 302);
            assert.equal(redirect.headers.get('Location'), `${origin}/chat?view=small`);
            assert.equal(redirect.headers.get('Referrer-Policy'), 'no-referrer');
        }
        const disabled = await chatPage({ env, request: new Request(`${origin}/chat`) });
        assert.equal(disabled.status, 403);
        assert.doesNotMatch(await disabled.text(), /authForm/);
    });
});
