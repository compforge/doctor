import { ENDPOINTS_KIND, endpointFact, readEndpoints, selectFacts, withSummary, type WorkloadInspectExtension, type Evidence } from "@compforge/doctor-plugin";
import { endpointFromUrl } from "@compforge/harness-toolbox/endpoint";
import { workloadInspects } from "../src/collect/inspect/fact/workload";
import { projectInspectServiceFacts } from "../src/collect/inspect/detector";
import { immutableServiceEvidence } from "../src/plugin/evidence";
import { withEvidence } from "../src/command/state";
import { runInspects } from "../src/collect/inspect-engine";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServiceCatalog, defineInspectProbeExtension, defineObservation } from "@compforge/doctor-plugin";
import * as contexts from "../src/plugin/context";
import { makeInspectProbes } from "../src/collect/inspect/probe";
import { makePluginInspectProbe } from "../src/collect/inspect/probe/plugin-inspect";
import { collectedFact, unavailableFact } from "../src/collect/protocol";
import { CommandContext } from "../src/command";
import { EvidenceBundle } from "../src/collect/evidence";
import type { InspectCommandContext, InspectFacts } from "../src/collect/inspect/model";
import { buildInspectHtmlSections, buildInspectSummary } from "../src/collect/inspect/render";

class Reading {
  constructor(readonly sample: string) {}
  summary() { return { title: "Provider reading", fields: [{ label: "Sample", path: ["sample"] }] }; }
}
const produces = defineObservation({ kind: "sample", schemaVersion: 1, codec: {
  encode: (value: Reading) => ({ sample: value.sample }),
  decode: (data: unknown) => { if (!data || typeof data !== "object" || !("sample" in data) || typeof data.sample !== "string") throw new Error("bad sample"); return new Reading(data.sample); },
} });
const facts: InspectFacts = {
  serviceTargets: collectedFact("inspect.service-targets", "service-targets", { services: {} }),
  deploymentConfiguration: unavailableFact("inspect.deployment-configuration", "service-targets", "not requested"),
  dependencyTargets: unavailableFact("inspect.dependency-targets", "service-targets", "not requested"),
  lifecycleSignals: unavailableFact("inspect.lifecycle-signals", "service-targets", "not requested"),
};

for (const status of ["ok", "partial", "unavailable"] as const) {
  test(`Service inspect extension runs once without a Workload and persists ${status} Value`, async () => {
    let calls = 0; let disposed = 0;
    const extension = defineInspectProbeExtension({ id: "reading", kind: "inspect.probe", access: {}, produces,
      run: async context => { calls++; context.onDispose(() => { disposed++; });
        return status === "ok" ? { status, value: new Reading("arm64") } : { status, reason: "one source unavailable", value: new Reading("arm64") }; },
    });
    const service = { name: "custom", component: { name: "app", repository: { forge: { name: "test" }, path: "app" } }, workloads: [], extensions: [extension] };
    const catalog = createServiceCatalog([service]);
    const managed = contexts.createPluginContext(undefined, { namespace: "demo" }, { environment: { kind: "host", name: "test" }, service, capability: extension });
    const opening = spyOn(contexts, "openPluginContext").mockResolvedValue(managed);
    const directory = mkdtempSync(join(tmpdir(), "inspect-extension-"));
    const command = new CommandContext({});
    const ctx: InspectCommandContext = {
      command, executor: {} as InspectCommandContext["executor"], resources: async () => { throw new Error("unexpected resource"); },
      exec: async () => { throw new Error("unexpected exec"); }, authorization: {} as InspectCommandContext["authorization"],
      config: { namespace: "demo", namespaceSource: "flag", services: ["custom"], servicesExplicit: true, format: "bundle", reportName: "inspect", profileName: "test", kube: { namespace: "demo" } },
      bundle: new EvidenceBundle(directory), log: () => {},
    };
    try {
      const scheduled = makeInspectProbes(facts, ctx.config, catalog);
      expect(scheduled.filter(item => item.id.startsWith("plugin-inspect"))).toHaveLength(1);
      expect(makeInspectProbes(facts, { ...ctx.config, field: "image" }, catalog).some(item => item.id.startsWith("plugin-inspect"))).toBe(false);
      expect(makeInspectProbes(facts, ctx.config, createServiceCatalog([{ ...service, extensions: [] }])).some(item => item.id.startsWith("plugin-inspect"))).toBe(false);
      const observations = await makePluginInspectProbe(service, extension).run(ctx, facts, ctx.config, []);
      expect(calls).toBe(1); expect(disposed).toBe(1);
      expect(observations).toMatchObject([{ kind: "plugin-inspect", status, value: { sample: "arm64" }, observationKind: "sample" }]);
      const diagnosis = { evidence: { facts, observations, rows: [] }, findings: [] };
      expect(buildInspectSummary(diagnosis)).toContain("arm64");
      expect(buildInspectHtmlSections(diagnosis).some(section => section.html.includes("arm64"))).toBe(true);
    } finally { opening.mockRestore(); await managed.dispose(); rmSync(directory, { recursive: true, force: true }); }
  });
}

test("workload.inspect publishes selected instance facts to another Service, with failed siblings isolated", async () => {
  const command = new CommandContext({});
  const directory = mkdtempSync(join(tmpdir(), "inspect-facts-"));
  const opening = spyOn(contexts, "openPluginContext").mockImplementation(async (_, kube, options) =>
    contexts.createPluginContext(undefined, kube, { ...options, environment: { kind: "host", name: "test" } }));
  let disposed = 0;
  let observed: Evidence | undefined;
  const discovery: WorkloadInspectExtension = {
    id: "resolve", kind: "workload.inspect", workload: "main", provides: [ENDPOINTS_KIND, "version"], access: {},
    run: withSummary({ title: "Dependencies", fields: [] }, async (context, { instance }) => {
      context.onDispose(() => { disposed++; });
      expect(context.evidence).toBe(command.evidence);
      expect(readEndpoints(context.evidence).map(item => item.host)).toEqual(["static.example"]);
      const endpoint = endpointFromUrl("https://dynamic.example/path?token=secret", { name: "storage" });
      return [endpointFact([endpoint]), { factType: "value", schemaVersion: 1,
        kind: instance.pod === "bad" ? "undeclared" : "version", value: { build: "v1" } }];
    }),
  };
  const probe = defineInspectProbeExtension({
    id: "check", kind: "inspect.probe", access: {}, produces, run: async context => {
      observed = context.evidence;
      return { status: "ok", value: new Reading("done") };
    },
  });
  const component = { name: "app", repository: { forge: { name: "test" }, path: "app" } };
  const workload = { platform: "kubernetes", name: "main", location: { kind: "service", name: "api" } } as const;
  const catalog = createServiceCatalog([
    { name: "provider", component, workloads: [workload], extensions: [discovery] },
    { name: "consumer", component, workloads: [], extensions: [probe], endpoints: [endpointFromUrl("http://static.example")] },
    { name: "excluded", component, workloads: [], endpoints: [endpointFromUrl("http://excluded.example")] },
  ]);
  const pods = ["good", "bad"].map(pod => ({ instance: { platform: "kubernetes" as const, environment: "test", workload: "main",
    namespace: "demo", uid: pod + "-uid", pod, container: "app" }, pod, phase: "Running", serviceAccountName: "default", conditions: [], containers: [] }));
  const config = { namespace: "demo", namespaceSource: "flag", services: ["provider", "consumer"], servicesExplicit: true,
    format: "bundle", reportName: "inspect", profileName: "test", kube: { namespace: "demo" } } as const;
  const ctx: InspectCommandContext = {
    command, config: { ...config, services: [...config.services] }, bundle: new EvidenceBundle(directory), log: () => {},
    executor: {} as InspectCommandContext["executor"], authorization: {} as InspectCommandContext["authorization"],
    resources: async () => { throw new Error("unexpected read"); }, exec: async () => { throw new Error("unexpected exec"); },
  };
  try {
    const snapshot = await runInspects<InspectFacts, InspectCommandContext>([
      { id: "service-targets", run: async () => ({ ...facts, serviceTargets: collectedFact("inspect.service-targets", "service-targets",
        { services: { provider: { service: "provider", workloads: { main: { ...workload, deployments: [], unavailableDeployments: [],
          probes: [], podRuntime: collectedFact("inspect.workload-pods", "service-targets", { pods }) } } } } }) }) },
      ...workloadInspects(ctx.config, catalog, "test"),
    ], ctx);
    const evidence = immutableServiceEvidence({ facts: projectInspectServiceFacts(snapshot, ctx.config.services), observations: [] });
    await withEvidence(command, evidence, () => makePluginInspectProbe(catalog.find("consumer")!, probe).run(ctx, snapshot, ctx.config, []));
    expect(observed).toBe(evidence);
    expect(command.evidence.facts).toHaveLength(0);
    expect(readEndpoints(evidence).map(item => item.host)).toEqual(["static.example", "dynamic.example"]);
    expect(readEndpoints(evidence, { service: "provider", workload: "main", instanceUid: "good-uid" })[0]?.name).toBe("storage");
    expect(readEndpoints(evidence, { service: "consumer" })).toHaveLength(1);
    expect(selectFacts(evidence, { kind: "version" })[0]).toMatchObject({
      producer: { origin: "plugin", plugin: "test", service: "provider", id: "resolve" }, factPath: "workloadFacts.items.2",
    });
    expect(JSON.stringify(snapshot)).not.toContain("secret");
    expect(selectFacts(evidence, { instanceUid: "bad-uid" })).toHaveLength(0);
    expect(ctx.bundle.getSteps().some(step => step.status === "unavailable")).toBeTrue();
    expect(disposed).toBe(2);
  } finally { opening.mockRestore(); await command.disposeClients(); rmSync(directory, { recursive: true, force: true }); }
});
