import assert from 'node:assert/strict';

import {
    fetchDirectoryContents,
    WEBDAV_LIST_PAGE_SIZE,
} from '../functions/dav/[[path]].js';

function jsonResponse(value, status = 200) {
    return new Response(JSON.stringify(value), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

describe('WebDAV management-list pagination', () => {
    it('fetches every 200-row page instead of relying on the capped count=-1 request', async () => {
        const calls = [];
        const firstPage = Array.from(
            { length: WEBDAV_LIST_PAGE_SIZE },
            (_, index) => ({ name: `photos/file-${index}.jpg`, metadata: {} }),
        );
        const secondPage = [{ name: 'photos/file-200.jpg', metadata: {} }];

        const contents = await fetchDirectoryContents(
            'photos/',
            {},
            new Request('https://img.example/dav/photos/'),
            {
                async getHeaders() {
                    return new Headers({ Authorization: 'Bearer internal' });
                },
                async fetch(url, init) {
                    calls.push({
                        url: new URL(url),
                        authorization: new Headers(init.headers).get('Authorization'),
                    });
                    return calls.length === 1
                        ? jsonResponse({
                            files: firstPage,
                            directories: ['photos/albums', 'photos/nested'],
                            returnedCount: firstPage.length,
                        })
                        : jsonResponse({
                            files: secondPage,
                            directories: ['photos/nested', 'photos/more'],
                            returnedCount: secondPage.length,
                        });
                },
            },
        );

        assert.equal(calls.length, 2);
        assert.equal(calls[0].url.searchParams.get('count'), '200');
        assert.equal(calls[0].url.searchParams.get('start'), '0');
        assert.equal(calls[1].url.searchParams.get('count'), '200');
        assert.equal(calls[1].url.searchParams.get('start'), '200');
        assert.equal(calls[0].url.searchParams.get('dir'), 'photos/');
        assert.equal(calls[0].authorization, 'Bearer internal');
        assert.equal(contents.files.length, WEBDAV_LIST_PAGE_SIZE + 1);
        assert.deepEqual(contents.directories, [
            'photos/albums',
            'photos/nested',
            'photos/more',
        ]);
        assert.equal(contents.files.at(-1).name, 'photos/file-200.jpg');
    });

    it('stops after a partial page and preserves the previous error contract', async () => {
        let calls = 0;
        const partial = await fetchDirectoryContents(
            '',
            {},
            new Request('https://img.example/dav/'),
            {
                async getHeaders() {
                    return {};
                },
                async fetch() {
                    calls += 1;
                    return jsonResponse({
                        files: [{ name: 'only.jpg', metadata: {} }],
                        directories: [],
                        returnedCount: 1,
                    });
                },
            },
        );
        assert.equal(calls, 1);
        assert.equal(partial.files.length, 1);

        await assert.rejects(
            fetchDirectoryContents(
                '',
                {},
                new Request('https://img.example/dav/'),
                {
                    async getHeaders() {
                        return {};
                    },
                    async fetch() {
                        return new Response('upstream unavailable', { status: 503 });
                    },
                },
            ),
            /Status 503/,
        );
    });

    it('uses totalCount to avoid requesting an empty page at an exact boundary', async () => {
        const calls = [];
        const files = Array.from(
            { length: WEBDAV_LIST_PAGE_SIZE },
            (_, index) => ({ name: `photos/file-${index}.jpg`, metadata: {} }),
        );

        const contents = await fetchDirectoryContents(
            'photos/',
            {},
            new Request('https://img.example/dav/photos/'),
            {
                async getHeaders() {
                    return {};
                },
                async fetch(url) {
                    calls.push(new URL(url));
                    return jsonResponse({
                        files,
                        directories: [],
                        totalCount: files.length,
                        returnedCount: files.length,
                    });
                },
            },
        );

        assert.equal(calls.length, 1);
        assert.equal(contents.files.length, WEBDAV_LIST_PAGE_SIZE);
    });

    it('rejects a repeated full page instead of looping forever', async () => {
        const repeated = Array.from(
            { length: WEBDAV_LIST_PAGE_SIZE },
            (_, index) => ({ name: `photos/file-${index}.jpg`, metadata: {} }),
        );

        await assert.rejects(
            fetchDirectoryContents(
                'photos/',
                {},
                new Request('https://img.example/dav/photos/'),
                {
                    async getHeaders() {
                        return {};
                    },
                    async fetch() {
                        return jsonResponse({
                            files: repeated,
                            directories: [],
                            returnedCount: repeated.length,
                        });
                    },
                },
            ),
            /made no progress/,
        );
    });
});
