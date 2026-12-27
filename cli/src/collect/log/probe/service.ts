import { logKeys, serviceLogKeys } from "../correlation";
import { PROBE_RUNNABLE, type Probe } from "../../protocol";
import { PodLogDataSource } from "@compforge/harness-toolbox/kubernetes/pod/log/datasource";
import type { LogCaptureResult as Capture } from "@compforge/harness-common";
import { kubernetesClientSource } from "../../../infra/k8s/resources";
import { captureRecords, unavailable } from "./capture";
import { correlateLogs, needsCorrelation, type LogCorrelations } from "./correlate";
import { captureServiceSources } from "./sources";
import type {
  LogCommandContext,
  LogInspectionFacts,
  LogProbeConfig,
  PreviousContainerLogObservation,
  ServiceLogObservation,
} from "../model";
import { createLogLineCollector } from "../config";
import type { Executor } from "@compforge/harness-toolbox/kubernetes/executor";

interface LogCaptureInput {
  service: string;
  pod: string;
  uid: string;
  container: string;
  previous?: boolean;
  instance?: string;
  rangeIndex?: number;
}

interface LogCaptureResult extends LogCaptureInput {
  capture: Awaited<ReturnType<typeof captureRecords>>;
  events: string[];
  unfilteredTail: string[];
  firstMatchMs?: number;
  startedAfterMs: number;
}

/** 崩溃/被杀容器的中断点取证：筛选模式下 previous 容器保留的未过滤尾部行数。 */
export const PREVIOUS_UNFILTERED_TAIL_LINES = 100;

async function captureLogPlan(
  ctx: LogCommandContext,
  config: LogProbeConfig,
  plan: readonly LogCaptureInput[],
  executor: Executor,
): Promise<LogCaptureResult[]> {
  if (!plan.length) return [];
  const { command } = ctx;
  const startedAtMs = ctx.startedAtMs ?? Date.now();
  const provider = kubernetesClientSource({
    kubeconfig: config.kubeconfig, context: config.context, namespace: config.namespace,
  }, executor);
  const source = new PodLogDataSource(provider, command.limits.logs, command.limits.logBytes);
  const client = () => command.clients.get({
    clientKey: source.clientKey,
    createClient: (clients, signal) => source.createClient(clients, AbortSignal.any([signal, command.logSignal])),
  });
  const ranges = config.window?.ranges;
  const reads = ranges && ranges.length > 1
    ? plan.flatMap(input => ranges.map((_, rangeIndex) => ({ ...input, rangeIndex }))) : plan;
  return Promise.all(reads.map(async input => {
    const { service, pod, container, uid, previous } = input;
    const label = `${service}/${pod}/${container}${previous ? " previous" : ""}`;
    const startedAfterMs = Date.now() - startedAtMs;
    let firstMatchMs: number | undefined;
    const noteMatch = (key: string) => {
      firstMatchMs ??= Date.now() - startedAtMs;
      ctx.log(`[collect] 命中 ${label}：${key}（${firstMatchMs} ms；继续搜索全部 Pod）`);
    };
    const keys = serviceLogKeys(logKeys(config), service).map(item => item.identity.value);
    const requireIdentity = config.bizId !== undefined || logKeys(config).length > 0;
    const collector = createLogLineCollector(keys, config.linePattern, noteMatch, {
      keepTail: previous && (config.linePattern || requireIdentity) ? PREVIOUS_UNFILTERED_TAIL_LINES : 0,
      requireIdentity,
    });
    ctx.log(`[collect] ${label}…`);
    const range = input.rangeIndex === undefined ? undefined : ranges?.[input.rangeIndex];
    const capture = await captureRecords(ctx, range ? { ...config, ...range, window: undefined } : config, async options => {
      if (!input.instance) return unavailable(`${label} 缺少 Container ID，无法验证实例`);
      return (await client()).capture({ namespace: config.namespace, pod, container, uid, previous, containerId: input.instance }, options);
    }, record => {
      const line = `[pod/${pod}/${container}] ${record.timestamp ? record.timestamp + " " : ""}${record.message}`;
      if (!requireIdentity && firstMatchMs === undefined) noteMatch("时间范围内日志");
      collector.push(line);
      return line;
    });
    if (capture.reused) ctx.log(`[collect] ${label} 复用本轮 raw 日志，独立筛选`);
    const verified = capture.captureStatus === "complete" || capture.captureStatus === "partial";
    return { ...input, capture, startedAfterMs, firstMatchMs: verified ? firstMatchMs : undefined,
      events: verified ? collector.events : [], unfilteredTail: verified ? collector.drainTail() : [] };
  }));
}

function recordPodLog(ctx: LogCommandContext, input: LogCaptureResult): void {
  const { capture } = input;
  const previousSuffix = input.previous ? "-previous" : "";
  const rangeSuffix = input.rangeIndex === undefined ? "" : `-range-${input.rangeIndex + 1}`;
  const partial = capture.captureStatus === "partial";
  ctx.bundle.addStep({
    service: input.service,
    id: `logs-${input.service}-${input.pod}-${input.container}${previousSuffix}${rangeSuffix}`,
    title: input.previous
      ? `${input.pod}/${input.container} 上一次重启前日志`
      : `${input.pod}/${input.container} 日志`,
    risk: "observe",
    status: capture.captureStatus === "partial"
      ? "partial"
      : capture.captureStatus === "unavailable"
        ? input.previous ? "unavailable" : "failed"
        : "ok",
    reason: capture.captureStatus === "complete"
      ? undefined
      : `${partial ? "部分采集" : "采集不可用"}：${capture.reason ?? capture.captureStatus}`,
    reused: capture.reused,
    durationMs: capture.durationMs,
    rawFilePath: capture.rawFilePath,
    ext: "log",
  });
}

function targetKey(service: string, pod: string): string {
  return `${service}\u0000${pod}`;
}

function podCaptureStatus(captures: readonly LogCaptureResult[]): Capture["captureStatus"] {
  if (!captures.length) return "unavailable";
  if (captures.every(({ capture }) => capture.captureStatus === "complete")) return "complete";
  if (captures.every(({ capture }) => capture.captureStatus === "unavailable")) return "unavailable";
  return "partial";
}

/**
 * @rule 捕获可以跨 Service 并发完成，但 Evidence 与 Observation 必须按 Service/Pod/Container 计划顺序落盘，保证 raw 编号和报告可复现。
 */
export function makeLogProbe(
  services: readonly string[],
  executor: Executor,
): Probe<ServiceLogObservation, LogInspectionFacts, LogProbeConfig, LogCommandContext> {
  return {
    id: "service-logs",
    evaluate: () => PROBE_RUNNABLE,
    run: async (ctx, facts, config) => {
      const byService = facts.servicePods.status === "collected" ? facts.servicePods.byService : {};
      // Multiple declarations may select the same container. Keep every Workload identity in
      // Facts, but read a source only once per Service; separate Services keep their own evidence.
      const plan = services.flatMap(service => {
        const selected = new Map<string, LogCaptureInput>();
        for (const target of byService[service] ?? []) {
          const { pod, container, uid } = target.instance;
          selected.set(JSON.stringify([pod, uid, container, false]), { service, pod, uid, container, instance: target.current });
          if (target.hasPrevious) selected.set(JSON.stringify([pod, uid, container, true]),
            { service, pod, uid, container, previous: true, instance: target.previous });
        }
        return [...selected.values()];
      });
      const fallback = needsCorrelation(ctx, config);
      const reads = captureLogPlan(ctx, config, plan, executor);
      const correlations: LogCorrelations = fallback ? await correlateLogs(ctx, config, await reads) : new Map();
      const [captures, sources] = await Promise.all([reads, captureServiceSources(ctx, config, executor, correlations)]);
      const currentByTarget = new Map<string, LogCaptureResult[]>();
      const previousByTarget = new Map<string, PreviousContainerLogObservation[]>();
      for (const captured of captures) {
        recordPodLog(ctx, captured);
        const key = targetKey(captured.service, captured.pod);
        if (!captured.previous) {
          const current = currentByTarget.get(key) ?? [];
          current.push(captured);
          currentByTarget.set(key, current);
          continue;
        }
        if (captured.capture.captureStatus === "unavailable" && !captured.events.length && !captured.unfilteredTail.length) continue;
        const previous = previousByTarget.get(key) ?? [];
        previous.push({ container: captured.container, events: captured.events, unfilteredTail: captured.unfilteredTail });
        previousByTarget.set(key, previous);
      }
      return services.map((service) => {
        const serviceCaptures = captures.filter((capture) => capture.service === service);
        const matches = serviceCaptures.filter((capture) => capture.firstMatchMs !== undefined);
        return {
          id: `service-log:${service}`,
          kind: "service-log" as const,
          schemaVersion: 2,
          sources: sources.get(service),
          correlation: correlations.get(service),
          producer: { origin: "core" as const, id: "service-logs" },
          service,
          capture: {
            bytesRead: serviceCaptures.reduce((sum, item) => sum + item.capture.bytesRead, 0),
            reusedCaptureCount: serviceCaptures.filter(item => item.capture.reused).length,
            matchedPodCount: new Set(matches.map((item) => item.pod)).size,
            scannedPodCount: new Set(serviceCaptures.filter((item) => item.capture.readStarted).map((item) => item.pod)).size,
            firstMatchMs: matches.length ? Math.min(...matches.map((item) => item.firstMatchMs!)) : undefined,
            wallMs: serviceCaptures.reduce((max, item) => Math.max(max, item.startedAfterMs + item.capture.durationMs), 0),
          },
          requests: serviceCaptures.map(({ pod, container, previous, rangeIndex, capture }) => {
            const { rawFilePath: _path, ...result } = capture;
            return { pod, container, previous: !!previous, rangeIndex, ...result };
          }),
          pods: [...new Set((byService[service] ?? []).map(target => target.instance.pod))].map((pod) => {
            const key = targetKey(service, pod);
            const current = currentByTarget.get(key) ?? [];
            const captureStatus = podCaptureStatus(current);
            const events = current.flatMap(({ capture, events }) => capture.captureStatus === "complete"
              ? events
              : [`[collect-error] ${capture.reason ?? capture.captureStatus}`, ...events]);
            if (!current.length) {
              events.push(`[collect-error] Pod ${pod} 没有可读取的 application container`);
            }
            return {
              pod,
              captureStatus,
              events,
              previous: previousByTarget.get(key) ?? [],
            };
          }),
        };
      });
    },
  };
}
