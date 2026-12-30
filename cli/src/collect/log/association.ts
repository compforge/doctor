import { COLLECT_WINDOW_KIND, type ServiceCatalog, type PluginDefinition } from "@compforge/doctor-plugin";
import type { Executor } from "@compforge/harness-toolbox/kubernetes/executor";
import type { CommandContext } from "../../command";
import { collectDataAssociations } from "../data/association";
import { dataProviders } from "../data/extensions";
import { dataServicesForBizQuery } from "../data/config";
import type { CollectDataCliOpts } from "../data/model";

/** Select only producers that can supply a declared log identity edge or window, including upstream identities. */
export function logAssociationServices(catalog: ServiceCatalog, selected: readonly string[]): string[] {
  const reachable = new Set(dataServicesForBizQuery(catalog));
  const providers = dataProviders(catalog).filter(provider => reachable.has(provider.name));
  const wanted = new Set(selected.flatMap(name => Object.entries(catalog.find(name)?.logs?.identityRelations ?? {})
    .flatMap(([from, to]) => [from, ...to])));
  const needed = new Set(providers.filter(provider => selected.includes(provider.name)
    && provider.extension.provides.includes(COLLECT_WINDOW_KIND)).map(provider => provider.name));
  let changed = true;
  while (changed) {
    changed = false;
    for (const provider of providers) {
      if (!needed.has(provider.name) && !provider.extension.expands?.some(kind => wanted.has(kind))) continue;
      needed.add(provider.name);
      for (const kind of provider.extension.accepts) {
        if (!wanted.has(kind)) { wanted.add(kind); changed = true; }
      }
    }
  }
  return providers.filter(provider => needed.has(provider.name)).map(provider => provider.name);
}

export function collectLogAssociations(opts: CollectDataCliOpts, plugin: PluginDefinition,
  command: CommandContext, executor: Executor, directory: string, log: (line: string) => void) {
  const services = logAssociationServices(plugin.services, opts.services ?? []);
  return collectDataAssociations({ ...opts, services }, plugin, command, directory, log, { executor });
}
