import { finishExecutionTrace, traceStep } from "../command/execution-trace";
import { disposeWithinBudget } from "../command/deadline";
import { executionDiagnostic } from "../command/diagnostic";
import { writeOutput } from "../terminal/output";
import { renderBundleAgents, renderCollectBundleAgents } from "./bundle-agents";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandContext, type CommandInput, type CommandResult, type Command } from "../command";
import { SerializeContext } from "../command/serialization/context";
import { RenderContext } from "../report/context";
import { renderReportHtml } from "../report/html";
import { cleanupTemporaryArtifacts, type CommandDeliveryOptions } from "./delivery";
import { deliverSerialized } from "./delivery";
import { kubernetesTargetRecord } from "../command/kubernetes-target";
import { defaultCommandReportName } from "../command/report-name";
import { reportError } from "./error-report";

export interface FinalizeCommandInput<Input extends CommandInput, Output> {
  spec: Command<Input, Output>;
  commandInput: Input;
  result: CommandResult<Output>;
  context: CommandContext;
  delivery: CommandDeliveryOptions;
  code: number;
  cleanupTimeoutMs?: number;
}

/**
 * @spec Root finalize serializes every result before optional local rendering and one delivery.
 * @rule Summary presents results and gaps; manifest retains the full evidence inventory.
 */
export async function finalizeCommand<Input extends CommandInput, Output>(input: FinalizeCommandInput<Input, Output>): Promise<number> {
  let code = input.code;
  let result = input.result;
  const progress = (message: string) => {
    if (input.spec.name === "doctor perf") writeOutput(`[perf] ${message}…\n`, process.stderr);
  };
  progress("正在释放共享连接");
  const cleanupStartedAt = Date.now();
  try { await traceStep("command.dispose", {}, () => disposeWithinBudget(() => input.context.disposeClients(), input.cleanupTimeoutMs)); }
  catch (error) {
    reportError(error, { context: input.spec.name, summary: "client cleanup failed" });
    if (code !== 130) code = 1;
    result = { ...result, diagnostics: [...(result.diagnostics ?? []),
      executionDiagnostic(error, { phase: "cleanup", target: "shared clients", startedAt: cleanupStartedAt })] };
  }
  // Non-reporting commands have no file output unless explicitly requested.
  if (!result.artifacts.length && result.output === undefined && !(result.diagnostics?.length && input.spec.serialize) && input.delivery.format !== "manifest") {
    finishExecutionTrace(code === 1 ? "failed" : result.status);
    return code;
  }
  const directory = mkdtempSync(join(tmpdir(), "doctor-result-"));
  progress("正在整理已有证据");
  const serialized = await traceStep("command.serialize", {}, () => SerializeContext.create(directory, input.spec, result,
    (error, command) => reportError(error, { context: command, summary: "result serialization failed" }),
    input.delivery.format?.trim() === "summary" ? "result" : "evidence",
    input.context.pluginIdentity ? input.context.plugin : undefined), value => value.failed ? "failed" : "ok");
  if (serialized.failed && code !== 130) code = 1;
  const renderer = new RenderContext(serialized.artifacts, input.context.profile.name,
    (error, command) => reportError(error, { context: command, summary: "report render failed" }), directory);
  const wantsReport = !["json", "text", "md", "summary", "manifest"].includes(input.delivery.format?.trim() ?? "");
  if (wantsReport && input.spec.render) {
    try {
      progress("正在生成报告");
      await traceStep("command.render", {}, async () => {
        const report = await renderer.render(input.spec, result);
        if (report.sections.length) writeFileSync(join(directory, "report.html"), renderReportHtml(report, renderer), { mode: 0o600 });
      }, () => renderer.failures.length ? "failed" : "ok");
    } catch (error) { renderer.failed(input.spec.name, error); }
  }
  if (renderer.failures.length && code !== 130) code = 1;
  serialized.annotate({
    source: { command: input.spec.name.replace(/^doctor\s+/, ""), profile: input.context.profile.name, plugin: input.context.pluginIdentity,
      targets: input.context.state.list(kubernetesTargetRecord, []) },
    render: { status: renderer.failures.length ? "failed" : "ok",
      errors: renderer.failures.map(item => ({ command: item.command, reason: String(item.error) })) },
  });
  const serviceNavigation = input.spec.name === "doctor collect" && existsSync(serialized.path("services"));
  serialized.writeText("AGENTS.md", serviceNavigation ? renderCollectBundleAgents() : renderBundleAgents());
  finishExecutionTrace(code === 1 ? "failed" : result.status, serialized);
  serialized.indexReports();
  const delivered = await deliverSerialized({ directory, options: input.delivery, code,
    reportName: input.spec.reportName?.(input.commandInput, result, new Date())
      ?? defaultCommandReportName(input.spec.name, [], new Date()) });
  if (delivered && code === 0 && !serialized.failed && !renderer.failures.length) {
    cleanupTemporaryArtifacts(input.context.artifacts.list().map(artifact => artifact.path));
  }
  return delivered || code === 130 ? code : 1;
}
