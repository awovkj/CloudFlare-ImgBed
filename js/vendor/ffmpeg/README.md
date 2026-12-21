# ffmpeg.wasm 浏览器端转码组件

视频页面的 HEVC/H.265 等浏览器不支持的编码，可以在浏览器里用 ffmpeg.wasm
转成 H.264 MP4 后播放。这里只放很小的 UMD 加载器（不会随页面自动下载），
真正的 ffmpeg 内核（约 30MB 的 wasm）在用户点击「在浏览器中转码播放」时
才从 CDN 按需下载。

- `ffmpeg.js`：`@ffmpeg/ffmpeg@0.12.15` 的 UMD 入口（MIT）
- `814.ffmpeg.js`：同一个包里的 worker chunk（由 `ffmpeg.js` 按相对路径加载）

来源：<https://www.npmjs.com/package/@ffmpeg/ffmpeg/v/0.12.15>

内核来自 `@ffmpeg/core@0.12.10`（MIT），页面会依次尝试 unpkg 与 jsDelivr：

- `https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js`
- `https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm`
- `https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js`
- `https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm`
