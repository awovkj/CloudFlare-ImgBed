# 旧数据保留、新数据使用 D1 的混合索引

日期：2026-11-21。对应 [免费额度优化方案](OPTIMIZATION-FREE-TIER-2026-11.md) 和 [实施与验证记录](FREE-TIER-IMPLEMENTATION-2026-11.md)。

可以继续使用原来的 Workers 项目，不需要整库迁移旧数据。混合模式把现有 KV 索引保留为旧数据基线，后续上传使用独立的 `img_index` D1 瘦索引，查询合并两部分结果。文件正文、访问地址和默认主 KV 元数据沿用现有存储。

## 1. 数据如何存储

| 数据 | 混合模式的处理 |
| --- | --- |
| 启用前的 KV 索引 metadata 和索引 bucket | 保留原位置；普通上传和 Cron 不重写旧索引桶，不批量导入 D1 |
| 旧文件正文和主元数据 | 保持原来的 KV、R2、Telegram、S3 等存储位置 |
| 启用后的上传 | 主元数据仍写 `img_url` KV，原可选主 `img_d1` 模式仍兼容；瘦索引写独立 `img_index` |
| 旧文件改名、移动、标签或元数据更新 | 只为本次操作写 D1 覆盖记录；其余旧文件不导入 |
| 删除、移动的源 ID | D1 保存持久 tombstone，合并查询屏蔽旧索引中的同一 ID |
| 索引写入失败 | 写不可变 KV journal；后续维护按 receipt 补写 D1 |

“不迁移”指不对旧文件、元数据和索引做整库导入。旧文件被实际修改、旧操作日志补写时，允许为对应文件产生单独的 D1 覆盖，以保证管理结果和未完成操作可以正确显示。

模式保存在 D1 的 `index_hybrid_state` 中，不依赖临时环境开关。主 schema 为 version 2；只有 schema 匹配且 `ready=1` 才提供混合读取。默认应用主 schema 后仍为 `full / ready=0`，需要显式执行混合启用 SQL。

## 2. 列表、筛选与管理兼容

```text
旧 KV 索引 ── 缓存基线 ── 去掉 D1 覆盖与删除的 ID ──┐
                                                     ├─ 合并排序、分页、目录、统计
新 D1 索引 ── SQL 筛选与候选页 ───────────────────────┘
```

同一个 ID 以 D1 为准，旧版本不会重复计数。覆盖识别不使用当前业务筛选条件：例如旧文件原来带 `旅行` 标签，后来在 D1 更新为 `工作`，搜索 `旅行` 时也不会把旧版本重新返回。

普通页面从新 D1 侧只取本页所需的候选范围（`start + count`），再与旧侧匹配项按时间降序、ID 升序合并。管理列表保留每页最多 200 条限制。目录、总数、渠道容量和统计包含两部分，完整 metadata 按合并后的 ID 从主存储批量补齐。

ID 排序与 SQLite 的 UTF-8 BINARY 顺序一致，目录及标签前缀按 Unicode 字符计算；中文和 emoji 文件名、目录不会因两侧字符计数不同而跨页漏项。完整模式的筛选和媒体计数缓存按实际 D1 binding 复用，跨请求预算包装仍保持固定 TTL，写入后按聚合版本失效。

随机文件、音乐、视频、聊天、自定义配置和标签建议通过统一的合并读取兼容旧文件。其中随机图、媒体完整 playlist、目录树、索引信息和标签回退可能仍读取完整合并清单；不能把混合模式下所有入口都称为纯 SQL 分页。

混合库暂停、D1 查询失败或旧索引无法完整读取时，不把仅包含旧 KV 的结果当作完整成功。目录树、自定义配置和容量读取会报告错误；聊天清空等操作在读取失败时保留数据，等待新请求重试。

## 3. 启用顺序

以下命令是部署说明；本次代码修改和本地验证没有执行远端命令。

继续使用原来的 `img_url` namespace、`img_r2` bucket 和上传渠道。为瘦索引创建独立空 D1 库，不要复用主 `img_d1` 元数据库，也不要清空已有完整索引来改模式。

更新原 Worker 时，在 `wrangler.toml` 中固定既有 `img_url.id` 和使用中的 `img_r2.bucket_name`；原使用主 `img_d1` 时也保留其绑定。`keep_vars` 用于保留明文变量，不能代替资源绑定配置。

1. 创建空库并填写 `wrangler.toml` 中 `img_index` 的实际 `database_id`。默认生产名称为 `cfbed-index`：

   ```powershell
   npx wrangler d1 create cfbed-index --location=apac
   npx wrangler d1 execute cfbed-index --remote --file=./database/index.sql
   ```

2. 先部署本次支持混合模式的 Worker。此时库仍为 `ready=0`，查询继续使用 KV，写入有 durable journal：

   ```powershell
   npm run worker:deploy
   ```

3. 确认新 Worker 和原有绑定生效后，最后执行混合启用 SQL：

   ```powershell
   npx wrangler d1 execute cfbed-index --remote --file=./database/index-hybrid.sql
   ```

4. 检查持久状态、旧文件和一次新上传：

   ```powershell
   npx wrangler d1 execute cfbed-index --remote --command="SELECT s.ready, s.schema_version, h.enabled, h.activated_at FROM index_state s LEFT JOIN index_hybrid_state h ON h.id = s.id WHERE s.id = 'file_index';"
   ```

   预期 `ready=1 / schema_version=2 / enabled=1`。空库启用时 `file_index` 仍为空，旧文件从原 KV 显示；新上传后仅新增相应 D1 行。既有待处理 journal 可能在维护中补写单独的操作。

必须先部署支持混合读取的新 Worker，再执行启用 SQL。旧版本看到 `ready=1` 的空 D1 库可能把它当成完整索引，造成旧文件暂时不可见。

启用 SQL 使用 CHECK guard：首次启用要求文件表、receipt、tombstone 和聚合为空，schema 为 version 2、`enabled=0 / ready=0`，且无进行中的迁移或管理重建。仅已启用且 `ready=1` 的混合库可以幂等执行，并继续检查 schema 和任务状态；已暂停的混合库不会因重跑 SQL 被自动重新发布。它不会查询 KV，也不会导入旧数据。

开发环境使用独立名称、独立本地持久目录和 `--env dev`，例如：

```powershell
npx wrangler d1 execute cfbed-index-dev --local --env dev --persist-to ./data --file=./database/index.sql
# 启动支持混合模式的本地 Worker 后，再对同一本地库启用：
npx wrangler d1 execute cfbed-index-dev --local --env dev --persist-to ./data --file=./database/index-hybrid.sql
```

本方案不运行 `scripts/migrate-index-to-d1.mjs`。该脚本仍供另行选择的完整 D1 模式使用，在已启用的混合库上会拒绝整库导入。

## 4. Cron、重建与恢复边界

唯一 `*/10 * * * *` Cron 保留，每天计划 144 次 Worker 执行。每轮有界重放 journal；整点扫描旧操作日志。混合模式跳过 KV → D1 的全量 metadata 对账，因此运行多天也不会逐页搬入所有旧文件。

正常变更和 receipt 在同一事务检查 ready、schema 和持久模式，暂停或模式改变时不提交漏掉 DML 的凭据。批量删除、移动仍保留确定性的父子操作 ID。tombstone 不随 receipt 的有界清理删除，否则旧文件会再次出现在基线中。

重新添加同一 ID 时，D1 新记录替代旧版本并清除对应 tombstone；后续再删会恢复删除标记。缺少 metadata 的历史移动只有确认 D1 目标存在后才屏蔽源 ID，失败时保留旧源和待处理日志。

| 入口 | 混合模式行为 |
| --- | --- |
| `/api/manage/list?action=merge-operations` | 补写待处理 journal；暂停时保留日志 |
| `/api/manage/list?action=delete-operations` | 仅清理已经确认处理的日志，保留未提交操作 |
| `/api/manage/list?action=rebuild-status` | 返回持久模式和重建状态 |
| `POST /api/manage/quota` | 从两侧重新计算容量视图，不启动全量重建或重写旧 KV 索引桶 |
| `/api/manage/list?action=rebuild` | 返回 409，禁止全量扫描和导入 |
| `/api/manage/list?action=rebuild-kv` | 返回 409，禁止在当前混合模式重写旧基线 |
| `scripts/migrate-index-to-d1.mjs` | 拒绝对混合库执行完整导入 |

混合模式依赖主 metadata、持久 journal、receipt 和 tombstone 恢复已记录的索引操作。它不做全 metadata 双向对账；绕过正常上传/管理流程手工修改 KV、丢失 journal 或整库损坏，不会被宣称能够自动完整恢复。

上传配置的多个渠道组共用一次完整容量读取，避免同一请求重复解析旧侧和查询 D1。容量 API 读取失败会返回错误，不将零用量标为成功；混合容量重算也不触发旧数据导入。

启用后需保留 `img_index` 绑定和支持混合模式的 Worker。直接撤掉绑定或部署不认识混合模式的旧 Worker，会丢失新侧索引的展示，或使旧记录复活。永久回到纯 KV 或改为完整 D1 需要另行安排经过验证的整库流程，本次没有执行该操作。

## 5. 冷归档与免费额度

归档仍默认关闭且默认保留 R2 源对象。混合模式只选择 D1 中的新文件或被修改的旧文件，其他旧 R2 文件不会被全量扫描搬走。归档报告的 R2 容量属于 D1 覆盖部分，并标记为 partial；不能仅凭它判断整个桶已达到目标容量。因此仅因 R2 超过目标而选择更年轻文件的分支在混合模式停用，年龄或大小达到条件的 D1 文件仍可归档。

聊天清空、重建和 Cron 等有界维护流程在同一次调用中共享最多 45 次 D1 API 查询，每条 SQL 最多 100 个绑定值、项目每个 batch 最多 100 条 statement。归档发送、重试和验证共用最多 40 次 Telegram 请求。批量 API 减少内部调用次数，行读写、每个 KV key 和聚合触发器的计费仍需要核算。

新上传不再逐次重写旧 KV 索引 bucket，省去旧索引的写放大；文件正文缓存和 60 秒配置缓存也继续生效。不过包含旧文件的查询仍需读取缓存基线、筛选旧记录并识别 D1 覆盖，首次/过期读取有旧 KV 解析成本。旧文件很多时，Worker CPU 和旧侧内存压力仍保留；不迁移不会同时获得“全库纯 SQL 查询”的性能。

免费额度按整个账号核算。混合模式没有 50,000 文件 CPU、生产 P50 或连续 24 小时额度实测，不能承诺固定上传量或列表延迟。当前在线索引聚合和 receipt 仍有写放大，原“500 上传 D1 行写 < 3,000”目标尚未达到。完整数值与验收边界见 [实施记录](FREE-TIER-IMPLEMENTATION-2026-11.md#8-额度结论与线上待验收)。

## 6. 验证入口

自动化分别覆盖旧数据可见、新上传不改旧 KV 索引桶、旧文件单独覆盖、删除/重加/再删、移动源 tombstone、混合统计与 metadata 补齐、查询失败、暂停日志保留、Cron 不扫描全 metadata、全量重建/迁移拒绝以及媒体、聊天和冷归档兼容。

测试入口：[混合工作流](../test/hybrid-index-workflows.test.js)、[混合查询](../test/hybrid-index-query.test.js)、[混合存储](../test/hybrid-storage.test.js)、[混合消费者](../test/hybrid-consumers.test.js)。最终全量测试与本地原生 D1 检查结果统一记录在 [实施记录第 7 节](FREE-TIER-IMPLEMENTATION-2026-11.md#7-本地验证证据)。
