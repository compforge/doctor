import { TENANT_OWNERSHIP } from "@compforge/doctor-plugin";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext } from "../../command";
import { commandOptions } from "../../command/options";
import { prepareCommandRequirements } from "../../command/prepare";
import { useLogger } from "../../terminal/log";
import { collectDataAssociations } from "../data/association";
import type { CollectDataCliOpts, DataFacts } from "../data/model";

type Ownership = { tenantId: string } | { skipped: string };

/**
 * @spec Every input must have a proven direct owner and the whole batch must agree.
 * @why A related object's tenant cannot establish ownership of the original request.
 * @link cli/docs/commands/collect.md
 */
function resolveOwnership(ids: readonly string[], services: readonly string[], facts: DataFacts): Ownership {
  const tenants = new Set<string>();
  const owners = new Set<string>();
  const rule = TENANT_OWNERSHIP;
  const roots = new Set(ids.map(id => id.trim()).filter(Boolean));
  for (const service of services) {
    const target = facts.services[service]?.inspect;
    if (target?.status !== "collected") return { skipped: service + " 租户归属查询不可用：" + (target?.reason ?? "缺少访问结果") };
  }
  for (const query of facts.capabilityResults) {
    if (query.identity.kind !== rule.from || !roots.has(query.identity.value)) continue;
    if (query.status !== "collected") return { skipped: query.service + " 租户归属查询失败：" + query.reason };
    for (const fact of query.result.facts) {
      if (fact.factType !== "relation" || fact.kind !== rule.kind) continue;
      if (fact.schemaVersion !== rule.schemaVersion || fact.to.kind !== rule.to || !fact.to.value.trim()) {
        return { skipped: query.service + " 返回的租户归属关系无效" };
      }
      owners.add(query.identity.value);
      tenants.add(fact.to.value);
    }
  }
  if (tenants.size > 1) return { skipped: "业务 ID 跨租户或归属冲突，请分租户采集" };
  if (!tenants.size || owners.size !== roots.size) return { skipped: "无法确认全部业务 ID 的租户归属，可显式指定 --tenant-id" };
  return { tenantId: [...tenants][0]! };
}

export async function lookupOwnership(context: CommandContext,
  input: CollectDataCliOpts & { bizIds: readonly string[]; services: readonly string[] }): Promise<Ownership> {
  await prepareCommandRequirements(context, { environment: { kubernetes: true } });
  const directory = mkdtempSync(join(tmpdir(), "doctor-ownership-"));
  const log = useLogger("collect:tenant");
  try {
    log.info("查询业务 ID 的租户归属：" + input.services.join("、"));
    const { facts, gaps } = await collectDataAssociations({ ...input, ...commandOptions(context) },
      context.plugin, context, directory, line => log.info(line), { rootsOnly: true });
    if (gaps.length) return { skipped: gaps.join("；") };
    return resolveOwnership(input.bizIds, input.services, facts);
  } catch (error) {
    context.signal.throwIfAborted();
    return { skipped: "租户归属查询失败：" + (error instanceof Error ? error.message : String(error)) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
