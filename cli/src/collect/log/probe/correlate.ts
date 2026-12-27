import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { logDataSources, type LogCorrelation } from "@compforge/doctor-plugin";
import { logKeys, serviceLogKeys } from "../correlation";
import type { LogCommandContext, LogProbeConfig } from "../model";

export type LogCorrelations = ReadonlyMap<string, LogCorrelation>;
interface PodCapture {
  service: string;
  pod: string;
  container: string;
  capture: { rawFilePath?: string };
}

export function needsCorrelation(ctx: LogCommandContext, config: LogProbeConfig): boolean {
  if (!config.bizId || config.pod || config.container || !ctx.command.pluginIdentity) return false;
  const catalog = ctx.command.plugin.services;
  if (!config.services.some(name => catalog.find(name)?.logs?.correlate)) return false;
  const keys = logKeys(config);
  return !keys.some(key => key.kind === "trace") || config.services.some(name =>
    logDataSources(catalog.find(name)).some(source => config.sourceIds?.[name]?.includes(source.id)
      && !serviceLogKeys(keys, name).some(key => key.identity.kind === source.identityKind)));
}

// Only verified captures have a raw file. Stream one file at a time before EvidenceBundle moves it.
async function* records(captures: readonly PodCapture[], signal: AbortSignal) {
  for (const { pod, container, capture } of captures) {
    if (!capture.rawFilePath) continue;
    signal.throwIfAborted();
    const input = createReadStream(capture.rawFilePath, { encoding: "utf8", signal });
    const lines = createInterface({ input, crlfDelay: Infinity });
    const prefix = `[pod/${pod}/${container}] `;
    try {
      for await (const line of lines) {
        if (!line.startsWith(prefix)) continue;
        const message = line.slice(prefix.length).replace(/^\d{4}-\d\d-\d\dT\S+ /, "");
        yield { pod, container, message };
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }
}

/** @spec A hook sees only verified logs of its own Service for one input. It cannot expand the capture scope. */
export async function correlateLogs(ctx: LogCommandContext, config: LogProbeConfig, captures: readonly PodCapture[]) {
  const results = new Map<string, LogCorrelation>();
  const signal = AbortSignal.any([ctx.command.signal, ctx.command.logSignal]);
  const hasTrace = logKeys(config).some(key => key.kind === "trace");
  for (const service of config.services) {
    const correlate = ctx.command.plugin.services.find(service)?.logs?.correlate;
    const selected = captures.filter(item => item.service === service && item.capture.rawFilePath);
    if (!correlate || !selected.length || !config.bizId) continue;
    try {
      const result = await correlate({ bizId: config.bizId, records: records(selected, signal) });
      const traceIds = hasTrace ? [] : [...new Set(result.traceIds?.filter(id => id.trim()))];
      results.set(service, { ...result, traceIds });
      ctx.log(`[collect] ${service} 日志关联得到 ${traceIds.length} 个 Trace、${result.owners?.length ?? 0} 个日志归属`);
    } catch {
      ctx.command.signal.throwIfAborted();
      results.set(service, { gaps: [`${service} 日志关联失败，保留已采集的 Pod 日志`] });
    }
  }
  return results;
}
