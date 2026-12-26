import { testPlugin } from "./fixtures/test-plugin";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as execution from "../src/app/command";
import { createDoctorProgram } from "../src/app/main";
import { withoutShadowedDefaults } from "../src/app/option-sources";
import { prepareCommand } from "../src/app/prepare";
import { resolveCollectKubeconfig } from "../src/infra/k8s/context";
import { DOCTOR_CLI_VERSION } from "../src/app/version";
import { extractDistributionArgument, loadDistributionManifest } from "../src/app/distribution";

const roots: string[] = [];
function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "doctor-distribution-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runDistribution(root: string, args: string[]) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "run", resolve(import.meta.dir, "fixtures/distribution-cli.ts"), ...args],
    cwd: root,
    env: {
      ...process.env, PATH: `${root}:${process.env.PATH}`, DOCTOR_HOME: root,
      DOCTOR_CONFIG: join(root, "invalid-config.yaml"), NO_COLOR: "1",
      DOCTOR_TEST_KUBECTL_LOG: join(root, "kubectl.log"),
    },
    stdout: "pipe", stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

describe("Doctor distributions", () => {
  test("Chat forwards only explicit Doctor options to the shell", async () => {
    const run = spyOn(execution, "runCommand").mockResolvedValue(undefined);
    try {
      const program = createDoctorProgram({ optionDefaults: { namespace: "fallback", yes: true } });
      await program.parseAsync(["--config", "./test.yaml", "--profile", "dev", "chat", "--no-session",
        "--kubeconfig", "./kube", "--context", "one", "-y"], { from: "user" });
      expect(run.mock.calls[0]![2]).toMatchObject({
        doctorArgs: ["--config", resolve("test.yaml"), "--profile", "dev", "--kubeconfig", resolve("kube"), "--context", "one"],
      });
      const profile = { readonly: true, namespace: "configured" };
      expect(withoutShadowedDefaults(run.mock.calls[0]![2], profile)).not.toHaveProperty("namespace");
      await createDoctorProgram().parseAsync(["chat", "-p", "dev", "-n", "explicit"], { from: "user" });
      expect(withoutShadowedDefaults(run.mock.calls[1]![2], profile)).toMatchObject({
        namespace: "explicit", doctorArgs: ["--profile", "dev", "--namespace", "explicit"],
      });
    } finally { run.mockRestore(); }
  });

  test("loads a JSON presentation and resolves the embedded exact Plugin", () => {
    const root = temporaryRoot();
    const file = join(root, "distribution.json");
    writeFileSync(file, JSON.stringify({
      name: "fieldctl", version: "3.2.1", plugins: ["sample@1.0.0"],
      commands: "plugin,inspect", commandDefaults: { inspect: { format: "manifest" } },
    }));
    expect(loadDistributionManifest(file).plugins).toEqual(["sample@1.0.0"]);
    expect(runDistribution(root, ["--distribution", file, "--version"])).toBe("fieldctl 3.2.1\n");
    expect(runDistribution(root, ["--distribution", file, "version"]))
      .toStartWith(`fieldctl 3.2.1\ndoctor ${DOCTOR_CLI_VERSION}\nplugin sample@1.0.0\n`);
    const help = runDistribution(root, ["--distribution", file, "--help"]);
    expect(help).toContain("Usage: fieldctl");
    expect(help).not.toMatch(/^  chat /m);
  });

  test("uses declaration order, with independent profile and runtime manifest overrides", () => {
    const root = temporaryRoot();
    const config = join(root, "profiles.yaml");
    writeFileSync(config, "profiles:\n  primary: {}\n  another: { plugin: alpha }\n");
    const catalog = (profile: string, ...args: string[]) => JSON.parse(runDistribution(root,
      [...args, "--config", config, "--profile", profile, "plugin", "-f", "json"])).plugins[0];

    expect(catalog("primary")).toMatchObject({ id: "sample", selectedBy: "distribution" });
    expect(catalog("another")).toMatchObject({ id: "alpha", selectedBy: "profile", source: "injected" });
    const file = join(root, "reordered.json");
    writeFileSync(file, JSON.stringify({ plugins: ["alpha@0.0.1", "sample@1.0.0"] }));
    expect(catalog("primary", "--distribution", file)).toMatchObject({ id: "alpha", selectedBy: "distribution" });
    expect(runDistribution(root, ["--config", config, "--profile", "another", "knowledge", "-s", "test-store"]))
      .toContain("test-store");
  });

  test("rejects duplicate product IDs in embedded code and JSON references", () => {
    expect(() => createDoctorProgram({ plugins: [testPlugin, { ...testPlugin, version: "2.0.0" }] }))
      .toThrow("duplicate Plugin ID");
    const file = join(temporaryRoot(), "duplicate.json");
    writeFileSync(file, JSON.stringify({ plugins: ["sample@1.0.0", "sample@2.0.0"] }));
    expect(() => loadDistributionManifest(file)).toThrow("duplicate Plugin ID");
  });

  test("rejects malformed runtime JSON and duplicated selectors", () => {
    const root = temporaryRoot();
    const file = join(root, "invalid.json");
    writeFileSync(file, JSON.stringify({ name: "fieldctl", plugin: "sample@1.0.0" }));
    expect(() => loadDistributionManifest(file)).toThrow("unknown field 'plugin'");
    expect(() => extractDistributionArgument(["bun", "doctor", "--distribution", file, "--distribution", file]))
      .toThrow("only once");
  });

  test("JSON Help and release version do not require an installed Plugin", () => {
    const root = temporaryRoot();
    const file = join(root, "distribution.json");
    writeFileSync(file, JSON.stringify({ name: "fieldctl", plugins: ["absent@1.0.0"] }));
    expect(runDistribution(root, ["--distribution", file, "--version"]))
      .toBe(`fieldctl ${DOCTOR_CLI_VERSION}\n`);
    expect(runDistribution(root, ["--distribution", file, "--help"])).toContain("Usage: fieldctl");
  });
  test("retains the upstream identity by default", () => {
    const help = createDoctorProgram().helpInformation();
    expect(help).toContain("Usage: doctor [options] [command]");
    expect(help).toContain("排查路径：");
    expect(help).toContain("使用提示：");
  });

  test("customizes root and nested Help without changing Plugin identity", () => {
    const program = createDoctorProgram({ name: "samplectl", description: "Sample diagnostics", commands: "inspect,plugin" });
    const help = program.helpInformation();
    expect(help).toContain("Usage: samplectl [options] [command]");
    expect(program.description()).toBe("Sample diagnostics");
    expect(help).toContain("Sample diagnostics");
    expect(help).not.toContain("排查路径：");
    expect(help).not.toContain("使用提示：");
    expect(help).not.toMatch(/^  chat /m);
    for (const command of program.commands) {
      expect(command.helpInformation()).toContain(`Usage: samplectl ${command.name()}`);
      expect(command.helpInformation()).toContain("Global Options:");
      expect(command.helpInformation()).toContain("--kubeconfig <path>");
      expect(command.helpInformation()).toContain("--context <name>");
    }
    const plugin = program.commands.find(command => command.name() === "plugin")!;
    expect(plugin.commands[0]!.helpInformation()).toContain("Usage: samplectl plugin install");
  });

  for (const args of [[], ["-h"], ["help"], ["inspect", "--help"], ["plugin", "install", "--help"]]) {
    test(`Help stays offline: ${args.join(" ") || "bare CLI"}`, () => {
      const root = temporaryRoot();
      writeFileSync(join(root, "invalid-config.yaml"), "profiles: [broken");
      writeFileSync(join(root, "kubectl"), '#!/bin/sh\necho unexpected >> "$DOCTOR_TEST_KUBECTL_LOG"\nexit 99\n', { mode: 0o755 });
      const help = runDistribution(root, args);
      expect(help).toContain("Usage: samplectl");
      expect(help).toContain("--kubeconfig <path>");
      expect(existsSync(join(root, "kubectl.log"))).toBe(false);
    });
  }

  test("Plugin discovery reads the local profile without accessing the explicit target", () => {
    const root = temporaryRoot();
    writeFileSync(join(root, "invalid-config.yaml"), "profiles: { staging: { plugin: alpha } }");
    writeFileSync(join(root, "kubectl"), '#!/bin/sh\necho unexpected >> "$DOCTOR_TEST_KUBECTL_LOG"\nexit 99\n', { mode: 0o755 });
    const catalog = JSON.parse(runDistribution(root, ["--kubeconfig", "/missing/config", "plugin", "-f", "json"]));
    expect(catalog.plugins).toMatchObject([{ id: "alpha", version: "0.0.1", source: "injected", selectedBy: "profile" }]);
    expect(existsSync(join(root, "kubectl.log"))).toBe(false);
  });
});

describe("global Kubernetes options", () => {
  for (const name of ["inspect", "data", "trace", "log", "tenant", "collect", "overview", "health", "image", "debug", "install", "resize", "mem", "cpu", "case", "net", "store", "db", "mcp", "eval", "perf"]) {
    for (const position of ["before", "after"] as const) {
      test(`${name} forwards target options ${position} the command`, async () => {
        const run = spyOn(execution, "runCommand").mockResolvedValue(undefined);
        try {
          const program = createDoctorProgram(name === "case" ? { plugins: [testPlugin] } : {});
          const target = ["--kubeconfig", "/explicit/config", "--context", "test-context"];
          const command = name === "collect" ? [name, "--include", "inspect"]
            : name === "case" ? [name, "--send", "--caseset", "test_http", "--cases", "ping", "--base-url", "http://127.0.0.1:8000"]
            : [name];
          await program.parseAsync(position === "before" ? [...target, ...command] : [...command, ...target], { from: "user" });
          expect(run).toHaveBeenCalledTimes(1);
          const [, options, input] = run.mock.calls[0]!;
          expect(options).toMatchObject({ kubeconfig: "/explicit/config", context: "test-context" });
          expect(input).not.toHaveProperty("kubeconfig");
          expect(input).not.toHaveProperty("context");
          expect(input).not.toHaveProperty("debug");
        } finally { run.mockRestore(); }
      });
    }
  }

  test("explicit target wins over the profile through command preparation", () => {
    const root = temporaryRoot();
    const config = join(root, "config.yaml");
    const selected = join(root, "explicit-config");
    writeFileSync(selected, "apiVersion: v1\n");
    writeFileSync(config, "default_profile: test\nprofiles:\n  test:\n    readonly: true\n    kube:\n      kubeconfig_path: /missing/profile-config\n");
    const context = prepareCommand({ config, kubeconfig: selected, context: "chosen" }, false);
    expect(resolveCollectKubeconfig(context.options.environment ?? {}, context.profile))
      .toEqual({ kubeconfig: selected, source: "flag" });
    expect(context.options.environment?.context).toBe("chosen");
  });

  test("repeated target flags use the last occurrence across the command boundary", async () => {
    const program = createDoctorProgram();
    const inspect = program.commands.find(command => command.name() === "inspect")!;
    inspect.action((_opts, command) => {
      expect(command.optsWithGlobals()).toMatchObject({ kubeconfig: "/last", context: "last" });
    });
    await program.parseAsync(["--kubeconfig", "/first", "--context", "first", "inspect", "--kubeconfig", "/last", "--context", "last"], { from: "user" });
  });

});

describe("offline distribution versions", () => {
  for (const args of [["-V"], ["--version"], ["version"], ["inspect", "--version"], ["--version", "inspect"]]) {
    for (const target of [[], ["--kubeconfig", "/missing/config", "--context", "chosen"]]) {
      test(`${[...args, ...target].join(" ")} never accesses a target`, () => {
        const root = temporaryRoot();
        writeFileSync(join(root, "invalid-config.yaml"), args[0] === "version" ? "profiles: { staging: { plugin: alpha } }" : "profiles: [broken");
        writeFileSync(join(root, "kubectl"), '#!/bin/sh\necho unexpected >> "$DOCTOR_TEST_KUBECTL_LOG"\nexit 99\n', { mode: 0o755 });
        const output = runDistribution(root, [...args, ...target]);
        if (args[0] === "version") {
          expect(output).toStartWith(`samplectl 2.3.4\ndoctor ${DOCTOR_CLI_VERSION}\nplugin alpha@0.0.1\n`);
          expect(output).toContain(`os ${process.platform} `);
          expect(output).not.toContain("kubernetes");
        } else {
          expect(output).toBe("samplectl 2.3.4\n");
        }
        expect(existsSync(join(root, "kubectl.log"))).toBe(false);
      });
    }
  }
});
