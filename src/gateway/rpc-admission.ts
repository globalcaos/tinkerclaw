// FORK 2026-11-29: admission for heavy RPCs at the gateway's one dispatcher (handleGatewayRequest).
//
// After a gateway start every open page asks for its history, the session list and the usage
// panels at the same moment; on the Pi that was 49 blocks of about 1 s in the first 2 minutes,
// with `sessions.usage` running 80 to 100 s twice at once. The heavy calls read whole transcripts
// or scan every session, and running ten of them side by side on one main thread makes each of
// them, and every cheap call between them, wait for all the others.
//
// Each heavy method belongs to a class; a class runs at most `normal` calls at once (`warm` during
// the first 90 s after the start), first in first out. A call equal to one still WAITING in the
// queue (same method, same params, same kind of client) does not queue a second run: it gets the
// answer of the waiting one. Calls already running are not joined here (sessions.usage joins its
// running twin in usage.ts). Cheap methods never queue. A heavy call made inside an admitted run
// (a plugin dispatching in-process) runs at once: its caller already holds the slot, and making it
// wait for a second one could deadlock a class of one.
//
// FORK 2026-11-29 (integration review): no call waits more than ADMISSION_MAX_WAIT_MS for a slot.
// A class runs FIFO, so one long call (sessions.usage ran 80 to 100 s on the Pi after a start)
// held every later call of its class behind it, past the page's 60 s request timeout. A call
// queued that long now runs beside the others, as it did before admission existed. And
// `budget.usage` has a class of its own: it renders a cached snapshot (its refresh is off the
// response path, a cold start or a forced read waits at most 10 s), and behind sessions.usage it
// was the empty budget graphs of 2026-09-03 again.
//
// FORK 2026-12-22: a forced read (`forceRefresh`) waits in a class of its own. After an account's
// limit every chat that ran on it sends one at each check, and the bars of a page, answered from
// memory, stood empty behind them for up to 10 s each.
import { AsyncLocalStorage } from "node:async_hooks";
import { ErrorCodes, errorShape } from "./protocol/index.js";
import type { GatewayClient, RespondFn } from "./server-methods/shared-types.js";

export type AdmissionClassName =
  | "history"
  | "sessions"
  | "usage"
  | "budget"
  | "budget-forced"
  | "scan";

export type AdmissionLimit = { normal: number; warm: number };

/** Methods that read large files or scan many sessions. Everything else is cheap. */
export const HEAVY_RPC_CLASSES: Readonly<Record<string, AdmissionClassName>> = {
  "chat.history": "history",
  "sessions.list": "sessions",
  "sessions.usage": "usage",
  "sessions.usage.timeseries": "usage",
  "sessions.usage.logs": "usage",
  "usage.cost": "usage",
  // tinkerclaw-budget-panel: 11.4 s on a restart (2026-10-06); a cached snapshot otherwise. Not
  // in `usage`: it must never wait behind a sessions.usage fold.
  "budget.usage": "budget",
  // tinkerclaw-budget-panel / forensic: read a session's transcript (5.2-5.5 s on a restart).
  "anatomy.session": "scan",
  "forensic.getLive": "scan",
  // learned-intuition and amygdala feeds: SQLite scans on GB-sized files (4.5 s one block).
  "amygdala.feed": "scan",
  "amygdala2.feed": "scan",
  "fractal.feed": "scan",
  "fractal.ledger": "scan",
  "fractal.promptStates": "scan",
};

export const DEFAULT_ADMISSION_LIMITS: Readonly<Record<AdmissionClassName, AdmissionLimit>> = {
  history: { normal: 2, warm: 1 },
  sessions: { normal: 2, warm: 1 },
  usage: { normal: 1, warm: 1 },
  budget: { normal: 1, warm: 1 },
  "budget-forced": { normal: 1, warm: 1 },
  scan: { normal: 2, warm: 1 },
};

export const ADMISSION_WARM_WINDOW_MS = 90_000;

/** A queued call runs after this long even when its class is full (see the header). */
export const ADMISSION_MAX_WAIT_MS = 15_000;

export type AdmissionTicket =
  /** Run now or after `ready`; answer through `respond`; call `release` when the handler settles. */
  | {
      kind: "run";
      ready: Promise<void>;
      waited: boolean;
      respond: RespondFn;
      release: (err?: unknown) => void;
      runInSlot: <T>(fn: () => T) => T;
    }
  /** An equal call is waiting: this one is answered by it. Resolves once it is answered. */
  | { kind: "joined"; done: Promise<void> };

type Waiter = {
  key: string;
  start: () => void;
  followers: RespondFn[];
};

type ClassState = {
  running: number;
  queue: Waiter[];
  waitingByKey: Map<string, Waiter>;
};

export type AdmissionStats = Record<
  AdmissionClassName,
  {
    running: number;
    waiting: number;
    admitted: number;
    queued: number;
    joined: number;
    /** Queued calls started by the max wait while their class was full. */
    overdue: number;
  }
>;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).toSorted();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

/** What makes two callers see the same answer: role, scopes, webchat-ness, plugin owner. */
function clientClassKey(client: GatewayClient | null | undefined, webchat: boolean): string {
  const connect = client?.connect as { role?: string; scopes?: string[] } | undefined;
  const scopes = Array.isArray(connect?.scopes) ? [...connect.scopes].toSorted().join(",") : "";
  return [
    connect?.role ?? "",
    scopes,
    webchat ? "w" : "",
    client?.internal?.pluginRuntimeOwnerId ?? "",
  ].join("|");
}

export function createRpcAdmission(opts?: {
  now?: () => number;
  startedAtMs?: number;
  classes?: Readonly<Record<string, AdmissionClassName>>;
  limits?: Readonly<Record<AdmissionClassName, AdmissionLimit>>;
  warmWindowMs?: number;
  maxWaitMs?: number;
  setTimer?: (fn: () => void, ms: number) => void;
}) {
  const now = opts?.now ?? Date.now;
  const startedAtMs = opts?.startedAtMs ?? now();
  const classes = opts?.classes ?? HEAVY_RPC_CLASSES;
  const limits = opts?.limits ?? DEFAULT_ADMISSION_LIMITS;
  const warmWindowMs = opts?.warmWindowMs ?? ADMISSION_WARM_WINDOW_MS;
  const maxWaitMs = opts?.maxWaitMs ?? ADMISSION_MAX_WAIT_MS;
  const setTimer =
    opts?.setTimer ??
    ((fn: () => void, ms: number) => {
      setTimeout(fn, ms).unref?.();
    });
  const inSlot = new AsyncLocalStorage<boolean>();
  const states = new Map<AdmissionClassName, ClassState>();
  const counters = new Map<
    AdmissionClassName,
    { admitted: number; queued: number; joined: number; overdue: number }
  >();
  let warmEndPumpArmed = false;

  const stateOf = (name: AdmissionClassName): ClassState => {
    let s = states.get(name);
    if (!s) {
      s = { running: 0, queue: [], waitingByKey: new Map() };
      states.set(name, s);
    }
    return s;
  };
  const countersOf = (name: AdmissionClassName) => {
    let c = counters.get(name);
    if (!c) {
      c = { admitted: 0, queued: 0, joined: 0, overdue: 0 };
      counters.set(name, c);
    }
    return c;
  };
  const limitOf = (name: AdmissionClassName): number => {
    const l = limits[name];
    const warm = now() - startedAtMs < warmWindowMs;
    return Math.max(1, warm ? l.warm : l.normal);
  };

  const pump = (name: AdmissionClassName) => {
    const s = stateOf(name);
    while (s.queue.length > 0 && s.running < limitOf(name)) {
      const next = s.queue.shift()!;
      s.waitingByKey.delete(next.key);
      s.running += 1;
      next.start();
    }
    // A queue held back by the warm limit moves on when the window closes.
    if (s.queue.length > 0 && !warmEndPumpArmed && now() - startedAtMs < warmWindowMs) {
      warmEndPumpArmed = true;
      setTimer(
        () => {
          for (const n of states.keys()) {
            pump(n);
          }
        },
        Math.max(0, warmWindowMs - (now() - startedAtMs)) + 1,
      );
    }
  };

  function admit(params: {
    method: string;
    params: unknown;
    client: GatewayClient | null | undefined;
    isWebchatConnect: boolean;
    respond: RespondFn;
  }): AdmissionTicket | null {
    const named = classes[params.method];
    const forced = (params.params as { forceRefresh?: unknown } | null | undefined)?.forceRefresh;
    const name = named === "budget" && forced === true ? "budget-forced" : named;
    if (!name || inSlot.getStore() === true) {
      return null;
    }
    const s = stateOf(name);
    const c = countersOf(name);
    const key = `${params.method}\u0000${stableJson(params.params ?? {})}\u0000${clientClassKey(
      params.client,
      params.isWebchatConnect,
    )}`;
    const waiting = s.waitingByKey.get(key);
    if (waiting) {
      c.joined += 1;
      let answered!: () => void;
      const done = new Promise<void>((resolve) => {
        answered = resolve;
      });
      waiting.followers.push((ok, payload, error, meta) => {
        try {
          params.respond(ok, payload, error, meta);
        } finally {
          answered();
        }
      });
      return { kind: "joined", done };
    }
    c.admitted += 1;
    const followers: RespondFn[] = [];
    let fannedOut = false;
    const fanOut = (
      ok: boolean,
      payload?: unknown,
      error?: Parameters<RespondFn>[2],
      meta?: Record<string, unknown>,
    ) => {
      if (fannedOut) {
        return;
      }
      fannedOut = true;
      for (const f of followers.splice(0)) {
        try {
          f(ok, payload, error, meta);
        } catch {
          // one follower's socket must not stop the others
        }
      }
    };
    const respond: RespondFn = (ok, payload, error, meta) => {
      params.respond(ok, payload, error, meta);
      fanOut(ok, payload, error, meta);
    };
    let released = false;
    const release = (err?: unknown) => {
      if (released) {
        return;
      }
      released = true;
      s.running -= 1;
      if (err !== undefined) {
        // The caller answers its own request with this error; the joined ones get it here.
        fanOut(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            err instanceof Error ? err.message : JSON.stringify(err),
          ),
        );
      }
      pump(name);
    };
    const runInSlot = <T>(fn: () => T): T => inSlot.run(true, fn);
    if (s.running < limitOf(name) && s.queue.length === 0) {
      s.running += 1;
      return { kind: "run", ready: Promise.resolve(), waited: false, respond, release, runInSlot };
    }
    c.queued += 1;
    let start!: () => void;
    const ready = new Promise<void>((resolve) => {
      start = resolve;
    });
    const waiter: Waiter = { key, start, followers };
    s.queue.push(waiter);
    s.waitingByKey.set(key, waiter);
    // Still queued after maxWaitMs: run anyway, over the limit (release() decrements as usual).
    setTimer(() => {
      const index = s.queue.indexOf(waiter);
      if (index < 0) {
        return;
      }
      s.queue.splice(index, 1);
      if (s.waitingByKey.get(key) === waiter) {
        s.waitingByKey.delete(key);
      }
      s.running += 1;
      c.overdue += 1;
      waiter.start();
    }, maxWaitMs);
    pump(name);
    return { kind: "run", ready, waited: true, respond, release, runInSlot };
  }

  function stats(): Partial<AdmissionStats> {
    const out: Partial<AdmissionStats> = {};
    for (const [name, s] of states) {
      const c = countersOf(name);
      out[name] = { running: s.running, waiting: s.queue.length, ...c };
    }
    return out;
  }

  return { admit, stats };
}

export type RpcAdmission = ReturnType<typeof createRpcAdmission>;

// The gateway's one instance; its warm window starts when this module first loads, i.e. with the
// gateway process (the dispatcher imports it at start). OPENCLAW_RPC_ADMISSION=0 turns it off.
let shared: RpcAdmission | null = null;
export function getRpcAdmission(): RpcAdmission | null {
  if (process.env.OPENCLAW_RPC_ADMISSION === "0") {
    return null;
  }
  shared ??= createRpcAdmission({
    startedAtMs: Date.now() - Math.round(process.uptime() * 1000),
  });
  return shared;
}

export function resetRpcAdmissionForTest(next: RpcAdmission | null = null): void {
  shared = next;
}
