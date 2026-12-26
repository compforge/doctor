import { join } from "node:path";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect } from "bun:test";

export async function checkChat(cmd: string[]) {
  const root = mkdtempSync(join(tmpdir(), "doctor-chat-package-"));
  const config = join(root, "config.yaml");
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
        id: "chatcmpl-demo", object: "chat.completion.chunk", model: "demo-model", created: 1,
        choices: [{ index: 0, delta, finish_reason }],
      });
      return new Response([chunk({ content: "DEMO_ANSWER" }, null), chunk({}, "stop"), "data: [DONE]", ""].join("\n\n"),
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  writeFileSync(config, `profiles:
  demo:
    readonly: true
    llm:
      provider: openai
      model: demo-model
      endpoint: http://127.0.0.1:${server.port}/v1
      api_key: example
`);
  let output = "";
  let sent = false;
  let quit = false;
  const child = Bun.spawn([...cmd, "chat", "--config", config, "--profile", "demo", "--no-session"], {
    cwd: root,
    env: { ...process.env, TERM: "xterm-256color", HOME: root, DOCTOR_HOME: root, TMPDIR: root },
    terminal: { cols: 120, rows: 36, data(term, data) {
      output += Buffer.from(data).toString();
      if (!sent && output.includes("demo-model") && output.includes("\x1b[?25l")) {
        sent = true;
        setTimeout(() => term.write("hello\r"), 600);
      }
      if (!quit && output.includes("DEMO_ANSWER")) {
        quit = true;
        setTimeout(() => term.write("/quit\r"), 200);
      }
    } },
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    const code = await child.exited;
    expect(code, output.slice(-2000)).toBe(0);
    expect(output).toContain("DEMO_ANSWER");
    expect(readdirSync(root).some(file => file.startsWith("doctor-agent-"))).toBe(false);
  } finally {
    clearTimeout(timer);
    child.terminal?.close();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}
