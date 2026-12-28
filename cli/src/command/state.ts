import { AsyncLocalStorage } from "node:async_hooks";
import type { CommandDecision, CommandScope, CommandState, Evidence, StateKey } from "@compforge/doctor-plugin";
import type { CommandContext } from "./context";

export function defineStateKey<T>(name: string): StateKey<T> {
  return Object.freeze({ name }) as StateKey<T>;
}

export function defineCommandDecision<T>(name: string): CommandDecision<T> {
  return Object.freeze({ name }) as CommandDecision<T>;
}

/** Copy plain data on publication. Live handles (including pending queries) stay behind private Core keys. */
export function immutableIntermediate<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return Object.freeze(value.map(immutableIntermediate)) as T;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, immutableIntermediate(v)]))) as T;
}

type RecordsByKey = Map<object, Map<string, unknown[]>>;
const writers = new WeakMap<CommandState, RecordsByKey>();

export function createCommandState(): CommandState {
  const records: RecordsByKey = new Map();
  const values = (key: object, scope: CommandScope) => records.get(key)?.get(JSON.stringify(scope)) ?? [];
  const view = Object.freeze({
    list: <T>(key: StateKey<T>, scope: CommandScope) => Object.freeze([...values(key, scope)]) as readonly T[],
    latest: <T>(key: StateKey<T>, scope: CommandScope) => values(key, scope).at(-1) as T | undefined,
  });
  writers.set(view, records);
  return view;
}

/** Core execution adapters own publication. Consumers receive only the read methods. */
export function appendState<T>(command: Pick<CommandContext, "state">, type: StateKey<T>, scope: CommandScope, value: T): void {
  const records = writers.get(command.state)!;
  const scoped = records.get(type) ?? new Map<string, unknown[]>();
  const key = JSON.stringify(scope);
  const entries = scoped.get(key) ?? [];
  entries.push(immutableIntermediate(value));
  scoped.set(key, entries);
  records.set(type, scoped);
}

export const emptyEvidence: Evidence = Object.freeze({ facts: Object.freeze([]), observations: Object.freeze([]) });
const snapshots = new AsyncLocalStorage<{ owner: CommandContext; evidence: Evidence }>();

/** @why Parallel children share a root command but must never observe a sibling request. */
export function withEvidence<T>(owner: CommandContext, evidence: Evidence, run: () => T): T {
  return snapshots.run({ owner, evidence }, run);
}

export function currentEvidence(owner: CommandContext): Evidence {
  const snapshot = snapshots.getStore();
  return snapshot?.owner === owner ? snapshot.evidence : emptyEvidence;
}
