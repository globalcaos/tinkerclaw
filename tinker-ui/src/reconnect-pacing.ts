// FORK 2026-11-29: a page that (re)connects asks the gateway for its visible chat first and spreads
// the rest of its heavy reads over a few seconds, and never has the same read in flight twice.
//
// After a gateway restart every open page connected at the same moment and sent its history, the
// session list, the usage panels and the amygdala feeds together, into a gateway still starting.
// Pages already ask for the visible chat before the list on a reconnect (the catch-up path in
// app.ts); this adds the two missing pieces: a random delay per page for everything after the
// visible chat, so N pages do not arrive in the same second, and one shared answer for a read that
// is asked again while the first request is still out (a panel refresh racing a reconnect, a
// task poll meeting a deferred reflection).

/** Read-only methods whose answer two callers may share. Never a method that changes state. */
export const JOINABLE_READ_METHODS: ReadonlySet<string> = new Set([
  "chat.history",
  "ccBridge.backgroundTasks",
  "sessions.list",
  "sessions.usage",
  "usage.cost",
  "budget.usage",
  "budget.status",
  "config.models",
  "prefrontal.status",
  "prefrontal.routes",
  "prefrontal.thalamusDefaults",
  "amygdala.feed",
  "amygdala2.feed",
  "amygdala2.status",
  "anatomy.session",
  "forensic.getLive",
  "fractal.feed",
  "fractal.ledger",
]);

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  // Like JSON.stringify on the wire, omit absent optional fields.
  const keys = Object.keys(value)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .toSorted();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

export type InflightJoin = {
  /** Send through `send`, unless an equal joinable read is in flight: then share its answer. */
  run<T>(method: string, params: unknown, send: () => Promise<T>, isolate?: boolean): Promise<T>;
  /** A replacement socket cannot answer a request sent on its predecessor. */
  reset(): void;
  /** Requests answered by another one's run, since the page loaded. */
  joined(): number;
};

export function createInflightJoin(opts?: {
  methods?: ReadonlySet<string>;
  /** For consumers that edit the response in place, copy only on a join. */
  copy?: <T>(value: T) => T;
}): InflightJoin {
  const methods = opts?.methods ?? JOINABLE_READ_METHODS;
  const copy = opts?.copy ?? (<T>(value: T): T => structuredClone(value));
  const inflight = new Map<string, Promise<unknown>>();
  let joinedCount = 0;
  return {
    run<T>(method: string, params: unknown, send: () => Promise<T>, isolate?: boolean): Promise<T> {
      if (!methods.has(method)) {
        return send();
      }
      const key = `${method}\u0000${stableJson(params ?? {})}`;
      const running = inflight.get(key) as Promise<T> | undefined;
      if (running) {
        joinedCount += 1;
        return isolate ? running.then((value) => copy(value)) : running;
      }
      const p = send();
      inflight.set(key, p);
      const clear = () => {
        if (inflight.get(key) === p) {
          inflight.delete(key);
        }
      };
      p.then(clear, clear);
      return p;
    },
    reset: () => inflight.clear(),
    joined: () => joinedCount,
  };
}

/** The page's one instance. Created here, not in app.ts: req() is hoisted and may run before a
 *  `const` declared beside it is initialised; an imported binding is ready before app.ts runs. */
export const pageReadJoin: InflightJoin = createInflightJoin();

/** The random delay one page waits, after its visible chat, before its other heavy reads. */
export function reconnectSpreadMs(
  random: () => number = Math.random,
  minMs = 500,
  maxMs = 4000,
): number {
  return Math.round(minMs + random() * (maxMs - minMs));
}

/**
 * A gate the rest of a connect waits on: opens `spreadMs` after `foreground` settles (whatever its
 * outcome), or after `ceilingMs` if it never does, so a hung history read cannot hold the panels.
 */
export function afterForeground(
  foreground: Promise<unknown>,
  spreadMs: number,
  ceilingMs = 15_000,
  timers: { setTimeout: (fn: () => void, ms: number) => unknown } = globalThis,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let opened = false;
    const open = () => {
      if (!opened) {
        opened = true;
        resolve();
      }
    };
    timers.setTimeout(open, ceilingMs);
    const settled = () => timers.setTimeout(open, spreadMs);
    foreground.then(settled, settled);
  });
}

/**
 * backgroundTasks takes one key. Keep the viewed row on the normal beat. Renew known workers
 * well inside the 45 s activity window. Look for new ones one at a time, oldest attempt first,
 * including failed probes so an unavailable session cannot starve the rest.
 */
export function createTaskPoller() {
  const attempted = new Map<string, number>();
  return function plan(opts: {
    keys: readonly string[];
    viewed: string;
    running: (key: string) => boolean;
    sweep: boolean;
    hidden: boolean;
    now: number;
  }): string[] {
    const { keys, viewed, running, sweep, hidden, now } = opts;
    const eligible = new Set(keys);
    for (const key of attempted.keys()) {
      if (!eligible.has(key)) attempted.delete(key);
    }
    const selected: string[] = [];
    if (eligible.delete(viewed)) selected.push(viewed);
    if (sweep) {
      let oldest = Infinity;
      let probe: string | undefined;
      for (const key of eligible) {
        const last = attempted.get(key) ?? -Infinity;
        if (running(key)) {
          if (now - last >= 16_000) selected.push(key);
        } else if (!hidden && now - last >= 60_000 && last < oldest) {
          oldest = last;
          probe = key;
        }
      }
      if (probe) selected.push(probe);
    }
    for (const key of selected) attempted.set(key, now);
    return selected;
  };
}
