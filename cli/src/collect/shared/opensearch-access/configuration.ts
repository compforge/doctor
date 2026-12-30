import type { OpenSearchConnectionPlan } from "../../../datasource/opensearch/access";
export type { OpenSearchConnectionPlan } from "../../../datasource/opensearch/access";
import { KubectlExecutor, type Executor, type KubectlOptions } from "@compforge/harness-toolbox/kubernetes/executor";
import { serviceIdentity } from "@compforge/harness-toolbox/kubernetes/service";
import { parseOpenSearchEndpoint, type OpenSearchAuth } from "@compforge/harness-toolbox/search/opensearch";
import { pickOpenSearchService } from "../../../datasource/opensearch/k8s";
import type { StepInput } from "../../evidence";

const USER_KEYS = ["DOCTOR_OPENSEARCH_USER", "DOCTOR_OPENSEARCH_USERNAME"];
const PASS_KEYS = ["DOCTOR_OPENSEARCH_PASSWORD"];

export function resolveOpenSearchAuth(
  username?: string,
  password?: string,
  env: Record<string, string | undefined> = process.env,
): OpenSearchAuth {
  if (username && password) return { username, password };
  const envUser = USER_KEYS.map((key) => env[key]?.trim()).find(Boolean);
  const envPass = PASS_KEYS.map((key) => env[key]?.trim()).find(Boolean);
  if (envUser && envPass) return { username: envUser, password: envPass };
  return {};
}

/** Evidence never includes endpoint credentials. Bare endpoints retain scheme discovery in VDB config. */
export function safeOpenSearchEndpoint(value: string | undefined, field: "safeUrl" | "safeEndpoint" = "safeUrl"): string | undefined {
  if (!value) return undefined;
  try {
    return parseOpenSearchEndpoint(value)[field];
  } catch {
    return undefined;
  }
}

export interface OpenSearchConnectionConfirmation {
  connection?: OpenSearchConnectionPlan;
  evidenceTarget?: Record<string, unknown>;
  steps: StepInput[];
  failure?: { title: string; reason: string };
}

export interface ConfirmOpenSearchConnectionOptions {
  /** Doctor Host 可直接访问的稳定入口，优先级最高。 */
  endpoint?: string;
  /** 从被诊断对象配置中提取的入口，可能是 K8s Service DNS 或仅在集群内可达的地址。 */
  configuredEndpoint?: string;
  serviceName?: string;
  kube?: KubectlOptions;
}

export type OpenSearchAccessLog = (
  line: string,
  tone?: "info" | "warning",
) => void;

/**
 * 区分 Doctor Host 入口、Target 配置入口与 Service；这里只确认，不建立网络通道。
 * endpoint 是 Doctor Host 可直连的地址，configuredEndpoint 则属于当前诊断 target 的现场 Fact。
 */
export async function confirmOpenSearchConnection(
  opts: ConfirmOpenSearchConnectionOptions,
  log: OpenSearchAccessLog,
  injectedExecutor?: Executor,
): Promise<OpenSearchConnectionConfirmation> {
  const endpoint = opts.endpoint || opts.configuredEndpoint;
  let configured;
  try {
    configured = endpoint ? parseOpenSearchEndpoint(endpoint) : undefined;
  } catch (error) {
    return { steps: [], failure: {
      title: "OpenSearch endpoint 无效",
      reason: error instanceof Error ? error.message : String(error),
    } };
  }
  const identity = configured && !opts.endpoint
    ? serviceIdentity(configured.host, opts.kube?.namespace ?? "default")
    : undefined;
  if (configured && (opts.endpoint || (!opts.serviceName && !identity))) {
    return {
      connection: {
        kind: opts.endpoint ? "direct" : "target",
        endpoint: configured.safeEndpoint,
        username: configured.username,
        password: configured.password,
      },
      evidenceTarget: { endpoint: configured.safeUrl },
      steps: [],
    };
  }
  const namespace = identity?.namespace ?? opts.kube?.namespace;
  const serviceName = opts.serviceName ?? identity?.name;
  const executor = injectedExecutor ?? new KubectlExecutor({ ...(opts.kube ?? {}), namespace });
  if (!configured && !serviceName) {
    log("[collect] 未取得 OpenSearch target 配置，跨 namespace 自动发现 service…", "warning");
  } else {
    log(
      `[collect] 定位 OpenSearch service: ${namespace ? `${namespace}/` : ""}${serviceName ?? "auto"}…`,
    );
  }
  const args = namespace ? ["get", "svc", "-o", "json"] : ["get", "svc", "-A", "-o", "json"];
  const result = await executor.run(args, { timeoutMs: 30_000 });
  const step: StepInput = {
    id: "svc-discovery",
    title: "OpenSearch service 发现",
    risk: "observe",
    status: result.ok ? "ok" : "failed",
    reason: result.ok ? undefined : result.stderr.trim().split("\n")[0] || `exit=${result.exitCode}`,
    command: result.command,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
  };
  if (!result.ok) {
    return {
      steps: [step],
      failure: { title: "svc 列表获取失败", reason: step.reason ?? `exit=${result.exitCode}` },
    };
  }
  const picked = pickOpenSearchService(result.stdout, serviceName, configured?.port);
  if (!picked.ok) {
    return { steps: [step], failure: { title: "service 定位失败", reason: picked.reason } };
  }
  return {
    connection: {
      kind: "service",
      service: picked.value,
      scheme: configured?.schemeExplicit ? configured.scheme : undefined,
    },
    evidenceTarget: { service: `${picked.value.namespace}/${picked.value.name}` },
    steps: [step],
  };
}
