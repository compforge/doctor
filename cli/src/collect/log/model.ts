import type { WorkloadInstance } from "@compforge/doctor-plugin";
import type { Diagnosis, Evidence, Fact, ObservationMeta } from "../protocol";
import type { EvidenceBundle } from "../evidence";
import type { LogCaptureResult, LogRecord } from "@compforge/harness-common";
import type { CommandContext } from "../../command";

export interface LogCollectOptions {
  /** Absent for Service/time-window collection; never invent a business ID for that mode. */
  bizId?: string;
  /** Compatibility input; normalized into keys before capture. */
  traceIds?: readonly string[];
  keys?: readonly import("./correlation").LogKey[];
  associationFacts?: import("../data/model").DataFacts;
  identities?: readonly import("./correlation").LogIdentityMatch[];
  resolutionGaps?: readonly string[];
  namespace: string;
  pod?: string;
  container?: string;
  kubeconfig?: string;
  context?: string;
  services: string[];
  window?: import("./window").LogTimeWindow;
  sourceIds?: Readonly<Record<string, readonly string[]>>;
  workloads?: Readonly<Record<string, readonly string[]>>;
  since?: string;
  sinceTime?: string;
  untilTime?: string;
  errorsOnly: boolean;
  pattern?: string;
  outputDir: string;
}

export interface LogProbeConfig extends LogCollectOptions {
  linePattern?: RegExp;
}

export interface LogWorkloadTarget {
  instance: WorkloadInstance & { container: string };
  /** Raw runtime Container IDs. Missing identities cannot be verified. */
  current?: string;
  previous?: string;
  hasPrevious: boolean;
}

export interface LogInspectionFacts {
  runtime: Fact<{ kubectlVersion?: string }, "log.runtime">;
  servicePods: Fact<{
    byService: Record<string, LogWorkloadTarget[]>;
    missing: Record<string, string[]>;
    workloadMissing?: Record<string, Record<string, string[]>>;
  }, "log.service-pods">;
}

export interface PreviousContainerLogObservation {
  container: string;
  events: readonly string[];
  /** 内容筛选生效时 previous 容器额外保留的未过滤尾部日志（被杀/崩溃容器的中断点取证）。 */
  unfilteredTail?: readonly string[];
}

export interface PodLogObservation {
  pod: string;
  /** 过滤后的逻辑日志事件；堆栈在单个 event 内保留为多行。 */
  events: readonly string[];
  previous?: readonly PreviousContainerLogObservation[];
  captureStatus: LogCaptureResult["captureStatus"];
}

export interface LogCaptureStats {
  bytesRead: number;
  reusedCaptureCount?: number;
  matchedPodCount: number;
  scannedPodCount: number;
  /** Elapsed since log collection began (includes discovery and queueing), before content filtering. */
  firstMatchMs?: number;
  wallMs: number;
}

export interface SourceLogObservation extends LogCaptureResult {
  sourceId: string;
  targetId?: string;
  owner?: import("./correlation").LogKey;
  events: readonly LogRecord[];
  durationMs: number;
  firstMatchMs?: number;
}

export interface ServiceLogObservation extends ObservationMeta {
  kind: "service-log";
  service: string;
  pods: readonly PodLogObservation[];
  sources?: readonly SourceLogObservation[];
  correlation?: import("@compforge/doctor-plugin").LogCorrelation;
  capture?: LogCaptureStats;
  /** Physical reads, including previous containers and independently requested time ranges. */
  requests?: readonly (LogCaptureResult & { pod: string; container: string; previous: boolean; rangeIndex?: number })[];
}

export type LogEvidence = Evidence<ServiceLogObservation, LogInspectionFacts>;
export type LogFinding = never;
export type LogDiagnosisGoal =
  | "log:collection"
  | "log:runtime"
  | "log:service-pods"
  | `log:service:${string}`
  | `log:pod:${string}:${string}`;
export type LogDiagnosis = Diagnosis<LogEvidence, LogFinding>;

/** 各日志来源筛选后的结构化投影；TXT 与 HTML renderer 只消费这一份时间线。 */
export interface LogTimelineRecord {
  kind: "log" | "collection_error";
  service: string;
  pod?: string;
  container?: string;
  instance: "current" | "previous" | "source";
  sourceId?: string;
  targetId?: string;
  owner?: import("./correlation").LogKey;
  stream?: string;
  sourceSequence?: number;
  /** previous 容器的未过滤尾部行（筛选生效时的中断点取证），未经过错误/内容筛选。 */
  unfiltered?: boolean;
  timestamp?: string;
  message: string;
  sequence: number;
  matches?: readonly import("./correlation").LogMatch[];
}

export interface LogCommandContext {
  command: CommandContext;
  startedAtMs?: number;
  config: LogProbeConfig;
  bundle: EvidenceBundle;
  log: (line: string) => void;
}

export interface LogRenderStats extends LogCaptureStats {
  sourceCount?: number;
  skippedCount?: number;
  completeCount?: number;
  plannedReadCount?: number;
  startedReadCount?: number;
  podCount: number;
  matchedEventCount: number;
  previousContainerCount: number;
  partialCount: number;
  unavailableCount: number;
}

export interface LogRenderResult {
  timeline: readonly LogTimelineRecord[];
  summary: string;
  stats: LogRenderStats;
}
