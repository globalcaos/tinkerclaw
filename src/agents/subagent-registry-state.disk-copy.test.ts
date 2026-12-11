import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withEnv } from "../test-utils/env.js";
import {
  __resetSubagentRunsDiskCopyForTest,
  __subagentRunsDiskReadsForTest,
  getSubagentRunsSnapshotForRead,
  persistSubagentRunsToDisk,
} from "./subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

// FORK 2026-12-09 (gateway RAM, lane CHURN): runs.json is parsed again only when its inode, size or
// mtime moved, or when the last read was too close to its mtime to trust (same-tick write).

const QUIET_PAST_MS = 60_000;

function run(id: string, task: string) {
  return {
    runId: id,
    childSessionKey: `agent:main:subagent:${id}`,
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task,
    cleanup: "keep",
    createdAt: 1,
    startedAt: 2,
  };
}

describe("subagents/runs.json disk copy", () => {
  let root: string;
  let stateDir: string;
  let registryPath: string;

  const writeRuns = (runs: Record<string, unknown>, mtimeMs = Date.now() - QUIET_PAST_MS) => {
    fs.writeFileSync(registryPath, JSON.stringify({ version: 2, runs }), "utf-8");
    // A file last written a minute ago: outside the same-tick window, so a read of it is trusted.
    fs.utimesSync(registryPath, mtimeMs / 1000, mtimeMs / 1000);
  };
  const snapshot = () =>
    withEnv({ OPENCLAW_STATE_DIR: stateDir, OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_DISK: "1" }, () =>
      getSubagentRunsSnapshotForRead(new Map()),
    );
  const readsDuring = (fn: () => void) => {
    const before = __subagentRunsDiskReadsForTest();
    fn();
    return __subagentRunsDiskReadsForTest() - before;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-runs-copy-"));
    stateDir = path.join(root, "state");
    registryPath = path.join(stateDir, "subagents", "runs.json");
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    __resetSubagentRunsDiskCopyForTest();
  });

  afterEach(() => {
    __resetSubagentRunsDiskCopyForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("parses the file once while it does not change", () => {
    writeRuns({ r1: run("r1", "one") });
    expect(readsDuring(() => snapshot())).toBe(1);
    expect(readsDuring(() => snapshot())).toBe(0);
    expect(readsDuring(() => snapshot())).toBe(0);
    expect(snapshot().get("r1")?.task).toBe("one");
  });

  it("reads again after a write that changes the size, and after a same-size write with a new mtime", () => {
    writeRuns({ r1: run("r1", "one") });
    snapshot();
    writeRuns({ r1: run("r1", "one"), r2: run("r2", "two") });
    expect(readsDuring(() => expect(snapshot().get("r2")?.task).toBe("two"))).toBe(1);
    // Same length, other content, mtime moved by one second.
    writeRuns({ r1: run("r1", "uno"), r2: run("r2", "two") }, Date.now() - QUIET_PAST_MS + 1_000);
    expect(readsDuring(() => expect(snapshot().get("r1")?.task).toBe("uno"))).toBe(1);
    expect(readsDuring(() => snapshot())).toBe(0);
  });

  it("does not trust a read made in the same moment the file was written", () => {
    writeRuns({ r1: run("r1", "one") }, Date.now());
    expect(readsDuring(() => snapshot())).toBe(1);
    // Still inside the same-tick window: a same-size write now would keep size and mtime.
    expect(readsDuring(() => snapshot())).toBe(1);
  });

  it("drops the copy on this process's own write", () => {
    writeRuns({ r1: run("r1", "one") });
    snapshot();
    expect(readsDuring(() => snapshot())).toBe(0);
    withEnv({ OPENCLAW_STATE_DIR: stateDir }, () =>
      persistSubagentRunsToDisk(
        new Map([["r1", run("r1", "one") as unknown as SubagentRunRecord]]),
      ),
    );
    expect(readsDuring(() => snapshot())).toBe(1);
  });

  it("a missing file gives no runs and keeps no copy", () => {
    expect(snapshot().size).toBe(0);
    expect(readsDuring(() => snapshot())).toBe(1);
  });
});
