import { validateWorkloadDeclaration } from "./workload";
import { validateEndpoint } from "@compforge/harness-toolbox/endpoint";
import { validateServiceResource } from "./resource";
import { connectionDataSources } from "./datasource";
import { validateKnowledgeDeclaration } from "./knowledge";
import { validateExtension, type RegisteredExtension } from "./extension";
import type { ServiceDefinition } from "./service";
import { validateCaseSource, validateCaseRef, type ServiceCaseRef } from "./cases";

/** 只负责 Service 身份和通用 capability 查询；具体 capability 语义由其消费方拥有。 */
export class ServiceCatalog<T extends ServiceDefinition = ServiceDefinition> {
  private readonly identities = new Map<string, T>();

  constructor(readonly services: readonly T[]) {
    const names = services.map((service) => service.name);
    if (new Set(names).size !== names.length) throw new Error("Service Catalog 包含重复名称");
    const operationIds = new Set<string>();
    for (const service of services) {
      if (service.operations !== undefined && !Array.isArray(service.operations)) throw new Error(`${service.name}.operations must be an array`);
      for (const operation of service.operations ?? []) {
        if (!operation || typeof operation.id !== "function" || operation.serviceName !== service.name) throw new Error(`${service.name}: invalid Operation owner`);
        const id = operation.id();
        if (operationIds.has(id)) throw new Error(`Duplicate Operation: ${id}`);
        operationIds.add(id);
      }
    }
    for (const { service, operation } of this.operations()) {
      for (const field of ["calls", "mayCalls"] as const) {
        const targets = operation[field];
        if (targets !== undefined && (!Array.isArray(targets) || targets.some(target => typeof target !== "string" || !target))) {
          throw new Error(`${service.name}: ${operation.id()}.${field} must be an array of Operation IDs`);
        }
        for (const target of targets ?? []) {
          if (!operationIds.has(target)) throw new Error(`Unknown downstream Operation: ${target} (${operation.id()}.${field})`);
        }
      }
    }
    const resourceKinds = new Map<string, string>();
    for (const service of services) this.identities.set(service.name, service);
    for (const service of services) {
      if ("configurationInspection" in service) throw new Error(`${service.name}.configurationInspection was removed; declare file dataSources`);
      if (service.knowledge !== undefined) validateKnowledgeDeclaration(service.knowledge, `${service.name}.knowledge`);
      if (service.upstream !== undefined && (!Array.isArray(service.upstream)
        || service.upstream.some(name => typeof name !== "string" || !name.trim()))) {
        throw new Error(`${service.name}.upstream must be an array of non-empty canonical Service names`);
      }
      if (service.aliases !== undefined && !Array.isArray(service.aliases)) {
        throw new Error(`Service '${service.name}'.aliases must be an array`);
      }
      for (const alias of service.aliases ?? []) {
        if (typeof alias !== "string" || !alias || /[\s,]/.test(alias)) {
          throw new Error(`Service '${service.name}'.aliases must contain non-empty names without whitespace or commas`);
        }
        const owner = this.identities.get(alias);
        if (owner) throw new Error(`Service alias '${alias}' for '${service.name}' conflicts with '${owner.name}'`);
        this.identities.set(alias, service);
      }
      if (service.extensions !== undefined && !Array.isArray(service.extensions)) throw new Error(`${service.name}.extensions must be an array`);
      const extensionIds = new Set<string>();
      for (const extension of (service.extensions ?? [])) {
        if (["case.catalog", "case.produce", "case.runner.create", "case.consume"].includes(extension.kind)) {
          throw new Error(`${service.name}: ${extension.kind} is not a Service Extension; use Service.cases and healthcheck.*`);
        }
        validateExtension(extension);
        // The host resolves omitted namespaces once the Plugin identity is known.
        const key = JSON.stringify([extension.namespace ?? null, extension.id]);
        if (extensionIds.has(key)) throw new Error(`${service.name}: duplicate Extension id '${extension.id}'`);
        extensionIds.add(key);
      }
      if (service.resources !== undefined && !Array.isArray(service.resources)) throw new Error(`${service.name}.resources must be an array`);
      const resources = new Set<string>();
      for (const binding of service.resources ?? []) {
        validateServiceResource(binding);
        if (resources.has(binding.resource.id)) throw new Error(`${service.name}: duplicate Resource ${binding.resource.id}`);
        const kind = resourceKinds.get(binding.resource.id);
        if (kind !== undefined && kind !== binding.resource.kind) throw new Error(`Conflicting kind for Resource ${binding.resource.id}`);
        resourceKinds.set(binding.resource.id, binding.resource.kind);
        resources.add(binding.resource.id);
      }
      const workloads = service.workloads.map((workload) => workload.name);
      if (service.cases !== undefined && !Array.isArray(service.cases)) throw new Error(`${service.name}.cases must be an array`);
      if (service.endpoints !== undefined && !Array.isArray(service.endpoints)) throw new Error(`${service.name}.endpoints must be an array`);
      const endpointNames = new Set<string>();
      for (const { endpoint, name, description, workload } of service.endpoints ?? []) {
        if (!endpoint || typeof endpoint.id !== "function") throw new Error(`${service.name}: invalid Endpoint declaration`);
        validateEndpoint(endpoint);
        if (name !== undefined) {
          if (typeof name !== "string" || !name.trim() || endpointNames.has(name)) throw new Error(`${service.name}: invalid or duplicate Endpoint name`);
          endpointNames.add(name);
        }
        if (description !== undefined && typeof description !== "string") throw new Error(`${service.name}: Endpoint description must be a string`);
        if (workload !== undefined) validateWorkloadDeclaration(workload);
      }

      const sources = new Set<string>();
      for (const source of service.cases ?? []) {
        validateCaseSource(source);
        if (source.operation !== undefined && this.operation(source.operation).service.name !== service.name) throw new Error(`${service.name}: Case source Operation must belong to its Service`);
        if (sources.has(source.id)) throw new Error(`${service.name}: duplicate Case source '${source.id}'`);
        sources.add(source.id);
      }
      for (const source of connectionDataSources(service)) {
        if (source.kind === "s3" && !!source.source === !!source.environment) {
          throw new Error(`${service.name}/${source.id}: source 与 environment 配置映射必须且只能声明一个`);
        }
        if (source.kind === "redis" && (!source.source || "environment" in source)) {
          throw new Error(`${service.name}/${source.id}: Redis 必须声明 source，不支持 environment 配置映射`);
        }
        if (source.kind === "vdb" && source.source && (source.configuration)) {
          throw new Error(`${service.name}/${source.id}: source 不能同时声明其它配置解析入口`);
        }
      }
      if (new Set(workloads).size !== workloads.length) {
        throw new Error(`Service '${service.name}' 包含重复 Workload 名称`);
      }
    }
  }

  /** Open discovery; the consumer owns domain validation and multi-provider selection. */
  extensions(kind: string): { service: T; extension: RegisteredExtension }[] {
    return this.services.flatMap(service => (service.extensions ?? [])
      .filter(extension => extension.kind === kind).map(extension => ({ service, extension })));
  }

  find(name: string): T | undefined {
    return this.identities.get(name);
  }

  resourceSources() {
    return this.services.flatMap(service => (service.resources ?? []).map(binding => ({ service, binding })));
  }

  operations() {
    return this.services.flatMap(service => (service.operations ?? []).map(operation => ({ service, operation })));
  }

  operation(id: string) {
    const found = this.operations().find(item => item.operation.id() === id);
    if (!found) throw new Error(`Missing Service Operation: ${id}`);
    return found;
  }

  caseSources() {
    return this.services.flatMap(service => (service.cases ?? []).map(source => ({ service, source })));
  }

  caseSource(ref: ServiceCaseRef) {
    validateCaseRef(ref);
    const service = this.find(ref.service);
    const source = service?.cases?.find(source => source.id === ref.source);
    if (!service || !source) throw new Error(`Missing Service Case source: ${ref.service}/${ref.source}`);
    return { service, source };
  }

  /** Resolve input synonyms and deduplicate by canonical identity before scheduling or recording evidence. */
  resolveNames(names: readonly string[]): string[] {
    return [...new Set(names.map(name => {
      const service = this.find(name);
      if (!service) throw new Error(`Unknown Service '${name}'`);
      return service.name;
    }))];
  }

}

/**
 * @spec 构造保留 Service 原始类型的 Catalog，标准名和 aliases 共享无歧义的命名空间
 * @case id=unique_service_names,desc=`注册重名 Service`,input=`两个相同 name 的 Service`,expect=`构造失败`,forbid=`静默覆盖已有 Service`
 * @see {@link packages/plugin/tests/service.test.ts}
 * @rule Service name 是 Plugin 内稳定身份，不能用数组顺序消解冲突
 */
export function createServiceCatalog<const T extends readonly ServiceDefinition[]>(
  services: T,
): ServiceCatalog<T[number]> {
  return new ServiceCatalog(services);
}
