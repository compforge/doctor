import { expect, test } from "bun:test";
import { createServiceCatalog, type PluginDefinition, type ServiceTraceDataSource } from "@compforge/doctor-plugin";
import type { TraceRequest, TraceSnapshot } from "@compforge/harness-toolbox/tracedb";
import { traceExtension } from "../../packages/plugin/tests/extension-fixture";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { CommandContext, CommandStatus } from "../src/command";
import { SerializeContext } from "../src/command/serialization/context";
import { RenderContext } from "../src/report/context";
import { createCollectCommand } from "../src/collect/composite";
import { runCollectTrace } from "../src/collect/trace";
import { traceCommand } from "../src/collect/trace/command";
import { prepareTraceViews } from "../src/collect/trace/views";
import { readTraceSnapshot } from "../src/collect/trace/snapshot";
import { readServiceEvidence } from "../src/collect/service-evidence";
import { traceLogWindows } from "../src/collect/log/trace-window";

function apmFixture() {
  const calls: TraceRequest[] = [];
  const timeWindow = { from: "2026-01-01T00:00:00Z" };
  const lifecycle: string[] = [];
  const store: ServiceTraceDataSource = {
    id: "events", kind: "tracedb", backend: "apmplus",
    source: { async resolve(context) {
      expect(context.target.namespace).toBe("test");
      const key = "fixture-" + context.target.namespace;
      return {
        kind: "apmplus", id: () => key, clientKey: key,
        createClient: () => ({
          async initialize() { lifecycle.push("open"); },
          async dispose() { lifecycle.push("close"); },
          reader: {
            async listSpans() { return { matches: [], truncated: false }; },
            async getTrace(request): Promise<TraceSnapshot> {
              calls.push(request);
              if (request.traceId === "events") return {
                traceId: request.traceId, kind: "apmplus", truncated: false, spans: [
                  { SpanId: "stream", StartTimeMicrosecond: 123450000, DurationMicroseconds: 5000000,
                    OperationName: "GET", ServiceName: "gateway", error: false,
                    Attributes: { "url.template": "/events", "http.response.header.content-type": "text/event-stream" } },
                ],
              };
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
        }),
      };
    } },
  };
  const plugin: PluginDefinition = {
    id: "test", version: "1", services: createServiceCatalog([{
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "api", workloads: [], dataSources: [store],
      extensions: [traceExtension({ endpoint: { host: "test", port: 80 }, access: {},
        resolve: async (ctx, input) => {
          const client = await ctx.clients.get(store.source);
          await client.reader.listSpans({ start: 0, end: 100, limit: 1 });
          expect(input.timeWindow).toEqual(timeWindow);
          if (input.bizId === "events") return [{ traceId: "events", resolvedAs: "request" }];
          return [{ traceId: "shared", resolvedAs: "request", suggestTime: 123 },
            ...input.bizId === "b" ? ["empty", "error", "omitted"].map(traceId => ({ traceId, resolvedAs: "request" })) : []];
        } })],
    }]),
    trace: { analysis: {}, reader: { service: "api", dataSource: store.id, maxTraces: 3, maxSpans: 100 } },
  };
  const context = new CommandContext({ kubernetes: { kubeconfig: { source: "test" }, channel: {
    available: true, client: { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false, command: [] },
  } } });
  const destination = mkdtempSync(join(tmpdir(), "doctor-saved-"));
  const offline = new CommandContext({});
  return { calls, lifecycle, timeWindow, plugin, context, destination, offline, async dispose() {
    await context.disposeClients();
    await offline.disposeClients();
    for (const artifact of offline.artifacts.list()) rmSync(artifact.path, { recursive: true, force: true });
    const first = context.artifacts.list()[0];
    if (first) rmSync(dirname(first.path), { recursive: true, force: true });
    rmSync(destination, { recursive: true, force: true });
  } };
}

// @case An exhausted bounded scan still supports observed stream timings and offline navigation.
test("unknown coverage keeps observed SSE measurements without narrowing logs or reporting a gap", async () => {
  const { context, plugin, timeWindow, destination, offline, calls, dispose } = apmFixture();
  try {
    const result = await runCollectTrace({ bizIds: ["events"], namespace: "test", lookupWindow: timeWindow,
      pageSize: "100" }, plugin, context);
    expect(result.status).toBe(CommandStatus.Ok);
    const item = result.output!.items[0]!;
    expect(item.status).toBe(CommandStatus.Ok);
    expect(item.reason).toBeUndefined();
    expect(traceLogWindows(result.output)).toEqual([]);
    const dir = item.artifacts[0]!.path;
    const snapshot = readTraceSnapshot(dir);
    expect(snapshot.collection).toMatchObject({ coverage: { status: "unknown", observed: 1 } });
    expect(snapshot.measurements.sources.map(s => s.kind)).toEqual(["sse"]);
    expect(snapshot.views.default.rows.items[0]!.kind).toBe("sse");
    await prepareTraceViews(result, {});
    expect(readFileSync(join(dir, "view.txt"), "utf8")).toContain("coverage=unknown");
    await SerializeContext.create(destination, traceCommand, result);
    const evidence = readServiceEvidence(destination, "manifest.json", "trace");
    expect(evidence.find(row => row.service === "gateway")).toMatchObject({ gap: false });
    const replay = await traceCommand.run(offline, { bizIds: [], from: destination, node: "stream", view: "measurements" });
    expect(replay.status).toBe(CommandStatus.Ok);
    expect(calls).toHaveLength(1);
  } finally { await dispose(); }
});

test("TraceDB shares reads, renders partial native evidence and supports offline span selection", async () => {
  const { calls, lifecycle, timeWindow, plugin, context, destination, offline, dispose } = apmFixture();
  try {
    const result = await runCollectTrace({ bizIds: ["a", "b"], namespace: "test", lookupWindow: timeWindow,
      pageSize: "100" }, plugin, context);
    expect(lifecycle).toEqual(["open"]);
    expect(calls.map(call => call.traceId)).toEqual(["shared", "empty", "error"]);
    expect(calls[0]).toEqual({ traceId: "shared", suggestTime: 123, maxSpans: 100 });
    expect(result.status).toBe(CommandStatus.Partial);
    expect(result.output!.selection?.truncated).toBeDefined();
    expect(result.output!.items[1]!.reason).not.toContain("secret");
    expect(traceLogWindows(result.output)).toEqual([]);
    const manifests = result.output!.items[1]!.artifacts.map(({ path }) =>
      JSON.parse(readFileSync(join(path, "collection.json"), "utf8")));
    expect(manifests.find(m => m.target.trace_id === "empty").items).toMatchObject([
      { id: "tracedb", status: "collected" }, { id: "analysis", status: "unavailable" },
    ]);
    expect(manifests.find(m => m.target.trace_id === "error").items).toMatchObject([
      { id: "tracedb", status: "failed", errorKind: "invalid_response" },
    ]);
    expect(JSON.stringify(manifests)).not.toContain("secret vendor request");
    const first = result.output!.items[0]!.artifacts[0]!;
    expect(readFileSync(join(first.path, "spans.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).TraceId))
      .toEqual(["shared", "shared"]);
    expect(JSON.parse(readFileSync(join(first.path, "tree.json"), "utf8"))).toMatchObject({ trace_id: "shared" });
    expect(JSON.parse(readFileSync(join(first.path, "findings.json"), "utf8"))).toBeDefined();
    expect(readTraceSnapshot(first.path)).toMatchObject({ collection: { source: "apmplus",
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
  } finally { await dispose(); }
  expect(lifecycle).toEqual(["open", "close"]);
});

test("collect resolves the declared TraceDB ConfigMap and renders a Jaeger snapshot", async () => {
  const requests: string[] = [];
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push(new URL(request.url).pathname);
    return Response.json({ kind: "ConfigMap", data: { index: "test-spans" } });
  } });
  const directory = mkdtempSync(join(tmpdir(), "doctor-tracedb-"));
  const kubeconfig = join(directory, "config.json");
  writeFileSync(kubeconfig, JSON.stringify({ apiVersion: "v1", kind: "Config", "current-context": "test",
    clusters: [{ name: "test", cluster: { server: api.url.origin } }],
    contexts: [{ name: "test", context: { cluster: "test", user: "test" } }], users: [{ name: "test", user: {} }] }));
  const store: ServiceTraceDataSource = {
    kind: "tracedb", id: "spans", backend: "jaeger",
    access: { kubernetes: [{ requirement: "required", purpose: "Locate the trace index",
      rule: { verb: "get", resource: "configmaps", resourceName: "trace-config" } }] },
    source: { async resolve(context) {
      const { data } = await context.infra.kubernetes.get<{ data: { index: string } }>({
        apiVersion: "v1", resource: "configmaps", name: "trace-config",
      });
      return { id: () => data.index, clientKey: data.index, kind: "jaeger",
        createClient: () => ({
          async initialize() {}, async dispose() {},
          reader: {
            async listSpans() { throw new Error("No discovery expected"); },
            async getTrace({ traceId }) {
              return { kind: "jaeger", traceId, truncated: false, spans: [
                { traceID: traceId, spanID: "root", operationName: data.index, startTime: 3000, duration: 500 },
              ] };
            },
          },
        }),
      };
    } },
  };
  const plugin: PluginDefinition = {
    id: "test", version: "1", services: createServiceCatalog([{
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "api", workloads: [], dataSources: [store],
      extensions: [traceExtension({ endpoint: { host: "test", port: 80 }, access: {},
        resolve: async () => [{ traceId: "t", resolvedAs: "request" }] })],
    }]),
    trace: { analysis: {}, reader: { service: "api", dataSource: store.id, maxTraces: 1, maxSpans: 10 } },
  };
  const context = new CommandContext({ kubernetes: { kubeconfig: { source: "test", kubeconfig }, channel: {
    available: true, client: { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false, command: [] },
  } } }, undefined, { plugin });
  try {
    const command = createCollectCommand();
    const result = await command.run(context, { kinds: ["trace"], namespace: "demo", bizIds: ["request"] });
    expect(requests).toEqual(["/api/v1/namespaces/demo/configmaps/trace-config"]);
    expect(result.status).toBe(CommandStatus.Ok);
    const renderer = new RenderContext(result.artifacts, "test");
    await renderer.render(command, result);
    expect(renderer.failures).toHaveLength(0);
    const trace = result.artifacts.find(item => existsSync(join(item.path, "analysis.json")))!;
    expect(readTraceSnapshot(trace.path)).toMatchObject({ collection: { coverage: { status: "complete" }, source: "jaeger" },
      spans: [{ name: "test-spans" }] });
    expect(readFileSync(join(trace.path, "trace.html"), "utf8")).toContain("<title>trace t</title>");
  } finally {
    await context.disposeClients();
    api.stop(true);
    for (const dir of new Set(context.artifacts.list().map(item => dirname(item.path)))) {
      if (dir.startsWith(join(tmpdir(), "doctor-collect-"))) rmSync(dir, { recursive: true, force: true });
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
