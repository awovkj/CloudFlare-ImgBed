import assert from 'node:assert/strict';

import { onRequestPost as adminLogin } from '../functions/api/auth/adminLogin.js';
import { onRequestGet as sessionCheck } from '../functions/api/auth/sessionCheck.js';
import {
  extractRequiredPermission,
  onRequest as manageMiddleware,
} from '../functions/api/manage/_middleware.js';
import { onRequest as manageBatchList } from '../functions/api/manage/batch/list.js';
import { onRequest as saveOthers } from '../functions/api/manage/sysConfig/others.js';
import { checkAuth as checkDavAuth } from '../functions/dav/[[path]].js';
import { onRequest as chatConfig } from '../functions/api/chat/config.js';
import { onRequest as chatClear } from '../functions/api/chat/clear.js';
import { onRequest as chatHistory } from '../functions/api/chat/history.js';
import {
  canManageChatHistory,
  ensureChatAdminAccess,
} from '../functions/api/chat/shared.js';

const SECURITY_KEY = 'manage@sysConfig@security';
const OTHERS_KEY = 'manage@sysConfig@others';
const SESSION_PREFIX = 'manage@session@';

function createEnv(entries = {}, metadataEntries = {}) {
  const values = new Map(Object.entries(entries));
  const metadata = new Map(Object.entries(metadataEntries));
  const putCalls = [];
  const kv = {
    async get(key) {
      return values.get(key) ?? null;
    },
    async getWithMetadata(key) {
      return {
        value: values.get(key) ?? null,
        metadata: metadata.get(key) ?? null,
      };
    },
    async put(key, value) {
      putCalls.push({ key, value });
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
    async list({ prefix = '', cursor = null, limit = 1000 } = {}) {
      const names = [...values.keys()]
        .filter(name => name.startsWith(prefix))
        .sort();
      const start = Number(cursor) || 0;
      const page = names.slice(start, start + Math.max(1, Math.min(1000, Number(limit) || 1000)));
      const next = start + page.length;
      return {
        keys: page.map(name => ({
          name,
          ...(metadata.has(name) ? { metadata: metadata.get(name) } : {}),
        })),
        cursor: next < names.length ? String(next) : null,
        list_complete: next >= names.length,
      };
    },
  };

  return {
    env: { img_url: kv },
    values,
    putCalls,
  };
}

function securityConfig({
  adminUsername = 'admin',
  adminPassword = 'secret',
  authCode = '',
  tokens = {},
} = {}) {
  return {
    auth: {
      user: { authCode },
      admin: { adminUsername, adminPassword },
    },
    access: {
      userSessionMaxAge: 14,
      adminSessionMaxAge: 14,
    },
    apiTokens: { tokens },
  };
}

function apiToken(token, permissions) {
  return {
    id: `token-${permissions.join('-')}`,
    name: `token-${permissions.join('-')}`,
    token,
    owner: 'test',
    permissions,
    expiresAt: null,
    autoDelete: false,
    type: 'user',
  };
}

function session(authType = 'admin') {
  return JSON.stringify({
    authType,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });
}

function chatSettings(enabled = true) {
  return JSON.stringify({
    chatPage: { enabled },
  });
}

function basicHeader(username, pass) {
  return `Basic ${Buffer.from(`${username}:${pass}`).toString('base64')}`;
}

async function runManage(env, request, handler) {
  const chain = [
    ...(Array.isArray(manageMiddleware) ? manageMiddleware : [manageMiddleware]),
    handler,
  ];
  const context = {
    env,
    request,
    data: {},
    params: {},
    waitUntil() {},
  };
  let index = 0;
  context.next = async () => {
    const current = chain[index++];
    return current ? current(context) : new Response('Not Found', { status: 404 });
  };
  return context.next();
}

const acceptedHandler = (state) => async (context) => {
  state.reached = true;
  state.auth = context.data.auth;
  return new Response('ok', { status: 200 });
};

describe('management permission mapping', () => {
  it('maps list reads and mutating actions to distinct permissions', () => {
    assert.equal(extractRequiredPermission('/api/manage/list', 'GET'), 'list');
    assert.equal(extractRequiredPermission('/api/manage/list/', 'GET'), 'list');
    assert.equal(extractRequiredPermission('/api/manage/batch/list', 'GET'), 'list');
    assert.equal(
      extractRequiredPermission('/api/manage/batch/list', 'GET', '?includeValue=true'),
      'admin',
    );
    assert.equal(
      extractRequiredPermission('/api/manage/batch/list', 'GET', '?limit=10&includeValue=true'),
      'admin',
    );
    assert.equal(extractRequiredPermission('/api/manage/delete/a/b.png', 'DELETE'), 'delete');

    assert.equal(
      extractRequiredPermission('/api/manage/list', 'GET', '?action=rebuild'),
      'admin',
    );
    assert.equal(
      extractRequiredPermission('/api/manage/list', 'POST', '?count=20'),
      'admin',
    );
    assert.equal(
      extractRequiredPermission('/api/manage/batch/list', 'POST'),
      'admin',
    );
    assert.equal(
      extractRequiredPermission('/api/manage/foo/delete/list', 'GET'),
      'admin',
    );
    assert.equal(extractRequiredPermission('/api/manage/temp-link/delete', 'POST'), 'admin');
    assert.equal(extractRequiredPermission('/api/manage/new-route', 'GET'), 'admin');
  });

  it('allows a list token to read the ordinary list endpoint', async () => {
    const listToken = 'imgbed_list_token';
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        tokens: {
          'token-list': apiToken(listToken, ['list']),
        },
      })),
    });
    const state = { reached: false };
    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/list?count=20', {
        headers: { Authorization: `Bearer ${listToken}` },
      }),
      acceptedHandler(state),
    );

    assert.equal(response.status, 200);
    assert.equal(state.reached, true);
    assert.equal(state.auth.method, 'api-token');
  });

  it('does not let a list token invoke a list maintenance action', async () => {
    const listToken = 'imgbed_list_token';
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        tokens: {
          'token-list': apiToken(listToken, ['list']),
        },
      })),
    });
    const state = { reached: false };
    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/list?action=rebuild', {
        headers: { Authorization: `Bearer ${listToken}` },
      }),
      acceptedHandler(state),
    );

    assert.equal(response.status, 401);
    assert.equal(state.reached, false);
    assert.equal(await response.text(), 'Invalid credentials.');
  });

  it('does not let a list token export stored record bodies', async () => {
    const listToken = 'imgbed_list_token';
    const chatId = '__chat_text__/private.txt';
    const secretBody = 'private chat body';
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        tokens: {
          'token-list': apiToken(listToken, ['list']),
        },
      })),
      [chatId]: secretBody,
    }, {
      [chatId]: {
        SourceApp: 'chat',
        RecordType: 'chat_transfer',
        MessageType: 'text',
        MessageTextInValue: true,
        TimeStamp: 1,
      },
    });

    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/batch/list?includeValue=true', {
        headers: { Authorization: `Bearer ${listToken}` },
      }),
      manageBatchList,
    );
    const body = await response.text();

    assert.equal(response.status, 401);
    assert.equal(body.includes(secretBody), false);
  });

  it('lets an admin token run a real batch value export', async () => {
    const adminToken = 'imgbed_admin_token';
    const chatId = '__chat_text__/private.txt';
    const secretBody = 'private chat body';
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        tokens: {
          'token-admin': apiToken(adminToken, ['admin']),
        },
      })),
      [chatId]: secretBody,
    }, {
      [chatId]: {
        SourceApp: 'chat',
        RecordType: 'chat_transfer',
        MessageType: 'text',
        MessageTextInValue: true,
        TimeStamp: 1,
      },
    });

    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/batch/list?includeValue=true', {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      manageBatchList,
    );
    const payload = await response.json();
    const record = payload.records.find(item => item.id === chatId);

    assert.equal(response.status, 200);
    assert.equal(payload.success, true);
    assert.equal(record.value, secretBody);
  });

  it('keeps an ordinary batch list available without exporting values', async () => {
    const listToken = 'imgbed_list_token';
    const chatId = '__chat_text__/private.txt';
    const secretBody = 'private chat body';
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        tokens: {
          'token-list': apiToken(listToken, ['list']),
        },
      })),
      [chatId]: secretBody,
    }, {
      [chatId]: {
        SourceApp: 'chat',
        RecordType: 'chat_transfer',
        MessageType: 'text',
        MessageTextInValue: true,
        TimeStamp: 1,
      },
    });

    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/batch/list', {
        headers: { Authorization: `Bearer ${listToken}` },
      }),
      manageBatchList,
    );
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.equal(body.includes(secretBody), false);
  });

  it('keeps admin-scoped API tokens able to invoke maintenance actions', async () => {
    const adminToken = 'imgbed_admin_token';
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        tokens: {
          'token-admin': apiToken(adminToken, ['admin']),
        },
      })),
    });
    const state = { reached: false };
    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/list?action=rebuild', {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      acceptedHandler(state),
    );

    assert.equal(response.status, 200);
    assert.equal(state.reached, true);
  });
});

describe('management temp-link receipt scope', () => {
  const receipt = 'a'.repeat(32);
  const fileId = 'folder/photo.png';

  function receiptEnv() {
    return createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig()),
      [`temp_link_receipt:${receipt}`]: JSON.stringify({ fileId }),
    });
  }

  it('accepts a receipt only for POST on the matching file', async () => {
    const { env } = receiptEnv();
    const state = { reached: false };
    const response = await runManage(
      env,
      new Request(`https://img.example/api/manage/temp-link/${encodeURIComponent(fileId)}`, {
        method: 'POST',
        headers: { 'X-Upload-Receipt': receipt },
      }),
      acceptedHandler(state),
    );

    assert.equal(response.status, 200);
    assert.equal(state.reached, true);
    assert.equal(state.auth.method, 'upload-receipt');
  });

  it('does not let the receipt bypass authentication for GET', async () => {
    const { env } = receiptEnv();
    const state = { reached: false };
    const response = await runManage(
      env,
      new Request(`https://img.example/api/manage/temp-link/${encodeURIComponent(fileId)}`, {
        headers: { 'X-Upload-Receipt': receipt },
      }),
      acceptedHandler(state),
    );

    assert.equal(response.status, 401);
    assert.equal(state.reached, false);
  });

  it('does not let a receipt authorize another file', async () => {
    const { env } = receiptEnv();
    const state = { reached: false };
    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/temp-link/other.png', {
        method: 'POST',
        headers: { 'X-Upload-Receipt': receipt },
      }),
      acceptedHandler(state),
    );

    assert.equal(response.status, 401);
    assert.equal(state.reached, false);
  });
});

describe('partial admin authentication configuration', () => {
  const partialConfigs = [
    { adminUsername: 'admin', adminPassword: '' },
    { adminUsername: '', adminPassword: 'secret' },
  ];

  for (const partial of partialConfigs) {
    const label = partial.adminUsername ? 'username-only' : 'password-only';

    it(`returns 503 for ${label} configuration even with a stale admin session`, async () => {
      const { env } = createEnv({
        [SECURITY_KEY]: JSON.stringify(securityConfig(partial)),
        [`${SESSION_PREFIX}stale`]: session('admin'),
      });
      const state = { reached: false };
      const response = await runManage(
        env,
        new Request('https://img.example/api/manage/check', {
          headers: { Cookie: 'admin_session=stale' },
        }),
        acceptedHandler(state),
      );

      assert.equal(response.status, 503);
      assert.equal(state.reached, false);
      assert.deepEqual(await response.json(), {
        error: 'Admin authentication is misconfigured',
      });
    });
  }

  it('does not treat a blank username as a wildcard in Basic authentication', async () => {
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        adminUsername: '',
        adminPassword: 'secret',
      })),
    });
    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/check', {
        headers: { Authorization: basicHeader('', 'secret') },
      }),
      acceptedHandler({ reached: false }),
    );

    assert.equal(response.status, 503);
  });

  it('rejects partial configuration in admin login', async () => {
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        adminUsername: 'admin',
        adminPassword: '',
      })),
    });
    const response = await adminLogin({
      env,
      request: new Request('https://img.example/api/auth/adminLogin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'anything',
        }),
      }),
    });

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'Admin authentication is misconfigured',
    });
  });

  it('reports partial configuration consistently from sessionCheck', async () => {
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        adminUsername: '',
        adminPassword: 'secret',
      })),
    });
    const response = await sessionCheck({
      env,
      request: new Request('https://img.example/api/auth/sessionCheck'),
    });

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'Admin authentication is misconfigured',
    });
  });

  it('fails closed for non-string administrator credentials instead of opening access', async () => {
    const { env } = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        adminUsername: 123,
        adminPassword: { unexpected: true },
      })),
      [`${SESSION_PREFIX}stale`]: session('admin'),
    });
    const state = { reached: false };
    const response = await runManage(
      env,
      new Request('https://img.example/api/manage/check', {
        headers: { Cookie: 'admin_session=stale' },
      }),
      acceptedHandler(state),
    );

    assert.equal(response.status, 503);
    assert.equal(state.reached, false);
    assert.deepEqual(await response.json(), {
      error: 'Admin authentication is misconfigured',
    });
  });

  it('keeps normal configured and open-setup sessionCheck responses unchanged', async () => {
    const configured = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        adminUsername: 'admin',
        adminPassword: 'secret',
      })),
    });
    const configuredResponse = await sessionCheck({
      env: configured.env,
      request: new Request('https://img.example/api/auth/sessionCheck'),
    });
    assert.equal(configuredResponse.status, 200);
    assert.deepEqual(await configuredResponse.json(), {
      valid: false,
      adminRequired: true,
      userRequired: false,
    });

    const open = createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        adminUsername: '',
        adminPassword: '',
      })),
    });
    const openResponse = await sessionCheck({
      env: open.env,
      request: new Request('https://img.example/api/auth/sessionCheck'),
    });
    assert.equal(openResponse.status, 200);
    assert.deepEqual(await openResponse.json(), {
      valid: false,
      adminRequired: false,
      userRequired: false,
    });
  });
});

describe('WebDAV authentication hardening', () => {
  function davEnv(webDAV) {
    return createEnv({
      [OTHERS_KEY]: JSON.stringify({ webDAV }),
    }).env;
  }

  it('keeps disabled WebDAV inaccessible', async () => {
    const response = await checkDavAuth(
      new Request('https://img.example/dav/'),
      davEnv({ enabled: false, username: 'dav', password: 'secret' }),
    );
    assert.equal(response.status, 403);
  });

  for (const webDAV of [
    { enabled: true, username: '', password: 'secret' },
    { enabled: true, username: 'dav', password: '' },
    { enabled: true, username: '   ', password: 'secret' },
  ]) {
    it('fails closed instead of becoming anonymous when credentials are incomplete', async () => {
      const response = await checkDavAuth(
        new Request('https://img.example/dav/'),
        davEnv(webDAV),
      );
      assert.equal(response.status, 503);
    });
  }

  it('requires credentials when fully configured', async () => {
    const response = await checkDavAuth(
      new Request('https://img.example/dav/'),
      davEnv({ enabled: true, username: 'dav', password: 'secret' }),
    );
    assert.equal(response.status, 401);
    assert.match(response.headers.get('WWW-Authenticate'), /^Basic /);
  });

  it('rejects incorrect credentials and accepts the configured pair', async () => {
    const env = davEnv({ enabled: true, username: 'dav', password: 'secret' });
    const rejected = await checkDavAuth(
      new Request('https://img.example/dav/', {
        headers: { Authorization: basicHeader('dav', 'wrong') },
      }),
      env,
    );
    assert.equal(rejected.status, 403);

    const accepted = await checkDavAuth(
      new Request('https://img.example/dav/', {
        headers: { Authorization: basicHeader('dav', 'secret') },
      }),
      env,
    );
    assert.equal(accepted, null);
  });
});

describe('management settings secret handling', () => {
  it('does not return the WebDAV password or internal token to the frontend', async () => {
    const { env } = createEnv({
      [OTHERS_KEY]: JSON.stringify({
        webDAV: {
          enabled: true,
          username: 'dav',
          password: 'dav-secret',
          internalToken: 'imgbed_internal',
          internalTokenId: 'internal-id',
        },
      }),
    });
    const response = await saveOthers({
      env,
      request: new Request('https://img.example/api/manage/sysConfig/others'),
    });
    const payload = await response.json();
    const serialized = JSON.stringify(payload);

    assert.equal(response.status, 200);
    assert.equal(payload.webDAV.passwordConfigured, true);
    assert.equal(payload.webDAV.username, 'dav');
    assert.equal(serialized.includes('dav-secret'), false);
    assert.equal(serialized.includes('imgbed_internal'), false);
    assert.equal(Object.hasOwn(payload.webDAV, 'password'), false);
    assert.equal(Object.hasOwn(payload.webDAV, 'internalToken'), false);
    assert.equal(Object.hasOwn(payload.webDAV, 'internalTokenId'), false);
  });

  it('rejects enabling WebDAV without a username and password', async () => {
    const initial = JSON.stringify({ webDAV: { enabled: false } });
    const { env, values } = createEnv({ [OTHERS_KEY]: initial });
    const response = await saveOthers({
      env,
      request: new Request('https://img.example/api/manage/sysConfig/others', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          webDAV: { enabled: true, username: 'dav' },
        }),
      }),
    });

    assert.equal(response.status, 400);
    assert.equal(values.get(OTHERS_KEY), initial);
  });

  it('preserves the existing WebDAV password when the frontend omits it', async () => {
    const { env, values } = createEnv({
      [OTHERS_KEY]: JSON.stringify({
        webDAV: {
          enabled: true,
          username: 'dav',
          password: 'old-secret',
          internalToken: 'imgbed_internal',
          internalTokenId: 'internal-id',
        },
      }),
    });
    const response = await saveOthers({
      env,
      request: new Request('https://img.example/api/manage/sysConfig/others', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          webDAV: { enabled: true, username: 'dav-renamed' },
        }),
      }),
    });
    const stored = JSON.parse(values.get(OTHERS_KEY));

    assert.equal(response.status, 200);
    assert.equal(stored.webDAV.username, 'dav-renamed');
    assert.equal(stored.webDAV.password, 'old-secret');
    assert.equal(stored.webDAV.internalToken, 'imgbed_internal');
  });

  it('creates a new internal token with admin permission when enabling WebDAV', async () => {
    const { env, values } = createEnv({
      [OTHERS_KEY]: JSON.stringify({ webDAV: { enabled: false } }),
    });
    const response = await saveOthers({
      env,
      request: new Request('https://img.example/api/manage/sysConfig/others', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          webDAV: {
            enabled: true,
            username: 'dav',
            password: 'dav-secret',
          },
        }),
      }),
    });
    const payload = await response.json();
    const storedOthers = JSON.parse(values.get(OTHERS_KEY));
    const storedSecurity = JSON.parse(values.get(SECURITY_KEY));
    const internalTokens = Object.values(storedSecurity.apiTokens.tokens)
      .filter(token => token.type === 'internal');

    assert.equal(response.status, 200);
    assert.equal(payload.webDAV.passwordConfigured, true);
    assert.equal(storedOthers.webDAV.password, 'dav-secret');
    assert.equal(internalTokens.length, 1);
    assert.deepEqual(
      [...internalTokens[0].permissions].sort(),
      ['admin', 'delete', 'list', 'upload'],
    );
    assert.equal(storedOthers.webDAV.internalToken, internalTokens[0].token);
    assert.equal(JSON.stringify(payload).includes(internalTokens[0].token), false);
  });

  it('accepts a sanitized settings payload back without losing stored WebDAV credentials', async () => {
    const { env, values } = createEnv({
      [OTHERS_KEY]: JSON.stringify({
        webDAV: {
          enabled: true,
          username: 'dav',
          password: 'old-secret',
          internalToken: 'imgbed_internal',
          internalTokenId: 'internal-id',
        },
      }),
    });
    const readResponse = await saveOthers({
      env,
      request: new Request('https://img.example/api/manage/sysConfig/others'),
    });
    const payload = await readResponse.json();
    payload.webDAV.username = 'dav-renamed';

    const saveResponse = await saveOthers({
      env,
      request: new Request('https://img.example/api/manage/sysConfig/others', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    });
    const stored = JSON.parse(values.get(OTHERS_KEY));

    assert.equal(readResponse.status, 200);
    assert.equal(saveResponse.status, 200);
    assert.equal(stored.webDAV.username, 'dav-renamed');
    assert.equal(stored.webDAV.password, 'old-secret');
    assert.equal(stored.webDAV.internalToken, 'imgbed_internal');
    assert.equal(stored.webDAV.internalTokenId, 'internal-id');
  });
});

describe('chat history administration', () => {
  function chatEnv({
    authCode = '',
    adminUsername = 'admin',
    adminPassword = 'secret',
    enabled = true,
    tokens = {},
  } = {}) {
    return createEnv({
      [SECURITY_KEY]: JSON.stringify(securityConfig({
        authCode,
        adminUsername,
        adminPassword,
        tokens,
      })),
      [OTHERS_KEY]: chatSettings(enabled),
    });
  }

  function contextFor(env, request) {
    return { env, request, data: {} };
  }

  it('rejects a user session from the admin-only clear path', async () => {
    const { env, values } = chatEnv();
    values.set(`${SESSION_PREFIX}user-token`, session('user'));
    const context = contextFor(
      env,
      new Request('https://img.example/api/chat/clear', {
        method: 'POST',
        headers: { Cookie: 'user_session=user-token' },
      }),
    );

    const access = await ensureChatAdminAccess(context);
    assert.equal(access.response.status, 401);
    assert.equal(await canManageChatHistory(context), false);

    const response = await chatClear(context);
    assert.equal(response.status, 401);
  });

  it('rejects an upload-scoped API token from the admin-only clear path', async () => {
    const uploadToken = 'imgbed_upload_token';
    const { env } = chatEnv({
      tokens: {
        'token-upload': apiToken(uploadToken, ['upload']),
      },
    });
    const context = contextFor(
      env,
      new Request('https://img.example/api/chat/clear', {
        method: 'POST',
        headers: { Authorization: `Bearer ${uploadToken}` },
      }),
    );

    const access = await ensureChatAdminAccess(context);
    assert.equal(access.response.status, 401);
    assert.equal(await canManageChatHistory(context), false);
  });

  it('accepts an admin session and exposes canClear to the chat config', async () => {
    const { env, values } = chatEnv();
    values.set(`${SESSION_PREFIX}admin-token`, session('admin'));
    const request = new Request('https://img.example/api/chat/config', {
      headers: { Cookie: 'admin_session=admin-token' },
    });
    const context = contextFor(env, request);

    const access = await ensureChatAdminAccess(context);
    assert.equal(access.response, undefined);
    assert.equal(await canManageChatHistory(context), true);

    const response = await chatConfig(context);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.canClear, true);
  });

  it('marks canClear false for an ordinary user session', async () => {
    const { env, values } = chatEnv();
    values.set(`${SESSION_PREFIX}user-token`, session('user'));
    const request = new Request('https://img.example/api/chat/config', {
      headers: { Cookie: 'user_session=user-token' },
    });

    const response = await chatConfig(contextFor(env, request));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.canClear, false);
  });

  it('keeps ordinary chat history readable for a user session', async () => {
    const { env, values } = chatEnv({ authCode: 'upload-secret' });
    values.set(`${SESSION_PREFIX}user-token`, session('user'));

    const historyResponse = await chatHistory(contextFor(
      env,
      new Request('https://img.example/api/chat/history', {
        headers: { Cookie: 'user_session=user-token' },
      }),
    ));
    const historyPayload = await historyResponse.json();

    assert.equal(historyResponse.status, 200);
    assert.deepEqual(historyPayload, { items: [], totalCount: 0 });

    const configResponse = await chatConfig(contextFor(
      env,
      new Request('https://img.example/api/chat/config', {
        headers: { Cookie: 'user_session=user-token' },
      }),
    ));
    const configPayload = await configResponse.json();
    assert.equal(configResponse.status, 200);
    assert.equal(configPayload.canClear, false);
  });

  it('rejects user and upload-token clear attempts when no administrator exists', async () => {
    const uploadToken = 'imgbed_upload_token';
    const { env, values } = chatEnv({
      adminUsername: '',
      adminPassword: '',
      authCode: 'upload-secret',
      tokens: {
        'token-upload': apiToken(uploadToken, ['upload']),
      },
    });
    values.set(`${SESSION_PREFIX}user-token`, session('user'));

    const configResponse = await chatConfig(contextFor(
      env,
      new Request('https://img.example/api/chat/config', {
        headers: { Cookie: 'user_session=user-token' },
      }),
    ));
    const payload = await configResponse.json();
    assert.equal(configResponse.status, 200);
    assert.equal(payload.canClear, false);

    for (const headers of [
      { Cookie: 'user_session=user-token' },
      { Authorization: `Bearer ${uploadToken}` },
    ]) {
      const context = contextFor(
        env,
        new Request('https://img.example/api/chat/clear', {
          method: 'POST',
          headers,
        }),
      );
      assert.equal(await canManageChatHistory(context), false);
      assert.equal((await chatClear(context)).status, 401);
    }
  });

  it('rejects a stale admin session when administrator configuration is partial', async () => {
    const { env, values } = chatEnv({
      adminUsername: 'admin',
      adminPassword: '',
    });
    values.set(`${SESSION_PREFIX}admin-token`, session('admin'));
    const context = contextFor(
      env,
      new Request('https://img.example/api/chat/clear', {
        method: 'POST',
        headers: { Cookie: 'admin_session=admin-token' },
      }),
    );

    assert.equal(await canManageChatHistory(context), false);
    assert.equal((await chatClear(context)).status, 401);
  });

  it('rejects an explicit admin token when administrator configuration is partial', async () => {
    const adminToken = 'imgbed_admin_token';
    const { env } = chatEnv({
      adminUsername: 'admin',
      adminPassword: '',
      tokens: {
        'token-admin': apiToken(adminToken, ['admin']),
      },
    });
    const context = contextFor(
      env,
      new Request('https://img.example/api/chat/clear', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );

    assert.equal(await canManageChatHistory(context), false);
    assert.equal((await chatClear(context)).status, 401);
  });

  it('accepts an explicit admin token in open setup', async () => {
    const adminToken = 'imgbed_admin_token';
    const { env } = chatEnv({
      adminUsername: '',
      adminPassword: '',
      tokens: {
        'token-admin': apiToken(adminToken, ['admin']),
      },
    });
    const context = contextFor(
      env,
      new Request('https://img.example/api/chat/clear', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );

    assert.equal(await canManageChatHistory(context), true);
    const response = await chatClear(context);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.success, true);
  });

  it('allows a fully configured admin session to execute the clear operation', async () => {
    const { env, values } = chatEnv();
    values.set(`${SESSION_PREFIX}admin-token`, session('admin'));
    const response = await chatClear(contextFor(
      env,
      new Request('https://img.example/api/chat/clear', {
        method: 'POST',
        headers: { Cookie: 'admin_session=admin-token' },
      }),
    ));
    const payload = await response.json();

    assert.equal(response.status, 200);
    assert.equal(payload.success, true);
    assert.equal(payload.deletedCount, 0);
  });

  it('accepts an admin API token but keeps a disabled chat page closed', async () => {
    const adminToken = 'imgbed_admin_token';
    const { env } = chatEnv({
      enabled: false,
      tokens: {
        'token-admin': apiToken(adminToken, ['admin']),
      },
    });
    const context = contextFor(
      env,
      new Request('https://img.example/api/chat/clear', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );

    assert.equal(await canManageChatHistory(context), true);
    const access = await ensureChatAdminAccess(context);
    assert.equal(access.response.status, 403);
  });
});
