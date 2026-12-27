import { KubernetesAccess } from "@compforge/harness-toolbox/kubernetes/access";
import type { ServiceDefinition } from "@compforge/doctor-plugin";
import { mockPodGet, logService, logPlugin, podDiscoveryExecutor } from "./log-fixture";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parsePods } from "@compforge/harness-toolbox/kubernetes/pod";
import { CommandContext } from "../src/command";
import { EvidenceBundle } from "../src/collect/evidence";
import { makeLogInspect } from "../src/collect/log/fact/inspect";
import { needsCorrelation } from "../src/collect/log/probe/correlate";
import { makeLogProbe } from "../src/collect/log/probe/service";
import { buildLogEvidence, detectLogEvidenceGaps } from "../src/collect/log/detector";
import type { LogCommandContext, LogProbeConfig, LogInspectionFacts } from "../src/collect/log/model";

test("two biz-id probes share current/previous sources, retain distinct matching and independently deliver raw evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-log-probe-shared-"));
  const command = new CommandContext({}, undefined, { plugin: logPlugin() });
  const ok = { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, command: [] };
  const pods = parsePods(JSON.stringify({ items: [{
    metadata: { name: "api", uid: "uid-1" },
    spec: { containers: [{ name: "app" }] },
    status: { phase: "Running", containerStatuses: [{ name: "app", containerID: "container-2", restartCount: 1,
      lastState: { terminated: { containerID: "container-1" } } }] },
  }] }), "test");
  const reads: string[] = [];
  const get = mockPodGet(podDiscoveryExecutor(pods));
  const logs = spyOn(KubernetesAccess.prototype, "logs").mockImplementation(async (_namespace, request) => {
    reads.push(request.previous ? "previous" : "current");
    request.onLine!("2026-09-10T00:00:01Z ERROR trace-a failed");
    await Bun.sleep(1);
    request.onLine!('2026-09-10T00:00:01Z   File "worker.py", line 3');
    request.onLine!("2026-09-10T00:00:02Z INFO trace-b ok");
    return { ...ok, captureStatus: "complete", bytesRead: 100, attempts: 1 };
  });
  const makeContext = (id: string): LogCommandContext => {
    const path = join(root, id); mkdirSync(path);
    const config: LogProbeConfig = { bizId: "request", namespace: "test", services: ["api"], traceIds: [id], errorsOnly: false,
      sinceTime: "2026-09-10T00:00:00Z", untilTime: "2026-09-10T01:00:00Z", outputDir: path };
    return { command, config, bundle: new EvidenceBundle(path), log: () => {} };
  };
  const a = makeContext("trace-a"), b = makeContext("trace-b");
  try {
    const inspected = await makeLogInspect(["api"], podDiscoveryExecutor(pods)).run(a, {});
    const facts: LogInspectionFacts = { runtime: inspected.runtime!, servicePods: inspected.servicePods! };
    expect(facts.servicePods.status).toBe("collected");
    if (facts.servicePods.status !== "collected") throw new Error("expected collected pod identity");
    expect(facts.servicePods.byService.api?.[0]).toMatchObject({
      current: "container-2", previous: "container-1",
    });
    const probe = makeLogProbe(["api"], podDiscoveryExecutor(pods));
    const [one, two] = await Promise.all([probe.run(a, facts, a.config, []), probe.run(b, facts, b.config, [])]);
    expect(reads.sort()).toEqual(["current", "previous"]);
    expect(one[0]!.pods[0]!.events.join("\n")).toContain('File "worker.py"');
    expect(one[0]!.pods[0]!.events.join("\n")).not.toContain("trace-b");
    expect(two[0]!.pods[0]!.events.join("\n")).toContain("trace-b");
    expect(two[0]!.pods[0]!.events.join("\n")).not.toContain("trace-a");
    expect(one[0]!.capture?.bytesRead).toBe(200);
    expect(two[0]!.capture).toMatchObject({ bytesRead: 0, reusedCaptureCount: 2, matchedPodCount: 1, scannedPodCount: 1 });
    for (const observations of [one, two]) expect(detectLogEvidenceGaps(buildLogEvidence(observations, facts))).toEqual([]);
    await command.disposeClients();
    for (const ctx of [a, b]) {
      const raws = ctx.bundle.getSteps().filter(step => step.id.startsWith("logs-"));
      expect(raws).toHaveLength(2);
      for (const step of raws) {
        const raw = readFileSync(join(ctx.bundle.dir, step.raw_file!), "utf8");
        expect(raw).toContain("trace-a"); expect(raw).toContain("trace-b");
      }
    }
  } finally {
    logs.mockRestore(); get.mockRestore(); await command.disposeClients(); rmSync(root, { recursive: true, force: true }); }
});

test("only verified Pod messages supply missing source ownership without another Pod read", async () => {
  const root = mkdtempSync(join(tmpdir(), "log-fallback-"));
  const messages: string[] = [];
  const service = logService();
  service.logs = { async correlate({ bizId, records }) {
    for await (const record of records) messages.push(record.message);
    return { traceIds: ["from-log"], owners: [{ service: "jobs", identity: { kind: "job", value: bizId },
      facts: [{ kind: "reference", factType: "value", schemaVersion: 1, value: "instance" }] }] };
  } };
  const owners: string[] = [];
  const jobs: ServiceDefinition = { ...logService("jobs"), workloads: [] };
  jobs.dataSources = [{
    kind: "log", id: "output", identityKind: "job", clientKey: "output", access: {},
    createClient: () => ({
      async initialize() {}, async dispose() {},
      async resolveTargets(query) {
        owners.push(query.identity.value);
        expect(query.facts[0]?.kind).toBe("reference");
        return [{ id: "instance" }];
      },
      async capture() { return { captureStatus: "complete", bytesRead: 0 }; },
    }),
  }];
  const command = new CommandContext({}, undefined, { plugin: logPlugin(service, jobs) });
  const pods = parsePods(JSON.stringify({ items: [{
    metadata: { name: "api", uid: "uid-1" }, spec: { containers: [{ name: "app" }] },
    status: { phase: "Running", containerStatuses: [{ name: "app", containerID: "container-1", restartCount: 0 }] },
  }] }), "test");
  const executor = podDiscoveryExecutor(pods);
  const get = mockPodGet(executor);
  const logs = spyOn(KubernetesAccess.prototype, "logs").mockImplementation(async (_namespace, request) => {
    request.onLine!("2026-09-10T00:00:01Z reference without literal key");
    return { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, command: [],
      captureStatus: "complete", bytesRead: 60, attempts: 1 };
  });
  const config: LogProbeConfig = { bizId: "input", namespace: "test", services: ["api", "jobs"],
    sourceIds: { jobs: ["output"] }, errorsOnly: false, sinceTime: "2026-09-10T00:00:00Z",
    untilTime: "2026-09-10T01:00:00Z", outputDir: root };
  const ctx = { command, config, bundle: new EvidenceBundle(root), log: () => {} };
  try {
    const inspected = await makeLogInspect(["api"], executor).run(ctx, {});
    const facts = { runtime: inspected.runtime!, servicePods: inspected.servicePods! };
    const observations = await makeLogProbe(config.services, executor).run(ctx, facts, config, []);
    expect(messages).toEqual(["reference without literal key"]);
    expect(logs).toHaveBeenCalledTimes(1);
    expect(observations[0]!.correlation?.traceIds).toEqual(["from-log"]);
    expect(observations[1]!.sources?.[0]).toMatchObject({ captureStatus: "complete",
      owner: { resolution: { service: "api", resolvedAs: "pod-log" } } });
    expect(owners).toEqual(["input"]);
    expect(needsCorrelation(ctx, { ...config, pod: "api" })).toBeFalse();
    expect(needsCorrelation(ctx, { ...config, bizId: undefined })).toBeFalse();
    expect(needsCorrelation(ctx, { ...config, traceIds: ["known"], keys: [{
      service: "jobs", kind: "related-object", identity: { kind: "job", value: "known" },
    }] })).toBeFalse();
  } finally { logs.mockRestore(); get.mockRestore(); await command.disposeClients(); rmSync(root, { recursive: true, force: true }); }
});
