import type { LogCaptureOptions, LogCaptureResult, LogRecord } from "@compforge/harness-common";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diagnosticMessage } from "../../../command/diagnostic";
import { DEFAULT_LOG_CAPTURE_POLICY } from "../../../command/log-policy";
import type { LogCommandContext, LogProbeConfig } from "../model";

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
  let fd: number | undefined;
  let buffer = "";
  function flush() {
    if (!buffer) return;
    fd ??= openSync(path, "wx", 0o600);
    writeFileSync(fd, buffer);
    buffer = "";
  }
  let result: LogCaptureResult;
  try {
    ctx.command.signal.throwIfAborted();
    result = await read({
      sinceTime: config.sinceTime, untilTime: config.untilTime,
      maxBytes: DEFAULT_LOG_CAPTURE_POLICY.maxBytesPerCapture, timeoutMs: DEFAULT_LOG_CAPTURE_POLICY.timeoutMs,
      onRecord(record) {
        buffer += consume(record) + "\n";
        if (buffer.length >= 65536) flush();
      },
    });
    if (result.captureStatus !== "unavailable") flush();
  } catch (error) {
    result = unavailable(error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (fd !== undefined && result.captureStatus === "unavailable") unlinkSync(path);
  return {
    captureStatus: result.captureStatus, bytesRead: result.bytesRead, reused: result.reused,
    reason: result.reason && diagnosticMessage(result.reason), durationMs: Date.now() - started,
    rawFilePath: fd !== undefined && result.captureStatus !== "unavailable" ? path : undefined,
  };
}
