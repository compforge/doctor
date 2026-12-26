import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  createServiceCatalog,
  type PluginDefinition,
} from "@compforge/doctor-plugin";

import {
  createLocalAgentContext,
  prepareLocalAgentContext,
} from "../src/chat/environment";

test("local Agent context exposes the selected profile as the default env", () => {
  const context = createLocalAgentContext("sample-dev", {
    readonly: true,
    namespace: "sample-system",
    kube: { kubeconfig_path: "~/.kube/a-dev" },
  });

  expect(context.shellEnv).toEqual({
    TARGET_ENV: "sample-dev",
    TARGET_ACCESS_MODE: "remote",
    TARGET_READONLY: "true",
    TARGET_KUBECONFIG: join(homedir(), ".kube", "a-dev"),
    TARGET_NAMESPACE: "sample-system",
  });
  expect(context.contextPrompt).toContain("default infrastructure target for this chat");
  expect(context.contextPrompt).toContain("do not switch the Chat profile");
});

test("Plugin can prepare infra facts but cannot override the profile target", async () => {
  const plugin = {
    id: "sample",
    version: "0.0.1",
    services: createServiceCatalog([]),
    prepareSkillContext(target) {
      expect(target).toEqual({
        env: "dev",
        namespace: "sample-system",
        readonly: true,
      });
      return {
        env: {
          TARGET_ENV: "test",
          TARGET_NAMESPACE: "other-system",
          TARGET_OPENSEARCH_URL: "https://opensearch:9200",
        },
        contextPrompt: "The target OpenSearch connection is prepared.",
      };
    },
  } satisfies PluginDefinition;
  const context = await prepareLocalAgentContext("dev", {
    readonly: true,
    namespace: "sample-system",
    kube: { kubeconfig_path: "~/.kube/a-dev" },
  }, plugin);

  expect(context.shellEnv.TARGET_ENV).toBe("dev");
  expect(context.shellEnv.TARGET_NAMESPACE).toBe("sample-system");
  expect(context.shellEnv.TARGET_OPENSEARCH_URL).toBe("https://opensearch:9200");
  expect(context.contextPrompt).toContain("The target OpenSearch connection is prepared.");
});
