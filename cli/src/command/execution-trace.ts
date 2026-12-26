import { withAccessTracer, type AccessAttributes, type AccessResult, type AccessTracer } from "@compforge/harness-common";
import { Writer } from "flattrace";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useLogger } from "../terminal/log";
import { writeOutput } from "../terminal/output";
import type { SerializeContext } from "./serialization/context";

const active = new AsyncLocalStorage<{ trace: ExecutionTrace; parent?: string; service?: string }>();
const maxSpans = 10_000;

/**
 * @spec The root owns a bounded execution trace. Concurrent children inherit the calling span.
 * @rule Only pass declared names, timings and counts. Arguments, client keys and error text stay out.
 * @link cli/docs/command.md#命令执行追踪
 */
class ExecutionTrace implements AccessTracer {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  private started = 0;
  private omitted = 0;
  private closed = false;

  constructor(private readonly writer: Writer) {}

  startSpan(name: string, attributes: Readonly<AccessAttributes>, parentId?: string): string | undefined {
    if (this.closed) return;
    if (this.started >= maxSpans) { this.omitted++; return; }
    try {
      const id = this.writer.start(name, attributes, parentId ?? active.getStore()?.parent);
      this.started++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (name === "connection.attempt" && useLogger().level >= 3 && process.stderr.isTTY) {
        const label = [active.getStore()?.service, attributes.route].filter(Boolean).join(" · ");
        timer = setTimeout(() => {
          writeOutput(`[doctor] 连接仍在等待 · ${label} · 5s\n`, process.stderr);
        }, 5000);
        timer.unref();
      }
      this.pending.set(id, timer);
      return id;
    } catch { return; }
  }

  endSpan(id: string, result: AccessResult): void {
    const data = { ...result.attributes };
    if (result.errorCode !== undefined) data.errorCode = result.errorCode;
    this.end(id, result.status, data);
  }

  end(id: string, status: string, data: AccessAttributes = {}): void {
    if (!this.pending.has(id)) return;
    clearTimeout(this.pending.get(id));
    this.pending.delete(id);
    try { this.writer.end(id, status, data); }
    catch { /* A trace write must never change the command result. */ }
  }

  close(status: string, output?: SerializeContext): void {
    if (this.closed) return;
    this.closed = true;
    // A disposer or a cancelled provider may still settle after the root's waiting budget.
    for (const id of [...this.pending.keys()].reverse()) this.end(id, "unfinished");
    try {
      this.writer.close(status, { omitted: this.omitted });
      output?.includeFile("execution.jsonl", this.writer.path);
    } catch {
      try { this.writer.detach(); } catch { /* best effort */ }
      useLogger().debug("Doctor execution trace could not be saved");
    }
  }
}

export function finishExecutionTrace(status: string, output?: SerializeContext): void {
  active.getStore()?.trace.close(status, output);
}

export async function withExecutionTrace(command: string, version: string, work: () => Promise<void>, standalone = false): Promise<void> {
  const external = process.env.FLATTRACE_DIR;
  if (process.env.FLATTRACE_LEVEL === "0" || (standalone && !external)) return work();
  let directory: string | undefined;
  let trace: ExecutionTrace | undefined;
  try {
    try {
      if (!external) directory = mkdtempSync(join(tmpdir(), "doctor-execution-"));
      const options = { argv: [], data: { command } };
      const writer = directory
        ? new Writer(join(directory, "execution.jsonl"), "doctor", version, options)
        : Writer.fromEnv("doctor", version, options);
      if (writer) {
        trace = new ExecutionTrace(writer);
        chmodSync(writer.path, 0o600);
      }
    } catch { useLogger().debug("Doctor execution trace could not be opened"); }
    if (!trace) return await work();
    const recorder = trace;
    await active.run({ trace: recorder }, () => withAccessTracer(recorder, work));
  } catch (error) {
    trace?.close("failed");
    throw error;
  } finally {
    trace?.close(process.exitCode === 130 ? "cancelled" : process.exitCode ? "failed" : "ok");
    if (directory) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

export async function traceStep<T>(name: string, attributes: AccessAttributes, work: () => Promise<T>,
  outcome?: (value: T) => string, signal?: AbortSignal): Promise<T> {
  const scope = active.getStore();
  const id = scope?.trace.startSpan(name, attributes);
  if (!scope || !id) return work();
  const service = typeof attributes.service === "string" ? attributes.service : scope.service;
  try {
    const value = await active.run({ trace: scope.trace, parent: id, service }, work);
    scope.trace.end(id, outcome?.(value) ?? "ok");
    return value;
  } catch (error) {
    scope.trace.end(id, signal?.aborted && signal.reason === error ? "cancelled" : "failed");
    throw error;
  }
}

/** A separately bundled SDK owns its own harness-common async context. */
export function withPluginAccess<T>(bind: typeof withAccessTracer | undefined, work: () => T): T {
  const trace = active.getStore()?.trace;
  return trace && bind ? bind(trace, work) : work();
}
