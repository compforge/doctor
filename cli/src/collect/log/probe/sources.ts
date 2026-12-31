import { clientKey, type LogRecord } from "@compforge/harness-common";
import type { LogCorrelations } from "./correlate";
import { logDataSources, type LogOwnerEvidence, type ServiceLogDataSource } from "@compforge/doctor-plugin";
import type { Executor } from "@compforge/harness-toolbox/kubernetes/executor";
import { LogCaptureSession } from "@compforge/harness-toolbox/log";
import { diagnosticMessage } from "../../../command/diagnostic";
import { DEFAULT_LOG_CAPTURE_POLICY } from "../../../command/log-policy";
import { borrowServiceClient } from "../../../datasource/client";
import { logKeys, serviceLogKeys, type LogKey } from "../correlation";
import type { LogCommandContext, LogProbeConfig, SourceLogObservation } from "../model";
import { captureRecords, logEvidenceStatus, unavailable } from "./capture";

type SourceCapture = SourceLogObservation & { rawFilePath?: string; readStarted?: boolean };

/**
 * @spec The resolver owns the binding between one evidenced identity and its private targets.
 * @rule Never use a shared workload or an unmatched input to enumerate targets.
 * @see {@link ../../../../docs/commands/log.md}
 */
async function captureSource(ctx: LogCommandContext, config: LogProbeConfig, executor: Executor,
  service: string, source: ServiceLogDataSource, owner: LogKey, evidence?: LogOwnerEvidence): Promise<SourceCapture[]> {
  const { command } = ctx;
  const { namespace, kubeconfig, context, sinceTime, untilTime } = config;
  const kubernetes = { namespace, kubeconfig, context };
  const sourceId = source.id;
  const start = Date.now();
  try {
    const parent = AbortSignal.any([command.signal, command.logSignal]);
    const { client, targets } = await command.limits.logs.run(async () => {
      const signal = AbortSignal.any([parent, AbortSignal.timeout(DEFAULT_LOG_CAPTURE_POLICY.timeoutMs)]);
      const client = await borrowServiceClient(command, { kubernetes }, executor, service, source, source);
      signal.throwIfAborted();
      const targets = await client.resolveTargets({
        identity: { ...owner.identity }, sinceTime, untilTime, signal,
        facts: evidence?.facts ?? config.associationFacts?.capabilityResults.flatMap(query => query.status === "collected" ? query.result.facts : []) ?? [],
      });
      signal.throwIfAborted();
      return { client, targets };
    }, parent);
    parent.throwIfAborted();
    if (!targets.length) throw new Error("未解析到归属明确的日志实例");
    const ids = new Set(targets.map(target => target.id));
    if (ids.size !== targets.length || targets.some(target => !target.id?.trim())) throw new Error("日志实例 ID 缺失或重复");
    const session = await command.clients.get({
      clientKey: clientKey("service-log", { kubernetes, service, sourceId, client: source.clientKey }),
      createClient: (_clients, root) => new LogCaptureSession(command.limits.logs, command.limits.logBytes,
        AbortSignal.any([root, command.logSignal])),
    });
    return await Promise.all(targets.map(async target => {
      const events: LogRecord[] = [];
      let firstMatchMs: number | undefined;
      const targetId = target.id;
      if (target.skipReason) return {
        sourceId, targetId, owner, events, durationMs: 0, captureStatus: "skipped" as const,
        bytesRead: 0, reason: diagnosticMessage(target.skipReason),
      };
      ctx.log(`[collect] ${service}/${sourceId}/${targetId}…`);
      const result = await captureRecords(ctx, config, options =>
        session.capture(clientKey("log-target", [owner.identity, targetId]), options, bounded => client.capture(target, bounded)),
        ({ message, timestamp, stream, sequence }) => {
          const record = { message, timestamp, stream, sequence };
          firstMatchMs ??= Date.now() - (ctx.startedAtMs ?? start);
          if (!config.linePattern || config.linePattern.test(message)) events.push(record);
          return JSON.stringify(record);
        });
      const verified = result.captureStatus === "complete" || result.captureStatus === "partial";
      return { ...result, sourceId, targetId, owner, events: verified ? events : [],
        firstMatchMs: verified ? firstMatchMs : undefined };
    }));
  } catch (error) {
    return [{ sourceId, owner, ...unavailable(error), readStarted: true, events: [], durationMs: Date.now() - start }];
  }
}

export async function captureServiceSources(ctx: LogCommandContext, config: LogProbeConfig, executor: Executor,
  correlations: LogCorrelations = new Map()) {
  const results = new Map<string, SourceLogObservation[]>();
  if (!config.bizId || config.pod || config.container || !config.sourceIds) return results;
  for (const service of config.services) {
    const keys = serviceLogKeys(logKeys(config), service);
    const sources = logDataSources(ctx.command.plugin.services.find(service));
    const captures: SourceCapture[] = [];
    for (const source of sources) {
      if (!config.sourceIds[service]?.includes(source.id)) continue;
      const owners = keys.filter(key => key.identity.kind === source.identityKind);
      if (!owners.length) {
        const matches = [...correlations].flatMap(([provider, result]) => (result.owners ?? [])
          .filter(entry => entry.service === service && entry.identity.kind === source.identityKind && entry.identity.value.trim())
          .map(entry => ({ provider, entry })));
        if (matches.length === 1) {
          const { provider, entry } = matches[0]!;
          captures.push(...await captureSource(ctx, config, executor, service, source, {
            kind: "related-object", service, identity: entry.identity, resolution: { service: provider, resolvedAs: "pod-log" },
          }, entry));
        } else captures.push({ sourceId: source.id, events: [], durationMs: 0,
          ...unavailable(matches.length ? `${source.identityKind} 日志关联冲突` : `未取得 ${source.identityKind}，未读取日志`) });
      }
      for (const owner of owners) captures.push(...await captureSource(ctx, config, executor, service, source, owner));
    }
    if (captures.length) results.set(service, captures.map(({ rawFilePath, ...item }, index) => {
      const title = [service, item.sourceId, item.targetId].filter(Boolean).join("/");
      ctx.bundle.record({
        service, id: `logs-source-${service}-${index + 1}`, title, risk: "observe",
        status: logEvidenceStatus(item),
        reason: item.captureStatus === "complete" ? undefined : item.reason || item.captureStatus,
        durationMs: item.durationMs, reused: item.reused, rawFilePath, ext: "jsonl",
      });
      return item;
    }));
  }
  return results;
}
