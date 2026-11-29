import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadExtractor() {
    const source = fs.readFileSync('chat.html', 'utf8');
    const start = source.indexOf('function extractFileIdFromUploadPayload(payload)');
    const end = source.indexOf('function showAuthPrompt()', start);
    assert.ok(start >= 0 && end > start, 'upload payload parser must remain extractable');

    const context = { URL };
    vm.runInNewContext(
        `${source.slice(start, end)}\nthis.extractFileIdFromUploadPayload = extractFileIdFromUploadPayload;`,
        context,
    );
    return context.extractFileIdFromUploadPayload;
}

describe('chat upload file id extraction', () => {
    it('keeps nested chat directories and decodes each path segment', () => {
        const extract = loadExtractor();
        const cases = [
            [
                'absolute URL with query and fragment',
                { src: 'https://img.example/file/__chat__/nested/name.jpg?download=1#preview' },
                '__chat__/nested/name.jpg',
            ],
            [
                'relative hostless path',
                { src: 'file/__chat__/nested/name.jpg' },
                '__chat__/nested/name.jpg',
            ],
            [
                'encoded spaces',
                { src: '/file/__chat__/nested/name%20(1).jpg' },
                '__chat__/nested/name (1).jpg',
            ],
            [
                'Unicode and literal plus',
                { src: 'https://img.example/file/__chat__/%E4%B8%AD%E6%96%87%20a+b.png' },
                '__chat__/中文 a+b.png',
            ],
            [
                'encoded URL delimiters in the filename',
                { src: '/file/__chat__/a%2Bb%23c%3F.png' },
                '__chat__/a+b#c?.png',
            ],
            [
                'legacy single-segment file id',
                { src: '/file/name.jpg' },
                'name.jpg',
            ],
            [
                'top-level array response',
                [{ src: '/file/__chat__/array.png' }],
                '__chat__/array.png',
            ],
            [
                'result array response',
                { result: [{ src: '/file/__chat__/result.png' }] },
                '__chat__/result.png',
            ],
            [
                'result object response',
                { result: { src: '/file/__chat__/object.png' } },
                '__chat__/object.png',
            ],
        ];

        for (const [name, payload, expected] of cases) {
            assert.equal(extract(payload), expected, name);
        }
    });

    it('does not throw on malformed escapes or missing file paths', () => {
        const extract = loadExtractor();

        assert.equal(extract({ src: '/file/__chat__/bad%ZZ.png' }), '__chat__/bad%ZZ.png');
        assert.equal(extract({ src: '/file/__chat__/bad%E0%A4%A.png' }), '__chat__/bad%E0%A4%A.png');
        assert.equal(extract({ src: 'https://img.example/other/name.jpg' }), '');
        assert.equal(extract([]), '');
        assert.equal(extract(null), '');
    });
});
