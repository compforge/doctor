# Data 汇集诊断

## 理念 / 概念

`doctor data` 按业务 ID 汇集关联证据；`doctor tenant` 按业务类型浏览租户数据。两种入口共享
Service 发现、访问准备、执行与证据交付。Core 定义接口规则并汇总结果；业务类型、字段及查询含义由
Service 提供，Core 不维护业务类型枚举。

业务 ID 的关联范围由现场证明的 Identity 关系逐步形成；类型查询的范围由 Service 的静态声明解释。
两者都保留来源、读取范围与失败信息，使结果可以离线复查。

```mermaid
flowchart LR
    I[输入业务 ID] --> Q[按 Identity 生成 Query]
    Q --> P[Service 查询数据源]
    P --> E[Core 校验并保存结果]
    E -->|Relation 发现新 Identity| Q
    E --> F[按输入投影并冻结 Evidence]
    F --> D[Detector 判断]
    D --> R[报告与原始证据索引]
```

Core 负责选择 Service、调度 Query、去重、预算和结果归属；Plugin 负责识别业务对象、访问数据源、
解释记录与关联。一次 Query 可以使用多条 SQL 或多个 API 完成查询，但输出的 Relation 只描述当前
Identity 的出边；后续 Identity 的查询由 Core 调度。这样业务适配能利用批量访问，整个采集的范围和
容量仍由同一个命令管理。

采集结果同时记录领域事实和获取这些事实的过程。`collected` 表示 Query 返回了可接收的证据，来源失败、
缺失或截断仍会影响 证据不足 Finding；业务成功与否由 Detector 或后续分析依据事实判断。不同 Service 的记录
可能取得于不同时间，报告保留来源和观察时间，让读者能识别证据覆盖与时序限制。Detector 和 Render
消费已冻结的 Evidence，避免在解释和展示时继续查询现场，使同一份结果能够离线复查。

### 类型查询与分页

Tenant 使用共享的 `data.page` 协议查询指定租户的数据；类型注册、租户过滤及分页规则见
[Tenant 数据查询](tenant.md)。`doctor data` 的命令界面只提供业务 ID 查询，不提供租户或类型选择参数。
`data.page` 表达分页返回，不使用暗示返回全部数据的 `data.list` 命名。

### ID 查询与事实

`doctor data [biz-id...]` 汇集一个或多个业务 ID 在当前 Plugin 中的关联数据，ID 也可通过重复
`--biz-id` 传入。它不是通用 SQL 控制台，也不在
`collect/data` 写死 Plugin、Service 或业务对象：每个 Service 通过 Plugin 的 Service Catalog 声明自己的
`data.id` Extension，声明 `accepts` Identity 类型、`provides` Fact 类型及访问权限。Extension 接口、kind
及输入输出契约定义在 `packages/plugin`，业务解析与查询实现归 Service。

data.id 的 input 是 Query 列表，output 是逐 Identity 的 collected / failed outcome。成功 result 的
`resolution` 表达对象解析，`sources` 区分成功取得、确认不存在、查询失败与未采集；`missingEvidence`
补充证据缺口，`truncated` 表达容量截断。命令状态使用 Query 执行结果和来源获取状态，已解析 ID 的部分采集仍返回 partial。
`facts` 承载可独立消费的稳定信息：

- `ValueFact`：每个 kind 至多一条，适合配置、汇总等单值；value 内部 shape 由 Plugin 决定。
- `RecordFact`：同 kind 可以返回多条，每条有稳定 `recordKey`；业务私有 record 内部 shape 对 Doctor 不透明；SDK 定义的标准 `collect.window`
  由 Log 按[自动采集窗口契约](log.md#自动采集窗口)消费。Data 引擎不推断业务时间。HTML
  将每个 RecordFact 作为一行，先对全部行做关键字过滤，再分页渲染。
- `RelationFact`：可选通过 `expands` 声明目标 Identity kind，并返回已由现场数据证明的关联。一个 Service
  可以同时提供领域 Fact 与 RelationFact，目标 Identity 也可以交给后续 Service 查询。

Identity expansion 由共享 Inspect 执行，Data、Tenant 与 Log 可按各自声明的范围调用；需要规范 `trace_id` 的
Trace 使用 `trace.resolve`。Log 的独立关联查询与本轮复用见 [Log](log.md#对象关联日志)。

具体 Plugin capability 自己解释 Service 环境、建立数据库访问并执行固定查询；Catalog 的 Inspect 契约
只回答“能贡献什么业务数据”，不会把 Database client 或业务连接规则注入 Plugin。

## 租户归属关系

可证明业务 ID 所属租户的 `data.id` 扩展在 `accepts` 中声明 `biz_id`，在 `expands` 中声明 `tenant_id`。
SDK 的 `TENANT_OWNERSHIP` 约定以下直接关系。仅在确认整个输入的租户归属后返回，不能从截断的样本猜测。

```ts
{ factType: "relation", schemaVersion: 1, kind: "belongs_to_tenant",
  from: query.identity, to: { kind: "tenant_id", value: tenantId } }
```

[Collect 的 Tenant](collect.md#tenant-保持独立聚合粒度) 只读取输入 ID 的直接归属。关联对象的租户、
记录里的同名字段和仅供展示的 identifiers 都不能替代该关系。
同一轮扩展共享轮次开始时的上游证据。这样增加同轮其他提供方时，同一目标、约束与上游证据下的
查询仍可复用。后续轮次能读取已有轮次的结果。

## ID 查询流程

1. `CommandSpec.prepare` 解析 biz ID 和 Service 范围，按 kind 选择 Extension，检查命令自身的环境访问
   与所选 Extension.access。此阶段不调用扩展 run，不查询业务数据、不初始化业务 Client。
2. `CommandSpec.run` 为各扩展建立独立的受限上下文，并调用 `run(context, queries)`。多个 ID 共享批次
   访问和扩展遍历，再按每个输入沿有向 Relation 可达的结果分别执行 Detector。原生扩展自行
   取得数据，不要求声明或返回数据库连接目标。
3. 将原始 ID 放入去重 work queue。只要队列发现新 Identity，就调度所有接受该 kind 且尚未查询过它的
   Relation provider；新的 Relation 再把目标 Identity 加入队列，因此扩展不依赖 Service Catalog 顺序。
   扩展时取得的 query result 同时作为该 Service 的数据贡献。
4. expansion 链完成后，所有 Service 都进入 provide 阶段并消费最终去重 ID 集合。Service 在 expansion
   阶段已经查过的 ID 直接复用，只补查后续 Relation 新增的 Identity。
5. Command 将 capability 返回的 query result 保存为带状态的 Evidence，其中 Facts 可供后续 Probe 复用，
   并与访问准备阶段的 Inspect Facts
   一起形成 Evidence；`doctor data` 当前没有额外现场取证动作，因此不产生 Probe Observation。
6. Command 装配 Plugin 提供的纯 Detector 分析 Evidence，形成 Finding（含证据不足判断）；Render 汇总解析方式、
   规范 ID、服务数据和诊断结论。HTML 中的业务 Fact 逐条形成行，支持对全部记录做关键字过滤后再分页；
   批量 HTML 仅在最外层用 tab 组合独立报告。JSON 写入本地文件，并用 `groups` 按原始 ID 分组。
7. 单个 Service 配置、连接或查询失败保留在该 Service 的执行结果中，其余已取得数据仍然交付。

## 终端运行摘要

使用 `doctor data <biz-id...> -f summary` 直接打印批量业务数据诊断的紧凑摘要，完整 Facts、
逐业务 ID 的诊断和 Evidence 仍保留在输出目录中。该格式不生成 HTML，不支持 `--output`；
它与其它格式使用相同的采集范围。

摘要显示输入业务 ID 数、已完整解析数量、总体状态，以及异常业务 ID 对应的状态、证据缺口和
Detector 原因。摘要用于快速判断本次批量采集是否完整，详细业务记录仍从 Evidence 的
`manifest.json` 和 Facts 索引读取。

## 关键设计

### Catalog 按 kind 发现 Extension，编排器不认识业务名

`collect/data` 只解释阶段和 `data.id` / `data.page` 协议，不 import `plugins/<plugin>` 的具体 Service。Plugin 通过
Catalog 决定哪些 Service 可扩展 ID、哪些只提供数据；服务 schema、关联键、连接规则和固定查询图留在
具体 Plugin。新增 Plugin 或 Service 不需要修改通用 data 编排器。

一个 Service 可以提供多个 kind。ID 查询选择 `data.id`；当前 ID 结果按 Service 归属，因此每个 Service
只接受一个 `data.id` 实现，多个实现明确报歧义。类型查询按 Service 与 `bizType` 区分提供方。

### Identity 关系驱动跨 Service 采集

Data 的采集依赖由能力声明和现场关系共同表达：`accepts` 声明 Service 能查询的 Identity 类型，
`expands` 声明可能发现的目标 Identity 类型，实际返回的 `RelationFact { from, to }` 证明具体对象间的
关联。Core 将新 Identity 交给接受其类型的 Service，调用顺序随关系展开形成，无需预先声明
“Service2 必须等 Service1”。`provides` 声明产出的 Fact 类型，不参与查询调度。

例如，Service1 接受 `biz_id` 并能扩展 `message_id`，Service2 接受 `biz_id`、`message_id` 并能扩展
`trace_id`。输入 `biz_id:a` 时，Service1 返回 `a → message_id:b`；Service2 查询 `a` 可以正常未命中，
返回 `collected`、未解析的 resolution 和空 Facts。Core 发现 `message_id:b` 后，再交给 Service2 查询，
由它返回 `b → trace_id:c`。这是对新 Identity 的查询，第一次未命中不会阻止这次调用。

这里表达的是查询键的发现与传递；要求某个 Service 消费另一个 Service 的完整 Fact 后才能执行，属于
另一个层次的前置依赖，当前声明没有表达这种契约。Service 的 `dependencies` 用于引用其他 Service 的
DataSource，`relationships` 表达 `managed-by`，两者均不决定 Data 采集顺序。

所有 Relation provider 共享一个按 Identity 去重的 work queue，Data Command 取得有界闭包后才进入
provide。这样 capability 无论以什么 Catalog 顺序注册，都能在其接受的 Identity 出现后运行。提供 Relation
的 capability 也可以同时提供 Fact；它在 expansion 阶段的查询结果会被 provide 阶段复用，避免为了角色
建模重复访问数据源。每个 Service/Identity 组合最多查询一次，扩展深度最多 8 层、Identity 最多 1000 个；
单批次最多保留 5000 个 Fact、序列化后最多 32 MiB。Command 在批量调用前给各 Query 分配剩余预算，Plugin 应在数据源
查询处尽早限流；Core 仍在 Evidence 入口执行最终截断并记录原因，从而隔离环和异常膨胀。

RelationFact 是 capability 数据结果的一部分；resolution 中的 identifier 只用于展示，不参与新 Query 的
调度。Core 校验 ValueFact/RecordFact kind 是否由 `provides` 声明、同 kind ValueFact 是否唯一、RecordFact
的 `recordKey` 是否唯一、RelationFact 的起点是否等于本次 Query Identity、目标 kind 是否由 `expands`
声明，并拥有去重、查询边界和后续调度。

### 每个 Query 只贡献当前 Identity 的出边

Identity 由 `kind` 和 `value` 共同确定。以请求关联任务为例，输入 `biz_id:r1` 时，Plugin 可以返回
`biz_id:r1 → request_id:r1`；Core 再查询 `request_id:r1`，由该 Query 返回
`request_id:r1 → job_id:j1`。即使 ID 字符串相同，通用输入与具体业务身份仍是两个不同节点。

Plugin 可以在一次数据访问中读到多层关联，但应将关系按当前 Query 的起点投影后返回。查询 `r1` 时
夹带 `j1 → artifact_id:a1` 会使该 Query 的结果校验失败；把这条关系的起点改写为 `r1` 则改变了关系
含义。保留真实端点，并由后续 Query 返回对应关系，才能让 Core 正确计算各输入的可达范围和查询预算。
双向关系分别由两端的 Query 贡献，Core 的 Service/Identity 去重保证环不会反复触发查询。

接入验证应把真实 Plugin 返回值送入 Core 的结果校验与展开入口，检查别名解析、多层关系、共享节点和
环均能形成完整证据。只测试仓库查询或关系生成函数，无法发现 Plugin 与宿主对 Query 范围的理解差异。

### ID 是不带类型的输入，类型来自证据

用户无需先知道业务 ID 的具体类型。每个 capability 以
自身稳定关系尝试解析，并在 query-level resolution 中记录 `inputId`、`resolvedAs` 和解析出的命名 ID。未命中是
证据缺口，不等于异常；只有数据库已经证明的业务不变量才形成 Finding。

### 访问准备与业务查询分开

Doctor 只确认当前环境和 Service 身份，并托管 port-forward 生命周期；Plugin 决定如何定位运行实例、解释配置、使用哪套
HTTP/DB client，以及这些 ID 应查询什么。Plugin 与 Doctor 同进程运行，这个接口是协作契约而非沙箱。
每个上下文只拥有对应 Extension 的声明范围，prepare 不批量预检 RBAC；实际操作前检查声明，再由目标系统判权。连接凭据只存在于
执行态；Inspect 适配入口仍可保留脱敏 target 描述，原生 Extension 不要求数据库字段。扩展的临时资源
随调用作用域回收，共享 Client 由根 finalize 关闭。

### 批量访问与独立诊断

Service Inspect 接收一批 Query，每个 Query 仍只有一个 Identity；逐项返回带 identity 的 collected/failed 结果，
不能依靠返回顺序关联。Core 按遍历轮次将同一 Service 的已知 Query 合并调用，Plugin 可按领域类型合并 SQL/API。
provider 始终接收 Query 列表，在批次内共享访问准备；底层需要逐条访问时，逐项保留失败结果。扩展中失败的 Query 也保留结果，
provide 不隐式重试。同一批次的容量预算共同生效，截断明确进入证据。

输入 ID 与查询 Identity 分开记录。多个输入可以共享一个后代 Query，但共享后代不会自动合并输入的诊断范围。
每个输入只沿有向 Relation 投影自己的查询结果，再生成独立 Artifact；批次 Output 保留逐 ID 状态和产物引用。

单元素列表同样经过整批 Inspect、事实投影和逐项诊断。采集引擎在共享事实冻结后推进各项的
Detector，投影不重新执行 Inspect，也不改变原始 Fact producer。JSON 与 Bundle 均保留
批次汇总和逐 ID 产物，输出结构不随输入数量变化。


### 与 Log 共用本轮查询

Data 和 Log 共用 `data.id` 的访问准备、Inspect、关系遍历及预算。Log 可以独立执行这些查询，
`collect --include` 只选择交付的证据领域。同一根 CommandContext 对同一 Target、Service/Extension、
Identity、约束和上游 Facts 的查询复用获取结果，未查询的身份继续补充。失败、截断和来源缺口随结果保留，
不会被复用标为完整，也不会被后续阶段静默重试。消费者仍按自己的预算限制保留内容。


## Plugin 查询与返回值

### Inspect 批量调用

`DataIdExtension.run(context, queries)` 返回 `ServiceInspectQueryOutcome[]`。每个输入 Identity 恰好有一个
collected 或 failed outcome，成功项携带原有 `ServiceInspectResult`；对象解析由 resolution 表达，精确查询确认不存在由 sources 的 not_found 表达。
Core 负责遍历、分批、去重和预算，Plugin 负责本 Service 的批量数据访问。provider 在整批开始时准备共享
Client / Repository，按数据源能力合并或逐条查询，并隔离各 Query 的查询失败。共享准备失败可拒绝整次调用，
由 Core 为本批每个 Query 记录失败；取消信号继续向上传播。单 Query 是一个元素的列表，空列表不访问外部资源。


### Fact 的摘要展示

`ValueFact` 和 `RecordFact` 可声明 `summary`，由 Service 选择标题与字段标签。
每个字段的 `path` 是相对于 `value` 或 `record` 的属性名数组；Core 只按路径读取已采集的值，
不猜测业务状态，不执行 Plugin renderer，也不复制一份字段值到展示声明中。
未声明展示字段的 Fact 仍进入证据索引。Data 摘要保留原始文件和 factPath，便于复核。


### Inspect 来源采集结果

Inspect 的 `sources` 保存来源读取结果，与业务 Facts 分开：`collected` 表示取得结果，
`not_found` 表示精确查询确认对象不存在，`failed` 表示查询失败，`not_collected` 表示没有执行读取。
失败可携带 toolbox 的 `errorKind` / `errorCode`；数据库空列表仍是成功查询，不转换为异常。
Core 保留这些结果、限制容量并投影给 Detector；确认不存在不降低采集覆盖率，失败和未采集才形成证据缺口。
来源结果与 Facts 共用 Query 的条目数和字节预算。失败 Query 也可以携带已取得的来源结果。

Service Detector 根据生命周期等业务 Facts 判断不存在是否符合预期，通过 `factPath` 引用来源结果和判断所依赖的生命周期记录。Core 不从资源名称或错误文案推断业务故障。

### Inspect 查询时间窗

Core 通过 `ServiceInspectQuery.constraints.timeWindow` 传递可选 RFC3339 绝对起止时间
`{ from?, to? }`，边界包含端点；关联 Identity 的后续查询沿用同一窗口。窗口约束历史事件，
不要求数据库记录和 Pod 当前状态提供历史快照。Plugin 决定事件类型、关联方式和容量限制。

Data、Inspect、Collect 支持 `--since`、`--since-time`、`--until-time`。绝对起点优先；
显式窗口缺省终点为准备开始时刻，相对时长从终点回推。Collect 在准备前解析一次，供 Log 和
Data/Inspect 共用；未指定参数时不注入公共默认窗口，Log 保留原有 6h/UUIDv7 策略。

事件采集应保留发生时间和实际采集时间；重复事件按发生区间与窗口相交保留，不能因最后一次发生
在终点之后而丢弃整个事件。缺失时间不能证明事件在窗口外。采集范围与截断应写入证据；
查询无返回不等于历史上没有事件，API 的保留期可能已经删除它们。
