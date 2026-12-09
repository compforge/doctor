import { lstatSync } from "node:fs";
import { reportError } from "./error-report";
import { withoutShadowedDefaults } from "./option-sources";
import { CommandContext, CommandInputError } from "../command";
import { selectPlugin, type PluginSources } from "../plugin";

import { useLogger } from "../terminal/log";
import type { CommandDeliveryOptions } from "./delivery";
import { resolveWorkingProfile, type WorkingProfileOptions } from "./profile";

export type CommandOptions = WorkingProfileOptions & CommandDeliveryOptions & {
  debug?: boolean;
  yes?: boolean;
  kubeconfig?: string;
  context?: string;
  namespace?: string;
};

/** Only the root resolves profile and host settings; each spec prepares its own requirements. */
export function prepareCommand(opts: CommandOptions, printProfile: boolean, plugins?: PluginSources): CommandContext {
  // Reject an occupied explicit output before profile/Plugin preparation or remote work.
  if (opts.output && lstatSync(opts.output, { throwIfNoEntry: false })) {
    throw new CommandInputError(`--output 已存在：${opts.output}`);
  }
  const resolved = resolveWorkingProfile(opts);
  opts = withoutShadowedDefaults(opts, resolved.profile);
  if (printProfile && resolved.configPath) useLogger().info(`profile: ${resolved.name}`);
  const context = new CommandContext({}, {
    name: resolved.name, configPath: resolved.configPath, value: resolved.profile,
  }, {
    loadPlugin: async () => (await selectPlugin(plugins, resolved.profile.plugin))?.plugin,
    environment: { kubeconfig: opts.kubeconfig, context: opts.context },
    format: opts.format, output: opts.output, yes: opts.yes,
    onError: (error, command) => reportError(error, { context: command, summary: "fatal", plugin: context.pluginIdentity }),
  });
  return context;
}
