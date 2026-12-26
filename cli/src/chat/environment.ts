import type { PluginDefinition } from "@compforge/doctor-plugin";
import { expandHome } from "../app/config/config";
import type { Profile } from "../command/profile";

export interface LocalAgentContext {
  contextPrompt: string;
  shellEnv: Record<string, string>;
}

export function effectiveAgentProfile(profile: Profile, environment?: { kubeconfig?: string }): Profile {
  if (environment?.kubeconfig === undefined) return profile;
  if (!environment.kubeconfig.trim()) throw new Error("--kubeconfig 不能为空");
  return { ...profile, kube: { ...profile.kube, kubeconfig_path: environment.kubeconfig } };
}

/** Expose the selected profile's target as the Chat default; each tool call may choose another target. */
export function createLocalAgentContext(profileName: string, profile: Profile, context?: string): LocalAgentContext {
  if (context !== undefined && !context.trim()) throw new Error("--context 不能为空");
  const kubeconfig = profile.kube?.kubeconfig_path
    ? expandHome(profile.kube.kubeconfig_path)
    : undefined;
  const shellEnv: Record<string, string> = {
    TARGET_ENV: profileName,
    TARGET_ACCESS_MODE: "remote",
    TARGET_READONLY: String(profile.readonly),
    ...(kubeconfig ? { TARGET_KUBECONFIG: kubeconfig } : {}),
    ...(context !== undefined ? { TARGET_KUBE_CONTEXT: context } : {}),
    ...(profile.namespace ? { TARGET_NAMESPACE: profile.namespace } : {}),
  };
  const target = [
    `profile=${JSON.stringify(profileName)}`,
    kubeconfig ? `kubeconfig=${JSON.stringify(kubeconfig)}` : undefined,
    context !== undefined ? `context=${JSON.stringify(context)}` : undefined,
    profile.namespace ? `namespace=${JSON.stringify(profile.namespace)}` : undefined,
    `readonly=${profile.readonly}`,
  ].filter(Boolean).join(", ");
  const contextPrompt = [
    `The Doctor host selected the default infrastructure target for this chat (${target}).`,
    "The profile stays fixed for this conversation. Skill scripts can use the injected default "
      + "TARGET_ENV, TARGET_KUBECONFIG, TARGET_KUBE_CONTEXT, TARGET_NAMESPACE, TARGET_READONLY, and TARGET_ACCESS_MODE variables. "
      + "Run doctor directly. It inherits explicit chat target flags and resolves profile defaults itself.",
    "Use the selected target when the user has not requested another environment. "
      + "To use another environment, pass --profile or explicit target options to that doctor command only; "
      + "do not switch the Chat profile. When no kubeconfig is selected, Doctor commands use KUBECONFIG or ~/.kube/config.",
  ].join("\n");
  return { contextPrompt, shellEnv };
}

/** Let the selected Plugin add access facts without allowing it to retarget the active profile. */
export async function prepareLocalAgentContext(
  profileName: string,
  profile: Profile,
  plugin?: PluginDefinition,
  context?: string,
): Promise<LocalAgentContext> {
  const profileContext = createLocalAgentContext(profileName, profile, context);
  const prepared = await plugin?.prepareSkillContext?.({
    env: profileName,
    namespace: profile.namespace,
    readonly: profile.readonly,
  });
  return {
    // Profile-owned target keys win so a Plugin cannot silently cross the selected boundary.
    shellEnv: { ...prepared?.env, ...profileContext.shellEnv },
    contextPrompt: [profileContext.contextPrompt, prepared?.contextPrompt]
      .filter(Boolean)
      .join("\n"),
  };
}
