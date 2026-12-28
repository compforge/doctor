import { acquisitionFailure } from "../command/diagnostic";
import {
  DoctorError, REQUEST_WORKLOADS_KIND, createServiceCatalog, requireRequestWorkloadsExtension, validateWorkloadDeclaration,
  type ServiceCatalog, type Workload,
} from "@compforge/doctor-plugin";
import type { Executor, KubectlOptions } from "@compforge/harness-toolbox/kubernetes/executor";
import type { Summary } from "@compforge/harness-common";
import { isDeepStrictEqual } from "node:util";
import type { CommandContext } from "../command";
import { createHostPluginContext, openPluginContext } from "../plugin/context";
import { invokeExtension } from "../plugin/extension";
import { useLogger } from "../terminal/log";

interface ProviderTiming {
  service: string;
  provider: string;
  startedAt: string;
  observedAt: string;
  durationMs: number;
}

export interface RequestWorkloads {
  results: readonly (ProviderTiming & {
    summary: Summary;
    workloads: { service: string; name: string }[];
  })[];
  catalog: ServiceCatalog;
  owners: ReadonlySet<string>;
  gaps: readonly { reason: string; reasonCode: string; sourceCode?: string | number; timing?: ProviderTiming }[];
}

const requestWorkloads = {};

/** @spec Inspect and Log share the same declarations for one environment and business request. */
export function resolveRequestWorkloads(command: CommandContext, catalog: ServiceCatalog, bizId: string,
  executor: Executor, kube: KubectlOptions & { namespace: string }): Promise<RequestWorkloads> {
  const key = JSON.stringify([command.pluginIdentity, kube.kubeconfig, kube.context, kube.namespace, bizId]);
  return command.runIdempotent(requestWorkloads, key, async () => {
    const declarations = new Map<string, Map<string, Workload>>();
    const conflicts = new Set<string>();
    const gaps: RequestWorkloads["gaps"][number][] = [];
    const results: RequestWorkloads["results"][number][] = [];
    const providers = catalog.extensions(REQUEST_WORKLOADS_KIND);
    const log = useLogger("workloads");
    if (providers.length) log.info(`正在定位请求 Workload · ${bizId} · ${providers.length} 个来源`);
    for (const { service, extension } of providers) {
      command.signal.throwIfAborted();
      if (!declarations.has(service.name)) declarations.set(service.name, new Map());
      const label = `${service.name}/${extension.id}`;
      const startedAt = new Date().toISOString();
      const start = performance.now();
      const timing = (): ProviderTiming => ({
        service: service.name, provider: extension.id, startedAt,
        observedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - start),
      });
      if (extension.access.kubernetes?.length) log.info(`开始定位 ${label}`);
      else log.debug(`开始定位 ${label}`);
      // @why Only slow providers get a progress line at the normal log level.
      const pending = setTimeout(() => log.info(`仍在定位 ${label} · ${Math.round((performance.now() - start) / 1000)}s`), 5000);
      pending.unref();
      try {
        const provider = requireRequestWorkloadsExtension(extension);
        const options = { owner: command, service, capability: provider,
          clients: command.clients, signal: command.signal };
        const context = provider.access.kubernetes?.length ? await openPluginContext(executor, kube, options)
          : createHostPluginContext({ ...options, namespace: kube.namespace });
        const result = await invokeExtension(provider, context, { bizId }).finally(() => context.dispose());
        if (!Array.isArray(result.data)) throw new DoctorError("expected a Workload array", { code: "invalid_response" });
        const targets = result.data.map((workload: Workload) => {
          validateWorkloadDeclaration(workload);
          const owner = workload.service ?? service.name;
          if (catalog.find(owner)?.name !== owner) throw new DoctorError(`unknown owner '${owner}'`, { code: "invalid_response" });
          return { ...workload, service: owner };
        });
        const measured = timing();
        results.push({
          ...measured, summary: result.summary,
          workloads: targets.map(({ service, name }) => ({ service, name })),
        });
        log.debug(`定位完成 ${label} · ${measured.durationMs}ms · ${targets.length} 个 Workload`);
        for (const workload of targets) {
          const owner = workload.service;
          const key = JSON.stringify([owner, workload.name]);
          if (conflicts.has(key)) continue;
          const group = declarations.get(owner) ?? new Map<string, Workload>();
          const previous = group.get(workload.name);
          if (previous && !isDeepStrictEqual(previous, workload)) {
            group.delete(workload.name);
            conflicts.add(key);
            const reason = `${bizId}: conflicting Workload ${owner}/${workload.name}`;
            log.warn(reason);
            gaps.push({ reasonCode: "conflict", reason });
          } else {
            group.set(workload.name, workload);
          }
          declarations.set(owner, group);
        }
      } catch (error) {
        command.signal.throwIfAborted();
        const failure = acquisitionFailure(error);
        const measured = timing();
        log.warn(`定位失败 ${label} · ${measured.durationMs}ms · ${failure.reasonCode} · ${failure.reason}`);
        gaps.push({ ...failure, timing: measured, reason: `${bizId} ${label} ${REQUEST_WORKLOADS_KIND}: ${failure.reason}` });
      } finally {
        clearTimeout(pending);
      }
    }
    if (providers.length) log.info(`请求 Workload 定位结束 · ${results.length}/${providers.length} 个来源完成`);
    return {
      catalog: createServiceCatalog(catalog.services.map(service => declarations.has(service.name)
        ? { ...service, workloads: [...declarations.get(service.name)!.values()] } : service)),
      owners: new Set(declarations.keys()), gaps, results,
    };
  }, () => useLogger("workloads").debug("复用请求 Workload 定位结果"));
}
