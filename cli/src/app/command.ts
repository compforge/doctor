import { DOCTOR_CLI_VERSION } from "./version";
import { traceStep, withExecutionTrace } from "../command/execution-trace";
import type { PluginSources } from "../plugin";
import { CommandInputError, CommandStatus, recordCommandError, type CommandInput, type CommandResult, type Command } from "../command";
import { reportError } from "./error-report";
import { finalizeCommand } from "./finalize";
import { prepareCommand, type CommandOptions } from "./prepare";
import { withCommandLogger } from "../terminal/log";
import { deliverPreparationFailure } from "./preparation-failure";
import { withoutShadowedDefaults } from "./option-sources";
import { withInteractionOptions } from "../terminal/policy";
import type { Distribution } from "./distribution";

export type { Command } from "../command";

export function commandExitCode(result: CommandResult<unknown>): number {
  switch (result.status) {
    case CommandStatus.Ok:
    case CommandStatus.Partial: return 0;
    case CommandStatus.Cancelled: return 130;
    case CommandStatus.Failed: return result.error instanceof CommandInputError ? 2 : 1;
  }
}

export type CommandRuntime = {
  plugins?: PluginSources;
  printProfile?: boolean;
  logLevel?: Distribution["logLevel"];
};

/**
 * The only profile-aware CLI lifecycle: execute a spec, then deliver exactly once.
 * Direct/embedded invocations share the CLI action logging policy.
 */
export async function runCommand<Input extends CommandInput, Output>(
  spec: Command<Input, Output>,
  opts: CommandOptions,
  input: Input,
  runtime: CommandRuntime = {},
): Promise<void> {
  return withInteractionOptions(opts, () =>
    withCommandLogger(opts, () => withExecutionTrace(spec.name, DOCTOR_CLI_VERSION,
      () => executeCommand(spec, opts, input, runtime)), runtime.logLevel ?? "info"));
}

async function executeCommand<Input extends CommandInput, Output>(
  spec: Command<Input, Output>, opts: CommandOptions, input: Input,
  runtime: CommandRuntime,
): Promise<void> {
  try {
    const context = await traceStep("command.context", {}, async () =>
      prepareCommand(opts, runtime.printProfile ?? true, runtime.plugins));
    input = withoutShadowedDefaults(input, context.profile.value);
    let finalizing = false;
    const interrupt = () => {
      if (!finalizing) context.interrupt(new Error(`${spec.name} interrupted`));
    };
    process.on("SIGINT", interrupt);
    try {
      let result: CommandResult<Output>;
      try {
        result = await spec.run(context, input);
      }
      catch (error) {
        reportError(error, { context: recordCommandError(error, spec.name), summary: "fatal" });
        result = { status: CommandStatus.Failed, artifacts: [], error };
      }
      finalizing = true;
      context.artifacts.add(result.artifacts);
      process.exitCode = await finalizeCommand({
        spec, commandInput: input, result, context, delivery: opts, code: commandExitCode(result),
      });
    } finally { process.removeListener("SIGINT", interrupt); }
  } catch (error) {
    reportError(error, { context: recordCommandError(error, spec.name), summary: "fatal" });
    process.exitCode = !(error instanceof CommandInputError) && opts.format?.trim() === "manifest"
      ? await deliverPreparationFailure(spec.name, error instanceof Error ? error.message : String(error), opts.output)
      : error instanceof CommandInputError ? 2 : 1;
  }
}

/** Bootstrap/offline commands do not require an existing profile. */
export async function runStandaloneCommand(
  context: string, action: () => Promise<number | void>,
): Promise<void> {
  return withExecutionTrace(context, DOCTOR_CLI_VERSION, async () => {
    try {
      const code = await action();
      if (typeof code === "number") process.exitCode = code;
    } catch (error) {
      reportError(error, { context: recordCommandError(error, context), summary: "fatal" });
      process.exitCode = error instanceof CommandInputError ? 2 : 1;
    }
  }, true);
}
