/**
 * 视频字幕转换与清洗（video.html 使用）
 *
 * 浏览器 <track> 只接受 WebVTT。视频列表接口会按 .vtt / .srt / .ass 的顺序
 * 匹配同名字幕，但旧实现把原文件直接交给 <track>：
 *   - .srt / .ass 不是 WebVTT，浏览器解析失败，字幕根本不显示；
 *   - .vtt 里常见的 <font color="..."> 等 HTML 标签不是 WebVTT cue 标签，
 *     会被原样显示成文字（"字幕带有 HTML 标签"）。
 *
 * 这里在浏览器端把三种常见字幕统一转换成干净的 WebVTT：
 *   - SRT 时间戳（逗号毫秒）→ WebVTT 时间戳（点号毫秒）；
 *   - ASS/SSA 的 Dialogue 行 → WebVTT cue，去掉 {\an8} 之类的特效块；
 *   - 去掉 <font>、<span>、<div> 等不受支持的 HTML 标签，保留 <i>/<b>/<u>
 *     这类 WebVTT 原生支持的样式标签；
 *   - 解码 &amp; 等实体后再按 WebVTT 规则转义，避免出现裸 < > &。
 *
 * 不依赖 DOM，可在浏览器和 Node 测试中直接调用。
 */
(function attachVideoSubtitle(global) {
    'use strict';

    var ALLOWED_CUE_TAGS = { i: true, b: true, u: true, ruby: true, rt: true };
    var NAMED_ENTITIES = {
        amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
        hellip: '\u2026', mdash: '\u2014', ndash: '\u2013',
        ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019',
    };

    function padNumber(value, width) {
        var text = String(value);
        while (text.length < width) text = '0' + text;
        return text;
    }

    function normalizeText(raw) {
        return String(raw == null ? '' : raw)
            .replace(/^\uFEFF/, '')
            .replace(/\r\n?/g, '\n')
            .replace(/\u0000/g, '');
    }

    function decodeEntities(text) {
        return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, function (all, body) {
            if (body.charAt(0) === '#') {
                var isHex = body.charAt(1).toLowerCase() === 'x';
                var code = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
                if (isFinite(code) && code > 0 && code <= 0x10FFFF) {
                    try {
                        return String.fromCodePoint(code);
                    } catch (e) {
                        return all;
                    }
                }
                return all;
            }
            var named = NAMED_ENTITIES[body.toLowerCase()];
            return named === undefined ? all : named;
        });
    }

    function escapeVttText(text) {
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    /**
     * 清洗一条字幕文本：去 HTML 标签 / ASS 特效块，保留 WebVTT 支持的
     * <i>/<b>/<u>/<ruby>/<rt>，并把文本部分正确转义。
     *
     * @param {string} raw
     * @returns {string}
     */
    function sanitizeCueText(raw) {
        var text = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n');
        // ASS/SSA 行内特效：{\an8}、{\pos(1,2)}、{\c&H...&} 等
        text = text.replace(/\{\\[^}]*\}/g, '');
        // ASS 硬换行与硬空格
        text = text.replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ');
        // HTML 换行与 SRT 内联时间标签（<00:00:01.000>）
        text = text.replace(/<br\s*\/?>/gi, '\n');
        text = text.replace(/<(?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{1,3}>/g, '');

        var out = [];
        var last = 0;
        var tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?\/?>/g;
        var match;
        while ((match = tagRe.exec(text))) {
            out.push(escapeVttText(decodeEntities(text.slice(last, match.index))));
            var closing = match[1] === '/';
            var name = match[2].toLowerCase();
            // 只保留 WebVTT cue 文本原生支持的简单样式标签；
            // <font> / <span> / <div> / <p> 等全部剥掉，只留下文字。
            if (ALLOWED_CUE_TAGS[name]) {
                out.push('<' + (closing ? '/' : '') + name + '>');
            }
            last = tagRe.lastIndex;
        }
        out.push(escapeVttText(decodeEntities(text.slice(last))));

        return out.join('')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    function fractionToMilliseconds(fraction) {
        if (!fraction) return 0;
        var digits = String(fraction).slice(0, 3);
        while (digits.length < 3) digits += '0';
        return parseInt(digits, 10) || 0;
    }

    function parseTimestamp(value, options) {
        var match = /^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})([.,])(\d{1,3})\s*$/.exec(String(value || ''));
        if (!match) return null;
        if (options && options.dotOnly && match[4] !== '.') return null;
        var hours = match[1] ? parseInt(match[1], 10) : 0;
        var minutes = parseInt(match[2], 10);
        var seconds = parseInt(match[3], 10);
        if (minutes > 59 || seconds > 59) return null;
        return ((hours * 60 + minutes) * 60 + seconds) * 1000 +
            fractionToMilliseconds(match[5]);
    }

    function formatVttTimestamp(ms) {
        var total = Math.max(0, Math.round(ms));
        var hours = Math.floor(total / 3600000);
        total -= hours * 3600000;
        var minutes = Math.floor(total / 60000);
        total -= minutes * 60000;
        var seconds = Math.floor(total / 1000);
        var millis = total - seconds * 1000;
        return padNumber(hours, 2) + ':' + padNumber(minutes, 2) + ':' +
            padNumber(seconds, 2) + '.' + padNumber(millis, 3);
    }

    function parseTimingLine(line, parser, vttSettings) {
        var arrow = line.indexOf('-->');
        if (arrow === -1) return null;
        var left = line.slice(0, arrow).trim();
        var right = line.slice(arrow + 3).trim();
        if (!left || !right) return null;
        var tokens = right.split(/\s+/);
        var start = parser(left);
        var end = parser(tokens.shift() || '');
        if (start === null || end === null) return null;

        var settings = '';
        if (vttSettings && tokens.length) {
            settings = tokens.filter(function (token) {
                // 只保留合法的 WebVTT cue 设置，避免把任意文本写进时间行。
                return /^(?:align|line|position|region|size|vertical|view|snapToLines|scroll):[^\s]+$/i.test(token);
            }).join(' ');
        }
        return { start: start, end: end, settings: settings };
    }

    function parseSrtTimestamp(value) {
        return parseTimestamp(value, { dotOnly: false });
    }

    function parseVttTimestamp(value) {
        return parseTimestamp(value, { dotOnly: true });
    }

    function parseAssTimestamp(value) {
        // ASS 时间戳通常以百分之一秒结尾（0:00:01.50），也兼容毫秒写法。
        return parseTimestamp(value, { dotOnly: false });
    }

    function findTimingIndex(lines) {
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].indexOf('-->') !== -1) return i;
        }
        return -1;
    }

    function parseSrtCues(text) {
        var blocks = text.split(/\n{2,}/);
        var cues = [];
        for (var i = 0; i < blocks.length; i++) {
            var lines = blocks[i].split('\n');
            var timingIndex = findTimingIndex(lines);
            if (timingIndex === -1) continue;
            var timing = parseTimingLine(lines[timingIndex], parseSrtTimestamp, false);
            if (!timing) continue;
            var cueText = sanitizeCueText(lines.slice(timingIndex + 1).join('\n'));
            if (!cueText) continue;
            cues.push({ start: timing.start, end: timing.end, settings: '', text: cueText });
        }
        return cues;
    }

    function parseVttCues(text) {
        // 去掉 WEBVTT 头（可能带说明文字），剩余部分按空行分块。
        var body = text.replace(/^\s*WEBVTT(?:[^\n]*)\n?/, '');
        var blocks = body.split(/\n{2,}/);
        var cues = [];
        for (var i = 0; i < blocks.length; i++) {
            var lines = blocks[i].split('\n');
            var first = lines[0].trim();
            if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(first)) continue;
            var timingIndex = findTimingIndex(lines);
            if (timingIndex === -1) continue;
            var timing = parseTimingLine(lines[timingIndex], parseVttTimestamp, true);
            if (!timing) continue;
            var cueText = sanitizeCueText(lines.slice(timingIndex + 1).join('\n'));
            if (!cueText) continue;
            cues.push({
                start: timing.start,
                end: timing.end,
                settings: timing.settings,
                text: cueText,
            });
        }
        return cues;
    }

    function splitLimited(text, separator, count) {
        var parts = [];
        var start = 0;
        for (var i = 0; i < count - 1; i++) {
            var index = text.indexOf(separator, start);
            if (index === -1) break;
            parts.push(text.slice(start, index));
            start = index + separator.length;
        }
        parts.push(text.slice(start));
        return parts;
    }

    function parseAssCues(text) {
        var lines = text.split('\n');
        var inEvents = false;
        var fields = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        var cues = [];

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].replace(/\r$/, '').trim();
            if (!line) continue;
            if (/^\[.*\]$/.test(line)) {
                inEvents = /^\[events\]$/i.test(line);
                continue;
            }
            if (!inEvents) continue;

            if (/^format\s*:/i.test(line)) {
                fields = line.slice(line.indexOf(':') + 1).split(',').map(function (value) {
                    return value.trim().toLowerCase();
                });
                continue;
            }
            if (!/^dialogue\s*:/i.test(line)) continue;
            if (fields.length < 2) continue;

            var body = line.slice(line.indexOf(':') + 1).replace(/^\s+/, '');
            var parts = splitLimited(body, ',', fields.length);
            var values = {};
            for (var f = 0; f < fields.length; f++) {
                values[fields[f]] = parts[f] || '';
            }

            var start = parseAssTimestamp(values.start);
            var end = parseAssTimestamp(values.end);
            if (start === null || end === null) continue;

            var cueText = sanitizeCueText(values.text || '');
            if (!cueText) continue;
            cues.push({ start: start, end: end, settings: '', text: cueText });
        }
        return cues;
    }

    function detectFormat(text) {
        if (/^\s*WEBVTT(?:[ \t\n]|$)/.test(text)) return 'vtt';
        if (/^\s*\[(?:Script Info|Events|V4\+? Styles?)\]/im.test(text) || /^\s*Dialogue\s*:/m.test(text)) {
            return 'ass';
        }
        if (text.indexOf('-->') !== -1) return 'srt';
        return 'unknown';
    }

    function buildWebVtt(cues) {
        cues.sort(function (a, b) {
            return a.start - b.start || a.end - b.end;
        });
        var lines = ['WEBVTT', ''];
        var count = 0;
        for (var i = 0; i < cues.length; i++) {
            var cue = cues[i];
            if (!isFinite(cue.start) || !isFinite(cue.end) || cue.end <= cue.start) continue;
            lines.push(
                formatVttTimestamp(cue.start) + ' --> ' + formatVttTimestamp(cue.end) +
                (cue.settings ? ' ' + cue.settings : '')
            );
            lines.push(cue.text);
            lines.push('');
            count++;
        }
        return count > 0 ? lines.join('\n') : null;
    }

    /**
     * 把 .vtt / .srt / .ass 文本统一转换成浏览器可用的 WebVTT。
     *
     * @param {string} raw
     * @returns {string|null} WebVTT 文本；无法识别或没有有效字幕时返回 null
     */
    function convertToWebVtt(raw) {
        var text = normalizeText(raw);
        if (!text.trim()) return null;
        var format = detectFormat(text);
        var cues;
        if (format === 'vtt') cues = parseVttCues(text);
        else if (format === 'srt') cues = parseSrtCues(text);
        else if (format === 'ass') cues = parseAssCues(text);
        else return null;
        return buildWebVtt(cues);
    }

    /**
     * 把字幕文件的字节解码成文本。优先按 UTF-8 严格解码，失败后依次尝试
     * GB18030 / Big5（中文 SRT 常见编码），最后退回宽松的 UTF-8。
     *
     * @param {ArrayBuffer|Uint8Array} input
     * @returns {string}
     */
    function decodeBytes(input) {
        if (typeof input === 'string') return input;
        var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        if (!bytes.length) return '';
        if (bytes.length >= 2) {
            if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
                return new TextDecoder('utf-16le').decode(bytes);
            }
            if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
                return new TextDecoder('utf-16be').decode(bytes);
            }
        }
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (e) {
            // 继续尝试常见中文编码
        }
        var encodings = ['gb18030', 'big5'];
        for (var i = 0; i < encodings.length; i++) {
            try {
                var decoded = new TextDecoder(encodings[i], { fatal: true }).decode(bytes);
                if (decoded) return decoded;
            } catch (e) {
                // 尝试下一种编码
            }
        }
        return new TextDecoder('utf-8').decode(bytes);
    }

    global.VideoSubtitle = {
        convertToWebVtt: convertToWebVtt,
        sanitizeCueText: sanitizeCueText,
        decodeBytes: decodeBytes,
        detectFormat: detectFormat,
        formatVttTimestamp: formatVttTimestamp,
    };
})(typeof window !== 'undefined' ? window : globalThis);
