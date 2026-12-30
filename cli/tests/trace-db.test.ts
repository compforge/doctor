import { expect, test } from "bun:test";
import { createServiceCatalog, type PluginDefinition } from "@compforge/doctor-plugin";
import type { TraceRequest, TraceSnapshot } from "@compforge/harness-toolbox/tracedb";
import { traceExtension } from "../../packages/plugin/tests/extension-fixture";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { CommandContext, CommandStatus } from "../src/command";
import { SerializeContext } from "../src/command/serialization/context";
import { RenderContext } from "../src/report/context";
import { runCollectTrace } from "../src/collect/trace";
import { traceCommand } from "../src/collect/trace/command";
import { prepareTraceViews } from "../src/collect/trace/views";
import { readTraceSnapshot } from "../src/collect/trace/snapshot";
import { traceLogWindows } from "../src/collect/log/trace-window";

test("TraceDB shares reads, renders partial native evidence and supports offline span selection", async () => {
  const calls: TraceRequest[] = [];
  const timeWindow = { from: "2026-01-01T00:00:00Z" };
  const plugin: PluginDefinition = {
    id: "test", version: "1", services: createServiceCatalog([{
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "api", workloads: [],
      extensions: [traceExtension({ endpoint: { host: "test", port: 80 }, access: {},
        resolve: async (_ctx, input) => {
          expect(input.timeWindow).toEqual(timeWindow);
          return [{ traceId: "shared", resolvedAs: "request", suggestTime: 123 },
            ...input.bizId === "b" ? ["empty", "error", "omitted"].map(traceId => ({ traceId, resolvedAs: "request" })) : []];
        } })],
    }]),
    trace: { analysis: {}, reader: { service: "api", maxTraces: 3, maxSpans: 100,
      source: { clientKey: "fixture", createClient: () => ({
        async initialize() {}, async dispose() {}, reader: {
          async getTrace(request): Promise<TraceSnapshot> {
            calls.push(request);
            if (request.traceId === "error") throw new Error("secret vendor request");
            return { traceId: request.traceId, kind: "apmplus", truncated: false,
              spans: request.traceId === "empty" ? [] : [
                { SpanId: "parent", ParentSpanId: "missing", StartTimeMicrosecond: 123450000, DurationMicroseconds: 15000,
                  OperationName: "fixture-parent", ServiceName: "gateway", error: false },
                { SpanId: "s", ParentSpanId: "parent", StartTimeMicrosecond: 123456000, DurationMicroseconds: 5000,
                  OperationName: "fixture-operation", ServiceName: "api", error: false },
              ] };
          },
        },
      }) } } },
  };
  const context = new CommandContext({ kubernetes: { kubeconfig: { source: "test" }, channel: {
    available: true, client: { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false, command: [] },
  } } });
  const destination = mkdtempSync(join(tmpdir(), "doctor-saved-"));
  const offline = new CommandContext({});
  try {
    const result = await runCollectTrace({ bizIds: ["a", "b"], namespace: "test", lookupWindow: timeWindow,
      pageSize: "100" }, plugin, context);
    expect(calls.map(call => call.traceId)).toEqual(["shared", "empty", "error"]);
    expect(calls[0]).toEqual({ traceId: "shared", suggestTime: 123, maxSpans: 100 });
    expect(result.status).toBe(CommandStatus.Partial);
    expect(result.output!.selection?.truncated).toBeDefined();
    expect(result.output!.items[1]!.reason).not.toContain("secret");
    expect(traceLogWindows(result.output)).toEqual([]);
    const first = result.output!.items[0]!.artifacts[0]!;
    expect(readTraceSnapshot(first.path)).toMatchObject({ collection: { complete: false, source: "apmplus",
      coverage: { status: "partial", missingParents: ["missing"] } },
      nodes: [{ node_id: "parent" }, { node_id: "s", parent_node_id: "parent" }],
      spans: [{ span_id: "parent" }, { span_id: "s", name: "fixture-operation", start_ms: 123456, dur_ms: 5 }] });
    await prepareTraceViews(result, {});
    const renderer = new RenderContext(result.artifacts, "test");
    await renderer.render(traceCommand, result);
    expect(renderer.failures).toHaveLength(0);
    expect(readFileSync(join(first.path, "trace.html"), "utf8")).toContain("<title>trace shared</title>");
    await SerializeContext.create(destination, traceCommand, { status: CommandStatus.Partial,
      output: { items: [result.output!.items[0]!] }, artifacts: [first] });
    const replay = await traceCommand.run(offline, { bizIds: [], from: destination, span: "s" });
    expect(replay.status).toBe(CommandStatus.Partial);
    expect(JSON.parse(readFileSync(join(replay.artifacts[0]!.path, "selection.json"), "utf8")).spans[0].raw.SpanId).toBe("s");
    expect(calls).toHaveLength(3);
  } finally {
    await context.disposeClients();
    await offline.disposeClients();
    for (const artifact of offline.artifacts.list()) rmSync(artifact.path, { recursive: true, force: true });
    const first = context.artifacts.list()[0];
    if (first) rmSync(dirname(first.path), { recursive: true, force: true });
    rmSync(destination, { recursive: true, force: true });
  }
});
