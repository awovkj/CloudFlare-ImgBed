import {
    ensureChatAccess,
    getChatTelegramChannels,
    resolveTelegramChannel,
    storeChatTextRecord,
    sendTelegramText,
    jsonResponse,
} from './shared.js';

export async function onRequest(context) {
    const access = await ensureChatAccess(context);
    if (access.response) {
        return access.response;
    }

    if (context.request.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405);
    }

    try {
        const body = await context.request.json();
        const text = String(body?.text || '').trim();
        const channelName = String(body?.channelName || '').trim();

        if (!text) {
            return jsonResponse({ error: 'Message text is required' }, 400);
        }

        const channels = await getChatTelegramChannels(context.env, context);
        const channel = resolveTelegramChannel(channels, channelName);

        await sendTelegramText(channel, text);

        try {
            const record = await storeChatTextRecord(context, text, channel);
            return jsonResponse({ success: true, ...record });
        } catch {
            return jsonResponse({ delivered: true, error: 'Telegram 已接收消息，但历史记录保存失败。请先核对记录，不要直接重发。' }, 503);
        }
    } catch (error) {
        const status = Number(error?.status || 0);
        return jsonResponse({ error: error.message || 'Failed to send text message' }, status >= 400 && status < 600 ? status : 500);
    }
}
