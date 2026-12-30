import type { PluginCapabilityContract, PluginCapabilityEvaluation } from "../../command/plugin-capability";
import { failureReport } from "../../report/context";
import { DATA_PAGE_KIND, TENANT_OWNERSHIP } from "@compforge/doctor-plugin";
import { prepareCommandRequirements } from "../../command/prepare";
import { CommandInputError, defineCommand, type CommandInput, type CommandContext } from "../../command";
import type { TimeWindowOptions } from "../time-window";
import { lookupOwnership } from "./ownership";
import { useLogger } from "../../terminal/log";
import { isInteractive } from "../../terminal/policy";
import { resolveTenant } from "../../terminal/tenant";
import { commandOptions, type CommandHostOption } from "../../command/options";
import { prepareDataCommand, type PreparedDataCommand } from "../data/context";
import { runCollectData } from "../data";
import { serializeData } from "../data/serialize";
import { renderDataReport } from "../data/report";
import { parseDataPagination } from "../data/query";
import type { DataOutput } from "../data/model";
import { openTenantDirectoryAccess } from "./access";
import type { CollectTenantCliOptions } from "./model";

export type TenantInput = CommandInput & Omit<CollectTenantCliOptions, CommandHostOption>;

export function createTenantInput(input: Omit<TenantInput, "idempotencyKey">): TenantInput {
  return { ...input, idempotencyKey() {
    return JSON.stringify([this.namespace ?? null, this.tenantId ?? null, this.tenantName ?? null,
      this.directoryProvider ?? null, this.tenantDirectoryService ?? null, this.tenantDirectoryPort ?? null,
      this.services ?? null, this.bizTypes ?? null, this.page ?? 1, this.pageSize ?? 20]);
  } };
}

export function tenantCapabilities(input: Pick<TenantInput, "tenantId" | "tenantName"> & { bizIds?: readonly string[] }): PluginCapabilityContract {
  if (input.tenantId === undefined && input.tenantName === undefined && input.bizIds?.length) {
    const { kind, from, to } = TENANT_OWNERSHIP;
    return { command: "doctor collect", needs: [
      { requirement: "required", capability: { scope: "extension", name: DATA_PAGE_KIND, supportsTenant: true }, purpose: "查询租户数据" },
      { requirement: "required", capability: { scope: "relation", name: kind, from, to }, purpose: "从业务 ID 确定租户" },
    ] };
  }
  const directoryKind = input.tenantId ? undefined : input.tenantName ? "tenant.resolve" : "tenant.list";
  return {
    command: "doctor tenant",
    needs: [DATA_PAGE_KIND, ...(directoryKind ? [directoryKind] : [])].map(name => ({
      requirement: "required", capability: { scope: "extension", name }, purpose: "查询租户数据",
    })),
  };
}

/** Resolve the dependency before constructing the idempotent, tenant-scoped command input. */
export async function resolveCollectTenantInput(context: CommandContext,
  input: Pick<TenantInput, "namespace" | "tenantId" | "tenantName"> & TimeWindowOptions & { bizIds: readonly string[] },
  plan: PluginCapabilityEvaluation): Promise<TenantInput | { skipped: string }> {
  const { namespace, tenantId, tenantName, bizIds, since, sinceTime, untilTime } = input;
  const relation = plan.facts.find(fact => fact.need.capability.scope === "relation");
  if (!relation) return createTenantInput({ namespace, tenantId, tenantName });
  const owner = await lookupOwnership(context, { namespace, bizIds, since, sinceTime, untilTime, services: relation.providers });
  if ("skipped" in owner) return owner;
  useLogger("collect:tenant").info("业务 ID 所属租户：" + owner.tenantId);
  return createTenantInput({ namespace, tenantId: owner.tenantId });
}

/** @spec Tenant selects an identity, then uses the same data.page execution and evidence as Data. */
export const tenantCommand = defineCommand<TenantInput, DataOutput, PreparedDataCommand>({
  name: "doctor tenant",
  serialize: serializeData,
  render: async (context, result) => result.output ? renderDataReport(context, result) : failureReport("doctor tenant", result),
  validate: input => {
    if (input.tenantId !== undefined && !input.tenantId.trim() || input.tenantName !== undefined && !input.tenantName.trim()) {
      throw new CommandInputError("租户 ID 或名称不能为空");
    }
    if (input.tenantId !== undefined && input.tenantName !== undefined) throw new CommandInputError("--tenant-id 与 --tenant-name 不能同时使用");
    if (!isInteractive() && !input.tenantId && !input.tenantName) throw new CommandInputError("非交互模式需要 --tenant-id 或 --tenant-name 显式指定租户");
    try { parseDataPagination(input); } catch (error) { throw new CommandInputError(error instanceof Error ? error.message : String(error)); }
  },
  prepare: async (context, input) => {
    await prepareCommandRequirements(context, { plugin: tenantCapabilities(input) });
    await prepareCommandRequirements(context, { environment: { kubernetes: true } });
    const access = await openTenantDirectoryAccess({ options: { ...input, ...commandOptions(context) }, plugin: context.plugin, commandContext: context });
    if (!access) return undefined;
    const tenant = await resolveTenant({ tenantId: input.tenantId, tenantName: input.tenantName,
      profileName: access.config.profileName, directory: access.directory, commandContext: context });
    if (!tenant) return undefined;
    return prepareDataCommand({ ...input, ...commandOptions(context), tenantId: tenant.id, tenantName: tenant.name }, context.plugin.services, context, access.executor);
  },
  run: (context, prepared) => runCollectData(prepared, context.plugin),
});
