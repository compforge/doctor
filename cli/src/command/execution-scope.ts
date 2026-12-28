import { traceStep } from "./execution-trace";
import { CLEANUP_TIMEOUT_MS, disposeWithinBudget } from "./deadline";
import { executionDiagnostic, type ExecutionDiagnostic } from "./diagnostic";
import { CommandAbortError, recordCommandError } from "./result";
import type { ClientManager } from "@compforge/harness-common";
import { AsyncLocalStorage } from "node:async_hooks";

import { emptyEvidence, withEvidence } from "./state";
import type { CommandContext } from "./context";

interface ExecutionScope {
  owner?: CommandContext;
  signal: AbortSignal;
  diagnostics: ExecutionDiagnostic[];
  clients?: Pick<ClientManager, "get" | "create">;
  disposers: Set<() => void | Promise<void>>;
}

const execution = new AsyncLocalStorage<ExecutionScope>();

/** Host adapters inherit cancellation without exposing the Core context to Plugin code. */
export function currentCommandSignal(clients?: ExecutionScope["clients"]): AbortSignal | undefined {
  const scope = execution.getStore();
  return clients && scope?.clients !== clients ? undefined : scope?.signal;
}

/** Run inherits the invocation's diagnostics, clients and cleanup registrations. */
export function withRunSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return execution.run({ ...execution.getStore()!, signal }, run);
}

export function currentCommandContext() { return execution.getStore()?.owner; }

export function currentCommandClients(): Pick<ClientManager, "get" | "create"> | undefined {
  return execution.getStore()?.clients;
}

export function onCommandDispose(dispose: () => void | Promise<void>): () => void {
  const scope = execution.getStore();
  scope?.disposers.add(dispose);
  return () => { scope?.disposers.delete(dispose); };
}

/** Record caught failures in the current invocation, including failures that degrade coverage. */
export function recordExecutionFailure(error: unknown, context: Parameters<typeof executionDiagnostic>[1]): void {
  execution.getStore()?.diagnostics.push(executionDiagnostic(error, context));
}

export function recordExecutionDiagnostics(diagnostics: readonly ExecutionDiagnostic[]): void {
  execution.getStore()?.diagnostics.push(...diagnostics);
}

export async function inCommandScope<T>(signal: AbortSignal, work: () => Promise<T>, clients?: Pick<ClientManager, "get" | "create">,
  options: { owner?: CommandContext; command?: string; diagnostics?: ExecutionDiagnostic[]; cleanupTimeoutMs?: number } = {}): Promise<T> {
  const scope: ExecutionScope = { owner: options.owner, signal, clients, diagnostics: options.diagnostics ?? [], disposers: new Set() };
  return execution.run(scope, async () => {
    let failed = false;
    let failure: unknown;
    try { return await (scope.owner ? withEvidence(scope.owner, emptyEvidence, work) : work()); }
    catch (error) {
      if (options.command) recordCommandError(error, options.command);
      failed = true;
      failure = error;
      throw error;
    }
    finally {
      const errors: unknown[] = [];
      const deadline = Date.now() + (options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS);
      // Invocation-owned temporary resources are released in reverse acquisition order.
      for (const dispose of [...scope.disposers].reverse()) {
        const startedAt = Date.now();
        try { await traceStep("command.cleanup", {}, () => disposeWithinBudget(dispose, deadline - Date.now())); }
        catch (error) {
          if (options.command) recordCommandError(error, options.command);
          recordExecutionFailure(error, { phase: "cleanup", target: "invocation resources", startedAt });
          errors.push(error);
        }
      }
      // Keep an explicit abort visible at the command boundary. Cleanup errors are recorded above.
      if (errors.length && !(failure instanceof CommandAbortError)) throw new AggregateError(failed ? [failure, ...errors] : errors, "Command resource cleanup failed");
    }
  });
}
