// Evidence Bundle：一次采集的完整产物目录。
//   <dir>/collection.json 身份/参数/时间窗/证据结果/每步状态——由最终 manifest 索引
//   <dir>/raw/facts.json  结构化 Facts；collection 只索引，不内嵌
//   <dir>/raw/NN-<id>.*   每步原始 stdout（stderr 非空时并入，带分隔标记）
//   <dir>/summary.md      规则层事实摘要——给人看
// 原则：失败步骤也留上下文；原始证据与结论分开（分析产物后续单独落 analysis.md，不覆盖事实）。
import type { EvidenceResult, EvidenceStatus } from "@compforge/doctor-plugin";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OperationRisk } from "../command/approval";

export type StepStatus = "ok" | "failed" | "skipped";

// risk 表示该步骤实际执行到的最高副作用等级，而不是命令类别猜测。
export type StepRisk = OperationRisk;

export interface StepInput {
  service?: string;
  id: string;
  title: string;
  risk: StepRisk;
  status: StepStatus;
  /** 失败、跳过或降级的原因。 */
  reason?: string;
  reasonCode?: string;
  sourceCode?: string | number;
  command?: string[];
  reused?: boolean;
  startedAt?: string;
  observedAt?: string;
  request?: { verb: "get" | "list"; apiVersion: string; resource: string; namespace?: string; name?: string; labelSelector?: string };
  exitCode?: number | null;
  durationMs?: number;
  output?: string;
  stderr?: string;
  /** 已流式落盘的完整原始 stdout；record 时移入 raw/，不经过通用文本截断。 */
  rawFilePath?: string;
  /** raw 文件扩展名，默认 txt */
  ext?: string;
}

export interface StepRecord {
  service?: string;
  id: string;
  title: string;
  risk: StepRisk;
  status: StepStatus;
  reason?: string;
  reason_code?: string;
  source_code?: string | number;
  command?: string[];
  reused?: boolean;
  started_at?: string;
  observed_at?: string;
  request?: { verb: "get" | "list"; apiVersion: string; resource: string; namespace?: string; name?: string; labelSelector?: string };
  exit_code?: number | null;
  duration_ms?: number;
  raw_file?: string;
  /** Persistence truncation is independent of whether the remote step itself succeeded. */
  truncation?: { reason: "raw_byte_limit"; original_bytes: number; limit_bytes: number };
}

export interface EvidenceSpec {
  service?: string;
  id: string;
  title: string;
  risk?: StepRisk;
}

export type EvidenceItem = Omit<EvidenceSpec, "risk"> & EvidenceResult;

// A probe may produce an operation log together with its result. Only the result enters aggregation.
type ProbeDetails = Omit<StepInput, keyof EvidenceSpec | "risk" | "status"> & { stepStatus?: StepStatus };
type Capture = ProbeDetails & { status: EvidenceStatus; errorKind?: string; errorCode?: string | number };

export const EVIDENCE_UNREACHED_REASON = "采集流程未到达该步骤（doctor 未记录原因）";

export interface CollectionMeta {
  /** Domain evidence entrypoints, relative to this artifact directory. */
  files?: Readonly<Record<string, string>>;
  doctorVersion: string;
  kubectlVersion?: string;
  target: Record<string, unknown>;
  /** Command 选入 Evidence 的可持久化、已脱敏领域 Facts；与 Probe Observations 分开存放。 */
  inspectionFacts: Record<string, unknown>;
  params: Record<string, unknown>;
  startedAt: string;
  finishedAt: string;
}

// 单文件上限。超限时保头 + 保尾：头部是命令回显/表头，尾部是最新状态，中段最可弃。
const RAW_CAP_BYTES = 512 * 1024;
const HEAD_KEEP = 16 * 1024;

export function truncateRaw(text: string, cap: number = RAW_CAP_BYTES, headKeep: number = HEAD_KEEP): string {
  if (Buffer.byteLength(text, "utf-8") <= cap) return text;
  const head = text.slice(0, headKeep);
  const tailBudget = cap - headKeep;
  const tail = text.slice(-tailBudget);
  const dropped = Buffer.byteLength(text, "utf-8") - cap;
  return `${head}\n\n...[doctor: truncated ~${dropped} bytes]...\n\n${tail}`;
}

export class EvidenceBundle {
  readonly dir: string;
  private readonly steps: StepRecord[] = [];
  private readonly pendingSpecs = new Map<string, EvidenceSpec>();
  private readonly items = new Map<string, EvidenceItem>();
  private seq = 0;

  constructor(dir: string, specs: readonly EvidenceSpec[] = []) {
    this.dir = dir;
    mkdirSync(join(dir, "raw"), { recursive: true });
    for (const spec of specs) {
      if (this.pendingSpecs.has(spec.id)) throw new Error("重复声明证据 " + spec.id);
      this.pendingSpecs.set(spec.id, spec);
    }
  }

  /** @spec Step IDs remain unchanged in evidence; raw filenames are single safe path components. */
  addStep(input: StepInput): StepRecord {
    this.seq += 1;
    const record: StepRecord = {
      id: input.id,
      service: input.service,
      title: input.title,
      risk: input.risk,
      status: input.status,
      reason: input.reason,
      reason_code: input.reasonCode,
      source_code: input.sourceCode,
      command: input.command,
      request: input.request,
      reused: input.reused,
      started_at: input.startedAt,
      observed_at: input.observedAt,
      exit_code: input.exitCode,
      duration_ms: input.durationMs,
    };
    const body = composeRawBody(input.output, input.stderr);
    const name = `${String(this.seq).padStart(2, "0")}-${input.id}.${input.ext ?? "txt"}`
      .replace(/[^a-zA-Z0-9._-]/g, "-");
    if (input.rawFilePath) {
      renameSync(input.rawFilePath, join(this.dir, "raw", name));
      record.raw_file = `raw/${name}`;
    } else if (body) {
      writeFileSync(join(this.dir, "raw", name), truncateRaw(body), "utf-8");
      record.raw_file = `raw/${name}`;
      const bytes = Buffer.byteLength(body, "utf8");
      if (bytes > RAW_CAP_BYTES) record.truncation = { reason: "raw_byte_limit", original_bytes: bytes, limit_bytes: RAW_CAP_BYTES };
    }
    this.steps.push(record);
    return record;
  }

  /** @spec Retries may append steps. Each requested item has exactly one final result.
   * @link cli/docs/commands/collect.md
   */
  record(item: EvidenceSpec & Capture): void;
  record(id: string, result: Capture): void;
  record(input: string | (EvidenceSpec & Capture), result?: Capture): void {
    const id = typeof input === "string" ? input : input.id;
    if (this.items.has(id)) throw new Error(`Evidence 检验项 '${id}' 被填了两次`);
    const spec = typeof input === "string" ? this.pendingSpecs.get(id) : input;
    if (!spec) throw new Error(`Evidence 检验项 '${id}' 未声明`);
    const value = typeof input === "string" ? result! : input;
    const { service, title, risk } = spec;
    const { status, reason } = value;
    if (status !== "collected" && status !== "not_found" && !reason?.trim()) {
      throw new Error(`Evidence '${id}' requires a reason for ${status}`);
    }
    if (risk) {
      const stepStatus = value.stepStatus ?? (status === "failed" ? "failed"
        : status === "unavailable" || status === "unnecessary" ? "skipped" : "ok");
      this.addStep({ ...value, id, title, service, risk, status: stepStatus });
    }
    const identity = { id, service, title };
    if (status === "failed") {
      this.items.set(id, { ...identity, status, reason: reason!,
        errorKind: value.errorKind ?? value.reasonCode, errorCode: value.errorCode ?? value.sourceCode });
    } else if (status === "collected" || status === "not_found") {
      this.items.set(id, { ...identity, status });
    } else {
      this.items.set(id, { ...identity, status, reason: reason! });
    }
    this.pendingSpecs.delete(id);
  }

  settle(reason: string = EVIDENCE_UNREACHED_REASON, ids?: readonly string[]): void {
    for (const id of ids ?? this.pendingSpecs.keys()) {
      const spec = this.pendingSpecs.get(id);
      if (spec) this.record({ id, title: spec.title, service: spec.service, status: "unavailable", reason });
    }
  }

  getItems(): readonly EvidenceItem[] {
    return [
      ...this.items.values(),
      ...[...this.pendingSpecs.values()].map(({ id, service, title }) =>
        ({ id, service, title, status: "unavailable" as const, reason: EVIDENCE_UNREACHED_REASON })),
    ];
  }

  getSteps(): readonly StepRecord[] {
    return this.steps;
  }

  writeCollection(meta: CollectionMeta): void {
    this.settle();
    // Facts have already passed collection budgets; text truncation would corrupt their JSON.
    const factsFile = "raw/facts.json";
    writeFileSync(join(this.dir, factsFile), `${JSON.stringify(meta.inspectionFacts, null, 2)}\n`, "utf-8");
    const collection = {
      files: { ...meta.files, facts: factsFile },
      items: this.getItems(),
      doctor_version: meta.doctorVersion,
      kubectl_version: meta.kubectlVersion,
      target: meta.target,
      params: meta.params,
      started_at: meta.startedAt,
      finished_at: meta.finishedAt,
      steps: this.steps,
    };
    writeFileSync(join(this.dir, "collection.json"), `${JSON.stringify(collection, null, 2)}\n`, "utf-8");
  }

  writeSummary(markdown: string): void {
    writeFileSync(join(this.dir, "summary.md"), markdown.endsWith("\n") ? markdown : `${markdown}\n`, "utf-8");
  }
}

function composeRawBody(stdout?: string, stderr?: string): string {
  const out = stdout ?? "";
  const err = (stderr ?? "").trim();
  if (!out && !err) return "";
  if (!err) return out;
  return `${out}\n----- stderr -----\n${err}\n`;
}
