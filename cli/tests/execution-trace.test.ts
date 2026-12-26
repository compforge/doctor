import { runCollectInspect } from "../src/collect/inspect";
import { inspectCommand } from "../src/collect/inspect/command";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/app/command";
import { CommandStatus, defineCommand, type Command, type CommandInput } from "../src/command";
import { runInspects } from "../src/collect/inspect-engine";
import { runProbes } from "../src/collect/probe-engine";
import { createHostPluginContext } from "../src/plugin/context";
import { invokeOperation } from "../src/plugin/operation";
import { logPlugin, logService } from "./log-fixture";
import type { Manifest } from "../src/command/manifest";

interface RecordLine {
  event: string;
  span: string;
  parent: string;
  state: "start" | "end";
  outcome?: string;
  data: Record<string, unknown>;
}

async function execute<Input extends CommandInput, Output>(command: Command<Input, Output>, input: Input) {
  const dir = mkdtempSync(join(tmpdir(), "doctor-command-trace-"));
  const output = join(dir, "result");
  const previousCode = process.exitCode;
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runCommand(command, { format: "manifest", config: "", output }, input, { logLevel: "error" });
    const manifest = JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join("")) as Manifest;
    const trace = manifest.files.executionTrace!;
    expect(trace.path).toBe("execution.jsonl");
    const file = join(output, trace.path);
    const contents = readFileSync(file, "utf8");
    expect(trace.bytes).toBe(Buffer.byteLength(contents));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(contents).not.toContain("private-fixture");
    const rows: RecordLine[] = contents.trim().split("\n").map(line => JSON.parse(line));
    const starts = rows.filter(row => row.state === "start");
    const ends = rows.filter(row => row.state === "end");
    expect(ends.map(row => row.span).sort()).toEqual(starts.map(row => row.span).sort());
    expect(ends.at(-1)?.event).toBe("run");
    return { starts, ends, code: process.exitCode };
  } finally {
    process.exitCode = previousCode;
    stdout.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("root manifest connects parallel command invocations to their own client acquisitions and cleanup", async () => {
  const child = defineCommand<{ yes?: boolean; name: string }, void>({
    name: "doctor child",
    prepare: async (_, input) => input,
    run: async (context, input) => {
      const plugin = createHostPluginContext({ service: logService(input.name), capability: { access: {} }, clients: context.clients });
      await runInspects([{
        id: "inspect-source",
        run: async () => {
          await invokeOperation({
            access: {},
            run: async ctx => {
              await ctx.clients.get({ clientKey: "private-fixture", createClient: () => ({
                initialize: async () => {}, dispose: async () => {},
              }) });
              return { data: {}, summary: { title: "private-fixture", fields: [] } };
            },
          }, plugin, {});
          return {};
        },
      }], undefined);
      return { status: CommandStatus.Ok, output: undefined, artifacts: [] };
    },
  });
  const root = defineCommand({
    name: "doctor parent",
    prepare: async () => ({}),
    run: async context => {
      const results = await Promise.all(["alpha", "beta"].map(name => child.run(context, { name })));
      if (results.some(result => result.status !== CommandStatus.Ok)) throw new Error("child failed");
      return { status: CommandStatus.Partial, output: undefined, artifacts: [] };
    },
  });
  const { starts, ends, code } = await execute(root, {});
  expect(code).toBe(0);
  expect(ends.at(-1)?.outcome).toBe("partial");
  const byId = new Map(starts.map(row => [row.span, row]));
  const invocations = starts.filter(row => row.event === "plugin.invoke");
  expect(invocations.map(row => row.data.service).sort()).toEqual(["alpha", "beta"]);
  const parents = invocations.map(row => byId.get(row.parent)!);
  expect(parents.every(row => row.event === "collect.inspect")).toBe(true);
  expect(new Set(parents.map(row => row.parent)).size).toBe(2);
  expect(starts.filter(row => row.event === "client.dispose")).toHaveLength(2);
  expect(starts.some(row => row.event === "command.cleanup")).toBe(true);
  expect(starts.some(row => row.event === "command.serialize")).toBe(true);
});

test("late acquisition in an independently bundled SDK still reports its transport under the service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doctor-sdk-trace-"));
  try {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "../../packages/plugin/src/datasource-clients.ts")],
      outdir: dir, target: "bun", format: "esm",
    });
    expect(build.success).toBe(true);
    const sdk: typeof import("@compforge/doctor-plugin") = await import(build.outputs[0]!.path);
    const source = sdk.s3DataSource("private-fixture", async () => ({
      endpoint: "http://127.0.0.1:9000", region: "test", bucket: "private-fixture",
      credentials: { accessKeyId: "private-fixture", secretAccessKey: "private-fixture" },
    }));
    const command = defineCommand({
      name: "doctor fixture",
      prepare: async () => ({}),
      run: async context => {
        const plugin = createHostPluginContext({ service: logService(), capability: { access: {} }, clients: context.clients });
        await plugin.clients.get(source);
        await plugin.clients.get(source);
        return { status: CommandStatus.Ok, output: undefined, artifacts: [] };
      },
    });
    const { starts, code } = await execute(command, {});
    expect(code).toBe(0);
    const attempts = starts.filter(row => row.event === "connection.attempt");
    expect(attempts).toHaveLength(1);
    const acquire = starts.find(row => row.span === attempts[0]!.parent)!;
    expect(acquire.event).toBe("transport.acquire");
    expect(starts.find(row => row.span === acquire.parent)?.data.service).toBe("api");
    expect(starts.some(row => row.event === "client.reuse")).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cancelled commands retain failed probe timing without copying error messages", async () => {
  const command = defineCommand({
    name: "doctor fixture",
    prepare: async () => ({}),
    run: async () => {
      await runProbes([{
        id: "probe-source", evaluate: () => ({ runnable: true }),
        run: async () => { throw new Error("private-fixture"); }, onFailed() {},
      }], undefined, {}, {});
      return { status: CommandStatus.Cancelled, artifacts: [] };
    },
  });
  const { ends, code } = await execute(command, {});
  expect(code).toBe(130);
  expect(ends.find(row => row.event === "collect.probe")?.outcome).toBe("failed");
  expect(ends.at(-1)?.outcome).toBe("cancelled");
});

test("Inspect traces its choices and permission preflight before reading workload evidence", async () => {
  const plugin = logPlugin(logService("sample"));
  const command = defineCommand({
    name: "doctor inspect",
    serialize: inspectCommand.serialize,
    prepare: async () => ({}),
    run: (context) => runCollectInspect({ namespace: "demo", services: ["sample"],
      deploymentConfig: false, dependencies: false }, plugin, context, {
      exec: async () => { throw new Error("Unexpected fixture exec"); },
      run: async args => ({ command: args, ok: true, exitCode: 0, timedOut: false, durationMs: 1, stderr: "",
        stdout: args[0] === "auth" ? "yes" : args[0] === "config"
          ? "test\nhttps://example.invalid" : '{"kind":"List","items":[]}' }),
    }),
  });
  const { starts, code } = await execute(command, {});
  expect(code).toBe(0);
  const choices = starts.filter(row => row.event === "inspect.selection");
  expect(choices.map(row => row.data.selection)).toEqual(["services", "deployment-config", "dependencies"]);
  const preflight = starts.find(row => row.event === "kubernetes.access");
  expect(preflight?.data.command).toBe("doctor inspect");
  expect(preflight?.parent).toBe(choices[0]?.parent);
});
