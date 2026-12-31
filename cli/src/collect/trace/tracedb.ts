import { aggregateEvidence } from "../outcome";
import type { TraceDBClient, TraceSnapshot } from "@compforge/harness-toolbox/tracedb";
import { ToolboxError } from "@compforge/harness-toolbox/errors";
import type { TraceContributions, TraceCoverage } from "@compforge/trace-harness";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOCTOR_CLI_VERSION } from "../../app/version";
import { CommandStatus } from "../../command";
import type { ResolvedPluginTraceId } from "../../plugin/trace-id";
import { EvidenceBundle } from "../evidence";
import { exportTraceSnapshot, hasTraceGap, TRACE_FILES } from "./snapshot";

/** Share only the bounded observation. Each request retains its own attribution and evidence. */
export function traceBatch(client: TraceDBClient, maxSpans: number, signal: AbortSignal) {
  const reads = new Map<string, Promise<TraceSnapshot>>();
  return async (trace: ResolvedPluginTraceId, dir: string, contributions: TraceContributions) => {
    const bundle = new EvidenceBundle(dir);
    const startedAt = new Date().toISOString();
    const { traceId, suggestTime } = trace;
    let status: CommandStatus = CommandStatus.Failed;
    let reason: string | undefined;
    let coverage: TraceCoverage | undefined;
    let kind: TraceSnapshot["kind"] | undefined;
    let files: Record<string, string> | undefined;
    try {
      signal.throwIfAborted();
      let read = reads.get(traceId);
      if (!read) {
        read = client.reader.getTrace({ traceId, maxSpans, suggestTime }, signal);
        reads.set(traceId, read);
      }
      const snapshot = await read;
      signal.throwIfAborted();
      if (snapshot.traceId !== traceId || snapshot.spans.length > maxSpans) {
        throw new ToolboxError("Invalid trace response", { kind: "invalid_response" });
      }
      const { TraceDBSource } = await import("@compforge/trace-harness");
      const source = new TraceDBSource(snapshot);
      kind = snapshot.kind;
      coverage = source.coverage;
      if (!coverage.observed) {
        await source.close();
        reason = "查询范围内没有 span，无法生成 Trace 报告";
        bundle.record({ id: "tracedb", title: "TraceDB 查询", status: coverage.status === "partial" ? "partial" : "collected", reason });
        bundle.record({ id: "analysis", title: "Trace 报告", status: "unavailable", reason });
      } else {
        const records = snapshot.kind === "apmplus"
          ? snapshot.spans.map(span => ({ ...span, TraceId: traceId })) : snapshot.spans;
        writeFileSync(join(dir, TRACE_FILES.spans), records.map(span => JSON.stringify(span)).join("\n") + "\n", { mode: 0o600 });
        files = { spans: TRACE_FILES.spans };
        const collection = { scope: "trace", source: kind, coverage } as const;
        reason = [trace.incompleteReason, hasTraceGap(collection) && "Trace 覆盖不完整"].filter(Boolean).join("；") || undefined;
        bundle.record({ id: "tracedb", title: "TraceDB 查询", status: reason ? "partial" : "collected", reason });
        await exportTraceSnapshot(dir, traceId, collection, contributions, source);
        files = TRACE_FILES;
        status = aggregateEvidence(bundle.getItems());
      }
    } catch (error) {
      // Vendor exceptions may contain signed requests. Persist only a safe classification.
      if (signal.aborted) status = CommandStatus.Cancelled;
      reason = signal.aborted ? "TraceDB 采集已取消" : files ? "TraceDB 证据投影失败"
        : "TraceDB 读取失败 (" + (error instanceof ToolboxError ? error.kind : "invalid_response") + ")";
      if (files) {
        bundle.record({ id: "analysis", title: "Trace 报告", status: "failed", reason });
        if (!signal.aborted) status = CommandStatus.Partial;
      } else {
        bundle.record({ id: "tracedb", title: "TraceDB 查询", status: "failed", reason,
          errorKind: signal.aborted ? "cancelled" : error instanceof ToolboxError ? error.kind : "invalid_response" });
      }
    }
    const summary = ["# TraceDB", "", "Trace ID: " + traceId, "来源: " + (kind ?? trace.service),
      ...(coverage ? ["覆盖: " + coverage.status, "已观测 span: " + coverage.observed,
        "报告数量: " + (coverage.reported ?? "未知"), "截断: " + coverage.truncated,
        "缺父数量: " + coverage.missingParents.length] : []), reason ?? "", ""].join("\n");
    bundle.addStep({ id: "tracedb", title: "TraceDB 快照", risk: "observe", output: summary, reason,
      status: coverage && (files || !coverage.observed) ? "ok" : "failed" });
    bundle.writeSummary(summary);
    bundle.writeCollection({ doctorVersion: DOCTOR_CLI_VERSION, startedAt, finishedAt: new Date().toISOString(),
      target: { trace_id: traceId, input_id: trace.bizId, scope: "trace", resolved_as: trace.resolvedAs,
        source_id: trace.sourceId, service: trace.service, backend: kind, coverage },
      params: { max_spans: maxSpans, suggest_time: suggestTime }, files, inspectionFacts: {} });
    return { status, reason, coverage };
  };
}
