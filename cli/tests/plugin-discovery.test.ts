import { allRequestWorkloads } from "@compforge/doctor-plugin";
import { inspectExtension, traceExtension } from "../../packages/plugin/tests/extension-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import { createServiceCatalog, type PluginDefinition } from "@compforge/doctor-plugin";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildPluginArchive } from "../../packages/plugin/scripts/pack";
import examplePackage from "../../plugins/example/package.json" with { type: "json" };
import { installPlugin, listPlugins, selectPlugin } from "../src/plugin";

const roots: string[] = [];
function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "doctor-plugin-discovery-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const injected: PluginDefinition = {
  id: "discovery-test", version: "1.0.0",
  validateConfig: () => { throw new Error("Discovery must not validate runtime configuration"); },
  services: createServiceCatalog([{
    component: { name: "fixture", repository: { forge: { name: "test" }, path: "fixtures/app" } },
    name: "api",
    workloads: [],
    logs: {},
    extensions: [allRequestWorkloads(), traceExtension({
      access: {},
      endpoint: { host: "private-target", port: 80 },
      resolve: async () => { throw new Error("Discovery must not access the target"); },
    }),
    inspectExtension({
      access: {}, accepts: ["message_id"], provides: ["message"],
      resolveTarget: async () => { throw new Error("Discovery must not resolve access credentials"); },
      inspect: async () => { throw new Error("Discovery must not inspect the target"); },
    })]
  }]),
};

describe("Plugin discovery", () => {
  test("no active Plugin produces an empty list", async () => {
    expect(await listPlugins(undefined, temporaryRoot())).toEqual([]);
  });

  test("injected Plugin wins over Host state and only safe declarations are exposed", async () => {
    const root = temporaryRoot();
    writeFileSync(join(root, "active.json"), "invalid host state");
    const result = await listPlugins({ embedded: [injected] }, root);
    expect(result).toEqual([{
      id: "discovery-test", version: "1.0.0", source: "injected", selectedBy: "distribution",
      services: [{
        name: "api", aliases: [], detectors: [], extensions: [{ id: "request-workloads", kind: "request.workloads" }, { id: "trace.resolve", kind: "trace.resolve" }, { id: "inspect", kind: "data.id" }],
        details: {
          workloads: [], dependencies: [], dataSources: [],
          inspect: { accepts: ["message_id"], provides: ["message"], expands: [], limitations: [] },
          access: [
            { owner: "extensions.request-workloads", requirements: { kubernetes: [] } },
            { owner: "extensions.trace.resolve", requirements: { kubernetes: [] } },
            { owner: "extensions.inspect", requirements: { kubernetes: [] } },
          ],
        },
      }],
    }]);
    expect(JSON.stringify(result)).not.toContain("private-target");
  });

  test("Host active Plugin uses the existing verified loader", async () => {
    const root = temporaryRoot();
    const archive = await buildPluginArchive(resolve(import.meta.dir, "../../plugins/example"), join(root, "dist"));
    const installRoot = join(root, "plugins");
    await installPlugin(archive, installRoot);
    const result = await listPlugins(undefined, installRoot);
    expect(result).toMatchObject([{
      id: "example", version: examplePackage.version, source: "installed",
      services: [
        { name: "example-api", detectors: [] },
        { name: "example-worker", detectors: [] },
      ],
    }]);
  });

  test("two CLI invocations independently select their profile's catalog", async () => {
    const root = temporaryRoot();
    const installRoot = join(root, "plugins");
    await installPlugin(await buildPluginArchive(resolve(import.meta.dir, "../../plugins/example"), join(root, "dist")), installRoot);
    const config = join(root, "config.yaml");
    writeFileSync(config, "profiles:\n  primary: {}\n  secondary: {plugin: example}\n  missing: {plugin: absent}\n");
    const run = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, "run", resolve(import.meta.dir, "fixtures/plugin-cli.ts"), ...args], {
        cwd: root, env: { ...process.env, DOCTOR_CONFIG: config, DOCTOR_HOME: root, DOCTOR_PROFILE: "" }, stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, stdout, stderr };
    };
    const [primary, secondary, knowledge, missing] = await Promise.all([
      run("plugin", "--profile", "primary", "-f", "json"), run("plugin", "--profile", "secondary", "-f", "json"),
      run("knowledge", "lookup", "errors", "QUEUE_BUSY", "--profile", "secondary", "-f", "json"),
      run("data", "unknown", "--profile", "missing"),
    ]);
    expect(JSON.parse(primary.stdout).plugins[0]).toMatchObject({ id: "test", selectedBy: "distribution" });
    expect(JSON.parse(secondary.stdout).plugins[0]).toMatchObject({ id: "example", selectedBy: "profile" });
    expect(JSON.parse(knowledge.stdout).entries[0].entry.id).toBe("QUEUE_BUSY");
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("Plugin 'absent' is unavailable");
    expect((await selectPlugin(undefined, undefined, installRoot))?.selectedBy).toBe("only");
    mkdirSync(join(installRoot, "another", "1.0.0"), { recursive: true });
    writeFileSync(join(installRoot, "another", "1.0.0", "plugin.json"), "{}");
    await expect(selectPlugin(undefined, undefined, installRoot)).rejects.toThrow("Set profile.plugin");
  });
  test("broken active state is an error rather than an empty catalog", async () => {
    const root = temporaryRoot();
    writeFileSync(join(root, "active.json"), JSON.stringify({ schemaVersion: 1, ref: "missing@1.0.0" }));
    await expect(listPlugins(undefined, root)).rejects.toThrow();
  });
});

describe("doctor plugin CLI", () => {
  function run(...args: string[]) {
    const root = temporaryRoot();
    writeFileSync(join(root, "config.yaml"), "profiles: {local: {readonly: true}}");
    writeFileSync(join(root, "kubectl"), '#!/bin/sh\ntouch "$DOCTOR_HOME/kubectl-called"\nexit 99\n', { mode: 0o755 });
    const result = Bun.spawnSync({
      cmd: [process.execPath, "run", resolve(import.meta.dir, "fixtures/plugin-cli.ts"), ...args],
      cwd: root, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, DOCTOR_HOME: root, DOCTOR_CONFIG: join(root, "config.yaml"), PATH: `${root}:${process.env.PATH}` },
    });
    expect(existsSync(join(root, "kubectl-called"))).toBe(false);
    return result;
  }

  test("bare plugin displays the injected Plugin and Services", () => {
    const result = run("plugin");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("test@0.0.1 (injected)");
    expect(result.stdout.toString()).toContain("test-store");
    expect(result.stdout.toString()).toContain("aliases: store");
    expect(result.stdout.toString()).toContain("说明：Task processing product");
    expect(result.stdout.toString()).not.toContain("A Task owns Attempts.");
    expect(result.stdout.toString()).not.toContain("Submit → queue → execute → persist");
  });

  test("JSON is directly consumable without profile or target preparation", () => {
    const result = run("plugin", "--format", "json");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      plugins: [{
        id: "test", version: "0.0.1", source: "injected", selectedBy: "distribution",
        description: "Task processing product",
        services: [{
          name: "test-store", aliases: ["store"], upstream: ["test-api"],
        }],
      }]
    });
    expect(result.stderr.toString()).toBe("");
  });

  test("invalid format is rejected", () => {
    const result = run("plugin", "--format", "xml");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Allowed choices are text, json, summary");
  });

  test("service filter renders offline identity and capabilities", () => {
    const result = run("plugin", "--service", "test-store");
    expect(result.exitCode).toBe(0);
    for (const product of ["Task processing product", "A Task owns Attempts.", "Submit → queue → execute → persist"]) {
      expect(result.stdout.toString()).not.toContain(product);
    }
    expect(result.stdout.toString()).toContain("Service: test-store");
    expect(result.stdout.toString()).not.toContain("A Cache stores task results.");
    expect(result.stdout.toString()).toContain("Upstream：test-api");
    expect(result.stdout.toString()).toContain("cache (redis/redis)");
    expect(result.stdout.toString()).toContain("尚未检查目标环境");
  });

  test("summary shows Product identity and a Service index without extension details", () => {
    const result = run("plugin", "-f", "summary");
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).toContain("test@0.0.1");
    expect(output).toContain("说明：Task processing product");
    expect(output).not.toContain("A Task owns Attempts.");
    expect(output).not.toContain("Submit → queue → execute → persist");
    expect(output).toContain("test-store (aliases: store)");
    expect(output).not.toContain("extensions:");
    expect(output).not.toContain("(injected)");
    expect(output).not.toContain("A Cache stores task results.");
    expect(result.stderr.toString()).toBe("");
  });

  test("Service summary accepts aliases and only renders identity and upstream", () => {
    const result = run("plugin", "--service", "store", "--format", "summary");
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).toContain("Service: test-store");
    for (const product of ["Task processing product", "A Task owns Attempts.", "Submit → queue → execute → persist"]) {
      expect(output).not.toContain(product);
    }
    expect(output).toContain("Aliases：store");
    expect(output).not.toContain("A Cache stores task results.");
    expect(output).toContain("Upstream：test-api");
    for (const internal of ["Extensions", "Cases", "Detectors", "EnvironmentProbes", "DataSources", "Workloads", "访问需求", "data.id", "redis/redis"]) {
      expect(output).not.toContain(internal);
    }
    expect(result.stderr.toString()).toBe("");
  });

  test("service filter keeps JSON directly consumable", () => {
    const result = run("plugin", "--service", "store", "-f", "json");
    expect(result.exitCode).toBe(0);
    const plugin = JSON.parse(result.stdout.toString()).plugins[0];
    expect(Object.keys(plugin).sort()).toEqual(["id", "selectedBy", "services", "source", "version"]);
    const services = plugin.services;
    expect(services).toHaveLength(1);
    expect(services[0].name).toBe("test-store");
    expect(services[0].aliases).toEqual(["store"]);
    expect(services[0]).not.toHaveProperty("knowledge");
    expect(services[0].upstream).toEqual(["test-api"]);
    expect(services[0].details.dataSources).toEqual([{ id: "cache", kind: "redis", backend: "redis" }]);
  });

  test("unknown Service fails without returning a misleading empty catalog", () => {
    const result = run("plugin", "--service", "missing", "-f", "json");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Unknown Service 'missing'");
    expect(result.stdout.toString()).not.toContain('"plugins"');
  });

  test("install and uninstall remain subcommands", () => {
    for (const name of ["install", "uninstall"]) {
      const result = run("plugin", name, "--help");
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain(`Usage: doctor plugin ${name}`);
    }
  });
});
