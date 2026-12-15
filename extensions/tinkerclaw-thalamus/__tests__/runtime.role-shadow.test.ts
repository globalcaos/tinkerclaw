import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getCallRouter,
  getToolResultDigester,
  getWorkerProvider,
  type ThalamusBoardLike,
} from "openclaw/plugin-sdk/fork-thalamus";
import { afterEach, describe, expect, it } from "vitest";
import type { CallRouteCall } from "../../../src/infra/thalamus-call-router.js";
import { NOW, R, supplies } from "../../../src/shared/thalamus-v4.test-support.js";
import type { AgentEventLike } from "../src/cache-feed.js";
import { parseConfig } from "../src/config.js";
import type { ModelCaller } from "../src/model-caller.js";
import { createRuntime, resultText, type RuntimeDeps } from "../src/runtime.js";
import { ThalamusStore } from "../src/store.js";

// Phase D2 wiring: the fresh-point services, the digester seam and the Claude Code worker lane, as the runtime starts them.

const extensionRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const board = (): ThalamusBoardLike => ({
  rungs: [R.opus, R.sonnet, R.haiku, R.grok],
  supplies: supplies(),
  contextWindowFor: () => 1_000_000,
  dialIdx: 3,
  builtAtMs: NOW,
});

function make(raw: Record<string, unknown> = {}, over: Partial<RuntimeDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "thalamus-fresh-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  const store = new ThalamusStore(":memory:");
  const listeners: Array<(e: AgentEventLike) => void> = [];
  const rt = createRuntime({
    config: parseConfig({ dataDir, ...raw }),
    extensionRoot,
    gatewayPort: 18789,
    gatewayCfg: () => ({}),
    onAgentEvent: (l) => {
      listeners.push(l);
      return () => void listeners.splice(listeners.indexOf(l), 1);
    },
    broadcast: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => NOW,
    readBoard: () => board(),
    handPicked: () => false,
    listing: () => [],
    attribute: () => [],
    readText: () => "",
    defer: (fn) => fn(),
    store,
    ...over,
  });
  stops.push(() => rt.stop());
  const emit = (e: Partial<AgentEventLike>) =>
    listeners.forEach((l) => l({ runId: "run-1", stream: "tool", ts: NOW, data: {}, ...e }));
  return { rt, store, dataDir, emit };
}

// FORK 2026-12-13 (role policy shadow): the runtime turns a `thalamus-role` event into one `role-shadow` fresh point.
const shadowEvt = (seq: number) => ({
  runId: "run-rs",
  seq,
  stream: "thalamus-role",
  sessionKey: "agent:main:tinker:newticket",
  data: {
    phase: "role-shadow",
    mode: "shadow",
    site: "chat",
    role: "worker",
    roleReason: "ticket of an area root",
    reason: "worker pair, no bias row",
    policy: { model: "claude-code/claude-opus-5-5", effort: "medium" },
    live: { model: "openai-codex/gpt-6.3-astra", effort: "high" },
    same: { model: false, effort: false },
    applied: false,
    prompt: "SECRET PROMPT TEXT",
  },
});

describe("role-shadow wiring", () => {
  it("records one role-shadow point per event, never acted, without the prompt", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    t.emit(shadowEvt(1) as never);
    const rows = t.store.listFreshPoints({ kind: "role-shadow" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "role-shadow",
      acted: false,
      model: "claude-code/claude-opus-5-5",
    });
    expect(JSON.stringify(rows[0])).not.toContain("SECRET PROMPT TEXT");
  });

  it("ignores other streams and other phases", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    t.emit({ stream: "thalamus-role", data: { phase: "other" } } as never);
    t.emit({ stream: "lifecycle", data: { phase: "role-shadow" } } as never);
    expect(t.store.listFreshPoints({ kind: "role-shadow" })).toHaveLength(0);
  });
});
