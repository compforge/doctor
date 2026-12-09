import { PLUGIN_ID_PATTERN } from "../../plugin/manifest";
import { parseDuration } from "@compforge/harness-toolbox/duration";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ProfileUpload } from "../../protocol";
import type { Config, Profile } from "./model";

export const DEFAULT_PROFILE = "default";

// 零配置可跑（能力阶梯第 0 级）：没有 config.yaml 也视为有一个 default profile，
// kubeconfig 留空，由 Kubernetes 目标解析统一选择 KUBECONFIG 或 kubectl 默认路径；
// 问答等更高能力随 profile 补齐 llm / server 自动解锁，不靠显式"模式"开关。
function defaultConfig(): Config {
  return {
    default_profile: DEFAULT_PROFILE,
    profiles: {
      [DEFAULT_PROFILE]: { readonly: true },
    },
  };
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a map`);
  }
  return value as Record<string, unknown>;
}

function optionalScalar(
  value: unknown,
  type: "string" | "number" | "boolean",
  label: string,
): void {
  if (value !== undefined && typeof value !== type) {
    throw new Error(`${label} must be a ${type}`);
  }
}

function optionalMap(value: unknown, label: string): Record<string, unknown> | undefined {
  return value === undefined ? undefined : objectValue(value, label);
}

function validateProfileShape(value: unknown, name: string): Profile {
  const profile = objectValue(value, `profile '${name}'`);
  if (profile.readonly !== undefined && typeof profile.readonly !== "boolean") {
    throw new Error(`profile '${name}'.readonly must be a boolean`);
  }
  optionalScalar(profile.server, "string", `profile '${name}'.server`);
  optionalScalar(profile.namespace, "string", `profile '${name}'.namespace`);

  const kube = optionalMap(profile.kube, `profile '${name}'.kube`);
  if (kube) {
    optionalScalar(kube.kubeconfig_path, "string", `profile '${name}'.kube.kubeconfig_path`);
    optionalScalar(kube.debug_image, "string", `profile '${name}'.kube.debug_image`);
  }
  if (profile.plugin !== undefined && (typeof profile.plugin !== "string" || !PLUGIN_ID_PATTERN.test(profile.plugin))) {
    throw new Error(`profile '${name}'.plugin must be a plugin ID`);
  }

  const stringMaps = ["db", "redis", "registry", "llm"] as const;
  for (const field of stringMaps) {
    const section = optionalMap(profile[field], `profile '${name}'.${field}`);
    if (!section) continue;
    for (const [key, item] of Object.entries(section)) {
      if (item === undefined) continue;
      const allowed = (field === "db" && key === "port_override") || (field === "llm" && ["context_window", "max_tokens"].includes(key))
        ? "number"
        : field === "llm" && key === "thinking"
          ? "boolean"
          : "string";
      optionalScalar(item, allowed, `profile '${name}'.${field}.${key}`);
    }
  }
  const overview = optionalMap(profile.overview, `profile '${name}'.overview`);
  if (overview?.sample_count !== undefined
    && (typeof overview.sample_count !== "number" || !Number.isSafeInteger(overview.sample_count) || overview.sample_count <= 0)) {
    throw new Error(`profile '${name}'.overview.sample_count must be a positive integer`);
  }
  const log = optionalMap(profile.log, `profile '${name}'.log`);
  if (log?.timePadding !== undefined) {
    optionalScalar(log.timePadding, "string", `profile '${name}'.log.timePadding`);
    try { parseDuration(log.timePadding as string); }
    catch { throw new Error(`profile '${name}'.log.timePadding must be a positive duration, for example 10m`); }
  }
  for (const [field, value] of [
    ["overview.collect_concurrency", overview?.collect_concurrency],
    ["log.concurrency", log?.concurrency],
  ] as const) {
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) {
      throw new Error(`profile '${name}'.${field} must be a positive integer`);
    }
  }
  if (profile.prometheus !== undefined) throw new Error(`profile '${name}'.prometheus is no longer supported; use metricdb with optional kind`);
  const metricdb = optionalMap(profile.metricdb, `profile '${name}'.metricdb`);
  if (metricdb) {
    if (metricdb.kind !== undefined && !["prometheus", "victoriametrics"].includes(metricdb.kind as string)) {
      throw new Error(`profile '${name}'.metricdb.kind must be prometheus or victoriametrics`);
    }
    const collector = optionalMap(metricdb.collector, `profile '${name}'.metricdb.collector`);
    for (const [path, endpoint] of [["metricdb", metricdb], ["metricdb.collector", collector]] as const) {
      if (!endpoint) continue;
      if (typeof endpoint.url !== "string" || !endpoint.url.trim()) {
        throw new Error(`profile '${name}'.${path}.url must be a non-empty string`);
      }
      const allowed = path === "metricdb" ? ["kind", "collector", "url", "username", "password"] : ["url", "username", "password"];
      for (const key of Object.keys(endpoint)) {
        if (!allowed.includes(key)) throw new Error(`profile '${name}'.${path}.${key} is not supported`);
      }
      for (const key of ["username", "password"]) optionalScalar(endpoint[key], "string", `profile '${name}'.${path}.${key}`);
    }
  }
  return { readonly: true, ...profile } as Profile;
}

function parseConfig(data: unknown, path: string): Config {
  const root = objectValue(data, `config ${path}`);
  optionalScalar(root.default_profile, "string", "config.default_profile");
  const profiles = objectValue(root.profiles, "config.profiles");
  const validated = Object.fromEntries(
    Object.entries(profiles).map(([name, profile]) => [name, validateProfileShape(profile, name)]),
  );
  return {
    ...(root.default_profile !== undefined ? { default_profile: root.default_profile as string } : {}),
    profiles: validated,
  };
}

export function loadConfig(path: string): Config {
  // Empty config is an explicit opt-out, not a missing file eligible for a synthetic profile.
  if (path === "") return { profiles: {} };
  if (!existsSync(path)) return defaultConfig();
  const raw = readFileSync(path, "utf8");
  const data = parseYaml(raw) as unknown;
  // 空文件 / 没写 profiles / profiles 为空 map：同样按零配置对待，不再报错
  if (!data) return defaultConfig();
  const root = objectValue(data, `config ${path}`);
  if (root.profiles === undefined) return defaultConfig();
  const cfg = parseConfig(root, path);
  if (!cfg.profiles || Object.keys(cfg.profiles).length === 0) return defaultConfig();
  return cfg;
}

export interface ResolvedProfile {
  name: string;
  profile: Profile;
}

export function resolveProfile(cfg: Config, flag: string | undefined): ResolvedProfile {
  const names = Object.keys(cfg.profiles);
  if (names.length === 0) throw new Error("config has no profiles");

  if (flag) {
    const p = cfg.profiles[flag];
    if (!p) {
      throw new Error(`profile '${flag}' not found. available: ${names.join(", ")}`);
    }
    return { name: flag, profile: p };
  }

  if (cfg.default_profile) {
    const p = cfg.profiles[cfg.default_profile];
    if (!p) {
      throw new Error(
        `default_profile '${cfg.default_profile}' not found. available: ${names.join(", ")}`,
      );
    }
    return { name: cfg.default_profile, profile: p };
  }

  const first = names[0];
  return { name: first, profile: cfg.profiles[first] };
}

export interface ValidationResult {
  errors: string[];
  warnings: string[];
}

export function validateProfile(
  p: Profile,
  options: { requireServerLlm?: boolean } = {},
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (p.kube?.kubeconfig_path) {
    const path = expandHome(p.kube.kubeconfig_path);
    if (!existsSync(path)) {
      errors.push(`kubeconfig path not found: ${p.kube.kubeconfig_path}`);
    }
  }

  if (p.db) {
    if (!p.db.user) errors.push("db.user 必填（profile 只管 DB 身份，user/password 必须成对）");
    if (!p.db.password) errors.push("db.password 必填（profile 只管 DB 身份，user/password 必须成对）");
    if (p.readonly && p.db.user && /^(root|admin|rw)$/i.test(p.db.user)) {
      warnings.push(
        "profile readonly=true 但 db.user 看起来像 admin/root/rw — readonly 当前仅意图层，凭据是否真只读由用户保证",
      );
    }
  }

  if (p.redis?.url) {
    try {
      const url = new URL(p.redis.url);
      if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
        errors.push("redis.url 只支持 redis:// 或 rediss://");
      }
    } catch {
      errors.push("redis.url 不是有效 URL");
    }
  }
  if (p.redis?.username && !p.redis.password) {
    errors.push("redis.username 已配置时 redis.password 必填");
  }
  if (!!p.registry?.username !== !!p.registry?.password) {
    errors.push("registry.username / registry.password 必须成对配置");
  }
  if (p.metricdb) {
    if (p.metricdb.kind !== undefined && !["prometheus", "victoriametrics"].includes(p.metricdb.kind)) {
      errors.push("metricdb.kind 只支持 prometheus 或 victoriametrics");
    }
    for (const [path, endpoint] of [["metricdb", p.metricdb], ["metricdb.collector", p.metricdb.collector]] as const) {
      if (!endpoint) continue;
      try {
        if (!["http:", "https:"].includes(new URL(endpoint.url).protocol)) errors.push(`${path}.url 只支持 http:// 或 https://`);
      } catch {
        errors.push(`${path}.url 不是有效 URL`);
      }
      if (!!endpoint.username !== !!endpoint.password) errors.push(`${path}.username / ${path}.password 必须成对配置`);
    }
  }

  // 兼容远端模式：doctor-server 裸装无默认，配置 server 时凭据必须可随 profile 上传。
  if (p.server && options.requireServerLlm !== false) {
    const missingLlm: string[] = [];
    if (!p.llm?.provider) missingLlm.push("provider");
    if (!p.llm?.api_key) missingLlm.push("api_key");
    if (!p.llm?.model) missingLlm.push("model");
    if (missingLlm.length) {
      errors.push(`llm.${missingLlm.join("/")} 必填（server 端不读环境变量、不带默认）`);
    }
  }

  return { errors, warnings };
}

export function profileToUpload(p: Profile): ProfileUpload {
  const upload: ProfileUpload = { readonly: p.readonly };

  if (p.kube?.kubeconfig_path) {
    const path = expandHome(p.kube.kubeconfig_path);
    if (!existsSync(path)) {
      throw new Error(`kubeconfig not found: ${p.kube.kubeconfig_path}`);
    }
    upload.kube = { kubeconfig: readFileSync(path, "utf8") };
  }

  if (p.db) {
    if (!p.db.user || !p.db.password) {
      throw new Error("db.user / db.password 必填（profile 只管 DB 身份）");
    }
    upload.db = {
      user: p.db.user,
      password: p.db.password,
      ...(p.db.host_override ? { host_override: p.db.host_override } : {}),
      ...(p.db.port_override ? { port_override: p.db.port_override } : {}),
    };
  }
  if (p.llm) upload.llm = { ...p.llm };

  return upload;
}

export function expandHome(path: string): string {
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  if (path === "~") return homedir();
  return path;
}
