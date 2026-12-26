import { dirname } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  createBashToolDefinition, createLocalBashOperations, createSyntheticSourceInfo, ModelRuntime, SettingsManager,
  type BashOperations, type ExtensionFactory, type SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { PluginSkill } from "@compforge/doctor-plugin";
import type { LocalAgentContext } from "./environment";
import { createModelAccess, type LlmConfig } from "./provider";
import { markChatSession, resumeChatSession } from "./session";

interface ChatRuntimeOptions extends LocalAgentContext {
  agentDir: string;
  sessionManager: SessionManager;
  llm: LlmConfig;
  skills: readonly PluginSkill[];
  dispose: () => Promise<void>;
}

export async function createChatRuntime(options: ChatRuntimeOptions) {
  const { agentDir, sessionManager, skills, shellEnv } = options;
  const { provider, model } = createModelAccess(options.llm);
  const systemPrompt = [
    "You are Doctor, a concise diagnostic assistant for software and Kubernetes incidents.",
    "Distinguish observations from hypotheses. Never claim an action without tool evidence.",
    "Use the current Plugin's skills and doctor commands to investigate.",
    options.contextPrompt,
  ].join("\n");
  const doctor: ExtensionFactory = pi => {
    const local = createLocalBashOperations();
    const operations: BashOperations = {
      exec: (command, cwd, input) => local.exec(command, cwd, {
        ...input, env: { ...(input.env ?? process.env), ...shellEnv },
      }),
    };
    pi.registerTool(createBashToolDefinition(process.cwd(), { operations }));
    pi.on("user_bash", () => ({ operations }));
    pi.on("session_before_switch", (event, ctx) => {
      if (event.reason === "resume" && (!sessionManager.isPersisted() || !event.targetSessionFile
        || !resumeChatSession(sessionManager.getSessionDir(), event.targetSessionFile))) {
        ctx.ui.notify("只能恢复当前 Doctor 环境的本地会话", "warning");
        return { cancel: true };
      }
    });
    pi.on("model_select", async (event, ctx) => {
      if (event.model.provider === model.provider && event.model.id === model.id) return;
      await pi.setModel(model);
      ctx.ui.notify("请通过 Doctor profile 或 Plugin 选择模型", "warning");
    });
    // InteractiveMode exits the process after disposing the runtime. /new and /resume reuse access.
    pi.on("session_shutdown", async event => {
      if (event.reason === "quit") await options.dispose();
    });
  };

  return createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
    markChatSession(sessionManager);
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(provider);
    const services = await createAgentSessionServices({
      cwd, agentDir, modelRuntime, settingsManager: SettingsManager.inMemory(),
      resourceLoaderOptions: {
        noContextFiles: true, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true,
        extensionFactories: [doctor], systemPrompt, appendSystemPrompt: [],
        skillsOverride: () => ({
          skills: skills.map(({ name, description, filePath }) => ({
            name, description, filePath, baseDir: dirname(filePath), disableModelInvocation: false,
            sourceInfo: createSyntheticSourceInfo(filePath, { source: "doctor" }),
          })),
          diagnostics: [],
        }),
      },
    });
    const session = await createAgentSessionFromServices({
      services, sessionManager, sessionStartEvent, model, scopedModels: [{ model }],
      thinkingLevel: options.llm.thinking ? "medium" : "off",
      tools: ["read", "bash"],
    });
    return { ...session, services, diagnostics: services.diagnostics };
  }, { cwd: process.cwd(), agentDir, sessionManager });
}
