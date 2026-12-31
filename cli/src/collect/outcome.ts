import type { EvidenceResult } from "@compforge/doctor-plugin";
import { CommandStatus } from "../command/status";

export function isEvidenceGap(item: EvidenceResult): boolean {
  return item.status === "partial" || item.status === "failed" || item.status === "unavailable";
}

/** @spec Only final answers count. A negative lookup answers the question, an unneeded read is neutral.
 * @link cli/docs/commands/collect.md
 */
export function aggregateEvidence(items: readonly EvidenceResult[]): CommandStatus {
  if (!items.some(isEvidenceGap)) return CommandStatus.Ok;
  return items.some(item => item.status === "collected" || item.status === "not_found" || item.status === "partial")
    ? CommandStatus.Partial : CommandStatus.Failed;
}
