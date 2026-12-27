import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADMISSION_MAX_WAIT_MS,
  createRpcAdmission,
  resetRpcAdmissionForTest,
  type AdmissionTicket,
} from "./rpc-admission.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestHandler, RespondFn } from "./server-methods/types.js";

const operator = {
  connect: {
    role: "operator",
    scopes: ["operator.admin"],
    client: { id: "webchat-ui", version: "1", platform: "web", mode: "webchat" },
    minProtocol: 3,
    maxProtocol: 3,
  },
  connId: "c1",
} as unknown as Parameters<typeof handleGatewayRequest>[0]["client"];

function harness(opts?: { warm?: boolean; maxWaitMs?: number }) {
  let t = 1_000_000;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const admission = createRpcAdmission({
    now: () => t,
    startedAtMs: opts?.warm ? t : t - 10 * 60_000,
    classes: { "h.read": "history", "u.scan": "usage" },
    limits: {
      history: { normal: 2, warm: 1 },
      sessions: { normal: 2, warm: 1 },
      usage: { normal: 1, warm: 1 },
      budget: { normal: 1, warm: 1 },
      "budget-forced": { normal: 1, warm: 1 },
      scan: { normal: 2, warm: 1 },
    },
    warmWindowMs: 90_000,
    maxWaitMs: opts?.maxWaitMs,
    setTimer: (fn, ms) => timers.push({ at: t + ms, fn }),
  });
  const advance = (ms: number) => {
    t += ms;
    for (const timer of timers.splice(0)) {
      if (timer.at <= t) {
        timer.fn();
      } else {
        timers.push(timer);
      }
    }
  };
  const admit = (method: string, params: unknown, respond: RespondFn = vi.fn()) =>
    admission.admit({ method, params, client: operator, isWebchatConnect: true, respond });
  return { admission, admit, advance };
}

const started = async (ticket: AdmissionTicket | null) => {
  if (!ticket || ticket.kind !== "run") {
    return false;
  }
  let done = false;
  void ticket.ready.then(() => {
    done = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return done;
};

describe("rpc admission", () => {
  afterEach(() => {
    resetRpcAdmissionForTest(null);
  });

  it("never queues a cheap method", () => {
    expect(harness().admit("health", {})).toBeNull();
  });

  it("runs at most N per class, first in first out", async () => {
    const h = harness();
    const a = h.admit("h.read", { k: 1 });
    const b = h.admit("h.read", { k: 2 });
    const c = h.admit("h.read", { k: 3 });
    const d = h.admit("h.read", { k: 4 });
    expect(await started(a)).toBe(true);
    expect(await started(b)).toBe(true);
    expect(await started(c)).toBe(false);
    expect(await started(d)).toBe(false);
    expect(h.admission.stats().history).toMatchObject({ running: 2, waiting: 2 });
    if (a?.kind === "run") {
      a.release();
    }
    expect(await started(c)).toBe(true);
    expect(await started(d)).toBe(false);
    if (b?.kind === "run") {
      b.release();
    }
    expect(await started(d)).toBe(true);
  });

  it("classes do not wait for each other", async () => {
    const h = harness();
    const u1 = h.admit("u.scan", { a: 1 });
    const u2 = h.admit("u.scan", { a: 2 });
    const r = h.admit("h.read", { a: 1 });
    expect(await started(u1)).toBe(true);
    expect(await started(u2)).toBe(false);
    expect(await started(r)).toBe(true);
  });

  it("runs one at a time in the first 90 s, then N", async () => {
    // A max wait longer than the window: this test is about the warm limit alone.
    const h = harness({ warm: true, maxWaitMs: 10 * 60_000 });
    const a = h.admit("h.read", { k: 1 });
    const b = h.admit("h.read", { k: 2 });
    const c = h.admit("h.read", { k: 3 });
    expect(await started(a)).toBe(true);
    expect(await started(b)).toBe(false);
    h.advance(90_001);
    // The window closed: the held queue moves without waiting for a release.
    expect(await started(b)).toBe(true);
    expect(await started(c)).toBe(false);
  });

  it("an equal call that is waiting answers the new one; a running one does not", async () => {
    const h = harness();
    const running = h.admit("h.read", { s: "x" });
    h.admit("h.read", { s: "y" });
    const leaderRespond = vi.fn();
    const leader = h.admit("h.read", { s: "x", limit: 5 }, leaderRespond);
    const followerRespond = vi.fn();
    const follower = h.admit("h.read", { limit: 5, s: "x" }, followerRespond);
    expect(running?.kind).toBe("run");
    expect(follower?.kind).toBe("joined");
    expect(h.admit("h.read", { s: "x", limit: 6 })?.kind).toBe("run");
    if (leader?.kind !== "run" || follower?.kind !== "joined") {
      throw new Error("shape");
    }
    leader.respond(true, { rows: 3 }, undefined, { m: 1 });
    await follower.done;
    expect(leaderRespond).toHaveBeenCalledWith(true, { rows: 3 }, undefined, { m: 1 });
    expect(followerRespond).toHaveBeenCalledWith(true, { rows: 3 }, undefined, { m: 1 });
    expect(h.admission.stats().history?.joined).toBe(1);
    // Once it runs, a new equal call queues a fresh run of its own.
    if (running?.kind === "run") {
      running.release();
    }
    expect(await started(leader)).toBe(true);
    expect(h.admit("h.read", { s: "x", limit: 5 })?.kind).toBe("run");
  });

  it("a leader that throws answers its joined calls with an error", async () => {
    const h = harness();
    const first = h.admit("u.scan", {});
    const leader = h.admit("u.scan", { q: 1 });
    const followerRespond = vi.fn();
    const follower = h.admit("u.scan", { q: 1 }, followerRespond);
    if (first?.kind !== "run" || leader?.kind !== "run" || follower?.kind !== "joined") {
      throw new Error("shape");
    }
    first.release();
    await leader.ready;
    leader.release(new Error("boom"));
    await follower.done;
    expect(followerRespond.mock.calls[0]?.[0]).toBe(false);
    expect(followerRespond.mock.calls[0]?.[2]).toMatchObject({ message: "boom" });
  });

  it("a call queued for the max wait runs even while its class is full", async () => {
    // Integration review 2026-11-29: a class is FIFO, so one 80-100 s sessions.usage held every
    // later usage call past the page's 60 s request timeout.
    const h = harness();
    const running = h.admit("u.scan", { long: true });
    const queued = h.admit("u.scan", { other: true });
    expect(await started(running)).toBe(true);
    expect(await started(queued)).toBe(false);
    h.advance(ADMISSION_MAX_WAIT_MS - 1);
    expect(await started(queued)).toBe(false);
    h.advance(1);
    expect(await started(queued)).toBe(true);
    expect(h.admission.stats().usage).toMatchObject({ running: 2, waiting: 0, overdue: 1 });
    // Both settle; a later call gets the slot as usual.
    if (running?.kind === "run" && queued?.kind === "run") {
      running.release();
      queued.release();
    }
    expect(await started(h.admit("u.scan", { later: true }))).toBe(true);
  });

  it("an overdue start does not run a call that already started", async () => {
    const h = harness();
    const first = h.admit("u.scan", { n: 1 });
    const second = h.admit("u.scan", { n: 2 });
    if (first?.kind !== "run") {
      throw new Error("expected a run ticket");
    }
    first.release();
    expect(await started(second)).toBe(true);
    h.advance(ADMISSION_MAX_WAIT_MS);
    expect(h.admission.stats().usage).toMatchObject({ running: 1, overdue: 0 });
  });

  it("budget.usage never waits behind a running sessions.usage", async () => {
    const t = 1_000_000;
    const admission = createRpcAdmission({
      now: () => t,
      startedAtMs: t - 10 * 60_000,
      setTimer: () => undefined,
    });
    const admitReal = (method: string, params = {}) =>
      admission.admit({
        method,
        params,
        client: operator,
        isWebchatConnect: true,
        respond: vi.fn(),
      });
    expect(await started(admitReal("sessions.usage"))).toBe(true);
    // FORK 2026-12-22: nor behind forced reads, which take up to 10 s. After an account's limit each chat that ran
    // on it sends one at each check.
    for (let chat = 0; chat < 3; chat++) {
      admitReal("budget.usage", { forceRefresh: true });
    }
    expect(await started(admitReal("budget.usage"))).toBe(true);
    // usage.cost still shares sessions.usage's class.
    expect(await started(admitReal("usage.cost"))).toBe(false);
  });

  it("a heavy call made inside an admitted run skips the queue", () => {
    const h = harness();
    const outer = h.admit("u.scan", {});
    if (outer?.kind !== "run") {
      throw new Error("shape");
    }
    const inner = outer.runInSlot(() => h.admit("u.scan", { nested: true }));
    expect(inner).toBeNull();
    expect(h.admit("u.scan", { other: true })?.kind).toBe("run");
    expect(h.admission.stats().usage).toMatchObject({ running: 1, waiting: 1 });
  });

  it("through the dispatcher: bounded concurrency, equal waiting calls run once", async () => {
    resetRpcAdmissionForTest(
      createRpcAdmission({
        startedAtMs: 0,
        classes: { "test.heavy": "usage" },
      }),
    );
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const gates: Array<() => void> = [];
    const handler: GatewayRequestHandler = async ({ params, respond }) => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => gates.push(resolve));
      active -= 1;
      respond(true, { echo: params.k });
    };
    const context = { logGateway: { warn: vi.fn() } } as unknown as Parameters<
      typeof handleGatewayRequest
    >[0]["context"];
    const call = (k: number) => {
      const respond = vi.fn();
      const done = handleGatewayRequest({
        req: { type: "req", id: crypto.randomUUID(), method: "test.heavy", params: { k } },
        respond,
        client: operator,
        isWebchatConnect: () => true,
        context,
        extraHandlers: { "test.heavy": handler },
      });
      return { respond, done };
    };
    const calls = [call(1), call(2), call(2), call(2), call(3)];
    for (let i = 0; i < 20 && gates.length < 1; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    while (gates.length > 0 || calls.some((c) => c.respond.mock.calls.length === 0)) {
      gates.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    await Promise.all(calls.map((c) => c.done));
    expect(maxActive).toBe(1);
    expect(runs).toBe(3);
    expect(calls.map((c) => c.respond.mock.calls[0]?.[1])).toEqual([
      { echo: 1 },
      { echo: 2 },
      { echo: 2 },
      { echo: 2 },
      { echo: 3 },
    ]);
  });
});
