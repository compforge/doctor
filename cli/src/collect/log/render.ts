import type { LogCaptureResult } from "@compforge/harness-common";
import { logTimestampNanos } from "@compforge/harness-toolbox/log";
import { gapMessages } from "../evidence-gaps";
import { logEvidenceImpact } from "./summary";
import { logKeys, matchLogKeys } from "./correlation";
import stripAnsi from "strip-ansi";
import type {
  LogDiagnosis,
  LogRenderStats,
  LogInspectionFacts,
  LogProbeConfig,
  LogRenderResult,
  LogTimelineRecord,
  ServiceLogObservation,
} from "./model";

const KUBECTL_LOG_PREFIX = /^\[pod\/[^/\]]+\/([^\]]+)\]\s+/;
const RFC3339_PREFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s/;

function parseLogLine(line: string): { container?: string; timestamp?: string; message: string } {
  const container = line.match(KUBECTL_LOG_PREFIX)?.[1];
  const withoutKubernetesPrefix = line.replace(KUBECTL_LOG_PREFIX, "");
  const rawTimestamp = withoutKubernetesPrefix.match(RFC3339_PREFIX)?.[1];
  const timestamp = rawTimestamp && !Number.isNaN(Date.parse(rawTimestamp))
    ? rawTimestamp
    : undefined;
  return {
    container,
    timestamp,
    message: stripAnsi(withoutKubernetesPrefix.replace(RFC3339_PREFIX, "")),
  };
}

function parseLogEvent(event: string): { container?: string; timestamp?: string; message: string } {
  const [first = "", ...continuations] = event.split("\n");
  const parsed = parseLogLine(first);
  return {
    ...parsed,
    message: [parsed.message, ...continuations.map((line) => parseLogLine(line).message)].join("\n"),
  };
}

export function buildLogTimeline(
  observations: readonly ServiceLogObservation[],
): LogTimelineRecord[] {
  const errors: LogTimelineRecord[] = [];
  const timeline: LogTimelineRecord[] = [];
  let sequence = 0;
  for (const observation of observations) {
    for (const source of observation.sources ?? []) {
      const { sourceId, targetId, owner } = source;
      const origin = { service: observation.service, instance: "source" as const, sourceId, targetId, owner };
      if (source.captureStatus === "skipped") continue;
      if (source.captureStatus !== "complete") errors.push({
        ...origin, kind: "collection_error", sequence: sequence++,
        message: `${source.captureStatus}: ${source.reason ?? "日志覆盖不完整"}`,
      });
      for (const record of source.events) timeline.push({
        ...origin, kind: "log", sequence: sequence++, stream: record.stream, sourceSequence: record.sequence,
        timestamp: record.timestamp && logTimestampNanos(record.timestamp) !== undefined ? record.timestamp : undefined,
        message: stripAnsi(record.message),
      });
    }
    for (const pod of observation.pods) {
      for (const event of pod.events) {
        if (event.startsWith("[collect-error")) {
          errors.push({
            kind: "collection_error",
            service: observation.service,
            pod: pod.pod,
            instance: "current",
            message: event,
            sequence: sequence++,
          });
          continue;
        }
        const parsed = parseLogEvent(event);
        timeline.push({
          kind: "log",
          service: observation.service,
          pod: pod.pod,
          container: parsed.container,
          instance: "current",
          timestamp: parsed.timestamp,
          message: parsed.message,
          sequence: sequence++,
        });
      }
      for (const previous of pod.previous ?? []) {
        for (const event of previous.events) {
          const parsed = parseLogEvent(event);
          timeline.push({
            kind: "log",
            service: observation.service,
            pod: pod.pod,
            container: parsed.container ?? previous.container,
            instance: "previous",
            timestamp: parsed.timestamp,
            message: parsed.message,
            sequence: sequence++,
          });
        }
        for (const line of previous.unfilteredTail ?? []) {
          const parsed = parseLogEvent(line);
          timeline.push({
            kind: "log",
            service: observation.service,
            pod: pod.pod,
            container: parsed.container ?? previous.container,
            instance: "previous",
            unfiltered: true,
            timestamp: parsed.timestamp,
            message: parsed.message,
            sequence: sequence++,
          });
        }
      }
    }
  }
  timeline.sort((left, right) => {
    if (left.timestamp !== undefined && right.timestamp !== undefined) {
      return Date.parse(left.timestamp) - Date.parse(right.timestamp) || left.sequence - right.sequence;
    }
    if (left.timestamp !== undefined) return -1;
    if (right.timestamp !== undefined) return 1;
    return left.sequence - right.sequence;
  });
  return [...errors, ...timeline];
}

function failureSummary(facts: LogInspectionFacts): string | undefined {
  if (facts.runtime.status !== "collected") {
    return `# log 采集失败\n\n${facts.runtime.reason}\n`;
  }
  if (facts.servicePods.status !== "collected") {
    return `# log 采集失败\n\n${facts.servicePods.reason}\n`;
  }
  return undefined;
}

function formatTiming(r: LogCaptureResult): string {
  return [r.reused ? "复用" : "", r.queueMs !== undefined ? `排队 ${r.queueMs}ms` : "",
    r.budgetWaitMs !== undefined ? `等预算 ${r.budgetWaitMs}ms` : "",
    r.readMs !== undefined ? `读取阶段 ${r.readMs}ms` : "", `${r.bytesRead} B`,
    r.timeoutStage ? `超时阶段 ${r.timeoutStage}` : ""].filter(Boolean).join(" · ");
}

export function formatLogCaptureStats(stats: LogRenderStats, serviceMode = false): string {
  const first = stats.firstMatchMs === undefined ? "未命中" : `${(stats.firstMatchMs / 1000).toFixed(2)} s`;
  const sources = stats.sourceCount ? `自定义日志采集 ${stats.sourceCount} 路，` : "";
  const reads = `Pod 日志计划 ${stats.plannedReadCount ?? 0} 次，实际发起 ${stats.startedReadCount ?? 0} 次`;
  const coverage = `完整 ${stats.completeCount ?? 0}，部分 ${stats.partialCount}，不可用 ${stats.unavailableCount}，跳过 ${stats.skippedCount ?? 0}`;
  return `${reads}；来源覆盖（${coverage}）；${sources}候选 ${stats.podCount} Pod，扫描 ${stats.scannedPodCount} Pod，${serviceMode ? "窗口内有日志" : "关联命中"} ${stats.matchedPodCount} Pod；下载 ${(stats.bytesRead / 1024 / 1024).toFixed(2)} MiB；复用 ${stats.reusedCaptureCount ?? 0} 路日志；首次命中 ${first}；采集 wall-clock ${(stats.wallMs / 1000).toFixed(2)} s`;
}

export function renderLogResult(
  config: LogProbeConfig,
  diagnosis: LogDiagnosis,
): LogRenderResult {
  const { facts, observations } = diagnosis.evidence;
  const stats = observations.reduce<LogRenderStats>((total, service) => {
    if (service.capture) {
      total.bytesRead += service.capture.bytesRead;
      total.reusedCaptureCount = (total.reusedCaptureCount ?? 0) + (service.capture.reusedCaptureCount ?? 0);
      total.matchedPodCount += service.capture.matchedPodCount;
      total.scannedPodCount += service.capture.scannedPodCount;
      total.wallMs = Math.max(total.wallMs, service.capture.wallMs);
      if (service.capture.firstMatchMs !== undefined) {
        total.firstMatchMs = Math.min(total.firstMatchMs ?? Infinity, service.capture.firstMatchMs);
      }
    }
    for (const source of service.sources ?? []) {
      total.sourceCount = (total.sourceCount ?? 0) + 1;
      total.matchedEventCount += source.events.length;
      total.bytesRead += source.bytesRead;
      total.wallMs = Math.max(total.wallMs, source.durationMs);
      if (source.reused) total.reusedCaptureCount = (total.reusedCaptureCount ?? 0) + 1;
      if (source.firstMatchMs !== undefined) total.firstMatchMs = Math.min(total.firstMatchMs ?? Infinity, source.firstMatchMs);
    }
    total.plannedReadCount = (total.plannedReadCount ?? 0) + (service.requests?.length ?? 0);
    total.startedReadCount = (total.startedReadCount ?? 0) + (service.requests?.filter(r => r.readStarted && !r.reused).length ?? 0);
    const captures = [...service.pods, ...service.sources ?? []];
    total.completeCount = (total.completeCount ?? 0) + captures.filter(c => c.captureStatus === "complete").length;
    total.skippedCount = (total.skippedCount ?? 0) + captures.filter(c => c.captureStatus === "skipped").length;
    total.podCount += service.pods.length;
    total.matchedEventCount += service.pods.reduce(
      (count, pod) => count
        + pod.events.filter((event) => !event.startsWith("[collect-error")).length
        + (pod.previous ?? []).reduce((sum, previous) => sum + previous.events.length, 0),
      0,
    );
    total.previousContainerCount += service.pods.reduce(
      (count, pod) => count + new Set(pod.previous?.map(previous => previous.container)).size,
      0,
    );
    total.partialCount += captures.filter((pod) => pod.captureStatus === "partial").length;
    total.unavailableCount += captures.filter((pod) => pod.captureStatus === "unavailable").length;
    return total;
  }, {
    bytesRead: 0,
    matchedPodCount: 0,
    scannedPodCount: 0,
    wallMs: 0,
    podCount: 0,
    matchedEventCount: 0,
    previousContainerCount: 0,
    partialCount: 0,
    unavailableCount: 0,
  });
  const timeline = buildLogTimeline(observations);
  for (const record of timeline) {
    if (record.kind === "log" && !record.unfiltered && config.bizId !== undefined) {
      record.matches = matchLogKeys(record.message.split("\n")[0]!, logKeys(config), record.service);
    }
  }
  const failed = failureSummary(facts);
  if (failed && !stats.sourceCount) return { timeline, summary: failed, stats };

  const scopeLabel = config.bizId === undefined ? "全部窗口日志" : "输入 key 或已解析对象关联日志（共享对象命中不代表请求归属）";
  const lines = [
    `# log 采集摘要：${config.bizId === undefined ? "Service / 时间范围" : config.bizId}`,
    "",
    `- namespace: \`${config.namespace}\``,
    `- services: ${config.services.map((service) => `\`${service}\``).join(", ")}`,
    `- 命中日志事件: ${stats.matchedEventCount}  previous 容器: ${stats.previousContainerCount}`,
    `- ${formatLogCaptureStats(stats, config.bizId === undefined)}`,
    `- 时间窗口: ${config.sinceTime ? `since-time=${config.sinceTime}` : `since=${config.since}`}${config.untilTime ? ` until-time=${config.untilTime}（含边界）` : ""}`,
    ...(config.window?.source === "trace" ? [
      "- 自动范围仅覆盖本轮完整 Trace 及其余量，未覆盖的历史时段不能排除异常。",
      ...(config.window.ranges ?? []).map((r, i) => `- 窗口 ${i + 1} · ${r.sinceTime} 至 ${r.untilTime}`),
    ] : []),
    `- 首次命中按${config.bizId === undefined ? "窗口内日志" : " trace 或对象身份 "}统计，早于错误/内容筛选；复用 raw 的读取不重复计入下载量；采集 wall-clock 从日志采集开始计时，包含 Pod 发现和排队。`,
    `- 过滤: ${config.errorsOnly ? "errors-only" : scopeLabel}${config.pattern ? ` + /${config.pattern}/` : ""}`,
  ];
  for (const item of observations) {
    for (const r of item.requests ?? []) {
      const range = r.rangeIndex === undefined ? "" : ` 窗口 ${r.rangeIndex + 1}`;
      lines.push(`- ${item.service}/${r.pod}/${r.container}${r.previous ? " previous" : ""}${range} · ${r.captureStatus} · ${formatTiming(r)}`);
    }
    for (const source of item.sources ?? []) {
      const detail = source.captureStatus === "skipped" ? source.reason : formatTiming(source);
      lines.push(`- ${item.service}/${source.sourceId}/${source.targetId ?? "?"} · ${source.captureStatus} · ${source.events.length} 条 · ${detail}`);
    }
  }
  const captureGaps = gapMessages(diagnosis.findings);
  const resolutionGaps = config.resolutionGaps ?? [];
  lines.push(
    ...resolutionGaps.map(gap => `- 关联缺口: ${gap}`),
    ...captureGaps.map(gap => `- 采集缺口: ${gap}`),
    ...logEvidenceImpact(resolutionGaps, [...captureGaps, ...resolutionGaps]).map(impact => `- ${impact}`),
  );
  if (stats.previousContainerCount > 0) {
    const lastByTarget = new Map<string, string>();
    for (const record of timeline) {
      if (record.instance !== "previous" || !record.timestamp) continue;
      const key = `${record.pod}/${record.container ?? "?"}`;
      const known = lastByTarget.get(key);
      if (!known || Date.parse(record.timestamp) > Date.parse(known)) lastByTarget.set(key, record.timestamp);
    }
    const details = [...lastByTarget.entries()].map(([target, ts]) => `\`${target}\` 上次运行日志止于 ${ts}`);
    lines.push(
      `- ⚠️ ${stats.previousContainerCount} 个容器存在 previous 日志（发生过重启/终止），已采集`
        + (details.length ? `：${details.join("；")}` : "")
        + (config.errorsOnly || config.pattern ? "；筛选模式下已附未过滤的尾部日志（中断点取证）" : ""),
    );
  }
  lines.push(
    "",
  );
  if (stats.podCount === 0 && !stats.sourceCount) {
    lines.push("", "> 未找到目标服务的运行中 pod；请确认 namespace 与 --service。");
  } else if (!stats.podCount && stats.skippedCount && stats.skippedCount === stats.sourceCount) {
    lines.push("", "> 本次自定义日志目标均无需采集，详见各目标的跳过原因。");
  } else if (stats.firstMatchMs !== undefined && stats.matchedEventCount === 0) {
    lines.push("", `> 找到${config.bizId === undefined ? "窗口内" : "关联"}日志，但没有日志满足错误/内容筛选条件。`);
  } else if (stats.matchedEventCount === 0) {
    lines.push("", config.bizId === undefined
      ? "> 时间窗口内没有日志；可能该时段无输出或已超出 Pod 日志保留期。"
      : "> 未命中日志；可能已超出 pod 日志保留期，或 trace / 关联对象未出现在这些服务。");
  }
  return { timeline, summary: lines.join("\n"), stats };
}
