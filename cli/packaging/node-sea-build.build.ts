import { test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildNodeSeaDoctor } from "../scripts/build-node-sea-doctor";
import { checkChat } from "./chat";

test.skipIf(!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch))(
  "Node SEA runs Pi Chat without installed packages or native TUI assets", async () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-sea-test-"));
    try {
      const outfile = join(root, "doctor");
      await buildNodeSeaDoctor({
        entry: resolve(import.meta.dir, "../src/app/entry.ts"), outfile,
        target: { platform: process.platform, arch: process.arch },
      });
      await checkChat([outfile]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
