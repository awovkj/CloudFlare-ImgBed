import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync('js/video-subtitle.js', 'utf8');

function loadSubtitleTools() {
    const sandbox = { TextDecoder, console };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'js/video-subtitle.js' });
    return sandbox.VideoSubtitle;
}

describe('video page subtitle conversion', () => {
    const tools = loadSubtitleTools();

    it('converts SRT cues to WebVTT and keeps supported formatting', () => {
        const srt = [
            '1',
            '00:00:01,000 --> 00:00:03,500',
            '<font color="#ffcc00">你好</font>，<i>world</i>',
            '',
            '2',
            '00:00:04,000 --> 00:00:06,250',
            '第二行<br>换行',
            '',
        ].join('\r\n');

        const vtt = tools.convertToWebVtt(srt);
        assert.match(vtt, /^WEBVTT\n\n/);
        assert.match(vtt, /00:00:01\.000 --> 00:00:03\.500\n你好，<i>world<\/i>/);
        assert.match(vtt, /00:00:04\.000 --> 00:00:06\.250\n第二行\n换行/);
        assert.equal(vtt.includes('font'), false);
        assert.equal(vtt.includes('<br'), false);
        assert.equal(tools.detectFormat(srt), 'srt');
    });

    it('converts ASS dialogue lines and drops override blocks', () => {
        const ass = [
            '[Script Info]',
            'Title: test',
            '',
            '[V4+ Styles]',
            'Format: Name, Fontname, Fontsize',
            'Style: Default,Arial,20',
            '',
            '[Events]',
            'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
            'Dialogue: 0,0:00:01.00,0:00:04.50,Default,,0,0,0,,{\\an8}第一行\\N第二行',
            'Comment: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,ignored',
            '',
        ].join('\n');

        const vtt = tools.convertToWebVtt(ass);
        assert.match(vtt, /^WEBVTT\n\n/);
        assert.match(vtt, /00:00:01\.000 --> 00:00:04\.500\n第一行\n第二行/);
        assert.equal(vtt.includes('an8'), false);
        assert.equal(vtt.includes('ignored'), false);
        assert.equal(tools.detectFormat(ass), 'ass');
    });

    it('strips HTML tags from WebVTT while preserving cue settings', () => {
        const vtt = [
            'WEBVTT',
            '',
            'NOTE this is a comment --> not a cue',
            '',
            'STYLE',
            '::cue { color: red; }',
            '',
            'cue-1',
            '00:00:01.000 --> 00:00:02.000 align:center line:90%',
            '<font color="#ff0000">红色</font> &amp; <span>文字</span>',
            '',
            '00:00:03.000 --> 00:00:04.000',
            '<v Speaker>说话人</v> 2 &lt; 3',
            '',
        ].join('\n');

        const converted = tools.convertToWebVtt(vtt);
        assert.match(converted, /00:00:01\.000 --> 00:00:02\.000 align:center line:90%\n红色 &amp; 文字/);
        assert.match(converted, /00:00:03\.000 --> 00:00:04\.000\n说话人 2 &lt; 3/);
        assert.equal(converted.includes('<font'), false);
        assert.equal(converted.includes('<span'), false);
        assert.equal(converted.includes('color: red'), false);
        assert.equal(converted.includes('this is a comment'), false);
    });

    it('escapes plain text ampersands and angle brackets for WebVTT', () => {
        const cleaned = tools.sanitizeCueText('AT&T < 3 > 1 &lt;tag&gt;');
        assert.equal(cleaned, 'AT&amp;T &lt; 3 &gt; 1 &lt;tag&gt;');
        assert.equal(tools.sanitizeCueText('<b>粗体</b> <font face="x">普通</font>'), '<b>粗体</b> 普通');
    });

    it('supports VTT timestamps without an hours field and skips invalid cues', () => {
        const vtt = [
            'WEBVTT',
            '',
            '00:01.000 --> 00:02.500',
            '短时间格式',
            '',
            '00:00:05.000 --> 00:00:01.000',
            '结束早于开始，应该被丢弃',
            '',
        ].join('\n');
        const converted = tools.convertToWebVtt(vtt);
        assert.match(converted, /00:00:01\.000 --> 00:00:02\.500\n短时间格式/);
        assert.equal(converted.includes('结束早于开始'), false);
    });

    it('returns null for unknown or empty subtitle content', () => {
        assert.equal(tools.convertToWebVtt(''), null);
        assert.equal(tools.convertToWebVtt('just plain lyrics without timing'), null);
        assert.equal(tools.detectFormat('plain'), 'unknown');
    });

    it('decodes UTF-8 BOM, UTF-16 and GB18030 subtitle files', () => {
        const utf8 = new TextEncoder().encode('\uFEFFWEBVTT\n\n00:00:01.000 --> 00:00:02.000\n你好\n');
        assert.match(tools.decodeBytes(utf8), /^WEBVTT/);
        assert.match(tools.decodeBytes(utf8), /你好/);

        const utf16 = new Uint8Array([0xFF, 0xFE, 0x78, 0x00]);
        assert.equal(tools.decodeBytes(utf16), 'x');

        // “中文字幕” 的 GBK 编码
        const gbk = new Uint8Array([0xD6, 0xD0, 0xCE, 0xC4, 0xD7, 0xD6, 0xC4, 0xBB]);
        assert.equal(tools.decodeBytes(gbk), '中文字幕');
    });
});
