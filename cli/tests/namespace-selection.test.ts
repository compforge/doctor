import { kubernetesServiceWorkload } from "@compforge/doctor-plugin";
import { withInteractionOptions } from "../src/terminal/policy";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecResult, Executor } from "@compforge/harness-toolbox/kubernetes/executor";
import { KubernetesAccessContext } from "../src/infra/k8s/access";
import { RecentSelections } from "../src/infra/recent";
import {
  addNamespacePluginServiceCounts,
  matchNamespaceChoices,
  namespaceChoiceLabel,
  parseNamespaceChoices,
  resolveNamespaceAnswer,
  resolvePodNamespace,
} from "../src/infra/k8s/namespace-selection";

function result(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    ok: true,
    exitCode: 0,
    stdout: "",
    stderr: "",
    durationMs: 1,
    timedOut: false,
    command: ["kubectl", "get", "namespaces", "-o", "json"],
    ...overrides,
  };
}

class NamespaceExecutor implements Executor {
  readonly calls: string[][] = [];

  constructor(private readonly response: ExecResult) {}

  async run(command: string[]): Promise<ExecResult> {
    this.calls.push(command);
    return this.response;
  }

  async exec(): Promise<ExecResult> {
    throw new Error("unexpected exec");
  }
}

const NAMESPACES = JSON.stringify({
  items: [
    { metadata: { name: "z-terminating" }, status: { phase: "Terminating" } },
    { metadata: { name: "default" }, status: { phase: "Active" } },
    { metadata: { name: "app-system" }, status: { phase: "Active" } },
  ],
});

const SERVICES = JSON.stringify({
  items: [
    { metadata: { namespace: "app-system", name: "chat-server" } },
    { metadata: { namespace: "app-system", name: "planit-server" } },
    { metadata: { namespace: "default", name: "iam-server" } },
    { metadata: { namespace: "app-system", name: "chat-internal" } },
    { metadata: { namespace: "default", name: "planit-server" } },
    { metadata: { namespace: "default", name: "chat" } },
  ],
});

const plugins = [
  { name: "agentsphere", services: [
    { name: "chat", workloads: [kubernetesServiceWorkload("chat-server"), kubernetesServiceWorkload("chat-internal")] },
    { name: "plan", workloads: [kubernetesServiceWorkload("planit-server", { namespace: "app-system" })] },
  ] },
  { name: "platform", services: [{ name: "iam", workloads: [kubernetesServiceWorkload("iam-server")] }] },
];

describe("Namespace 选择", () => {
  test("解析时 Active 优先，并支持精确名称与关键词", () => {
    const choices = parseNamespaceChoices(NAMESPACES);
    expect(choices.map((choice) => choice.name)).toEqual(["app-system", "default", "z-terminating"]);
    expect(matchNamespaceChoices(choices, "DEFAULT").map((choice) => choice.name)).toEqual(["default"]);
    expect(matchNamespaceChoices(choices, "system").map((choice) => choice.name)).toEqual(["app-system"]);
  });

  test("Namespace 候选按 Plugin 名展示匹配 Service 数量", () => {
    const choices = addNamespacePluginServiceCounts(
      parseNamespaceChoices(NAMESPACES),
      SERVICES,
      plugins,
    );

    expect(namespaceChoiceLabel(choices[0]!))
      .toBe("app-system  Active  agentsphere 2/2 Services · platform 0/1 Services");
    expect(namespaceChoiceLabel(choices[1]!))
      .toBe("default  Active  agentsphere 0/2 Services · platform 1/1 Services");
  });

  test("交互需明确选择 Namespace，序号只对已展示候选生效", () => {
    const choices = parseNamespaceChoices(NAMESPACES);
    expect(resolveNamespaceAnswer(choices, "")).toEqual({ kind: "not-found" });
    expect(resolveNamespaceAnswer([], " ")).toEqual({ kind: "not-found" });
    expect(resolveNamespaceAnswer(choices, "2", choices)).toEqual({
      kind: "selected",
      namespace: "default",
    });
    expect(resolveNamespaceAnswer(choices, "4", choices)).toEqual({
      kind: "invalid-number",
    });
    expect(resolveNamespaceAnswer([], "customer-system")).toEqual({
      kind: "selected",
      namespace: "customer-system",
    });
    expect(resolveNamespaceAnswer([], "2")).toEqual({ kind: "invalid-number" });
  });

  test("显式 flag/profile 与非交互场景不查 Namespace 列表", async () => {
    const executor = new NamespaceExecutor(result({ stdout: NAMESPACES }));
    expect(await resolvePodNamespace({
      resolved: { namespace: "dev", source: "flag" },
      executor,
      interactive: true,
    })).toEqual({ namespace: "dev", source: "flag" });
    expect(await resolvePodNamespace({
      resolved: { namespace: "default", source: "default" },
      executor,
      interactive: false,
    })).toEqual({ namespace: "default", source: "default" });
    expect(executor.calls).toEqual([]);
  });

  test("交互场景列出 Namespace 并返回 prompt 来源", async () => {
    const executor = new NamespaceExecutor(result({ stdout: NAMESPACES }));
    const selected = await resolvePodNamespace({
      resolved: { namespace: "default", source: "default" },
      executor,
      interactive: true,
      prompt: async ({ choices, selection }) => {
        expect(choices.map((choice) => choice.name)).toEqual(["app-system", "default", "z-terminating"]);
        expect(selection.purpose).toBe("定位本次操作涉及的 Service");
        return "app-system";
      },
    });
    expect(selected).toEqual({ namespace: "app-system", source: "prompt" });
    expect(executor.calls).toEqual([["get", "namespaces", "-o", "json"]]);
  });

  test("交互场景只查询一次集群 Service 列表并补充多个 Plugin 统计", async () => {
    const executor = new class implements Executor {
      readonly calls: string[][] = [];

      async run(command: string[]): Promise<ExecResult> {
        this.calls.push(command);
        return result({
          stdout: command.includes("services") ? SERVICES : NAMESPACES,
          command,
        });
      }

      async exec(): Promise<ExecResult> {
        throw new Error("unexpected exec");
      }
    }();

    const selected = await resolvePodNamespace({
      resolved: { namespace: "default", source: "default" },
      executor,
      interactive: true,
      plugins,
      prompt: async ({ choices }) => {
        expect(choices[0]?.plugins).toEqual([
          { name: "agentsphere", matched: 2, total: 2 },
          { name: "platform", matched: 0, total: 1 },
        ]);
        expect(choices.find(choice => choice.name === "z-terminating")?.plugins?.[0]?.matched).toBe(0);
        return "z-terminating";
      },
    });

    expect(selected).toEqual({ namespace: "z-terminating", source: "prompt" });
    expect(executor.calls).toEqual([
      ["get", "namespaces", "-o", "json"],
      ["get", "services", "--all-namespaces", "-o", "json"],
    ]);
  });

  test("无集群 Service list 权限时保留 Namespace 候选但不显示统计", async () => {
    const executor = new class implements Executor {
      readonly calls: string[][] = [];

      async run(command: string[]): Promise<ExecResult> {
        this.calls.push(command);
        if (command[0] === "auth") {
          return result({
            stdout: command.includes("services") ? "no\n" : "yes\n",
            command,
          });
        }
        return result({ stdout: NAMESPACES, command });
      }

      async exec(): Promise<ExecResult> {
        throw new Error("unexpected exec");
      }
    }();

    await resolvePodNamespace({
      resolved: { namespace: "default", source: "default" },
      executor,
      access: new KubernetesAccessContext(executor),
      interactive: true,
      plugins,
      prompt: async ({ choices }) => {
        expect(choices[0]?.plugins).toBeUndefined();
        return "app-system";
      },
    });

    expect(executor.calls).not.toContainEqual([
      "get", "services", "--all-namespaces", "-o", "json",
    ]);
  });

  test("同为 Active 时近期使用的 Namespace 排在前面", async () => {
    const executor = new NamespaceExecutor(result({ stdout: NAMESPACES }));
    const recent = new RecentSelections(
      join(mkdtempSync(join(tmpdir(), "doctor-namespace-recent-")), "recent.json"),
    );
    const scope = { kubeconfig: "/tmp/kubeconfig", context: "dev" };
    recent.recordKubernetesTarget(scope, {
      namespace: "default",
      pod: "frontend-0",
    });

    await resolvePodNamespace({
      resolved: { namespace: "app-system", source: "default" },
      kubeconfig: scope.kubeconfig,
      context: scope.context,
      executor,
      interactive: true,
      recent,
      prompt: async ({ choices }) => {
        expect(choices.map((choice) => choice.name)).toEqual([
          "default",
          "app-system",
          "z-terminating",
        ]);
        return "default";
      },
    });
  });

  test("无权列 Namespace 时仍允许手输，q 取消传递 undefined", async () => {
    const executor = new NamespaceExecutor(result({
      ok: false,
      exitCode: 1,
      stderr: "namespaces is forbidden",
    }));
    expect(await resolvePodNamespace({
      resolved: { namespace: "default", source: "default" },
      executor,
      interactive: true,
      prompt: async ({ choices }) => {
        expect(choices).toEqual([]);
        return "customer-system";
      },
    })).toEqual({ namespace: "customer-system", source: "prompt" });
    expect(await resolvePodNamespace({
      resolved: { namespace: "default", source: "default" },
      executor,
      interactive: true,
      prompt: async () => undefined,
    })).toBeUndefined();
  });
});

// Distribution defaults enter the same invocation policy as explicit --yes.
test("doctor --yes never prompts even with an interactive terminal", async () => {
  const executor = new NamespaceExecutor(result());
  const selected = await withInteractionOptions({ yes: true }, () => resolvePodNamespace({
    resolved: { namespace: "default", source: "default" }, executor, interactive: true,
    prompt: async () => { throw new Error("unexpected prompt"); },
  }));
  expect(selected).toEqual({ namespace: "default", source: "default" });
  expect(executor.calls).toEqual([]);
});
