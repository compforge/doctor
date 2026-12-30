import type { ResolvedPluginTraceId } from "../plugin/trace-id";
import { writeServiceNavigation } from "./service-navigation";
import { summaryText } from "../command/summary";
import { freezeTimeWindow, resolveTimeWindow } from "./time-window";
import { prepareCommandRequirements } from "../command/prepare";
import { resolveKubernetesCommandConfig } from "../command/kubernetes-target";
import { resolveCollectNamespace } from "../infra/k8s/context";
import type { ResultRef } from "../command/manifest";
import type { CommandSpec } from "../command/spec";
import { evaluatePluginCapabilities, pluginCapabilityLabel, type PluginCapabilityEvaluation } from "../command/plugin-capability";
import { PLUGIN_COMMAND_CAPABILITIES } from "../command/plugin-command-capabilities";
import { useLogger } from "../terminal/log";
import { isInteractive } from "../terminal/policy";
import type { PluginDefinition } from "@compforge/doctor-plugin";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCTOR_CLI_VERSION } from "../app/version";
import {
  aggregateCommandStatus,
  CommandAbortError,
  CommandInputError,
  CommandStatus,
  defineCommand,
  type CommandContext,
  type CommandInput,
  type CommandResult,
} from "../command";
import type { CommandHostOption } from "../command/options";
import { failureReport } from "../report/context";
import { composeReports } from "../report/model";
import { promptMultiSelect } from "../terminal/multi-select";
import { dataCommand } from "./data/command";
import { createInspectInput, inspectCommand } from "./inspect/command";
import { timePaddingMs, type TraceLogWindow } from "./log/window";
import { traceLogWindows } from "./log/trace-window";
import { dataLogWindows, type DataLogWindows } from "./log/data-window";
import { logCommand } from "./log/command";
import { resolveCollectTenantInput, tenantCapabilities, tenantCommand } from "./tenant/command";
import { traceCommand } from "./trace/command";
import { serializeEvidence } from "./serialize";

export const COLLECT_KINDS = ["inspect", "tenant", "data", "trace", "log"] as const;
export type CollectKind = typeof COLLECT_KINDS[number];
export type CollectOutputFormat = "default" | "bundle" | "html";

const COLLECT_LABELS: Record<CollectKind, string> = {
  inspect: "Inspect · Service 运行态与配置",
  tenant: "Tenant · 租户粒度业务事实",
  data: "Data · 业务关联数据",
  trace: "Trace · 调用链与耗时",
  log: "Log · 关联日志",
};

export interface CollectCliOpts {
  bizIds: readonly string[];
  itemConcurrency?: number;
  kinds: CollectKind[];
  namespace?: string;
  tenantId?: string;
  tenantName?: string;
  timePadding?: string;
  since?: string;
  sinceTime?: string;
  untilTime?: string;
  deploymentConfig?: boolean;
  dependencies?: boolean;
  kubeconfig?: string;
  context?: string;
  profile?: string;
  config?: string;
  output?: string;
  format?: string;
}

export type CollectInput = CommandInput & Omit<CollectCliOpts, CommandHostOption>;

export interface CollectDelegateResult {
  readonly kind: CollectKind;
  readonly bizId?: string;
  readonly result: CommandResult<unknown>;
}

type CollectStep = CollectDelegateResult | { readonly kind: CollectKind; readonly skipped: string };
export interface CollectOutput { readonly steps: readonly CollectStep[]; }
type PreparedCollect = { input: CollectInput; tenantPlan?: PluginCapabilityEvaluation; skipped: ReadonlyMap<CollectKind, string> };

function collectStatus(steps: readonly CollectStep[]): CommandStatus {
  return aggregateCommandStatus(steps.flatMap(step => "result" in step ? [step.result.status] : []));
}
export type CollectDelegate = (kind: CollectKind, bizId?: string) => Promise<CommandResult<unknown> | { skipped: string }>;

interface CollectManifestInput {
  opts: CollectInput;
  plugin: Pick<PluginDefinition, "id" | "version">;
  results: readonly CollectStep[];
  commandContext: CommandContext;
  startedAt: string;
  finishedAt: string;
}

export function createCollectManifest(input: CollectManifestInput): Record<string, unknown> {
  return {
    schema_version: 3,
    command: "doctor collect",
    status: collectStatus(input.results),
    doctor_version: DOCTOR_CLI_VERSION,
    plugin: {
      id: input.plugin.id,
      version: input.plugin.version,
    },
    target: {
      biz_ids: input.opts.bizIds,
      tenant_id: input.opts.tenantId,
      tenant_name: input.opts.tenantName,
      namespace: input.opts.namespace,
    },
    params: {
      include: input.opts.kinds,
      since: input.opts.since,
      since_time: input.opts.sinceTime,
      until_time: input.opts.untilTime,
      deployment_config: input.opts.deploymentConfig,
      dependencies: input.opts.dependencies,
    },
    started_at: input.startedAt,
    finished_at: input.finishedAt,
    steps: input.results.map((result) => "skipped" in result ? {
      id: result.kind, title: COLLECT_LABELS[result.kind], status: "skipped", reason: result.skipped, artifact_ids: [],
    } : ({
      id: result.kind, biz_id: result.bizId,
      title: COLLECT_LABELS[result.kind],
      status: result.result.status,
      reason: "reason" in result.result ? result.result.reason : undefined,
      artifact_ids: result.result.artifacts.map((artifact) => artifact.id),
    })),
  };
}

function registerCollectManifest(input: CollectManifestInput): void {
  const directory = mkdtempSync(join(tmpdir(), "doctor-collect-manifest-"));
  const path = join(directory, "collection.json");
  writeFileSync(path, `${JSON.stringify(createCollectManifest(input), null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  input.commandContext.artifacts.add({ command: "collect", path });
}

export function parseCollectKinds(raw: string | undefined): CollectKind[] {
  if (!raw?.trim()) return [...COLLECT_KINDS];
  const values = [...new Set(raw.split(/[,|\s]+/).map((value) => value.trim().toLowerCase()).filter(Boolean))];
  const unknown = values.filter((value) => !COLLECT_KINDS.includes(value as CollectKind));
  if (unknown.length) {
    throw new Error(`--include 仅支持 ${COLLECT_KINDS.join("、")}：${unknown.join("、")}`);
  }
  if (!values.length) throw new Error("--include 需要至少一个采集命令");
  return values as CollectKind[];
}

export async function resolveCollectKinds(
  raw: string | undefined,
  interactive = isInteractive(),
): Promise<CollectKind[] | undefined> {
  if (raw !== undefined || !interactive) return parseCollectKinds(raw);
  const selected = await promptMultiSelect({
    choices: COLLECT_KINDS.map((name) => ({ name })),
    defaults: COLLECT_KINDS,
    title: "采集项（默认全选，直接按 Enter 确认）",
    renderChoice: (choice) => COLLECT_LABELS[choice.name as CollectKind],
  });
  return selected as CollectKind[] | undefined;
}

export function safeCollectBizId(bizId: string): string {
  const normalized = bizId
    .normalize("NFKC")
    .trim()
    .replace(/[^\p{Letter}\p{Number}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return Array.from(normalized || "biz").slice(0, 64).join("");
}

export function collectReportName(bizIds: readonly string[], now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const target = bizIds.length === 1 ? safeCollectBizId(bizIds[0]!) : "batch";
  return `doctor-collect-${target}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function parseCollectOutputFormat(raw: string | undefined): CollectOutputFormat {
  const format = raw?.trim() || "default";
  if (format !== "default" && format !== "bundle" && format !== "html") {
    throw new Error(`--format 只支持 bundle 或 html: '${format}'`);
  }
  return format;
}

/** 只执行所选具体命令，不在集合层增加另一套采集实现。 */
export async function runCollectDelegates(
  kinds: readonly CollectKind[],
  delegate: CollectDelegate,
  inspectIds: readonly string[] = [],
  skipped: ReadonlyMap<CollectKind, string> = new Map(),
): Promise<CollectStep[]> {
  const results: CollectStep[] = [];
  for (const kind of kinds) {
    const reason = skipped.get(kind);
    if (reason) {
      useLogger("collect").warn(`跳过 ${kind}：${reason}`);
      results.push({ kind, skipped: reason });
      continue;
    }
    const ids = kind === "inspect" && inspectIds.length ? new Set(inspectIds) : [undefined];
    for (const bizId of ids) {
      const result = await delegate(kind, bizId);
      if ("skipped" in result) {
        useLogger("collect").warn(`跳过 ${kind}：${result.skipped}`);
        results.push({ kind, skipped: result.skipped });
        continue;
      }
      results.push({ kind, ...(bizId && { bizId }), result });
      if (result.status === CommandStatus.Cancelled) return results;
    }
  }
  return results;
}

function dataServiceNames(plugin: PluginDefinition): string[] {
  return [...new Set(plugin.services.extensions("data.id").map(({ service }) => service.name))];
}

/** biz-id 不能推导 Service 范围；组合执行时显式采用 Plugin 声明的完整业务 Service 边界。 */
function inspectServiceNames(plugin: PluginDefinition): string[] {
  return plugin.services.services.map((service) => service.name);
}

function collectDelegate(input: CollectInput, context: CommandContext, tenantPlan?: PluginCapabilityEvaluation) {
  let tenantId = input.tenantId;
  const plugin = context.plugin;
  let logWindows: readonly TraceLogWindow[] = [];
  let dataWindows: DataLogWindows | undefined;
  const collectionStartedAt = new Date().toISOString();
  const common = { namespace: input.namespace };
  const time = { since: input.since, sinceTime: input.sinceTime, untilTime: input.untilTime };
  let unresolved = new Set<string>();
  let recovered: readonly ResolvedPluginTraceId[] = [];
  let resolvedTraces: readonly ResolvedPluginTraceId[] | undefined;
  const invoke: CollectDelegate = async (kind, bizId) => {
    switch (kind) {
      case "inspect": return inspectCommand.run(context, createInspectInput({
        ...common, ...time, bizId, services: inspectServiceNames(plugin),
        deploymentConfig: input.deploymentConfig, dependencies: input.dependencies,
      }));
      case "tenant": {
        const target = await resolveCollectTenantInput(context, input, tenantPlan!);
        if ("skipped" in target) return target;
        tenantId = target.tenantId;
        return tenantCommand.run(context, target);
      }
      case "data": return dataCommand.run(context, {
        ...common, ...time, bizIds: input.bizIds, services: dataServiceNames(plugin),
      }).then(result => { dataWindows = dataLogWindows(result.output); return result; });
      case "trace": return traceCommand.run(context, { ...common, bizIds: input.bizIds,
        ...(plugin.trace?.reader && { lookupWindow: resolveTimeWindow(input) }) }).then(result => {
        resolvedTraces = result.output?.resolutions;
        unresolved = new Set(result.output?.items.filter(item => !item.traceIds.length).map(item => item.bizId));
        if (!input.since && !input.sinceTime && !input.untilTime) logWindows = traceLogWindows(result.output);
        return result;
      });
      case "log": return logCommand.run(context, {
        resolvedTraces, traceWindows: logWindows, dataWindows, collectionStartedAt, timePadding: input.timePadding,
        ...common, bizIds: input.bizIds,
        // Capability availability is broader than the Plugin's default collection scope.
        automaticServices: true,
        since: input.since, sinceTime: input.sinceTime, untilTime: input.untilTime, itemConcurrency: input.itemConcurrency,
      }).then(result => {
        recovered = result.output?.items.flatMap(item => item.recoveredTraces ?? []) ?? [];
        return result;
      });
    }
  };
  // Both steps must have run. Preserve the first attempt and never re-query IDs that already resolved.
  return { invoke, get tenantId() { return tenantId; }, supplement: () => recovered.filter(trace => unresolved.has(trace.bizId)) };
}

/** A collect step runs only when the selected Plugin declares its required capabilities. */
export function createCollectCommand(delegate?: CollectDelegate) {
  return defineCommand<CollectInput, CollectOutput, PreparedCollect>({
    name: "doctor collect",
    serialize: async (context, result) => {
      const commands: Record<CollectKind, Pick<CommandSpec<CommandInput, unknown>, "name" | "serialize">> = {
        inspect: inspectCommand, tenant: tenantCommand, data: dataCommand,
        trace: traceCommand, log: logCommand,
      };
      const children: ResultRef[] = [];
      const executed: CollectDelegateResult[] = [];
      const steps = [];
      for (const step of result.output?.steps ?? []) {
        if ("skipped" in step) {
          steps.push({ kind: step.kind, status: "skipped", reason: step.skipped });
          continue;
        }
        const child = await context.serialize(commands[step.kind], step.result);
        children.push(child);
        executed.push(step);
        steps.push({ kind: step.kind, biz_id: step.bizId, status: step.result.status, result: child });
      }
      if (!result.output && result.artifacts.length && "error" in result && result.error instanceof CommandAbortError) {
        children.push(await context.serialize({
          name: "Collected evidence",
          serialize: async (writer, captured) => serializeEvidence(writer, captured.artifacts),
        }, { status: CommandStatus.Partial, artifacts: result.artifacts, output: undefined }));
      }
      const source = result.artifacts.find(artifact => artifact.command === "collect");
      const staged = source ? JSON.parse(readFileSync(source.path, "utf8")) : {};
      const navigation = writeServiceNavigation(context, executed, children);
      const lines = ["# Collect", ""];
      if (navigation.length) {
        const target = staged.target;
        if (target?.namespace) lines.push(`Namespace：${summaryText(target.namespace)}`, "");
        if (target?.tenant_id || target?.tenant_name) lines.push(`租户：${summaryText(target.tenant_id ?? target.tenant_name)}`, "");
        if (target?.biz_ids?.length) lines.push(`输入 ID：${target.biz_ids.map((id: string) => summaryText(id)).join(" · ")}`, "");
        if (staged.started_at) lines.push(`采集时间：${staged.started_at} — ${staged.finished_at}`, "");
        if (staged.params?.since_time || staged.params?.until_time || staged.params?.since) lines.push(
          `日志与历史事件窗口：${staged.params.since_time ?? staged.params.since ?? "默认"} — ${staged.params.until_time ?? "默认"}`, "");
        lines.push(`Doctor ${DOCTOR_CLI_VERSION} · ${context.plugin!.id}@${context.plugin!.version}`, "", ...navigation, "## 采集命令", "");
      }
      lines.push(...steps.map(step => `- ${step.kind}: ${step.status}${step.reason ? " · " + summaryText(step.reason) : ""}`), "");
      return {
        children, files: {
          collection: context.writeJson("collection.json", staged),
          diagnosis: context.writeJson("diagnosis.json", { steps }),
          summary: context.writeText("summary.md", lines.join("\n")),
        }
      };
    },
    render: async (context, result) => {
      if (!result.output) return failureReport("doctor collect", result);
      const reports = [];
      for (const step of result.output?.steps ?? []) {
        if ("skipped" in step) continue;
        switch (step.kind) {
          case "inspect": reports.push(await context.render(inspectCommand, step.result)); break;
          case "tenant": reports.push(await context.render(tenantCommand, step.result)); break;
          case "data": reports.push(await context.render(dataCommand, step.result)); break;
          case "trace": reports.push(await context.render(traceCommand, step.result)); break;
          case "log": reports.push(await context.render(logCommand, step.result)); break;
        }
      }
      return composeReports("doctor collect", reports);
    },
    reportName: (input, _result, now) => collectReportName(input.bizIds, now),
    validate: (input) => {
      resolveTimeWindow(input);
      timePaddingMs(input.timePadding);
    },
    prepare: async (context, input) => {
      input = freezeTimeWindow(input);
      if (context.options.format?.trim() === "summary" && context.options.output) {
        throw new CommandInputError("--format summary 直接输出到终端，不支持 --output");
      }
      await prepareCommandRequirements(context, { plugin: { command: "doctor collect", needs: [] } });
      const skipped = new Map<CollectKind, string>();
      let tenantPlan: PluginCapabilityEvaluation | undefined;
      for (const kind of input.kinds) {
        const contract = kind === "tenant" ? tenantCapabilities(input) : PLUGIN_COMMAND_CAPABILITIES[kind];
        const evaluation = evaluatePluginCapabilities(context.plugin, contract);
        if (!evaluation.runnable) {
          const missing = evaluation.facts.filter(fact => !fact.available && fact.need.requirement === "required")
            .map(fact => pluginCapabilityLabel(fact.need.capability));
          skipped.set(kind, `Plugin '${context.plugin.id}' 未提供 ${missing.join("、")}`);
        } else if (kind === "tenant") {
          tenantPlan = evaluation;
        }
      }
      const runnable = input.kinds.filter(kind => !skipped.has(kind));
      if (!input.bizIds.length && runnable.some(kind => ["data", "trace", "log"].includes(kind))) {
        throw new CommandInputError("doctor collect 需要至少一个 biz-id");
      }
      const selectNamespace = runnable.length > 0 && isInteractive()
        && resolveCollectNamespace(input, context.profile).source === "default";
      // Child commands reuse this decision with the same resolved context and profile.
      if (selectNamespace) {
        await prepareCommandRequirements(context, { environment: { kubernetes: true } });
        const target = await resolveKubernetesCommandConfig(input, undefined, context);
        if (!target) return undefined;
      }
      return { input, skipped, tenantPlan };
    },
    run: async (context, { input, skipped, tenantPlan }) => {
      const startedAt = new Date().toISOString();
      const commands = collectDelegate(input, context, tenantPlan);
      const invoke = delegate ?? commands.invoke;
      const results = await runCollectDelegates(input.kinds, async (kind, bizId) => {
        context.signal.throwIfAborted();
        const result = await invoke(kind, bizId);
        if (!("skipped" in result)) context.artifacts.add(result.artifacts);
        return result;
      }, context.plugin.services.extensions("request.workloads").length ? input.bizIds : [], skipped);
      const recoveredTraces = commands.supplement();
      if (recoveredTraces.length && !context.signal.aborted && results.every(step =>
        "skipped" in step || step.result.status !== CommandStatus.Cancelled)) {
        const bizIds = [...new Set(recoveredTraces.map(trace => trace.bizId))];
        useLogger("collect").info(`从 Pod 日志补采 ${recoveredTraces.length} 条 Trace`);
        const result = await traceCommand.run(context, { namespace: input.namespace, bizIds, recoveredTraces });
        context.artifacts.add(result.artifacts);
        results.push({ kind: "trace", result });
      }
      registerCollectManifest({
        opts: { ...input, tenantId: commands.tenantId }, plugin: context.plugin, results, commandContext: context,
        startedAt, finishedAt: new Date().toISOString(),
      });
      return {
        status: collectStatus(results),
        output: { steps: results }, artifacts: context.artifacts.list(),
      };
    },
  });
}

export const collectCommand = createCollectCommand();
