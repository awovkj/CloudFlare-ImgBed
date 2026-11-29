import { fetchOthersConfig } from '../utils/sysConfig.js';
import { userAuthCheck } from '../utils/auth/userAuth.js';

const pageHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);

    if (url.pathname !== '/chat' && url.pathname !== '/chat/' && url.pathname !== '/chat.html') {
        return new Response('Not Found', { status: 404, headers: pageHeaders });
    }

    if (url.pathname === '/chat.html' || url.searchParams.has('authCode')) {
        url.pathname = '/chat';
        url.searchParams.delete('authCode');
        return new Response(null, { status: 302, headers: { ...pageHeaders, Location: url.toString() } });
    }

    try {
        const othersConfig = await fetchOthersConfig(env);
        const chatConfig = othersConfig.chatPage || {};

        if (!chatConfig.enabled) {
            return new Response('Chat page is disabled', { status: 403, headers: pageHeaders });
        }

        const authorized = await userAuthCheck(env, url, request, 'upload');
        const assetRequest = new Request(new URL('/chat.html', url));
        const chatHtml = await env.ASSETS.fetch(assetRequest);

        if (!chatHtml.ok) {
            return new Response('Chat page not found', { status: 404, headers: pageHeaders });
        }

        return new Response(chatHtml.body, {
            status: authorized ? 200 : 401,
            headers: {
                ...pageHeaders,
                'Content-Type': 'text/html; charset=utf-8',
            }
        });
    } catch (error) {
        console.error('Error serving chat.html:', error);
        return new Response('Internal server error', { status: 500, headers: pageHeaders });
    }
}
