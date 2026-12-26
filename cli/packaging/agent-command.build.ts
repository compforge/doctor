import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("compiled Doctor command re-execs its binary without a Bun virtual entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-compiled-command-test-"));
  const executable = join(root, "doctor");
  try {
    const build = await Bun.build({
      entrypoints: [resolve(import.meta.dir, "../tests/fixtures/compiled-agent-command.ts")],
      compile: { target: `bun-${process.platform}-${process.arch}` as Bun.Build.CompileTarget, outfile: executable },
    });
    expect(build.success, build.logs.map(String).join("\n")).toBe(true);
    const result = Bun.spawnSync({ cmd: [executable], stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual([
      "--config", "/tmp/doctor-config.yaml", "version",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Node re-entry preserves an extensionless npm bin symlink", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-node-command-test-"));
  try {
    const build = await Bun.build({
      entrypoints: [resolve(import.meta.dir, "../tests/fixtures/compiled-agent-command.ts")],
      target: "node", outdir: root, naming: "entry.mjs",
    });
    expect(build.success, build.logs.map(String).join("\n")).toBe(true);
    const link = join(root, "doctor");
    symlinkSync(join(root, "entry.mjs"), link);
    const result = Bun.spawnSync({ cmd: ["node", link], stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual(["--config", "/tmp/doctor-config.yaml", "version"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
