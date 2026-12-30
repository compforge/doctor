import { WORKLOAD_INSPECT_KIND, requireWorkloadInspectExtension, INSPECT_PROBE_KIND, requireInspectProbeExtension } from "@compforge/doctor-plugin";
import { connectionDataSources, findServiceDataSource, isFileDataSource, isLogDataSource, isSecretDataSource } from "@compforge/doctor-plugin";
import { vdbTargetProviders } from "../datasource/vdb-extension";
import { workloadProbeProviders } from "./workload-extensions";
import {
  createServiceCatalog,
  ExtensionRegistry,
  extensionNamespace,
  isToolchain,
  validateKnowledgeDeclaration,
  type PluginDefinition,
  type ServiceDefinition,
} from "@compforge/doctor-plugin";
import type { PluginManifest } from "./manifest";

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function nonEmptyArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  return value;
}

function uniqueIdRecords(value: unknown, label: string): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  for (const [index, item] of nonEmptyArray(value, label).entries()) {
    const candidate = record(item, `${label}[${index}]`);
    const id = nonEmptyString(candidate.id, `${label}[${index}].id`);
    if (result.has(id)) throw new Error(`${label} contains duplicate id '${id}'`);
    result.set(id, candidate);
  }
  return result;
}

function validateDescription(value: Record<string, unknown>, label: string): void {
  if (value.description !== undefined) nonEmptyString(value.description, `${label}.description`);
  for (const field of ["concepts", "workflows"] as const) {
    if (value[field] !== undefined) throw new Error(`${label}.${field} was removed; declare knowledge.${field}`);
  }
  if (value.knowledge !== undefined) validateKnowledgeDeclaration(value.knowledge, `${label}.knowledge`);
}

function validateService(value: unknown, index: number): ServiceDefinition {
  const service = record(value, `Plugin Service[${index}]`);
  nonEmptyString(service.name, `Plugin Service[${index}].name`);
  validateDescription(service, String(service.name));
  if (!Array.isArray(service.workloads)) {
    throw new Error(`Plugin Service '${String(service.name)}'.workloads must be an array`);
  }
  const component = record(service.component, service.name + ".component");
  nonEmptyString(component.name, service.name + ".component.name");
  const repository = record(component.repository, service.name + ".component.repository");
  nonEmptyString(repository.path, service.name + ".component.repository.path");
  const forge = record(repository.forge, service.name + ".component.repository.forge");
  nonEmptyString(forge.name, service.name + ".component.repository.forge.name");
  if (service.environment !== undefined) throw new Error(service.name + ".environment is bound by Doctor, not the Catalog");
  const workloadNames = new Set<string>();
  for (const [workloadIndex, value] of service.workloads.entries()) {
    const workload = record(value, `${service.name}.workloads[${workloadIndex}]`);
    const name = nonEmptyString(workload.name, `${service.name}.workloads[${workloadIndex}].name`);
    if (workloadNames.has(name)) throw new Error(`${service.name}.workloads contains duplicate name '${name}'`);
    workloadNames.add(name);
    const label = service.name + ".workloads." + name;
    if (workload.platform !== "kubernetes") throw new Error(label + ".platform must be kubernetes");
    if (workload.description !== undefined) nonEmptyString(workload.description, label + ".description");
    if (workload.namespace !== undefined) nonEmptyString(workload.namespace, label + ".namespace");
    if (workload.container !== undefined) nonEmptyString(workload.container, label + ".container");
    const location = record(workload.location, label + ".location");
    if (location.kind === "service" || location.kind === "resource") {
      nonEmptyString(location.name, label + ".location.name");
      if (location.kind === "resource" && !["Deployment", "StatefulSet", "DaemonSet", "Pod"].includes(String(location.resource_kind))) {
        throw new Error(label + ".location.resource_kind is unsupported");
      }
    } else if (location.kind === "labels") {
      const labels = record(location.labels, label + ".location.labels");
      if (!Object.keys(labels).length) throw new Error(label + ".location.labels must not be empty");
      for (const [key, value] of Object.entries(labels)) {
        nonEmptyString(key, label + ".location.labels key");
        if (typeof value !== "string") throw new Error(label + ".location.labels." + key + " must be a string");
      }
    } else {
      throw new Error(label + ".location.kind is unsupported");
    }
  }
  if (service.toolchain !== undefined && !isToolchain(service.toolchain)) {
    throw new Error(`Plugin Service '${String(service.name)}'.toolchain is invalid`);
  }
  if (service.dependencies !== undefined) {
    for (const [dependencyIndex, value] of nonEmptyArray(
      service.dependencies,
      `Plugin Service '${String(service.name)}'.dependencies`,
    ).entries()) {
      const dependency = record(
        value,
        `Plugin Service '${String(service.name)}'.dependencies[${dependencyIndex}]`,
      );
      nonEmptyString(dependency.id, `${service.name}.dependencies[${dependencyIndex}].id`);
      nonEmptyString(dependency.service, `${service.name}.dependencies[${dependencyIndex}].service`);
      nonEmptyString(dependency.dataSource, `${service.name}.dependencies[${dependencyIndex}].store`);
    }
  }
  if (service.capabilities !== undefined || service.contributions !== undefined) throw new Error(`${service.name}: unsupported Service API; declare extensions, dataSources and detectors`);
  if (service.configurationInspection !== undefined) throw new Error(`${service.name}.configurationInspection was removed; declare file dataSources`);
  if (service.logs !== undefined) {
    const logs = record(service.logs, `${service.name}.logs`);
    if ("default" in logs) throw new Error(`${service.name}.logs.default was replaced by the request.workloads Extension`);
  }
  if (service.detectors !== undefined) {
    for (const [detectorId, detector] of uniqueIdRecords(
      service.detectors,
      `${service.name}.detectors`,
    )) {
      if (typeof detector.detect !== "function") {
        throw new Error(`${service.name}.detectors.${detectorId}.detect must be a function`);
      }
    }
  }
  if (service.environmentProbes !== undefined) throw new Error(`${service.name}.environmentProbes was removed; register inspect.probe extensions`);
  if (service.dataSources !== undefined) {
    if (!Array.isArray(service.dataSources)) throw new Error(`${service.name}.dataSources must be an array`);
    const files = service.dataSources.filter(isFileDataSource);
    const keys = new Set<string>();
    for (const file of files) {
      const label = `${service.name}.dataSources file`;
      if (!Array.isArray(file.paths) || !file.paths.length || new Set(file.paths).size !== file.paths.length) {
        throw new Error(`${label}.paths must be a nonempty array of distinct paths`);
      }
      for (const path of file.paths) {
        nonEmptyString(path, `${label}.paths`);
        if (!path.startsWith("/") || path.includes("\0")) throw new Error(`${label}.paths must contain absolute Pod paths`);
      }
      nonEmptyString(file.clientKey, `${label}.clientKey`);
      if (keys.has(file.clientKey)) throw new Error(`${label}: duplicate clientKey`);
      keys.add(file.clientKey);
      if (!workloadNames.has(file.workload)) throw new Error(`${label}: unknown workload '${file.workload}'`);
      if (typeof file.createClient !== "function") throw new Error(`${label}.createClient must be a function`);
      record(file.access, `${label}.access`);
    }
    const named = service.dataSources.filter(source => !isFileDataSource(source));
    if (named.length) uniqueIdRecords(named, `${service.name}.dataSources`);
    for (const source of named.filter(isSecretDataSource)) {
      const label = `${service.name}.dataSources.${source.id}`;
      if (!Array.isArray(source.keys) || !source.keys.length || new Set(source.keys).size !== source.keys.length
        || source.keys.some(key => typeof key !== "string" || !/^[A-Za-z0-9._-]+$/.test(key))) {
        throw new Error(`${label}.keys must be nonempty, distinct Kubernetes data keys`);
      }
      nonEmptyString(source.clientKey, `${label}.clientKey`);
      if (keys.has(source.clientKey)) throw new Error(`${label}: duplicate clientKey`);
      keys.add(source.clientKey);
      if (typeof source.createClient !== "function") throw new Error(`${label}.createClient must be a function`);
      record(source.access, `${label}.access`);
    }
    for (const source of named.filter(isLogDataSource)) {
      const label = `${service.name}.dataSources.${source.id}`;
      nonEmptyString(source.identityKind, `${label}.identityKind`);
      nonEmptyString(source.clientKey, `${label}.clientKey`);
      if (keys.has(source.clientKey)) throw new Error(`${label}: duplicate clientKey`);
      keys.add(source.clientKey);
      if (typeof source.createClient !== "function") throw new Error(`${label}.createClient must be a function`);
      record(source.access, `${label}.access`);
    }
    const connections = named.filter(source => !isSecretDataSource(source) && !isLogDataSource(source));
    const dataSources = connections.length ? uniqueIdRecords(connections, `${service.name}.dataSources`) : new Map<string, Record<string, unknown>>();
    for (const [id, store] of dataSources) {
      if (store.description !== undefined) nonEmptyString(store.description, `${service.name}.dataSources.${id}.description`);
      const label = `${service.name}.dataSources.${id}`;
      const resolver = store.source !== undefined;
      if (store.kind === "tracedb") {
        nonEmptyString(store.backend, `${label}.backend`);
        const source = record(store.source, `${label}.source`);
        if (typeof source.resolve !== "function" || "createClient" in source) {
          throw new Error(`${label}.source must resolve a TraceDataSource before client creation`);
        }
      } else if (resolver) {
        const source = record(store.source, `${label}.source`);
        nonEmptyString(source.clientKey, `${label}.source.clientKey`);
        if (typeof source.createClient !== "function") throw new Error(`${label}.source.createClient must be a function`);
      }
      if (store.kind === "db") {
        if (store.backend !== "mysql") throw new Error(`${label}.backend must be mysql`);
        if ("envPrefix" in store) throw new Error(`${label}.envPrefix is unsupported; resolve configuration inside source`);
        if (!resolver) throw new Error(`${label}.source is required`);
        if ("inspectTarget" in store) throw new Error(`${label}.inspectTarget is unsupported; declare source`);
      }
      if (store.kind === "s3") {
        if (resolver === (store.environment !== undefined)) throw new Error(`${label} must declare exactly one of environment / source`);
        if (!resolver) record(store.environment, `${label}.environment`);
      }
      if (store.kind === "redis") {
        if (!resolver) throw new Error(`${label}.source is required`);
        if ("environment" in store) throw new Error(`${label}.environment is unsupported; resolve configuration inside source`);
      }
      if (store.kind === "vdb" && resolver && (store.configuration !== undefined)) {
        throw new Error(`${label}.source cannot be combined with inspectTarget / configuration`);
      }
      if (store.access !== undefined) record(store.access, `${label}.access`);
    }
  }
  return service as unknown as ServiceDefinition;
}

/** Validate and canonicalize the untyped ESM boundary before Core consumes a Plugin. */
export function validatePluginDefinition(value: unknown, manifest: PluginManifest): PluginDefinition {
  const definition = record(value, `Plugin ${manifest.id}@${manifest.version} definition`);
  if (definition.id !== manifest.id || definition.version !== manifest.version) {
    throw new Error(`Plugin entry identity does not match ${manifest.id}@${manifest.version}`);
  }
  validateDescription(definition, `Plugin ${manifest.id}`);
  const sourceCatalog = record(definition.services, "Plugin services");
  if (definition.extensions !== undefined) {
    if (!Array.isArray(definition.extensions)) throw new Error("Plugin extensions must be an array");
    for (const value of definition.extensions) {
      const extension = record(value, "Plugin Extension");
      if (["case.catalog", "case.produce", "case.runner.create", "case.consume"].includes(String(extension.kind))) {
        throw new Error(`${extension.kind}: contribute Cases through Service.cases`);
      }
    }
    const registry = new ExtensionRegistry();
    registry.register(extensionNamespace("plugin", manifest.id), definition.extensions);
  }
  if (definition.validateConfig !== undefined && typeof definition.validateConfig !== "function") {
    throw new Error("Plugin validateConfig must be a function");
  }
  if (!Array.isArray(sourceCatalog.services)) throw new Error("Plugin services.services must be an array");
  const services = sourceCatalog.services.map(validateService);
  const catalog = createServiceCatalog(services);
  workloadProbeProviders(catalog);
  for (const { service, extension } of catalog.extensions(WORKLOAD_INSPECT_KIND)) {
    const inspect = requireWorkloadInspectExtension(extension);
    if (!service.workloads.some(item => item.name === inspect.workload)) {
      throw new Error(service.name + "/" + extension.id + ": unknown Workload " + inspect.workload);
    }
  }
  for (const { extension } of catalog.extensions(INSPECT_PROBE_KIND)) requireInspectProbeExtension(extension);
  vdbTargetProviders(catalog);

  for (const service of services) {
    for (const [index, value] of (service.relationships ?? []).entries()) {
      const relationship = record(value, `${service.name}.relationships[${index}]`);
      if (relationship.kind !== "managed-by") {
        throw new Error(`${service.name}.relationships[${index}].kind is unsupported`);
      }
      const target = nonEmptyString(relationship.service, `${service.name}.relationships[${index}].service`);
      if (!services.some((candidate) => candidate.name === target)) {
        throw new Error(`${service.name}.relationships[${index}] references unknown Service '${target}'`);
      }
    }
    const dependencies = service.dependencies ?? [];
    const dependencyIds = new Set<string>();
    for (const dependency of dependencies) {
      const id = nonEmptyString(dependency.id, `${service.name}.dependencies.id`);
      if (dependencyIds.has(id)) {
        throw new Error(`${service.name}.dependencies contains duplicate id '${id}'`);
      }
      dependencyIds.add(id);
      const providerName = nonEmptyString(
        dependency.service,
        `${service.name}.dependencies.${id}.service`,
      );
      const provider = services.find((candidate) => candidate.name === providerName);
      if (!provider) {
        throw new Error(`${service.name}.dependencies '${id}' references unknown Service '${providerName}'`);
      }
      const storeId = nonEmptyString(
        dependency.dataSource,
        `${service.name}.dependencies.${id}.dataSource`,
      );
      const store = connectionDataSources(provider).find((candidate) => candidate.id === storeId);
      if (!store) {
        throw new Error(
          `${service.name}.dependencies '${id}' references unknown Store '${providerName}/${storeId}'`,
        );
      }
      if (store.kind !== "vdb" || store.backend !== "opensearch") {
        throw new Error(
          `${service.name}.dependencies '${id}' references unsupported Store '${providerName}/${storeId}'`
          + "；当前只支持 OpenSearch VDB",
        );
      }
    }

  }

  if (definition.model !== undefined || definition.tenant !== undefined) throw new Error("Unsupported Plugin bindings; Commands select Service Extensions by kind");
  if (definition.trace !== undefined) {
    const trace = record(definition.trace, "Plugin trace capability");
    record(trace.analysis, "Plugin trace.analysis");
    if (trace.reader !== undefined) {
      if (trace.source !== undefined) throw new Error("trace.reader and trace.source are mutually exclusive");
      const reader = record(trace.reader, "trace.reader");
      const service = nonEmptyString(reader.service, "trace.reader.service");
      if (!catalog.find(service)) throw new Error("trace.reader references unknown Service " + service);
      if ("source" in reader) throw new Error("Declare the TraceDB source on the Service and reference trace.reader.dataSource");
      const id = nonEmptyString(reader.dataSource, "trace.reader.dataSource");
      if (findServiceDataSource(catalog, service, id)?.kind !== "tracedb") {
        throw new Error(`trace.reader requires a TraceDB data source '${service}/${id}'`);
      }
      for (const key of ["maxTraces", "maxSpans"]) {
        if (!Number.isSafeInteger(reader[key]) || Number(reader[key]) <= 0) throw new Error("trace.reader requires a positive " + key);
      }
    }
    if (trace.source !== undefined) {
      const source = record(trace.source, "trace.source");
      const target = record(source.dataSource, "trace.source.dataSource");
      const serviceName = nonEmptyString(target.service, "trace.source.dataSource.service");
      const storeId = nonEmptyString(target.dataSource, "trace.source.dataSource.dataSource");
      const service = catalog.find(serviceName);
      if (!service) throw new Error(`trace.source.dataSource references unknown Service '${serviceName}'`);
      if (findServiceDataSource(catalog, serviceName, storeId)?.kind !== "vdb") {
        throw new Error(
          `trace.source.dataSource references unknown Store '${serviceName}/${storeId}'`,
        );
      }
    }
  }

  return { ...definition, services: catalog } as unknown as PluginDefinition;
}
