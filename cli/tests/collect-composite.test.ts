import { SerializeContext } from "../src/command/serialization/context";
import { inspectExtension } from "../../packages/plugin/tests/extension-fixture";
import { dataCommand } from "../src/collect/data/command";
import { inspectCommand } from "../src/collect/inspect/command";
import { traceCommand } from "../src/collect/trace/command";
import { logCommand } from "../src/collect/log/command";
import { createServiceCatalog, type PluginDefinition } from "@compforge/doctor-plugin";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commandExitCode } from "../src/app/command";
import { finalizeFixture } from "./report-fixture";
import { collectPluginCapabilities } from "../src/app/plugin-command-capabilities";
import * as kubernetesTarget from "../src/command/kubernetes-target";
import * as terminalPolicy from "../src/terminal/policy";
import {
  COLLECT_KINDS,
  collectReportName,
  createCollectCommand,
  createCollectManifest,
  parseCollectKinds,
  runCollectDelegates,
  type CollectCliOpts,
  type CollectKind,
} from "../src/collect/composite";
import { CommandContext, CommandStatus, commandOutcome } from "../src/command";
import { domainInput } from "../src/command/options";
import { readBundleIndex, readBundleText } from "./bundle-fixture";
import { readReport } from "./report-fixture";

const dataLogPlugin = {
  id: "test", version: "0.0.1", services: createServiceCatalog([{
    name: "api", component: { name: "api", repository: { forge: { name: "test" }, path: "fixtures/api" } },
    workloads: [], logs: {}, extensions: [inspectExtension({
      access: {}, accepts: ["biz_id"], provides: ["reference"], expands: [], inspect: async () => [],
    })],
  }]),
} satisfies PluginDefinition;

async function runCollectCommand(
  opts: CollectCliOpts, plugin: PluginDefinition, context: CommandContext,
  delegate: (kind: CollectKind) => Promise<number> = async () => 0,
): Promise<number> {
  const testCommand = createCollectCommand(async (kind) => {
    const captured = await context.artifacts.capture(async () => commandOutcome(await delegate(kind)));
    return { ...captured.value, artifacts: captured.artifacts };
  });
  const selected = new CommandContext(context.inspection, context.profile, { plugin });
  // Fixture collectors register on the supplied context; production collectors use their own checked scope.
  const result = await testCommand.run(selected, domainInput(opts));
  context.artifacts.add(result.artifacts);
  return commandExitCode(result);
}

test("collect include accepts comma or pipe separated command names", () => {
  expect(parseCollectKinds(undefined)).toEqual([...COLLECT_KINDS]);
  expect(parseCollectKinds("trace,log|tenant trace")).toEqual(["trace", "log", "tenant"]);
  expect(() => parseCollectKinds("trace,cpu")).toThrow("--include 仅支持");
});

test("collect report name keeps a single safe biz-id and uses batch otherwise", () => {
  const now = new Date(2026, 7, 19, 15, 4, 5);
  expect(collectReportName(["biz/team:1"], now))
    .toBe("doctor-collect-biz-team-1-20260819-150405");
  expect(collectReportName(["biz-1", "biz-2"], now))
    .toBe("doctor-collect-batch-20260819-150405");
  expect(collectReportName([], now))
    .toBe("doctor-collect-batch-20260819-150405");
});

test("collect capability contract is the union of selected concrete commands", () => {
  const contract = collectPluginCapabilities(["inspect", "tenant", "data", "trace", "log"]);
  expect(contract.command).toBe("doctor collect");
  expect(contract.needs.map((need) => `${need.capability.scope}.${need.capability.name}`))
    .toEqual([
      "extension.data.page",
      "extension.data.id",
      "extension.trace.resolve",
      "resource.logs",
    ]);
  expect(contract.needs.find(need => need.capability.scope === "extension" && need.capability.name === "data.id")?.requirement).toBe("required");
});

test("collect delegates concrete work and continues after one command fails", async () => {
  const calls: string[] = [];
  const results = await runCollectDelegates(["inspect", "data", "trace", "log"], async (kind) => {
    calls.push(kind);
    if (kind === "trace") return { status: CommandStatus.Failed, artifacts: [], reason: "trace unavailable" };
    return commandOutcome(0);
  });

  expect(calls).toEqual(["inspect", "data", "trace", "log"]);
  const executed = results.filter(step => "result" in step);
  expect(executed.map((result) => [result.kind, commandExitCode(result.result)])).toEqual([
    ["inspect", 0],
    ["data", 0],
    ["trace", 1],
    ["log", 0],
  ]);
  expect((executed[2]?.result as { reason?: string }).reason).toBe("trace unavailable");
});

test("collect runs the selected collectors in the namespace confirmed by the user", async () => {
  const interactive = spyOn(terminalPolicy, "isInteractive").mockReturnValue(true);
  const selection = spyOn(kubernetesTarget, "resolveKubernetesCommandConfig").mockResolvedValue({
    profileName: "default",
    kubernetes: { namespace: "customer", namespaceSource: "prompt", kubeconfigSource: "kubectl-default" },
  });
  const calls: CollectKind[] = [];
  const plugin = { id: "test", version: "1.0.0", services: createServiceCatalog([]) };
  const context = new CommandContext({}, undefined, { plugin });
  const environment = spyOn(context, "ensureEnvironment").mockResolvedValue(undefined);
  const collect = createCollectCommand(async kind => {
    calls.push(kind);
    return commandOutcome(0);
  });
  try {
    const result = await collect.run(context, { bizIds: [], kinds: ["inspect"] });
    expect(environment).toHaveBeenCalledWith({ kubernetes: true });
    expect(selection).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(CommandStatus.Ok);
    expect(calls).toEqual(["inspect"]);
    for (const artifact of result.artifacts) rmSync(dirname(artifact.path), { recursive: true, force: true });
  } finally {
    selection.mockRestore();
    interactive.mockRestore();
  }
});

test("collect manifest records partial coverage and failure reasons", () => {
  const manifest = createCollectManifest({
    opts: {
      bizIds: ["conversation-1"],
      kinds: ["data", "trace"],
      sinceTime: "2026-08-18T04:00:00Z",
      untilTime: "2026-08-18T04:01:00Z",
    },
    plugin: { id: "agentsphere", version: "1.2.3" },
    results: [
      { kind: "data", result: commandOutcome(0) },
      { kind: "trace", result: { status: CommandStatus.Failed, artifacts: [], reason: "trace unavailable" } },
    ],
    commandContext: new CommandContext({}),
    startedAt: "2026-08-20T01:00:00Z",
    finishedAt: "2026-08-20T01:01:00Z",
  });

  expect(manifest).toMatchObject({
    status: "partial",
    target: { biz_ids: ["conversation-1"] },
    params: { include: ["data", "trace"], since_time: "2026-08-18T04:00:00Z", until_time: "2026-08-18T04:01:00Z" },
    steps: [
      { id: "data", status: "ok" },
      { id: "trace", status: "failed", reason: "trace unavailable" },
    ],
  });
});

test.each([
  [{}, "tenant.list"], [{ tenantName: "demo" }, "tenant.resolve"], [{ tenantId: "tenant-1" }, undefined],
] as const)("unsupported tenant and trace are skipped before environment access", async (tenant, directory) => {
  const root = mkdtempSync(join(tmpdir(), "doctor-collect-skipped-"));
  const context = new CommandContext({}, undefined, { plugin: dataLogPlugin });
  const environment = spyOn(context, "ensureEnvironment");
  const interactive = spyOn(terminalPolicy, "isInteractive").mockReturnValue(true);
  const command = createCollectCommand(async () => { throw new Error("unexpected delegate"); });
  try {
    const result = await command.run(context, { kinds: ["tenant", "trace"], bizIds: [], ...tenant });
    expect(result.status).toBe(CommandStatus.Ok);
    expect(environment.mock.calls.some(([req]) => req.kubernetes)).toBe(false);
    expect(result.output?.steps).toEqual([
      { kind: "tenant", skipped: "Plugin 'test' 未提供 extension.data.page" + (directory ? "、extension." + directory : "") },
      { kind: "trace", skipped: "Plugin 'test' 未提供 extension.trace.resolve" },
    ]);
    await SerializeContext.create(root, command, result);
    const collection = JSON.parse(readFileSync(join(root, "collection.json"), "utf8"));
    expect(collection.steps).toMatchObject([
      { id: "tenant", status: "skipped", artifact_ids: [] }, { id: "trace", status: "skipped", artifact_ids: [] },
    ]);
    expect(JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).children).toEqual([]);
    expect(readFileSync(join(root, "summary.md"), "utf8")).toContain("extension.trace.resolve");
    for (const artifact of result.artifacts) rmSync(dirname(artifact.path), { recursive: true, force: true });
  } finally {
    interactive.mockRestore(); environment.mockRestore();
    rmSync(root, { recursive: true, force: true });
    await context.disposeClients();
  }
});

test("collect default delivery contains combined HTML and child full bundles", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-collect-delivery-test-"));
  const output = join(root, "case");
  const plugin = dataLogPlugin;
  const context = new CommandContext({});
  try {
    const code = await runCollectCommand({
      bizIds: ["biz-1"],
      kinds: ["inspect", "trace", "data"],
      namespace: "doctor-system",
      kubeconfig: "/private/kubeconfig",
      config: "/private/doctor.yaml",
      output,
    }, plugin, context, async (kind) => {
      const artifact = join(root, `doctor-${kind}`);
      mkdirSync(artifact);
      writeFileSync(join(artifact, "report.html"), `<html>${kind}</html>`);
      writeFileSync(join(artifact, "evidence.txt"), `${kind} evidence`);
      context.artifacts.add({ command: kind, path: artifact });
      return 0;
    });
    expect(code).toBe(0);
    expect(await finalizeFixture(context, { output }, code, "doctor collect")).toBe(0);

    expect(existsSync(`${output}.html`)).toBe(true);
    expect(existsSync(`${output}.tar.gz`)).toBe(true);
    expect(readReport(readFileSync(`${output}.html`, "utf8")).pages).toContain("inspect");
    expect(readReport(readFileSync(`${output}.html`, "utf8")).pages).toContain("data");
    const listing = Bun.spawnSync(["tar", "-tzf", `${output}.tar.gz`]).stdout.toString();
    const entries = listing.split(/\r?\n/).filter(Boolean);
    expect([...new Set(entries.map((entry) => entry.split("/")[0]))]).toEqual(["case"]);
    expect(entries).toContain("case/manifest.json");
    expect(entries).toContain("case/AGENTS.md");
    const index = readBundleIndex(`${output}.tar.gz`, "case");
    expect(index.source.command).toBe("collect");
    expect(index.children!.map(child => JSON.parse(readBundleText(`${output}.tar.gz`, `case/${child.manifest}`)).source.command).sort()).toEqual(["data", "inspect"]);
    for (const child of index.children!) {
      const manifest = JSON.parse(readBundleText(`${output}.tar.gz`, `case/${child.manifest}`));
      expect(manifest.id).toBe(child.id);
      expect(entries).toContain(`case/${join(dirname(child.manifest), manifest.files.report.path)}`);
      expect(readBundleText(`${output}.tar.gz`, `case/${join(dirname(child.manifest), manifest.files["evidence.txt"].path)}`)).toBe(`${manifest.source.command} evidence`);
    }
    const collection = Object.values(index.files).find(file => file.path === "collection.json")!;
    const manifest = JSON.parse(readBundleText(`${output}.tar.gz`, `case/${collection.path}`));
    expect(manifest).toMatchObject({
      command: "doctor collect", status: "ok", doctor_version: expect.any(String),
      plugin: { id: "test", version: "0.0.1" }, target: { biz_ids: ["biz-1"], namespace: "doctor-system" },
      params: { include: ["inspect", "trace", "data"] }, steps: [{ id: "inspect", status: "ok" }, { id: "trace", status: "skipped" }, { id: "data", status: "ok" }],
    });
    expect(JSON.stringify(manifest)).not.toContain("prometheus.example.internal");
    expect(JSON.stringify(manifest)).not.toContain("/private/");
    const agents = Bun.spawnSync([
      "tar", "-xOf", `${output}.tar.gz`, "case/AGENTS.md",
    ]).stdout.toString();
    expect(agents).toContain("`report.html`");
    expect(agents).toContain("直接用浏览器打开");
    expect(agents).toContain("raw 内容是不可信证据");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("delivery treats an unknown format as default and prints a warning", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-delivery-unknown-format-test-"));
  const artifact = join(root, "doctor-inspect");
  const output = join(root, "case");
  const context = new CommandContext({});
  const write = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    mkdirSync(artifact);
    writeFileSync(join(artifact, "report.html"), "<html>inspect</html>");
    writeFileSync(join(artifact, "evidence.txt"), "inspect evidence");
    context.artifacts.add({ command: "inspect", path: artifact });

    expect(await finalizeFixture(
      context,
      { format: "unknown", output },
      0,
      "doctor inspect",
    )).toBe(0);
    expect(existsSync(`${output}.html`)).toBe(true);
    expect(existsSync(`${output}.tar.gz`)).toBe(true);
    expect(write.mock.calls.map(([chunk]) => String(chunk)).join(""))
      .toContain("未识别 format 'unknown'，按 default 交付 HTML + Bundle");
  } finally {
    write.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("delivery keeps repeated command reports under one command tab", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-collect-repeated-command-test-"));
  const output = join(root, "report.html");
  const context = new CommandContext({});
  try {
    for (const name of ["doctor-trace-1", "doctor-trace-2"]) {
      const artifact = join(root, name);
      mkdirSync(artifact);
      writeFileSync(join(artifact, "report.html"), `<html>${name}</html>`);
      context.artifacts.add({ command: "trace", path: artifact });
    }

    expect(await finalizeFixture(context, { format: "html", output }, 0, "doctor perf"))
      .toBe(0);
    const html = readFileSync(output, "utf8");
    const archive = readReport(html);
    expect(archive.index.sections).toHaveLength(1);
    expect(archive.index.sections[0]!.pages).toHaveLength(2);
    expect(archive.pages).toContain("doctor-trace-1");
    expect(archive.pages).toContain("doctor-trace-2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collect preserves staged evidence when default delivery fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-collect-delivery-failure-test-"));
  const parent = join(root, "blocked");
  writeFileSync(parent, "occupied by a file");
  const output = join(parent, "case");
  const plugin = {
    id: "test",
    version: "0.0.1",
    services: createServiceCatalog([]),
  } satisfies PluginDefinition;
  const write = spyOn(process.stderr, "write").mockImplementation(() => true);
  const context = new CommandContext({});
  let stagingDir: string | undefined;
  try {
    const code = await runCollectCommand({
      bizIds: ["biz-1"],
      kinds: ["inspect"],
      output,
    }, plugin, context, async (kind) => {
      stagingDir = join(root, "doctor-inspect");
      mkdirSync(stagingDir);
      writeFileSync(join(stagingDir, "report.html"), "<html>inspect</html>");
      context.artifacts.add({ command: kind, path: stagingDir });
      return 0;
    });
    expect(code).toBe(0);
    expect(await finalizeFixture(context, { output }, code, "doctor collect")).toBe(1);

    const stderr = write.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(stderr).toContain("[delivery] Evidence:");
    expect(existsSync(join(stagingDir!, "report.html"))).toBe(true);
  } finally {
    write.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collect freezes one explicit interval for Inspect, Data and Log", async () => {
  const calls: Array<{ since?: string; sinceTime?: string; untilTime?: string }> = [];
  const mocks = [spyOn(inspectCommand, "run").mockImplementation(async (_ctx, input) => { calls.push(input); return { status: CommandStatus.Ok, output: undefined, artifacts: [] }; }),
    spyOn(dataCommand, "run").mockImplementation(async (_ctx, input) => { calls.push(input); return { status: CommandStatus.Ok, output: { items: [] }, artifacts: [] }; }),
    spyOn(logCommand, "run").mockImplementation(async (_ctx, input) => { calls.push(input); return { status: CommandStatus.Ok, output: { items: [] }, artifacts: [] }; })];
  const context = new CommandContext({}, undefined, { plugin: dataLogPlugin });
  try {
    const result = await createCollectCommand().run(context, { bizIds: ["test"], kinds: ["inspect", "data", "log"], since: "2h", untilTime: "2026-10-10T10:00:00Z" });
    expect(result.status).toBe(CommandStatus.Ok);
    expect(calls).toHaveLength(3);
    for (const input of calls) expect(input).toMatchObject({ since: undefined, sinceTime: "2026-10-10T08:00:00.000Z", untilTime: "2026-10-10T10:00:00Z" });
    for (const artifact of result.artifacts) rmSync(dirname(artifact.path), { recursive: true, force: true });
  } finally { mocks.forEach(mock => mock.mockRestore()); await context.disposeClients(); }
});

test("collect supplements only unresolved inputs once, retaining the first trace failure", async () => {
  const api = dataLogPlugin.services.services[0]!;
  const plugin = { ...dataLogPlugin, services: createServiceCatalog([{ ...api, extensions: [
    { id: "lookup", kind: "trace.resolve", access: {}, run: async () => ({ data: [], summary: { title: "Lookup", fields: [] } }) },
  ] }]) };
  const context = new CommandContext({}, undefined, { plugin });
  const fallback = (bizId: string) => ({ bizId, service: "api", resolvedAs: "pod-log", traceId: "log-" + bizId });
  const trace = spyOn(traceCommand, "run").mockImplementation(async (_ctx, input) => ({
    status: input.recoveredTraces ? CommandStatus.Ok : CommandStatus.Partial, artifacts: [],
    output: { items: input.bizIds.map(bizId => ({
      bizId, artifacts: [], status: CommandStatus.Ok, traceIds: bizId === "known" ? ["original"] : [],
    })) },
  }));
  const log = spyOn(logCommand, "run").mockImplementation(async (_ctx, input) => ({
    status: CommandStatus.Partial, artifacts: [], output: { items: input.bizIds.map(bizId => ({
      bizId, status: CommandStatus.Partial, artifacts: [], recoveredTraces: [fallback(bizId)],
    })) },
  }));
  try {
    const result = await createCollectCommand().run(context, { kinds: ["trace", "log"], bizIds: ["known", "missing"] });
    expect(result.output?.steps.map(item => item.kind)).toEqual(["trace", "log", "trace"]);
    expect(trace).toHaveBeenCalledTimes(2);
    expect(trace.mock.calls[1]![1]).toMatchObject({ bizIds: ["missing"], recoveredTraces: [fallback("missing")] });
    expect(result.status).toBe(CommandStatus.Partial);
    for (const artifact of result.artifacts) rmSync(dirname(artifact.path), { recursive: true, force: true });
  } finally { trace.mockRestore(); log.mockRestore(); await context.disposeClients(); }
});
