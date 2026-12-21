import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync('video.html', 'utf8');

describe('video page subtitle, codec and error wiring', () => {
    it('loads the subtitle converter before the inline player script', () => {
        const converterIndex = html.indexOf('<script src="/js/video-subtitle.js"></script>');
        const playerIndex = html.indexOf('<script>\n(function(){');
        assert.notEqual(converterIndex, -1);
        assert.notEqual(playerIndex, -1);
        assert.ok(converterIndex < playerIndex);
    });

    it('fetches subtitles as text and converts them to a sanitized WebVTT blob', () => {
        assert.match(html, /window\.VideoSubtitle\.decodeBytes\(buffer\)/);
        assert.match(html, /window\.VideoSubtitle\.convertToWebVtt\(text\)/);
        assert.match(html, /new Blob\(\[vtt\], \{ type: 'text\/vtt' \}\)/);
        assert.equal(html.includes("trackEl.src = track.subtitleUrl"), false);
        assert.match(html, /requestSubtitleTrack\(track\)/);
    });

    it('uses fileSizeBytes for the displayed video size', () => {
        assert.match(html, /fileSizeBytes: resolveFileSizeBytes\(source\)/);
        assert.match(html, /formatSize\(track\.fileSizeBytes\)/);
        assert.equal(html.includes('formatSize(track.fileSize)'), false);
    });

    it('offers an in-browser H.264 transcode action for unsupported codecs', () => {
        assert.match(html, /js\/vendor\/ffmpeg\/ffmpeg\.js/);
        assert.match(html, /action: 'transcode'/);
        assert.match(html, /'-c:v', 'libx264'/);
        assert.match(html, /'-c:a', 'aac'/);
        assert.match(html, /data-notice-action/);
        assert.equal(fs.existsSync('js/vendor/ffmpeg/ffmpeg.js'), true);
        assert.equal(fs.existsSync('js/vendor/ffmpeg/814.ffmpeg.js'), true);
    });

    it('shows the API failure detail and a retry action instead of a bare 服务不可用', () => {
        assert.match(html, /readErrorDetail\(r\)/);
        assert.match(html, /'服务不可用（HTTP ' \+ r\.status \+ '）'/);
        assert.match(html, /id = 'retryVideoListBtn'/);
        assert.match(html, /retry\.addEventListener\('click', loadVideoList\)/);
    });
});
