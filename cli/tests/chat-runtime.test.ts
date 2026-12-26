import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareDoctorCommand } from "../src/app/agent-commands";
import { createChatRuntime } from "../src/chat/runtime";
import { openChatSession } from "../src/chat/session";
import { createModelInferenceFetch } from "../src/chat/inference";
import { resolveLocalModel } from "../src/chat/provider";

test("Doctor bindings survive Pi turns and local session replacement", async () => {
  const home = mkdtempSync(join(tmpdir(), "doctor-pi-"));
  const command = prepareDoctorCommand(["--profile", "demo"], ["/bin/echo"]);
  const previous = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  let disposed = 0;
  const requests: string[] = [];
  const fetch = createModelInferenceFetch({
    invoke: async () => { throw new Error("expected streaming"); },
    invokeStream: async (_, body) => {
      requests.push(JSON.stringify(body));
      const tool = requests.length === 1;
      const delta = tool ? {
        tool_calls: [{ index: 0, id: "call_1", type: "function", function: {
          name: "bash", arguments: JSON.stringify({ command: 'doctor log "$TARGET_NAMESPACE"' }),
        } }],
      } : { content: "diagnosis complete" };
      const chunk = (data: object, reason: string | null) => "data: " + JSON.stringify({
        id: "chatcmpl-test", model: "sample", created: 0, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: data, finish_reason: reason }],
      });
      return {
        statusCode: 200, statusText: "OK", headers: { "content-type": "text/event-stream" },
        body: new Response([chunk(delta, null), chunk({}, tool ? "tool_calls" : "stop"), "data: [DONE]", ""].join("\n\n")).body,
      };
    },
  });
  try {
    const manager = (await openChatSession({}, home, "demo", "example@1"))!;
    const filePath = join(home, "SKILL.md");
    writeFileSync(filePath, "Instructions only loaded upon request");
    const runtime = await createChatRuntime({
      agentDir: home, sessionManager: manager, dispose: async () => { disposed++; },
      llm: { provider: "openai", endpoint: "https://example.invalid/v1", apiKey: "test-key", model: "sample", fetch },
      contextPrompt: "Selected profile demo",
      shellEnv: { ...command.shellEnv, TARGET_NAMESPACE: "sample-space" },
      skills: [{ name: "sample-ops", description: "Inspect a sample workload", filePath, content: "Private contents" }],
    });
    try {
      await runtime.session.bindExtensions({});
      expect(runtime.session.getActiveToolNames().sort()).toEqual(["bash", "read"]);
      const models = runtime.services.modelRuntime;
      await models.setRuntimeApiKey("openai", "dummy");
      const [alternative] = await models.getAvailable("openai");
      await runtime.session.setModel(alternative);
      expect(runtime.session.model?.provider).toBe("doctor");
      await runtime.session.prompt("diagnose");
      expect(requests[0]).toContain("Selected profile demo");
      expect(requests[0]).toContain(filePath);
      expect(requests[0]).not.toContain("Private contents");
      expect(requests[1]).toContain("--profile demo log sample-space");
      const path = manager.getSessionFile()!;
      expect(readFileSync(path, "utf8")).not.toContain("test-key");
      for (const flags of [{ session: path }, { session: manager.getSessionId() }, { continue: true }]) {
        const session = await openChatSession(flags, home, "demo", "example@1");
        expect(session?.getSessionId()).toBe(manager.getSessionId());
      }
      await expect(openChatSession({ session: path }, home, "other", "example@1")).rejects.toThrow("profile");
      await expect(openChatSession({ session: path }, home, "demo", "example@2")).rejects.toThrow("Plugin");
      const foreign = (await openChatSession({}, home, "other", "example@1"))!;
      const copy = join(foreign.getSessionDir(), "copy.jsonl");
      copyFileSync(path, copy);
      await expect(openChatSession({ session: copy }, home, "other", "example@1")).rejects.toThrow("profile");
      const outside = join(home, "outside.jsonl");
      copyFileSync(path, outside);
      expect((await runtime.importFromJsonl(outside)).cancelled).toBe(true);
      await runtime.newSession();
      await runtime.session.bindExtensions({});
      expect(disposed).toBe(0);
      expect((await runtime.switchSession(path)).cancelled).toBe(false);
      await runtime.session.bindExtensions({});
      expect(requests.length).toBe(2);
    } finally {
      await runtime.dispose();
    }
    expect(disposed).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previous;
    command.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

test("temporary sessions cannot resume and explicit model settings must be complete", async () => {
  const temp = await openChatSession({ noSession: true }, "/unused", "demo", "none");
  expect(temp?.isPersisted()).toBe(false);
  await expect(openChatSession({ continue: true, noSession: true }, "/unused", "demo", "none"))
    .rejects.toThrow("--no-session");
  await expect(resolveLocalModel(undefined, "demo", { readonly: true, llm: { provider: "openai" } }))
    .rejects.toThrow("api_key");
});
