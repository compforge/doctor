/** Doctor owns customer-site defaults; the shared toolbox only enforces supplied limits. */
export const DEFAULT_LOG_CAPTURE_POLICY = {
  timeoutMs: 60_000,
  totalTimeoutMs: 10 * 60_000,
  concurrency: 4,
  maxBytesPerCapture: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
};
