import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadEscapers() {
    const source = fs.readFileSync('chat.html', 'utf8');
    const start = source.indexOf('function escHtml(str)');
    const end = source.indexOf('async function copyMessageText', start);
    assert.ok(start >= 0 && end > start, 'chat escape helpers must remain extractable');

    const context = {};
    vm.runInNewContext(
        `${source.slice(start, end)}\nthis.escHtml = escHtml; this.escAttr = escAttr;`,
        context,
    );
    return context;
}

describe('chat page stored message escaping', () => {
    it('escapes quotes and metacharacters for double-quoted attributes', () => {
        const { escAttr, escHtml } = loadEscapers();

        assert.equal(escAttr('" onclick="alert(1)'), '&quot; onclick=&quot;alert(1)');
        assert.equal(escAttr("' onmouseover='alert(1)"), '&#39; onmouseover=&#39;alert(1)');
        assert.equal(escAttr('` onfocus=`alert(1)'), '&#96; onfocus=&#96;alert(1)');
        assert.equal(escAttr('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
        assert.equal(escAttr('a&b'), 'a&amp;b');
        assert.equal(escHtml('<b>"text"</b>'), '&lt;b&gt;"text"&lt;/b&gt;');
    });

    it('uses attribute escaping at every persisted message attribute sink', () => {
        const source = fs.readFileSync('chat.html', 'utf8');
        for (const sink of [
            'data-text="\' + escAttr(item.text',
            'data-local-id="\' + escAttr(item.localId',
            'data-url="\' + escAttr(fileUrl',
            'data-filename="\' + escAttr(fileName',
            'href="\' + escAttr(fileUrl',
            '<option value="\' + escAttr(channel.name',
        ]) {
            assert.ok(source.includes(sink), `missing safe attribute encoding: ${sink}`);
        }
    });
});