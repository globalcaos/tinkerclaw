/**
 * FORK 2026-12-11 (F): `promptLedger.status` returns the counts by state, the open entries and the
 * counters since boot, and is a READ-scope method. On the base commit the method does not exist.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { READ_SCOPE, resolveLeastPrivilegeOperatorScopesForMethod } from "../method-scopes.js";
import { PromptLedger, setPromptLedgerForTest } from "../prompt-ledger.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { coreGatewayHandlers } from "../server-methods.js";
import { promptLedgerStatusHandlers } from "./prompt-ledger-status.js";

const SESSION = "agent:main:tinker:abc";
let dir = "";

afterEach(() => {
  setPromptLedgerForTest(undefined);
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("promptLedger.status", () => {
  it("returns counts by state, open entries and counters", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ledger-status-"));
    const ledger = new PromptLedger({ dir, bootId: "boot-x", log: { info() {}, warn() {} } });
    setPromptLedgerForTest(ledger);
    const accept = (key: string) =>
      ledger.accept({ key, sessionKey: SESSION, agentId: "main", params: { message: key } });
    accept("k-a");
    accept("wake-k-b");
    accept("k-c");
    ledger.markStarted("k-a", "k-a");
    ledger.refused("wake-k-b", "opus");
    ledger.runEnded("k-c", { ok: true });
    accept("k-d");
    ledger.noteTurnText("k-d", SESSION, 5);
    ledger.runEnded("k-d", { ok: true });

    const respond = vi.fn();
    void promptLedgerStatusHandlers["promptLedger.status"]({
      req: {} as never,
      params: {},
      respond,
      context: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledTimes(1);
    const [ok, payload] = respond.mock.calls[0] as [boolean, ReturnType<PromptLedger["status"]>];
    expect(ok).toBe(true);
    expect(payload.bootId).toBe("boot-x");
    expect(payload.counts).toEqual({
      accepted: 0,
      started: 1,
      steered: 0,
      backlogged: 0,
      waiting: 1,
      total: 2,
    });
    expect(payload.open.map((e) => [e.key, e.state, e.source])).toEqual([
      ["k-a", "started", "owner"],
      ["wake-k-b", "waiting", "ticket-wake"],
    ]);
    expect(payload.open[1]).toMatchObject({
      lastError: "no-capacity",
      nextTryAt: expect.any(Number),
    });
    expect(payload.counters).toMatchObject({
      accepted: 4,
      waiting: 1,
      settled: { answered: 1, silent: 1 },
      redispatched: { boot: 0, retry: 0 },
    });
    // What the ticket sweep and the wake watcher read (openclaw-ticket.mjs, wake-on-finish.mjs).
    expect(payload.silentEnds).toEqual([
      { sessionKey: SESSION, runId: "k-d", tools: 5, at: expect.any(Number) },
    ]);
  });

  it("is registered, listed and read-only", () => {
    expect(coreGatewayHandlers["promptLedger.status"]).toBeTypeOf("function");
    expect(listGatewayMethods()).toContain("promptLedger.status");
    expect(resolveLeastPrivilegeOperatorScopesForMethod("promptLedger.status")).toEqual([
      READ_SCOPE,
    ]);
  });
});
