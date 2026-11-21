# 免费额度下的优化升级方案与落地核对

原方案日期：2026-11-20；代码与额度口径校对：2026-11-21。
范围：Cloudflare Workers 免费计划的索引、读取、迁移和存储优化。本次不做安全整改。
目标仍是：**上传速度不退化、索引规模提升一个数量级、免费额度可长期支撑。**

实际修改、测试证据及部署步骤见 [实施与验证记录](FREE-TIER-IMPLEMENTATION-2026-11.md)。下文区分架构已经实现的能力和需要线上验收的数值，不能把目标当成实测结果。

按本项目当前部署选择，**旧数据不整库迁移，后续上传使用 D1 瘦索引**。推荐的混合模式与启用顺序见 [旧 KV + 新 D1 部署说明](HYBRID-INDEX-2026-11.md)。下文的完整导入、双向对账和全量重建只适用于另行选择的完整 D1 模式；混合模式明确禁止这些整库操作。

## 1. 目标与约束

| 项目 | 原目标 | 当前实现与验收边界 |
| --- | --- | --- |
| 成本 | 全部运行在 Workers / KV / D1 / R2 / DO 免费额度内 | 按账号总用量核算，迁移、Cron、DO 和失败重试也占额度；尚无生产 24 小时用量记录 |
| 上传 | 响应路径不新增索引 IO；P50 与原版持平（±50 ms） | 索引仍在原来的 `waitUntil(endUpload(...))` 链路；延迟目标待实测 |
| 索引规模 | 约 5,000 → 50,000+ 文件 | D1 分页和聚合已实现；混合模式保留旧侧线性读取/筛选成本，50,000 文件 CPU、存储和额度需线上验收 |
| 后台列表 | P50 < 800 ms，避免随文件总数线性劣化 | 普通页面只返回当前页；高级筛选、深 OFFSET 和元数据补齐仍有成本 |
| 存储 | R2 作为免费额度内的热层，Telegram 冷层 | 10 GB-month 是 R2 Standard 的账号共享月度平均免费存储额度，不是固定容量承诺；Telegram 也不提供本项目所需的无限可靠存储承诺 |
| 兼容 | D1 未绑定时回退 KV | 纯 KV / 完整模式保留回退；已启用的混合模式须完整合并两侧，暂停或读取失败会报错；永久撤掉绑定另需完整回退流程 |

Workers 免费请求上限是每天 100,000 次 **Worker 执行**。直接由 Workers Static Assets 提供的静态资源免费且不限请求；本项目 `/upload`、`/file`、`/api` 等路径配置了 `run_worker_first`，应计入执行预算。Cache API 命中通常仍发生在 Worker 内，省源数据读取不等于省 Worker 请求。

## 2. 免费额度与计费口径

2026-11-21 对照 Cloudflare 官方定价页核对：

| 资源 | 免费额度 | 核算要点 |
| --- | --- | --- |
| Workers | 100,000 次/天；CPU 10 ms/次 | I/O 等待不等于 CPU；JSON 解析、筛选、序列化和 Cron 仍需测 CPU |
| KV | 读 100,000；写 / 删 / list 各 1,000 次/天；存储 1 GB | 读写按 key 计；把调用合并成批量 API 不会免除每个 key 的成本 |
| D1 | 读 5,000,000 行、写 100,000 行/天；总存储 5 GB；10 个库，单库最多 500 MB | SQL 扫描量、索引维护、触发器、receipt、DDL 都可能计量；单次 Worker 最多 50 个 D1 API 查询，batch 算 1 个 |
| R2 Standard | 10 GB-month 存储、1M Class A、10M Class B/月；出网免费 | 月度平均存储额度，不是 10 GB 的硬容量上限；Infrequent Access 不适用同一免费规则 |
| SQLite Durable Objects | 请求 100,000 次、13,000 GB-s/天；SQL 读 5M、写 100K 行/天；总存储 5 GB | 原有上传 DO 保留；DO 请求、活动时长和存储另需预算，不能理解为绕过所有执行限制 |

每日免费额度在 UTC 00:00 重置，即上海时间 08:00。额度属于账号，其他 Worker / 数据库 / 桶的用量必须一并预留。

文件数和实际字节占用需分别核算；账号内其他 R2 桶、归档期间的双份存储及月度平均波动都会影响免费存储预算。

Worker 免费计划单次内部服务调用最多 1,000 次。KV 原生批量读取每批最多 100 个 key，算 1 次内部调用，计费仍按每个 key；D1 的每条 SQL 最多 100 个绑定参数，`db.batch()` 整体只算 1 个 invocation 查询。参考 [D1 限制](https://developers.cloudflare.com/d1/platform/limits/) 与 [KV 批量读取](https://developers.cloudflare.com/kv/api/read-key-value-pairs/)。

官方参考：[Workers](https://developers.cloudflare.com/workers/platform/pricing/)、[KV](https://developers.cloudflare.com/kv/platform/pricing/)、[D1](https://developers.cloudflare.com/d1/platform/pricing/)、[R2](https://developers.cloudflare.com/r2/pricing/)、[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)。上线时仍应核对最新定价和资源限制。

## 3. 原实现瓶颈与目标架构

原实现的静态调用链显示，上传除了主元数据写入，还会追加 operation key；索引合并会读完整 chunk、重写索引和清理日志。列表对全量索引做 JSON 解析与线性筛选，文件读取也反复读取配置和元数据。

原方案中的“300–450 上传/天、约 5,000 文件、列表 300 ms–2 s”等数字是预算或性能估计，本次没有采集改造前的生产基线，不能视为已测容量或 P50。

```text
上传响应路径
  └─ 原有 persistMetadata → 主 KV / 可选元数据库
后台 endUpload
  ├─ img_index ready=1 → DML + 聚合触发器 + receipt，事务内检查 ready/schema/mode
  └─ 未 ready / 失败 → 不可变 KV journal；发布后可立即补写 D1

列表 / 搜索 / 目录树 / 统计
  ├─ hybrid → 保留旧 KV 基线 + 新 D1；覆盖去重、tombstone、合并分页/统计
  ├─ full ready=1 且 schema 匹配 → SQL 分页 / 聚合
  └─ 纯 KV / full 未 ready → 原有 KV 索引兼容路径

每 10 分钟 Cron
  ├─ 常规 pending flush
  ├─ 整点：journal 扫描；仅 full 续跑管理重建 / 元数据双向对账
  └─ 每小时 :10：可选 R2 → Telegram 冷归档

/file
  └─ 匿名完整 GET：正文边缘缓存 + 独立 60 秒元数据缓存
```

## 4. Phase 0：清理无效缓存调用与配置重复读取

已修复 `purgeCache.js` 中不存在的 `/api/randomFileList`、`/api/publicFileList` 缓存路径，统一使用 `/random`、`/api/public/list`。清理同时覆盖文件正文和元数据；没有 Cache API 或 Cloudflare 清缓存配置时正常退出。

公开列表缓存包含目录、分页和递归参数，参数正确编码，TTL 为 60 秒。上传、删除、重命名和移动会清理当前目录及祖先目录的相关缓存。已知 key 的即时失效主要作用于当前 isolate / 节点，跨实例旧值仍由 TTL 收敛。

四类系统配置由 `settingsCache.js` 按实际存储 binding 缓存 60 秒，并合并同一 isolate 的并发读取。配置写入和删除会失效缓存；失败读不缓存，在途旧读不会覆盖更新后的缓存。该优化没有改变配置内容或安全模型。

专用索引绑定必须使用 `img_index`，主元数据仍使用 `img_url` 或原有可选 `img_d1`，不要把索引和元数据库混为一谈。D1 区域可按用户位置选择，例如创建时使用 `--location=apac`；区域提示不能保证固定 5–20 ms 延迟。

## 5. Phase 1：专用 D1 索引、在线写入和迁移

### 5.1 瘦索引与聚合

真实 schema 以 [`database/index.sql`](../database/index.sql) 为准，不再使用简化示例中的 `size` 或 `INSERT OR REPLACE`。

- `file_index` 保留列表、搜索所需的字段，包括 `size_bytes` 和兼容的 `file_size_mb`。原 `FileSize` 是 MiB，不能直接当作字节写入。
- 使用 `INSERT ... ON CONFLICT DO UPDATE`，避免 replace 的删除再插入语义。
- 目录/时间、时间、渠道、渠道名以及 `lower(id)` 建索引；主键和显式索引都有维护成本。
- 总数、目录、目录访问状态、扩展名、渠道、名单类型由小聚合表维护。触发器同步更新总数、版本和最后更新时间。
- `ready=1` 且 schema version 匹配才提供 SQL 读；空库或部分导入不会被当成完整索引。

混合模式通过 `index_hybrid_state` 持久启用，新 D1 空表表示“只覆盖后续操作”，不是完整旧库。旧文件由原 KV 基线提供；`index_hybrid_tombstones` 屏蔽删除/移动的源 ID。首次启用要求空库、正确 schema 和无活跃迁移/重建，且必须先部署支持混合读取的 Worker。

### 5.2 上传与管理写路径

普通上传仍先保存主元数据，再通过原 `waitUntil` 链路更新索引，响应前没有新增 D1 索引 IO。正常 D1 写入同时提交操作 receipt；DML 与 receipt 在一个事务里检查 `ready`、schema 和持久模式，暂停或模式改变时不会只提交凭据却漏掉文件变更。

混合模式不重写旧 KV 索引 bucket；新上传的主 metadata 仍写 `img_url`，原可选主 `img_d1` 模式继续兼容。旧文件更新仅生成单独 D1 覆盖，删除/移动同时写持久 tombstone；receipt 清理不删除 tombstone。未完成操作日志允许补写相应覆盖，Cron 不把旧 metadata 整库导入。

D1 暂停或失败时，为每个拆分操作写一个 `manage@index@operation_<id>` 不可变 journal key。新写入不再使用单键 pending 的读改写；旧 `manage@index@pending` 仅保留兼容。每个 journal 至少占一次 KV 写，多个 part 的 KV 写入不是整批事务，部分失败仍需要重试与对账。

管理端更新名称、目录、标签等后，在返回成功前等待 D1 更新或 journal 落盘；上传响应路径仍保持后台更新。主存储与索引之间没有跨服务事务，管理请求失败时源数据可能已经改变，重试 rename/move 前应先确认当前 ID。

已有非分片 Telegram 异步审查流程会额外重写一次元数据，索引发布最后一次成功保存的 metadata。未新增审查能力。初始 Telegram metadata 最多尝试写入 3 次；开启既有审查时再写 1 次，正常成功路径是两次提交，故障预算最多按 4 次尝试核算。S3 / 私有 HF / 无公开直链的 WebDAV 等原有审查流程也可能有额外写入。

普通 Telegram 上传最终 metadata 写入失败时，尝试删除已知消息。大文件在所有并发分片结算后，才逆序清理已接收的消息；最终 metadata 最多尝试 3 次，清理每片最多 2 次、整批最多 8 次调用。未尝试或删除失败会明确报告不完整状态。没有返回或保存 `message_id` 的远端副本仍可能无法自动追踪。

receipt 防止已提交的旧 journal 重放撤销后续删除或移动，重建时保留 receipt 和单调版本。历史超大 batch journal 确定性拆成子操作，并同时识别原 journal 的父凭据；SQL 内也检查父凭据，防止迁移发布后重新写回已删除文件。Cron 仅在历史扫描完整、无 deferred part 且没有读取/清理失败时清理超过 31 天的 receipt。未处理日志仍由有界扫描和元数据对账收敛，不能承诺跨服务实时强一致。

### 5.3 SQL 读路径与兼容

`indexQuery.js` 承接目录、搜索、渠道、名单、访问状态、标签、文件类型和图片方向筛选。过滤先下推，再分页和序列化，普通页面无需加载 50,000 行到 Worker。

上面的全库 SQL 特性适用于完整模式。混合模式由 `indexHybridQuery.js` 合并旧基线与 D1：新侧普通页只取 `start + count` 候选，旧侧仍读取、筛选基线，并按 ID 查询 D1 覆盖与 tombstone。业务筛选不会限制覆盖识别，避免标签/渠道改变后返回旧版本；配额和统计由旧侧存活项与 D1 小聚合合并，不加载全部新 D1 文件行。混合暂停或任一侧读取失败时，不返回仅含旧 KV 的完整成功响应。

普通总数和目录树优先使用聚合。高级组合筛选和媒体首次计数仍可能执行 `COUNT(*)` / `DISTINCT`；重复计数按 binding 和聚合版本缓存最多 60 秒。深 OFFSET 仍需跳过前面的记录，不能把所有 SQL 查询称为 O(1)。长目录、搜索和标签使用 `substr`、`instr`、范围及 JSON 条件，避免 D1 的 LIKE/GLOB pattern 长度限制。

管理列表默认 50 行，最大 200 行；超额请求带 `countLimited=true`。`count=-1&sum=true` 是只查总数，其余管理列表负数请求收口到页面上限。每页瘦索引还要补读主元数据以保留存储商字段：默认最多读取 50 个 KV key；一天浏览 5,000 行约产生 5,000 次 key 读取费用，不能误算为 100,000 次。

目录移动和删除会先按 200 条分页收齐直接文件及子目录，再开始变更，避免边改边用 OFFSET 翻页跳项。管理索引失败后的 KV 全清单回退也应用相同筛选、排序、分页和总数语义；读取失败会报错，不会伪装成空清单。

管理目录与 WebDAV 的大目录 MOVE、浏览和递归删除已补分页枚举。逐文件 rename/delete、目录收集与响应仍是线性成本，数万文件不能保证在一个请求的 CPU、内部服务或外部子请求额度内完成。

### 5.4 随机图、媒体、聊天及标签

本节的专用 SQL 随机、媒体和标签查询描述完整模式。混合模式通过统一合并读取兼容两侧，随机/媒体 playlist、标签建议等可能读取完整合并清单，保留相应线性成本。聊天清空读取混合历史，并通过 tombstone 防止旧基线复活。

随机图最多尝试 8 次均匀 rowid 点查；大量删除或窄条件造成稀疏命中时，回退到缓存 COUNT + 随机 OFFSET。该路径返回 `no-store`，避免缓存固定一张图；稀疏回退仍有扫描成本。

音乐采用 SQL 分页，伴随歌词/封面/字幕按当前页的精确 ID 分批查询，每批不超过 100 个绑定值，并通过 `lower(id)` 索引避免全表扫描。视频显式分页请求走 SQL 分页；旧的无分页请求仍返回完整 playlist，大目录响应仍可能很大。

标签建议在 D1 ready 时直接查询 SQL。KV 回退先加载完整索引，再只采样最多 1,000 个文件；`sampled` / `hasMore` 说明的是结果覆盖范围，**不是索引 IO 最多读 1,000 条**。

聊天及自定义配置需要完整 metadata 时，由 SQL 选出当前 ID，再批量补读主元数据，保持 SQL 次序和渠道字段。原生 KV 每批最多 100 个 key，主 D1 通过 native batch 查询；旧 KV 兼容适配器最多 10 个并发逐条读取。聊天全历史 `count:-1` 仍有线性读取、响应和内存压力。

聊天清空先有界排空旧 journal，再读取并删除历史，通过 receipt 阻止延迟 add 复活。20 轮是额外上限；每轮还检查同一次请求的累计 D1 余额，并为历史读取和删除留出查询余量。余额不足时保留历史并返回需要新请求续跑的错误。专用 D1 未 ready 或查询失败时拒绝清空，保留 metadata、远端对象和 journal，避免依据陈旧 KV 快照虚报成功。主 D1 聊天文本用每条最多 100 个绑定值的批量 DELETE，并按 key 保留各 native batch 的真实成功/失败结果。

清空在修改数据前固定残留候选并批量复核 metadata，读取失败先中止。有效但尚未入索引的聊天记录保留，以 `retainedIds` / `retainedCount` 报告，避免误删并发发送的新消息；只清理缺少有效聊天 metadata 的遗留 key。快照后新增记录仍可能继续存在，不承诺跨服务阻止并发发送。

### 5.5 Cron 与双向对账

生产和 dev 都配置唯一 `*/10 * * * *` 触发器；`src/worker.js` 导出 `scheduled`。

**混合模式只重放 journal，跳过全 metadata 对账和管理全量重建。** 下列两阶段对账和整点重建规则属于完整模式，防止 Cron 在“不迁移”配置下逐页导入全部旧数据。

- 每天计划 144 次调用，每次处理有界 pending。D1 重放最多 5 个写 batch，余下 part 保留到后续调用；未 ready 时对 KV 回退合并也有批次上限。
- 24 个整点实例额外扫描历史 journal 并推进对账。有活跃管理重建时优先续跑重建并保留 journal；无活跃重建时，默认先逐页从 KV 补缺/更新陈旧 D1 列，KV 阶段完成后再逐页检查 D1 是否有缺失元数据的多余行。
- KV 和 D1 检查游标分别持久化；完成两阶段后才按 24 小时重启间隔开始新一轮。50,000 行、每页 1,000 条的完整扫查约需 100 页，通常跨约 4 天的整点调用，而不是每小时扫完。
- 对账的更新和删除在 SQL 内检查 `index_mutation_state` 版本与 `ready`。并发操作或暂停/发布会使旧页面失效，保留游标重试，防止扫描撤销较新的删除/新增。
- 多余行检查按每批最多 100 个 key 读取主 metadata，1,000 行通常是 10 次原生批量调用，但仍计 1,000 个 key 的读取成本；变更候选还有确认读及有界重试。大响应会继续拆批，旧适配器兼容逐条读取。这个成本必须计入 KV 读和 Cron CPU。
- 每小时 `:10` 先完成索引维护，再运行归档；两者共用同一次调用的 D1 API 预算，避免发送预检后的查询余量被并行任务消耗。

本实现为文件变更、维护写入和批量删除设置每个 D1 batch 最多 100 条 prepared statement 的预算，这不是 D1 平台的 batch 硬上限。receipt、完整 metadata 与已有行查询也合并为 batch，减少单次 invocation 的 API 查询数。文件 DML、移动、receipt 会展开成不同数量的 statement；触发器内部写入另外计量。**100 条 statement 不等于 100 行写。**

[`d1QueryBudget.js`](../functions/utils/d1QueryBudget.js) 为 Cron、聊天清空和管理重建累计同一次调用的 `img_index` / `img_d1` 查询，项目上限为 45 次，给入口读取等留出 5 次余量。prepared statement 的执行计一次，整个 batch 计一次；新调用重新获得预算。完整重建已发布后，查询余额不足、读取失败和清理失败只延后 journal 排空，返回 `pendingDrainDeferred=true`、`pendingDrainComplete=false` 和可选 `pendingDrainError`，保留已发布索引；后续 Cron 按 receipt 重试。

### 5.6 已有数据迁移

本项目选择旧数据保留的混合模式，按 [混合部署说明](HYBRID-INDEX-2026-11.md#3-启用顺序) 初始化空库、部署新 Worker、执行 `database/index-hybrid.sql`，**不运行下面的全量迁移脚本**。脚本在已启用的混合库上会直接拒绝执行。

下面仅供另行选择完整 D1 模式时使用。操作步骤见 [实施记录](FREE-TIER-IMPLEMENTATION-2026-11.md#6-初始化迁移暂停与回滚)。先应用 schema、部署能处理 journal 的新 Worker，再运行迁移；禁止手工提前发布 `ready=1`。

```powershell
# 使用实际生产绑定，运行前查看账号剩余免费额度
node scripts/migrate-index-to-d1.mjs --remote --max-files-per-run 10000

# 隔离本地开发数据，不访问远端
node scripts/migrate-index-to-d1.mjs --local --database cfbed-index-dev --env dev --persist-to ./data
```

脚本在读源前设置 `ready=0`，以当前 KV metadata 清单作为文件存在性的依据，旧索引仅补兼容字段。按 durable checkpoint 导入，最终补新增、更新陈旧行、删除多余行，再原子发布聚合、receipt 和 `ready=1`。已经提交的 journal 不能从旧快照或目标库被错误恢复成文件。

单次默认最多变更 10,000 个文件；导入与最终对账共享预算，`0` 表示不限。暂停保留 checkpoint 和 `ready=0`，重跑同一命令续跑。已完成迁移后再运行会跳过初始导入，只对当前差异做有界对账，也会暂时关闭 SQL 读取。

按当前表、主键和 5 个显式索引，50,000 文件典型初次 bulk import 约 **350,515 行写**。这是启发式基础估算，不含 schema 升级、receipt、并发差异、重试和账号其他活动；远端脚本输出 Wrangler 的实际 `rows_written`。即使脚本在本地电脑启动，`--remote` 仍消耗远端额度。免费 100,000 行/天意味着至少跨 4 个额度日，通常需要至少 5 次受限导入调用，最终对账可能增加调用。10,000 的文件上限不是账户级每日预算保护，不能在同一额度日无限重跑。

KV 清单最终一致，checkpoint 按排序后的 offset 续跑。最终全量对账弥补排序变化，但最后快照后仍可能有新 journal 由 Cron 补入。安排维护窗口和低写入量，迁移后检查 Cron 与列表；迁移期间 KV 回退仍有原来的大索引 CPU 压力，不能宣称无缝零延迟切换。

### 5.7 管理重建与显式 KV 回退

混合模式的 `action=rebuild` / `action=rebuild-kv` 返回 409，Worker 全量重建和 CLI 导入也拒绝执行。`rebuild-status` 返回持久模式。以下重建与 KV 回退流程仅适用于完整模式；混合模式永久切换另需经过验证的整库流程，本次未实现自动切换或执行远端操作。

绑定 `img_index` 后，管理 `action=rebuild` 通过 [indexWorkerRebuild.js](../functions/utils/indexWorkerRebuild.js) 持久化独立的 `index_worker_rebuild_state`，按 `clear → import → publish → complete` 续跑。每调用最多 5 页、每页最多 90 个旧行或来源 key，支持主 KV / 主 D1 metadata。页数据与 checkpoint 原子提交，过期页面按 job ID、版本、阶段和 ready 的 SQL 检查拒绝写入。发布时在同一事务完成聚合、ready 和 complete，保留旧 receipt 和单调聚合版本。

`/api/manage/list?action=rebuild` 异步启动或推进当前任务，`action=rebuild-status` 查看持久状态。未完成任务由整点 Cron 继续，其他十分钟 tick 和显式合并/清理保留 journal。CLI 迁移和管理重建使用不同 checkpoint，不能同时启动。完成后再次调用管理 rebuild 会开始新的全量任务。

发布前整段保持 `ready=0`，SQL 回退到可能陈旧的 KV 快照，聊天清空被拒绝。每小时最多 450 个来源 key 或旧行，阶段切换和错误会进一步降低处理量；50,000 旧行清除再导入 50,000 来源约为 224 个整点调用、9 天量级。典型导入基础写约为 450 × 24 × 7 = 75,600 行/天，删除、其他业务和额外写入另计。5 页与 45 次 API 的上限均不是账号每日额度保护，手动推进需核对余额；大规模操作必须安排维护窗口。

默认 D1 管理重建不更新 KV snapshot。永久移除绑定前使用 `action=rebuild-kv` 从当前主 metadata 完整重建 KV，验证后再撤掉绑定；有活跃 D1 重建时该入口拒绝执行，并让绑定的 D1 保持 paused。纯 KV / KV 专用重建仍是全量扫描、排序和写桶，没有可续跑 checkpoint；主 D1 来源的大规模 KV 重建还可能耗尽本次查询预算。该生产回退流程尚未演练。

## 6. Phase 2：纯 KV 回退的写放大控制

KV v3 使用 64 个固定 hash bucket：只给脏 bucket 写唯一版本，最后提交 metadata 指针；失败不会破坏旧快照。同一 isolate 的合并串行化。旧 bucket 至少等待 5 分钟才清理，每轮最多 16 个，退役账本最多保留 512 个引用，删除前复核最新 metadata。

`readIndex` 不在普通读取时持久化合并；当前 isolate 的 pending 可叠加展示，跨 isolate journal 依靠 Cron。索引内存缓存为固定 60 秒 TTL，不因命中持续延期。

KV 没有 CAS 或多 key 事务，跨 isolate 同时提交快照仍存在最后写入覆盖窗口，有界账本也不能保证永久追踪所有孤立旧版本。纯 KV 上传至少有 metadata + journal 两次写，还需脏 bucket、metadata checkpoint 和配置写；“450 上传/天”不能作为保证，实际应按合并频率核算。

D1 ready 后停止逐次同步 KV bucket。完整模式永久回滚要通过 `action=rebuild-kv` 暂停 D1、从当前元数据完整重建并验证 KV，再移除绑定；直接删绑定可能显示旧快照。混合模式保留旧基线，新数据在 D1，直接移除绑定会漏新侧；当前明确拒绝自动全量重建。

## 7. Phase 3：文件读取缓存

匿名完整 GET 正文可进入 Cache API，元数据独立缓存 60 秒，TTL 不滑动；预览和下载共用正文，并在响应恢复 disposition。缺 Cache API 时使用原读取流程。

正文默认最大 20 MiB，配置硬上限 32 MiB；未声明长度、大于上限、分片文件不缓存正文。Cookie、Authorization、Range、条件请求、临时链接和未知 query 使用原路径。设置 `DISABLE_FILE_CACHE=true` 可关闭该缓存。

常见公开正文响应为 `public, max-age=86400, s-maxage=604800`，但文件 ID 可以重命名、移动或复用，不能据此省掉失效处理。删除/移动/更新会清正文与元数据。Cache API 命中仍需运行既有文件检查和 Worker 请求，暖缓存下可能不读 KV，不能称为所有访问成本归零。

## 8. Phase 4：R2 → Telegram 冷归档

归档默认关闭，需 `ARCHIVE_COLD_FILES=true`、可用的 `img_index` / `img_r2` 及 Telegram 上传渠道。默认保留 R2 原对象；只有 `ARCHIVE_DELETE_R2=true` 才释放容量。

混合模式只处理 D1 中的新文件或被修改的旧文件，旧 R2 文件不做全量扫描。R2 容量报告标记 partial，不能代表整个桶；因此停用下面“仅因超过目标选择年轻文件”的分支，年龄/大小候选仍适用。

| 条件 / 配置 | 当前行为 |
| --- | --- |
| 年龄 ≥ 90 天 OR 大小 ≥ 20 MiB | 按最旧优先成为归档候选 |
| 完整模式启用源删除且仍高于目标 8 GiB | 可继续选择更年轻的 R2 文件以收敛目标；混合模式禁止依据部分容量启动此分支 |
| 单轮预算 | 默认传输最多 32 MiB、处理最多 32 个文件；每小时 `:10` 执行 |
| 调用预算 | 索引与归档共用最多 45 次 D1 API 查询；Telegram 发送、重试和验证最多 40 次请求 |
| Telegram 分片 | 每片不超过 16 MiB，D1 保存传输和验证检查点，跨轮续传 |
| 最大文件 | 默认超过 2 GiB 不归档，继续留在 R2 |
| 冷层读取 | `/file` 解析 manifest / Telegram file path 后代理正文，不返回 TG 302 |

普通 Bot API `getFile` 的下载上限约 20 MB，16 MiB 分片保留余量；Telegram 也有频道发送速率、可用性和接口限制，不能视为无限可靠存储 SLA。

发送成功后先持久化未验证的分片引用，再验证并保存 verified 状态；恢复时优先验证已上传引用，避免因验证或后续检查点失败重复发送同一片。最终元数据指向完整 Telegram 对象后再发布索引和完成账本；源删除失败保留可重试状态。上传成功但首次引用保存失败仍可能留下无法自动追踪的 TG 副本，这类跨服务窗口不能由本地事务消除。

发送前检查两次检查点及完整发布、可选主 D1 metadata 写入、源删除账目和最终统计所需余额；预算不足时先停止并保留状态。32 个文件是单轮文件数上限，不表示多个小文件能在一次免费调用内全部搬完。32 个 1 MiB 文件的测试验证了跨调用续跑、引用保存和每次调用不越过免费查询上限。

默认 32 MiB × 24 次的理论吞吐约 768 MiB/天，实际受文件数量、Telegram 速率、重试与 Worker 时限影响。默认保留 R2 不会向 8 GiB 收敛，8 GiB 也不是容量保证。

Telegram 路径按 bot/file 缓存 1 小时。超过 16 MiB 的文件可能已是分片，不是只有超过 20 MiB 才分片；分片正文不缓存，重复读取仍访问 Telegram，热门大文件可按需求留在 R2。

## 9. 预算与未完成的数值验收

| 指标 | 原目标 / 推算 | 当前结论 |
| --- | --- | --- |
| 上传/天 | 800–950 | 仅 D1 稳定、普通单写上传的目标；需扣 metadata 重写、配置、归档、checkpoint、故障 journal 等 |
| 动态访问/天 | 接近 Workers 100,000 | 文件/API、分片请求、重试、Cron 与账号其他流量共享预算；静态直达另算 |
| 索引规模 | 50,000+ | SQL 架构已实现；混合旧侧仍有线性成本，免费 CPU 与实际容量待线上测 |
| 后台列表 P50 | < 800 ms；期望 80–200 ms | 尚未生产实测，需包含主元数据补齐延迟 |
| KV list/天 | < 50 的目标线 | 受对账页数、历史日志扫描、纯 KV 合并、故障和管理动作影响，尚未实测 |
| 500 上传的 D1 行写 | 原验收目标 < 3,000 | 当前聚合、索引、receipt 和操作版本有写放大，静态估算已高于该目标；不能声称达标，需以实际行写制定 100,000/天内预算 |
| R2 占用 | 接近 8 GiB | 需启用源删除、足够吞吐和可归档文件；否则不会释放空间 |

## 10. 验收与回滚

- [x] 完整 `npm test`、路由核对与现有类型检查通过；生产和开发 Worker dry-run 检查见实施记录。
- [x] 自动化覆盖 SQL 分页/过滤、超长参数、随机 MIME / 稀疏选择、不可变 journal、父子凭据和事务重放、50,000 文件管理重建续跑/事务失败/并发过期页、发布后日志读取恢复、免费调用预算、批量元数据读取/删除、迁移续跑及双向对账。
- [x] 混合模式验证旧数据保留、新上传不改旧 KV 索引桶、两侧合并/去重/统计、删除与移动 tombstone、日志补写、暂停拒绝部分结果，以及全量对账/重建/迁移关闭；证据见实施记录。
- [x] 隔离 Wrangler local 验证分批迁移、续跑、陈旧列更新、多余行删除与幂等重跑。
- [x] 原生 workerd 双 D1 binding 验证预算计数和 batch 解包；520 个文件跨两请求完成同一管理重建任务。
- [ ] 在线测量 5,000 / 50,000 文件的 Worker 与 Cron CPU；确认目标 < 10 ms。
- [ ] 对比原版和新版本上传 P50，确认 ±50 ms；后台列表 P50 < 800 ms。
- [ ] 连续 24 小时记录至少 500 上传 + 5,000 浏览的 KV 写/list、D1 读写、Worker/DO 用量；原 `<800 / <50 / <3,000` 保留为目标参考，不作为已通过的证据。
- [ ] 另行选择完整 D1 模式时，在生产维护窗口验证暂停 D1、完整重建 KV 后脱离索引绑定的兼容与回滚；混合模式不支持直接撤掉绑定。

缓存可通过配置关闭；归档关闭后停止新增搬迁，但已经指向 Telegram 的文件仍需 Telegram 读取。默认保留的 R2 源对象便于人工恢复，不意味着关闭归档开关会自动把 metadata 切回 R2。

本次不变更鉴权、限速、CORS、Cookie、安全规则、上传 Durable Object 协调或前端框架；不部署生产、不提交 Git、不执行远端数据迁移。
