// FORK 2026-12-23 (bug-log `page-stop-did-not-land`). app.ts is a browser entry with no export, so its Stop is lifted from its source
// and run with stand-ins for what it reaches for.
import { readFileSync } from "node:fs";
import path from "node:path";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const APP = readFileSync(path.join(__dirname, "app.ts"), "utf8");
const KEY = "agent:main:main";

/** The page with one run at work in the chat on screen; `req` is what the gateway answers. */
function page(req: () => Promise<unknown>) {
  const start = APP.indexOf("\nasync function abort() {");
  expect(start, "abort() moved or was renamed").toBeGreaterThan(0);
  const source = APP.slice(start, APP.indexOf("\n}\n", start) + 3);
  const nothing = () => {};
  const scope = {
    req: vi.fn(req),
    showToast: vi.fn(),
    sessionKey: KEY,
    messages: [{ role: "assistant", content: "half an answer", _temporary: true }],
    activeRuns: new Map([["run-1", {}]]),
    retryState: new Map([[KEY, {}]]),
    sessionEndedAt: new Map<string, number>(),
    tabStates: new Map(),
    activeTabId: "tab-main",
    backgroundRuns: new Map(),
    msgHasVisibleContent: () => true,
    runBelongsToViewedSession: () => true,
    viewedSessionBusy: () => false,
    sessionKeyMatches: () => true,
    streamMsgUid: null,
    lastDeltaLen: 0,
    lastDeltaAt: 0,
    streamRunId: null,
    preparingSince: null,
    pendingSince: null,
    persistErrorMsg: nothing,
    rememberTerminated: nothing,
    saveActiveRuns: nothing,
    dropBackgroundRunsForSession: nothing,
    clearPreModelFor: nothing,
    closePhaseTimingForSession: nothing,
    repaintActivitySurfaces: nothing,
    setSending: nothing,
    updateChat: nothing,
    updateBtn: nothing,
    loadSessions: nothing,
  };
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  const lifted = compileFunction(
    `${js}\nreturn { abort, shown: () => JSON.stringify(messages) };`,
    Object.keys(scope),
  )(...Object.values(scope)) as { abort: () => Promise<void>; shown: () => string };
  return { ...scope, ...lifted };
}

// abort() tries 3 times, 400 ms apart. Advance past that only: the tinker-ui suite runs with isolate: false, and
// draining every timer also ran a repeating timer from another file until the 10,000-timer cap (2026-12-25).
const ABORT_RETRIES_MS = 1000;

describe("Stop on the page", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("says that it could not stop, and keeps the run, while no gateway answers", async () => {
    const p = page(async () => {
      throw new Error("disconnected");
    });
    const done = p.abort();
    await vi.advanceTimersByTimeAsync(ABORT_RETRIES_MS);
    await done;

    expect(p.req).toHaveBeenCalledTimes(3);
    expect(p.shown()).not.toContain("Stopped.");
    expect(p.showToast).toHaveBeenCalledWith("Could not stop this chat. Press Stop again.", true);
    expect(p.activeRuns.has("run-1")).toBe(true);
    expect(p.sessionEndedAt.size).toBe(0);
    expect(p.retryState.size).toBe(0); // what the page would have sent again by itself is stopped
  });

  it("says Stopped, and forgets the run, when a later try gets through", async () => {
    let tries = 0;
    const p = page(async () => {
      if (++tries === 1) {
        throw new Error("disconnected");
      }
    });
    const done = p.abort();
    await vi.advanceTimersByTimeAsync(ABORT_RETRIES_MS);
    await done;

    expect(p.req).toHaveBeenCalledTimes(2);
    expect(p.shown()).toContain("⏹ Stopped.");
    expect(p.showToast).not.toHaveBeenCalled();
    expect(p.activeRuns.size).toBe(0);
  });
});
