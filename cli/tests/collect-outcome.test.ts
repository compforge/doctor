import { expect, test } from "bun:test";
import { aggregateEvidence } from "../src/collect/outcome";
import { logEvidenceStatus } from "../src/collect/log/probe/capture";
import { CommandStatus } from "../src/command/status";
import type { EvidenceResult } from "@compforge/doctor-plugin";

test("only final evidence contributes to command completion", () => {
  const found: EvidenceResult = { status: "collected" };
  const absent: EvidenceResult = { status: "not_found" };
  const unused: EvidenceResult = { status: "unnecessary", reason: "feature disabled" };
  const partial: EvidenceResult = { status: "partial", reason: "limit" };
  const missing: EvidenceResult = { status: "unavailable", reason: "no configuration" };
  const failed: EvidenceResult = { status: "failed", reason: "timeout" };
  expect(aggregateEvidence([])).toBe(CommandStatus.Ok);
  expect(aggregateEvidence([unused])).toBe(CommandStatus.Ok);
  expect(aggregateEvidence([found, absent, unused])).toBe(CommandStatus.Ok);
  expect(aggregateEvidence([missing, failed, unused])).toBe(CommandStatus.Failed);
  expect(aggregateEvidence([partial])).toBe(CommandStatus.Partial);
  expect(aggregateEvidence([found, missing])).toBe(CommandStatus.Partial);
  expect(aggregateEvidence([absent, failed])).toBe(CommandStatus.Partial);
});

test("log capture separates missing prerequisites from failed reads and unnecessary reads", () => {
  expect(logEvidenceStatus({ captureStatus: "unavailable", readStarted: false })).toBe("unavailable");
  expect(logEvidenceStatus({ captureStatus: "unavailable", readStarted: true })).toBe("failed");
  expect(logEvidenceStatus({ captureStatus: "skipped" })).toBe("unnecessary");
  expect(logEvidenceStatus({ captureStatus: "partial" })).toBe("partial");
  expect(logEvidenceStatus({ captureStatus: "complete" })).toBe("collected");
});
