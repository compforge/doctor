import { traceStep } from "../../command/execution-trace";
import { resolveRequestWorkloads } from "../request-workloads";
import { gapMessages } from "../evidence-gaps";
import { inspectCollectionScope } from "./model";
import { bindKubernetesEnvironment } from "../../infra/k8s/environment";
import { kubernetesClientSource, resourceReader, executorResourceReader, snapshotResourceReader } from "../../infra/k8s/resources";
import type { PluginDefinition } from "@compforge/doctor-plugin";
import { KubectlExecutor, type Executor } from "@compforge/harness-toolbox/kubernetes/executor";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportError } from "../../app/error-report";
import { DOCTOR_CLI_VERSION } from "../../app/version";
import type { CommandContext } from "../../command";
import { CommandStatus, commandOutcome, resolveKubernetesCommandContext, type CommandResult } from "../../command";
import { workloadInspects } from "./fact/workload";
import { withEvidence } from "../../command/state";
import { immutableServiceEvidence } from "../../plugin/evidence";
import {
  enforceKubernetesAccess,
  requireKubernetesChannel,
} from "../../terminal/kubernetes-access";

import { useLogger } from "../../terminal/log";
import { runCollect } from "../engine";
import { EvidenceBundle } from "../evidence";
import { collectCommandOutcome, collectEvidenceOutcome, type CollectEvidenceStatus } from "../outcome";
import { recordFailureBundle } from "../output/failure-bundle";
import {
  detectInspectEvidenceGaps,
  buildInspectEvidence,
  makeInspectDetectors,
  projectInspectServiceFacts,
  searchInspectFields,
} from "./detector";
import { containerEnvironmentTargets, makeServiceTargetsInspect } from "./fact/inspect";
import type {
  CollectInspectCliOpts,
  InspectConfig,
  InspectCommandContext,
  InspectDiagnosis,
  InspectFacts
} from "./model";
import {
  resolveInspectConfig,
  resolveInspectDependencySelection,
  resolveInspectDeploymentSelection,
  resolveInspectServiceSelection,
} from "./options";
import { makeInspectProbes } from "./probe";
import { buildInspectSummary } from "./render";

export * from "./detector";
export * from "./model";
export * from "./options";
export * from "./probe";
export * from "./render";

/** commander 入口只编排目标选择、Inspect、Probe、Evidence/Detector 与交付。 */
export async function runCollectInspect(
  opts: CollectInspectCliOpts,
  plugin: PluginDefinition,
  commandContext: CommandContext,
  injectedExecutor?: Executor,
): Promise<CommandResult<void>> {
  const startedAt = new Date().toISOString();
  let resolved: InspectConfig | undefined;
  try {
    resolved = await resolveInspectConfig(opts, plugin, commandContext, injectedExecutor);
  } catch (error) {
    useLogger().error(`${error instanceof Error ? error.message : String(error)}`);
    return commandOutcome(2);
  }
  if (!resolved) {
    useLogger("collect").warn("已取消");
    return commandOutcome(130);
  }
  let config = resolved;
  const executor = injectedExecutor ?? new KubectlExecutor(config.kube);
  if (!injectedExecutor) {
    await requireKubernetesChannel({
      executor,
      profileName: config.profileName,
      kubeconfigSource: config.kube.kubeconfig ? "resolved" : "kubectl-default",
      commandContext,
    });
  }
  useLogger("collect").info(`namespace: ${config.namespace}（${config.namespaceSource}）`);
  const authorization = resolveKubernetesCommandContext(executor, commandContext).access;
  let services;
  try {
    services = await traceStep("inspect.selection", { selection: "services" },
      () => resolveInspectServiceSelection({ config, catalog: plugin.services, executor }),
      value => value === undefined ? "cancelled" : "ok");
  } catch (error) {
    useLogger().error(`${error instanceof Error ? error.message : String(error)}`);
    return commandOutcome(2);
  }
  if (!services) {
    useLogger("collect").warn("已取消");
    return commandOutcome(130);
  }
  config = { ...config, services };
  const requestWorkloads = opts.bizId
    ? await resolveRequestWorkloads(commandContext, plugin.services, opts.bizId, executor, config.kube) : undefined;
  if (requestWorkloads) {
    // An incomplete lookup cannot authorize a broad static fallback for a possible foreign owner.
    if (requestWorkloads.gaps.length) {
      services = services.filter(name => requestWorkloads.owners.has(name) && (
        requestWorkloads.catalog.find(name)!.workloads.length || requestWorkloads.results.some(result => result.service === name)
      ));
      if (services.length) config = { ...config, services };
    }
    plugin = { ...plugin, services: requestWorkloads.catalog };
  }
  const selectedDefinitions = services.map((name) => plugin.services.find(name)!);
  const includeDeploymentConfig = await traceStep("inspect.selection", { selection: "deployment-config" },
    () => resolveInspectDeploymentSelection({ config }), value => value === undefined ? "cancelled" : "ok");
  if (includeDeploymentConfig === undefined) {
    useLogger("collect").warn("已取消");
    return commandOutcome(130);
  }
  config = { ...config, includeDeploymentConfig };
  useLogger().info(includeDeploymentConfig
      ? "[collect] Deployment Env/ConfigMap：纳入采集\n"
      : "[collect] Deployment Env/ConfigMap：未纳入本次采集范围");
  const includeDependencies = await traceStep("inspect.selection", { selection: "dependencies" },
    () => resolveInspectDependencySelection({ config }), value => value === undefined ? "cancelled" : "ok");
  if (includeDependencies === undefined) {
    useLogger("collect").warn("已取消");
    return commandOutcome(130);
  }
  config = { ...config, includeDependencies };
  useLogger().info(includeDependencies
      ? "[collect] 应用依赖及版本：纳入采集\n"
      : "[collect] 应用依赖及版本：未纳入本次采集范围");
  const stagingRoot = mkdtempSync(join(tmpdir(), "doctor-inspect-"));
  const staging = join(stagingRoot, config.reportName);
  commandContext.artifacts.add({ command: "inspect", path: staging });
  const bundle = new EvidenceBundle(staging);
  for (const result of requestWorkloads?.results ?? []) {
    const provider = `${result.service}/${result.provider}`;
    const step = {
      id: `request-workloads-${provider}`, title: `${provider} 请求 Workload 定位`, risk: "observe" as const, status: "ok" as const,
      startedAt: result.startedAt, observedAt: result.observedAt, durationMs: result.durationMs,
      output: JSON.stringify({ bizId: opts.bizId, provider, workloads: result.workloads }), ext: "json",
    };
    // An empty association answers this request. A selected target still needs to be read.
    if (services.includes(result.service) && !result.workloads.length && !plugin.services.find(result.service)?.workloads.length) bundle.addResult(step);
    else bundle.addStep(step);
  }
  for (const [index, { timing, ...failure }] of (requestWorkloads?.gaps ?? []).entries()) {
    const provider = timing ? `${timing.service}/${timing.provider}` : undefined;
    bundle.addResult({
      id: `request-workloads-${provider ?? index + 1}`,
      title: provider ? `${provider} 请求 Workload 定位` : "请求 Workload 定位",
      service: timing?.service, startedAt: timing?.startedAt, observedAt: timing?.observedAt, durationMs: timing?.durationMs,
      risk: "observe", status: "failed", ...failure,
    });
  }
  const log = (line: string) => useLogger().info(`${line}`);
  let facts: Readonly<Partial<InspectFacts>> | undefined;
  let diagnosis: InspectDiagnosis | undefined;
  let diagnosisFailure: string | undefined;
  const outcome = () => collectEvidenceOutcome(bundle.getSteps().flatMap(step => step.evidence ?? []));
  const writeCollection = (evidence?: CollectEvidenceStatus) => bundle.writeCollection({
    evidence,
    doctorVersion: DOCTOR_CLI_VERSION,
    target: {
      namespace: config.namespace,
      services: config.services.join(","),
      biz_id: opts.bizId,
    },
    inspectionFacts: facts ? {
      serviceTargets: facts.serviceTargets,
      deploymentConfiguration: facts.deploymentConfiguration,
      dependencyTargets: facts.dependencyTargets,
      lifecycleSignals: facts.lifecycleSignals,
      ...(facts.workloadFacts && { workloadFacts: facts.workloadFacts }),
    } : {},
    params: {
      time_window: config.timeWindow,
      services: config.services,
      deployment_config: config.includeDeploymentConfig,
      search: config.search,
      field: config.field,
      dependencies: config.includeDependencies,
      output_format: config.format,
    },
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  const fail = (reason: string): CommandResult<void> => {
    bundle.settle(reason);
    bundle.writeSummary(`# Service Inspect 失败\n\n${reason}\n`);
    writeCollection(outcome().evidence);
    recordFailureBundle({
      bundleDir: staging,
      collectCode: 1,
      reason,
    });
    return { status: CommandStatus.Failed, artifacts: [], reason };
  };

  if (requestWorkloads?.gaps.length && !services.length) {
    return fail(requestWorkloads.gaps.map(gap => gap.reason).join("；"));
  }
  const scope = inspectCollectionScope(config);
  const deploymentNeeds = scope.deployment ? [{
    requirement: "preferred" as const,
    rule: { verb: "list" as const, resource: "deployments.apps" },
    purpose: "读取 Deployment Container/env 声明",
    fallback: "权限缺失时仍交付 Pod 证据，Env 配置标记为缺失",
  }, {
    requirement: "preferred" as const,
    rule: { verb: "list" as const, resource: "configmaps" },
    purpose: "读取 Deployment 引用的 ConfigMap",
    fallback: "权限缺失时仍交付 Pod 证据，ConfigMap 配置标记为缺失",
  }] : [];
  const environmentNeeds = (scope.env || scope.clock) ? [{
    requirement: "preferred" as const,
    rule: { verb: "get" as const, resource: "pods/exec" },
    purpose: scope.clock ? "逐个 Pod 的业务 Container 采集时钟和实际环境变量" : "逐个 Pod 的业务 Container 读取实际环境变量",
    fallback: "无法读取时保留对应 Pod 的证据缺口",
  }] : [];
  const dependencyNeeds = scope.dependencies ? [{
    requirement: "preferred" as const,
    rule: { verb: "create" as const, resource: "pods/exec" },
    purpose: "进入每个不同业务镜像的代表 Container 采集应用依赖及版本",
    fallback: "权限缺失时仍交付 Pod 与 Env 配置，依赖清单标记为缺失",
  }] : [];
  await enforceKubernetesAccess(authorization, {
    namespace: config.namespace,
    command: "doctor inspect",
    needs: [
      ...deploymentNeeds,
      ...(!opts.bizId || selectedDefinitions.some(service => service.workloads.some(workload =>
        workload.location.kind !== "resource" || workload.location.resource_kind !== "Pod")) ? [{
        requirement: "preferred" as const,
        rule: { verb: "list" as const, resource: "pods" },
        purpose: "统计所选 Service 的 Pod、镜像与 Container 资源声明",
        fallback: "权限缺失时仍交付 Env 配置，Pod 运行态标记为缺失",
      }] : []),
      ...(scope.event ? [{
        requirement: "preferred" as const,
        rule: { verb: "list", resource: "events" },
        purpose: "关联所选 Workload 的探针失败、重启与扩缩容事件",
        fallback: "权限缺失时仍交付 Pod 运行态，事件关联标记为缺失",
      }] : []),
      ...(scope.hpa ? [{
        requirement: "preferred" as const,
        rule: { verb: "list", resource: "horizontalpodautoscalers.autoscaling" },
        purpose: "识别所选 Workload 的 HPA 与近期扩缩",
        fallback: "权限缺失时不影响其它证据",
      }] : []),
      ...(selectedDefinitions.some((service) => service.workloads.some(
        (workload) => workload.location.kind === "service",
      )) ? [{
        requirement: "preferred" as const,
        rule: { verb: "list" as const, resource: "services" },
        purpose: "解析所选 Workload 声明的 Kubernetes Service",
        fallback: "仅 Pod selector Workload 可继续解析",
      }] : []),
      ...selectedDefinitions.flatMap(service => service.workloads.flatMap(workload => {
        if (workload.location.kind === "labels" || (workload.namespace && workload.namespace !== config.namespace)) return [];
        const resource = workload.location.kind === "service" ? "services" : {
          Deployment: "deployments.apps", StatefulSet: "statefulsets.apps",
          DaemonSet: "daemonsets.apps", Pod: "pods",
        }[workload.location.resource_kind];
        return [{
          requirement: "preferred" as const,
          rule: { verb: "get" as const, resource, resourceName: workload.location.name },
          purpose: `解析 ${service.name}/${workload.name} 声明的资源`,
          fallback: "目标不可读时记录 Workload unavailable",
        }];
      })),
      ...environmentNeeds,
      ...dependencyNeeds,
    ],
  });

  const clusterKube = injectedExecutor ? config.kube
    : bindKubernetesEnvironment(config.kube, (await commandContext.environment(executor)).environment);
  const kubernetes = await commandContext.clients.get(kubernetesClientSource(clusterKube, injectedExecutor));
  const ctx: InspectCommandContext = {
    command: commandContext,
    config,
    executor,
    authorization,
    resources: snapshotResourceReader(injectedExecutor ? executorResourceReader(executor, config.namespace, commandContext.signal)
      : resourceReader(kubernetes, commandContext.signal)),
    exec: (target, command, options) => kubernetes.exec(config.namespace, target, command, options),
    bundle,
    log,
  };

  let probesPlanned = false;
  try {
    const execution = await runCollect({
      ctx,
      config,
      signal: commandContext.signal,
      checkpointPartialFacts: snapshot => { facts = snapshot; writeCollection(); },
      inspects: [makeServiceTargetsInspect(config, plugin.services),
        ...(scope.plugins ? workloadInspects(config, plugin.services, plugin.id) : [])],
      withFacts: (snapshot, run) => withEvidence(commandContext, immutableServiceEvidence({
        facts: projectInspectServiceFacts(snapshot, config.services), observations: [],
      }), run),
      planProbes: (collectedFacts) => {
        if (scope.env) {
          const { missing } = containerEnvironmentTargets(collectedFacts);
          if (missing.length) bundle.addResult({ id: "inspect-environment-targets", title: "无法读取的 Pod Env",
            risk: "observe", status: "unavailable", reason: missing.join("；") });
        }
        probesPlanned = true;
        return makeInspectProbes(
          collectedFacts,
          config,
          plugin.services,
        ).map(probe => ({ ...probe, onCancelled: (_ctx: InspectCommandContext, started: boolean) => bundle.addResult({
          id: probe.id, title: probe.id, risk: "observe", status: started ? "unavailable" : "skipped", reasonCode: "cancelled", reason: "采集已取消",
        }) }));
      },
      log,
      buildEvidence: buildInspectEvidence,
      detectors: [...scope.plugins ? makeInspectDetectors(plugin.id, plugin.services, config.services) : [], (evidence) => detectInspectEvidenceGaps(evidence, config)],

    });
    facts = execution.facts;
    diagnosis = execution.diagnosis;
  } catch (error) {
    reportError(error, { context: "doctor inspect/diagnosis", summary: "Service Inspect 失败" });
    diagnosisFailure = error instanceof Error ? error.message : String(error);
  }
  if (commandContext.signal.aborted) {
    if (!probesPlanned) bundle.addResult({ id: "inspect-cancelled", title: "未完成的 Inspect 采集", risk: "observe", status: "skipped",
      reasonCode: "cancelled", reason: "采集已取消" });
    writeCollection(outcome().evidence);
    if (diagnosis) writeFileSync(join(staging, "diagnosis.json"), `${JSON.stringify(diagnosis, null, 2)}\n`, "utf8");
    bundle.writeSummary("# Service Inspect 已取消");
    return commandOutcome(130);
  }
  if (diagnosisFailure || !diagnosis) {
    const reason = diagnosisFailure ?? "配置诊断未形成结果";
    bundle.addResult({ id: "inspect-failure", title: "Service Inspect", risk: "observe", status: "failed", reason });
    return fail(reason);
  }

  if (config.field !== undefined) {
    diagnosis = { ...diagnosis, evidence: { ...diagnosis.evidence,
      search: searchInspectFields(diagnosis.evidence, config.field, config.search),
    } };
  }
  const collected = outcome();
  bundle.writeSummary(buildInspectSummary(diagnosis, config.namespace));
  writeCollection(collected.evidence);
  writeFileSync(join(staging, "diagnosis.json"), `${JSON.stringify(diagnosis, null, 2)}\n`, "utf8");
  if (collected.exitCode !== 0) {
    const reason = gapMessages(diagnosis.findings).join("；") || "未取得完整配置证据";
    recordFailureBundle({ bundleDir: staging, collectCode: collected.exitCode, reason });
  }
  return collectCommandOutcome(collected);
}
