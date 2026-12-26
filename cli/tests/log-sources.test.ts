import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { connectionDataSources, describeService, type ServiceLogDataSource } from "@compforge/doctor-plugin";
import { KubectlExecutor } from "@compforge/harness-toolbox/kubernetes/executor";
import { inspectExtension } from "../../packages/plugin/tests/extension-fixture";
import { CommandContext, CommandStatus, type CommandResult } from "../src/command";
import { createCollectCommand } from "../src/collect/composite";
import { logCommand } from "../src/collect/log/command";
import type { LogOutput } from "../src/collect/log";
import { logPlugin, logService } from "./log-fixture";

const sinceTime = "2026-01-01T00:00:00Z";
const untilTime = "2026-01-01T01:00:00Z";
const ok = { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, command: [] };

/** @case A source without a Workload contributes exact-instance logs even if its text lacks literal request IDs. */
for (const variant of ["standalone", "skipped", "collect", "partial", "unverified", "missing", "pod-failed", "pod-filter", "no-id", "source-only", "sibling-failed"]) {
  test(`service log source: ${variant}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-log-source-"));
    const kubeconfig = join(root, "kubeconfig");
    writeFileSync(kubeconfig, "apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n");
    let created = 0, disposed = 0;
    const targets: string[] = [];
    const source: ServiceLogDataSource<{ id: string; privateField: string }> = {
      kind: "log", id: "output", identityKind: variant === "source-only" ? "biz_id" : "job_id", clientKey: "jobs", access: {},
      createClient(context) {
        created++;
        return {
          async initialize() {},
          async dispose() { disposed++; },
          async resolveTargets(query) {
            expect(context.target.namespace).toBe("test");
            if (variant === "source-only") return [{ id: "job-" + query.identity.value + "-run", privateField: "private-route" }];
            expect(query.facts).toHaveLength(1);
            expect(query.identity.kind).toBe("job_id");
            expect(query.signal.aborted).toBeFalse();
            return [{ id: query.identity.value + "-run", privateField: "private-route",
              skipReason: variant === "skipped" ? "worker has no managed process" : undefined }];
          },
          async capture(target, options) {
            targets.push(target.id);
            expect(target.privateField).toBe("private-route");
            expect(options.sinceTime).toBe(sinceTime);
            expect(options.untilTime).toBe(untilTime);
            expect(options.signal?.aborted).toBeFalse();
            expect(options.maxBytes).toBeGreaterThan(0);
            options.onRecord({ timestamp: "2025-12-31T23:59:59Z", message: "ERROR outside" });
            options.onRecord({ timestamp: sinceTime, message: "INFO healthy" });
            options.onRecord({ timestamp: untilTime, message: "ERROR worker stopped", stream: "stderr", sequence: 7 });
            if (variant === "partial") options.onRecord({ message: "ERROR untimed" });
            if (variant === "unverified") {
              options.onRecord({ message: "ERROR " + "x".repeat(70000) });
              return { captureStatus: "unavailable", bytesRead: 71000, reason: "instance_changed" };
            }
            return { captureStatus: "complete", bytesRead: 130 };
          },
        };
      },
    };
    const service = {
      ...logService(), workloads: variant === "pod-failed" ? logService().workloads : [],
      dataSources: variant === "sibling-failed" ? [{
        ...source, id: "broken", clientKey: "broken",
        createClient() { throw new Error("offline token=example-secret"); },
      }, source] : [source],
      logs: variant === "source-only" ? undefined : { identityRelations: { biz_id: ["job_id"] } },
      extensions: [inspectExtension({ access: {}, accepts: ["biz_id"], expands: ["job_id"], provides: ["job"],
        inspect: async (_context, batch) => batch.map(({ identity }) => ({
          identity, status: "collected" as const, result: {
            resolution: { inputId: identity.value, resolvedAs: "job_id", identifiers: {} },
            facts: variant === "missing" ? [] : [{ factType: "relation" as const, kind: "job", schemaVersion: 1,
              from: identity, to: { kind: "job_id", value: "job-" + identity.value } }],
          },
        })),
      })],
    };
    expect(connectionDataSources(service)).toEqual([]);
    expect(describeService(service).details.dataSources.at(-1)).toMatchObject({ id: "output", kind: "log", identityKind: source.identityKind });
    expect(created).toBe(0);
    const command = new CommandContext({
      kubernetes: { kubeconfig: { kubeconfig, source: "flag" }, channel: { available: true, client: ok } },
    }, { name: "test", configPath: "", value: { readonly: true, namespace: "test", kube: { kubeconfig_path: kubeconfig } } },
    { plugin: logPlugin(service), format: "summary" });
    const ensure = spyOn(command, "ensureEnvironment").mockResolvedValue(undefined);
    const exec = spyOn(KubectlExecutor.prototype, "run").mockImplementation(async args => {
      if (args[0] === "config") return { ...ok, stdout: "test\nhttps://cluster.test" };
      if (variant === "pod-failed" && args[0] === "auth") return { ...ok, stdout: "yes" };
      if (variant === "pod-failed" && args[0] === "version") return { ...ok, ok: false, stderr: "version unavailable" };
      throw new Error("unexpected Kubernetes lookup " + args[0]);
    });
    let result: CommandResult<LogOutput> | undefined;
    try {
      const input = { bizIds: variant === "no-id" ? [] : ["a", "b"], sinceTime, untilTime };
      if (variant === "collect") {
        const parent = await createCollectCommand().run(command, { ...input, kinds: ["log"] });
        const step = parent.output!.steps[0]!;
        if (!("result" in step)) throw new Error("log skipped");
        result = step.result as CommandResult<LogOutput>;
      } else {
        result = await logCommand.run(command, { ...input, errorsOnly: true,
          ...(variant === "no-id" || variant === "pod-filter" ? { services: ["api"] } : {}),
          ...(variant === "pod-filter" ? { pod: "specific" } : {}) });
      }
      if (variant === "no-id" || variant === "pod-filter") {
        expect(created).toBe(0);
        expect(result.output?.items.every(item => !item.artifacts.length)).toBeTrue();
        return;
      }
      const failed = variant === "missing" || variant === "unverified";
      expect(result.status).toBe(failed ? CommandStatus.Failed
        : variant === "partial" || variant === "pod-failed" || variant === "sibling-failed" ? CommandStatus.Partial : CommandStatus.Ok);
      expect(created).toBe(variant === "missing" ? 0 : 1);
      expect(targets.sort()).toEqual(variant === "missing" || variant === "skipped" ? [] : ["job-a-run", "job-b-run"]);
      for (const item of result.output!.items) {
        const path = item.artifacts[0]!.path;
        const text = readFileSync(join(path, "service-logs.txt"), "utf8");
        const diagnosis = readFileSync(join(path, "diagnosis.json"), "utf8");
        expect(diagnosis).not.toContain("private-route");
        if (variant === "sibling-failed") {
          expect(item.missingEvidence?.join()).toContain("offline");
          expect(diagnosis).not.toContain("example-secret");
        }
        expect(text).not.toContain("outside");
        expect(text).not.toContain(item.bizId === "a" ? "job-b" : "job-a");
        const manifest = JSON.parse(readFileSync(join(path, "collection.json"), "utf8"));
        const step = manifest.steps.find((step: { title: string }) => step.title.startsWith("api/output"));
        if (variant === "skipped") {
          expect(step).toMatchObject({ status: "skipped", reason: "worker has no managed process" });
          expect(step.raw_file).toBeUndefined();
          expect(item.stats).toMatchObject({ skippedCount: 1, completeCount: 0, unavailableCount: 0 });
          expect(item.missingEvidence).toEqual([]);
          expect(readFileSync(join(path, "timeline.jsonl"), "utf8").trim()).toBe("");
          continue;
        }
        if (failed) {
          expect(step.raw_file).toBeUndefined();
          expect(text).not.toContain("worker stopped");
          expect(item.missingEvidence?.length).toBeGreaterThan(0);
          continue;
        }
        expect(readFileSync(join(path, step.raw_file), "utf8")).toContain("INFO healthy");
        expect(text.includes("INFO healthy")).toBe(variant === "collect");
        expect(text).toContain("ERROR worker stopped");
        expect(text).toContain(variant === "source-only" ? `[owner:biz_id=${item.bizId}]` : `[owner:job_id=job-${item.bizId}]`);
        expect(item.stats?.podCount).toBe(0);
        const records = readFileSync(join(path, "timeline.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(records.find(record => record.stream === "stderr")).toMatchObject({
          instance: "source", sourceId: "output", targetId: `job-${item.bizId}-run`, sourceSequence: 7, matches: [],
          owner: variant === "source-only" ? { kind: "input" } : { kind: "related-object", factIndex: 0 }, timestamp: untilTime,
        });
        if (variant === "partial") {
          expect(records.at(-1).timestamp).toBeUndefined();
          expect(item.missingEvidence?.join()).toContain("unknown_timestamp");
        }
      }
    } finally {
      ensure.mockRestore(); exec.mockRestore();
      await command.disposeClients();
      expect(disposed).toBe(created);
      if (result?.artifacts[0]) rmSync(dirname(result.artifacts[0].path), { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
}
