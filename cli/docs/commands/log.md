# Log 采集

`doctor log` 和 `doctor collect --include log` 共享一条采集流程。Core 从 Service 的 Workload 定位 Pod，
也从 [Service.dataSources](../service.md#日志数据源) 发现 Plugin 声明的日志源。逻辑 Service 名不作为 Kubernetes 资源名。不带业务 ID 时采集时间窗口内的日志，不调用 trace resolver 或准备其业务依赖；带 ID 时始终搜索原始输入 key，并按声明扩展 trace 和对象 key；关联解析失败仍搜索输入，不会降级成无过滤采集。某个 Pod 命中只触发即时反馈，不减少其他 Pod 的覆盖；current 与可用的 previous 容器日志都保留来源。

```bash
doctor log                         # 默认 Service / 时间窗口；交互时可选择 Service
doctor log --service api -n prod --since 15m
doctor log --service api --pod api-abc --container app --since 15m
doctor log --service api --since-time '2026-09-16T15:00:00+08:00' --until-time '2026-09-16T15:15:00+08:00'
doctor log <biz-id> --since 15m      # 输入 key、trace 与已解析对象关联
```

`--service` 和时间起点都可省略：非交互按 `request.workloads` 返回的归属 Service选择日志目标，交互沿用 Service 多选；无 ID 使用默认回看窗口。`--errors-only` 和 `--pattern` 在两种模式下均可用。

## 服务自定义日志源

带业务 ID 时，默认选择同时考虑 `request.workloads` 的归属和声明了日志源的 Service。
`--service` 限定参与的服务。自定义源按声明的身份类型解析实例，即使该 Service 没有 Workload、
没有匹配的 Pod 或 Pod 日志采集失败，也可独立返回结果。未取得所需身份、无法定位实例或读取失败
会报告来源和原因。已确认没有适用日志的目标标记为 `skipped`，保留原因，不生成采集错误。
无业务 ID 或指定 `--pod`、`--container` 时只采集 Pod 日志。

`timeline.jsonl` 中的 `sourceId`、`targetId`、`stream` 和 `sourceSequence` 表示日志源、实例、流和源序号。
`owner` 记录 Plugin 绑定实例所依据的身份，`matches` 只记录正文中实际出现的 key。即使正文没有 ID，
也会保留精确实例的日志并应用内容筛选。带时间戳的事件按闭区间过滤。时间未知的事件单独标明，
排在有时间戳的事件之后，采集状态为 `partial`，无法据此断定事件发生在窗口内。

## Workload 与采集范围

Service 可以声明多个 Workload，位置可以是 Kubernetes Service、labels 或具体资源。Core 解析其 Pod（包括已终止的 Pod），
并按声明的 container 采集；未限定 container 时采集 Pod 的 application containers。交互候选来自 Plugin Catalog，
不要求逻辑名称与集群 Service 同名。没有 Workload 声明、没有实例或定位失败都形成明确的证据缺口，
不回退为同名资源查询，也不抹掉其它 Workload 已取得的日志。

`--pod` 与 `--container` 按完整名称缩小上述范围，不绕过 Workload 的 container 声明。找不到目标会报告证据缺口，不回退采集其它实例。读取自动包含 current 与可用的 previous（上一次重启前）日志，无需额外开关；Pod 已删除或日志已回收时无法恢复，读取失败会保留原因。

每次命令仍限定一个 namespace。Workload 声明其它 namespace 时提示用 `--namespace` 单独采集，
不会静默切换目标。Manifest 的 Inspect Facts 保留 Service → WorkloadInstance 关联和定位缺口，
包括环境、namespace、Pod UID 与 container；重叠声明保留各自来源，读取计划按实际容器去重。

对有 biz ID 的请求，Core 优先使用 `request.workloads` 返回的完整声明，与同次 Collect 的 Inspect 共用一次解析。空列表表示无需采集该 Service 的 Pod 日志，
不会定位对应 Pod 或下载日志；查询失败记录缺口，其它 Service 继续。显式选择未提供此扩展的 Service
时使用其静态 Workload。批次中的每个业务 ID 独立选择，选择结果与摘要保存在日志归档的 diagnosis.json。

## 对象关联日志

输入 ID 是一个 literal key，不要求先解析为 trace。Core 将输入、trace 和关联对象统一为日志 keys，
在 Service 范围内按 OR 匹配，再与 `--pattern` / `--errors-only` 按 AND 组合。匹配采用 token 边界，
不会把一个 ID 当正则或匹配另一个 ID 的前缀。关联失败不会丢弃原始 key，也不会隐式无过滤采集。

Service 的 `logs.identityRelations` 声明该 Service 允许用于日志匹配的有向身份边。
Core 通过共享的 `data.id` Inspect 查询和关系扩展，从输入 `biz_id` 获取关联身份与 `collect.window`；
产出关系的 Service 可以和消费关系筛选日志的 Service 不同。Core 不读取 opaque record/value 内的业务字段。
Plugin 不应声明共享资源到其它会话/运行实例的反向边，避免扩大到兄弟请求。

独立 `doctor log <id>` 与 `doctor collect <id> --include log` 都能自行准备关联，
不调用 Data Command 的报告或业务 Detector。`--include data,log` 只增加 Data 输出；
同一根 CommandContext 中，等价的查询复用本轮结果，未覆盖的 ID / Service 查询仍按需执行。
查询作用域包括 Target、Service/Extension、Identity、约束和上游 Facts。失败、部分结果及截断都是证据，
不会因后续阶段自动重试；复用后仍应用当前消费者的预算并保留缺口。结果不跨命令轮次持久缓存。
Trace resolver 的成功与失败同样在本轮按输入和 Target 复用，Log 无需再次解析已查询的 ID。

无 ID 时不执行关联查询。时间窗、字节预算、current/previous 和错误堆栈规则共用同一日志流程。
关联不完整时，已取得的日志保留并报告 partial；关联缺口与日志读取缺口分开表达。

`timeline.jsonl` 的 `matches` 记录 `input`、`trace` 或 `related-object`；trace 保留 resolver 来源，
关联对象保存 queryId 及 relation factIndex，可回到该日志项的 `associations.json` 核对原始 Facts。
TXT 和 HTML 同样标注匹配依据。共享对象命中只表示相关线索，不代表日志属于该请求。
previous 未过滤尾部仍显式标为 unfiltered，不添加匹配依据。

Pod 原始日志通过 Toolbox 的 PodLogDataSource/PodLogClient 访问。根执行注入共享网络并发与字节预算，
Client 管理快照和回放；Core Log 持有业务 ID、筛选与诊断。

## 时间范围与读取

显式 `--since-time` 优先于 `--since`；未指定时按下述自动采集窗口规则推导。可靠的日志终点可通过 `--until-time`（RFC3339）传入，终点包含在范围内。显式指定起点/回看时长，或无 ID 且省略终点时，终点固定为命令准备开始时刻，不持续跟随；该快照边界不是业务请求结束时间。未指定窗口的带 ID 查询，不从 ID 或采样 Trace 猜测请求结束时间。只指定历史终点时，默认回看范围以该终点为基准。

Kubernetes Log API 只接受时间起点。Doctor 按容器运行时日志时间戳读取，遇到第一条超过终点的记录后关闭流，并将该请求范围记为正常完成。时间范围依赖容器日志按运行时时间排列；终点外的记录不进入结果。范围内的异常首行和堆栈续行仍组成一个逻辑日志事件。

### 自动采集窗口

用户显式指定时间范围时不自动加余量。其它查询依次尝试本轮完整 Trace、Data 的
`CollectWindow`、UUIDv7 或默认回看策略。独立 `doctor log` 不额外下载 Trace。

同一输入的每个已解析 Trace 都有完整有效的 span 范围时，按 Trace 加余量后合并重叠区间。
Pod 按独立区间读取，自定义源读取一次外层范围，再按各区间过滤有时间戳的记录。
无时间戳的记录只保留一次。报告标明覆盖的时段，无法据此判断其它历史时段。
`collection.json` 在 `params.window.ranges` 保存实际区间，`since_time` 和 `until_time` 表示最外层边界。

Data 通过 `data.id` 贡献 `collect.window` RecordFact，并在 Extension 的 `provides` 中声明。
[CollectWindow](../../../packages/plugin/src/collect-window.ts) 表达一个对象的活动范围：边界使用
RFC3339，包含端点，允许只贡献一端；两端未知时不贡献。业务方负责选择活动时间，Core 不猜测业务表字段。

只采用窗口身份值等于本次输入 biz ID 的贡献；关联对象的窗口不会自动传播到根 ID，也不会跨输入合并。
组合命令传递先前 Data 的窗口证据；独立 Log 按 Service 声明执行共享 Inspect，查询可复用本轮 Data 的结果。
窗口只约束时间范围，输入和已证实的关联 keys 决定匹配范围。

当 Trace 缺失或不完整时，Data 窗口只有起点则以采集开始时刻为终点，只有终点则从终点向前
应用默认回看窗口。补齐后起止冲突、无效时间、不支持的窗口版本或加余量后溢出会记录忽略原因。
有效的 Data 窗口分别加余量后取最早起点和最晚终点。没有可用贡献时回退默认策略。

余量优先级为显式 `--time-padding`、Data 贡献（仅 Data 窗口）、profile `log.timePadding`、默认策略。
每个窗口各自选定正时长余量，向前后扩展后再合并，避免一个较短余量覆盖其它活动需要的上下文。
显式配置值无效时报错，不静默回退。

配置提供默认策略，命令参数表达本次输入，Data / Trace 提供推导依据；结果不写回配置。
采集日志和 `collection.json` 保留最终范围、贡献来源、边界补齐依据、余量来源及忽略原因，
原始业务记录仍保存在 Data 证据中。

## 采集流程

1. 确定 namespace、Service 和时间约束。根据 `request.workloads` 选择本次请求相关的 Workload；
   带业务 ID 时按声明解析 Trace 与关联对象，只为实际调用准备依赖，并由统一生命周期回收。
2. 批次共享 Inspect，解析 Workload 实例与 Container status，建立 Service → WorkloadInstance 关系，
   识别 current / previous 候选实例。每项请求按自己的 Workload、Pod 和 Container 范围投影 Facts 与缺口。
3. Probe 建立跨 Service 的有序读取计划，复用共享日志源和容量限制。命中即时反馈，结束后按计划顺序
   保存 Evidence，并为每个 Service 生成独立 Observation。
4. 共享 Facts 与各请求的 Observation 组成 Evidence，Detector 描述证据不足，Render 生成带来源的时间线。
   Log 不把日志文本模式直接解释成根因；Render 不继续访问集群。
5. 默认交付离线 HTML 和完整 Bundle。批量输入共享发现与原始日志源，但各自独立过滤、判定和交付。
   空 ID 列表形成一个服务窗口采集项，不伪造业务 ID；单个来源失败不抹掉其它可用日志。

### 传输与信任

Pod Log API 按 kubeconfig 中 cluster 的 `server` URL 选择 HTTP 或 HTTPS。HTTPS 复用 CA、
客户端证书、`tls-server-name` 和显式 TLS 校验设置；证书失败不降级协议或自动关闭校验。
共享 Client 负责传输、超时和取消，Core 负责实例选择、匹配与证据投影。

## 流式反馈与证据

每条流独立匹配输入、trace 或声明的对象 key；无 ID 时接收窗口内日志。首次命中立即报告来源，
不缩小其它实例的覆盖范围。报告最终按时间排序，避免为全局排序等待无命中的 Pod 才反馈结果。

### 调度与共享日志源

Service 是证据边界，读取计划是调度边界。Observation、Pod 失败状态和时间线按 Service 组织，
日志流通过整个命令树共享的并发池和字节预算调度，避免逐 Service 串行等待，也避免多个 Client 放大总容量。
整轮日志读取从首次使用日志资源起最多持续 10 分钟。获取并发槽位和字节预算后，单次读取有 60 秒。
`diagnosis.json` 的 `requests` 和 `sources` 保留各次采集的 `queueMs`、`budgetWaitMs`、`readMs`、
`bytesRead` 和超时阶段 `timeoutStage`。Pod 计划按容器、当前或上一次运行、时段计数。
实际发起次数排除复用和读取前被拦截的请求。扫描 Pod 数按服务内已发起读取的 Pod 去重，
复用原始读取的查询仍计入覆盖。来源覆盖按当前 Pod 与各自定义目标汇总。
容量、超时与重试策略由 [log-policy.ts](../../src/command/log-policy.ts) 及其引用的共享实现维护。

同一根执行内，访问目标、namespace、Pod UID、Container 实例和明确的时间范围相同，才复用原始日志源。
业务 ID 与内容过滤条件不参与源身份；current / previous、重建 Pod、重启 Container 和不同窗口不会混用。
相对时间在采集前固定为绝对窗口。Pod 读取前后核对 UID 和对应的 current / previous Container ID。
身份缺失、实例替换或校验失败时，记录缺口并丢弃无法归属的原始内容和匹配结果。

日志源由根 ClientManager 托管，保存有界缓冲与本地 raw 文件。各请求拥有独立游标和匹配器，
晚加入者先补读已有内容，再跟随新内容，无需等待源读取结束才反馈命中。各自生成完整 raw 副本后，
根收尾回收源文件，交付与失败保留不依赖其它子命令的临时目录。

本地补读不占网络名额、不重复消耗字节预算；来源的 partial / unavailable 状态随快照保留，
不会因为另一个请求需要同一源而隐式重试。命令结果复用规则不参与日志源身份判断。

### 原始日志与时间线

采集产物分为三个用途：

- `raw/` 保留逐 Pod / Container 的日志文本和自定义源的 JSONL 记录，流式落盘，不把完整响应留在内存中。
- `timeline.jsonl` 保存筛选后的逻辑事件和来源，区分 current、previous 和自定义源。
- `service-logs.txt` 与 `report.html` 消费同一份时间线，分别用于文本阅读和交互排查。时间线写完后原子发布，TXT 写入失败时仍可从时间线生成 HTML。
- 缺少时间线且已有采集错误时，报告展示原始原因、保留的 raw 日志数和解压后的目录。

已验证的部分日志按 `partial` 保留，`unavailable` 仅保留采集状态和原因。current 与 previous 分开记账，previous 不可用不使 current 读取失败，原因保留在采集记录中。
异常首行命中后保留常见 Python、JavaScript、Java 和 Go 堆栈续行，组成一个逻辑事件；
排序、计数和筛选都以事件为粒度，消息内换行仍用于多行展示。raw 与时间线不能互相替代。

`log-stats.json` 与报告记录下载字节数、复用路数、命中 Pod 数、首次命中耗时和采集 wall-clock。
耗时包括发现、排队与本地回放，不包括前置业务 ID 解析；下载量包含重试和已传输但超出终点的字节，
由源首次调用记账，复用方不重复计入。匹配数、首次命中和证据缺口仍归各自请求，零错误和零关联命中分别表达。

### 离线阅读

HTML 报告不依赖网络或外部静态资源。日志保存在页面内的结构化数据中，浏览器加载事件索引，按需解压日志正文，只挂载当前页，
避免整份日志一次性展开为大量 DOM。搜索、Service / Pod 与时间筛选、时间分布、命中跳转和容器上下文
只改变展示，不修改或取代时间线与 raw 证据。

## 终端摘要

`doctor log --service api --since 15m -f summary` 在终端输出采集状态、查询范围、各查询的匹配事件数、扫描 Pod 数和采集缺口；证据目录与 manifest 路径同时返回。摘要沿用公共长度限制，多 ID 查询超出部分仍完整保存在 `output.json`，原始日志、时间线和详细采集记录留在证据目录。

部分成功时，摘要保留已获得的匹配事件数和扫描 Pod 数，并分别展示对象关联缺口与日志采集缺口。
关联缺口沿用 Data 证据中的 Service、查询身份或数据来源及失败原因，表示依赖这些身份匹配的日志可能遗漏；
采集缺口表示部分来源或时段没有完整日志。两者都不抹掉已取得的日志，但限制完整时间线和排除性判断。
终端与证据目录中的摘要均解释这些限制；日志状态、数量和缺口优先于环境信息展示，使
`collect -f summary` 的有界子摘要也保留成功证据与失败原因。`partial` 状态与退出码保持原有语义。

匹配事件数不是错误数，零命中不代表服务正常；查询失败和部分采集会保留状态及原因。多个 ID 可能共享同一批 Pod 日志，因此摘要按查询展示，不累加成唯一日志总数。

`-f summary` 不接受 `-o`。需要完整机器可读输出时使用 `-f manifest`；需要指定持久化目录时使用 `-f manifest -o <目录>`。

## 代码归属

| 文件 | 职责 |
|---|---|
| [window.ts](../../src/collect/log/window.ts) | 时间窗口规则：显式参数、Data / Trace 贡献、padding 与默认策略 |
| [data-window.ts](../../src/collect/log/data-window.ts) | 从 Data Evidence 提取贡献与来源，保留无效贡献原因 |
| [trace-window.ts](../../src/collect/log/trace-window.ts) | 把本地完整 Trace span 范围转换为窗口贡献 |
| [request-workloads.ts](../../src/collect/request-workloads.ts) | 调用 Extension，选择并合并本次请求的 Workload |
| [fact/inspect.ts](../../src/collect/log/fact/inspect.ts) | 共享实例发现，按请求投影 Facts 与采集缺口 |
| [probe/service.ts](../../src/collect/log/probe/service.ts) | 调度日志读取，匹配内容并保留各来源证据 |

窗口贡献的适配归日志消费方；窗口规则不读取归档或输出日志。Workload 选择不解释 Pod Fact 的内部结构。

### 从已采集的 Pod 日志补充关联

按业务 ID 查询且缺少 Trace 或已选日志源的归属时，Service 可用 `logs.correlate` 逐行读取本轮通过实例校验的自身 Pod 日志。
回放只使用原窗口内的本地文件，按输入分别处理。指定 Pod 或容器、无业务 ID 时跳过此步骤。
插件返回可归档的 Trace ID、目标 Service 的身份及证据、关联缺口。只有缺少既有身份且候选唯一时，
Core 才把证据交给已选日志源核验。插件应限制候选数量并排除其他请求的记录。

Collect 同时选择 Trace 和 Log 时，对首次未解析到 Trace ID 的输入统一补采一次。原始查询结果和缺口保留，
补采不会改变日志窗口或重新扫描 Pod。单独执行 Log 只记录关联，不发起补充 Trace 查询。
