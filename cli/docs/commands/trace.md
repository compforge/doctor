# doctor trace

用 `doctor trace` 查看一次请求的调用链、耗时和错误。排查时可以先保存证据，再用 `--from`
切换视图、定位节点或核对原始 Span。需要同时查看日志和其他业务证据时，使用 [doctor collect](collect.md)。

## 快速开始

以下示例假设当前 profile 已配置能解析业务 ID 的插件。将 `request-123` 换成实际 ID。

```sh
# 默认生成 report.html 和 report.tar.gz
doctor trace request-123 -o ./report

# 将证据保存到新目录，后续命令都使用这份证据
doctor trace request-123 --format manifest -o ./evidence
doctor trace --from ./evidence --format text
doctor trace --from ./evidence --view agent --format html -o ./agent.html
```

在文本视图的 `nodes` 引用或 `tree.json` 中选一个 Node ID，再查耗时和关联 Span。
下面用 `root` 和 `child` 分别表示实际的 Node ID 和 Span ID。

```sh
doctor trace --from ./evidence --node root --view measurements --format text
doctor trace --from ./evidence --node root --view timeline --format json -o ./timeline.json
doctor trace --from ./evidence --span child --format manifest -o ./span-evidence
```

## 选择输入

每次调用选择一种输入方式。

| 输入 | 示例 | 解析方式 |
| --- | --- | --- |
| 一个或多个 ID | `doctor trace --biz-id request-123 --biz-id request-456` | 插件的 `trace.resolve` 将每个输入解析为一条或多条 Trace ID，也支持位置参数 |
| 时间范围 | `doctor trace --since 1h --limit 50 --concurrency 2` | 插件的 `trace.range` 在指定时间窗内查找 Trace ID |
| 本地 Jaeger 文件 | `doctor trace --trace-file ./trace.json --format html` | 导入原始 Span，用当前插件的分析规则生成新快照 |
| 已保存的 Doctor 证据 | `doctor trace --from ./evidence/manifest.json` | 直接读取已保存的分析结果，支持根目录、根 manifest 或单条 Trace 的 Artifact manifest |

业务 ID 也可能是 32 位十六进制字符串。直接输入 Trace ID 时遵循插件的识别规则。
解析结果中的 `resolvedAs` 记录 ID 的含义，`sourceId` 可记录来源。批量查询按输入 ID 组织报告，
每条 Trace 的 Span、诊断结果和证据文件独立保存。

时间范围也可用 RFC 3339 时间戳指定。

```sh
doctor trace --since-time 2026-09-23T08:00:00+08:00 --until-time 2026-09-23T09:00:00+08:00
```

`--since-time` 优先于 `--since`，终点默认为本次查询开始时刻。Core 在调用插件前固定时间窗。
`--limit` 仅用于时间范围，默认 50。插件可能先限制候选记录再去重，实际 Trace 数可以更少。
插件需返回截断原因。在线采集用 `--concurrency` 控制同时读取的 Trace 数，默认 2。

`--trace-file` 接受只含一条 Trace 的 Jaeger UI JSON、JSON 数组或 JSONL。多条 Trace 需先拆分。
Doctor 保存源文件和展开的 `spans.jsonl`。配置插件时复用其分析声明，否则采用通用 GenAI 规则。
文件导入和 `--from` 均在本地执行，跳过在线 ID 解析、Kubernetes 准备和远端查询。

## 查看调用链与耗时

| 对象 | 参数 | 内容 |
| --- | --- | --- |
| Trace | `--view default`（默认） | 已采集的调用栈、节点摘要与源 Span |
| Trace | `--view agent` | 按 Agent 会话展示模型和工具调用，保留源节点与 Span 引用 |
| Node | `--node <id>` | 节点事实、详情、Findings 和直接关联的 Span |
| Node | `--node <id> --view measurements` | 按调用类型分组的次数、累计耗时和覆盖时间 |
| Node | `--node <id> --view timeline` | 同一统计窗口内的调用时间线 |
| Span | `--span <id>` | 指定 Span 的属性与原始记录，仅支持默认视图 |

`--view` 只控制展示。HTML 在同一页切换默认和 Agent 视图，`--view agent` 让页面打开时选中 Agent。
插件没有提取出会话时，显式选择 Agent 视图会得到 `not_available`。Agent 视图中可能有合成行，
下钻时请使用其源节点引用。一个 Node 可以关联多个 Span。

`--node` 仅用于 `--from`，与 `--span` 互斥。若同一个 ID 出现在多条 Trace 中，
将 `--from` 指向目标 Trace 的 Artifact manifest。离线下钻只选择节点直接拥有的 Span。
本地缺少记录时，Doctor 会报告缺失项。

**分析慢请求时，先确定用户等待的起止时间。** Trace 跨度从最早的 Span 开始到最晚的 Span 结束，
可能包含请求返回后的后台工作。摘要按 Service 和 Operation 汇总次数、首次和末次开始时间及最晚结束时间。
用这些信息定位重复调用，再结合调用内容判断重试、轮询或正常业务行为。

节点的 Measurements 和 Timeline 覆盖从请求开始到该节点结束的调用，包括其他分支的 HTTP、
模型和工具调用。跨越窗口终点的调用只计入窗口内的部分。并行和嵌套会让累计耗时超过实际经过的时间。
结合时间线查看哪些调用串行、哪些重叠，再判断它们对请求延迟的影响。

## 在线采集与覆盖范围

在线采集先由插件解析 ID，再按插件声明选择读取方式。Core 记录目标列表、来源、时间窗和截断信息。
`collect` 选择 Trace 时复用这套流程。只选择日志时会跳过 TraceDB 读取。

### TraceDB 快照

插件通过 `trace.reader` 引用 Service 的 [TraceDB 数据源](../plugin.md)，并指定 `maxTraces` 和 `maxSpans`。Core 按 Trace ID
读取快照，将可用的 `suggestTime` 传给 Reader。同一批次中相同的 Trace ID 只读一次，
每个输入仍保留自己的来源和报告。该路径忽略 OpenSearch 环境变量，显式传入 OpenSearch 参数会报错。
查看单个 Span 时，先采集整条 Trace，再用 `--from` 和 `--span` 下钻。

在 `analysis.json` 的 `collection.coverage` 中查看已观察数量、服务端计数（若有）、截断情况和缺失父节点。
APMPlus 的查询时间窗或采样可能遗漏 Span，即使计数相等，覆盖仍可能为 `unknown`。
覆盖为 `unknown` 且没有其他采集缺口时，命令成功并提示已观测的 Span 数量。报告按已观测的调用统计耗时，
跳过全链路诊断，`collect` 保留原日志窗口。缺父节点、计数不符或截断时，
覆盖为 `partial`，命令告警并保留 HTML 和节点，跳过累计测量和全链路诊断。

调用树、火焰图和调用统计根据响应 Content-Type 区分 `http`、`sse` 和其他流式响应 `stream`。
仅有请求头或耗时信息时保留 `http`。流式请求的持续时间可以与模型调用或工具执行重叠。

### OpenSearch 中的 Jaeger 数据

临时直连使用 `--endpoint <url>` 或 `DOCTOR_OPENSEARCH_URL`。缺省时优先使用插件
`trace.source.dataSource` 引用的 Store，再按 Service Catalog 顺序尝试其他 OpenSearch VDB Store。
没有配置数据源时可自动发现 OpenSearch。Doctor 先确认 Service、namespace 和地址，再按需建立
Kubernetes 端口转发、探测协议并初始化客户端。同一 Store 的 ID 解析和下载可复用连接。

- 用户名和密码来自 `--username`、`--password` 或 `DOCTOR_OPENSEARCH_USERNAME`、`DOCTOR_OPENSEARCH_PASSWORD`。
- 默认索引为 `jaeger-span-*`。用 `--index-date YYYY-MM-DD` 选择单日索引，`--index` 优先。
- 在线指定 `--span` 时必须唯一确定一条 Trace。计数和下载都按 Trace ID 与 Span ID 过滤。

Toolbox 的 `JaegerReader` 先计数，再按稳定排序和 `search_after` 分页，`--page-size` 默认 1000。
Core 将每页追加到 `spans.jsonl` 后才请求下一页。下载中断时保留已写入的 Span 和失败原因。
实时索引可能在两次请求间变化，下载条数与计数不符时标记为不完整。空结果可结合 ID 解析记录、
索引日期、保留期和 OpenSearch 健康证据排查。

`collection.scope` 标明查询整条 Trace 还是单个 Span，`collection.coverage.status` 只描述该范围。
仅在整条 Trace 覆盖为 `complete` 时使用其时间范围收窄日志窗口。
单个 Span 即使下载完整，也会跳过全链路诊断和累计测量。采集状态反映查询是否成功及是否存在已知缺口，
请求中的错误则通过 Span 和 Findings 查看。

## 交付与离线证据

默认输出自包含 HTML 和完整 Bundle。HTML 展示调用树、火焰图和 Span 详情。Bundle 包含
`report.html`、证据文件、摘要和采集步骤。用 `--format html` 或 `--format bundle` 可单独交付。

- `--format text` 将所选视图写到终端，可用 `-o ./view.txt` 保存。
- `--format json -o ./view.json` 输出 `{manifest, result}`，保留各条 Trace 的选中视图、范围和完整性。
- `--format manifest -o ./evidence` 将证据写入新目录。根 `manifest.json` 通过 `files` 索引文件，
  通过 `children` 引用子 manifest。文件路径相对于所属 manifest 解析。

| 文件 | 用途 |
| --- | --- |
| `collection.json` | 确认目标、查询参数、采集步骤和执行状态 |
| `spans.jsonl` | 查看 Jaeger 原始记录或 APMPlus Reader 返回的字段投影 |
| `tree.json` | 查找根节点、父子关系和 Node 到 Span 的映射 |
| `analysis.json` | 读取 schema 4 快照中的标准化 Span、节点、Measurements、可选的 `session_views` 和视图 |
| `findings.json` | 查看 Detector 产生的规则诊断结果 |
| `selection.json` | 查看下钻选中的节点、Span 及其原始记录 |
| `view.json`、`view.txt` | 查看单条 Trace 的选中视图，批量结果汇总在 `views.json` 和 `views.txt` |

`--from` 在新目录生成结果，保留输入证据。移动 Bundle 时保留相对目录结构，越界路径和符号链接会被拒绝。
离线读取复用保存的节点映射和视图，跳过插件加载和 Detector 执行。旧版快照需要重新生成。
Jaeger 原始记录可用 `--trace-file` 重新导入，APMPlus 数据需通过对应插件重新采集。

## 插件分析与 SessionView

Core 用 Trace Harness 的 `TraceDBSource` 读取快照，用 `JaegerFileSource` 读取本地 Jaeger 记录。
每个分析 Session 处理一条 Trace，`activeTraces` 为 1，默认单条 Trace 预算为 64 MiB，缓存为 128 MiB。
分析完成后释放 lease 并关闭 Session。若投影因预算超限而失败，已保存的 Span 仍可用于排查。

插件通过 `trace.analysis` 声明节点分类、事实转换、测量、诊断和展示规则。用 `structure_fields`
声明节点分类与融合所需字段，用 `detail_fields`、`detail_facts`、FactProducer 和 `requires`
声明分析与展示依赖。异步 Detector 通过 `analysis.fact()` 等待本地事实就绪。
渲染前，Core 调用 `prepareView` 补齐展示数据，将同一次分析的结果写入证据目录。

从 [Plugin API 32](../plugin.md) 起，插件通过 `trace.analysis.sessionViewExtractor.extract(trace)`
返回 `SessionView[]`。一条 Trace 可关联多个 Agent 会话。会话节点的 `evidence` 通过
`{ source: "trace-node", id: "<node-id>" }` 引用原始 Node，供 Agent 视图追溯到对应的 Span。
