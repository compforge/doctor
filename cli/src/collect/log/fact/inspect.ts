import type { ServiceCatalog } from "@compforge/doctor-plugin";
import type { ExecResult, Executor } from "@compforge/harness-toolbox/kubernetes/executor";
import type { Inspect } from "../../inspection";
import type { LogCollectOptions, LogCommandContext, LogInspectionFacts, LogWorkloadTarget } from "../model";
import { collectedFact, failedFact, unavailableFact } from "../../protocol";
import { discoverKubernetesWorkload } from "../../../infra/k8s/workload";

const LOG_TARGET_SCHEMA_VERSION = 3;

function failureReason(result: ExecResult): string {
  return result.stderr.trim().split("\n")[0] || `exit=${result.exitCode}`;
}

/**
 * @spec Service owns Workload locations; Core resolves instances before collecting any logs.
 * @rule A failed or empty declaration is a coverage gap, never a same-name Kubernetes fallback.
 */
export function makeLogInspect(
  services: readonly string[],
  executor: Executor,
  workloads?: Readonly<Record<string, readonly string[]>>,
  catalog?: ServiceCatalog,
): Inspect<LogInspectionFacts, LogCommandContext> {
  return {
    id: "log-target",
    run: async (ctx) => {
      if (workloads && !Object.values(workloads).some(names => names.length) && ctx.config.sourceIds) {
        return {
          runtime: collectedFact("log.runtime", "log-target", {}),
          servicePods: { ...collectedFact("log.service-pods", "log-target", { byService: {}, missing: {} }), schemaVersion: LOG_TARGET_SCHEMA_VERSION },
        };
      }
      const version = await executor.run(["version", "--client"], { timeoutMs: 15_000, signal: ctx.command.signal });
      ctx.bundle.addStep({
        id: "kubectl-version", title: "kubectl 客户端版本", risk: "observe",
        status: version.ok ? "ok" : "failed", command: version.command,
        reason: version.ok ? undefined : failureReason(version),
        output: version.stdout, durationMs: version.durationMs,
      });
      if (!version.ok) {
        const reason = `kubectl 不可用：${failureReason(version)}`;
        return {
          runtime: failedFact("log.runtime", "log-target", reason),
          servicePods: { ...unavailableFact("log.service-pods", "log-target", reason), schemaVersion: LOG_TARGET_SCHEMA_VERSION },
        };
      }

      const byService: Record<string, LogWorkloadTarget[]> = {};
      const { environment } = await ctx.command.environment(executor);
      const missing: Record<string, string[]> = {};
      const workloadMissing: Record<string, Record<string, string[]>> = {};
      for (const serviceName of services) {
        ctx.command.signal.throwIfAborted();
        const service = (catalog ?? ctx.command.plugin.services).find(serviceName);
        const targets: LogWorkloadTarget[] = byService[serviceName] = [];
        const gaps: string[] = missing[serviceName] = [];
        if (workloads && !workloads[serviceName]?.length && ctx.config.sourceIds?.[serviceName]?.length) continue;
        if (!service?.workloads.length) {
          gaps.push(`${serviceName}: 未声明可采集日志的 Workload`);
          continue;
        }
        const selected = service.workloads.filter(workload => (!workloads || workloads[serviceName]?.includes(workload.name))
          && (!ctx.config.container || !workload.container || workload.container === ctx.config.container));
        workloadMissing[serviceName] = {};
        for (const workload of selected) {
          const gaps: string[] = workloadMissing[serviceName]![workload.name] = [];
          ctx.log(`[collect] 定位 ${serviceName}/${workload.name} 的日志实例…`);
          let captureIndex = 0;
          const resolved = await discoverKubernetesWorkload(
            workload, executor, ctx.config.namespace, environment.name,
            result => ctx.bundle.addStep({
              id: `workload-${serviceName}-${workload.name}-${++captureIndex}`,
              title: `${serviceName}/${workload.name} Workload 定位`,
              risk: "observe", status: result.ok ? "ok" : "failed",
              reason: result.ok ? undefined : failureReason(result),
              command: result.command, durationMs: result.durationMs,
              // Resource specs may contain credentials; only the selected identities enter Facts.
            }),
          );
          ctx.command.signal.throwIfAborted();
          if (resolved.unavailableReason) {
            gaps.push(`${serviceName}/${workload.name}: ${resolved.unavailableReason}`);
            continue;
          }
          // @rule Pod phase does not establish log availability; terminated containers may retain logs.
          const pods = resolved.pods.filter(pod => !ctx.config.pod || pod.name === ctx.config.pod);
          if (!pods.length && !ctx.config.pod) gaps.push(`${serviceName}/${workload.name}: 没有 Pod`);
          for (const pod of pods) {
            const instance = resolved.instances.find(instance => instance.pod === pod.name)!;
            const containers = pod.containers.filter(container => (!workload.container || container.name === workload.container)
              && (!ctx.config.container || container.name === ctx.config.container));
            if (!containers.length) gaps.push(`${serviceName}/${workload.name}/${pod.name}: 没有可读取的 application container${ctx.config.container || workload.container ? " '" + (ctx.config.container ?? workload.container) + "'" : ""}`);
            for (const container of containers) targets.push({
              instance: { ...instance, container: container.name },
              current: container.containerId,
              previous: container.lastTermination?.containerId,
              hasPrevious: container.restartCount > 0 && container.hasPreviousTerminated,
            });
          }
        }
        // Overlapping declarations may observe a replacement during discovery. Do not label
        // logs from a same-name replacement with either stale UID.
        const podUids = new Map<string, string>();
        const changedPods = new Set<string>();
        for (const { instance } of targets) {
          const previous = podUids.get(instance.pod);
          if (previous && previous !== instance.uid) changedPods.add(instance.pod);
          podUids.set(instance.pod, instance.uid);
        }
        if (changedPods.size) {
          byService[serviceName] = targets.filter(target => !changedPods.has(target.instance.pod));
          for (const target of targets.filter(target => changedPods.has(target.instance.pod))) {
            workloadMissing[serviceName]![target.instance.workload]!.push(`${serviceName}/${target.instance.pod}: Workload 定位期间 Pod UID 发生变化，请重试`);
          }
        }
        gaps.push(...Object.values(workloadMissing[serviceName] ?? {}).flat());
      }
      return {
        runtime: collectedFact("log.runtime", "log-target", { kubectlVersion: version.stdout.split("\n")[0]?.trim() || undefined }),
        servicePods: { ...collectedFact("log.service-pods", "log-target", { byService, missing, workloadMissing }), schemaVersion: LOG_TARGET_SCHEMA_VERSION },
      };
    },
  };
}

/**
 * @rule Shared discovery must not expand another request's Workload or failure scope.
 * @rule Explicit instance filters narrow declared Workloads and never fall back to other containers.
 */
export function projectLogFacts(facts: Readonly<LogInspectionFacts>, config: LogCollectOptions): LogInspectionFacts {
  if (facts.servicePods.status !== "collected") return facts;
  const source = facts.servicePods;
  const selected = (name: string, workload: string) => !config.workloads || !!config.workloads[name]?.includes(workload);
  const byService = Object.fromEntries(config.services.map(name => [name,
    (source.byService[name] ?? []).filter(({ instance }) => selected(name, instance.workload)
      && (!config.pod || instance.pod === config.pod)
      && (!config.container || instance.container === config.container))]));
  const missing = Object.fromEntries(config.services.map(name => {
    const gaps = source.workloadMissing && config.workloads
      ? (config.workloads[name] ?? []).flatMap(workload => source.workloadMissing?.[name]?.[workload] ?? [])
      : source.missing[name] ?? [];
    const selection = [config.pod && `Pod '${config.pod}'`, config.container && `container '${config.container}'`].filter(Boolean).join(" / ");
    return [name, selection && !byService[name]?.length
      ? [...gaps, `${name}: 声明的 Workload 范围内没有匹配 ${selection} 的日志实例`]
      : gaps];
  }));
  return { ...facts, servicePods: { ...source, byService, missing,
    workloadMissing: source.workloadMissing && Object.fromEntries(config.services.map(name => [name,
      Object.fromEntries(Object.entries(source.workloadMissing?.[name] ?? {}).filter(([workload]) => selected(name, workload)))])),
  } };
}
