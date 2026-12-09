import { allRequestWorkloads } from "@compforge/doctor-plugin";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createServiceCatalog } from "@compforge/doctor-plugin";
import { KubectlExecutor } from "@compforge/harness-toolbox/kubernetes/executor";
import { ClientNodePodLogAccess } from "@compforge/harness-toolbox/kubernetes/pod/log";
import { parsePods } from "@compforge/harness-toolbox/kubernetes/pod";
import { inspectExtension } from "../../packages/plugin/tests/extension-fixture";
import { CommandContext, CommandStatus } from "../src/command";
import { collectCommand } from "../src/collect/composite";
import type { CommandResult } from "../src/command";
import type { LogOutput } from "../src/collect/log";
import { dataCommand } from "../src/collect/data/command";
import { logCommand } from "../src/collect/log/command";
import { logService, podDiscoveryExecutor } from "./log-fixture";
import { captureSerializedDirectory, finalizeResult } from "./report-fixture";

/** @case id=log-input-key-fallback,desc=`关联不可用时仍采集输入 ID 日志`,expect=`输入 key 命中保留且没有无过滤降级` */
for (const variant of ["collected", "partial", "failed", "raw", "reuse", "collect-log", "collect-data-log"] as const) {
  test(`object-only log command ${variant}: bounded shared capture, attribution and independent association evidence`, async () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-object-log-"));
    const kubeconfig = join(root, "kubeconfig");
    writeFileSync(kubeconfig, "apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\n");
    const ok = { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, command: [] };
    let queries = 0;
    const context = new CommandContext({ kubernetes: { kubeconfig: { kubeconfig, source: "flag" }, channel: { available: true, client: ok } } }, {
      name: "test", configPath: "", value: { readonly: true, namespace: "test", kube: { kubeconfig_path: kubeconfig } },
    }, { format: "summary", plugin: { id: "objects", version: "1", services: createServiceCatalog([{
      ...logService(), logs: {  identityRelations: { biz_id: ["carrier_id"] } },
      extensions: [allRequestWorkloads(), ...(variant === "raw" ? [] : [inspectExtension({ access: {}, accepts: ["biz_id"], expands: ["carrier_id"], provides: ["reference"],
        inspect: async (_context, batch) => { queries++; return batch.map(({ identity }) => variant === "failed" ? {
          identity, status: "failed" as const, reason: "database unavailable",
        } : { identity, status: "collected" as const, result: {
          resolution: { inputId: identity.value, resolvedAs: "carrier_id", identifiers: {} },
          facts: [{ factType: "relation" as const, kind: "reference", schemaVersion: 1, from: identity, to: { kind: "carrier_id", value: `carrier-${identity.value}` } }],
          ...(variant === "partial" && identity.value === "a" ? { sources: [{ source: "db/workspace", status: "failed" as const, reason: "denied" }] } : {}),
        } }); },
      })])],
    }]) } });
    const ensure = spyOn(context, "ensureEnvironment").mockResolvedValue(undefined);
    const pods = parsePods(JSON.stringify({ items: [{ metadata: { name: "server-pod", uid: "uid" }, spec: { containers: [{ name: "app" }] },
      status: { phase: "Running", containerStatuses: [{ name: "app", containerID: "current", restartCount: 0 }] } }] }), "test");
    const discovery = podDiscoveryExecutor(pods);
    const exec = spyOn(KubectlExecutor.prototype, "run").mockImplementation(args => args[0] === "auth" ? Promise.resolve({ ...ok, stdout: "yes\n" }) : discovery.run(args));
    const version = spyOn(ClientNodePodLogAccess.prototype, "clientVersion").mockResolvedValue(ok);
    const logs = spyOn(ClientNodePodLogAccess.prototype, "collectPodLogs").mockImplementation(async request => {
      for (const text of ["ERROR input a failed", "ERROR input b failed", "ERROR carrier-a observer failed", "ERROR carrier-b cleanup failed", "ERROR carrier-a-other unrelated", "INFO unrelated request"]) {
        request.onLine?.(`[pod/server-pod/app] 2026-09-16T01:00:01Z ${text}`);
      }
      return { ...ok, captureStatus: "complete", bytesRead: 200, attempts: 1 };
    });
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const captured = captureSerializedDirectory();
    let evidenceDir: string | undefined;
    try {
      const input = { bizIds: ["a", "b"], services: ["api"], sinceTime: "2026-09-16T01:00:00Z", untilTime: "2026-09-16T02:00:00Z" };
      if (variant === "reuse") await dataCommand.run(context, input);
      const composite = variant === "collect-log" || variant === "collect-data-log"
        ? await collectCommand.run(context, { ...input, kinds: variant === "collect-log" ? ["log"] : ["data", "log"] }) : undefined;
      const result = composite ? composite.output!.steps.filter(step => "result" in step).find(step => step.kind === "log")!.result as CommandResult<LogOutput>
        : await logCommand.run(context, input);
      expect(result.status).toBe(variant === "failed" ? CommandStatus.Partial : variant === "partial" ? CommandStatus.Partial : CommandStatus.Ok);
      expect(result.output?.items.map(item => item.status)).toEqual(variant === "failed" ? [CommandStatus.Partial, CommandStatus.Partial] : variant === "partial" ? [CommandStatus.Partial, CommandStatus.Ok] : [CommandStatus.Ok, CommandStatus.Ok]);
      expect(logs).toHaveBeenCalledTimes(1);
      expect(queries).toBe(variant === "raw" ? 0 : 1);
      for (const item of result.output?.items ?? []) {
        if (!item.artifacts.length) continue;
        const directory = item.artifacts[0]!.path;
        const text = readFileSync(join(directory, "service-logs.txt"), "utf8");
        expect(text).toContain(`[input:biz_id=${item.bizId}]`);
        if (variant !== "failed" && variant !== "raw") expect(text).toContain(`[related-object:carrier_id=carrier-${item.bizId}]`);
        expect(text).not.toContain(item.bizId === "a" ? "carrier-b" : "carrier-a");
        expect(text).not.toContain("unrelated");
        const timeline = readFileSync(join(directory, "timeline.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(timeline.filter(record => record.kind === "log")[0].matches[0]).toMatchObject({ kind: "input", identity: { kind: "biz_id", value: item.bizId } });
      }
      await finalizeResult(context, logCommand, result, { format: "summary" }, input);
      evidenceDir = captured.directory;
      expect(evidenceDir).toBeDefined();
      const manifest = JSON.parse(readFileSync(join(evidenceDir!, "manifest.json"), "utf8"));
      const children = manifest.children.map((child: { manifest: string }) => JSON.parse(readFileSync(join(evidenceDir!, child.manifest), "utf8")));
      const dataChild = children.find((child: { source?: { command?: string } }) => child.source?.command === "data");
      expect(dataChild).toBeUndefined();
      const association = JSON.parse(readFileSync(join(result.output!.items[0]!.artifacts[0]!.path, "associations.json"), "utf8"));
      expect(association.capabilityResults).toHaveLength(variant === "raw" ? 0 : 1);
      const terminal = stdout.mock.calls.map(([line]) => String(line)).join("");
      expect(terminal).toContain(`采集状态：${result.status}`);
      if (variant === "partial") {
        const [partial, complete] = result.output!.items;
        expect(partial!.resolutionGaps).toEqual(["api db/workspace 查询失败：denied"]);
        expect(complete!.resolutionGaps).toBeUndefined();
        expect(terminal).toContain("已获得匹配事件");
        expect(terminal).toContain("关联缺口");
        expect(terminal).toContain("api db/workspace 查询失败：denied");
        expect(terminal).toContain("不能据此排除相关对象的问题");
        expect(terminal).not.toContain("采集缺口影响");
        const summary = readFileSync(join(partial!.artifacts[0]!.path, "summary.md"), "utf8");
        expect(summary).toContain("关联缺口: api db/workspace 查询失败：denied");
        expect(summary).toContain("不能据此排除相关对象的问题");
        const stored = JSON.parse(readFileSync(join(evidenceDir!, "output.json"), "utf8"));
        expect(stored.items[0].resolutionGaps).toEqual(partial!.resolutionGaps);
      }
    } finally {
      for (const mock of [stdout, stderr, ensure, exec, version, logs]) mock.mockRestore();
      captured.restore();
      await context.disposeClients();
      for (const artifact of context.artifacts.list()) rmSync(dirname(artifact.path), { recursive: true, force: true });
      if (evidenceDir) rmSync(evidenceDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
}
