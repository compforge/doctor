import type { PluginDefinition } from "@compforge/doctor-plugin";
import type { Executor } from "@compforge/harness-toolbox/kubernetes/executor";
import type { CommandContext } from "../../command";
import { prepareDataCommand } from "./context";
import { prepareDataInspection, dataEvidenceSpecs } from "./inspection";
import type { CollectDataCliOpts, DataFacts } from "./model";
import { EvidenceBundle } from "../evidence";
import { runCollect } from "../engine";
import { buildDataEvidence } from "./detector";

export interface DataAssociations { facts: DataFacts; gaps: readonly string[] }

/**
 * @spec Commands acquire association facts through shared Inspect, without invoking Data reports or detectors.
 * @link cli/docs/commands/log.md
 */
export async function collectDataAssociations(opts: CollectDataCliOpts, plugin: PluginDefinition,
  command: CommandContext, directory: string, log: (line: string) => void, options: { executor?: Executor; rootsOnly?: boolean }): Promise<DataAssociations> {
  let facts: DataFacts = { services: {}, capabilityResults: [] };
  const gaps: string[] = [];
  if (!opts.bizIds?.length || !opts.services?.length) return { facts, gaps };
  let inspection: Awaited<ReturnType<typeof prepareDataInspection>> | undefined;
  try {
    const prepared = await prepareDataCommand(opts, plugin.services, command, options.executor);
    if (!prepared) return { facts, gaps: ["关联查询准备已取消"] };
    const bundle = new EvidenceBundle(directory, dataEvidenceSpecs(prepared.providers));
    inspection = await prepareDataInspection(prepared, plugin.id, bundle, log);
    const collected = await runCollect({
      ctx: { ...inspection.ctx, rootsOnly: options.rootsOnly }, config: prepared.config, inspects: inspection.inspects, log, signal: command.signal,
      checkpointPartialFacts: snapshot => { facts = { ...facts, ...snapshot }; },
      planProbes: () => [], buildEvidence: buildDataEvidence, detectors: [],
    });
    facts = collected.facts;
  } catch (error) {
    if (command.signal.aborted) throw error;
    gaps.push(`关联查询未完成：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try { await inspection?.close(); }
    catch (error) { gaps.push(`关联查询资源回收失败：${error instanceof Error ? error.message : String(error)}`); }
  }
  return { facts, gaps };
}
