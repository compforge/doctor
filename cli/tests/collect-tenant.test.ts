import { inspectExtension } from "../../packages/plugin/tests/extension-fixture";
import { collectCommand } from "../src/collect/composite";
import * as pluginContext from "../src/plugin/context";
import * as kube from "../src/command/kubernetes-target";
import { PageValue, pageCodec } from "../../packages/plugin/tests/page-value-fixture";
import { expect, mock, spyOn, test } from "bun:test";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServiceCatalog, withSummary, type DataPageExtension, type PluginContext, type PluginDefinition } from "@compforge/doctor-plugin";
import { CommandContext, CommandStatus } from "../src/command";
import { prepareDataCommand, runCollectData } from "../src/collect/data";
import { tenantCommand, createTenantInput } from "../src/collect/tenant/command";
import { createDoctorProgram } from "../src/app/main";
import * as execution from "../src/app/command";
import * as tenantAccess from "../src/collect/tenant/access";
import * as dataContext from "../src/collect/data/context";
import { SerializeContext } from "../src/command/serialization/context";
import { renderForDelivery } from "./report-fixture";

const queries: unknown[] = [];
const bots: DataPageExtension = {
  id: "bots", kind: "data.page", codec: pageCodec, bizType: "bot", description: "Tenant bots", supportsTenant: true, access: {},
  run: withSummary({ title: "Bots", fields: [] }, async (_context, query) => {
    queries.push(query);
    const records = [{ id: "a", tenantId: "t1" }, { id: "b", tenantId: "t2" }, { id: "c", tenantId: "t1" }];
    const selected = records.filter(record => !query.tenantId || record.tenantId === query.tenantId);
    return { items: selected.slice((query.page - 1) * query.pageSize, query.page * query.pageSize).map(record => new PageValue(record)), total: selected.length, page: query.page, pageSize: query.pageSize };
  }),
};
const unscoped = { ...bots, id: "global", bizType: "global", supportsTenant: false, run: mock(bots.run) };
const offline = { ...bots, id: "offline", bizType: "offline", run: withSummary({ title: "Offline", fields: [] }, async () => { throw new Error("source offline"); }) };
const plugin: PluginDefinition = { id: "fixture", version: "1", services: createServiceCatalog([{
  name: "control", component: { name: "control", repository: { forge: { name: "test" }, path: "control" } }, workloads: [], extensions: [bots, unscoped, offline],
}]) };
const executor = { run: async () => { throw new Error("unexpected target access"); }, exec: async () => { throw new Error("unexpected target access"); } };

test("tenant pages preserve tenant constraints, totals, failures and evidence through shared execution", async () => {
  const context = new CommandContext({});
  const root = mkdtempSync(join(tmpdir(), "tenant-pages-"));
  queries.length = 0;
  try {
    const prepared = await prepareDataCommand({ tenantId: "t1", tenantName: "alpha", bizTypes: ["bot", "offline", "global"], page: 2, pageSize: 1, namespace: "ns" }, plugin.services, context, executor);
    const result = await runCollectData(prepared!, plugin, { control: { signal: context.signal, target: { service: { name: "control" } } } as PluginContext });
    expect(queries).toEqual([{ tenantId: "t1", page: 2, pageSize: 1, maxBytes: expect.any(Number) }]);
    expect(unscoped.run).not.toHaveBeenCalled();
    expect(result.status).toBe(CommandStatus.Partial);
    expect(result.output).toMatchObject({ tenant: { id: "t1", name: "alpha" }, items: [], typeResults: [
      { bizType: "bot", status: "ok", data: { total: 2, items: [{ data: { id: "c", tenantId: "t1" } }] } },
      { bizType: "global", status: "failed", reason: expect.stringContaining("不支持租户过滤") },
      { bizType: "offline", status: "failed", reason: "source offline" },
    ] });
    expect(result.artifacts.every(artifact => artifact.command === "tenant")).toBeTrue();
    await SerializeContext.create(root, tenantCommand, result);
    expect(JSON.parse(readFileSync(join(root, "collection.json"), "utf8")).target.tenant_id).toBe("t1");
    expect(readFileSync(join(root, "summary.md"), "utf8")).toContain("alpha（t1）");
    const rendered = await renderForDelivery(context, tenantCommand, result);
    expect(rendered.context.failures).toEqual([]);
    expect(rendered.report.title).toBe("doctor tenant");
  } finally {
    for (const artifact of context.artifacts.list()) rmSync(dirname(artifact.path), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    await context.disposeClients();
  }
});

test("tenant without types selects only registered tenant-capable types", async () => {
  const context = new CommandContext({});
  const prepared = await prepareDataCommand({ tenantId: "t1", namespace: "ns" }, plugin.services, context, executor);
  expect(prepared!.listProviders!.map(provider => provider.extension.bizType)).toEqual(["bot", "offline"]);
  await expect(prepareDataCommand({ tenantId: "t1", namespace: "ns", bizTypes: ["missing"] }, plugin.services, context, executor)).rejects.toThrow("不支持");
  await context.disposeClients();
});

test("Tenant and Data expose distinct selectors; tenant forwards repeated types and pagination", async () => {
  const program = createDoctorProgram({ plugins: [plugin] });
  const tenant = program.commands.find(command => command.name() === "tenant")!;
  const data = program.commands.find(command => command.name() === "data")!;
  expect(tenant.helpInformation()).toContain("--biz-type");
  expect(tenant.helpInformation()).not.toContain("--biz-id");
  expect(data.helpInformation()).not.toContain("--biz-type");
  expect(data.helpInformation()).not.toContain("--tenant");
  const run = spyOn(execution, "runCommand").mockResolvedValue(undefined);
  try {
    await program.parseAsync(["tenant", "--tenant-name", "alpha", "--biz-type", "bot", "--biz-type", "offline", "-s", "control", "--page", "2"], { from: "user" });
    expect(run.mock.calls[0]![0]).toBe(tenantCommand);
    expect(run.mock.calls[0]![2]).toMatchObject({ tenantName: "alpha", bizTypes: ["bot", "offline"], services: ["control"], page: "2" });
  } finally { run.mockRestore(); }
});

test("tenant query reuse includes identity, types, services and page", () => {
  const input = { tenantId: "t1", bizTypes: ["bot"], services: ["control"], page: 1 };
  const key = createTenantInput(input).idempotencyKey!();
  for (const change of [{ tenantId: "t2" }, { bizTypes: ["model"] }, { services: ["other"] }, { page: 2 }, { pageSize: 1 }]) {
    expect(createTenantInput({ ...input, ...change }).idempotencyKey!()).not.toBe(key);
  }
});

for (const input of [{ tenantId: " " }, { tenantName: " " }, { tenantId: "t1", tenantName: "alpha" }, { tenantId: "t1", page: 0 }]) {
  test(`invalid tenant query fails before external work: ${JSON.stringify(input)}`, async () => {
    const loadPlugin = mock(async () => plugin);
    const context = new CommandContext({}, undefined, { loadPlugin });
    const result = await tenantCommand.run(context, input);
    expect(result.status).toBe(CommandStatus.Failed);
    expect(loadPlugin).not.toHaveBeenCalled();
  });
}


for (const byName of [false, true]) test(`Tenant resolves names but accepts IDs without directory access (name=${byName})`, async () => {
  const resolve = mock(async () => ({ id: "t1", name: "alpha", displayName: "Alpha" }));
  const list = mock(async () => []);
  const directoryExtension = { id: "resolve", kind: "tenant.resolve", endpoint: { host: "directory", port: 80 }, access: {},
    run: withSummary({ title: "Tenant", fields: [] }, async () => ({ id: "t1", name: "alpha", displayName: "Alpha" })) };
  const catalog = createServiceCatalog(plugin.services.services.map(service => ({ ...service, extensions: [...service.extensions ?? [], directoryExtension] })));
  const context = new CommandContext({}, undefined, { plugin: { ...plugin, services: catalog } });
  const environment = spyOn(context, "ensureEnvironment").mockResolvedValue(undefined);
  const access = spyOn(tenantAccess, "openTenantDirectoryAccess").mockResolvedValue({
    config: { profileName: "test", kubernetes: { namespace: "ns", namespaceSource: "flag", kubeconfigSource: "test" } },
    executor, kube: { namespace: "ns", kubeconfig: undefined, context: undefined }, databaseIdentity: undefined, directory: { listActive: list, getByName: resolve },
  });
  const prepare = spyOn(dataContext, "prepareDataCommand").mockResolvedValue(undefined);
  try {
    await tenantCommand.run(context, { ...(byName ? { tenantName: "alpha" } : { tenantId: "t1" }), bizTypes: ["bot"] });
    expect(prepare.mock.calls[0]![0]).toMatchObject({ tenantId: "t1", bizTypes: ["bot"] });
    expect(resolve).toHaveBeenCalledTimes(byName ? 1 : 0);
    expect(list).not.toHaveBeenCalled();
  } finally { prepare.mockRestore(); access.mockRestore(); environment.mockRestore(); await context.disposeClients(); }
});

// @case id=tenant-direct-owner,desc=先按归属关系选择扩展,expect=Data 复用根查询且仅在需要时展开关联
for (const mode of ["both", "tenant", "conflict", "missing", "failed", "explicit", "reverse"]) {
  test("collect resolves direct tenant ownership without a directory: " + mode, async () => {
    const calls: string[] = [];
    const component = { name: "fixture", repository: { forge: { name: "test" }, path: "fixture" } };
    const catalog = createServiceCatalog([
      { name: "other", component, workloads: [], extensions: [inspectExtension({
        access: {}, accepts: ["biz_id"], provides: ["record"], expands: ["other_id"],
        inspect: async (_ctx, queries) => {
          calls.push("other");
          return queries.map(({ identity }) => ({ identity, status: "collected", result: {
            resolution: { inputId: identity.value, resolvedAs: "other", identifiers: {} },
            facts: [{ factType: "record", kind: "record", recordKey: identity.value, record: {}, schemaVersion: 1 }],
          } }));
        },
      })] },
      { name: "records", component, workloads: [], extensions: [
        inspectExtension({
          access: {}, accepts: ["biz_id", "child"], provides: ["record"], expands: ["tenant_id", "child"],
          inspect: async (_ctx, queries) => {
            calls.push(queries[0]!.identity.kind);
            return queries.map(({ identity }) => {
              const second = identity.value === "b";
              if (mode === "failed" && second) return { identity, status: "failed", reason: "offline" };
              const owner = identity.kind === "child" || (mode === "conflict" && second) ? "t2" : "t1";
              return { identity, status: "collected", result: {
                resolution: { inputId: identity.value, resolvedAs: identity.kind, identifiers: {} },
                facts: mode === "missing" && second ? [] : [
                  { factType: "relation", kind: "belongs_to_tenant", schemaVersion: 1, from: identity, to: { kind: "tenant_id", value: owner } },
                  { factType: "relation", kind: "child", schemaVersion: 1, from: identity, to: { kind: "child", value: "shared" } },
                ],
              } };
            });
          },
        }),
        { ...bots, run: withSummary({ title: "Bots", fields: [] }, async (_ctx, query: { tenantId?: string; page: number; pageSize: number }) => {
          calls.push("page:" + query.tenantId);
          return { items: [], page: query.page, pageSize: query.pageSize, total: 0 };
        }) },
      ] },
    ]);
    const ctx = new CommandContext({}, undefined, { plugin: { ...plugin, services: catalog } });
    const env = spyOn(ctx, "ensureEnvironment").mockResolvedValue(undefined);
    const target = spyOn(kube, "resolveKubernetesCommandConfig").mockResolvedValue({
      profileName: "default", kubernetes: { namespace: "test", namespaceSource: "prompt", kubeconfigSource: "kubectl-default" },
    });
    const open = spyOn(pluginContext, "openPluginContext").mockResolvedValue({
      signal: ctx.signal, dispose: async () => {},
    } as pluginContext.ManagedPluginContext);
    try {
      const result = await collectCommand.run(ctx, { namespace: "test", since: "1h", bizIds: ["a", "b"],
        kinds: mode === "tenant" || mode === "explicit" ? ["tenant"] : mode === "reverse" ? ["data", "tenant"] : ["tenant", "data"],
        ...(mode === "explicit" ? { tenantId: "manual" } : {}) });
      const manifest = JSON.parse(readFileSync(result.artifacts.find(item => item.command === "collect")!.path, "utf8"));
      if (mode === "explicit") expect(calls).toEqual(["page:manual"]);
      else if (mode === "tenant") expect(calls).toEqual(["biz_id", "page:t1"]);
      else if (mode === "reverse") expect(calls).toEqual(["other", "biz_id", "child", "page:t1"]);
      else if (mode === "both") expect(calls).toEqual(["biz_id", "page:t1", "other", "child"]);
      else {
        expect(calls).toEqual(["biz_id", "other", "child"]);
        expect(result.output?.steps[0]).toHaveProperty("skipped");
        expect(manifest.target.tenant_id).toBeUndefined();
        return;
      }
      expect(manifest.target.tenant_id).toBe(mode === "explicit" ? "manual" : "t1");
    } finally {
      env.mockRestore(); target.mockRestore(); open.mockRestore();
      for (const artifact of ctx.artifacts.list()) rmSync(dirname(artifact.path), { recursive: true, force: true });
      await ctx.disposeClients();
    }
  });
}
