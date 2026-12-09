import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  calculatePluginArtifactDigest,
  type PluginDefinition,
  type PluginSkill,
} from "@compforge/doctor-plugin";
import { parse as parseYaml } from "yaml";
import { PLUGIN_ID_PATTERN, parsePluginManifest, parsePluginRef, type PluginManifest } from "./manifest";
import { validatePluginDefinition } from "./definition";

interface PluginInstallReceipt {
  schemaVersion: 1;
  archiveSha256: string;
  manifestSha256: string;
  contentDigest: string;
  installedAt: string;
}

export function pluginInstallRoot(): string {
  return join(process.env.DOCTOR_HOME || join(homedir(), ".doctor"), "plugins");
}

export function installedPluginPath(ref: string, root = pluginInstallRoot()): string {
  const { id, version } = parsePluginRef(ref);
  return join(root, id, version);
}

export function readInstalledManifest(root: string): PluginManifest {
  const path = join(root, "plugin.json");
  if (!existsSync(path)) throw new Error(`Installed Plugin has no manifest: ${path}`);
  return parsePluginManifest(readFileSync(path, "utf8"));
}

function readInstallReceipt(root: string): PluginInstallReceipt | undefined {
  const path = join(root, ".doctor-install.json");
  if (!existsSync(path)) return undefined;
  const value = JSON.parse(readFileSync(path, "utf8")) as Partial<PluginInstallReceipt>;
  if (
    value.schemaVersion !== 1
    || typeof value.archiveSha256 !== "string"
    || typeof value.manifestSha256 !== "string"
    || typeof value.contentDigest !== "string"
    || typeof value.installedAt !== "string"
  ) {
    throw new Error(`Invalid Plugin install receipt: ${path}`);
  }
  return value as PluginInstallReceipt;
}

function loadSkill(root: string, path: string): PluginSkill {
  const filePath = resolve(root, path, "SKILL.md");
  if (!existsSync(filePath)) throw new Error(`Plugin Skill has no SKILL.md: ${path}`);
  const content = readFileSync(filePath, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) throw new Error(`Plugin Skill has no YAML frontmatter: ${path}`);
  const metadata = parseYaml(match[1]!) as { name?: unknown; description?: unknown };
  if (typeof metadata?.name !== "string" || typeof metadata.description !== "string") {
    throw new Error(`Plugin Skill frontmatter requires name and description: ${path}`);
  }
  return { name: metadata.name, description: metadata.description, content, filePath };
}

export async function loadPluginDirectory(root: string, ref?: string): Promise<PluginDefinition> {
  const manifestPath = join(root, "plugin.json");
  const manifestRaw = readFileSync(manifestPath, "utf8");
  const manifest = parsePluginManifest(manifestRaw);
  const receipt = readInstallReceipt(root);
  if (receipt) {
    const manifestDigest = createHash("sha256").update(manifestRaw).digest("hex");
    if (manifestDigest !== receipt.manifestSha256) {
      throw new Error(`Plugin manifest does not match its install receipt: ${manifest.id}@${manifest.version}`);
    }
    if (manifest.contentDigest !== receipt.contentDigest) {
      throw new Error(`Plugin content digest does not match its install receipt: ${manifest.id}@${manifest.version}`);
    }
  }
  if (ref) {
    const expected = parsePluginRef(ref);
    if (manifest.id !== expected.id || manifest.version !== expected.version) {
      throw new Error(`Installed Plugin identity does not match ${ref}`);
    }
  }
  const main = resolve(root, manifest.main);
  if (!existsSync(main)) throw new Error(`Installed Plugin entry is missing: ${manifest.main}`);
  const contentDigest = calculatePluginArtifactDigest(root);
  const expectedDigest = receipt?.contentDigest ?? manifest.contentDigest;
  if (contentDigest !== expectedDigest) {
    throw new Error(
      `Plugin artifact content does not match ${manifest.id}@${manifest.version}: `
      + `expected=${expectedDigest}, actual=${contentDigest}`,
    );
  }
  const module = await import(`${pathToFileURL(main).href}?v=${manifest.contentDigest}`) as { default?: unknown };
  const definition = validatePluginDefinition(module.default, manifest);
  const skills = manifest.skills.map((path) => loadSkill(root, path));
  const names = new Set<string>();
  for (const skill of skills) {
    if (names.has(skill.name)) throw new Error(`Plugin has duplicate Skill name: ${skill.name}`);
    names.add(skill.name);
  }
  return { ...definition, skills };
}

export async function loadInstalledPlugin(ref: string, installRoot = pluginInstallRoot()): Promise<PluginDefinition> {
  return loadPluginDirectory(installedPluginPath(ref, installRoot), ref);
}

export function readActivePluginRef(installRoot = pluginInstallRoot()): string | undefined {
  const path = join(installRoot, "active.json");
  if (!existsSync(path)) return undefined;
  const state = JSON.parse(readFileSync(path, "utf8")) as { schemaVersion?: unknown; ref?: unknown };
  if (state.schemaVersion !== 1 || typeof state.ref !== "string") {
    throw new Error(`Invalid Plugin active state: ${path}`);
  }
  parsePluginRef(state.ref);
  return state.ref;
}

export interface PluginSelection {
  plugin: PluginDefinition;
  source: "injected" | "installed";
  selectedBy: "profile" | "distribution" | "only";
}

/** One current version per installed product. Older Hosts kept a single cross-product pointer. */
function installedRefs(root: string): Map<string, string> {
  const refs = new Map<string, string>();
  if (!existsSync(root)) return refs;
  const legacy = readActivePluginRef(root);
  if (legacy) refs.set(parsePluginRef(legacy).id, legacy);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !PLUGIN_ID_PATTERN.test(entry.name)) continue;
    const product = join(root, entry.name);
    const current = readActivePluginRef(product);
    if (current) {
      if (parsePluginRef(current).id !== entry.name) throw new Error(`Invalid current Plugin ref for ${entry.name}`);
      refs.set(entry.name, current);
    } else if (!refs.has(entry.name)) {
      // Retained legacy versions are still usable after a different product was activated.
      const versions = readdirSync(product, { withFileTypes: true }).filter(v => v.isDirectory() && /^\d+\.\d+\.\d+$/.test(v.name) && existsSync(join(product, v.name, "plugin.json")))
        .map(v => v.name).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      if (versions.length) refs.set(entry.name, `${entry.name}@${versions[0]}`);
    }
  }
  return refs;
}

export interface PluginSources {
  embedded?: readonly PluginDefinition[];
  /** Ordered exact version references from a runtime distribution manifest. */
  refs?: readonly string[];
}

/** @spec A profile selects one product; otherwise the first distribution entry is the default. */
export async function selectPlugin({ embedded = [], refs = [] }: PluginSources = {}, requested?: string,
  root = pluginInstallRoot()): Promise<PluginSelection | undefined> {
  const id = requested ?? (refs[0] ? parsePluginRef(refs[0]).id : embedded[0]?.id);
  const selectedBy = requested ? "profile" : "distribution";
  const pinned = refs.find(ref => parsePluginRef(ref).id === id);
  const plugin = embedded.find(item => item.id === id && (!pinned || pinned === `${item.id}@${item.version}`));
  if (plugin) return { plugin, source: "injected", selectedBy };
  if (pinned) return { plugin: await loadInstalledPlugin(pinned, root), source: "installed", selectedBy };
  const installed = installedRefs(root);
  const available = [...new Set([...installed.keys(), ...embedded.map(item => item.id)])].sort();
  if (!id && !available.length) return undefined;
  if (!id && available.length > 1) throw new Error(`Set profile.plugin to one of: ${available.join(", ")}`);
  const chosen = id ?? available[0]!;
  const ref = installed.get(chosen);
  if (!ref) throw new Error(`Plugin '${chosen}' is unavailable. Available plugins: ${available.join(", ") || "(none)"}`);
  return { plugin: await loadInstalledPlugin(ref, root), source: "installed", selectedBy: requested ? "profile" : "only" };
}
