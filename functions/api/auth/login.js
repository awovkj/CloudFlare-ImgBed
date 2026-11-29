import { fetchSecurityConfig } from "../../utils/sysConfig.js";
import { verifyPassword, rehashIfNeeded } from "../../utils/auth/passwordHash.js";
import { createSession } from "../../utils/auth/sessionManager.js";
import { getDatabase } from "../../utils/databaseAdapter.js";
import { isRequestBodyTooLargeError, createRequestBodyTooLargeResponse } from '../../utils/requestLimits.js';

const noStore = { 'Cache-Control': 'no-store' };

export async function onRequestPost(context) {
    const { request, env } = context;

    let jsonRequest;
    try {
        jsonRequest = await request.json();
    } catch (error) {
        if (isRequestBodyTooLargeError(error)) return createRequestBodyTooLargeResponse();
        return new Response('Invalid request body', { status: 400, headers: noStore });
    }
    if (!jsonRequest || typeof jsonRequest !== 'object' || Array.isArray(jsonRequest)) {
        return new Response('Invalid request body', { status: 400, headers: noStore });
    }
    const authCode = jsonRequest.authCode;

    // 读取安全设置
    let securityConfig;
    try {
        securityConfig = await fetchSecurityConfig(env, { throwOnError: true });
    } catch (error) {
        console.error('User login blocked because security config could not be loaded:', error);
        return new Response('Security config unavailable', { status: 503, headers: noStore });
    }
    const rightAuthCode = securityConfig.auth.user.authCode;

    // 验证 authCode（兼容明文、SHA-256 和 PBKDF2 三种存储格式）
    if (rightAuthCode !== undefined && rightAuthCode !== '') {
        const isValid = await verifyPassword(authCode, rightAuthCode);
        if (!isValid) {
            return new Response('Unauthorized', { status: 401, headers: noStore });
        }

        // 登录成功后，自动升级旧版哈希为 PBKDF2
        await rehashIfNeeded(getDatabase(env), authCode, rightAuthCode, 'auth.user.authCode');
    }

    // 创建会话并通过 HttpOnly Cookie 返回
    const { cookie } = await createSession(env, 'user');

    return new Response('Login success', {
        status: 200,
        headers: {
            ...noStore,
            'Set-Cookie': cookie,
        },
    });
}
