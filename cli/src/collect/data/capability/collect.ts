import { immutableIntermediate, withEvidence } from "../../../command/state";
import { immutableServiceEvidence } from "../../../plugin/evidence";
import { projectDataResults } from "../detector";
import { normalizeInspectSources, boundInspectSources } from "../../../plugin/inspect-sources";
import type {
  Identity,
  RelationFact,
  ServiceInspectResult,
} from "@compforge/doctor-plugin";
import type { DataProvider } from "../extensions";
import { queryDataIdentities } from "./query";
import { normalizeServiceInspectResult } from "../../../plugin/inspect";
import type { Inspect } from "../../inspection";
import { collectedFact, failedFact, unavailableFact } from "../../protocol";
import type { DataCommandContext } from "../context";
import type {
  CollectedDataInspectResult,
  DataConfig,
  DataFacts,
  DataInspectionFacts,
  DataInspectResult,
  DataServiceSelection,
} from "../model";

type DataStage = DataInspectResult["stage"];

export const MAX_DATA_RELATION_DEPTH = 8;
export const MAX_DATA_IDENTITIES = 1_000;
export const MAX_DATA_FACTS = 5_000;
export const MAX_DATA_FACT_BYTES = 32 * 1024 * 1024;

interface RemainingFactBudget {
  facts: number;
  bytes: number;
}

function dataEvidenceId(stage: DataStage, service: string): string {
  return `data-${stage}-${service}`;
}

function identityKey(identity: Identity): string {
  return `${identity.kind}\0${identity.value}`;
}

function isCollected(result: DataInspectResult): result is CollectedDataInspectResult {
  return result.status === "collected";
}

function completedResults(
  results: readonly DataInspectResult[],
): ReadonlyMap<string, readonly ServiceInspectResult[]> {
  const completed = new Map<string, ServiceInspectResult[]>();
  for (const result of results) {
    if (!isCollected(result)) continue;
    const serviceResults = completed.get(result.service) ?? [];
    serviceResults.push(result.result);
    completed.set(result.service, serviceResults);
  }
  return new Map([...completed].map(([service, entries]) => [service, immutableIntermediate(entries)]));
}

function relationTargets(result: CollectedDataInspectResult): readonly Identity[] {
  return result.result.facts.flatMap((fact) => (
    fact.factType === "relation" ? [(fact as RelationFact).to] : []
  ));
}

function dataServiceUnavailable(service: string, facts: DataInspectionFacts): string | undefined {
  if (!facts.services[service]) return `未选择 ${service}`;
  const capability = facts.services[service]?.inspect;
  if (capability?.status !== "collected") return capability?.reason ?? `${service} 数据不可查询`;
  return undefined;
}

function resultId(stage: DataStage, service: string, identity: Identity): string {
  return `data-query:${stage}:${service}:${identity.kind}:${identity.value}`;
}


function consumeBudget(remaining: RemainingFactBudget, result: ServiceInspectResult): void {
  remaining.facts -= result.facts.length + (result.sources?.length ?? 0);
  remaining.bytes -= [...result.facts, ...result.sources ?? []].reduce((total, fact) => (
    total + Buffer.byteLength(JSON.stringify(fact), "utf8")
  ), 0);
}

async function queryIdentities(input: {
  declared: DataProvider;
  stage: DataStage;
  identities: readonly Identity[];
  ctx: DataCommandContext;
  upstream: readonly DataInspectResult[];
  remaining: RemainingFactBudget;
}): Promise<DataInspectResult[]> {
  const { declared, stage, identities, ctx, upstream, remaining } = input;
  if (!identities.length) return [];
  // Bound provider statements as well as retained evidence (e.g. SQL UNION/IN clauses).
  if (identities.length > 32) {
    const batches: DataInspectResult[] = [];
    for (let offset = 0; offset < identities.length; offset += 32) {
      batches.push(...await queryIdentities({ ...input, identities: identities.slice(offset, offset + 32) }));
    }
    return batches;
  }
  const pluginContext = ctx.pluginContexts[declared.name];
  if (!pluginContext) throw new Error(`Service '${declared.name}' data.id Extension 缺少 PluginContext`);
  // Divide the remaining capacity before dispatch; siblings cannot each spend the whole batch budget.
  const budget = { maxFacts: Math.floor(remaining.facts / identities.length), maxBytes: Math.floor(remaining.bytes / identities.length) };
  const metadata = (identity: Identity) => ({ id: resultId(stage, declared.name, identity), stage, service: declared.name, extension: declared.extension.id, identity });
  if (budget.maxFacts < 1 || budget.maxBytes < 1) return identities.map(identity => Object.assign(
    unavailableFact("data.inspect-result", "data-service-contributions", "Data Fact 总预算已耗尽"), metadata(identity),
  ));
  ctx.command.signal.throwIfAborted();
  const capability = declared.extension;
  const results = completedResults(upstream);
  const evidence = immutableServiceEvidence(projectDataResults(upstream, ctx.pluginId));
  const outcomes = await withEvidence(ctx.command, evidence, () =>
    queryDataIdentities(ctx, declared.name, capability, { ...pluginContext, evidence },
      identities.map(identity => immutableIntermediate({ identity, results, budget, ...(ctx.config.timeWindow ? { constraints: { timeWindow: ctx.config.timeWindow } } : {}) }))));
  return outcomes.map(outcome => {
    try {
      if (outcome.status === "failed") {
        const bounded = boundInspectSources(normalizeInspectSources(outcome.sources, declared.name), budget);
        remaining.facts -= bounded.sources.length;
        remaining.bytes -= bounded.bytes;
        return Object.assign(failedFact("data.inspect-result", "data-service-contributions",
          outcome.reason + (bounded.omitted ? `; ${bounded.omitted} source outcomes omitted by budget` : "")),
          metadata(outcome.identity), { sources: bounded.sources });
      }
      const result = normalizeServiceInspectResult({
        value: outcome.result, service: declared.name,
        queryIdentity: outcome.identity, capability, budget
      });
      consumeBudget(remaining, result);
      return Object.assign(collectedFact("data.inspect-result", "data-service-contributions", { result }), metadata(outcome.identity));
    } catch (error) {
      return Object.assign(failedFact("data.inspect-result", "data-service-contributions",
        error instanceof Error ? error.message : String(error)), metadata(outcome.identity));
    }
  });
}

function recordStage(
  ctx: DataCommandContext,
  stage: DataStage,
  service: string,
  results: readonly DataInspectResult[],
  reused: readonly CollectedDataInspectResult[] = [],
): void {
  const collected = results.filter(isCollected);
  const incomplete = results.filter((result) => result.status !== "collected");
  const hasEvidence = collected.length > 0 || reused.length > 0;
  const status = !results.length && !reused.length
    ? "unavailable"
    : !incomplete.length
      ? "collected"
      : hasEvidence
        ? "partial"
        : incomplete.some((result) => result.status === "failed")
          ? "failed"
          : "unavailable";
  const reason = !results.length && !reused.length
    ? `${service} 没有接受本轮已知 Identity`
    : incomplete.length
      ? `${stage === "expand" ? "扩展" : "查询"} ${service} ${hasEvidence ? "部分" : ""}业务数据未取得：`
      + incomplete.map((result) => (
        `${result.identity.kind}:${result.identity.value}: ${result.reason}`
      )).join("；")
      : undefined;
  ctx.bundle.record(dataEvidenceId(stage, service), {
    status,
    reason,
    output: `${JSON.stringify({ reused, results }, null, 2)}\n`,
    ext: "json",
  });
}

interface QueuedIdentity {
  identity: Identity;
  depth: number;
}

/**
 * Expand Relations to a bounded identity closure, independent of Service Catalog order.
 *
 * @spec Data Relation expansion uses a deduplicated work queue with explicit depth, identity, Fact count, and Fact byte budgets
 * @see {@link ../../../../docs/commands/data.md#identity-关系驱动跨-service-采集}
 */
async function collectExpansionResults(input: {
  expanders: readonly DataProvider[];
  inspectionFacts: DataInspectionFacts;
  config: DataConfig;
  ctx: DataCommandContext;
  remaining: RemainingFactBudget;
}): Promise<{ results: DataInspectResult[]; identities: Identity[] }> {
  const { expanders, inspectionFacts, config, ctx, remaining } = input;
  if (config.ids.length > MAX_DATA_IDENTITIES) {
    throw new Error(`初始业务 Identity 数量超过上限 ${MAX_DATA_IDENTITIES}`);
  }
  const queue: QueuedIdentity[] = config.ids.map((value) => ({
    identity: { kind: "biz_id", value },
    depth: 0,
  }));
  const known = new Set(queue.map(({ identity }) => identityKey(identity)));
  const queried = new Set<string>();
  const results: DataInspectResult[] = [];
  const activeExpanders = expanders.filter((declared) => {
    const unavailable = dataServiceUnavailable(declared.name, inspectionFacts);
    if (unavailable) {
      ctx.bundle.record(dataEvidenceId("expand", declared.name), { status: "unavailable", reason: unavailable });
      return false;
    }
    return true;
  });

  // Breadth-first rounds expose all currently known queries to a provider at once.
  for (let cursor = 0; cursor < queue.length;) {
    const frontier = queue.slice(cursor);
    cursor = queue.length;
    // @spec Siblings in one round share the same upstream snapshot, regardless of provider order.
    // @why A direct identity lookup must be reusable when a later command selects additional providers.
    const upstream = results.slice();
    for (const declared of activeExpanders) {
      const pending = frontier.filter(current => {
        if (!declared.extension.accepts.includes(current.identity.kind)) return false;
        const key = `${declared.name}\0${identityKey(current.identity)}`;
        if (queried.has(key)) return false;
        queried.add(key);
        return true;
      });
      const queryResults = await queryIdentities({
        declared, stage: "expand", identities: pending.map(item => item.identity),
        ctx, upstream, remaining
      });
      results.push(...queryResults);
      if (ctx.rootsOnly) continue;
      for (const queryResult of queryResults) {
        if (!isCollected(queryResult)) continue;
        const current = pending.find(item => identityKey(item.identity) === identityKey(queryResult.identity))!;
        for (const target of relationTargets(queryResult)) {
          const key = identityKey(target);
          if (known.has(key)) continue;
          if (current.depth >= MAX_DATA_RELATION_DEPTH) throw new Error(`Data Relation 扩展深度超过上限 ${MAX_DATA_RELATION_DEPTH}`);
          if (known.size >= MAX_DATA_IDENTITIES) throw new Error(`Data Relation Identity 数量超过上限 ${MAX_DATA_IDENTITIES}`);
          known.add(key);
          queue.push({ identity: target, depth: current.depth + 1 });
        }
      }
    }
  }

  for (const declared of activeExpanders) {
    recordStage(ctx, "expand", declared.name, results.filter((result) => result.service === declared.name));
  }
  return { results, identities: queue.map(({ identity }) => identity) };
}

/**
 * Run selected Service data.id Extensions and retain query-level results that may feed later Probes.
 * Command owns traversal and budgets; contribution implementations answer batches without owning traversal.
 */
export async function collectDataInspectResults(input: {
  selections: readonly DataServiceSelection[];
  inspectionFacts: DataInspectionFacts;
  config: DataConfig;
  ctx: DataCommandContext;
}): Promise<readonly DataInspectResult[]> {
  const { selections, inspectionFacts, config, ctx } = input;
  const collected: DataInspectResult[] = [];
  const remaining = { facts: MAX_DATA_FACTS, bytes: MAX_DATA_FACT_BYTES };
  const declaredServices = selections.map(({ service }) => {
    const declared = ctx.providers.find(provider => provider.name === service);
    if (!declared) throw new Error(`Doctor 未注册 Service '${service}' 的 data.id Extension`);
    return declared;
  });
  const expansion = await collectExpansionResults({
    expanders: declaredServices.filter(({ extension }) => !!extension.expands?.length),
    inspectionFacts,
    config,
    ctx,
    remaining,
  });
  collected.push(...expansion.results);
  const expansionResults = [...expansion.results];
  for (const declared of declaredServices) {
    const service = declared.name;
    const unavailable = dataServiceUnavailable(declared.name, inspectionFacts);
    if (unavailable) {
      ctx.bundle.record(dataEvidenceId("provide", service), { status: "unavailable", reason: unavailable });
      continue;
    }
    const reusable = expansionResults.filter((result): result is CollectedDataInspectResult => (
      isCollected(result) && result.service === service
    ));
    // Failed expansion is evidence too; do not silently retry it in the provide phase.
    const reusedIdentities = new Set(expansionResults.filter(result => result.service === service).map(result => identityKey(result.identity)));
    const identities = expansion.identities.filter(identity => (
      declared.extension.accepts.includes(identity.kind) && !reusedIdentities.has(identityKey(identity))
    ));
    const results = await queryIdentities({
      declared, stage: "provide", identities, ctx,
      upstream: expansionResults, remaining
    });
    collected.push(...results);
    recordStage(ctx, "provide", service, results, reusable);
  }

  return collected;
}

/** Adapt the selected Plugin Service data.id Extensions into Core's Inspect phase. */
export function makeDataContributionInspect(input: {
  selections: readonly DataServiceSelection[];
  config: DataConfig;
}): Inspect<DataFacts, DataCommandContext> {
  return {
    id: "data-service-contributions",
    dependsOn: ["data-service-targets"],
    run: async (ctx, facts) => {
      if (!facts.services) {
        throw new Error("data-service-contributions requires data-service-targets Facts");
      }
      const capabilityResults = await collectDataInspectResults({
        ...input,
        inspectionFacts: { services: facts.services },
        ctx,
      });
      return { capabilityResults };
    },
  };
}
