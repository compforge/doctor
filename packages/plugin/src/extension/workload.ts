import type { Extension, RegisteredExtension } from "./index";
import { validateObservationDefinition, type ObservationDefinition, type ObservationValue } from "../observation";
import type { PluginContext } from "../context";
import type { ValueFact } from "../capability";
import type { Value } from "@compforge/harness-common";
import type { ServiceWorkloadInput } from "../service";

import { validateProbeResult as validateWorkloadProbeResult, type ProbeResult } from "./probe-result";

export const WORKLOAD_PROBE_KIND = "workload.probe";

/** The Command schedules one invocation per discovered workload instance. */
export interface WorkloadProbeExtension<Definition extends ObservationDefinition = ObservationDefinition>
  extends Extension<ServiceWorkloadInput, WorkloadProbeResult<ObservationValue<Definition>>> {
  readonly kind: typeof WORKLOAD_PROBE_KIND;
  readonly workload: string;
  readonly produces: Definition;
}

export { validateProbeResult as validateWorkloadProbeResult } from "./probe-result";
export type WorkloadProbeResult<T extends Value = Value> = ProbeResult<T>;

/** Infer the acquired Value from its declaration and retain partial data in the result. */
export function defineWorkloadProbeExtension<T extends Value>(
  extension: Omit<WorkloadProbeExtension<ObservationDefinition<T>>, "run"> & {
    run(context: PluginContext, input: ServiceWorkloadInput): Promise<WorkloadProbeResult<T>>;
  },
): WorkloadProbeExtension<ObservationDefinition<T>>;
export function defineWorkloadProbeExtension(
  extension: Omit<WorkloadProbeExtension, "run"> & {
    run(context: PluginContext, input: ServiceWorkloadInput): Promise<WorkloadProbeResult<Value>>;
  },
): WorkloadProbeExtension {
  return { ...extension, run: async (context, input) => {
    const result = await extension.run(context, input);
    validateWorkloadProbeResult(result);
    return { data: result, summary: result.value.summary() };
  } };
}

export function requireWorkloadProbeExtension(extension: RegisteredExtension): WorkloadProbeExtension {
  if (extension.kind !== WORKLOAD_PROBE_KIND) throw new Error(`Expected ${WORKLOAD_PROBE_KIND}, got ${extension.kind}`);
  const probe = extension as WorkloadProbeExtension;
  if (typeof probe.workload !== "string" || !probe.workload.trim()) throw new Error(`${extension.id}: workload must be a non-empty name`);
  validateObservationDefinition(probe.produces, extension.id);
  return probe;
}

export const WORKLOAD_INSPECT_KIND = "workload.inspect";

/** @spec Discover instance facts after target resolution and before any probe is planned. */
export interface WorkloadInspectExtension extends Extension<ServiceWorkloadInput, readonly ValueFact[]> {
  readonly kind: typeof WORKLOAD_INSPECT_KIND;
  readonly workload: string;
  readonly provides: readonly string[];
}

export function requireWorkloadInspectExtension(extension: RegisteredExtension): WorkloadInspectExtension {
  const inspect = extension as WorkloadInspectExtension;
  if (inspect.kind !== WORKLOAD_INSPECT_KIND || typeof inspect.workload !== "string" || !inspect.workload.trim()
    || !Array.isArray(inspect.provides) || !inspect.provides.length
    || inspect.provides.some(kind => typeof kind !== "string" || !kind.trim())
    || new Set(inspect.provides).size !== inspect.provides.length) {
    throw new Error(extension.id + " requires a workload and unique non-empty provides");
  }
  return inspect;
}
