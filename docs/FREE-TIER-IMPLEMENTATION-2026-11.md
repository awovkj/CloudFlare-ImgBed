# 免费额度优化实施与验证记录

校对日期：2026-11-21。对应方案：[OPTIMIZATION-FREE-TIER-2026-11.md](OPTIMIZATION-FREE-TIER-2026-11.md)。

原项目没有完全落实方案中的专用 D1 索引、SQL 分页、定时维护、缓存与冷归档。本次已补齐这些能力，并修复索引写入和维护中的一致性缺口。按用户要求，默认部署采用**旧数据保留原处、新上传使用 D1 的混合模式**；不执行旧数据整库迁移。完整模式仍作为可选方案保留。50,000 文件的 CPU、生产 P50 和连续 24 小时额度验收仍需上线测量。

不迁移的实际部署步骤和限制见 [混合索引说明](HYBRID-INDEX-2026-11.md)。下文的全量导入、双向 metadata 对账、完整管理重建和 KV 整库回滚均限定在完整 D1 模式。

范围为索引、性能、存储、迁移和相关数据一致性。没有改造鉴权、限速、CORS、Cookie、安全规则、上传 Durable Object 协调或前端框架。本次没有部署、执行远端迁移或提交 Git。

## 1. 与原方案的符合性

| 方案要求 | 当前结果 | 主要实现位置 |
| --- | --- | --- |
| Phase 0：清理无效缓存与重复配置读取 | 已修正真实路由；配置按 binding 缓存 60 秒、并发去重、写入失效 | [purgeCache.js](../functions/utils/purgeCache.js)、[settingsCache.js](../functions/utils/settingsCache.js) |
| Phase 1：独立 D1 瘦索引 | `img_index` 独立于主元数据库；schema version 2，ready/模式门控、聚合表和查询索引已实现 | [index.sql](../database/index.sql)、[indexSql.js](../functions/utils/indexSql.js) |
| 旧数据保留、新上传 D1 | 混合模式保留旧 KV 基线，D1 覆盖去重；持久 tombstone 防删除/移动复活 | [index-hybrid.sql](../database/index-hybrid.sql)、[indexMode.js](../functions/utils/indexMode.js)、[indexHybridQuery.js](../functions/utils/indexHybridQuery.js) |
| SQL 分页、筛选、目录树与统计 | 完整模式全 SQL；混合模式新侧分页、旧侧筛选后合并，渠道容量和统计覆盖两侧 | [indexQuery.js](../functions/utils/indexQuery.js)、[manage/list.js](../functions/api/manage/list.js)、[manage/stats.js](../functions/api/manage/stats.js) |
| 上传不在响应前增加索引 IO | 保持原有异步收尾；普通 ready 写入提交 D1，暂停或失败写不可变 journal | [upload/index.js](../functions/upload/index.js)、[indexManager.js](../functions/utils/indexManager.js)、[indexPending.js](../functions/utils/indexPending.js) |
| 随机图、音乐与视频兼容 | 完整模式专用 SQL；混合模式走统一合并读取，完整 playlist 等仍有全清单成本 | [random/index.js](../functions/random/index.js)、[mediaIndexQuery.js](../functions/utils/mediaIndexQuery.js) |
| 迁移、定时合并与数据对账 | 每 10 分钟有界重放；混合跳过整库对账/重建，完整模式保留 checkpoint 迁移、重建和双向对账 | [迁移脚本](../scripts/migrate-index-to-d1.mjs)、[indexWorkerRebuild.js](../functions/utils/indexWorkerRebuild.js)、[scheduledMaintenance.js](../functions/utils/scheduledMaintenance.js) |
| Free 单次 D1 调用预算 | 多轮清空、重建和 Cron 按同一调用累计最多 45 次 API 查询；两个 D1 binding 共用计数 | [d1QueryBudget.js](../functions/utils/d1QueryBudget.js) |
| Phase 2：减少纯 KV 索引写放大 | 64 个固定 bucket，只重写脏桶，metadata 最后提交；旧版本延迟清理 | [indexManager.js](../functions/utils/indexManager.js) |
| Phase 3：文件读取缓存 | 匿名完整正文和独立元数据缓存；列表固定 TTL；缺少 Cache API 时兼容 | [fileCache.js](../functions/utils/fileCache.js)、[listCache.js](../functions/utils/listCache.js)、[metadataView.js](../functions/utils/metadata/metadataView.js) |
| Phase 4：R2 → Telegram 冷归档 | 默认关闭；有界传输、16 MiB 分片、D1 检查点、验证后切换 metadata；源删除另设开关 | [archiveColdFiles.js](../functions/utils/archiveColdFiles.js)、[telegramAPI.js](../functions/utils/telegramAPI.js) |
| D1 不可用时兼容 KV | 纯 KV / 完整模式保留回退；混合暂停或读取失败会报错，避免把旧侧当成全部结果 | [indexManager.js](../functions/utils/indexManager.js)、[manage/list.js](../functions/api/manage/list.js) |
| 原方案中的具体性能与额度数字 | 待生产验收；原“500 上传 D1 写入 < 3,000 行”静态估算已超出 | 本文第 8 节及原方案第 9–10 节 |

## 2. 数据与一致性

默认主数据仍保存在 `img_url` KV，原可选 `img_d1` 元数据模式保持兼容；专用 `img_index` 只保存列表、筛选和统计所需字段。不能把绑定 `img_index` 当成完成主数据迁移。本次命令行迁移脚本面向 KV 来源，默认读取 `img_url`。

混合模式不导入原 KV 索引和正文。旧 KV 索引 bucket 作为可缓存的只读基线，后续新文件的瘦索引写 D1；主 metadata 仍写 `img_url`，原可选主 `img_d1` 继续兼容。旧文件被修改时只写本次索引覆盖。合并读取按 ID 去重，删除和移动的源 ID 保存持久 tombstone，覆盖识别不受当前标签/渠道等业务过滤限制。新侧普通分页只取候选范围，完整配额和统计使用旧侧存活项加 D1 小聚合；旧侧的加载、过滤和覆盖识别成本仍保留。

历史 `move` / `batch_move` 缺少 metadata 时，只有 D1 目标已经存在才屏蔽旧源。SQL 删除与 tombstone、读取时的 pending overlay 使用同一条件；目标缺失时旧源仍可见，不提交 receipt，日志继续保留。重新添加同一 ID 会清除原 tombstone，后续删除再生成标记。

正常 ready 上传通过原来的 `waitUntil(endUpload(...))` 更新索引，响应前没有新增 D1 索引 IO。管理端改名、移动、标签和元数据等操作则在返回成功前等待索引提交或 journal 持久化。已有 Telegram 非分片异步审查重写 metadata 时，索引使用最后一次成功保存的 metadata，避免保存失败却发布未落盘的状态。

每个操作有独立、不可变的 `manage@index@operation_<id>` 日志。在线 DML 与 operation receipt 在同一 D1 batch 事务内检查 `ready=1`、schema version、持久模式和既有 receipt；batch 后还确认 receipt 已提交。暂停时未提交操作保留 journal，避免只有凭据却没有文件变更。本实现按展开后的 prepared statement 数拆分，每批最多 100 条，这是项目预算，不是平台 batch 硬上限。

历史超大 `batch_add/remove/move` journal 确定性拆成子操作，原 journal 的父 receipt 同样覆盖全部子操作；实际子 DML 在事务内也检查父 receipt。每轮重放最多 5 个写 batch，剩余 part 保留并续跑；统计大 batch 时不提前为全部历史文件生成 SQL。候选 receipt 通过批量 SELECT 读取，5,001 个 ID 的回归只产生 1 次 D1 API batch 调用。

单轮限制之外，聊天清空、管理索引重建与 Cron 还通过 `d1QueryBudget.js` 累计同一次调用的全部 D1 API 查询，项目上限为 45 次，为入口配置等留出 5 次余量。`img_index` 与可选主元数据 `img_d1` 共用计数；`prepare/bind` 不收费，每次 `first/all/run` 计一次，整个 `batch` 只计一次。新请求或 Cron 使用新预算，不会把上一次余量永久保存在 isolate。

receipt 防止旧日志重放撤销后续删除或移动。全量重建保留 receipt，并保持聚合版本单调递增，避免旧的计数缓存再次匹配。历史扫描完整、无 deferred part 且无读取或清理失败时，才允许清理超过 31 天的 receipt。

需要实际删除远端对象的渠道使用以下顺序。正常 Telegram 文件删除路径仍不删除消息；上传失败恢复可以在已知 `message_id` 时调用 `deleteMessage`：

```text
远端对象处理成功
→ 等待 D1 删除或 remove journal 持久化
→ 删除主 metadata
→ 清理文件与列表缓存
```

远端处理或索引持久化失败时保留 metadata 以供重试。主存储、D1、R2 和 Telegram 之间仍没有跨服务事务；管理请求失败时源数据可能已经改变，重试 rename/move 前应确认当前文件 ID。已持久化并可定位的操作可通过重试或对账收敛；Telegram 已接收但没有返回或持久化引用的副本，仍可能成为无法自动追踪的孤儿。

普通 Telegram 初始 metadata 最多尝试 3 次，永久失败后尝试清理已知消息。大文件最终 metadata 同样最多尝试 3 次；全部并发上传结算后按接收顺序逆序清理，每片最多 2 次、整批最多 8 次删除调用。已删除消息视为清理完成，失败和未尝试项明确保留；没有 `message_id` 或超过清理预算的副本可能遗留。开启既有非分片审查时，正常成功路径提交两次 metadata，故障预算最多按初始 3 次加审查 1 次尝试核算。

## 3. 查询、缓存与兼容边界

普通总数、目录和容量统计使用聚合表。高级组合筛选、`COUNT(*)`、`DISTINCT`、标签 JSON、子串搜索和深 `OFFSET` 仍可能扫描匹配范围；重复计数按 binding 与聚合版本缓存最多 60 秒。长目录、搜索和标签条件避免使用超长 LIKE/GLOB pattern。FileSize 原值按 MiB 换算，数据库同时保存 `size_bytes` 和兼容的 `file_size_mb`。

混合文件的时间相同时按 SQLite UTF-8 BINARY 顺序合并，目录和标签前缀按 Unicode 字符计算，避免中文和 emoji 跨页或子目录漏项。筛选及媒体 COUNT 缓存使用实际 D1 binding 作为 key，不会因每个请求的预算 proxy 改变而失效；聚合 revision 变化后重新计数。管理统计的 30 秒响应缓存也按实际 binding 复用。

管理列表默认 50 行、最多 200 行，超额请求返回 `countLimited=true`。`count=-1&sum=true` 只查总数，其他负数管理列表请求收口到上限。当前页需要补读完整主 metadata：默认最多读取 50 个 KV key，一天浏览 5,000 行约产生 5,000 次 key 读取费用。目录批量移动和删除先按页收齐 ID，再开始变更，避免边改边翻页遗漏。

管理和 WebDAV 目录浏览/MOVE/递归删除虽已补分页枚举，仍需逐文件 rename/delete、线性目录收集和响应空间；数万文件不能保证在一个请求内完成。

随机图最多 8 次均匀 rowid 点查，稀疏时使用 COUNT + 随机 OFFSET，并返回 `no-store`。音乐伴随文件按当前页的精确、忽略大小写 ID 分批查询，每批最多 100 个绑定值；`lower(id)` 表达式索引支持这一路径。视频未传分页参数时仍保留完整 playlist。

标签 KV 回退先读取完整索引，再采样最多 1,000 个文件；`sampled` / `hasMore` 表示结果覆盖范围，采样数不是 IO 上限。聊天和自定义配置由 SQL 选择 ID，再批量补读主 metadata，保持 SQL 顺序和渠道专用字段。原生 KV 每批最多 100 个 key，可选主 D1 将查询合并为 native batch；旧 KV 兼容适配器最多 10 个并发逐条读取。请求完整历史或完整清单仍有线性读取、响应和内存成本。

聊天清空先排空旧 journal，再读取并提交删除，通过 receipt 阻止延迟 add 复活记录。20 轮是额外上限，每次刷新前还检查累计预算并为读取、删除历史留出余量；余额不足时先保留历史并返回需要新请求继续排空的错误。绑定的专用 D1 未 ready 或 SQL 查询失败时，清空会报错，保留 metadata、远端对象和 journal，避免用陈旧 KV 快照虚报清空成功。主 D1 的聊天文本按最多 100 个绑定值批量删除，每个 native batch 最多 100 条 SQL；结果按 key 记录，后续 batch 失败不会把此前已提交的删除虚报为失败。3,000 文件 journal 的回归验证了多次清空请求续跑，最终才删除历史。

清空在修改数据前固定历史和残留 key 候选，并批量复核 metadata。未入索引但仍有有效聊天 metadata 的记录会保留，响应报告 `retainedIds` / `retainedCount`，避免误删尚未完成索引写入的新消息；没有有效聊天 metadata 的遗留 key 才可清理。候选读取或复核失败时，先中止本次清空。读取快照之后新增的记录可能继续保留，清空不承诺跨服务阻止并发发送。

正文默认只缓存长度已知、最多 20 MiB 的匿名完整 GET，配置硬上限 32 MiB；metadata 独立缓存 60 秒。分片、Range、条件请求、临时链接、Cookie、Authorization 和未知查询参数走原读取路径。正文预览和下载共用缓存，返回时恢复 disposition。文件删除、移动、重命名和更新清理正文、metadata、当前目录及祖先目录的列表缓存。

配置、索引与列表缓存采用固定 TTL，命中不会延期；即时失效主要作用于当前 isolate / 节点，跨实例旧值由 TTL 收敛。Cache API 命中通常仍执行 Worker，省 KV/R2/Telegram 源读不等于省 Worker 请求。直接由 Static Assets 提供的请求按 Cloudflare 规则免费且不限请求。

## 4. Cron 与双向对账

生产与 dev 均配置唯一 `*/10 * * * *` 触发器，入口导出 `scheduled`。Cron 使用 UTC：

混合模式仅运行有界 journal 重放，整点可扫描历史操作；跳过下面的 metadata 两阶段对账和全量管理重建，避免后台逐页导入旧文件。混合暂停时保留 journal，不回退重写旧 KV 索引桶。以下全 metadata 修复策略描述完整模式。

- 每天计划 144 次 Worker 调用，每次处理有界 pending，D1 重放最多 5 个写 batch。
- 24 个整点实例额外扫描历史 journal，并推进双向对账；有未完成管理重建时优先推进重建，期间保留 journal，暂停普通合并和对账。
- 24 个每小时 `:10` 实例先完成索引维护，再执行可选冷归档，两者共用本次 45 次 D1 API 预算。顺序执行避免发送预检后的查询余量被另一个任务消耗。

D1 对账先按 KV cursor 补缺失行并更新陈旧列，KV 阶段完成后再按 D1 ID cursor 检查多余行。默认每阶段每次最多 1 页、每页最多 1,000 条；50,000 文件完整扫查约需 100 页，通常跨约 4 天的整点调用。两阶段全部完成后才按默认 24 小时间隔开始新一轮，不会每 24 小时强制丢弃未完成进度。

每页读取来源前取得 `index_mutation_state` 版本，实际 upsert/delete 在 SQL 内同时检查该版本和 ready。在线操作、暂停或发布使旧页面失效并保留游标重试，防止扫描撤销较新的新增、删除或重建。修复自身的写入和 receipt 清理不推进操作版本。

检查 D1 多余行按每批最多 100 个 key 原生读取 metadata，1,000 行通常只产生 10 次 KV 内部调用，计费仍按 1,000 个 key。大响应会拆成更小批次，旧适配器兼容最多 10 个并发的逐条读取。可选主元数据 D1 也使用批量查询；已有索引行的查询合并为 batch。变更候选仍保留确认读及有界重试，这些读取、checkpoint 和历史 journal 扫描都需要计入预算。

## 5. 冷归档配置与恢复

配置样例见 [.dev.vars.example](../.dev.vars.example)。归档需 ready 的 `img_index`、`img_r2` 和已有 Telegram 上传渠道。`ARCHIVE_TELEGRAM_CHANNEL` 可指定渠道名，留空选择首个配置完整的 Telegram 渠道。

混合模式只选择 D1 覆盖的新文件或被修改的旧文件，原旧 R2 文件不做全量扫描。R2 容量报告为 partial，因此禁用仅因超过目标而选择更年轻文件的分支；年龄/大小达到条件的 D1 候选仍可处理。

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `ARCHIVE_COLD_FILES` | `false` | 启用每小时 `:10` 的归档任务 |
| `ARCHIVE_DELETE_R2` | `false` | 是否删除 R2 源对象；默认保留恢复副本 |
| `ARCHIVE_FILE_AGE_DAYS` / `ARCHIVE_COLD_FILE_MB` | `90` / `20` | 年龄或大小达到任一条件成为候选，按最旧优先 |
| `ARCHIVE_R2_TARGET_GB` | `8` | 仅完整模式启用源删除且高于目标时，可继续选择更年轻的文件 |
| `ARCHIVE_MAX_RUN_MB` / `ARCHIVE_MAX_FILES` | `32` / `32` | 单轮传输 MiB 和文件数预算 |
| `ARCHIVE_MAX_FILE_MB` | `2048` | 超过默认 2 GiB 的文件继续留在 R2 |
| `ARCHIVE_TELEGRAM_MIN_INTERVAL_MS` / `ARCHIVE_TELEGRAM_MAX_ATTEMPTS` | `1100` / `2` | 发送间隔和单次任务的重试次数 |
| `DISABLE_FILE_CACHE` / `FILE_CACHE_MAX_BYTES` | `false` / `20971520` | 文件缓存开关和默认 20 MiB 正文上限 |

每片最多 16 MiB。发送成功后先将未验证引用保存到 D1，再执行 Telegram 验证并保存 verified 状态；恢复优先验证已有引用，不因验证断点重发同一片。全部片完成后先切换主 metadata，再通过带 ready 门控的操作更新索引，最后完成账本。源删除失败保留可重试状态。

字节数与文件数都是上限，实际单轮处理量还受共享 D1 查询余额限制。每次发送前确保两次分片检查点、完整发布、可选主 D1 metadata 写入、可选源删除账目以及最后统计都能执行；不足时先停止并保留现有状态。Telegram 发送、重试及 `getFile` 共用最多 40 次请求预算，缓存命中的路径检查也保守占一个预算单位。响应报告实际预算消耗与 `D1_QUERY_BUDGET` / `TELEGRAM_REQUEST_BUDGET` 停止原因；源清理也有累计预算保护。

Telegram Bot API 的 `getFile` 下载上限约 20 MB，16 MiB 分片保留余量。`/file` 获取并缓存 bot/file 路径 1 小时后代理正文，不返回 Telegram 302；分片正文不进入普通 Cache API，重复读取仍访问 Telegram。Telegram 还有发送速率、接口和可用性限制，不提供无限可靠存储承诺。

默认保留 R2 不会释放容量，也不会向 8 GiB 收敛。显式启用源删除后的理论传输上限为 32 MiB × 24 ≈ 768 MiB/天，实际还受文件数、速率、重试和执行时限影响。关闭归档只停止新增搬迁，已切换的文件仍依赖 Telegram，metadata 不会自动切回保留的 R2 对象。

## 6. 初始化、迁移、暂停与回滚

以下是上线操作说明，本次未执行这些远端命令。更完整的入口说明见 [README](../README.md#免费额度索引与冷存储部署)。

本项目推荐不迁移的混合模式：创建独立空 D1 → 执行 `database/index.sql` → **先部署支持混合模式的新 Worker** → 执行 `database/index-hybrid.sql`。最后一步不查询 KV，首次仅在空库、兼容 schema、`enabled=0 / ready=0` 且无活跃迁移/重建时发布 `enabled=1 / ready=1`；幂等重跑仅适用于已启用且 ready 的混合库，不自动重新发布暂停库。旧文件立即由 KV 基线提供，新上传和单独修改的瘦索引写 D1。完整命令见 [混合启用顺序](HYBRID-INDEX-2026-11.md#3-启用顺序)。

混合模式拒绝 `action=rebuild` / `action=rebuild-kv`（409）、Worker 全量重建和 CLI 完整导入。持续保留原 `img_url` namespace、使用中的原 `img_r2` bucket 和新增 `img_index`；原来使用主 `img_d1` 时也保留其绑定。直接移除 `img_index` 或回到不认识混合模式的旧 Worker 会漏新侧或使旧记录复活。当前不提供自动整库转换/回滚，另行切换需要经过验证的完整流程。

下面的初始化后**完整导入**、重建和回滚流程仅供另行选择完整 D1 模式使用；采用混合模式时不执行迁移脚本，不手工切换 ready 或清库：

1. 创建独立索引库，填写返回的实际 `database_id`，确认生产绑定名为 `img_index`：

   ```powershell
   npx wrangler d1 create cfbed-index --location=apac
   npx wrangler d1 execute cfbed-index --remote --file=./database/index.sql
   ```

2. 先部署可以处理 journal、receipt 和 ready 的新 Worker，确认 Cron 与绑定生效。新库仍为 `ready=0`，查询继续使用 KV：

   ```powershell
   npm run worker:deploy
   ```

3. 安排维护窗口、降低并发写入，查看账号剩余额度后运行迁移：

   ```powershell
   node scripts/migrate-index-to-d1.mjs --remote --max-files-per-run 10000
   ```

脚本在读取来源前设置 `ready=0`。以当前 KV metadata 清单确定文件存在性，旧 bucket 只补兼容字段；已经 receipted 的旧日志不会从目标库或旧快照恢复成文件。按 durable checkpoint 导入，再补新增、更新陈旧列、删除多余行，最后在同一 SQL 文件中发布聚合、receipt、checkpoint 和 `ready=1`。

单次默认最多变更 10,000 个文件，初始导入与最终对账共享上限；`0` 表示不限。中断、失败或上限暂停保留 `ready=0` 和 checkpoint，重跑同一命令续跑。已完成迁移再次运行会跳过初始导入，只对当前差异做有界对账；这也会暂时关闭 SQL 读取，应安排维护窗口。不要手工提前设置 `ready=1`。

隔离本地命令如下，不访问远端；可以传 `--config`、`--env`、`--database`、`--kv-binding` 和 `--persist-to` 选择来源及目标：

```powershell
node scripts/migrate-index-to-d1.mjs --local --database cfbed-index-dev --env dev --persist-to ./data
```

当前 schema 下，50,000 文件典型初次 bulk import 的启发式基础估算约 **350,515 D1 行写**，包含文件表、主键、5 个显式索引、checkpoint 和典型聚合重建；不含 schema 升级、receipt、额外对账、失败重试及账号其他活动。ready=0 期间增量聚合触发器暂停，索引维护仍计行写。

免费 100,000 行/天意味着至少跨 4 个额度日；默认 10,000 文件/轮通常至少需要 5 次初始导入调用，差异对账可能增加调用。单轮文件上限不是账号每日预算保护，不能在同一额度日无限重跑。`--remote` 从本地电脑发起仍消耗远端额度，脚本输出 Wrangler 的实际 `rows_written`；额度在 UTC 00:00，即上海时间 08:00 重置。

KV 清单最终一致，offset 按当前排序续跑；最终对账弥补排序变化，最后快照后新增的 journal 由 Cron 补入。迁移期间 KV 回退仍有原来的全索引 CPU 压力，迁移后应核对 ready、聚合总数、管理筛选和 Cron 结果。

纯 KV v3 使用唯一 bucket 版本，metadata 最后提交，同一 isolate 合并串行。旧桶至少等待 5 分钟，每轮清理最多 16 个，退役账本最多 512 个引用，删除前复核最新 metadata。KV 没有 CAS 或多 key 事务，跨 isolate 仍有最后写入覆盖窗口，也不能保证永久追踪所有孤立旧版本。

D1 ready 后停止逐次同步 KV bucket。默认管理重建也只重建 D1，不更新 KV 快照；永久撤掉 `img_index` 前，需要使用下面的 KV 专用入口。

管理重建由 [indexWorkerRebuild.js](../functions/utils/indexWorkerRebuild.js) 持久化 `index_worker_rebuild_state`，按 `clear → import → publish → complete` 续跑，兼容主 KV 和主 D1 metadata。首次重建会为既有 schema version 2 创建该可选状态表，启动前先检查主 schema。每调用最多 5 页、每页最多 90 个旧行或来源 key，页数据与游标在同一 native batch 提交；事务内按 job ID、版本、阶段和 ready 检查，失败或过期页面不会覆盖已推进的游标。最后聚合、`ready=1` 和 complete checkpoint 原子发布，保留旧 receipt 和单调聚合版本。

已有管理入口增加以下 action，沿用当前管理访问方式：

| 路径 | 行为 |
| --- | --- |
| `/api/manage/list?action=rebuild` | 异步启动新 D1 重建，已有任务则推进同一 checkpoint；完成后再次调用会启动新任务 |
| `/api/manage/list?action=rebuild-status` | 读取持久状态，包含 `job_id`、`phase`、游标、计数和时间；尚无任务时为 null |
| `/api/manage/list?action=rebuild-kv` | 从当前主 metadata 完整重建 KV fallback，绑定的 D1 保持 paused；有活跃 D1 重建时拒绝执行 |

重建调度响应只表示任务已安排，进度以状态入口及后台日志为准。未完成的 D1 任务由每个整点继续最多 5 页，其他十分钟 tick 保留 journal；显式合并和 journal 清理也会保留该任务期间的日志。CLI 迁移 checkpoint 与 Worker 重建 checkpoint 相互独立，不能同时启动两种流程。

完整替换发布前一直保持 `ready=0`。期间 SQL 查询回退到可能陈旧的 KV 快照，聊天清空被拒绝；应安排低写入量的维护窗口。默认整点吞吐上限为 450 个来源 key 或旧行，阶段切换、异常和预算会减少实际数量。50,000 旧行清除再导入 50,000 来源，按页数估算约 224 个整点调用、9 天量级；简单导入约 7 行基础写/文件，450 × 24 × 7 约 75,600 行/天，尚未计入删除、其他业务和额外写入。每次 45 次 API 上限和 5 页上限均不能保护账号每日额度；反复手动推进前需要核对剩余额度。

已完整发布后的 journal 排空遇到查询预算不足、读取失败或清理失败，会保留已发布索引并返回 `pendingDrainDeferred=true`、`pendingDrainComplete=false`，错误另报 `pendingDrainError`，后续正常 Cron 继续按 receipt 重试。全部排空时为 `pendingDrainComplete=true`。发布前失败仍保留 paused checkpoint，以相同任务继续。

永久移除绑定前，先运行 `rebuild-kv`，从当前主 metadata 完整重建并验证 KV，再移除绑定。纯 KV / KV 专用重建仍需全量扫描、排序和写桶，没有可续跑 checkpoint；主 D1 来源的大规模 KV 重建还可能耗尽本次 D1 预算。50,000 文件的生产回退演练本次未执行，应先在隔离数据上验证并安排维护窗口。

## 7. 本地验证证据

| 检查 | 结果 |
| --- | --- |
| `npm test -- --reporter dot` | **787 passing**；包含 60/60 Worker 路由核对与现有增量 typecheck |
| 最后一轮混合工作流、查询与存储定向回归（3 个测试文件） | **39 个用例通过**，均包含在最终全量测试中 |
| `npm run build:worker` | 生产 dry-run 通过；绑定 `img_index (cfbed-index)` |
| `npm exec -- wrangler deploy --env dev --dry-run --outdir .wrangler-worker-build/dev` | dev dry-run 通过；绑定 `img_index (cfbed-index-dev)` |
| 两种环境的打包结果 | Wrangler 4.155.0；1806.83 KiB，gzip 344.40 KiB |
| Miniflare/workerd 原生混合索引 smoke | **91/91 PASS**；900 条混合读取使用 7/45 次 D1 查询，运行前后相关源码/schema 哈希一致 |
| 另选完整模式的原生 D1 smoke | 两个 binding 的语句执行、batch 解包、共享预算及新请求重置通过；520 文件重建续跑、分批删除失败后的真实提交状态均通过 |
| `git diff --check`、UTF-8 和本地文档链接检查 | 无空白错误；新增与修改文本的严格 UTF-8 解码、本地文档文件链接检查通过 |

typecheck 覆盖仓库现有 `tsconfig.audit.json` 定义的类型契约，不代表整个 JavaScript 项目完成严格类型迁移。生产 dry-run 有未显式指定环境的 Wrangler 提醒，构建成功；两次 dry-run 均未部署。

聊天清空/重建中的 3,000 journal 与 50,000 文件回归累计模拟多次请求，分别设置 10 秒和 60 秒的本地用例超时；文件规模、事务验证和逐调用 45 次预算断言保留。这些用例证明状态机能够完成，不以本地累计 wall time 代替 Worker 的单次 CPU 验收。

新增及扩展的自动化主要覆盖：

- SQL 分页/筛选、超长条件、随机 MIME 与稀疏选择、音乐伴随文件和视频兼容。
- 不可变 journal、receipt 原子提交、ready 检查后暂停、保留旧 receipt 的重建及单调缓存版本。
- 50,000 文件管理重建跨请求和整点维护续跑，同一 job 的进度、失败 batch 回滚、并发过期页面拒绝、显式 KV 回退及不兼容 schema 启动拒绝。
- 历史超大 batch 拆分、父子凭据、晚到父凭据的事务保护、5 组写入预算及多轮续跑；模拟 D1 Free 50 次 API 调用限制和 1,000 行 KV 批量读取。
- 同一调用内多轮清空/重建累计计数；完整重建保持 ready 后由 Cron 续跑；32 个小文件跨调用归档、5 个索引写 batch 后共享剩余额度、主 D1 metadata 的精确发布预算和 Telegram 重试请求上限。
- 对账读取旧来源后并发新增/删除，以及无操作的暂停和发布，使旧修复失效。
- Telegram metadata 重写成功/失败与索引一致；管理双路径筛选、分页和读取失败。
- 聊天清空前排空旧 journal、WebDAV 大目录分页，以及 Telegram 普通/大文件 metadata 重试、逆序清理、已删除消息与不完整清理报告。
- 清空遇到未 ready / 瞬态 SQL 失败时拒绝陈旧 KV 快照；候选 metadata 读取失败时无删除；并发写入、listing 与读取暂时不一致及清空快照范围；10,001 key 批量删除的逐批提交结果。
- 归档分片引用先落盘、验证断点恢复、索引失败恢复及 R2 源删除重试。
- 混合旧、新记录跨页排序、覆盖后的标签/渠道筛选、Unicode 目录与标签前缀、跨预算 scope 的计数缓存复用和写入失效。
- 缺 metadata 的单条/批量历史移动失败后旧源仍可见，目标恢复后重放写 tombstone；暂停期间目录、自定义配置和容量入口不返回空结果成功。

证据入口：[hybrid-index-workflows.test.js](../test/hybrid-index-workflows.test.js)、[hybrid-index-query.test.js](../test/hybrid-index-query.test.js)、[hybrid-storage.test.js](../test/hybrid-storage.test.js)、[hybrid-consumers.test.js](../test/hybrid-consumers.test.js)、[d1-query-budget.test.js](../test/d1-query-budget.test.js)、[index-query.test.js](../test/index-query.test.js)、[index-pending.test.js](../test/index-pending.test.js)、[bulk-metadata.test.js](../test/bulk-metadata.test.js)、[migrate-index-source.test.js](../test/migrate-index-source.test.js)、[manage-free-tier.test.js](../test/manage-free-tier.test.js)、[storage-tier-archive.test.js](../test/storage-tier-archive.test.js)、[chat-clear-workflow.test.js](../test/chat-clear-workflow.test.js)、[telegram-large-upload-recovery.test.js](../test/telegram-large-upload-recovery.test.js)、[upload-metadata-persistence.test.js](../test/upload-metadata-persistence.test.js)、[cache-helpers.test.js](../test/cache-helpers.test.js)、[scheduled-maintenance.test.js](../test/scheduled-maintenance.test.js)。

最终混合 smoke 使用临时本地 KV 和 D1：空新库显示旧文件，新上传不改变旧 KV 索引 metadata/bucket，旧文件移动写入 D1 目标与源 tombstone，旧 add replay 不复活后续删除；缺 metadata 且目标缺失的移动保留 journal 和旧源，不产生虚构目标。真实 SQLite 拒绝非空 full 库的混合启用并保留原行和未发布状态；第 46 次 D1 查询在执行前被拒绝。Unicode 相同时间的 ID 顺序及 emoji 目录的两侧记录也纳入检查。最终日志为本机 `.wrangler/tmp/hybrid-native-smoke-final.log`，冻结源码哈希为 `.wrangler/tmp/hybrid-native-smoke-final.hashes.txt`；全量测试和两环境构建日志分别为 `.wrangler/hybrid-final-test.log`、`.wrangler/hybrid-final-build-production.log`、`.wrangler/hybrid-final-build-dev.log`。这些忽略目录下的日志不随仓库提交。

另为可选完整模式在隔离 Wrangler local 数据上完成 3 文件迁移 smoke：每轮 2 文件时首次在 `2/3` 暂停并保持 ready=0；同命令续跑发布 ready=1；修改 metadata 和注入多余 D1 行后重跑，陈旧名称/标签更新、多余行删除、总数恢复为 3；再跑保持 3 行和聚合一致。完成态加小上限跳过初始 import 的行为另有 SQLite 自动化覆盖。该检查不属于混合启用步骤，也未迁移项目原有数据。

使用项目现有 Miniflare 5.20261023.2-beta 和 esbuild，另在原生 workerd 的 `img_index` / `img_d1` 上实际执行 `first/all/run/batch`。两个 binding 共享 7 次测试预算；第 8 次在执行前被拒绝、目标行数仍为 0，新 Worker 请求获得独立预算并成功写入。该检查仅使用临时本地数据。

另用两个独立原生 D1 binding 验证管理重建任务：520 条主 metadata 和 7 条旧索引，首次调用保持 `ready=0 / phase=import`，同一 job 已导入 270 条，使用 23/45 次查询；第二次调用续跑并原子发布，使用 17/45 次查询。最终 `ready=1 / phase=complete`、520 行、旧行 0，job ID 和开始时间保持一致。该检查验证原生分页、guard SQL、checkpoint 和发布事务，未访问生产数据。

原生 D1 批量删除另验证了三批路径：第 1 批提交，第 2 批被 fixture trigger 拒绝并整体回滚，第 3 批未执行。已删除 key 返回 success=true，回滚及未尝试 key 都返回 success=false 和同一真实 D1 错误，保留对应源行。该结果与 10,001 key 的 SQLite 定向回归一致。

这些结果证明本地状态机和构建可协作，不证明生产额度、延迟、真实并发或 Telegram 实际吞吐。

## 8. 额度结论与线上待验收

官方免费额度按账号总活动核算：Workers 每天 100,000 次执行、CPU 10 ms/次；KV 每天 100,000 读、写/删/list 各 1,000；D1 每天 5M 行读、100K 行写；R2 Standard 为每月 10 GB-month，原有 SQLite DO 还有独立请求、活动时长和 SQL 用量。引用与完整口径见 [方案第 2 节](OPTIMIZATION-FREE-TIER-2026-11.md#2-免费额度与计费口径)。

D1 免费单库最多 500 MB，单次 Worker 最多 50 个 D1 API 查询，每条 SQL 最多 100 个绑定参数；`db.batch()` 整体计 1 个查询。本次修复单轮大 journal、多轮排空及小文件归档的静态超限路径，上述维护工作按调用累计最多 45 次，归档外部请求另限 40 次。Worker 免费单次内部服务调用最多 1,000 次，KV 原生 bulk 的 100 个 key 计 1 次内部调用；大响应拆批、管理全量读取及逐文件操作仍需单独核算 KV / R2 IO 与 CPU。限制来源：[D1](https://developers.cloudflare.com/d1/platform/limits/)、[Workers](https://developers.cloudflare.com/workers/platform/limits/)、[KV 读取](https://developers.cloudflare.com/kv/api/read-key-value-pairs/)。

本项目 100 条 statement 的批次预算不等于 100 行写。当前表、索引、6 类聚合、state、receipt 及操作版本有写放大：简单在线插入的启发式估算约 17 行写/文件，500 上传约 8,500 行写，已经高于原 `<3,000` 目标；实际值以 D1 `rows_written` 为准。批量初次导入暂停增量触发器，与在线写入不是同一预算。

“800–950 上传/天”只保留为稳定 D1 下的容量目标，需要扣除 metadata 重写、配置、归档、checkpoint、故障 journal、重试和账号其他活动。默认保留 R2 的归档不能实现空间回收。以下生产指标尚未验收：

混合模式避免旧索引写放大和全量导入/对账支出，但旧侧的读取、解析、筛选及 D1 覆盖查询成本继续存在。它不承诺不迁移的同时获得完整 SQL 全库性能，也不自动修复绕过上传/管理流程的手工 metadata 变更或遗失的操作日志。

- 5,000 / 50,000 文件下普通请求与 Cron 的 CPU、内存和读取规模。
- 改造前后上传 P50 是否在 ±50 ms 内，后台列表 P50 是否低于 800 ms。
- 连续 24 小时至少 500 上传 + 5,000 行浏览的 KV 写/list、D1 读写、Worker / DO 用量。
- 启用归档后的真实 Telegram 分片恢复、吞吐和源删除效果。
- 另行选择完整 D1 模式时，暂停 D1、完整重建 KV 后永久移除索引绑定的生产回退演练；混合模式不支持直接撤掉绑定。

原性能和额度目标仍保留在方案中，不能用架构已经实现、本地测试通过或缓存命中代替这些测量。
