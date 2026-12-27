# 数据源与客户端生命周期

DataSource 表达可复用的访问资源，Client 提供协议操作，Transport 管理访问路径；
它们不拥有业务 Query、诊断结论或报告。Plugin 的声明与 SDK 接入见
[Plugin](service.md#协议负责能力对接sdk-负责代码复用)，调用与资源归属见
[Command 生命周期](command.md#context-与调用归属)。

## 共享身份与访问边界

共享基础设施由根 CommandContext 的 ClientManager 持有，命令通过 `clients.get` 借用共享实例，
通过 `clients.create` 创建可提前关闭的独立 Client；两者都不授予根 Manager 的销毁权。
Service 的 `dataSources` 是访问声明的唯一清单，store 只是消费它的诊断视角，
db 与业务 Inspect 不依赖 Store 命令。声明自描述保持离线，运行时 DataSource 不作为 Fact 持久化。
中立生命周期归 TypeScript harness-common；协议 Client 与 Transport 归 toolbox。

DataSource 标识目标与访问配置并构造 Client；Client.initialize 按需解析配置，由 Transport 选择和准备访问路径，
Client.dispose 幂等回收自己拥有的资源。构造函数不执行外部操作，查询及其结果仍属于各次领域调用。
普通领域数据保存在相应模块中，不进入通用 Context 缓存。

Transport 生命周期覆盖借用它的协议 Client。OpenSearch / Redis / S3 复用根持有的 ServicePortForwardTransport，
端口转发选择、准备、失效与清理由 Toolbox 拥有；业务调用结束只关闭自己的 Client。OpenSearch 使用同一 Client
完成协议探测和查询，不再另建 probe 连接或把转发地址写回逻辑 endpoint；Host 与 TLS 身份保留原始目标。
OpenSearch 的访问装配位于 `datasource/opensearch/access.ts`：显式接收 ClientManager、取消信号和
诊断回调，返回协议访问与关闭入口；它不依赖 CommandContext、Collect Step 或归档布局。
`collect/shared/opensearch-access/preparation.ts` 负责适配 Command 作用域，将访问诊断、经过脱敏的
原始异常堆栈和清理失败转换为 Collect Evidence。连接失败是主因，清理失败单独保留；失败清理由
根 Manager 管理时，Finalize 继续报告清理错误。

Core 按目标环境组装 Toolbox 的 Pod relay provider，并在根 ClientManager 中首次需要时获取。provider
使用 Kubernetes access 的共享身份、namespace 和 relay 配置派生自己的 key。Pod relay 借用根 Kubernetes access
选择既有 Pod、启动中继，并按数据库地址共享端口映射。Plugin 的每次借用仍经宿主检查声明的 access。
借用方取消时仅结束本次等待，共享 relay 继续服务其他调用方，最终由根 Command 的 Finalize 回收。
OpenSearch 选择 Service 转发或回退到 Pod relay 时，先解析隐式 Kubernetes context，再按有效 context 借用访问资源。
Core 和 Plugin 对同一 kubeconfig、context 与 namespace 共用访问客户端。直连 OpenSearch 仅使用协议客户端。

通过 `context.clients.get` 创建的 Plugin 数据源可用 `tcpTransports(context)` 借用共享路径。根 Manager 按
Kubernetes 访问身份、环境、namespace 和 `pods/portforward` 授权声明隔离路径。独立打包的 Plugin
提供本包的 Transport 构造器，以便本包驱动识别路径并记录 TCP 结果。每个构造器在同一作用域复用一个实例，
Service 转发仍按实际目标 namespace 校验权限。取消单次调用不会销毁路径。

对未映射的同一 host 和 port，Toolbox 合并并发的首次 TCP 探测。确认连接失败后，30 秒内跳过重复直连，
允许调用方按自身权限尝试下一条路径。认证失败、查询失败和经本地端口转发的连接不会触发该直连冷却。
不同 Service 的协议会话和凭据仍独立，根命令结束后清除路径状态。

使用 `PluginMysqlClient` 的数据源可以沿用同一命令内、同一 Kubernetes 环境和 namespace 下同一 MySQL
地址的成功路由。一个客户端经 Pod relay 完成握手和鉴权后，声明了 relay 所需 access 的下一个客户端会先尝试
该路径。可回退的连接失败仍按既有规则尝试另一条路径，成功直连后恢复初始顺序。每个客户端分别建立连接并鉴权。
路由偏好在根执行内保存，不跨命令持久化。

S3 Provider 的 health/metrics HTTP 请求通过 Toolbox HttpClient 借用同一 Transport，Provider 只持有可请求的 Client，
不把逻辑 endpoint 当成本机可直连 URL。Provider 网络探测失败保留为失败证据，不降级成已确认的 generic-s3。

同一 DataSource 身份的并发调用等待同一次初始化；成功后复用 Client，失败后先清理部分初始化的资源，
再允许后续调用重试。身份包含影响访问的配置和凭据，不能使用对象地址。依赖客户端先获取，消费者后初始化；
finalize 等待所有初始化结束，再按相反顺序销毁，保证数据库先关闭、Kubernetes 通道后停止。
开始销毁后拒绝新获取，即使某个客户端清理失败也继续处理其余客户端。

Plugin 工厂接收独立的 PluginClientContext，其 signal 和受权限约束的 infra 属于根执行树，不能捕获
某次 capability 调用的上下文或 dependency handle。子调用只清理自己的临时资源。直接嵌入 CommandSpec 的
宿主同样负责在整棵调用树结束后调用根 Context 的 disposeClients；CLI 在 finalize 中统一完成此操作。
