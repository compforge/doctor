import { connectionDataSources, requireDataIdExtension, requireDataPageExtension, supportsLogs, type PluginDefinition } from "@compforge/doctor-plugin";

export type PluginCapabilityRequirement = "required" | "preferred";

export type PluginCapabilityReference =
  | { scope: "resource"; name: "dataSources" | "logs" | "cases" | "resources" }
  | { scope: "extension"; name: string; supportsTenant?: boolean }
  | { scope: "relation"; name: string; from: string; to: string };

export interface PluginCapabilityNeed {
  capability: PluginCapabilityReference;
  requirement: PluginCapabilityRequirement;
  purpose: string;
  fallback?: string;
}

/** Command 依赖 Doctor Host 已加载的 Plugin，并声明自身需要的业务语义。 */
export interface PluginCapabilityContract {
  command: string;
  needs: readonly PluginCapabilityNeed[];
}

export interface PluginCapabilityFact {
  need: PluginCapabilityNeed;
  available: boolean;
  providers: readonly string[];
}

export interface PluginCapabilityEvaluation {
  plugin?: PluginDefinition;
  contract: PluginCapabilityContract;
  facts: readonly PluginCapabilityFact[];
  runnable: boolean;
}

export function pluginCapabilityLabel(capability: PluginCapabilityReference): string {
  if (capability.scope === "extension" && capability.supportsTenant) return "extension.data.page (supportsTenant)";
  return `${capability.scope}.${capability.name}`;
}

function capabilityProviders(
  plugin: PluginDefinition | undefined,
  capability: PluginCapabilityReference,
): readonly string[] {
  if (!plugin) return [];
  if (capability.scope === "relation") {
    return plugin.services.extensions("data.id").flatMap(({ service, extension }) => {
      const provider = requireDataIdExtension(extension);
      return provider.accepts.includes(capability.from) && provider.expands?.includes(capability.to) ? [service.name] : [];
    });
  }
  if (capability.scope === "extension") {
    const providers = plugin.services.extensions(capability.name);
    return [...new Set(providers.filter(item => !capability.supportsTenant || requireDataPageExtension(item.extension).supportsTenant)
      .map(item => item.service.name))];
  }
  return plugin.services.services.filter(service => capability.name === "dataSources" ? connectionDataSources(service).length > 0
    : capability.name === "resources" ? Boolean(service.resources?.length)
    : capability.name === "cases" ? Boolean(service.cases?.length) : supportsLogs(service)).map(service => service.name);
}

export function evaluatePluginCapabilities(
  plugin: PluginDefinition | undefined,
  contract: PluginCapabilityContract,
): PluginCapabilityEvaluation {
  const facts = contract.needs.map((need): PluginCapabilityFact => {
    const providers = capabilityProviders(plugin, need.capability);
    return { need, providers, available: providers.length > 0 };
  });
  return {
    plugin,
    contract,
    facts,
    runnable: plugin !== undefined && facts.every(
      (fact) => fact.need.requirement !== "required" || fact.available,
    ),
  };
}
