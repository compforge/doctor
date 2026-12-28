# Extension：Command 与能力提供方的扩展协议

## 理念与概念

Extension 是 Core、Plugin、Service 或本地适配器向 Command 提供数据或执行能力的通用注册机制。
提供方在 `ExtensionRegistry` 中按 namespace 注册，Command 按 kind 发现并调用；kind 约定具体函数语义。
需要 Target 访问的 Service Extension 使用 `run`、`access` 与受限上下文。
静态知识直接由 Plugin/Service 的 `Knowledge` 声明，不通过 Extension 发现或调用。

通用注册只规范提供方身份、实现身份和 kind 的发现；具体 kind 规范调用、权限和输入输出。提供方自由组织资源并实现函数，Command
拥有自己的执行流程，自由决定在何处调用、如何组合结果以及如何处理失败。

一个 Service 可以提供多个 kind 的 Extension，一个 Command 可以使用多个 kind；同一个 kind 也可以被
不同 Command 复用。kind 按领域操作划分，不与 CLI 命令一一对应。

| 概念 | 职责 |
|---|---|
| Extension | 按 kind 声明并实现一个对外函数，包含实现身份和访问需求 |
| kind | 标识领域契约，约定函数语义、input / output、权限要求及错误语义 |
| Core / Plugin / Service / 本地适配器 | Extension 的提供方，组织资源与具体实现 |
| Command | Extension 的消费方，决定选择范围、调用时机及如何使用结果 |
| Core | 提供注册、发现、权限检查、受限上下文及资源生命周期机制 |

## 公共契约与代码归属

Extension、kind 及其对应的 input / output 契约统一定义在 Plugin SDK，Command 和提供方共同依赖：

```text
packages/plugin/src/
├── extension/
│   ├── index.ts          # Extension、ExtensionContext、公共声明校验与统一导出
│   ├── data-id.ts        # 按 Identity 查询业务事实与关系
│   ├── data-page.ts      # 按业务类型分页查询 Service 数据
│   ├── trace-resolve.ts  # trace.resolve 的领域契约
│   ├── facet.ts          # facet.summarize / facet.sample 的领域契约
│   ├── duration.ts       # duration.summarize 的领域契约
│   ├── health.ts         # healthcheck.* 的消费关系契约
│   ├── tenant.ts         # tenant.list / tenant.resolve / user.search 的领域契约
│   ├── mcp.ts            # mcp.configuration 的领域契约
│   ├── model.ts          # 模型目录、Backend 与推理的领域契约
│   └── workload.ts       # workload.probe 的领域契约
└── kubernetes.ts         # 复用现有 CapabilityAccess
```

公共注册接口见 [extension/registry.ts](../../packages/plugin/src/extension/registry.ts)；Service 的目标访问型接口见 [extension/index.ts](../../packages/plugin/src/extension/index.ts)：

```ts
interface ExtensionRegistration {
  readonly id: string;
  readonly kind: string;
  readonly description?: string;
}

interface PluginOperation<Input, Output> {
  readonly access: CapabilityAccess;

  run(context: PluginContext, input: Input): Promise<OperationResult<Output>>;
}

interface Extension<Input, Output> extends ExtensionRegistration, PluginOperation<Input, Output> {}

```

Target 访问型 Extension 返回统一信封，空数据也必须有摘要声明：

```ts
interface OperationResult<T> {
  readonly data: T;
  readonly summary: Summary;
}

interface Summary {
  readonly title: string;
  readonly text?: string;
  readonly fields: readonly { readonly label: string; readonly path: readonly string[] }[];
}
```

`Summary` 定义在 `@compforge/harness-common`，也用于 Fact、Observation 和 CommandResult。
`path` 相对伴随的数据，空路径表示数据本身；生产者可通过 `text` 返回本次结果的纯文本描述，与字段投影共存；仅需文本时使用 `fields: []`。
结构化 data 是程序消费契约，文本用于阅读，不作为后续逻辑的数据来源。
提供方可用 `withSummary(summary, run)` 包装静态字段选择，动态结果也可直接返回信封。
`PluginOperation` 与 `OperationResult` 位于 `packages/plugin/src/operation.ts`，只描述调用，不提供资源发现或注册。
宿主 `invokeOperation` 统一校验信封，`invokeExtension` 使用同一实现；领域消费方继续校验 `result.data`，
再由 Command 选择要持久化的结果和摘要。Extension 的结果类型沿用 `ExtensionResult` 导出。

流和 runner 仍保留其资源协议。摘要只选择状态码、身份等元数据；投影不会读取 getter、消费流、
执行 runner 或展开整个对象。case runner 创建在返回后不检查取消，以便生命周期所有者总能接手清理；
该调用点单独校验信封。摘要不得引入后台调用或改变资源释放时机。

id 在所属 namespace 内唯一，kind 是提供方与消费方共享的契约标识。相同 kind 可以有多个
实现；消费方根据自己的领域规则决定选择一个、调用多个或拒绝歧义，不能默认按注册顺序取第一个。

namespace 是 Extension 声明的字符串作用域，与提供方 Service 的身份独立。未声明时，宿主按注册
位置默认使用 `core`、`local`、`plugin/<plugin-id>` 或 `plugin/<plugin-id>/service/<service-name>`。
Service 可为自己的 Extension 显式声明产品或其它 Service 的 namespace；宿主保留原提供方的上下文绑定，
发现按 namespace 匹配，执行权限和客户端仍来自该提供方及操作的 access 声明。

路径段以 ASCII 字母或数字开头，其余字符允许字母、数字、`.`、`_`、`-`；区分大小写，不接受空段、
空白、前后斜杠或 `.` / `..` 段，也不自动规范化。使用 `extensionNamespace(...segments)` 生成路径。

Registry 以 `namespace + id` 判重，与 kind 无关。`extensions(kind)` 返回全部匹配操作，
`extensions(kind, namespace)` 只精确匹配该 namespace；父子路径不隐式继承、覆盖或聚合。
namespace 只表达实现归属，不授予访问权限，也不自动决定业务统计范围。Overview 由 Command
根据 Service 选项精确选择产品或服务 namespace，执行时使用原提供方上下文，详见 [Overview](commands/overview.md)。

kind 保持开放字符串，各领域在 SDK 中组织自己的类型与校验，不建立中央 ExtensionContracts 映射或
封闭枚举。新增 kind 不需要修改 Core 的通用发现与调用机制。accepts、provides 等匹配信息属于需要它们
的具体 kind，不作为所有 Extension 的强制字段。

TypeScript 泛型帮助双方表达类型，但不能证明动态加载的实现符合契约。注册时校验公共声明，消费方在
领域边界校验 kind 的声明和输出；单靠字符串匹配不能省略校验。

共享 Case 资产通过 `Service.cases` 贡献，每个来源组合离线 `load`、可选运行时 `produce` 与 `runner`。
Case source 是 Service 资源；其 `CaseProducer` 和 `CaseRunnerFactory` 直接实现 `PluginOperation`，
不携带 Extension 的 id、kind 或 namespace。来源身份由 `{ service, source }` 表达，操作只声明自身权限与契约。
Core 内置与本地 YAML 直接实现离线目录接口；加载目录不创建 runner 或访问环境。

错误定义放入 `Knowledge.dictionaries`，由通用 `doctor knowledge lookup` 展示和查找。
契约与接入方式见 [Knowledge](commands/knowledge.md)。

## Command 如何使用 Extension

Command 保持 Prepare → Execute → Finalize 的生命周期。Extension 的调用嵌入 Command 自己的流程，
不为它建立额外的执行计划或工作流。

1. **声明与发现**：Core、Plugin 顶层、本地适配器和 Service 均注册实现。Registry.extensions(kind) 按 kind 返回 namespace 与实现；
   发现只读取声明，不调用 run，不初始化业务 Client。
2. **Prepare**：Command 按本次输入和提供方范围选择所需扩展；读取 Extension.access 声明，不预检所有可能的访问路径。
   已选实现可以保存在 Command 自己的 Prepared 中；允许按命令契约发现依赖和补齐身份，真实请求仍在执行阶段审批后触发。
3. **Execute**：Command.run 执行自身逻辑，在需要的位置通过宿主调用 Extension.run。Command 决定输入、
   调用顺序、并发、分支、重试与结果组合，并遵守对应 kind 的调用前提和错误语义。
4. **Finalize**：Command 将本次结果交给序列化与渲染。Finalize 消费已取得的本地结果，不继续调用扩展取数。

prepare 确定已知的声明范围，不要求预先列出完整执行路径。每次操作由宿主检查所属扩展的声明边界，
目标系统通过实际请求判权；未使用的备用路径不会阻断当前路径。

不同 Command 系列保持自己的执行模型。Collect 的 Inspect、Probe、Detector、Evidence 与预算由 Collect
拥有。

命令扩展注册在 `extensions`，共享 Case 来源注册在 `cases`，数据源注册在 `dataSources`；纯 Evidence 分析放在
`detectors`，Service 按需检查注册 `inspect.probe` Extension。配置和日志采集通过
`logs` 显式加入 Core 通用日志采集；配置文件通过 `Service.dataSources` 中的静态
`fileDataSource(path, { workload, access, resolve })` 声明。`resolve` 在客户端初始化时获取
Pod/Container，Catalog 加载无 I/O；`inspect --field config` 读取文件并查询 Pod env。
文件源直接作为成员，不使用 Store 的 `id/kind/source` 包装。旧 `configurationInspection` 已移除。

## 权限、上下文与资源

CapabilityAccess 声明具体实现的访问需求，prepare 无需执行函数即可读取。命令按本次实际选择的扩展
及自身动作确定访问边界，同一 Service 或 Plugin 中未参与的扩展不会扩大访问范围。

不汇总所有候选权限作为调用门槛，也不把权限并集交给每个实现。ExtensionContext 只提供该次调用需要的配置、受限
访问、取消信号和资源管理能力；当前实现复用 PluginContext。调用复用宿主已有的权限、Client 与清理机制。

临时资源随调用作用域回收，共享 Client 由根执行生命周期管理。扩展不能关闭借用的共享 Client；失败、
取消和正常返回都必须保留正确的资源所有权。结果归属应保留 Service 与具体实现 ID，便于追溯来源。

## 领域操作

| kind | 输入 → 输出 | 消费方 |
|---|---|---|
| data.id | Query 列表 → 逐项 Fact 获取结果 | Data |
| data.page | 类型、租户条件与分页 → items、page、pageSize、total | Tenant |
| request.workloads | `{ bizId }` → Harness Common 的 `Workload[]`，可显式指定所属 Service | Collect Inspect、Log、Eval |
| trace.resolve | 不透明输入 ID（业务 ID 或 trace ID）→ 一条或多条 Trace 定位结果，包含来源与解析类型 | Trace、Log，以及调用它们的组合命令 |
| facet.summarize | 时间窗口、租户、预算 → Facet 汇总 | Overview |
| facet.sample | Facet、Entry、窗口、数量 → 代表业务 ID | Overview |
| duration.summarize | 窗口、租户、预算 → 毫秒耗时分布与样本覆盖 | Overview |
| tenant.list | 无业务入参 → 启用租户列表 | Tenant、Model/Chat、Eval、Perf |
| tenant.resolve | 显式租户 ID 或名称 → 租户身份 | Tenant、Model/Chat |
| user.search | 租户、关键词、分页 → 启用用户页 | Eval、Perf |
| mcp.configuration | 超时预算 → MCP server、工具与连接配置投影 | MCP |
| model.query | 租户 Identity、模型类型 → 模型列表 | Model、Chat |
| model.backend.inspect | 模型 → Backend 公共身份或不存在 | Model |
| model.backend.validate | 模型、超时预算 → 校验响应 | Model |
| model.invoke | 推理目标、路径、请求体、超时预算 → 完整响应 | Model |
| datasource.vdb.inspect | 无入参 → VDB 连接配置与来源 | Store |
| workload.inspect | Workload 实例 → 实例级 ValueFact 列表 | Inspect |
| workload.probe | Workload 实例 → 类型化 Observation | Inspect |
| service.downstreams | 可选业务 ID、消费方实例 → 当前下游关系与网络入口 | Health deps |
| healthcheck.* | 显式检查：健康结论与证据，或 Case 消费关系 | Health |
| model.stream | 推理请求、取消信号 → 响应头与可读字节流 | Chat、Model Performance |

`data.page` 的记录采用 Common `Value`，Service 声明对应 `ValueCodec`，负责查询、字段投影以及主动缩减。
宿主通过 `serializeValue` 保存记录 JSON 与摘要，并校验整页记录（含摘要）的累计字节数；分页元数据不计入预算。
超过预算或 codec 无法还原记录时，本次 Service 查询明确失败，宿主不裁剪业务对象。Service 主动缩减记录时
保留原始总数并声明截断原因；截断不是自然页尾，也不保证后续翻页可取回遗漏记录。

Facet 描述可汇总、可下钻的数据维度，由 Overview 展示并按需采样；Duration 独立提供耗时统计。
`healthcheck.*` 的 kind 声明 scope；`execution: "probe"` 返回健康结论与证据，`execution: "cases"` 返回共享 Case 来源和消费方 Workload。

Trace 按 Service 顺序尝试未解析的业务 ID，保留来源并按业务 ID 与 trace ID 去重。Overview 按 Service
关联汇总和采样，分别检查两次操作的访问需求；仅提供汇总的 Service 也通过 Overview 展示统计。
这两个领域均要求每个 Service 对同一操作提供一个实现，重复声明在消费时报告歧义。

目录操作分别声明访问需求，消费方按实际需要调用，每次调用结束后释放受限上下文。
用户选择属于 Command：Plugin 返回租户或用户候选，Command 决定提示、分页和取消。
MCP 配置扩展负责把私有来源投影为公共 server/tool 契约，Command 根据投影完成目标选择与协议探测。
配置读取与 gateway 探测使用各自的权限上下文，避免把 Command 的访问需求扩散给配置提供方。
目录按所需操作发现候选，支持显式 Service/Extension ID 选择；MCP 按 Service 选择唯一配置实现。

模型目录、Backend 信息读取、主动校验与推理分别选择实现、检查访问权限。Backend Inspect 只返回公共
身份；验证调用在 Probe 中执行，厂商配置与凭据由 Service 自己解析。Command 可把独立操作组合成本地
使用接口，跨 Service 接缝传递的仍是对应 kind 的输入输出。

流式响应以 body 的终态作为调用结束：宿主在收到响应头后继续保留受限上下文，逐次读取上游流以
保留背压，并显式传递读取错误和取消信号。正常结束、消费方取消、请求取消及父命令取消都会触发资源释放；普通
查询和非流式调用在结果返回后释放。只提供流式或非流式推理的 Service 可供相应消费路径单独使用。

## 接入示例：Data 使用 data.id

Data 使用 [data.id](../../packages/plugin/src/extension/data-id.ts) 接入这套协议：

- input 是 Query 列表，每个 Query 保留 Identity、约束和预算；output 按 Identity 返回 collected / failed outcome。
- accepts、provides、expands 描述此 kind 的输入匹配和可能产出的 Fact / Relation 类型。
- Data 的 CommandSpec.prepare 选择实现并保留声明边界，run 才创建受限上下文和调用取数。
- Data 继续负责批量、Relation 遍历、预算、逐项失败隔离、结果投影与诊断；原生扩展无需数据库式 target。

Data 按 Service 归属查询与结果，因此每个 Service 只选择一个 data.id 实现，多个实现会报歧义。

Data 的具体行为见 [Data 汇集诊断](commands/data.md)；Plugin 的加载、分发与信任边界见
[Plugin](plugin.md)，Command 生命周期见 [Command 生命周期](command.md)。

Case 来源的 `runner` 声明协议兼容性、端点和请求身份需求，发现时校验元数据，调用时创建
runner。Command 在主动请求审批后调用创建函数，并持有访问上下文直到 runner 生命周期结束；
Harness 调度 setup、逐次 run、deactivate 和 cleanup。创建期间发生取消时，已创建的 runner 仍交给
生命周期所有者清理。

### 实例事实与共享证据（Plugin API 31）

完整 Inspect 先发现本次选中的 Workload 实例，汇入 Service 静态声明的 `endpoints`，
再对每个匹配实例调用 `workload.inspect`。扩展通过 `provides` 声明本地 kind，
通过标准调用信封返回 `ValueFact[]`。每次调用中每种 kind 至多一个值，实例结果上限 1 MiB。
Core 校验并保存整批数据，记录 Service、扩展 ID、实例、schema 版本和证据路径。
某个实例失败时记录采集缺口，保留其它实例的结果。

例如，下面的扩展从实例配置发现依赖。示例中的 `readAddress` 由 Service 实现并按需声明 access。

```ts
const storage: WorkloadInspectExtension = {
  kind: "workload.inspect", id: "storage", workload: "worker",
  provides: [ENDPOINTS_KIND], access: {},
  run: withSummary({ title: "Storage", fields: [] }, async (context, { instance }) => {
    const address = await readAddress(context, instance)
    return [endpointFact([endpointFromUrl(address, { name: "storage" })])]
  }),
}
```

Probe 通过 `readEndpoints(context.evidence, { service: "worker" })` 读取已选 Service 的静态和动态地址。
省略筛选条件可以读取本次范围内所有地址。需要引用来源时使用 `selectFacts(context.evidence, { kind: ENDPOINTS_KIND })`，
可继续按 `workload`、`instanceUid` 筛选。只贡献允许共享的地址和元数据，禁止包含凭据、签名 URL 或原始配置。
读取操作不会触发其它 Service 的执行，也不会自动访问发现的地址。

API 31 将 SDK 类型 `ServiceEvidence` 改为 `Evidence`，Probe 从 `context.evidence.facts` 读取上游事实。
`inspect.probe` 只需 Context，`workload.probe` 的输入只保留 `instance`。
`data.id` 仍通过 Query 接收身份、预算、约束和关联结果，Context 可读取此前已完成查询的证据。
Detector 直接接收 Evidence。旧版 Plugin 需迁移并重新构建。

### 实例探测

一个 Service 可提供多个 `workload.probe`，各自声明稳定 ID、Workload 名称、Observation 定义和访问权限。
Command 在 Inspect 完成后按实例调度，校验返回值并保存不可变 Observation；实例探测失败独立记录，
取消时停止后续实例。访问上下文在该探测函数的实例批次结束后释放。

Probe 使用 `defineObservation({ kind, schemaVersion, codec })`，其中 `ValueCodec<T>` 提供
`encode(value): JsonInput` 和 `decode(json: unknown): T`；`T` 实现 `Value.summary(): Summary`。
`defineWorkloadProbeExtension` 的作者侧 `run` 返回 `{ value, status, reason? }`，由工厂生成标准调用信封，
不再另外声明 `withSummary`。Plugin 可以使用嵌套对象、动态 Map、数字、布尔和数组，领域校验由 Codec 负责。
Core 先把编码结果规范化为 JSON，再检查大小预算，通过 decode 验证业务结构并取得摘要。

Value 和 Codec 方法必须是纯数据操作，不访问网络或申请资源；外部访问仍归 Probe，跨值判断仍归 Detector。
归档只存编码后的完整 JSON、kind/schemaVersion 和已生成的 Summary，不序列化实例方法。
普通历史阅读只使用原始 JSON 和采集时保存的 Summary，不调用当前 Plugin，也不重新计算摘要。
需要恢复运行时行为时，调用者显式选择匹配 kind/schemaVersion 的 Codec；恢复不依赖当前 Service/Probe 注册。
缺少 Codec 或解码失败不影响原始数据和已保存摘要的读取。
JSON 格式不兼容时提升 schemaVersion；仅增加运行时方法无需改变归档版本。
Plugin API 20 只接受 Codec 声明，移除 TypeBox schema、Core 的 additionalProperties 校验和旧编码分支。

Value/Codec 是独立于 Command 的 harness-common 数据契约。harness-common 的 `serializeValue` / `deserializeValue`
可直接用于嵌套对象、数组等复合数据；只有明确保存、恢复数据的边界需要使用它，不要求所有命令输出都实现 Value。
Resource 等领域模型继续由各 Command 拥有，复用 SDK 的 JSON 规范化与合法性检查，不改变为 Value 的子类。
编码输入 `JsonInput` 允许对象属性为 undefined，Core 递归省略这些属性，协议中表示“未提供”；
显式 null、false、0 保持原值。规范化后的 `JsonValue` 不含 undefined，保存、大小检查和 Codec 校验使用同一份数据。
顶层 undefined、数组中的 undefined 和稀疏数组仍拒绝，避免位置或含义变化；Date、Map、自定义实例由 Codec
显式转为约定格式，函数、符号、循环引用和 accessor 不进入归档。这里保留的是协议数据语义，不是 JS 属性存在性。
业务必填字段在省略后是否缺失，由 Codec 判断；Core 不增加一套字段 schema。
Summary 的 path 指向编码后的 JSON。Workload Observation 单条数据预算为 1 MiB。

`datasource.vdb.inspect` 通过 Service 与 `dataSource` ID 绑定 VDB 声明，每个数据源选择唯一实现。
目标解析使用 Extension 自己的访问权限，返回后释放调用上下文；Store 负责后续连接和诊断。
返回值可携带连接凭据，校验错误只报告字段名。共享 Client source 与目标解析 Extension 是互斥的访问入口。

`healthcheck.*` 与共享来源的 `produce` 均通过标准 `run` 返回 `{ data, summary }`，分别提供消费关系和
运行时 Case 数据。Health 按关系定位提供方，再根据 `Case.input.protocol` 从消费者 Pod 执行检查；扩展自身
不负责探测编排。两次调用独立使用所属 Service 的访问权限与上下文，具体流程见 [Health](commands/health.md)。

## Core builtin 数据源健康

`core/opensearch-health` 注册为 `datasource.health`，实现位于 `cli/src/datasource/opensearch`。
它是 Core provider，使用公共 `ExtensionRegistration` 参与发现；其 Core 内部调用契约接收已经准备并授权的
Search client 和取消信号，不另建 PluginContext、连接或凭据解析路径。Service 只声明 DataSource 及依赖。

`store`、在线 `trace` 和 `health` 复用同一探测及 Detector。每次探测最多 10 秒，串行读取 cluster health、
节点磁盘、实时水位、索引写保护、分片与 cluster stats；某项失败保留其它证据。查询超时停止后续读取，
底层未结束的请求由借用 client 的命令生命周期清理。一次命令对同一准备好的 client 复用一个快照。
采集状态与健康结论分开：完整取得 red 状态仍是成功采集，权限不足或超时则保留缺口。

在线 trace 在使用数据源解析 ID 时就取得附带健康证据，0 span 或解析无结果时仍交付；它不改变原有 trace
采集结果。附带证据进入独立 Artifact、HTML 和 views.json/views.txt。离线 trace 不触发网络探测。
健康异常只能提示可能的存储链路原因，不能证明指定请求未产生或未上报 span。

### Workload Probe 执行结果（API 21）

`defineWorkloadProbeExtension` 的 run 返回 `{ value, status, reason? }`。Value 的 summary 和 codec
仍负责展示与序列化；status 记录本次实例采集是否完成。`partial` 与 `unavailable` 必须附带 reason，
并保留已取得的 Value。规则评价仍使用 `ServiceDetector.detect(evidence)`，不增加逐规则结果协议。

Plugin API 22 将 Value、ValueCodec、Summary 和 JSON 契约移到 `@compforge/harness-common`。
Core 与 Plugin 直接声明 common 依赖并从该包导入；Doctor Plugin SDK 不再导出这些符号。
PluginClientContext 可提供宿主 DEBUG logger；数据访问适配器可将它传给 DataLoader，普通执行保持安静。

### 按请求选择 Workload（Plugin API 30）

`request.workloads` 接收 `{ bizId: string }`，在 Extension 的标准返回值中以 `data: Workload[]` 交付完整声明，附带 `summary`。
省略 `service` 表示归属提供方；跨 Service 使用当前 Catalog 的规范 Service 名。例如控制服务可以返回
`{ name: "runtime", service: "worker", platform: "kubernetes", location: { kind: "resource", resource_kind: "Pod", name: podName } }`。
提供方需要纳入自己的常驻 Workload 时，也在结果中返回相应声明；固定服务可使用 `allRequestWorkloads()`。

同一命令内，每个 biz ID 和 Kubernetes 目标只解析一次。提供方及结果中各归属 Service 使用请求内声明；
其它 Service 的 Inspect 沿用静态声明。按 ID 自动采集日志时，归属 Service 需要声明 `logs`。
返回空数组表示该提供方没有相关 Workload；未知归属、同一归属下重名且定义冲突、查询失败都会记录该 ID 的采集缺口。
Inspect 在 Evidence 中按提供方记录本次返回的 Workload，包括空数组。只有请求范围包含的 Workload 才调度对应的 Probe；已选 Workload 的 Pod 无法读取时仍记录缺口。证据完整度与访问原因见 [Collect 采集结果](collect.md#采集结果)。
批量输入分别保留目标与证据。无 ID 时使用静态目录。

多 biz ID 的结果分别保存，实例发现可取并集，但每个请求的 Probe 和 Evidence 只消费自己的 Workload 子集。
日志内容关联仍通过 logs.identityRelations，错误模式仍通过 logs.errorPatterns 声明。
