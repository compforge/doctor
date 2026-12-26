import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { prepareDoctorCommand } from "../src/app/agent-commands";

// @case Two chats share one executable and config, with independent profiles and per-command overrides.
test("doctor on the session PATH uses the active profile and accepts child overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-chat-test-"));
  const config = join(root, "config 'local'.yaml");
  writeFileSync(config, [
    "default_profile: first",
    "profiles:",
    "  first: {readonly: true, plugin: sample}",
    "  second: {readonly: true, plugin: alpha}",
  ].join("\n"));
  const entry = [process.execPath, "run", resolve(import.meta.dir, "fixtures/distribution-cli.ts")];
  const first = prepareDoctorCommand(["--config", config], entry);
  const second = prepareDoctorCommand(["--config", config, "--profile", "second"], entry);
  const original = process.env.PATH;
  async function selected(shellEnv: typeof first.shellEnv, flags = "") {
    const child = Bun.spawn(["/bin/sh", "-c", "doctor plugin -f json " + flags], {
      cwd: root, env: { ...shellEnv, DOCTOR_HOME: root, HOME: root }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout).plugins[0].id;
  }
  try {
    expect(await Promise.all([selected(first.shellEnv), selected(second.shellEnv),
      selected(second.shellEnv, "--profile first")])).toEqual(["sample", "alpha", "sample"]);
    expect(await selected(second.shellEnv)).toBe("alpha");
    expect(process.env.PATH).toBe(original);
  } finally {
    first.dispose();
    second.dispose();
    rmSync(root, { recursive: true, force: true });
  }
  for (const session of [first, second]) expect(existsSync(session.shellEnv.PATH.split(delimiter)[0]!)).toBeFalse();
});

test("the launcher quotes the entry and target without interpreting shell arguments", () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-argv-test-"));
  const entry = join(root, "doctor 'test'.mjs");
  writeFileSync(entry, "process.stdout.write(JSON.stringify(process.argv.slice(2)))\n");
  const args = ["--context", "a b", "--namespace", "single'quote", "--kubeconfig", "/tmp/$HOME"];
  const prepared = prepareDoctorCommand(args, [process.execPath, entry]);
  try {
    const command = join(prepared.shellEnv.PATH.split(delimiter)[0]!, "doctor");
    const result = Bun.spawnSync({ cmd: [command, "log", "--namespace", "child", "$HOME"], stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual([...args, "log", "--namespace", "child", "$HOME"]);
  } finally {
    prepared.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
