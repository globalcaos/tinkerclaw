import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPrefrontalMonitor, type SubagentRunInfo } from "../prefrontal-monitor.js";
import {
  clearRecoveryState,
  readRecoveryState,
  writeRecoveryState,
} from "../prefrontal-recovery.js";
import { DEFAULT_PREFRONTAL_CONFIG } from "../prefrontal-types.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "prefrontal-recovery-"));
  vi.stubEnv("OPENCLAW_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("keeps what is needed to find a running agent again: its session and its whole task", () => {
  const main = "agent:main:main";
  const task =
    "Read the long report, list every open point, and say for each one who has to act on it";
  const run = (id: string, over: Partial<SubagentRunInfo> = {}): SubagentRunInfo => ({
    runId: id,
    childSessionKey: `agent:main:subagent:${id}`,
    requesterSessionKey: main,
    task,
    model: "claude-code/claude-sonnet-5-5",
    createdAt: 1,
    startedAt: 1,
    ...over,
  });
  const runs = [run("r1"), run("r2", { endedAt: 2, outcome: { status: "ok" } })];
  const tree = createPrefrontalMonitor(DEFAULT_PREFRONTAL_CONFIG).buildTree(runs);

  writeRecoveryState(main, tree, runs, "the request");
  expect(readRecoveryState()).toMatchObject({
    prefrontalSessionKey: main,
    originalPrompt: "the request",
    activeSubagents: [
      {
        runId: "r1",
        childSessionKey: "agent:main:subagent:r1",
        task,
        model: "claude-code/claude-sonnet-5-5",
        status: "running",
      },
    ],
  });
  clearRecoveryState();
  expect(readRecoveryState()).toBeNull();
});
