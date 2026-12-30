import { currentCommandContext } from "../command/execution-scope";
import { createCommandState, emptyEvidence } from "../command/state";
import type { CommandContext } from "../command/context";
import { traceStep, withPluginAccess } from "../command/execution-trace";
import { useLogger } from "../terminal/log";
import { CLEANUP_TIMEOUT_MS, disposeWithinBudget } from "../command/deadline";
import { kubernetesClientSource, capturedResourceAccess, type KubernetesResourceReader } from "../infra/k8s/resources";
import { serviceIdentity } from "@compforge/harness-toolbox/kubernetes/service";
import type { PortForwardTransport } from "@compforge/harness-toolbox/transport";
import { PodFileDataSource } from "@compforge/harness-toolbox/file";
import { hostname } from "node:os";
import { clientKey, ClientManager } from "@compforge/harness-common";
import { resolveKubernetesEnvironment, bindKubernetesEnvironment, type ResolvedKubernetesEnvironment } from "../infra/k8s/environment";
import { connectPodRelay, podRelayProvider } from "../datasource/pod-relay";
import type { KubernetesAccess as ToolboxKubernetesAccess } from "@compforge/harness-toolbox/kubernetes/access";
import type { NamespaceResources, ResourceRequestOptions } from "@compforge/harness-toolbox/kubernetes/resources";
import { KubectlExecutor } from "@compforge/harness-toolbox/kubernetes/executor";
import { currentCommandClients, currentCommandSignal, onCommandDispose } from "../command/execution-scope";
import { bindService, connectionDataSources, type ServiceDefinition } from "@compforge/doctor-plugin";
import type {
  BorrowPortForward,
  CapabilityWithAccess,
  DatabaseIdentity,
  KubernetesAccess,
  KubernetesResourceRef,
  KubernetesResourceListQuery,
  KubernetesResourceList,
  KubernetesAccessRule,
  PluginContext,
  PluginClientContext,
  ResolvedServiceDataSourceDependency,
} from "@compforge/doctor-plugin";
import type {
  ExecResult,
  Executor,
  KubectlOptions,
} from "@compforge/harness-toolbox/kubernetes/executor";

const PLUGIN_KUBERNETES_TIMEOUT_MS = 20_000;
const PLUGIN_KUBERNETES_OUTPUT_LIMIT = 4 * 1024 * 1024;

function checkedOutput(label: string, result: ExecResult): string {
  const outputBytes = new TextEncoder().encode(result.stdout).byteLength
    + new TextEncoder().encode(result.stderr).byteLength;
  if (outputBytes > PLUGIN_KUBERNETES_OUTPUT_LIMIT) {
    throw new Error(`${label} 输出超过 ${PLUGIN_KUBERNETES_OUTPUT_LIMIT} bytes`);
  }
  if (result.ok) return result.stdout;
  const reason = result.stderr.trim().split("\n")[0]
    || result.stdout.trim().split("\n")[0]
    || `exit=${result.exitCode ?? "unknown"}`;
  throw new Error(`${label} 失败：${reason}`);
}

const podRelayAccess: readonly KubernetesAccessRule[] = [
  { verb: "list", resource: "pods" },
  { verb: "create", resource: "pods/exec" },
  { verb: "create", resource: "pods/portforward" },
];

function declaresAccess(capability: CapabilityWithAccess, rule: KubernetesAccessRule, namespace: string,
  defaultNamespace: string): boolean {
  return capability.access.kubernetes?.some(({ rule: declared }) =>
    declared.verb === rule.verb
    && declared.resource === rule.resource
    && (declared.resourceName === undefined || declared.resourceName === rule.resourceName)
    && (rule.clusterScoped ? declared.clusterScoped === true
      : !declared.clusterScoped && (namespace === (declared.namespace ?? defaultNamespace) || declared.allNamespaces === true))
  ) ?? false;
}

/**
 * @spec Every resource read checks the borrower's declaration before using the shared native transport.
 * @rule API group and namespace remain authorization boundaries even when the underlying pool is shared.
 * @see {@link cli/docs/plugin.md}
 */
function createKubernetesAccess(
  resourcesForNamespace: (namespace: string | undefined) => Promise<NamespaceResources>,
  executorForNamespace: (namespace: string) => Pick<Executor, "exec">,
  admissionExecutor: Pick<Executor, "run">,
  defaultNamespace: string,
  signal: AbortSignal,
  capability: CapabilityWithAccess,
  portForward: (
    namespace: string,
    target: Parameters<KubernetesAccess["portForward"]>[0],
  ) => ReturnType<KubernetesAccess["portForward"]>,
  podRelay: (namespace: string, target: Parameters<KubernetesAccess["podRelay"]>[0]) => ReturnType<KubernetesAccess["podRelay"]>,
  readFiles: (namespace: string, ...args: Parameters<KubernetesAccess["readFiles"]>) => ReturnType<KubernetesAccess["readFiles"]>,
): KubernetesAccess {
  const scoped = (namespace: string): KubernetesAccess => {
    const assertDeclared = (verb: string, resource: string, resourceName?: string, clusterScoped = false): void => {
      signal.throwIfAborted();
      if (!declaresAccess(capability, { verb, resource, resourceName, clusterScoped }, namespace, defaultNamespace)) {
        throw new Error(`Plugin capability 未声明 Kubernetes access: ${verb} ${resource}${resourceName ? `/${resourceName}` : ""} (namespace=${namespace})`);
      }
    };
    const commandLabel = (command: readonly string[]): string => (
      `kubectl -n ${namespace} ${command.join(" ")}`
    );
    const accessOptions = { signal, timeoutMs: PLUGIN_KUBERNETES_TIMEOUT_MS };
    const accessResource = (query: { apiVersion: string; resource: string }) => {
      const [group] = query.apiVersion.includes("/") ? query.apiVersion.split("/") : [];
      return query.resource + (group ? "." + group : "");
    };
    const execResult: Executor["exec"] = async (target, command, options) => {
      assertDeclared("create", "pods/exec", target.pod);
      return executorForNamespace(namespace).exec(target, command, {
        ...options, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
        timeoutMs: Math.min(options?.timeoutMs ?? PLUGIN_KUBERNETES_TIMEOUT_MS, PLUGIN_KUBERNETES_TIMEOUT_MS),
      });
    };
    return {
      execResult,
      clusterResources: () => ({ get: async (ref, options) => {
        if (ref.namespace !== undefined) throw new Error("Cluster resource read must omit namespace");
        assertDeclared("get", accessResource(ref), ref.name, true);
        return (await resourcesForNamespace(undefined)).get(ref, {
          signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
          timeoutMs: Math.min(options?.timeoutMs ?? PLUGIN_KUBERNETES_TIMEOUT_MS, PLUGIN_KUBERNETES_TIMEOUT_MS),
        });
      } }),
      podAdmission: () => ({ run: async (args, options) => {
        // @rule This borrowed executor cannot persist a Pod, switch cluster/namespace, or impersonate an undeclared identity.
        const prefix = ["create", "-f", "-", "--dry-run=server", "-o", "json", "--namespace", namespace, "--as"];
        if (args.length !== prefix.length + 1 || prefix.some((arg, index) => args[index] !== arg)
          || !args[9]?.startsWith(`system:serviceaccount:${namespace}:`)) throw new Error("Only server-side Pod admission dry-run is supported");
        const account = args[9].slice(`system:serviceaccount:${namespace}:`.length);
        if (!/^[a-z0-9][a-z0-9.-]*$/.test(account)) throw new Error("Invalid admission ServiceAccount");
        if (typeof options?.stdin !== "string") throw new Error("Admission requires a JSON manifest on stdin");
        const manifest = JSON.parse(options.stdin);
        if (manifest?.apiVersion !== "v1" || manifest.kind !== "Pod" || manifest.metadata?.namespace !== namespace
          || manifest.spec?.serviceAccountName !== account) throw new Error("Admission manifest must match the Pod target and ServiceAccount");
        assertDeclared("create", "pods");
        assertDeclared("impersonate", "serviceaccounts", account);
        return admissionExecutor.run(args, { ...options,
          signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
          timeoutMs: Math.min(options?.timeoutMs ?? PLUGIN_KUBERNETES_TIMEOUT_MS, PLUGIN_KUBERNETES_TIMEOUT_MS),
        });
      } }),
      inNamespace: (selected) => scoped(selected.trim() || defaultNamespace),
      get: async <T>(ref: KubernetesResourceRef, options?: ResourceRequestOptions) => {
        assertDeclared("get", accessResource(ref), ref.name);
        return await (await resourcesForNamespace(namespace)).get(ref, {
          signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
          timeoutMs: Math.min(options?.timeoutMs ?? PLUGIN_KUBERNETES_TIMEOUT_MS, PLUGIN_KUBERNETES_TIMEOUT_MS),
        }) as T;
      },
      list: async <T>(query: KubernetesResourceListQuery, options?: ResourceRequestOptions) => {
        assertDeclared("list", accessResource(query));
        return await (await resourcesForNamespace(namespace)).list(query, { ...accessOptions, ...options, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
          timeoutMs: Math.min(options?.timeoutMs ?? PLUGIN_KUBERNETES_TIMEOUT_MS, PLUGIN_KUBERNETES_TIMEOUT_MS) }) as KubernetesResourceList<T>;
      },
      exec: async (target, command, options) => checkedOutput(commandLabel(["exec", target.pod]), await execResult(target, [...command], options)),
      readFiles: async (target, paths, options) => {
        assertDeclared("create", "pods/exec", target.pod);
        return readFiles(namespace, target, paths, { ...options,
          signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
      },
      podRelay: async target => {
        // Check every borrower, including when another Service already started the shared relay.
        for (const { verb, resource } of podRelayAccess) assertDeclared(verb, resource);
        return podRelay(namespace, target);
      },
      portForward: async (target) => {
        signal.throwIfAborted();
        assertDeclared("create", "pods/portforward");
        return portForward(namespace, target);
      },
    };
  };
  return scoped(defaultNamespace);
}

/** Create one Doctor-owned context whose resources live for a single capability command. */
export type ManagedPluginContext = PluginContext & { dispose(): Promise<void> };

interface PluginContextOptions {
  owner?: CommandContext;
  command?: PluginContext["command"];
  signal?: AbortSignal;
  environment: ResolvedKubernetesEnvironment | { readonly kind: "host"; readonly name: string };
  /** An explicitly supplied root owner is useful outside the command async scope. */
  clients?: Pick<ClientManager, "get">;
  config?: Readonly<Record<string, unknown>>;
  /** Inspect-owned observations; every borrower still checks its declared permissions. */
  resources?: KubernetesResourceReader;
  databaseIdentity?: DatabaseIdentity;
  service: ServiceDefinition;
  endpoint?: PluginContext["target"]["endpoint"];
  capability: CapabilityWithAccess;
  dependencies?: Readonly<Record<string, ResolvedServiceDataSourceDependency>>;
}

/**
 * @spec Share direct TCP evidence within a root, environment and forwarding permission scope.
 * @why A separately bundled driver checks its local transport class before applying TCP feedback.
 * @see {@link cli/docs/datasource.md}
 */
function pluginForwardProvider(clusterKey: string, namespace: string, options: PluginContextOptions,
  access: (signal: AbortSignal) => KubernetesAccess) {
  const grants = accessRules(options.capability).filter(rule => rule.verb === "create" && rule.resource === "pods/portforward");
  const key = clientKey("plugin-forward", { clusterKey, environment: options.environment.name, namespace, grants });
  return {
    clientKey: key,
    createClient: (_clients: Pick<ClientManager, "get">, signal: AbortSignal) => {
      const kubernetes = access(signal);
      const routes = new Map<typeof PortForwardTransport, PortForwardTransport>();
      const borrow: BorrowPortForward = Implementation => {
        signal.throwIfAborted();
        const existing = routes.get(Implementation);
        if (existing) return existing;
        const path = new Implementation(async endpoint => {
          const service = serviceIdentity(endpoint.host, namespace);
          if (!service) return endpoint;
          return kubernetes.inNamespace(service.namespace).portForward(endpoint);
        }, undefined, signal, key);
        routes.set(Implementation, path);
        return path;
      };
      return {
        borrow,
        async initialize() {},
        async dispose() { await Promise.all(Array.from(routes.values(), route => route.dispose())); },
      };
    },
  };
}

function accessRules(capability: CapabilityWithAccess) {
  return (capability.access.kubernetes ?? []).map(need => need.rule)
    .sort((a, b) => clientKey("rule", a).localeCompare(clientKey("rule", b)));
}

/** Stable configuration identity stays in memory as a digest; credentials never enter logs or keys. */
function clientNamespace(kube: KubectlOptions, options: PluginContextOptions): string {
  const access = accessRules(options.capability);
  return clientKey("plugin", {
    kube, environment: options.environment.name, service: options.service.name, endpoint: options.endpoint,
    config: options.config ?? {}, databaseIdentity: options.databaseIdentity, access,
  });
}

// Source clients with unrelated identities can use the same route without sharing access or credentials.
const mysqlRelayPreferences = new WeakMap<Pick<ClientManager, "get">, Set<string>>();

/** @spec Remember only a successful handshake and partition hints by root, effective target and address. */
function mysqlRouteHistory(clients: Pick<ClientManager, "get">, kube: KubectlOptions & { namespace: string },
  environment: string): NonNullable<PluginClientContext["infra"]["mysqlRoutes"]> {
  let preferred = mysqlRelayPreferences.get(clients);
  if (!preferred) {
    preferred = new Set();
    mysqlRelayPreferences.set(clients, preferred);
  }
  const routes = preferred;
  const scope = clientKey("mysql-route-scope", { kube, environment });
  const key = ({ host, port }: { host: string; port: number }) => JSON.stringify([scope, host, port]);
  return {
    prefersPodRelay: endpoint => routes.has(key(endpoint)),
    record: (endpoint, transport) => {
      const id = key(endpoint);
      if (transport === "pod-relay") routes.add(id);
      else routes.delete(id);
    },
  };
}

export function createPluginContext(
  executor: Executor | undefined,
  kube: KubectlOptions & { namespace: string },
  options: PluginContextOptions,
): ManagedPluginContext {
  if (options.environment.kind === "kubernetes" && kube.context && kube.context !== options.environment.context) throw new Error("Kubernetes context 与已解析的 Environment 不一致");
  // Caller config may carry profile/source annotations; only actual access parameters enter reuse identity.
  kube = { namespace: kube.namespace, kubeconfig: kube.kubeconfig, context: options.environment.kind === "kubernetes" ? options.environment.context : undefined };
  const controller = new AbortController();
  const parentSignal = options.signal ?? currentCommandSignal();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  const root = options.clients ?? currentCommandClients();
  const local = root ? undefined : new ClientManager(parentSignal);
  const clients = root ?? local!;
  const namespace = clientNamespace(kube, options);
  // A route learned by another Service must not change which access an undeclared borrower attempts first.
  const mysqlRoutes = options.environment.kind === "kubernetes"
    && podRelayAccess.every(rule => declaresAccess(options.capability, rule, kube.namespace, kube.namespace))
    ? mysqlRouteHistory(clients, kube, options.environment.name) : undefined;
  const clusterSource = kubernetesClientSource(kube, executor);
  const cluster = () => {
    if (options.environment.kind !== "kubernetes" || !executor) throw new Error("This Extension context has no Kubernetes target");
    return clients.get(clusterSource);
  };
  const relay = (ns: string) => podRelayProvider({ ...kube, namespace: ns }, ns === kube.namespace ? executor : undefined);
  const disposers: Array<() => void | Promise<void>> = [];
  let disposal: Promise<void> | undefined;
  const access = (accessSignal: AbortSignal, client?: ToolboxKubernetesAccess, borrowPortForward?: BorrowPortForward): PluginClientContext => ({
    logger: { debug: message => useLogger("plugin").debug(message), info: message => useLogger("plugin").info(message) },
    target: { env: options.environment.name, namespace: kube.namespace, service: bindService(options.service, options.environment), endpoint: options.endpoint },
    config: options.config ?? {},
    infra: {
      databaseIdentity: options.databaseIdentity,
      borrowPortForward,
      mysqlRoutes,
      kubernetes: createKubernetesAccess(async ns => options.resources
        ? capturedResourceAccess(options.resources, ns) : ns === undefined ? (client ?? await cluster()).clusterResources() : (client ?? await cluster()).inNamespace(ns), ns => ({
        exec: async (target, command, runOptions) => (client ?? await cluster()).exec(ns, target, command, runOptions),
      }), { run: async (args, runOptions) => {
        if (!executor || options.environment.kind !== "kubernetes") throw new Error("This Extension context has no Kubernetes target");
        return executor.run(args, runOptions);
      } }, kube.namespace, accessSignal, options.capability, async (ns, target) => (client ?? await cluster()).forward(ns, target),
      (ns, target) => connectPodRelay(clients, relay(ns), target, accessSignal),
      async (namespace, target, paths, limits) => {
        const file = await clients.get(new PodFileDataSource(clusterSource, { namespace, ...target }, paths, { concurrency: 4 }));
        return file.read(limits);
      }),
    },
    signal: accessSignal,
  });
  const dispose = () => disposal ??= (async () => {
    unregister();
    controller.abort();
    const errors: unknown[] = [];
    const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
    for (const close of [...disposers.reverse(), () => local?.dispose()]) {
      try { await disposeWithinBudget(close, deadline - Date.now()); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Plugin resource cleanup failed");
  })();
  const unregister = onCommandDispose(dispose);
  const owner = options.owner ?? currentCommandContext();
  return {
    ...access(signal),
    state: owner?.state ?? createCommandState(),
    decisions: owner?.decisions ?? Object.freeze({ get: () => undefined }),
    evidence: owner?.evidence ?? emptyEvidence,
    command: Object.freeze({ ...options.command }),
    dependencies: options.dependencies ?? {},
    clients: {
      get: source => traceStep("plugin.client", { service: options.service.name }, async () => {
        signal.throwIfAborted();
        if (!("createClient" in source)) {
          const resolved = await source.resolve(access(signal));
          signal.throwIfAborted();
          if (!resolved.clientKey?.trim() || !resolved.id().trim() || !resolved.kind.trim()) {
            throw new Error("Resolved DataSource requires a nonempty id, kind and clientKey");
          }
          return clients.get(resolved);
        }
        // Acquire dependencies first; finalization then closes consumers before Kubernetes transports.
        const kubernetes = options.environment.kind === "kubernetes" ? await cluster() : undefined;
        const forwarding = kubernetes
          ? await clients.get(pluginForwardProvider(clusterSource.clientKey, kube.namespace, options,
            rootSignal => access(rootSignal, kubernetes).infra.kubernetes)) : undefined;
        signal.throwIfAborted();
        // These read protocols only accept cancellation at construction. Preserve run cancellation
        // for their queries while keeping the shared Kubernetes transport under the root manager.
        const phaseSignal = root === currentCommandClients() ? currentCommandSignal() : undefined;
        const legacyRead = phaseSignal && connectionDataSources(options.service).some(item =>
          (item.kind === "db" || item.kind === "redis" || item.kind === "vdb") && item.source?.clientKey === source.clientKey);
        return withPluginAccess(source.withAccessTracer, () => clients.get({
          clientKey: `${namespace}:${source.clientKey}`,
          createClient: (_clients, rootSignal) => source.createClient(access(legacyRead
            ? AbortSignal.any([rootSignal, phaseSignal]) : rootSignal, kubernetes, forwarding?.borrow)),
        }));
      }, undefined, signal),
    },
    onDispose: disposer => disposers.push(disposer),
    dispose,
  };
}

/**
 * @spec Opening a capability never preflights its possible Kubernetes paths.
 * @why Only operations actually selected by the capability need target permissions; declaration guards remain mandatory.
 * @see {@link cli/docs/plugin.md}
 */
export async function openPluginContext(
  executor: Executor,
  kube: KubectlOptions & { namespace: string },
  options: Omit<PluginContextOptions, "environment"> & {
    environment?: ResolvedKubernetesEnvironment;
  },
): Promise<ManagedPluginContext> {
  const environment = options.environment ?? await resolveKubernetesEnvironment(executor);
  return createPluginContext(executor, bindKubernetesEnvironment(kube, environment), { ...options, environment });
}

/** Host-only providers still use the common access, client ownership and disposal machinery. */
export function createHostPluginContext(
  options: Omit<PluginContextOptions, "environment"> & { namespace?: string },
): ManagedPluginContext {
  if (options.capability.access.kubernetes?.length) {
    throw new Error("Host Extension context cannot grant Kubernetes access");
  }
  return createPluginContext(undefined, { namespace: options.namespace ?? "" }, {
    ...options, environment: { kind: "host", name: clientKey("doctor-host", hostname()) },
  });
}
