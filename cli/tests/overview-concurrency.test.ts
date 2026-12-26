import { DEFAULT_LOG_CAPTURE_POLICY } from "../src/command/log-policy";
import { expect, test } from "bun:test";
import { CommandContext, CommandStatus, defineCommand } from "../src/command";
import { onCommandDispose } from "../src/command/execution-scope";
import type { CollectInput, CollectOutput } from "../src/collect/composite";
import { collectOverviewSamples } from "../src/overview/collect";
import { overviewCollectConcurrency } from "../src/overview/options";
import { LogCaptureSession } from "@compforge/harness-toolbox/log";

const kinds: CollectInput["kinds"] = ["data", "trace", "log"];
const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

test("one batch uses eight global log slots regardless of item concurrency", async () => {
  for (const concurrency of [2, 5]) {
    const context = new CommandContext({}, { name: "test", configPath: "", value: { readonly: true, log: { concurrency: 8 } } });
    let collecting = 0, peakCollect = 0, logging = 0, peakLog = 0, captures = 0;
    const disposed: string[] = [];
    const command = defineCommand<CollectInput, CollectOutput>({
      name: "test collect",
      prepare: async (_context, input) => input, run: async (ctx, input) => {
        const id = input.bizIds.join("-");
        collecting++; peakCollect = Math.max(peakCollect, collecting);
        ctx.artifacts.add({ command: "log", path: `/tmp/${id}` });
        onCommandDispose(() => { disposed.push(id); collecting--; });
        const session = await ctx.clients.create({ createClient: (_clients, signal) =>
          new LogCaptureSession(ctx.limits.logs, ctx.limits.logBytes, signal) });
        await Promise.all(Array.from({ length: 16 }, (_, i) => session.capture(`${id}-${i}`, {
          maxBytes: DEFAULT_LOG_CAPTURE_POLICY.maxBytesPerCapture, timeoutMs: 5000, onRecord() {},
        }, async () => {
          logging++; captures++; peakLog = Math.max(peakLog, logging);
          await delay();
          logging--;
          return { captureStatus: "complete", bytesRead: 1 };
        })));
        expect(ctx.artifacts.list().map((item) => item.path)).toEqual([`/tmp/${id}`]);
        return { status: CommandStatus.Partial, output: { steps: [] }, artifacts: ctx.artifacts.list() };
      },
    });
    const result = await collectOverviewSamples(context, ["a", "b", "c", "d", "e"], { kinds }, concurrency, command.run);
    await context.disposeClients();
    expect(peakCollect).toBe(1);
    expect(peakLog).toBe(8);
    expect(logging).toBe(0);
    expect(captures).toBe(16);
    expect(disposed).toHaveLength(1);
    expect(result.status).toBe(CommandStatus.Partial);
    expect(result.artifacts.map((item) => item.path)).toEqual(["/tmp/a-b-c-d-e"]);
  }
});

test("cancelling overview drains the batch and preserves its partial evidence", async () => {
  const context = new CommandContext({});
  const started: string[] = [], disposed: string[] = [];
  let ready!: () => void;
  const bothStarted = new Promise<void>((resolve) => { ready = resolve; });
  const command = defineCommand<CollectInput, CollectOutput>({
    name: "test cancellable collect",
    prepare: async (_context, input) => input, run: async (ctx, input) => {
      const id = input.bizIds.join("-");
      started.push(id);
      ctx.artifacts.add({ command: "log", path: `/tmp/partial-${id}` });
      onCommandDispose(() => { disposed.push(id); });
      ready();
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { status: CommandStatus.Cancelled, artifacts: ctx.artifacts.list() };
    },
  });
  const pending = collectOverviewSamples(context, ["a", "b", "c", "d"], { kinds }, 2, command.run);
  await bothStarted;
  context.cancel();
  const result = await pending;
  expect(started).toEqual(["a-b-c-d"]);
  expect(disposed).toEqual(["a-b-c-d"]);
  expect(result.status).toBe(CommandStatus.Cancelled);
  expect(result.artifacts).toHaveLength(1);
});

test("defaults and overrides keep collect and log limits independent", () => {
  expect(new CommandContext({}).limits.logs.concurrency).toBe(4);
  expect(overviewCollectConcurrency()).toBe(2);
  expect(overviewCollectConcurrency(undefined, 3)).toBe(3);
  expect(overviewCollectConcurrency(5, 3)).toBe(5);
  for (const n of [0, -1, 1.5, NaN, Infinity]) expect(() => overviewCollectConcurrency(n)).toThrow("正整数");
});
