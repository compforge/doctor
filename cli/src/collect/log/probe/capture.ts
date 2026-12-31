import type { LogCaptureOptions, LogCaptureResult, LogRecord } from "@compforge/harness-common";
import { logTimestampNanos } from "@compforge/harness-toolbox/log";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diagnosticMessage } from "../../../command/diagnostic";
import { DEFAULT_LOG_CAPTURE_POLICY } from "../../../command/log-policy";
import type { LogCommandContext, LogProbeConfig } from "../model";

export function logEvidenceStatus(result: Pick<LogCaptureResult, "captureStatus" | "readStarted">) {
  switch (result.captureStatus) {
    case "complete": return "collected";
    case "partial": return "partial";
    case "skipped": return "unnecessary";
    case "unavailable": return result.readStarted ? "failed" : "unavailable";
  }
}

export function unavailable(error: unknown): LogCaptureResult {
  return { captureStatus: "unavailable", reason: diagnosticMessage(error), bytesRead: 0 };
}

/**
 * @rule Records are provisional until the backend verifies the instance. Discard unverified raw
 * data as well as matches. Each consumer writes its own raw artifact, including on replay.
 */
export async function captureRecords(ctx: LogCommandContext, config: LogProbeConfig,
  read: (options: LogCaptureOptions) => Promise<LogCaptureResult>,
  consume: (record: LogRecord) => string,
) {
  const path = join(ctx.bundle.dir, `.capture-${randomUUID()}`);
  const started = Date.now();
  // @why One custom snapshot may span multiple ranges. Preserve untimed records once.
  const ranges = config.window?.ranges;
  const intervals = ranges && ranges.length > 1 ? ranges.map(r => ({
    from: logTimestampNanos(r.sinceTime)!, to: logTimestampNanos(r.untilTime)!,
  })) : undefined;
  let fd: number | undefined;
  let buffer = "";
  function flush() {
    if (!buffer) return;
    fd ??= openSync(path, "wx", 0o600);
    writeFileSync(fd, buffer);
    buffer = "";
  }
  let result: LogCaptureResult;
  let verified = false;
  try {
    ctx.command.signal.throwIfAborted();
    result = await read({
      sinceTime: config.sinceTime, untilTime: config.untilTime,
      maxBytes: DEFAULT_LOG_CAPTURE_POLICY.maxBytesPerCapture, timeoutMs: DEFAULT_LOG_CAPTURE_POLICY.timeoutMs,
      onRecord(record) {
        if (intervals && record.timestamp) {
          const time = logTimestampNanos(record.timestamp);
          if (time !== undefined && !intervals.some(r => r.from <= time && time <= r.to)) return;
        }
        buffer += consume(record) + "\n";
        if (buffer.length >= 65536) flush();
      },
    });
    verified = result.captureStatus === "complete" || result.captureStatus === "partial";
    if (verified) flush();
  } catch (error) {
    verified = false;
    result = { ...unavailable(error), readStarted: true };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (fd !== undefined && !verified) unlinkSync(path);
  return {
    captureStatus: result.captureStatus, bytesRead: result.bytesRead, reused: result.reused,
    readStarted: result.readStarted, queueMs: result.queueMs, budgetWaitMs: result.budgetWaitMs,
    readMs: result.readMs, timeoutStage: result.timeoutStage,
    reason: result.reason && diagnosticMessage(result.reason), durationMs: Date.now() - started,
    rawFilePath: fd !== undefined && verified ? path : undefined,
  };
}
