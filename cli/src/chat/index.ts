import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginDefinition } from "@compforge/doctor-plugin";
import { prepareDoctorCommand } from "../app/agent-commands";
import { validateProfile } from "../app/config/config";
import { CommandInputError, type CommandContext } from "../command";
import { useLogger } from "../terminal/log";
import { isInteractive } from "../terminal/policy";
import { effectiveAgentProfile, prepareLocalAgentContext } from "./environment";
import { resolveLocalModel } from "./provider";
import type { ChatFlags } from "./session";

export type { ChatFlags } from "./session";

export async function runChat(flags: ChatFlags, plugin: PluginDefinition | undefined, context: CommandContext) {
  if (!isInteractive()) {
    throw new CommandInputError("doctor chat 仅支持交互式终端");
  }
  const home = resolve(process.env.DOCTOR_HOME || join(homedir(), ".doctor"));
  const agentDir = join(home, "pi");
  // Pi reads process settings during module initialization and interactive startup.
  const previous = { PI_OFFLINE: process.env.PI_OFFLINE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await startChat(flags, plugin, context, home, agentDir);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function startChat(
  flags: ChatFlags, plugin: PluginDefinition | undefined, context: CommandContext, home: string, agentDir: string,
) {
  const { environment } = context.options;
  const profile = { ...effectiveAgentProfile(context.profile.value, environment) };
  if (flags.namespace) profile.namespace = flags.namespace;
  const name = context.profile.name;
  const { errors, warnings } = validateProfile(profile);
  if (errors.length) throw new Error(errors.join("\n"));
  const log = useLogger("chat");
  for (const warning of warnings) log.warn(warning);
  const id = plugin ? `${plugin.id}@${plugin.version}` : "none";
  const { openChatSession } = await import("./session");
  const sessionManager = await openChatSession(flags, home, name, id);
  if (!sessionManager) return;

  const target = await prepareLocalAgentContext(name, profile, plugin, environment?.context);
  const access = await resolveLocalModel(flags.config, name, profile, plugin, context);
  let command: ReturnType<typeof prepareDoctorCommand> | undefined;
  let cleanup: Promise<void> | undefined;
  const dispose = () => cleanup ??= (async () => {
    try { await access.dispose?.(); }
    finally { command?.dispose(); }
  })();
  try {
    command = prepareDoctorCommand(flags.doctorArgs);
    const { createChatRuntime } = await import("./runtime");
    const { InteractiveMode } = await import("@earendil-works/pi-coding-agent");
    const runtime = await createChatRuntime({
      agentDir, sessionManager, llm: access.llm, skills: plugin?.skills ?? [],
      contextPrompt: target.contextPrompt, shellEnv: { ...target.shellEnv, ...command.shellEnv }, dispose,
    });
    log.info(`profile=${name} plugin=${id} model=${access.label}`);
    await new InteractiveMode(runtime, { startupDiagnostics: runtime.services.diagnostics }).run();
  } finally {
    await dispose();
  }
}
