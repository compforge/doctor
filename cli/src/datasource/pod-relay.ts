import type { ClientManager, DialEndpoint } from "@compforge/harness-common";
import { PodRelayTransport } from "@compforge/harness-toolbox/transport";
import type { Executor, KubectlOptions } from "@compforge/harness-toolbox/kubernetes/executor";
import { raceSignal } from "race-signal";
import { kubernetesClientSource } from "../infra/k8s/resources";

/** The host sets limits; Toolbox owns the provider key, startup and cleanup. */
export function podRelayProvider(kube: KubectlOptions & { namespace: string }, executor?: Executor) {
  return PodRelayTransport.provider(kubernetesClientSource(kube, executor), {
    namespace: kube.namespace, startupTimeoutMs: 10_000, connectTimeoutMs: 10_000,
    maxConnections: 32, maxTargets: 32, maxCandidatePods: 16,
  });
}

/**
 * @spec The borrower can stop waiting without cancelling the root-owned relay or its mapping.
 * @see {@link cli/docs/datasource.md}
 */
export async function connectPodRelay(clients: Pick<ClientManager, "get">,
  provider: ReturnType<typeof podRelayProvider>, target: DialEndpoint, signal?: AbortSignal): Promise<DialEndpoint> {
  signal?.throwIfAborted();
  const relay = await raceSignal(clients.get(provider), signal);
  signal?.throwIfAborted();
  return raceSignal(relay.connect(target), signal);
}
