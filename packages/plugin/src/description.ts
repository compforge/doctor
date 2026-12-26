import { connectionDataSources, fileDataSources, logDataSources, secretDataSources } from "./datasource";
import { requireDataIdExtension, type DataIdExtension } from "./extension";
import type { CapabilityAccess } from "./kubernetes";
import type { ServiceDefinition } from "./service";
import type { ServiceDataSourceKind } from "./datasource";
import type { Workload } from "./workload";

/** A serializable declaration view, never a report of observed availability. */
export interface ServiceDescription extends Pick<ServiceDefinition, "name" | "description" | "knowledge" | "upstream"> {
  aliases: string[];
  detectors: string[];
  extensions?: { id: string; kind: string; description?: string }[];
  cases?: { id: string; description?: string; produce: boolean; runner: boolean }[];
  resources?: { resource: import("./resource").Resource; relationship: "manages" | "uses" }[];
  details: {
    workloads: Workload[];
    dependencies: { id: string; service: string; dataSource: string }[];
    dataSources: ({ id: string; kind: ServiceDataSourceKind; backend: string; description?: string }
      | { kind: "log"; id: string; identityKind: string; description?: string }
      | { kind: "secret"; id: string; keys: readonly string[]; description?: string }
      | { kind: "file"; paths: readonly string[]; workload: string; description?: string })[];
    inspect?: Pick<DataIdExtension, "description" | "limitations" | "accepts" | "provides" | "expands" | "dataSource">;
    access: { owner: string; requirements: CapabilityAccess }[];
  };
}

function describeAccess(access: CapabilityAccess): CapabilityAccess {
  return {
    kubernetes: (access.kubernetes ?? []).map(({ rule, requirement, purpose, fallback }) => ({
      rule: {
        verb: rule.verb,
        resource: rule.resource,
        resourceName: rule.resourceName,
        namespace: rule.namespace,
        allNamespaces: rule.allNamespaces,
      },
      requirement, purpose, fallback,
    })),
  };
}

/**
 * @spec Project static declarations without invoking resolvers, factories, Inspect, Probe or Detector handlers.
 * @why Explicit field selection excludes endpoints, configuration and executable objects across the Plugin boundary.
 * @rule accepts describes input Identity kinds; provides/expands describe possible outputs, not guaranteed results.
 */
export function describeService(service: ServiceDefinition): ServiceDescription {
  const factsExtension = service.extensions?.find(extension => extension.kind === "data.id");
  const inspect = factsExtension ? requireDataIdExtension(factsExtension) : undefined;
  const access: ServiceDescription["details"]["access"] = [];
  for (const extension of service.extensions ?? []) {
    access.push({ owner: `extensions.${extension.id}`, requirements: describeAccess(extension.access) });
  }
  for (const dataSource of connectionDataSources(service)) {
    if (dataSource.access !== undefined) {
      access.push({ owner: `dataSources.${dataSource.id}`, requirements: describeAccess(dataSource.access) });
    }
  }
  for (const source of fileDataSources(service)) {
    access.push({ owner: `dataSources.${source.workload}:${source.clientKey}`, requirements: describeAccess(source.access) });
  }
  for (const source of [...secretDataSources(service), ...logDataSources(service)]) {
    access.push({ owner: `dataSources.${source.id}`, requirements: describeAccess(source.access) });
  }
  for (const source of service.cases ?? []) {
    for (const operation of ["produce", "runner"] as const) {
      if (source[operation]) access.push({ owner: `cases.${source.id}.${operation}`, requirements: describeAccess(source[operation].access) });
    }
  }
  for (const binding of service.resources ?? []) {
    access.push({ owner: `resources.${binding.resource.id}.observe`, requirements: describeAccess(binding.observe.access) });
  }
  return {
    name: service.name,
    ...(service.resources?.length ? { resources: service.resources.map(({ resource, relationship }) => ({
      resource: { id: resource.id, kind: resource.kind, name: resource.name, description: resource.description }, relationship,
    })) } : {}),
    aliases: [...(service.aliases ?? [])],
    description: service.description,
    knowledge: service.knowledge,
    upstream: service.upstream,
    detectors: (service.detectors ?? []).map(item => item.id),
    ...(service.cases?.length ? { cases: service.cases.map(source => ({ id: source.id, description: source.description,
      produce: Boolean(source.produce), runner: Boolean(source.runner) })) } : {}),
    ...(service.extensions?.length ? { extensions: service.extensions.map(({ id, kind, description }) => ({ id, kind, description })) } : {}),
    details: {
      workloads: service.workloads.map(({ name, description, platform, namespace, location, container }) => ({
        name, description, platform, namespace, container,
        location: location.kind === "labels"
          ? { kind: location.kind, labels: { ...location.labels } }
          : location.kind === "resource"
            ? { kind: location.kind, resource_kind: location.resource_kind, name: location.name }
            : { kind: location.kind, name: location.name },
      })),
      dependencies: (service.dependencies ?? []).map(({ id, service, dataSource }) => ({ id, service, dataSource })),
      dataSources: [...connectionDataSources(service).map(({ id, kind, backend, description }) => ({ id, kind, backend, description })),
        ...logDataSources(service).map(({ id, identityKind, description }) => ({ kind: "log" as const, id, identityKind, description })),
        ...secretDataSources(service).map(({ id, keys, description }) => ({ kind: "secret" as const, id, keys: [...keys], description })),
        ...fileDataSources(service).map(({ paths, workload, description }) => ({ kind: "file" as const, paths: [...paths], workload, description }))],
      inspect: inspect ? {
        description: inspect.description,
        limitations: [...(inspect.limitations ?? [])],
        accepts: [...inspect.accepts],
        provides: [...inspect.provides],
        expands: [...(inspect.expands ?? [])],
        dataSource: inspect.dataSource,
      } : undefined,
      access,
    },
  };
}
