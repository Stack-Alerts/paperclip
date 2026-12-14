// tests/mark-golden-live.spec.ts — real end-to-end test of the
// mark-golden performAction flow as the UI invokes it. Stand up a
// stub rclone that records every invocation, drive the full
// performAction("mark-golden", ...) path through the worker handler,
// and assert the sidecar write and delete both happen correctly.
//
// This complements cleanup.spec.ts (which only validates path safety)
// by proving the rclone I/O actually works.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

let dir: string;
let configPath: string;
let rcloneLogPath: string;
let harness: ReturnType<typeof createTestHarness>;

const LEAF = "Paperclip-Backups/test-cleanup-panel/2026/07/28/0930";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "paperclip-backup-markgolden-live-"));
  configPath = join(dir, "rclone.conf");
  rcloneLogPath = join(dir, "rclone.log");

  await writeFile(configPath, "[gdrive]\ntype = drive\n");

  const rclonePath = join(dir, "rclone");
  await writeFile(
    rclonePath,
    `#!/usr/bin/env bash
set -eu
log="${rcloneLogPath}"
ts=$(date +%s%3N)
argv_json=$(python3 -c 'import sys,json; print(json.dumps(sys.argv[1:]))' "$@")
echo "{\\"ts\\":\\"$ts\\",\\"argv\\":$argv_json,\\"stdin\\":\\"\\"}" >> "$log"
exit 0
`,
  );
  await chmod(rclonePath, 0o755);

  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  process.env.PAPERCLIP_BACKUP_CONFIG = JSON.stringify({
    rcloneRemote: "gdrive",
    rcloneConfig: configPath,
    gdriveTierRoot: "Paperclip-Backups",
    offsiteKeep: 5,
  });

  harness = createTestHarness({
    manifest,
    config: {
      rcloneRemote: "gdrive",
      rcloneConfig: configPath,
      gdriveTierRoot: "Paperclip-Backups",
      offsiteKeep: 5,
    },
  });
  await plugin.definition.setup(harness.ctx);
});

afterAll(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function readLog(): Promise<Array<{ ts: string; argv: string[]; stdin: string }>> {
  const txt = await readFile(rcloneLogPath, "utf8");
  return txt
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { ts: string; argv: string[]; stdin: string });
}

describe("mark-golden: live performAction end-to-end", () => {
  it("writes a .golden.json sidecar via rclone rcat when golden=true", async () => {
    await writeFile(rcloneLogPath, "");

    const result = (await harness.performAction("mark-golden", {
      leaf: LEAF,
      golden: true,
      setBy: "test-harness",
      reason: "verify-sidecar-write",
    })) as { ok: boolean; sidecarPath: string; message: string };

    // Capture real worker output for diagnosis
    // eslint-disable-next-line no-console
    console.log("MARK-GOLDEN RESULT:", JSON.stringify(result));

    const calls = await readLog();
    // eslint-disable-next-line no-console
    console.log("RCLONE CALLS:", JSON.stringify(calls, null, 2));

    expect(result.ok).toBe(true);
    expect(result.sidecarPath).toBe(`${LEAF}/.golden.json`);

    const rcatCall = calls.find((c) => c.argv[0] === "rcat");
    expect(rcatCall).toBeDefined();
    expect(rcatCall!.argv[rcatCall!.argv.length - 1]).toBe(
      `gdrive:${LEAF}/.golden.json`,
    );
  });

  it("deletes the sidecar via rclone deletefile when golden=false", async () => {
    await writeFile(rcloneLogPath, "");

    const result = (await harness.performAction("mark-golden", {
      leaf: LEAF,
      golden: false,
      setBy: "test-harness",
    })) as { ok: boolean; sidecarPath: string; message: string };

    expect(result.ok).toBe(true);

    const calls = await readLog();
    const deleteCall = calls.find((c) => c.argv[0] === "deletefile");
    expect(deleteCall).toBeDefined();
    expect(deleteCall!.argv[deleteCall!.argv.length - 1]).toBe(
      `gdrive:${LEAF}/.golden.json`,
    );
  });

  it("refuses invalid leaf paths before touching rclone", async () => {
    await writeFile(rcloneLogPath, "");

    const result = (await harness.performAction("mark-golden", {
      leaf: "/etc/passwd",
      golden: true,
    })) as { ok: boolean; message: string };

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/refusing to write sidecar outside known tier roots/);

    const calls = await readLog();
    expect(calls.length).toBe(0);
  });
});
