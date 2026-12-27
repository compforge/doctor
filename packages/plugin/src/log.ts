import type { LogClient } from "@compforge/harness-common";
import type { Identity } from "./capability";
import type { PluginDataSource } from "./context";
import type { CapabilityAccess } from "./kubernetes";
import type { ServiceInspectResult } from "./service";

/** Only this public instance identifier is persisted. Backend fields remain private to the client. */
export interface ServiceLogTarget {
  readonly id: string;
  /** Confirmed inapplicable targets need no network read. Missing evidence is an error instead. */
  readonly skipReason?: string;
}

export interface ServiceLogQuery {
  readonly identity: Identity;
  readonly facts: ServiceInspectResult["facts"];
  readonly sinceTime?: string;
  readonly untilTime?: string;
  readonly signal: AbortSignal;
}

export interface ServiceLogClient<T extends ServiceLogTarget = ServiceLogTarget> extends LogClient<T> {
  /** Return only exact instances owned by the supplied identity. Never enumerate unrelated targets. */
  resolveTargets(query: ServiceLogQuery): Promise<readonly T[]>;
}

/**
 * @spec Catalog registration is offline. Core resolves each evidenced identity and drives bounded capture.
 * @rule Target IDs identify immutable instances within a source. They must be safe to publish in evidence.
 * @see {@link ../../../cli/docs/commands/log.md}
 */
export interface ServiceLogDataSource<T extends ServiceLogTarget = ServiceLogTarget> extends PluginDataSource<ServiceLogClient<T>> {
  readonly kind: "log";
  readonly id: string;
  readonly identityKind: string;
  readonly description?: string;
  readonly access: CapabilityAccess;
}

export function isLogDataSource(value: unknown): value is ServiceLogDataSource {
  return !!value && typeof value === "object" && "kind" in value && value.kind === "log";
}

/** A single proven owner for a selected Service source. Evidence must be safe to archive. */
export interface LogOwnerEvidence {
  readonly service: string;
  readonly identity: Identity;
  readonly facts: ServiceInspectResult["facts"];
}

export interface LogCorrelation {
  readonly traceIds?: readonly string[];
  readonly owners?: readonly LogOwnerEvidence[];
  readonly gaps?: readonly string[];
}

/** @spec Read only the current request window. Do not infer ownership from a shared workload alone. */
export type ServiceLogCorrelator = (input: {
  readonly bizId: string;
  readonly records: AsyncIterable<{ pod: string; container: string; message: string }>;
}) => Promise<LogCorrelation>;
