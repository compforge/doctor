import type { Endpoint } from "@compforge/harness-common";
import { NetworkEndpoint, validateEndpoint } from "@compforge/harness-toolbox/endpoint";
import type { Evidence, ServiceEvidenceFact } from "./service";
import type { ValueFact } from "./capability";

export const ENDPOINTS_KIND = "network.endpoints";

export interface FactSelector {
  readonly service?: string;
  readonly workload?: string;
  readonly instanceUid?: string;
  /** Local schema name, qualified using the recorded producer. */
  readonly kind?: string;
}

export function selectFacts(evidence: Evidence, selector: FactSelector = {}): readonly ServiceEvidenceFact[] {
  return evidence.facts.filter(({ services, workload, instance, kind, producer }) =>
    (!selector.service || services.includes(selector.service))
    && (!selector.workload || selector.workload === workload)
    && (!selector.instanceUid || selector.instanceUid === instance?.uid)
    && (!selector.kind || kind === (producer.origin === "core" ? selector.kind
      : "plugin/" + producer.plugin + "/" + producer.service + "/" + selector.kind)));
}

/** @rule Persist only public address fields. Never serialize a provider's config or URL. */
export function endpointFact(endpoints: readonly Omit<Endpoint, "id">[]): ValueFact<readonly Omit<Endpoint, "id">[]> {
  if (!Array.isArray(endpoints)) throw new Error("Expected Endpoint array");
  const names = new Set<string>();
  const value = endpoints.map((input: Omit<Endpoint, "id">) => {
    const { host, port, scheme, secure, name, description } = input;
    if (typeof scheme !== "string" || !scheme.trim() || typeof secure !== "boolean"
      || (description !== undefined && typeof description !== "string")
      || (name !== undefined && (typeof name !== "string" || !name.trim() || names.has(name)))) {
      throw new Error("Invalid Endpoint metadata or duplicate name");
    }
    if (name !== undefined) names.add(name);
    validateEndpoint({ host, port, scheme, secure });
    return { host, port, scheme, secure, ...(name !== undefined && { name }), ...(description !== undefined && { description }) };
  });
  return { factType: "value", kind: ENDPOINTS_KIND, schemaVersion: 1, value };
}

export function readEndpoints(evidence: Evidence, selector: Omit<FactSelector, "kind"> = {}): readonly Endpoint[] {
  return selectFacts(evidence, { ...selector, kind: ENDPOINTS_KIND }).flatMap(fact => {
    if (fact.schemaVersion !== 1 || !Array.isArray(fact.value)) throw new Error("Unsupported network.endpoints Fact");
    return endpointFact(fact.value).value.map(input => Object.freeze(new NetworkEndpoint(input)));
  });
}

/** @spec A successful exact lookup may establish absence. Empty range queries are collected.
 * @link cli/docs/commands/collect.md
 */
export type EvidenceResult =
  | { status: "collected" }
  | { status: "not_found" }
  | { status: "partial"; reason: string }
  | { status: "failed"; reason: string; errorKind?: string; errorCode?: string | number }
  | { status: "unavailable"; reason: string }
  | { status: "unnecessary"; reason: string };

export type EvidenceStatus = EvidenceResult["status"];
