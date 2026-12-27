import { clientKey, type Identity } from "@compforge/harness-common";
import type { ServiceS3DataSource } from "@compforge/doctor-plugin";
import type { Executor, ExecResult } from "@compforge/harness-toolbox/kubernetes/executor";
import { serviceIdentity } from "@compforge/harness-toolbox/kubernetes/service";
import { S3DataSource, type S3Client, type S3Target } from "@compforge/harness-toolbox/s3";
import { HttpClient } from "@compforge/harness-toolbox/http";
import { DirectTransport, ServicePortForwardTransport } from "@compforge/harness-toolbox/transport";
import type { CommandContext } from "../command";
import type { KubernetesCommandConfig, PodTarget } from "../command/kubernetes-target";
import { kubernetesClientSource } from "../infra/k8s/resources";
import { borrowServiceClient } from "./client";
import { configuredValue, loadServiceRuntimeConfig } from "./runtime-config";

export interface S3SourceConfig {
  collect: KubernetesCommandConfig;
  service: string;
  capability: ServiceS3DataSource;
  target?: PodTarget;
  optionalBucket?: boolean;
}
export interface ResolvedS3Configuration {
  target?: S3Target;
  client?: S3Client;
  dataSource?: Identity;
  bucket?: string;
  bucketPrefix?: string;
  source: string;
  captures: ExecResult[];
  reason?: string;
}

/** @why Store diagnostics and object browsing must resolve the same Service connection identity. */
export async function resolveS3Configuration(command: CommandContext, config: S3SourceConfig, executor: Executor): Promise<ResolvedS3Configuration> {
  const capability = config.capability;
  if (capability.source) {
    const client = await borrowServiceClient(command, config.collect, executor, config.service, capability, capability.source);
    return { target: client.target, client: client.access, dataSource: client.dataSource, bucket: client.target.bucket,
      bucketPrefix: client.target.bucketPrefix, source: "plugin", captures: [] };
  }
  const names = capability.environment;
  if (!config.target) throw new Error("S3 DataSource 未提供 Workload 配置来源");
  const complete = (environment: Map<string, string>) => !!(
    configuredValue(environment, names.endpoint) && (config.optionalBucket || configuredValue(environment, names.bucket))
    && configuredValue(environment, names.accessKey) && configuredValue(environment, names.secretKey)
  );
  const runtime = await loadServiceRuntimeConfig(executor, config.target, complete);
  if (!complete(runtime.environment)) return {
    source: runtime.source, captures: runtime.captures,
    reason: runtime.reason ?? `Service '${config.service}' 当前未提供完整 S3 endpoint/bucket/credential，S3 Store 未启用`,
  };
  const endpoint = new URL(configuredValue(runtime.environment, names.endpoint)!);
  endpoint.username = ""; endpoint.password = "";
  const style = names.addressStyle ? configuredValue(runtime.environment, names.addressStyle)?.toLowerCase() : undefined;
  return {
    source: runtime.source, captures: runtime.captures,
    bucket: configuredValue(runtime.environment, names.bucket),
    bucketPrefix: names.bucketPrefix ? configuredValue(runtime.environment, names.bucketPrefix) : undefined,
    target: {
      endpoint: endpoint.toString(), region: configuredValue(runtime.environment, names.region) ?? "us-east-1",
      credentials: { accessKeyId: configuredValue(runtime.environment, names.accessKey)!,
        secretAccessKey: configuredValue(runtime.environment, names.secretKey)! },
      forcePathStyle: style === "path" || style === "true" || style === undefined,
    },
  };
}

/** Only route TCP; preserve the original Host for SigV4 and TLS. Root clients own disposal. */
export async function prepareS3Access(command: CommandContext, collect: KubernetesCommandConfig, target: S3Target, contributedClient?: S3Client) {
  const endpoint = new URL(target.endpoint);
  endpoint.username = ""; endpoint.password = "";
  if (contributedClient) return { client: contributedClient, channel: "plugin" as const, endpoint: endpoint.toString() };
  const identity = serviceIdentity(endpoint.hostname, collect.kubernetes.namespace);
  let channel: "direct" | "service-port-forward" = "direct";
  let transport: DirectTransport | ServicePortForwardTransport;
  let key: string;
  if (identity) {
    const kube = { namespace: identity.namespace, kubeconfig: collect.kubernetes.kubeconfig, context: collect.kubernetes.context };
    const provider = ServicePortForwardTransport.provider(kubernetesClientSource(kube), identity.namespace);
    key = provider.clientKey;
    transport = await command.clients.get(provider);
    channel = "service-port-forward";
  } else {
    const provider = DirectTransport.provider();
    key = provider.clientKey;
    transport = await command.clients.get(provider);
  }
  const dataSource = new S3DataSource(target, {
    concurrency: 4, connectTimeoutMs: 10_000, requestTimeoutMs: 10_000,
  }, { key, transport });
  const client = await command.clients.get(dataSource);
  const httpTarget = { endpoint: endpoint.toString(), ca: target.ca };
  const limits = { concurrency: 4, connectTimeoutMs: 10_000, requestTimeoutMs: 10_000, maxResponseBytes: 4 * 1024 * 1024 };
  // @rule Provider HTTP and S3 borrow the same route; endpoint remains protocol identity, never a local dial URL.
  const http = await command.clients.get({ clientKey: clientKey("s3-provider-http", { target: httpTarget, route: key, limits }),
    createClient: (_clients, signal) => new HttpClient(httpTarget, transport, limits, { signal }) });
  return { client, dataSource, http, transport, channel, endpoint: endpoint.toString() };
}
