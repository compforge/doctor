import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { SearchEngine } from "@compforge/harness-toolbox/search/opensearch";
import { JaegerReader } from "@compforge/harness-toolbox/tracedb/jaeger";
import type { EvidenceBundle } from "../evidence";

export interface TraceOperationStats {
  service: string;
  operation: string;
  count: number;
  firstStartMs?: number;
  lastStartMs?: number;
  lastEndMs?: number;
}

export interface TraceStats {
  total: number;
  services: Record<string, number>;
  operations: Map<string, TraceOperationStats>;
  errorSpans: number;
  errors?: { timeMs?: number; service: string; spanId: string; operation: string; message: string }[];
  minStartMs?: number;
  maxEndMs?: number;
}

export function newTraceStats(): TraceStats {
  return { total: 0, services: {}, operations: new Map(), errorSpans: 0 };
}

/** 按页累计统计（jaeger span _source 字段：process.serviceName / startTimeMillis / duration(µs) / tags）。 */
export function accumulateStats(stats: TraceStats, sources: Array<Record<string, any>>): void {
  for (const source of sources) {
    stats.total += 1;
    const service = String(source?.process?.serviceName ?? "(unknown)");
    stats.services[service] = (stats.services[service] ?? 0) + 1;
    const operation = String(source?.operationName ?? "(unknown)");
    // Preserve the exact service/operation pair across pages; names may contain any delimiter.
    const key = JSON.stringify([service, operation]);
    let group = stats.operations.get(key);
    if (!group) {
      group = { service, operation, count: 0 };
      stats.operations.set(key, group);
    }
    group.count += 1;
    const start = Number(source?.startTimeMillis ?? (source?.startTime === undefined ? undefined : Number(source.startTime) / 1000));
    if (Number.isFinite(start)) {
      stats.minStartMs = stats.minStartMs === undefined ? start : Math.min(stats.minStartMs, start);
      const end = start + (Number.isFinite(Number(source?.duration)) ? Number(source.duration) / 1000 : 0);
      stats.maxEndMs = stats.maxEndMs === undefined ? end : Math.max(stats.maxEndMs, end);
      group.firstStartMs = group.firstStartMs === undefined ? start : Math.min(group.firstStartMs, start);
      group.lastStartMs = group.lastStartMs === undefined ? start : Math.max(group.lastStartMs, start);
      group.lastEndMs = group.lastEndMs === undefined ? end : Math.max(group.lastEndMs, end);
    }
    const tags = Array.isArray(source?.tags) ? source.tags : [];
    const isError = tags.some(
      (tag: Record<string, unknown>) =>
        (tag?.key === "error" && (tag?.value === true || tag?.value === "true")) ||
        (tag?.key === "otel.status_code" && tag?.value === "ERROR"),
    );
    if (isError) {
      stats.errorSpans += 1;
      const exception = (Array.isArray(source.logs) ? source.logs : []).find((log: Record<string, any>) =>
        Array.isArray(log.fields) && log.fields.some((field: Record<string, unknown>) => field.key === "exception.message"));
      const message = exception?.fields.find((field: Record<string, unknown>) => field.key === "exception.message")?.value
        ?? tags.find((tag: Record<string, unknown>) => tag.key === "otel.status_description")?.value ?? "error span";
      const exceptionTime = Number(exception?.timestamp) / 1000;
      const timeMs = Number.isFinite(exceptionTime) ? exceptionTime
        : Number.isFinite(start) ? start + (Number(source.duration) || 0) / 1000 : undefined;
      stats.errors = [...(stats.errors ?? []), { timeMs, service: String(service),
        spanId: String(source.spanID ?? "unknown"), operation: String(source.operationName ?? "unknown").slice(0, 160),
        message: String(message).slice(0, 512) }]
        .sort((a, b) => (a.timeMs ?? Infinity) - (b.timeMs ?? Infinity)).slice(0, 20);
    }
  }
}

export interface TraceProbeOptions {
  traceId: string;
  spanId?: string;
  index: string;
  pageSize: number;
  outputDir: string;
  signal?: AbortSignal;
}

export type TraceProbeResult =
  | {
      ok: true;
      traceId: string;
      count: number;
      downloaded: number;
      complete: boolean;
      stats: TraceStats;
    }
  | {
      ok: false;
      title: string;
      reason: string;
      downloaded?: number;
      count?: number;
      traceId?: string;
    };

/** 执行确定性的 trace 查询与全量下载；访问通道已由 preparation 准备完成。 */
export async function probeTrace(
  search: SearchEngine,
  opts: TraceProbeOptions,
  bundle: EvidenceBundle,
  log: (line: string) => void,
): Promise<TraceProbeResult> {
  const { traceId, spanId, pageSize, signal } = opts;
  const selection = { traceId, spanId };
  log(`[collect] 查询 span 总数（trace_id=${traceId}，index=${opts.index}）…`);
  let reader: JaegerReader;
  let count: number;
  try {
    reader = new JaegerReader(search, opts.index);
    count = await reader.countSpans(selection, signal);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    bundle.record("count", { status: "failed", reason });
    log(`[collect] count 失败：${reason}`);
    return { ok: false, title: "span 总数查询失败", reason, traceId };
  }
  bundle.record("count", { status: "collected", output: String(count) });
  if (count === 0) {
    const reason = `index '${opts.index}' 中没有该 trace${opts.spanId ? ` / span ${opts.spanId}` : ""} 的 span；需结合数据源健康证据、--index-date 与目标环境判断，不能据此证明请求没有产生 span`;
    log(`[collect] index '${opts.index}' 中没有 trace_id=${traceId} 的 span（请结合附带的数据源健康、索引范围及保留期判断）`);
    return { ok: false, title: "span 总数为 0", reason, traceId };
  }

  log(`[collect] 下载 ${count} 个 span…`);
  const spansPath = join(opts.outputDir, "spans.jsonl");
  const stats = newTraceStats();
  try {
    // @spec Persist each page before requesting another so a later failure preserves the evidence.
    // @link cli/docs/commands/trace.md
    for await (const sources of reader.spanPages({ ...selection, pageSize }, signal)) {
      appendFileSync(spansPath, `${sources.map((source) => JSON.stringify(source)).join("\n")}\n`, "utf-8");
      accumulateStats(stats, sources);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    bundle.record("download", { status: stats.total ? "partial" : "failed", stepStatus: "failed", reason });
    log(`[collect] 下载失败：${reason}（已下载 ${stats.total} 条保留在 spans.jsonl）`);
    return {
      ok: false,
      title: "span 下载中断", count, downloaded: stats.total,
      reason: `${reason}；spans.jsonl 保留已下载的 ${stats.total} 条`,
      traceId,
    };
  }

  const downloaded = stats.total;
  const complete = downloaded === count;
  bundle.record("download", {
    status: downloaded === 0 ? "failed" : complete ? "collected" : "partial",
    reason: complete ? undefined : `下载条数 ${downloaded} != count ${count}（下载期间索引可能有写入/滚动）`,
    output: `count=${count} downloaded=${downloaded}`,
  });
  return { ok: true, traceId, count, downloaded, complete, stats };
}
