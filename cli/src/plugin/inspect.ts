import { normalizeInspectSources, boundInspectSources } from "./inspect-sources";
import { validateSummary } from "@compforge/harness-common";
import { invokeExtension } from "./extension";
import type { DataIdExtension, DataIdInput, DataIdOutput } from "@compforge/doctor-plugin";
import type { PluginContext, ServiceInspectQuery, ServiceInspectQueryOutcome } from "@compforge/doctor-plugin";
import type {
  Fact,
  Identity,
  RelationFact,
  ServiceInspectBudget,
  ServiceInspectResult,
} from "@compforge/doctor-plugin";

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function identity(value: unknown, label: string): Identity {
  const candidate = record(value, label);
  return {
    kind: nonEmptyString(candidate.kind, `${label}.kind`),
    value: nonEmptyString(candidate.value, `${label}.value`),
  };
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.kind === right.kind && left.value === right.value;
}

function validateRelation(input: {
  fact: Record<string, unknown>;
  label: string;
  queryIdentity: Identity;
  capability: Pick<DataIdExtension, "provides" | "expands">;
}): RelationFact {
  const { fact, label, queryIdentity, capability } = input;
  const from = identity(fact.from, `${label}.from`);
  if (!sameIdentity(from, queryIdentity)) {
    throw new Error(`${label}.from must equal the Query identity`);
  }
  const to = identity(fact.to, `${label}.to`);
  if (!(capability.expands ?? []).includes(to.kind)) {
    throw new Error(
      `${label}.to.kind '${to.kind}' is not declared by expands=[${(capability.expands ?? []).join(", ")}]`,
    );
  }
  return fact as unknown as RelationFact;
}

function validateFact(input: {
  item: unknown;
  index: number;
  service: string;
  capability: Pick<DataIdExtension, "provides" | "expands">;
  valueKinds: Set<string>;
} & ({ queryIdentity: Identity; recordKeys: Set<string>; relationKeys: Set<string> } | { queryIdentity?: never })): Fact {
  const { item, index, service, queryIdentity, capability } = input;
  const label = `${service} inspect result.facts[${index}]`;
  const fact = record(item, label);
  const kind = nonEmptyString(fact.kind, `${label}.kind`);
  if (!Number.isInteger(fact.schemaVersion) || Number(fact.schemaVersion) < 1) {
    throw new Error(`${label}.schemaVersion must be a positive integer`);
  }
  const factType = nonEmptyString(fact.factType, `${label}.factType`);

  if (factType === "relation" && queryIdentity) {
    const relation = validateRelation({ fact, label, queryIdentity, capability });
    const key = `${kind}\0${relation.from.kind}\0${relation.from.value}\0${relation.to.kind}\0${relation.to.value}`;
    if (input.relationKeys.has(key)) throw new Error(`${label} duplicates RelationFact '${kind}'`);
    input.relationKeys.add(key);
    return relation;
  }

  if (!capability.provides.includes(kind)) {
    throw new Error(
      `${label}.kind '${kind}' is not declared by provides=[${capability.provides.join(", ")}]`,
    );
  }
  if (fact.summary !== undefined) validateSummary(fact.summary);
  if (factType === "value") {
    if (!("value" in fact)) throw new Error(`${label}.value is required`);
    if (input.valueKinds.has(kind)) {
      throw new Error(`${service} inspect result returned duplicate ValueFact kind '${kind}'`);
    }
    input.valueKinds.add(kind);
    return fact as unknown as Fact;
  }
  if (factType === "record" && queryIdentity) {
    const recordKey = nonEmptyString(fact.recordKey, `${label}.recordKey`);
    if (!("record" in fact)) throw new Error(`${label}.record is required`);
    const key = `${kind}\0${recordKey}`;
    if (input.recordKeys.has(key)) {
      throw new Error(`${service} inspect result returned duplicate RecordFact '${kind}:${recordKey}'`);
    }
    input.recordKeys.add(key);
    return fact as unknown as Fact;
  }
  throw new Error(`${label}.factType must be 'value', 'record', or 'relation'`);
}

/** A workload publishes one JSON value per declared kind and instance. */
export function validateWorkloadFacts(service: string, provides: readonly string[], items: readonly unknown[]) {
  if (!Array.isArray(items)) throw new Error(service + ": Expected workload facts");
  const valueKinds = new Set<string>();
  return items.map((item, index) => {
    const fact = validateFact({ item, index, service, capability: { provides }, valueKinds });
    if (fact.factType !== "value") throw new Error(service + ": Expected a ValueFact");
    return fact;
  });
}

function factBytes(fact: Fact, label: string): number {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(fact);
  } catch (error) {
    throw new Error(`${label} must be JSON serializable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (serialized === undefined) throw new Error(`${label} must be JSON serializable`);
  return Buffer.byteLength(serialized, "utf8");
}

function applyBudget(
  facts: readonly Fact[],
  budget: ServiceInspectBudget,
): { facts: readonly Fact[]; omittedFacts: number } {
  const kept: Fact[] = [];
  let bytes = 0;
  for (const [index, fact] of facts.entries()) {
    const size = factBytes(fact, `inspect result.facts[${index}]`);
    if (kept.length >= budget.maxFacts || bytes + size > budget.maxBytes) break;
    kept.push(fact);
    bytes += size;
  }
  return { facts: kept, omittedFacts: facts.length - kept.length };
}

/**
 * Validate and bound one query-level result before Commands retain it as stable Facts.
 *
 * @spec Inspect returns ValueFact, RecordFact, or RelationFact inside a query-level result; ValueFact kinds and RecordFact keys are unique
 * @spec Core enforces the caller-owned Fact count and serialized-byte budget before Evidence composition
 * @see {@link ../../docs/collect.md#inspect-与-fact}
 * @see {@link ../../docs/commands/data.md#每个-query-只贡献当前-identity-的出边}
 */
export function normalizeServiceInspectResult(input: {
  value: unknown;
  service: string;
  queryIdentity: Identity;
  capability: Pick<DataIdExtension, "provides" | "expands">;
  budget: ServiceInspectBudget;
}): ServiceInspectResult {
  const { service, queryIdentity, capability, budget } = input;
  if (!Number.isInteger(budget.maxFacts) || budget.maxFacts < 1) {
    throw new Error(`${service} inspect budget.maxFacts must be a positive integer`);
  }
  if (!Number.isInteger(budget.maxBytes) || budget.maxBytes < 1) {
    throw new Error(`${service} inspect budget.maxBytes must be a positive integer`);
  }

  const result = record(input.value, `${service} inspect result`);
  const resolution = record(result.resolution, `${service} inspect result.resolution`);
  if (resolution.inputId !== queryIdentity.value) {
    throw new Error(`${service} inspect result.resolution.inputId must equal the Query identity value`);
  }
  const identifiers = record(resolution.identifiers, `${service} inspect result.resolution.identifiers`);
  for (const [name, value] of Object.entries(identifiers)) {
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`${service} inspect result.resolution.identifiers.${name} must be a string or undefined`);
    }
  }
  if (!Array.isArray(result.facts)) throw new Error(`${service} inspect result.facts must be an array`);

  const valueKinds = new Set<string>();
  const recordKeys = new Set<string>();
  const relationKeys = new Set<string>();
  const facts = result.facts.map((item, index) => validateFact({
    item,
    index,
    service,
    queryIdentity,
    capability,
    valueKinds,
    recordKeys,
    relationKeys,
  }));

  const missingEvidence = result.missingEvidence;
  if (missingEvidence !== undefined) {
    if (!Array.isArray(missingEvidence)) {
      throw new Error(`${service} inspect result.missingEvidence must be an array`);
    }
    missingEvidence.forEach((reason, index) => {
      nonEmptyString(reason, `${service} inspect result.missingEvidence[${index}]`);
    });
  }
  const providerTruncation = result.truncated === undefined
    ? undefined
    : record(result.truncated, `${service} inspect result.truncated`);
  if (providerTruncation) {
    nonEmptyString(providerTruncation.reason, `${service} inspect result.truncated.reason`);
    const omittedFacts = providerTruncation.omittedFacts;
    if (omittedFacts !== undefined && (
      typeof omittedFacts !== "number" || !Number.isInteger(omittedFacts) || omittedFacts < 0
    )) {
      throw new Error(`${service} inspect result.truncated.omittedFacts must be a non-negative integer`);
    }
  }

  const sourceBudget = boundInspectSources(normalizeInspectSources(result.sources, service), budget);
  const bounded = applyBudget(facts, {
    maxFacts: budget.maxFacts - sourceBudget.sources.length,
    maxBytes: budget.maxBytes - sourceBudget.bytes,
  });
  const truncationReasons = [
    providerTruncation?.reason,
    sourceBudget.omitted ? `Core budget omitted ${sourceBudget.omitted} source outcome(s)` : undefined,
    bounded.omittedFacts
      ? `Core Fact budget omitted ${bounded.omittedFacts} item(s) (maxFacts=${budget.maxFacts}, maxBytes=${budget.maxBytes})`
      : undefined,
  ].filter((reason): reason is string => !!reason);
  const providerOmitted = typeof providerTruncation?.omittedFacts === "number"
    ? providerTruncation.omittedFacts
    : 0;

  return {
    resolution: {
      inputId: queryIdentity.value,
      resolvedAs: nonEmptyString(resolution.resolvedAs, `${service} inspect result.resolution.resolvedAs`),
      identifiers: identifiers as Readonly<Record<string, string | undefined>>,
    },
    facts: bounded.facts,
    ...(result.sources !== undefined ? { sources: sourceBudget.sources } : {}),
    ...(missingEvidence ? { missingEvidence: missingEvidence as string[] } : {}),
    ...(truncationReasons.length ? {
      truncated: {
        reason: truncationReasons.join("; "),
        omittedFacts: providerOmitted + bounded.omittedFacts || undefined,
      },
    } : {}),
  };
}

/** Correlate by identity, never by provider response order. A malformed response fails only its query. */
export async function inspectServiceQueries(
  capability: { run(context: PluginContext, queries: DataIdInput): Promise<DataIdOutput> }, context: PluginContext, queries: readonly ServiceInspectQuery[],
): Promise<readonly ServiceInspectQueryOutcome[]> {
  let outcomes: readonly ServiceInspectQueryOutcome[];
  try { outcomes = await capability.run(context, queries); }
  catch (error) {
    return queries.map(query => ({
      identity: query.identity, status: "failed",
      reason: error instanceof Error ? error.message : String(error)
    }));
  }
  if (!Array.isArray(outcomes)) return queries.map(query => ({
    identity: query.identity, status: "failed", reason: "Inspect must return an outcome array",
  }));
  return queries.map(query => {
    const matches = outcomes.filter(item => item && typeof item === "object" && item.identity
      && sameIdentity(item.identity, query.identity));
    return matches.length === 1 ? matches[0]! : {
      identity: query.identity, status: "failed" as const,
      reason: `Inspect returned ${matches.length} outcomes for ${query.identity.kind}:${query.identity.value}`,
    };
  });
}

/** Same query isolation as Inspect, with the function supplied by the data.id contract. */
export async function inspectExtensionQueries(
  extension: DataIdExtension, context: PluginContext, queries: DataIdInput,
): Promise<DataIdOutput> {
  return inspectServiceQueries({ run: async (ctx, input) => (await invokeExtension(extension, ctx, input)).data }, context, queries);
}
