import type { Client, ClientKey, DataSource, Service, withAccessTracer } from "@compforge/harness-common";
import type { DatabaseIdentity } from "./database";
import type { KubernetesAccess } from "./kubernetes";
import type { ServiceEndpoint, ServiceDataSourceDependency } from "./service";

export interface PluginSearchAccess {
  /** The host binds the index and owns connection/auth/cleanup. */
  search(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>>;
}

export interface ResolvedServiceDataSourceDependency extends ServiceDataSourceDependency {
  access: {
    kind: "opensearch";
    search: PluginSearchAccess;
  };
}


/**
 * Doctor 在一次 capability 调用中确认的运行态事实。
 *
 * Plugin 拥有业务目标与数据语义；Kubernetes 传输和 port-forward 生命周期由 Doctor 托管。
 * Plugin 仍是同进程受信任代码，这个接口是职责边界而不是安全沙箱。
 */
export interface PluginTarget {
  /** Effective Environment identity, never a profile display name. */
  env: string;
  namespace: string;
  service: Service;
  /** Capability-owned transport endpoint, independent of the logical Service identity. */
  endpoint?: ServiceEndpoint;
}

/** The calling bundle supplies its own Toolbox class so native driver feedback reaches the same instance. */
export type BorrowPortForward = (
  implementation: typeof import("@compforge/harness-toolbox/transport").PortForwardTransport,
) => import("@compforge/harness-toolbox/transport").PortForwardTransport;

export interface PluginInfra {
  /** Available to root-owned data source factories. */
  borrowPortForward?: BorrowPortForward;
  kubernetes: KubernetesAccess;
  /** Profile 中显式配置的数据库身份，仅作为 Service 运行时配置的兜底。 */
  databaseIdentity?: DatabaseIdentity;
  /** Successful MySQL routes in this execution and target. Query credentials remain client-owned. */
  mysqlRoutes?: {
    prefersPodRelay(endpoint: { host: string; port: number }): boolean;
    record(endpoint: { host: string; port: number }, transport: string): void;
  };
}

/** Client factories receive root-owned access; never capture a capability call's context. */
export interface PluginClientContext {
  /** Host-scoped diagnostic sink; optional for embedded consumers and tests. */
  readonly logger?: { debug(message: string): void; info?(message: string): void };
  target: PluginTarget;
  /** Profile-scoped opaque config. Its schema and interpretation belong to the Plugin. */
  config: Readonly<Record<string, unknown>>;
  infra: PluginInfra;
  signal: AbortSignal;
}

export interface PluginDataSource<C extends Client> extends ClientKey {
  /** Bind the host tracer inside an independently bundled harness-common during acquisition. */
  readonly withAccessTracer?: typeof withAccessTracer;
  /** Resolve runtime configuration without initializing a target client. */
  resolve?(context: PluginContext): Promise<DataSource<C>>;
  createClient(context: PluginClientContext): C;
}

export interface PluginClients {
  /** Resolvers run under the caller's access before the root shares a client by its resolved key. */
  get<C extends Client>(source: PluginDataSource<C> | {
    resolve(context: PluginClientContext): Promise<DataSource<C>>;
  }): Promise<C>;
}

/** Effective command values for this capability call. Dataset rows are request-scoped. */
export interface CommandInvocation {
  readonly tenantId?: string;
  readonly userId?: string;
}

export interface PluginContext extends PluginClientContext {
  readonly state: import("./command").CommandState;
  readonly decisions: import("./command").CommandDecisions;
  readonly evidence: import("./service").Evidence;
  readonly command?: CommandInvocation;
  /** Dependencies belong to this capability call and cannot enter shared client factories. */
  dependencies: Readonly<Record<string, ResolvedServiceDataSourceDependency>>;
  clients: PluginClients;
  onDispose(disposer: () => void | Promise<void>): void;
}
