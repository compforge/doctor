import { parseDuration } from "@compforge/harness-toolbox/duration";
import { CommandInputError } from "../../command";
import type { DataLogWindow, DataLogWindows, DataWindowRejection } from "./data-window";
import { resolveTimeWindow, type TimeWindowOptions } from "../time-window";

export interface TraceLogWindow {
  readonly bizId: string;
  readonly traceId: string;
  readonly startMs: number;
  readonly endMs: number;
}

const DEFAULT_LOG_SINCE = "6h";
const DEFAULT_LOG_WINDOW_MS = 6 * 60 * 60_000;
const UUID_V7_LEAD_MS = 60_000;
const COMPACT_UUID_V7 = /^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/i;

/** 显式窗口优先；UUIDv7 只缩小默认范围，不让旧 ID 扩大原有日志扫描。 */
export function resolveLogTimeWindow(input: TimeWindowOptions & { id?: string; now?: Date }): { since?: string; sinceTime?: string } {
  if (input.sinceTime) return { sinceTime: input.sinceTime };
  const lookback = (since: string) => input.untilTime
    ? { sinceTime: resolveTimeWindow({ since, untilTime: input.untilTime })!.from }
    : { since };
  if (input.since) return lookback(input.since);

  const compact = input.id?.replaceAll("-", "") ?? "";
  if (!COMPACT_UUID_V7.test(compact)) return lookback(DEFAULT_LOG_SINCE);
  const timestampMs = Number.parseInt(compact.slice(0, 12), 16);
  const nowMs = input.untilTime ? Date.parse(input.untilTime) : (input.now ?? new Date()).getTime();
  if (timestampMs < nowMs - DEFAULT_LOG_WINDOW_MS || timestampMs > nowMs + UUID_V7_LEAD_MS) {
    return lookback(DEFAULT_LOG_SINCE);
  }
  return { sinceTime: new Date(timestampMs - UUID_V7_LEAD_MS).toISOString() };
}

/** Reject ambiguous/invalid upper bounds before any remote access. */
export function validateLogTimeWindow(input: TimeWindowOptions): void {
  resolveTimeWindow(input);
}

export const DEFAULT_TIME_PADDING = "10m";

export function timePaddingMs(value = DEFAULT_TIME_PADDING): number {
  try { return parseDuration(value); }
  catch { throw new CommandInputError(`time-padding 必须是正时长，例如 10m：${value}`); }
}

export interface AppliedLogWindow {
  source: "data" | "trace";
  contribution?: DataLogWindow;
  traceIds?: readonly string[];
  from: string;
  to: string;
  fromSource: "data" | "trace" | "lookback";
  toSource: "data" | "trace" | "collection-start";
  timePadding: string;
  paddingSource: "cli" | "contribution" | "profile" | "default";
}

export interface LogTimeWindow extends TimeWindowOptions {
  source: "explicit" | "data" | "trace" | "default";
  windows: readonly AppliedLogWindow[];
  rejected: readonly DataWindowRejection[];
  /** Padded disjoint intervals. sinceTime and untilTime describe their outer bounds. */
  ranges?: readonly { sinceTime: string; untilTime: string }[];
  fallbackReason?: string;
}

/**
 * @spec Explicit bounds win. Only complete coverage of all resolved traces can supersede business windows.
 * @rule A missing bound is filled independently. Conflicting or unrepresentable intervals are rejected, never swapped.
 * @see {@link ../../../docs/commands/log.md#自动采集窗口}
 */
export function selectLogTimeWindow(input: TimeWindowOptions & {
  id?: string; traceIds: readonly string[]; traceWindows?: readonly TraceLogWindow[];
  dataWindows?: DataLogWindows; timePadding?: string; profileTimePadding?: string; now?: Date;
}): LogTimeWindow {
  // Explicit configuration errors must fail rather than select a lower-priority value.
  timePaddingMs(input.timePadding ?? input.profileTimePadding);
  const explicit = input.since !== undefined || input.sinceTime !== undefined || input.untilTime !== undefined;
  if (explicit) return { ...resolveLogTimeWindow(input), untilTime: input.untilTime, source: "explicit", windows: [], rejected: [] };
  const rejected = [...(input.dataWindows?.rejected.filter(item => item.bizId === input.id) ?? [])];
  const padding = (contribution?: DataLogWindow): Pick<AppliedLogWindow, "timePadding" | "paddingSource"> => {
    if (input.timePadding !== undefined) return { timePadding: input.timePadding, paddingSource: "cli" };
    if (contribution?.window.timePadding !== undefined) return { timePadding: contribution.window.timePadding, paddingSource: "contribution" };
    if (input.profileTimePadding !== undefined) return { timePadding: input.profileTimePadding, paddingSource: "profile" };
    return { timePadding: DEFAULT_TIME_PADDING, paddingSource: "default" };
  };
  const traces = [...new Set(input.traceIds)].map(traceId =>
    input.traceWindows?.find(window => window.bizId === input.id && window.traceId === traceId));
  const tracePadding = padding();
  const margin = timePaddingMs(tracePadding.timePadding);
  if (traces.length && traces.every((t): t is TraceLogWindow => t !== undefined && t.startMs <= t.endMs
    && Number.isFinite(new Date(t.startMs - margin).getTime()) && Number.isFinite(new Date(t.endMs + margin).getTime()))) {
    const windows: AppliedLogWindow[] = [];
    const ranges: { sinceTime: string; untilTime: string }[] = [];
    for (const { traceId, startMs, endMs } of traces.sort((a, b) => a.startMs - b.startMs)) {
      const from = Math.floor(startMs), to = Math.ceil(endMs);
      windows.push({ source: "trace", traceIds: [traceId], ...tracePadding,
        from: new Date(from).toISOString(), to: new Date(to).toISOString(), fromSource: "trace", toSource: "trace" });
      const last = ranges.at(-1);
      if (last && from - margin <= Date.parse(last.untilTime)) {
        last.untilTime = new Date(Math.max(Date.parse(last.untilTime), to + margin)).toISOString();
      } else ranges.push({ sinceTime: new Date(from - margin).toISOString(), untilTime: new Date(to + margin).toISOString() });
    }
    return { source: "trace", sinceTime: ranges[0]!.sinceTime, untilTime: ranges.at(-1)!.untilTime, ranges, windows, rejected };
  }

  const windows: AppliedLogWindow[] = [];
  let startMs = Infinity, endMs = -Infinity;
  const add = (window: AppliedLogWindow): boolean => {
    const from = Date.parse(window.from), to = Date.parse(window.to), margin = timePaddingMs(window.timePadding);
    if (from > to || !Number.isFinite(new Date(from - margin).getTime()) || !Number.isFinite(new Date(to + margin).getTime())) return false;
    startMs = Math.min(startMs, from - margin);
    endMs = Math.max(endMs, to + margin);
    windows.push(window);
    return true;
  };
  for (const contribution of input.dataWindows?.windows ?? []) {
    if (contribution.bizId !== input.id || contribution.window.identity.value !== input.id) continue;
    const { window } = contribution;
    const to = window.to ?? (input.now ?? new Date()).toISOString();
    const from = window.from ?? resolveLogTimeWindow({ untilTime: to }).sinceTime!;
    if (!add({ source: "data", contribution, from, to,
      fromSource: window.from !== undefined ? "data" : "lookback",
      toSource: window.to !== undefined ? "data" : "collection-start",
      ...padding(contribution),
    })) rejected.push({ bizId: contribution.bizId, service: contribution.service, queryId: contribution.queryId,
      factIndex: contribution.factIndex, reason: "补齐或 padding 后的窗口冲突或超出可表示范围" });
  }
  if (windows.length) return { source: windows[0]!.source, sinceTime: new Date(startMs).toISOString(),
    untilTime: new Date(endMs).toISOString(), windows, rejected };
  return { ...resolveLogTimeWindow(input), source: "default", windows, rejected,
    fallbackReason: input.id === undefined ? undefined : input.traceIds.length ? "没有可用的完整 Trace 时间范围或窗口超出可表示范围，沿用原有日志窗口" : "无可用 Data 窗口，沿用原有日志窗口",
  };
}
