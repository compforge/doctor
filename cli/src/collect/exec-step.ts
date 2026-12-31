import type { EvidenceBundle } from "./evidence";
import type { ExecResult } from "@compforge/harness-toolbox/kubernetes/executor";
import { failReason } from "../infra/k8s/result";

export function recordExecEvidence(
  bundle: EvidenceBundle,
  id: string,
  res: ExecResult,
  ext = "txt",
) {
  return bundle.record(id, {
    status: res.ok ? "collected" : "failed",
    reason: res.ok ? undefined : failReason(res),
    command: res.command,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    output: res.stdout,
    stderr: res.stderr,
    ext,
  });
}
