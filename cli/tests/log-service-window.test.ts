import { allRequestWorkloads } from "@compforge/doctor-plugin";
import { traceExtension } from "../../packages/plugin/tests/extension-fixture";
import { captureSerializedDirectory, finalizeResult } from "./report-fixture";
import { mockPodGet, logService, podDiscoveryExecutor } from "./log-fixture";
import { expect, spyOn, test } from "bun:test";
import { createServiceCatalog, type PluginDefinition } from "@compforge/doctor-plugin";
import { KubectlExecutor } from "@compforge/harness-toolbox/kubernetes/executor";
import { KubernetesAccess } from "@compforge/harness-toolbox/kubernetes/access";
import { parsePods } from "@compforge/harness-toolbox/kubernetes/pod";
import type { PodLogRequest } from "@compforge/harness-toolbox/kubernetes/pod/log";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CommandContext, CommandStatus } from "../src/command";
import { logCommand, type LogInput } from "../src/collect/log/command";
import { buildLogPattern, createTraceLineCollector } from "../src/collect/log/config";
import { resolveLogTimeWindow } from "../src/collect/log/window";
import { writeLogHtmlReport } from "../src/collect/log/html";

const plugin: PluginDefinition = {
  id: "log-only", version: "1.0.0", services: createServiceCatalog([
    {
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "api",
      workloads: logService("api").workloads,
      extensions: [allRequestWorkloads()],
      logs: {}
    },
    {
      component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
      name: "worker",
      workloads: logService("worker").workloads,
      logs: {}
    },
  ])
};
const ok = { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, command: [] };
const pods = parsePods(JSON.stringify({
  items: [{
    metadata: { name: "pod-1", uid: "uid-1" }, spec: { containers: [{ name: "app" }] },
    status: {
      phase: "Running", containerStatuses: [{
        name: "app", containerID: "current", restartCount: 1,
        lastState: { terminated: { containerID: "previous" } }
      }]
    },
  }]
}), "test");

for (const variant of ["defaults", "explicit", "partial", "trace-provider", "unresolved", "zero", "unavailable"] as const) {
  test(`log command: ${variant}, bounded collection and trace resolution isolation`, async () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-log-window-test-"));
    const kubeconfig = join(root, "kubeconfig");
    writeFileSync(kubeconfig, "apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n");
    let resolutions = 0;
    const activePlugin: PluginDefinition = variant === "trace-provider" || variant === "unresolved" ? {
      ...plugin, services: createServiceCatalog([{
        component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
        name: "api",
        workloads: logService("api").workloads,
        logs: {},
        extensions: [allRequestWorkloads(), traceExtension({
          access: {}, endpoint: { host: "unused", port: 80 }, resolve: async () => {
            resolutions++;
            if (variant === "trace-provider") throw new Error("No-ID collection must not resolve traces");
            return undefined;
          }
        })]
      }]),
    } : plugin;
    const context = new CommandContext({
      kubernetes: {
        kubeconfig: { kubeconfig, source: "flag" }, channel: { available: true, client: ok },
      }
    }, {
      name: "test", configPath: "", value: { readonly: true, namespace: "test", kube: { kubeconfig_path: kubeconfig } },
    }, { plugin: activePlugin, format: "summary" });
    const ensure = spyOn(context, "ensureEnvironment").mockResolvedValue(undefined);
    let discoveries = 0;
    const discovery = podDiscoveryExecutor(pods, () => { discoveries++; });
    const exec = spyOn(KubectlExecutor.prototype, "run").mockImplementation(async args => {
      if (args[0] === "auth") return { ...ok, stdout: "yes\n" };
      if (args[0] === "version" || args[0] === "config" || args[2] === "pod-1") return discovery.run(args);
      expect(args).toEqual(["get", "pods", "-l", `app=${variant === "explicit" ? "worker" : "api"}`, "-o", "json"]);
      return discovery.run(args);
    });
    const get = mockPodGet(discovery);

    const requests: PodLogRequest[] = [];
    const logs = spyOn(KubernetesAccess.prototype, "logs").mockImplementation(async (_namespace, request) => {
      requests.push(request);
      expect(request.limitBytes).toBeGreaterThan(0);
      expect(request.limitBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
      if (variant !== "zero" && variant !== "unavailable") {
        const stamp = variant === "explicit" ? "2026-09-16T01:00:01Z" : request.untilTime!;
        request.onLine?.(`${stamp} INFO unrelated request`);
        request.onLine?.(`${stamp} ERROR database failed`);
        request.onLine?.(`${stamp}   File "app.py", line 3`);
      }
      return {
        ...ok, captureStatus: variant === "unavailable" ? "unavailable" : variant === "partial" ? "partial" : "complete", bytesRead: variant === "zero" || variant === "unavailable" ? 0 : 200, attempts: 1,
        stderr: variant === "unavailable" ? "log access denied" : variant === "partial" ? "capture byte limit" : ""
      };
    });
    const input: LogInput = {
      bizIds: variant === "unresolved" ? ["unknown-request"] : [], ...(variant === "explicit" ? {
        services: ["worker"], sinceTime: "2026-09-16T01:00:00Z", untilTime: "2026-09-16T02:00:00Z", errorsOnly: true,
      } : {})
    };
    const started = Date.now();
    let outputDir: string | undefined;
    let evidenceDir: string | undefined;
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const captured = captureSerializedDirectory();
    try {
      const result = await logCommand.run(context, input);
      await finalizeResult(context, logCommand, result, { format: "summary" }, input);
      const terminal = stdout.mock.calls.map(([line]) => String(line)).join("");
      evidenceDir = captured.directory;
      expect(evidenceDir).toBeDefined();
      const deliveryManifest = JSON.parse(readFileSync(join(evidenceDir!, "manifest.json"), "utf8"));
      expect(deliveryManifest.execution.status).toBe(result.status);
      expect(terminal).toContain(`采集状态：${result.status}`);
      expect(terminal).not.toContain('"schemaVersion"');
      expect(terminal).not.toContain("database failed");
      const fullOutput = JSON.parse(readFileSync(join(evidenceDir!, "output.json"), "utf8"));
      expect(fullOutput.items).toHaveLength(1);
      if (variant === "unresolved") {
        expect(result.status).toBe(CommandStatus.Partial);
        expect(resolutions).toBe(1);
        expect(discoveries).toBe(1);
        expect(logs).toHaveBeenCalledTimes(2);
        expect(result.output!.items[0]!.stats!.matchedEventCount).toBe(0);
        expect(result.output!.items[0]!.resolutionGaps?.join()).toContain("无法从输入 ID");
        const records = readFileSync(join(result.output!.items[0]!.artifacts[0]!.path, "timeline.jsonl"), "utf8").trim();
        // The explicit previous-container tail remains available, but unmatched current logs never leak.
        expect(records.split("\n").filter(Boolean).map(line => JSON.parse(line)).every(record => record.unfiltered)).toBe(true);
        return;
      }
      expect(resolutions).toBe(0);
      if (result.status === CommandStatus.Failed && variant !== "unavailable") throw new Error(result.reason);
      expect(result.status).toBe(variant === "unavailable" ? CommandStatus.Failed : variant === "partial" ? CommandStatus.Partial : CommandStatus.Ok);
      expect(result.output?.items).toHaveLength(1);
      const item = result.output!.items[0]!;
      expect(item.bizId).toBeUndefined();
      expect(item.stats).toBeDefined();
      expect(terminal).toContain("匹配事件（非错误数）");
      if (variant === "partial" || variant === "unavailable") {
        expect(item.missingEvidence?.length).toBeGreaterThan(0);
        expect(terminal).toContain("采集缺口");
        expect(terminal).toContain("不能据此判断完整时间线");
        expect(terminal).not.toContain("关联缺口影响");
        if (variant === "unavailable") expect(terminal).not.toContain("已获得的日志仍可用于分析");
      }
      outputDir = item.artifacts[0]!.path;
      expect(requests.map(request => !!request.previous).sort()).toEqual([false, true]);
      expect(discoveries).toBe(1);
      expect(exec.mock.calls.filter(([args]) => args[0] === "auth").map(([args]) => args.join(" ")))
        .toEqual(["auth can-i get pods/log", "auth can-i list pods"]);
      for (const request of requests) {
        if (variant === "explicit") {
          expect(request.sinceTime).toBe(input.sinceTime);
          expect(request.untilTime).toBe(input.untilTime);
        } else {
          expect(Date.parse(request.untilTime!) - Date.parse(request.sinceTime!)).toBe(6 * 3600_000);
          expect(Date.parse(request.untilTime!)).toBeGreaterThanOrEqual(started);
          expect(Date.parse(request.untilTime!)).toBeLessThanOrEqual(Date.now());
        }
      }
      const manifest = JSON.parse(readFileSync(join(outputDir, "collection.json"), "utf8"));
      expect(manifest.target.mode).toBe("service");
      expect(manifest.target.biz_id).toBeUndefined();
      expect(manifest.target.keys).toEqual([]);
      const timeline = readFileSync(join(outputDir, "timeline.jsonl"), "utf8");
      expect(item.stats).toEqual(JSON.parse(readFileSync(join(outputDir, "log-stats.json"), "utf8")));
      if (variant === "zero" || variant === "unavailable") {
        expect(item.stats!.matchedEventCount).toBe(0);
        expect(terminal).toContain("零命中不代表服务正常");
        return;
      }
      expect(timeline).toContain("database failed");
      expect(timeline).toContain("app.py");
      expect(timeline).toContain('"instance":"previous"');
      const records = timeline.trim().split("\n").map((line) => JSON.parse(line));
      const currentMessages = records.filter((record) => record.instance === "current")
        .map((record) => record.message).join("\n");
      const previousTail = records.filter((record) => record.instance === "previous" && record.unfiltered)
        .map((record) => record.message).join("\n");
      if (variant === "explicit") {
        expect(currentMessages).not.toContain("unrelated request");
        // errors-only 下 previous 容器保留未过滤尾部（被杀/崩溃中断点取证），current 不受影响
        expect(previousTail).toContain("unrelated request");
        expect(readFileSync(join(outputDir, "summary.md"), "utf8")).toContain("previous 日志");
      } else {
        expect(currentMessages).toContain("unrelated request");
        expect(previousTail).toBe("");
      }
      const html = join(root, "report.html");
      await writeLogHtmlReport(outputDir, html, "test");
      expect(readFileSync(html, "utf8")).toContain("不按业务 ID 过滤");
      expect(readFileSync(html, "utf8")).not.toContain("trace 命中");
    } finally {
      stdout.mockRestore(); stderr.mockRestore(); captured.restore();
      if (evidenceDir) rmSync(evidenceDir, { recursive: true, force: true });
      await context.disposeClients();
      for (const mock of [ensure, exec, get, logs]) mock.mockRestore();
      if (outputDir) rmSync(dirname(outputDir), { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("business ID without trace or relations proceeds to environment preparation", async () => {
  const context = new CommandContext({}, undefined, { plugin });
  const ensure = spyOn(context, "ensureEnvironment").mockImplementation(async () => { throw new Error("unexpected environment access"); });
  try {
    const result = await logCommand.run(context, { bizIds: ["request-1"] });
    expect(result.status).toBe(CommandStatus.Failed);
    if (result.status !== CommandStatus.Failed) throw new Error("expected failure");
    expect(result.reason).toContain("unexpected environment access");
    expect(ensure).toHaveBeenCalledTimes(1);
  } finally { ensure.mockRestore(); await context.disposeClients(); }
});

test("no-ID defaults retain a finite window; content filters preserve error stacks without matching an ID", () => {
  expect(resolveLogTimeWindow({})).toEqual({ since: "6h" });
  const collector = createTraceLineCollector([], /ERROR/);
  collector.push("INFO not selected");
  collector.push("ERROR failed");
  collector.push("  stack frame");
  collector.push("INFO end");
  expect(collector.events).toEqual(["ERROR failed\n  stack frame"]);
  expect(collector.drainTail()).toEqual([]);
});

test("collector tail ring keeps recent unselected lines for crash forensics", () => {
  const collector = createTraceLineCollector([], /ERROR/, undefined, { keepTail: 3 });
  collector.push("INFO one");
  collector.push("INFO two");
  collector.push("ERROR failed");
  collector.push("  stack frame");
  collector.push("INFO three");
  collector.push("INFO four");
  expect(collector.events).toEqual(["ERROR failed\n  stack frame"]);
  // keepTail=3 的环形缓冲最终是 [stack frame(选中), INFO three, INFO four]，只回吐未命中的行
  expect(collector.drainTail()).toEqual(["INFO three", "INFO four"]);
});

test("errors-only 合并 Service 声明的业务错误签名", () => {
  const pattern = buildLogPattern(true, undefined, ["error_type=\\d+", "\" 5\\d\\d"]);
  expect(pattern!.test('2026-09-21 13:08:40 | WARNING | t | sse stream failed: error_type=104500')).toBe(true);
  expect(pattern!.test('10.0.0.1 - "POST /v1/chat HTTP/1.1" 500')).toBe(true);
  expect(pattern!.test("INFO ordinary line")).toBe(false);
  // 非 errors-only 不按内容过滤，Service 签名不产生意外筛选
  expect(buildLogPattern(false, undefined, ["error_type=\\d+"])).toBeUndefined();
});


test("log summary rejects output before accessing the environment", async () => {
  const context = new CommandContext({}, undefined, { plugin, format: "summary", output: "report" });
  const ensure = spyOn(context, "ensureEnvironment");
  try {
    const result = await logCommand.run(context, { bizIds: [] });
    expect(result.status).toBe(CommandStatus.Failed);
    if (result.status !== CommandStatus.Failed) throw new Error("expected failure");
    expect(result.reason).toContain("不支持 --output");
    expect(ensure).not.toHaveBeenCalled();
  } finally { ensure.mockRestore(); await context.disposeClients(); }
});
