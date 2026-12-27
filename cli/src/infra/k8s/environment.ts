import { clientKey, type Environment } from "@compforge/harness-common";
import { KubectlExecutor, type Executor, type KubectlOptions } from "@compforge/harness-toolbox/kubernetes/executor";
import { currentCommandSignal } from "../../command/execution-scope";
import { traceStep } from "../../command/execution-trace";

export interface ResolvedKubernetesEnvironment extends Environment {
  readonly kind: "kubernetes";
  readonly context: string;
  readonly server: string;
}

// An executor is bound to its selected transport. Cache only for that execution, never by profile name.
const environments = new WeakMap<Executor, Promise<ResolvedKubernetesEnvironment>>();
export const KUBERNETES_IDENTITY_ARGS = ["config", "view", "--minify", "-o",
  "jsonpath={.current-context}{\"\\n\"}{.clusters[0].cluster.server}"];

/** @spec Identity describes the effective cluster/context, not the profile or kubeconfig filename. */
export function resolveKubernetesEnvironment(executor: Executor, signal = currentCommandSignal()): Promise<ResolvedKubernetesEnvironment> {
  let pending = environments.get(executor);
  if (!pending) {
    pending = (async () => {
      // Select only non-secret fields; never capture credentials or the complete kubeconfig.
      const result = await executor.run([...KUBERNETES_IDENTITY_ARGS], { timeoutMs: 10_000, signal });
      if (!result.ok) throw new Error("无法确认实际 Kubernetes environment：" + (result.stderr.trim() || "config view failed"));
      const [context, server] = result.stdout.trim().split("\n");
      if (!context || !server) throw new Error("Kubernetes environment 缺少 current-context 或 cluster server");
      const endpoint = new URL(server);
      endpoint.username = ""; endpoint.password = "";
      const identity = { context, server: endpoint.toString() };
      return { name: clientKey("kubernetes-environment", identity), kind: "kubernetes" as const, ...identity };
    })();
    environments.set(executor, pending);
  }
  return pending;
}

/** Freeze implicit current-context for every subsequent client using this environment. */
export function bindKubernetesEnvironment<T extends KubectlOptions>(kube: T, environment: ResolvedKubernetesEnvironment): T {
  return { ...kube, context: environment.context };
}

/** @spec Resolve an implicit context before deriving a shared Kubernetes access key. */
export async function bindEffectiveKubernetesContext<T extends KubectlOptions>(kube: T, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (kube.context) return kube;
  const executor = new KubectlExecutor(kube);
  const environment = await traceStep("kubernetes.context.resolve", {}, () => resolveKubernetesEnvironment(executor, signal));
  signal?.throwIfAborted();
  return bindKubernetesEnvironment(kube, environment);
}
