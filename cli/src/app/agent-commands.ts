import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { Command } from "commander";
import { expandHome } from "./config/config";

/**
 * @spec Inherit explicit target flags only. A child that selects another profile must
 * resolve that profile's own defaults, even after the shell changes directory.
 * @link component://cli/docs/configuration.md
 */
export function explicitDoctorArgs(command: Command, options: Record<string, unknown>): string[] {
  const args: string[] = [];
  for (const key of ["config", "profile", "kubeconfig", "context", "namespace"]) {
    if (command.getOptionValueSourceWithGlobals(key) !== "cli" && command.getOptionValueSource(key) !== "cli") continue;
    const value = options[key];
    if (typeof value !== "string") continue;
    if (key === "config") args.push("--config", value ? resolve(value) : "");
    else if (key === "kubeconfig") args.push("--kubeconfig", resolve(expandHome(value)));
    else args.push("--" + key, value);
  }
  return args;
}

function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function currentDoctorCommand(): string[] {
  const entry = process.argv[1];
  // @why npm can launch a .mjs entry through an extensionless symlink. Only standalone
  // executables (Bun virtual entry or Node SEA) can omit the script on re-entry.
  if (!entry || entry.startsWith("/$bunfs/") || resolve(entry) === resolve(process.execPath)
      || (!process.versions.bun && process.getBuiltinModule?.("node:sea")?.isSea())) return [process.execPath];
  return [process.execPath, resolve(entry)];
}

/** @rule Only this session's shell sees the launcher. Later child flags win in Commander. */
export function prepareDoctorCommand(inherited: readonly string[] = [], command = currentDoctorCommand()) {
  const bin = mkdtempSync(join(tmpdir(), "doctor-agent-"));
  const dispose = () => rmSync(bin, { recursive: true, force: true });
  try {
    const args = [...command, ...inherited].map(shellWord).join(" ");
    writeFileSync(join(bin, "doctor"), `#!/bin/sh\nexec ${args} "$@"\n`, { mode: 0o700 });
    return { shellEnv: { PATH: bin + delimiter + (process.env.PATH ?? "") }, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
