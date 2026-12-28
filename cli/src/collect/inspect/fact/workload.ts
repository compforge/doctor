import { immutableJsonValue } from "@compforge/harness-common";
import {
  ENDPOINTS_KIND, endpointFact, requireWorkloadInspectExtension, WORKLOAD_INSPECT_KIND,
  type ServiceCatalog, type ServiceEvidenceFact, type ValueFact, type WorkloadInstance,
} from "@compforge/doctor-plugin";
import { acquisitionFailure } from "../../../command/diagnostic";
import { recordExecutionFailure } from "../../../command/execution-scope";
import { withEvidence } from "../../../command/state";
import { openPluginContext } from "../../../plugin/context";
import { immutableServiceEvidence, projectPluginServiceEvidenceFact } from "../../../plugin/evidence";
import { invokeExtension } from "../../../plugin/extension";
import { validateWorkloadFacts } from "../../../plugin/inspect";
import type { Inspect } from "../../inspection";
import { collectedFact } from "../../protocol";
import { projectInspectServiceFacts } from "../detector";
import type { InspectCommandContext, InspectConfig, InspectFacts } from "../model";

const producer = "workload-facts";

/** @spec A failed instance publishes no partial batch. Other instances remain independently usable.
 * @why A request catalog can narrow workloads. Never fall back to another instance for a missing target.
 */
export function workloadInspects(config: InspectConfig, catalog: ServiceCatalog, plugin: string): Inspect<InspectFacts, InspectCommandContext>[] {
  const services = config.services.flatMap(name => catalog.find(name) ?? []);
  const providers = catalog.extensions(WORKLOAD_INSPECT_KIND)
    .filter(({ service }) => services.includes(service))
    .map(({ service, extension }) => ({ service, extension: requireWorkloadInspectExtension(extension) }))
    .filter(({ service, extension }) => service.workloads.some(workload => workload.name === extension.workload));
  if (!providers.length && !services.some(service => service.endpoints?.length)) return [];
  return [{ id: producer, dependsOn: ["service-targets"], async run(ctx, upstream) {
    if (!upstream.serviceTargets || !upstream.deploymentConfiguration || !upstream.dependencyTargets || !upstream.lifecycleSignals) {
      throw new Error("workload-facts requires completed service-targets");
    }
    const items: ServiceEvidenceFact[] = [];
    const publish = (service: string, producerId: string, facts: readonly ValueFact[], instance?: WorkloadInstance) => {
      const batch = facts.map((fact, offset) => {
        let value = fact.value;
        if (fact.kind === ENDPOINTS_KIND) {
          if (fact.schemaVersion !== 1 || !Array.isArray(value)) throw new Error("Invalid network.endpoints Fact");
          value = endpointFact(value).value;
        }
        const projected = projectPluginServiceEvidenceFact({ plugin, service, producerId,
          factPath: "workloadFacts.items." + (items.length + offset), fact,
          value: immutableJsonValue(value, service + "/" + fact.kind) });
        return instance ? { ...projected, workload: instance.workload, instance } : projected;
      });
      if (Buffer.byteLength(JSON.stringify(batch)) > 1024 * 1024) throw new Error("Workload facts exceed 1 MiB");
      items.push(...batch);
    };
    for (const service of services) {
      if (service.endpoints?.length) publish(service.name, "catalog", [endpointFact(service.endpoints)]);
    }
    const snapshot = immutableServiceEvidence({
      facts: [...projectInspectServiceFacts({
        serviceTargets: upstream.serviceTargets, deploymentConfiguration: upstream.deploymentConfiguration,
        dependencyTargets: upstream.dependencyTargets, lifecycleSignals: upstream.lifecycleSignals,
      }, config.services), ...items], observations: [],
    });
    await withEvidence(ctx.command, snapshot, async () => {
      for (const { service, extension } of providers) {
        ctx.command.signal.throwIfAborted();
        const targets = upstream.serviceTargets;
        const runtime = targets?.status === "collected"
          ? targets.services[service.name]?.workloads[extension.workload]?.podRuntime : undefined;
        const id = ["workload-inspect", service.name, extension.workload, extension.id].join("-");
        const title = [service.name, extension.workload, extension.id].join("/");
        if (runtime?.status !== "collected" || !runtime.pods.length) {
          ctx.bundle.addResult({ id, title, service: service.name, risk: "observe", status: "unavailable",
            reason: runtime && runtime.status !== "collected" ? runtime.reason : "No workload instance" });
          continue;
        }
        for (const { instance } of runtime.pods) {
          ctx.command.signal.throwIfAborted();
          const step = { service: service.name, id: id + "-" + instance.pod, title: title + "/" + instance.pod, risk: "observe" as const };
          const startedAt = Date.now();
          try {
            const managed = await openPluginContext(ctx.executor, config.kube, {
              service, capability: extension, owner: ctx.command, signal: ctx.command.signal,
            });
            try {
              const result = await invokeExtension(extension, managed, { instance });
              const batch = validateWorkloadFacts(service.name, extension.provides, result.data);
              publish(service.name, extension.id, batch, instance);
              ctx.log("[inspect] " + step.title + ": " + batch.length + " facts");
              ctx.bundle.addResult({ ...step, status: "ok" });
            } finally {
              try { await managed.dispose(); }
              catch (error) { recordExecutionFailure(error, { phase: "cleanup", target: step.id, startedAt }); }
            }
          } catch (error) {
            recordExecutionFailure(error, { phase: "workload-inspect", target: step.id, startedAt });
            ctx.bundle.addResult({ ...step, status: "unavailable", ...acquisitionFailure(error) });
          }
        }
      }
    });
    return { workloadFacts: collectedFact("inspect.workload-facts", producer, { items }) };
  } }];
}
