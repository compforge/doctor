import { CommandStatus } from "../src/command/status";
import { createServiceCatalog, type PluginDefinition } from "@compforge/doctor-plugin";
import type { SearchEngine } from "@compforge/harness-toolbox/search/opensearch";
import { EvidenceDependency, type Detector, type TraceContributions } from "@compforge/trace-harness";
import { describe, expect, test } from "bun:test";
import { strFromU8, unzipSync } from "fflate";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVIDENCE_UNREACHED_REASON } from "../src/collect/evidence";
import {
  accumulateStats,
  buildTraceSummary,
  collectTrace as collectTraceEvidence,
  defaultTraceBundleName,
  newTraceStats,
  parseTraceOutputFormat,
  resolveTraceHtmlPath,
  traceStoreCandidates,
} from "../src/collect/trace";
import { buildIndexExpr } from "../src/collect/trace/jaeger-index";
import { renderTraceEvidence } from "../src/collect/trace/render";
import { pickOpenSearchService } from "../src/datasource/opensearch/k8s";

async function collectTrace(
  options: Parameters<typeof collectTraceEvidence>[0] & { contributions?: TraceContributions },
  log: Parameters<typeof collectTraceEvidence>[1],
  search?: Parameters<typeof collectTraceEvidence>[2],
) {
  const code = await collectTraceEvidence(options, log, search);
  if (code === "ok") await renderTraceEvidence(options.outputDir);
  return code;
}

test("Trace Store 首选 Plugin source，再补齐其余 OpenSearch VDB target", () => {
  const plugin = {
    id: "multi-vdb",
    version: "0.0.1",
    trace: {
      analysis: {},
      source: { dataSource: { service: "jaeger-collector", dataSource: "trace" } },
    },
    services: createServiceCatalog([{
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "kb-server",
      workloads: [],
      dataSources: [{ id: "vdb", kind: "vdb", backend: "opensearch" }]
    }, {
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "jaeger-collector",
      workloads: [],
      dataSources: [{ id: "trace", kind: "vdb", backend: "opensearch" }]
    }, {
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "chat-server",
      workloads: [],
      dataSources: [{ id: "database", kind: "db", backend: "mysql", source: { clientKey: "database", createClient: () => { throw new Error("Unexpected database access"); } } }]
    }]),
  } satisfies PluginDefinition;

  expect(traceStoreCandidates(plugin)).toEqual([
    { service: "jaeger-collector", dataSource: "trace" },
    { service: "kb-server", dataSource: "vdb" },
  ]);
});

describe("buildIndexExpr", () => {
  test("默认通配", () => expect(buildIndexExpr()).toBe("jaeger-span-*"));
  test("--index-date 拼单日索引", () => expect(buildIndexExpr(undefined, "2026-07-09")).toBe("jaeger-span-2026-07-09"));
  test("--index 显式最优先", () => expect(buildIndexExpr("my-span-*", "2026-07-09")).toBe("my-span-*"));
});

function svcList(items: Array<{ ns: string; name: string; ports: number[]; headless?: boolean }>): string {
  return JSON.stringify({
    items: items.map((it) => ({
      metadata: { namespace: it.ns, name: it.name },
      spec: { ports: it.ports.map((p) => ({ port: p })), clusterIP: it.headless ? "None" : "10.0.0.1" },
    })),
  });
}

describe("pickOpenSearchService", () => {
  test("名字含 opensearch 自动发现，优选 9200 端口", () => {
    const r = pickOpenSearchService(svcList([
      { ns: "kube-system", name: "kube-dns", ports: [53] },
      { ns: "obs", name: "opensearch-cluster", ports: [9600, 9200] },
    ]));
    expect(r).toEqual({ ok: true, value: { namespace: "obs", name: "opensearch-cluster", port: 9200 } });
  });
  test("配置的后端 Service 名称精确匹配", () => {
    const r = pickOpenSearchService(svcList([{ ns: "obs", name: "my-es", ports: [9200] }]), "my-es");
    expect(r.ok).toBe(true);
  });
  test("自动发现跳过 headless 孪生，配置明确点名仍可选中", () => {
    const list = svcList([
      { ns: "obs", name: "opensearch-cluster-master", ports: [9200] },
      { ns: "obs", name: "opensearch-cluster-master-headless", ports: [9200], headless: true },
    ]);
    const auto = pickOpenSearchService(list);
    expect(auto).toEqual({ ok: true, value: { namespace: "obs", name: "opensearch-cluster-master", port: 9200 } });
    expect(pickOpenSearchService(list, "opensearch-cluster-master-headless").ok).toBe(true);
  });
  test("多候选不静默选", () => {
    const r = pickOpenSearchService(svcList([
      { ns: "a", name: "opensearch", ports: [9200] },
      { ns: "b", name: "opensearch-master", ports: [9200] },
    ]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("a/opensearch:9200");
  });
  test("零候选给出指引", () => {
    const r = pickOpenSearchService(svcList([{ ns: "a", name: "mysql", ports: [3306] }]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("--endpoint");
  });
});

describe("stats 与 summary", () => {
  test("按 service 累计 + 时间范围 + error span", () => {
    const stats = newTraceStats();
    accumulateStats(stats, [
      { process: { serviceName: "gw" }, startTimeMillis: 1000, duration: 5000, tags: [] },
      { process: { serviceName: "gw" }, startTimeMillis: 1002, duration: 1000, tags: [{ key: "error", value: true }] },
      { process: { serviceName: "agent" }, startTimeMillis: 1001, duration: 2_000_000, tags: [{ key: "otel.status_code", value: "ERROR" }] },
    ]);
    expect(stats.total).toBe(3);
    expect(stats.services).toEqual({ gw: 2, agent: 1 });
    expect(stats.errorSpans).toBe(2);
    expect(stats.minStartMs).toBe(1000);
    expect(stats.maxEndMs).toBe(3001); // 1001 + 2000000µs/1000

    const md = buildTraceSummary({
      traceId: "t1",
      index: "jaeger-span-*",
      channel: "port-forward svc/opensearch（obs）",
      count: 3,
      downloaded: 3,
      stats,
      steps: ["| count | ok |  |"],
    });
    expect(md).toContain("span 总数: 3");
    expect(md).toContain("| gw | 2 |");
    expect(md).toContain("error span 数: 2");
    expect(md).not.toContain("spans.jsonl");
  });
});

test("defaultTraceBundleName 截短 trace id", () => {
  const name = defaultTraceBundleName("abcdef0123456789abcdef0123456789", new Date(2026, 6, 10, 1, 2, 3));
  expect(name).toBe("doctor-trace-abcdef012345-20260710-010203");
});

describe("trace 输出格式", () => {
  test("默认双交付，显式 HTML 路径自动补后缀", () => {
    expect(parseTraceOutputFormat(undefined)).toBe("default");
    expect(resolveTraceHtmlPath(undefined, "doctor-trace-t1")).toBe("doctor-trace-t1.html");
    expect(resolveTraceHtmlPath("report", "ignored")).toBe("report.html");
  });

  test("拒绝未知格式和 bundle 后缀", () => {
    expect(parseTraceOutputFormat("json")).toBe("json");
    expect(parseTraceOutputFormat("text")).toBe("text");
    expect(() => parseTraceOutputFormat("invalid")).toThrow("--format 只支持");
    expect(() => resolveTraceHtmlPath("report.tar.gz", "ignored")).toThrow("不能使用");
  });
});

/**
 * collectTrace 的端到端记账契约。
 *
 * 此前 trace 只有纯函数测试，六条早退路径（svc 定位失败 / port-forward 起不来 /
 * OpenSearch 不可达 / id 解析失败 / id 未命中 / span 数为 0）全部零覆盖——manifest 里
 * 下游几行凭空消失也就没人发现。--host 带 scheme 时跳过 kubectl 与 scheme 探测，
 * 所以只要假一个 SearchEngine 就能把主链路和早退路径都跑到。
 */
describe("collectTrace 记账", () => {
  const STEP_IDS = ["resolve-id", "count", "download"];

  function traceOpts(outputDir: string) {
    return {
      traceId: "abc123",
      bizId: "message-1",
      traceIdResolution: { service: "example-api", resolvedAs: "request_id" },
      index: "jaeger-span-*",
      auth: { username: "u", password: "p" },
      endpoint: "https://os.example:9200",
      pageSize: 100,
      outputDir,
    };
  }

  function fakeSearch(routes: {
    /** _count 返回的总数，undefined 模拟请求失败。 */
    count?: number;
    spans?: unknown[];
  }): SearchEngine {
    return {
      count: async () => {
        if (routes.count === undefined) throw new Error("HTTP 500: boom");
        return routes.count;
      },
      search: async () => ({
        hits: { hits: (routes.spans ?? []).map((source) => ({ _source: source, sort: [1] })) },
      }),
    };
  }

  function manifestOf(dir: string) {
    return JSON.parse(readFileSync(join(dir, "collection.json"), "utf-8"));
  }

  function archiveOf(dir: string): Record<string, unknown> {
    const html = readFileSync(join(dir, "trace.html"), "utf-8");
    const encoded = html.match(/<template id="trace-archive">([^<]+)<\/template>/)?.[1];
    if (!encoded) throw new Error("missing offline trace archive");
    return Object.fromEntries(Object.entries(unzipSync(Buffer.from(encoded, "base64")))
      .map(([name, bytes]) => [name, JSON.parse(strFromU8(bytes))]));
  }

  test("span 数为 0 时，download 有交代且原因说得清", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-"));
    const code = await collectTrace(traceOpts(dir), () => { }, fakeSearch({ count: 0 }));
    expect(code).toBe(CommandStatus.Failed);
    const byId = new Map(manifestOf(dir).items.map((s: any) => [s.id, s]));
    expect(byId.get("count")).toMatchObject({ status: "collected" });
    // 以前 manifest 最后一行是 count=ok，download 行不存在——机器消费方无法区分
    // "下载没跑"和"跑了没记"
    expect(byId.get("download")).toMatchObject({ status: "unavailable" });
    expect((byId.get("download") as any).reason).toContain("span 总数为 0");
  });

  test("count 查询失败时，download 有交代", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-"));
    const code = await collectTrace(traceOpts(dir), () => { }, fakeSearch({}));
    expect(code).toBe(CommandStatus.Failed);
    const byId = new Map(manifestOf(dir).items.map((s: any) => [s.id, s]));
    expect(byId.get("count")).toMatchObject({ status: "failed" });
    expect(byId.get("download")).toMatchObject({ status: "unavailable" });
  });

  test("后续页失败时保留已经落盘的 span 和不完整的本地索引", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-partial-page-"));
    const span = { traceID: "abc123", spanID: "first", operationName: "entry" };
    const search: SearchEngine = {
      count: async () => 2,
      search: async (_index, body) => {
        if (body.search_after) throw new Error("second page failed");
        expect(body.size).toBe(1);
        return { hits: { hits: [{ _source: span, sort: [1, span.traceID, span.spanID] }] } };
      },
    };
    const code = await collectTrace({ ...traceOpts(dir), pageSize: 1 }, () => {}, search);
    expect(code).toBe(CommandStatus.Partial);
    expect(readFileSync(join(dir, "spans.jsonl"), "utf8").trim()).toBe(JSON.stringify(span));
    const analysis = JSON.parse(readFileSync(join(dir, "analysis.json"), "utf8"));
    expect(analysis.collection).toMatchObject({ scope: "trace", coverage: { status: "partial", truncated: true } });
    expect(manifestOf(dir).steps.find((step: { id: string }) => step.id === "download"))
      .toMatchObject({ status: "failed", reason: "second page failed" });
  });

  test("批次共享的 Service Store 连接不由单个 trace 关闭", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-"));
    const search = fakeSearch({ count: 0 });
    let closeCount = 0;
    const preparation = {
      search,
      channel: "shared OpenSearch",
      baseUrl: "https://os.example:9200",
      steps: [],
      close: async () => { closeCount += 1; },
    };
    const code = await collectTrace({
      ...traceOpts(dir),
      preparedStore: {
        search,
        preparation,
        steps: [],
        evidenceTarget: { endpoint: "https://os.example:9200" },
        configuredEndpoint: "https://os.example:9200",
        auth: { username: "u", password: "p" },
      },
    }, () => { });

    expect(code).toBe(CommandStatus.Failed);
    expect(closeCount).toBe(0);
  });

  test("成功路径：三格齐全，且没有用到 writeManifest 的兜底文案", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-"));
    const code = await collectTrace(
      traceOpts(dir),
      () => { },
      fakeSearch({ count: 1, spans: [{ traceID: "abc123", spanID: "s1", operationName: "op" }] }),
    );
    expect(code).toBe(CommandStatus.Ok);
    const steps: any[] = manifestOf(dir).steps;
    const byId = new Map(steps.map((s) => [s.id, s]));
    for (const id of STEP_IDS) expect(byId.get(id)).toMatchObject({ status: "ok" });
    // 兜底文案出现 = 有代码路径漏了记账
    expect(steps.filter((s) => s.reason === EVIDENCE_UNREACHED_REASON)).toEqual([]);
    // id 不重复
    const ids = steps.map((s) => s.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    const html = readFileSync(join(dir, "trace.html"), "utf-8");
    expect(html).toContain("调用栈");
    expect(html).toContain("火焰图");
  });

  test("reports cumulative calls and exposes the same measurements to Plugin detectors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-measurements-"));
    let detectedCount = 0;
    const detector: Detector = (node, analysis) => {
      if (node.primary_span_id === "root") {
        const calls = analysis.measurements.get(node.node_id, "calls_until_node_end")?.values.http as { count: number } | undefined;
        detectedCount = calls?.count ?? 0;
      }
      return [];
    };
    const spans = [
      { traceID: "abc123", spanID: "root", operationName: "root", startTime: 1000000, duration: 500000 },
      ...[0, 1, 2].map((index) => ({
        traceID: "abc123", spanID: `http-${index}`, operationName: "POST /configs",
        references: [{ refType: "CHILD_OF", spanID: "root" }],
        startTime: 1000000 + index * 100000, duration: 80000,
        tags: [{ key: "span.kind", value: "client" }, { key: "http.method", value: "POST" },
        { key: "http.url", value: "http://api.example/configs" }],
      })),
    ];
    const { genAiSpecs } = await import("@compforge/trace-harness");
    const code = await collectTrace(
      { ...traceOpts(dir), contributions: { specs: genAiSpecs(), detectors: [detector] } },
      () => { }, fakeSearch({ count: spans.length, spans }),
    );
    expect(code).toBe(CommandStatus.Ok);
    expect(detectedCount).toBe(3);
    const html = readFileSync(join(dir, "trace.html"), "utf-8");
    expect(html).toContain("calls_until_node_end");
    const archivedDetails = JSON.stringify(archiveOf(dir));
    expect(archivedDetails).toContain('"duration_sum_ms":240');
    expect(archivedDetails).toContain('"covered_ms":240');
  });

  test("async Plugin facts use local evidence and full HTML survives lease cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-loading-"));
    let computes = 0;
    let remoteReads = 0;
    let readAfterClose: (() => Promise<unknown>) | undefined;
    const spans = [{
      traceID: "abc123", spanID: "s1", operationName: "business-operation",
      tags: [
        { key: "business.payload", value: "payload for async analysis" },
        { key: "unused.detail", value: "offline-only detail" },
      ],
    }];
    const search = fakeSearch({ count: 1, spans });
    const download = search.search.bind(search);
    search.search = async (...args) => { remoteReads++; return download(...args); };
    const code = await collectTrace({
      ...traceOpts(dir),
      contributions: {
        factProducers: [{
          produces: ["business.summary"],
          applies: () => true,
          requires: node => [new EvidenceDependency(node.span_ids, ["business.payload"])],
          compute: (node, trace) => {
            computes++;
            return { "business.summary": trace.spans.get(node.primary_span_id)!.attrs["business.payload"] };
          },
        }],
        detectors: [async (node, analysis) => {
          readAfterClose = () => analysis.fact(node, "business.summary");
          const summary = await analysis.fact(node, "business.summary");
          expect(summary).toBe("payload for async analysis");
          // Preparing a diagnostic field must not eagerly load unrelated span details.
          expect(analysis.trace.spans.get(node.primary_span_id)!.attrs["unused.detail"]).toBeUndefined();
          return [{ ref: node.node_id, source: "async-plugin", severity: "warn", note: String(summary) }];
        }],
      },
    }, () => { }, search);
    expect(code).toBe(CommandStatus.Ok);
    expect(computes).toBe(1);
    expect(remoteReads).toBe(1);
    expect(readAfterClose).toBeDefined();
    await expect(readAfterClose!()).rejects.toThrow("trace lease has ended");
    const archive = JSON.stringify(archiveOf(dir));
    expect(archive).toContain("payload for async analysis");
    expect(archive).toContain("async-plugin");
    expect(archive).toContain("offline-only detail");
    expect(readFileSync(join(dir, "spans.jsonl"), "utf-8").trim()).toBe(JSON.stringify(spans[0]));
  });

  test("failed async analysis releases its lease and keeps the downloaded evidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-analysis-failure-"));
    let readAfterClose: (() => Promise<unknown>) | undefined;
    const rendering = collectTrace({
      ...traceOpts(dir),
      contributions: {
        detectors: [async (node, analysis) => {
          readAfterClose = () => analysis.fact(node, "unavailable");
          throw new Error("plugin analysis failed");
        }]
      }
    }, () => { }, fakeSearch({
      count: 1, spans: [{ traceID: "abc123", spanID: "s1", operationName: "op" }],
    }));
    expect(await rendering).toBe(CommandStatus.Partial);
    expect(manifestOf(dir).steps.find((step: { id: string }) => step.id === "analysis")).toMatchObject({
      status: "failed", reason: "plugin analysis failed",
    });
    expect(manifestOf(dir).steps.find((step: { id: string }) => step.id === "download").status).toBe("ok");
    expect(readAfterClose).toBeDefined();
    await expect(readAfterClose!()).rejects.toThrow("trace lease has ended");
    expect(readFileSync(join(dir, "spans.jsonl"), "utf-8")).toContain('"spanID":"s1"');
  });

  test("Plugin trace analysis 只注入本次 TraceHarness", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-trace-"));
    const pluginDetector: Detector = (node) => [{
      ref: node.node_id,
      source: "test-plugin",
      severity: "warn",
      note: "plugin-scoped-finding",
    }];
    const code = await collectTrace(
      {
        ...traceOpts(dir),
        contributions: { detectors: [pluginDetector] }
      },
      () => { },
      fakeSearch({ count: 1, spans: [{ traceID: "abc123", spanID: "s1", operationName: "op" }] }),
    );

    expect(code).toBe(CommandStatus.Ok);
    expect(JSON.stringify(archiveOf(dir))).toContain("plugin-scoped-finding");
  });
});
