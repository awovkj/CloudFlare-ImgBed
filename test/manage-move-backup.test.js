import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { onRequest as moveRequest } from '../functions/api/manage/move/[[path]].js';
import { onRequestGet as backupSettings } from '../functions/api/manage/batch/settings.js';
import { onRequestPost as restoreChunk } from '../functions/api/manage/batch/restore/chunk.js';
import { onRequest as serveDav } from '../functions/dav/[[path]].js';
import { getDatabase } from '../functions/utils/databaseAdapter.js';

const origin = 'https://img.example';

function jsonResponse(value, status = 200) {
    return new Response(JSON.stringify(value), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function createMoveFixture(initialRecords = null, options = {}) {
    const records = new Map(initialRecords || [
        ['reports/file.jpg', {
            value: 'file-body',
            metadata: {
                FileName: 'file.jpg',
                Directory: 'reports/',
                Channel: 'CloudflareR2',
            },
        }],
    ]);
    const calls = {
        kvGet: 0,
        kvGetWithMetadata: 0,
        kvList: 0,
        kvPut: 0,
        kvDelete: 0,
        r2Get: 0,
        r2Put: 0,
        r2Delete: 0,
    };
    const env = {
        img_url: {
            async get(key) {
                calls.kvGet++;
                return records.get(key)?.value ?? null;
            },
            async getWithMetadata(key) {
                calls.kvGetWithMetadata++;
                return records.get(key) || { value: null, metadata: null };
            },
            async list(options = {}) {
                calls.kvList++;
                const prefix = options.prefix || '';
                const limit = Number(options.limit) || 1000;
                return {
                    keys: [...records.entries()]
                        .filter(([key]) => key.startsWith(prefix))
                        .slice(0, limit)
                        .map(([name, record]) => ({
                            name,
                            metadata: record.metadata ?? null,
                        })),
                    cursor: null,
                    list_complete: true,
                };
            },
            async put(key, value, options = {}) {
                calls.kvPut++;
                records.set(key, { value, metadata: options.metadata ?? null });
            },
            async delete(key) {
                calls.kvDelete++;
                records.delete(key);
            },
        },
        img_r2: {
            async get() {
                calls.r2Get++;
                return { body: 'file-body' };
            },
            async put(key) {
                calls.r2Put++;
                if (options.failR2Key && key === options.failR2Key) {
                    throw new Error('R2 put failed');
                }
            },
            async delete() {
                calls.r2Delete++;
            },
        },
    };

    return { env, records, calls };
}

function moveContext(env, fileId, dist, folder = false) {
    const encodedPath = encodeURIComponent(fileId.split('/').join(','));
    const query = new URLSearchParams({ dist });
    if (folder) query.set('folder', 'true');
    return {
        env,
        request: new Request(`${origin}/api/manage/move/${encodedPath}?${query}`),
        params: { path: encodedPath },
        waitUntil() {},
    };
}

function assertNoStorageCalls(calls) {
    assert.deepEqual(calls, {
        kvGet: 0,
        kvGetWithMetadata: 0,
        kvList: 0,
        kvPut: 0,
        kvDelete: 0,
        r2Get: 0,
        r2Put: 0,
        r2Delete: 0,
    });
}

function assertNoMutations(calls) {
    assert.equal(calls.kvPut, 0);
    assert.equal(calls.kvDelete, 0);
    assert.equal(calls.r2Put, 0);
    assert.equal(calls.r2Delete, 0);
}

describe('safe management moves', () => {
    it('treats a same-path file move as a side-effect-free no-op', async () => {
        const { env, records, calls } = createMoveFixture();

        const response = await moveRequest(moveContext(env, 'reports/file.jpg', 'reports'));
        const body = await response.json();

        assert.equal(response.status, 200);
        assert.deepEqual(body, {
            success: true,
            fileId: 'reports/file.jpg',
            newFileId: 'reports/file.jpg',
        });
        assert.equal(calls.kvGetWithMetadata, 1);
        assert.equal(calls.kvList, 0);
        assertNoMutations(calls);
        assert.equal(records.get('reports/file.jpg').value, 'file-body');
    });

    it('returns 404 for a same-path file move when the source does not exist', async () => {
        const { env, calls } = createMoveFixture(new Map());

        const response = await moveRequest(moveContext(env, 'missing.jpg', ''));
        const body = await response.json();

        assert.equal(response.status, 404);
        assert.equal(body.success, false);
        assert.match(body.error, /not found/i);
        assert.equal(calls.kvGetWithMetadata, 1);
        assert.equal(calls.kvList, 0);
        assertNoMutations(calls);
    });

    it('treats moving a folder to its current parent as a side-effect-free no-op', async () => {
        const { env, records, calls } = createMoveFixture();
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('Folder no-op must not list files');
        };

        try {
            const response = await moveRequest(moveContext(env, 'reports', '', true));
            const body = await response.json();

            assert.equal(response.status, 200);
            assert.deepEqual(body, { success: true, processed: [], failed: [] });
            assert.equal(calls.kvList, 1);
            assertNoMutations(calls);
            assert.ok(records.has('reports/file.jpg'));
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('returns 404 for a same-path folder move when the source does not exist', async () => {
        const { env, calls } = createMoveFixture(new Map());
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('Missing folder no-op must not list files');
        };

        try {
            const response = await moveRequest(moveContext(env, 'missing', '', true));
            const body = await response.json();

            assert.equal(response.status, 404);
            assert.equal(body.success, false);
            assert.match(body.error, /not found/i);
            assert.equal(calls.kvList, 1);
            assertNoMutations(calls);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('rejects moving a folder into itself or its descendants before listing', async () => {
        const { env, records, calls } = createMoveFixture();
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('Invalid folder move must not list files');
        };

        try {
            for (const dist of ['reports', 'reports/archive']) {
                const response = await moveRequest(moveContext(env, 'reports', dist, true));
                const body = await response.json();

                assert.equal(response.status, 400);
                assert.equal(body.success, false);
                assert.match(body.error, /itself|descendants/);
            }
            assertNoStorageCalls(calls);
            assert.ok(records.has('reports/file.jpg'));
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('still allows moving a folder to a sibling destination', async () => {
        const { env, records, calls } = createMoveFixture();
        const originalFetch = globalThis.fetch;
        const listed = [];
        globalThis.fetch = async input => {
            const url = new URL(input.url);
            assert.equal(url.pathname, '/api/manage/list');
            listed.push(url.searchParams.get('dir'));
            return jsonResponse({ files: [], directories: [] });
        };

        try {
            const response = await moveRequest(moveContext(env, 'reports', 'archive', true));
            const body = await response.json();

            assert.equal(response.status, 200);
            assert.deepEqual(body, { success: true, processed: [], failed: [] });
            assert.deepEqual(listed, ['reports']);
            assert.equal(calls.kvList, 1);
            assertNoMutations(calls);
            assert.ok(records.has('reports/file.jpg'));
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('returns 500 when folder existence cannot be read from the database', async () => {
        const { env } = createMoveFixture();
        env.img_url.list = async () => {
            throw new Error('database unavailable');
        };

        const response = await moveRequest(moveContext(env, 'reports', 'archive', true));
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.match(body.error, /database unavailable/);
    });

    it('detects a D1 metadata folder without paging past its key prefix', async () => {
        const d1 = new TestD1();
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('A same-parent folder no-op must not call management APIs');
        };

        try {
            const env = { img_d1: d1 };
            const db = getDatabase(env);
            await db.put('reports/a.jpg', '', {
                metadata: { FileName: 'a.jpg', Directory: 'reports/' },
            });
            await db.put('reports/b.jpg', '', {
                metadata: { FileName: 'b.jpg', Directory: 'reports/' },
            });

            const response = await moveRequest(moveContext(env, 'reports', '', true));
            const body = await response.json();

            assert.equal(response.status, 200);
            assert.equal(body.success, true);
            assert.deepEqual(body.processed, []);
            assert.deepEqual(body.failed, []);
        } finally {
            globalThis.fetch = originalFetch;
            d1.close();
        }
    });

    it('enumerates the complete folder tree before moving files', async () => {
        const { env, records, calls } = createMoveFixture(new Map([
            ['reports/a.jpg', {
                value: 'file-a',
                metadata: { FileName: 'a.jpg', Directory: 'reports/', Channel: 'CloudflareR2' },
            }],
            ['reports/child/b.jpg', {
                value: 'file-b',
                metadata: { FileName: 'b.jpg', Directory: 'reports/child/', Channel: 'CloudflareR2' },
            }],
        ]));
        const originalFetch = globalThis.fetch;
        const listed = [];
        globalThis.fetch = async input => {
            const url = new URL(input.url);
            assert.equal(url.pathname, '/api/manage/list');
            const dir = url.searchParams.get('dir');
            listed.push(dir);
            if (dir === 'reports') {
                return jsonResponse({
                    files: [{ name: 'reports/a.jpg' }],
                    directories: ['reports/child'],
                    directFileCount: 1,
                });
            }
            if (dir === 'reports/child') {
                return new Response('subtree listing failed', { status: 503 });
            }
            throw new Error(`Unexpected directory listing: ${dir}`);
        };

        try {
            const response = await moveRequest(moveContext(env, 'reports', 'archive', true));
            const body = await response.json();

            assert.equal(response.status, 500);
            assert.equal(body.success, false);
            assert.match(body.error, /subtree listing failed|503/);
            assert.deepEqual(body.processed, []);
            assert.deepEqual(body.failed, []);
            assert.deepEqual(listed, ['reports', 'reports/child']);
            assertNoMutations(calls);
            assert.equal(records.get('reports/a.jpg').value, 'file-a');
            assert.equal(records.get('reports/child/b.jpg').value, 'file-b');
            assert.equal(records.has('archive/reports/a.jpg'), false);
            assert.equal(records.has('archive/reports/child/b.jpg'), false);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('reports partial folder moves and records only successfully moved files in the index', async () => {
        const { env, records } = createMoveFixture(new Map([
            ['reports/a.jpg', {
                value: 'file-a',
                metadata: { FileName: 'a.jpg', Directory: 'reports/', Channel: 'CloudflareR2' },
            }],
            ['reports/b.jpg', {
                value: 'file-b',
                metadata: { FileName: 'b.jpg', Directory: 'reports/', Channel: 'CloudflareR2' },
            }],
        ]), { failR2Key: 'archive/reports/b.jpg' });
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async input => {
            const url = new URL(input.url);
            assert.equal(url.pathname, '/api/manage/list');
            return jsonResponse({
                files: [
                    { name: 'reports/a.jpg' },
                    { name: 'reports/b.jpg' },
                ],
                directories: [],
                directFileCount: 2,
            });
        };

        try {
            const response = await moveRequest(moveContext(env, 'reports', 'archive', true));
            const body = await response.json();

            assert.equal(response.status, 500);
            assert.equal(body.success, false);
            assert.deepEqual(body.processed, [{
                fileId: 'reports/a.jpg',
                newFileId: 'archive/reports/a.jpg',
            }]);
            assert.deepEqual(body.failed, ['reports/b.jpg']);
            assert.match(body.error, /Failed to move 1 file/);

            assert.equal(records.has('reports/a.jpg'), false);
            assert.equal(records.has('archive/reports/a.jpg'), true);
            assert.equal(records.has('reports/b.jpg'), true);
            assert.equal(records.has('archive/reports/b.jpg'), false);

            const journals = [...records.entries()]
                .filter(([key]) => key.startsWith('manage@index@operation_'))
                .map(([, record]) => JSON.parse(record.value));
            assert.equal(journals.length, 1);
            assert.deepEqual(journals[0].data.operations, [{
                originalFileId: 'reports/a.jpg',
                newFileId: 'archive/reports/a.jpg',
                metadata: {
                    FileName: 'a.jpg',
                    Directory: 'archive/reports/',
                    Channel: 'CloudflareR2',
                },
            }]);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

function createDavFixture() {
    const records = new Map([
        ['manage@sysConfig@others', {
            value: JSON.stringify({
                webDAV: {
                    enabled: true,
                    username: 'fixture-dav',
                    password: 'fixture-pass',
                },
            }),
            metadata: null,
        }],
        ['photo.jpg', {
            value: 'photo-body',
            metadata: { FileName: 'photo.jpg', Directory: '' },
        }],
        ['reports/file.jpg', {
            value: 'report-body',
            metadata: { FileName: 'file.jpg', Directory: 'reports/' },
        }],
    ]);
    const calls = {
        get: [],
        getWithMetadata: [],
        list: [],
        put: [],
        delete: [],
    };
    const kv = {
        async get(key) {
            calls.get.push(key);
            return records.get(key)?.value ?? null;
        },
        async getWithMetadata(key) {
            calls.getWithMetadata.push(key);
            return records.get(key) || { value: null, metadata: null };
        },
        async list(options) {
            calls.list.push(options);
            const prefix = options?.prefix || '';
            return {
                keys: [...records.keys()]
                    .filter(key => key.startsWith(prefix))
                    .slice(0, Number(options?.limit) || 1000)
                    .map(name => ({ name })),
            };
        },
        async put(key, value, options) {
            calls.put.push({ key, value, options });
            records.set(key, { value, metadata: options?.metadata ?? null });
        },
        async delete(key) {
            calls.delete.push(key);
            records.delete(key);
        },
    };
    return { env: { img_url: kv }, records, calls };
}

describe('DAV same-path moves', () => {
    for (const testCase of [
        {
            path: 'photo.jpg',
            metadataLookups: ['photo.jpg'],
            listPrefixes: ['photo.jpg/'],
        },
        {
            path: 'reports/',
            metadataLookups: ['reports'],
            listPrefixes: ['reports/'],
        },
    ]) {
        it(`returns 204 without deleting ${testCase.path}`, async () => {
            const { env, records, calls } = createDavFixture();
            const request = new Request(`${origin}/dav/${testCase.path}`, {
                method: 'MOVE',
                headers: {
                    Authorization: `Basic ${btoa('fixture-dav:fixture-pass')}`,
                    Destination: `${origin}/dav/${testCase.path}`,
                },
            });
            const response = await serveDav({
                env,
                request,
                waitUntil() {},
            });

            assert.equal(response.status, 204);
            assert.deepEqual(calls.get, ['manage@sysConfig@others']);
            assert.deepEqual(calls.getWithMetadata, testCase.metadataLookups);
            assert.deepEqual(calls.list.map(options => options.prefix), testCase.listPrefixes);
            assert.deepEqual(calls.put, []);
            assert.deepEqual(calls.delete, []);
            assert.ok(records.has('manage@sysConfig@others'));
        });
    }

    it('returns 404 for a same-path move when the source is missing', async () => {
        const { env, records, calls } = createDavFixture();
        const request = new Request(`${origin}/dav/missing.jpg`, {
            method: 'MOVE',
            headers: {
                Authorization: `Basic ${btoa('fixture-dav:fixture-pass')}`,
                Destination: `${origin}/dav/missing.jpg`,
            },
        });
        const response = await serveDav({
            env,
            request,
            waitUntil() {},
        });

        assert.equal(response.status, 404);
        assert.deepEqual(calls.get, ['manage@sysConfig@others']);
        assert.deepEqual(calls.getWithMetadata, ['missing.jpg']);
        assert.deepEqual(calls.list.map(options => options.prefix), ['missing.jpg/']);
        assert.deepEqual(calls.put, []);
        assert.deepEqual(calls.delete, []);
        assert.ok(records.has('manage@sysConfig@others'));
    });

    it('rejects moving a collection into its own descendant', async () => {
        const { env, records, calls } = createDavFixture();
        const request = new Request(`${origin}/dav/reports/`, {
            method: 'MOVE',
            headers: {
                Authorization: `Basic ${btoa('fixture-dav:fixture-pass')}`,
                Destination: `${origin}/dav/reports/archive/`,
            },
        });
        const response = await serveDav({
            env,
            request,
            waitUntil() {},
        });

        assert.equal(response.status, 409);
        assert.deepEqual(calls.get, ['manage@sysConfig@others']);
        assert.deepEqual(calls.getWithMetadata, ['reports']);
        assert.deepEqual(calls.list.map(options => options.prefix), ['reports/']);
        assert.deepEqual(calls.put, []);
        assert.deepEqual(calls.delete, []);
        assert.ok(records.has('manage@sysConfig@others'));
    });

    it('returns 404 before touching an existing destination when the source is missing', async () => {
        const { env, records, calls } = createDavFixture();
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('Missing-source MOVE must not call management APIs');
        };

        try {
            const request = new Request(`${origin}/dav/missing.jpg`, {
                method: 'MOVE',
                headers: {
                    Authorization: `Basic ${btoa('fixture-dav:fixture-pass')}`,
                    Destination: `${origin}/dav/photo.jpg`,
                },
            });
            const response = await serveDav({
                env,
                request,
                waitUntil() {},
            });

            assert.equal(response.status, 404);
            assert.deepEqual(calls.getWithMetadata, ['missing.jpg']);
            assert.deepEqual(calls.list.map(options => options.prefix), ['missing.jpg/']);
            assert.deepEqual(calls.put, []);
            assert.deepEqual(calls.delete, []);
            assert.equal(records.get('photo.jpg').value, 'photo-body');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('rejects an ancestor destination before deleting a target that contains the source', async () => {
        const { env, records, calls } = createDavFixture();
        records.set('reports/keep.txt', {
            value: 'keep-body',
            metadata: { FileName: 'keep.txt', Directory: 'reports/' },
        });
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('Ancestor MOVE must not call management APIs');
        };

        try {
            const request = new Request(`${origin}/dav/reports/file.jpg`, {
                method: 'MOVE',
                headers: {
                    Authorization: `Basic ${btoa('fixture-dav:fixture-pass')}`,
                    Destination: `${origin}/dav/reports/`,
                },
            });
            const response = await serveDav({
                env,
                request,
                waitUntil() {},
            });

            assert.equal(response.status, 409);
            assert.deepEqual(calls.getWithMetadata, ['reports/file.jpg']);
            assert.deepEqual(calls.list.map(options => options.prefix), ['reports/file.jpg/']);
            assert.deepEqual(calls.put, []);
            assert.deepEqual(calls.delete, []);
            assert.equal(records.get('reports/file.jpg').value, 'report-body');
            assert.equal(records.get('reports/keep.txt').value, 'keep-body');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

class TestD1Statement {
    constructor(owner, sql, params = []) {
        this.owner = owner;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        return new TestD1Statement(this.owner, this.sql, params);
    }

    execute() {
        const statement = this.owner.raw.prepare(this.sql);
        if (statement.columns().length > 0) {
            return { success: true, results: statement.all(...this.params) };
        }
        return { success: true, meta: statement.run(...this.params) };
    }

    async first() {
        return this.owner.raw.prepare(this.sql).get(...this.params) ?? null;
    }

    async all() {
        return this.execute();
    }

    async run() {
        return this.execute();
    }
}

class TestD1 {
    constructor() {
        this.raw = new DatabaseSync(':memory:');
        this.raw.exec(fs.readFileSync(new URL('../database/init.sql', import.meta.url), 'utf8'));
    }

    prepare(sql) {
        return new TestD1Statement(this, sql);
    }

    async batch(statements) {
        this.raw.exec('BEGIN');
        try {
            const results = statements.map(statement => statement.execute());
            this.raw.exec('COMMIT');
            return results;
        } catch (error) {
            this.raw.exec('ROLLBACK');
            throw error;
        }
    }

    close() {
        this.raw.close();
    }
}

function backupRequest(env) {
    return backupSettings({
        env,
        request: new Request(`${origin}/api/manage/batch/settings`),
        waitUntil() {},
    });
}

function restoreRequest(env, data) {
    return restoreChunk({
        env,
        request: new Request(`${origin}/api/manage/batch/restore/chunk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'settings', data }),
        }),
        waitUntil() {},
    });
}

function restoreFilesRequest(env, data) {
    return restoreChunk({
        env,
        request: new Request(`${origin}/api/manage/batch/restore/chunk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'files', data }),
        }),
        waitUntil() {},
    });
}

describe('D1 settings backup and restore', () => {
    let d1;

    afterEach(() => d1?.close());

    it('backs up D1 settings and round-trips them through restore', async () => {
        d1 = new TestD1();
        const env = { img_d1: d1 };
        const db = getDatabase(env);
        const pageConfig = { config: [{ id: 'title', value: 'ImgBed' }] };

        await db.put('manage@sysConfig@page', JSON.stringify(pageConfig));

        const firstResponse = await backupRequest(env);
        const firstBody = await firstResponse.json();
        assert.equal(firstResponse.status, 200);
        assert.equal(firstResponse.headers.get('Cache-Control'), 'no-store');
        assert.equal(firstBody.success, true);
        assert.deepEqual(firstBody.settings, { 'sysConfig@page': pageConfig });

        const restoreResponse = await restoreRequest(env, firstBody.settings);
        const restoreBody = await restoreResponse.json();
        assert.equal(restoreResponse.status, 200);
        assert.equal(restoreBody.success, true);
        assert.equal(restoreBody.restoredCount, 1);
        assert.equal(restoreBody.failedCount, 0);

        const secondResponse = await backupRequest(env);
        const secondBody = await secondResponse.json();
        assert.equal(secondResponse.status, 200);
        assert.deepEqual(secondBody.settings, firstBody.settings);
    });

    it('backs up D1 settings across multiple list pages', async () => {
        d1 = new TestD1();
        const env = { img_d1: d1 };
        const db = getDatabase(env);
        const expected = {};

        for (let index = 0; index < 1005; index += 1) {
            const suffix = String(index).padStart(4, '0');
            const value = { index };
            expected[`sysConfig@bulk${suffix}`] = value;
            await db.put(`manage@sysConfig@bulk${suffix}`, JSON.stringify(value));
        }

        const response = await backupRequest(env);
        const body = await response.json();

        assert.equal(response.status, 200);
        assert.equal(body.success, true);
        assert.equal(Object.keys(body.settings).length, 1005);
        assert.deepEqual(body.settings, expected);
    });
});

describe('settings backup completeness', () => {
    function createSettingsEnv({ list, get }) {
        return {
            img_url: {
                list,
                get,
                async put() {},
                async delete() {},
            },
        };
    }

    it('returns a failure instead of a partial settings snapshot when any value read fails', async () => {
        const values = new Map([
            ['manage@sysConfig@page', '{"title":"ImgBed"}'],
            ['manage@sysConfig@security', '{"enabled":true}'],
        ]);
        const env = createSettingsEnv({
            async list(options) {
                return {
                    keys: options.prefix === 'manage@sysConfig@'
                        ? [...values.keys()].map(name => ({ name }))
                        : [],
                    cursor: null,
                };
            },
            async get(key) {
                if (key === 'manage@sysConfig@security') {
                    throw new Error('value read failed');
                }
                return values.get(key);
            },
        });

        const response = await backupRequest(env);
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.equal(body.success, false);
        assert.equal(Object.hasOwn(body, 'settings'), false);
        assert.match(body.error, /Failed to read 1 setting/);
        assert.deepEqual(body.errors, [{
            key: 'manage@sysConfig@security',
            error: 'value read failed',
        }]);
    });

    it('fails the backup when a listed setting has disappeared', async () => {
        const env = createSettingsEnv({
            async list(options) {
                return {
                    keys: options.prefix === 'manage@sysConfig@'
                        ? [{ name: 'manage@sysConfig@page' }]
                        : [],
                    cursor: null,
                };
            },
            async get() {
                return null;
            },
        });

        const response = await backupRequest(env);
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.equal(Object.hasOwn(body, 'settings'), false);
        assert.match(body.errors[0].error, /missing/);
    });

    it('fails the backup when listing throws', async () => {
        const env = createSettingsEnv({
            async list() {
                throw new Error('list unavailable');
            },
            async get() {
                return null;
            },
        });

        const response = await backupRequest(env);
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.equal(Object.hasOwn(body, 'settings'), false);
        assert.match(body.error, /list unavailable/);
    });

    it('fails the backup when the database cursor does not advance', async () => {
        const env = createSettingsEnv({
            async list(options) {
                if (options.prefix !== 'manage@sysConfig@') {
                    return { keys: [], cursor: null };
                }
                return {
                    keys: [{ name: 'manage@sysConfig@page' }],
                    cursor: 'same-cursor',
                };
            },
            async get() {
                return '{"title":"ImgBed"}';
            },
        });

        const response = await backupRequest(env);
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.equal(Object.hasOwn(body, 'settings'), false);
        assert.match(body.error, /cursor did not advance/);
    });

    it('fails the backup when pagination is incomplete without a cursor', async () => {
        const env = createSettingsEnv({
            async list(options) {
                if (options.prefix !== 'manage@sysConfig@') {
                    return { keys: [], cursor: null, list_complete: true };
                }
                return {
                    keys: [{ name: 'manage@sysConfig@page' }],
                    cursor: null,
                    list_complete: false,
                };
            },
            async get() {
                return '{"title":"ImgBed"}';
            },
        });

        const response = await backupRequest(env);
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.equal(Object.hasOwn(body, 'settings'), false);
        assert.match(body.error, /incomplete results without a cursor/);
    });
});

describe('chat text restore integrity', () => {
    function createFileRestoreEnv() {
        const values = new Map();
        const env = {
            img_url: {
                async get(key) {
                    return values.get(key)?.value ?? null;
                },
                async getWithMetadata(key) {
                    return values.get(key) || { value: null, metadata: null };
                },
                async put(key, value, options = {}) {
                    values.set(key, { value, metadata: options.metadata ?? null });
                },
                async delete(key) {
                    values.delete(key);
                },
                async list() {
                    return { keys: [] };
                },
            },
        };
        return { env, values };
    }

    it('rejects a new chat text record without a non-empty string value', async () => {
        const { env, values } = createFileRestoreEnv();
        const key = '__chat_text__/missing.txt';
        const response = await restoreFilesRequest(env, {
            [key]: {
                metadata: {
                    SourceApp: 'chat',
                    RecordType: 'chat_transfer',
                    MessageType: 'text',
                    MessageTextInValue: true,
                    FileName: 'missing.txt',
                },
                value: '',
            },
        });
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.equal(body.restoredCount, 0);
        assert.equal(body.failedCount, 1);
        assert.match(body.errors[0].error, /non-empty string value/);
        assert.equal(values.has(key), false);
    });

    it('rejects file records whose metadata is missing or not a non-empty plain object', async () => {
        const invalidRecords = [
            { value: 'body' },
            { metadata: null, value: 'body' },
            { metadata: [], value: 'body' },
            { metadata: {}, value: 'body' },
        ];

        for (const [index, record] of invalidRecords.entries()) {
            const { env, values } = createFileRestoreEnv();
            const key = `invalid-${index}.jpg`;
            const response = await restoreFilesRequest(env, { [key]: record });
            const body = await response.json();

            assert.equal(response.status, 500);
            assert.equal(body.success, false);
            assert.equal(body.restoredCount, 0);
            assert.equal(body.failedCount, 1);
            assert.match(body.errors[0].error, /non-empty metadata object/);
            assert.equal(values.has(key), false);
        }
    });

    it('writes metadata-only files with an empty value instead of skipping the record', async () => {
        const { env, values } = createFileRestoreEnv();
        const key = 'metadata-only.jpg';
        const response = await restoreFilesRequest(env, {
            [key]: {
                metadata: {
                    FileName: 'metadata-only.jpg',
                    FileType: 'image/jpeg',
                    Directory: 'photos/',
                },
            },
        });
        const body = await response.json();

        assert.equal(response.status, 200);
        assert.equal(body.success, true);
        assert.equal(body.restoredCount, 1);
        assert.equal(values.get(key).value, '');
        assert.equal(values.get(key).metadata.FileName, 'metadata-only.jpg');
    });

    it('restores new value-backed text and still accepts legacy MessageText records', async () => {
        const { env, values } = createFileRestoreEnv();
        const newKey = '__chat_text__/new.txt';
        const legacyKey = '__chat_text__/legacy.txt';
        const response = await restoreFilesRequest(env, {
            [newKey]: {
                metadata: {
                    SourceApp: 'chat',
                    RecordType: 'chat_transfer',
                    MessageType: 'text',
                    MessageTextInValue: true,
                    FileName: 'new.txt',
                },
                value: 'new message body',
            },
            [legacyKey]: {
                metadata: {
                    SourceApp: 'chat',
                    RecordType: 'chat_transfer',
                    MessageType: 'text',
                    MessageText: 'legacy message body',
                    FileName: 'legacy.txt',
                },
            },
        });
        const body = await response.json();

        assert.equal(response.status, 200);
        assert.equal(body.success, true);
        assert.equal(body.restoredCount, 2);
        assert.equal(body.failedCount, 0);
        assert.equal(values.get(newKey).value, 'new message body');
        assert.equal(values.get(newKey).metadata.MessageTextInValue, true);
        assert.equal(values.get(legacyKey).value, '');
        assert.equal(values.get(legacyKey).metadata.MessageText, 'legacy message body');
    });
});

describe('restore chunk failure reporting', () => {
    it('rejects array data instead of treating it as a settings map', async () => {
        const response = await restoreRequest({ img_url: {
            async get() { return null; },
            async put() {},
            async delete() {},
            async list() { return { keys: [] }; },
        } }, []);
        const body = await response.json();

        assert.equal(response.status, 400);
        assert.equal(body.success, false);
    });

    it('reports partial restore failures with a client-visible failure status', async () => {
        const values = new Map();
        const env = { img_url: {
            async get(key) { return values.get(key) ?? null; },
            async put(key, value) {
                if (key === 'manage@bad') throw new Error('write failed');
                values.set(key, value);
            },
            async delete(key) { values.delete(key); },
            async list() { return { keys: [] }; },
        } };

        const response = await restoreRequest(env, {
            good: 'ok',
            bad: 'failed',
        });
        const body = await response.json();

        assert.equal(response.status, 207);
        assert.equal(body.success, false);
        assert.equal(body.restoredCount, 1);
        assert.equal(body.failedCount, 1);
        assert.match(body.error, /Failed to restore 1 record/);
        assert.deepEqual(body.errors, [{ key: 'bad', error: 'write failed' }]);
        assert.equal(values.get('manage@good'), 'ok');
        assert.equal(values.has('manage@bad'), false);
    });
});
