# CloudFlare ImgBed

[English](README_en.md) | [在线文档](https://cfbed.sanyue.de) | [演示站点](https://cfbed.1314883.xyz/)

基于 Cloudflare Workers 的开源文件托管服务，支持 Telegram、Discord、Cloudflare R2、S3、Hugging Face 和 WebDAV，提供上传、管理、目录浏览、鉴权、临时链接、随机图、音乐、视频与聊天页面。

![界面预览](img/海报.png)

## 开发与部署

```bash
npm ci
npm start
```

常用命令：

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行测试与 Worker 路由一致性检查 |
| `npm run typecheck` | 检查索引变更、分片合并状态、上传策略及共享安全模块的类型契约 |
| `npm run build:worker` | 执行 Workers 部署预检 |
| `npm run worker:dev` | 启动本地开发服务，默认端口 `8788` |
| `npm run worker:deploy` | 部署生产环境 |
| `npm run worker:deploy:dev` | 部署 `dev` 环境 |
| `npm run worker:secret -- <NAME>` | 写入 Worker 密钥 |

Worker 入口、静态资源和绑定配置位于 [`wrangler.toml`](wrangler.toml)。首次部署前请确认 KV、R2、D1 与 Durable Object 配置符合实际使用场景。

完整部署说明、功能文档、更新日志与常见问题请查看[在线文档](https://cfbed.sanyue.de)。

## 项目结构

```text
functions/   Pages Functions 风格的业务处理器
src/         Worker 入口、路由适配与 Durable Object
js/ css/     前端构建产物与增强脚本
scripts/     部署资源准备与前端补丁脚本
database/    D1 初始化与迁移脚本
test/        自动化测试
```

前端源码位于 [MarSeventh/Sanyue-ImgHub](https://github.com/MarSeventh/Sanyue-ImgHub)。

## 文档预览与安全升级

当前技术栈为原生 JavaScript Workers、Pages Functions 兼容路由、Vue 3 / Element Plus 编译前端、KV / 可选 D1、R2 等多存储通道，以及上传协调 Durable Objects；不是 Hono 或完整 TypeScript 项目。

- PDF 使用原生 iframe，后端支持流式 Range、HEAD、ETag / If-Range / 304 / 412 / 416；文件读取不经过上传 DO。
- DOCX 与 Excel 在浏览器本地按需解析，私密文件不自动外发。PPT / 旧 DOC 仅在明确授权且可匿名访问后使用微软查看器；私密旧格式需下载或另部署可信转换服务。
- 已修复 Referer 伪授权、临时链接长期缓存、XML / XSLT 同源脚本、SSRF 地址绕过，以及分片大小与会话绑定缺陷。
- 删除逻辑已合并：远端失败保留元数据，Discord 分片支持幂等重试，WebDAV / 目录删除不会误报完成。上传清理只使用服务端会话分片数，并防止清理与 DO 合并竞态。
- HF 大文件直传先完成分片再提交引用，完成目标绑定服务端签发会话；异常保留恢复收据，不盲重发。提交只携带分片结果，不再回传或打印大量签名 URL。
- 应用层不限制上传文件大小、扩展名或 MIME 类型，旧 `UPLOAD_MAX_*` / `UPLOAD_ALLOWED_*` 配置不再生效。Cloudflare 与存储通道自身的限制仍适用；分片的 `fileSize` / `chunkSize` 用于完整性校验，不是文件大小配额。部署后强制刷新旧浏览器缓存。
- 配置示例见 `.dev.vars.example`。生产必须设置强管理员凭据；`FETCH_ALLOWED_HOSTS` 为空时 URL 抓取代理关闭。精确 CORS 白名单不代替鉴权。
- Chat 登录改用 HttpOnly 会话；上传密码不再写入页面或下载地址。使用过旧版 Chat 的部署请按[升级与历史记录清理说明](docs/maintenance-upgrade.md)轮换 Telegram 凭据、清理旧记录，并核对 WebDAV 配置。

完整审计、修复原理、配置迁移、Git 历史检查与验证结果见 [审计报告](docs/audit-upgrade-2026-10.md)。免费额度架构与边界见 [优化方案](docs/OPTIMIZATION-FREE-TIER-2026-11.md)，代码落地、迁移和自动化证据见 [实施与验证记录](docs/FREE-TIER-IMPLEMENTATION-2026-11.md)。默认 Office 本地预览限制为 15 MiB，Excel 展示最多 300 行 / 50 列；复杂排版与图表可能降级。

上述解析保护不限制文件上传。远程 URL 导入代理仍保留 25 MiB / 10 秒保护；External 重定向渠道的文档目前需使用新窗口打开，不能直接在应用内 fetch 预览。DOCX 最终 DOM 渲染的超时提示也不是可抢占 CPU 的硬限。

完整测试、增量类型检查和 Worker 部署预检均通过。HF 提交 / 完成分片的控制 JSON 预算为 2 MiB，初始化为 64 KiB；这些预算不是上传文件配额。未部署生产，也未改写 Git 历史。

冗余清理尚未执行，以下删除项等待确认；编译哈希文件和部署补丁脚本都有真实运行引用，不能直接删除。

| 文件路径 | 处理建议 |
| --- | --- |
| `functions/dav/_middleware.js` | 确认仅支持 Workers 后删除旧 Pages 包装 |
| `functions/file/_middleware.js` | 同上，Worker 已有独立方法 / CORS 链 |
| `functions/random/_middleware.js` | 同上 |
| `functions/temp/_middleware.js` | 同上，保留临时链接业务处理器 |
| `functions/upload/_middleware.js` | 同上，Worker / DO 已处理预检 |
| `functions/music/_middleware.js` | 同上，原包装为 no-op |
| `functions/utils/deleteFile.js` 与 `functions/api/manage/delete/[[path]].js` | 已合并共享实现并补远端失败回归测试；保留工具与路由兼容入口，不删除文件 |
| `functions/file/fileTools.js`、`functions/upload/chunkProtocol.js`、`functions/upload/chunkUpload.js`、`functions/utils/auth/tokenValidator.js` | 保留文件；其中 6 个无调用导出函数列入待确认清理，函数名和证据见审计报告 |
| `js/*.hash.js`、`css/*.hash.css`、`scripts/patch-*.mjs`、`test/`、数据库 SQL | 保留，含动态加载 / 构建 / 回归 / D1 实际引用 |
| `img/海报.png` | 保留 README 引用，仅排除静态部署，已执行 |
| `.github/workflows/sync-release.yml` | 无上游发布同步需求时可确认删除 |
| `.github/workflows/sync.yml` | 确认后禁用或改为人工 PR 同步，避免定时同步与定制代码冲突 |

当前没有误跟踪的构建 / 常见密钥文件，因此无需 `git rm --cached`。未删除项目文件、改写 Git 历史或部署线上；上线应清理旧边缘缓存，受限文件避免绕过 Worker 的 Cache Everything 规则。

## 免费额度索引与冷存储部署

可以保留旧数据，后续上传使用更优的 D1 索引。推荐使用**混合模式**：原 KV 索引
和文件留在原处，新上传写入独立 `img_index`，列表、筛选、目录和容量统计合并两部分。
主元数据默认继续使用 `img_url` KV，原可选主 `img_d1` 模式仍兼容；文件正文沿用
原来的 R2、Telegram、S3 等渠道。详细边界见 [不迁移部署说明](docs/HYBRID-INDEX-2026-11.md)。

1. 创建独立空索引库，例如 `npx wrangler d1 create cfbed-index --location=apac`。
   将实际 `database_id` 填入 `wrangler.toml` 的 `img_index` 配置，并继续绑定原来的
   `img_url` namespace 和 `img_r2` bucket，填写原 namespace ID 和 bucket 名；
   原主 `img_d1` 绑定同样保留。`keep_vars` 保留明文变量，不代替资源绑定配置。
2. 初始化主 schema，此时仍为 `full / ready=0`：

   ```powershell
   npx wrangler d1 execute cfbed-index --remote --file=./database/index.sql
   ```

3. **先部署支持混合读取的新 Worker**。KV 查询仍可用，新的索引写入有 journal：

   ```powershell
   npm run worker:deploy
   ```

4. 确认新 Worker 生效后，最后对空库启用混合模式，整个过程不导入旧 KV 数据：

   ```powershell
   npx wrangler d1 execute cfbed-index --remote --file=./database/index-hybrid.sql
   ```

5. 检查状态，预期 `ready=1 / schema_version=2 / enabled=1`，再查看旧文件和一次新上传：

   ```powershell
   npx wrangler d1 execute cfbed-index --remote --command="SELECT s.ready, s.schema_version, h.enabled, h.activated_at FROM index_state s LEFT JOIN index_hybrid_state h ON h.id = s.id WHERE s.id = 'file_index';"
   ```

启用 SQL 首次只接受 `enabled=0 / ready=0` 的新建空索引；已启用且 `ready=1` 的
混合库可以幂等执行，继续检查 schema、迁移和重建状态，暂停库不会自动重新发布。
SQL 不会查询 KV。必须按“主 schema → 新 Worker → 混合启用 SQL”的顺序执行。
旧 Worker 看到 ready 的空 D1 可能漏显示旧文件。本次修改没有执行这些远端命令。

旧文件被改名、移动或修改标签时，只为对应文件写 D1 覆盖。删除和移动的源 ID
保留持久 tombstone，避免旧 KV 快照复活。D1 或旧侧读取失败时，不把仅含旧数据
的清单当作完整成功。启用后需保留索引绑定和支持混合模式的代码。

`*/10 * * * *` 触发器每天计划执行 144 次，Cloudflare 使用 UTC。每次处理有界
pending，整点扫描历史 journal，每小时 `:10` 在索引维护之后执行可选冷归档。
混合模式跳过 KV → D1 全量 metadata 对账，不会随着 Cron 运行逐页导入旧文件。
索引写入与 receipt 在事务内检查 ready、schema 和模式；历史超大日志按父子凭据
确定性拆批，每轮最多 5 个写 batch。

| 管理入口 | 混合模式行为 |
| --- | --- |
| `action=merge-operations` / `action=delete-operations` | 补写或清理已确认的操作日志，保留未提交的 journal |
| `action=rebuild-status` | 查看持久模式及重建状态 |
| `POST /api/manage/quota` | 重算两侧容量，不启动旧数据全量重建 |
| `action=rebuild` / `action=rebuild-kv` | 返回 409，禁止全量扫描、导入或重写旧基线 |
| `scripts/migrate-index-to-d1.mjs` | 拒绝对混合库执行完整导入 |

若另行选择**完整 D1 模式**，应在独立库上按 [实施记录](docs/FREE-TIER-IMPLEMENTATION-2026-11.md#6-初始化迁移暂停与回滚)
执行有界 CLI 导入，省略混合启用 SQL。完整模式保留 SQL 专用随机/媒体查询、整点
双向对账和可续跑管理重建。5 万文件初次导入基础估算约 350,515 行写，默认每轮
最多 10,000 个文件，需跨免费额度日安排；该文件上限不是账号每日预算保护。
本次按用户要求保留旧数据，不执行完整迁移。

管理列表默认 50 行、最大 200 行，超过时带 `countLimited=true`；`count=-1`
只有同时传 `sum=true` 才表示总数查询。每页仍需补读主 metadata 以保留渠道字段。
混合模式的新 D1 侧普通页面只取候选范围，旧侧仍有全基线读取、筛选和内存成本。
随机、媒体、目录树、索引信息和标签兼容回退可能读取完整合并清单；不迁移不能
同时消除旧数据的大索引 CPU 压力。

目录管理和 WebDAV 已补分页枚举，大目录 MOVE、浏览、递归删除和聊天完整历史
仍有线性 IO 和响应成本。聊天清空先排空旧 journal，再读取合并历史；索引不完整
时保留数据。主 metadata 原生 KV 每批最多 100 个 key，按每个 key 计费；主 D1
使用 native batch，并按 key 保留批量删除的真实提交结果。

聊天清空、重建和 Cron 等维护流程在单次调用中让 `img_index` / `img_d1` 共用
最多 45 次 D1 API 查询，给免费平台的
50 次限制留出余量；每条 SQL 最多 100 个绑定值，项目每个 batch 最多 100 条
statement。批量调用减少内部请求次数，D1 行读写及聚合触发器仍另外核算。

匿名完整正文和独立 metadata 可进入缓存。正文默认上限 20 MiB、硬顶 32 MiB；
分片、Range、validator、临时链接及不适合共享的请求沿用原读取路径。缓存命中
通常省 KV/R2/Telegram 源读，`/file/*` 仍进入 Worker 并计请求。配置、索引和
公开列表固定 TTL 为 60 秒，文件变更会清理相关缓存。

冷归档默认关闭，需配置 Telegram 渠道并设置 `ARCHIVE_COLD_FILES=true`。
默认 `ARCHIVE_DELETE_R2=false` 保留 R2 恢复副本，不释放容量。候选为“90 天或
更旧 OR 至少 20 MiB”，按 16 MiB 分片、D1 检查点续传和验证；超过默认 2 GiB
不归档。每轮默认最多 32 MiB / 32 个文件，另受共享 D1 余额及最多 40 次 Telegram
发送、重试和验证请求限制。

混合模式只归档 D1 覆盖的新文件或被修改的旧文件，R2 容量报告为 partial；不能
据此判断整个桶的容量，不启用仅因超过目标而选择年轻文件的分支。R2 免费存储
按账号月度平均 10 GB-month 核算，8 GiB 只是完整模式的归档目标。Telegram
分片读取仍经 Worker 代理，不进入普通正文缓存，也没有无限可靠存储承诺。

完整本地验证见 [实施记录](docs/FREE-TIER-IMPLEMENTATION-2026-11.md#7-本地验证证据)。
50,000 文件 CPU、上传/列表 P50 和 24 小时免费额度仍需线上验收；当前在线索引
写放大也未达到原“500 上传 D1 行写 < 3,000”目标，不能把功能落地当作数值达标。

## License

[MIT](LICENSE)

## 维护与验证

要求 Node.js 22.12.0 或更高版本。`npm test` 不需要启动本地服务或预先构建静态资源；
`npm run ci-test` 为其兼容别名。CI 同时在 Linux 和 Windows 上运行检查。

`node scripts/copy-assets.mjs` 会重新生成 `.wrangler-assets/`，不复制隐藏文件、
本地密钥、source map、预压缩文件和文档截图，并清除已失效的嵌套构建产物。
请勿在该生成目录中存放手工维护的文件。构建不会复制符号链接，遇到带链接的目标目录会报错。
更新上游前端构建产物时仍需保留并执行现有前端补丁脚本。
