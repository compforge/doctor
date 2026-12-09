import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lookupKnowledge } from "../src/knowledge/read";
import { buildPluginArchive } from "../../packages/plugin/scripts/pack";
import examplePackage from "../../plugins/example/package.json" with { type: "json" };
import {
  installPlugin,
  selectPlugin,
  loadInstalledPlugin,
  readActivePluginRef,
  uninstallPlugin,
} from "../src/plugin";

function temporaryRoot(): string {
  return mkdtempSync(join(tmpdir(), "doctor-plugin-test-"));
}

describe("Plugin archive lifecycle", () => {
  it("builds a deterministic self-contained archive and loads the installed definition", async () => {
    const root = temporaryRoot();
    const pluginRoot = resolve(import.meta.dir, "../../plugins/example");
    const first = await buildPluginArchive(pluginRoot, join(root, "first"));
    const second = await buildPluginArchive(pluginRoot, join(root, "second"));
    const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(digest(first)).toBe(digest(second));

    const installRoot = join(root, "plugins");
    const result = await installPlugin(first, installRoot);
    expect(result).toMatchObject({ ref: `example@${examplePackage.version}`, installed: true });
    expect(existsSync(join(result.path, "plugin.json"))).toBe(true);
    expect(existsSync(join(result.path, "plugin.mjs"))).toBe(true);
    expect(existsSync(join(result.path, ".doctor-install.json"))).toBe(true);
    expect(readActivePluginRef(join(installRoot, "example"))).toBe(result.ref);

    const plugin = await loadInstalledPlugin(result.ref, installRoot);
    expect(plugin.id).toBe("example");
    expect(plugin.version).toBe(examplePackage.version);
    const knowledge = lookupKnowledge(plugin, "errors", "QUEUE_BUSY");
    expect(knowledge.entries).toHaveLength(1);
    expect(knowledge).toMatchObject({ namespace: "plugin/example",
      source: { name: "example-api", version: "1.0.0" },
      entries: [{ entry: { id: "QUEUE_BUSY", name: "QueueBusy" } }],
    });
    expect(plugin.services.services.filter(item => item.logs).length).toBeGreaterThan(0);
    expect((await selectPlugin(undefined, undefined, undefined, installRoot))?.plugin.id).toBe("example");

    expect(await installPlugin(second, installRoot)).toMatchObject({
      ref: `example@${examplePackage.version}`,
      installed: false,
    });
    uninstallPlugin(result.ref, installRoot);
    expect(existsSync(result.path)).toBe(false);
    expect(readActivePluginRef(join(installRoot, "example"))).toBeUndefined();
  });

  it("rejects installed payload changes before importing Plugin code", async () => {
    const root = temporaryRoot();
    const archive = await buildPluginArchive(
      resolve(import.meta.dir, "../../plugins/example"),
      join(root, "dist"),
    );
    const result = await installPlugin(archive, join(root, "plugins"));
    appendFileSync(join(result.path, "plugin.mjs"), "\n// changed after install\n");

    await expect(loadInstalledPlugin(result.ref, join(root, "plugins"))).rejects.toThrow(
      "Plugin artifact content does not match",
    );
  });

  it("rejects installed manifest changes against the Host install receipt", async () => {
    const root = temporaryRoot();
    const archive = await buildPluginArchive(
      resolve(import.meta.dir, "../../plugins/example"),
      join(root, "dist"),
    );
    const result = await installPlugin(archive, join(root, "plugins"));
    appendFileSync(join(result.path, "plugin.json"), "\n");

    await expect(loadInstalledPlugin(result.ref, join(root, "plugins"))).rejects.toThrow(
      "Plugin manifest does not match its install receipt",
    );
  });
});
