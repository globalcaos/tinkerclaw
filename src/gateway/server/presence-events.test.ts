import { afterEach, describe, expect, it, vi } from "vitest";
import { upsertPresence } from "../../infra/system-presence.js";
import { broadcastPresenceSnapshot, PRESENCE_COALESCE_DEFAULT_MS } from "./presence-events.js";

describe("broadcastPresenceSnapshot", () => {
  it("increments version and broadcasts presence with state versions", () => {
    const broadcast = vi.fn();
    const incrementPresenceVersion = vi.fn(() => 7);
    const getHealthVersion = vi.fn(() => 11);

    const presenceVersion = broadcastPresenceSnapshot({
      broadcast,
      incrementPresenceVersion,
      getHealthVersion,
    });

    expect(presenceVersion).toBe(7);
    expect(incrementPresenceVersion).toHaveBeenCalledTimes(1);
    expect(getHealthVersion).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledTimes(1);

    const [event, payload, opts] = broadcast.mock.calls[0] as [
      string,
      unknown,
      { dropIfSlow?: boolean; stateVersion?: { presence?: number; health?: number } } | undefined,
    ];

    expect(event).toBe("presence");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("expected object payload");
    }
    expect(Array.isArray((payload as { presence?: unknown }).presence)).toBe(true);
    expect(opts?.dropIfSlow).toBe(true);
    expect(opts?.stateVersion).toEqual({ presence: 7, health: 11 });
  });
});

// FORK 2026-12-08 (offload v2, lane R6): presence snapshots are coalesced, last one wins.
describe("broadcastPresenceSnapshot — coalescing", () => {
  type PresenceCall = [
    string,
    { presence: Array<{ host?: string }> },
    { stateVersion?: { presence?: number } },
  ];

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.OPENCLAW_PRESENCE_COALESCE_MS;
  });

  function setup() {
    const broadcast = vi.fn();
    let version = 0;
    const call = () =>
      broadcastPresenceSnapshot({
        broadcast,
        incrementPresenceVersion: () => ++version,
        getHealthVersion: () => 1,
      });
    const versionsSent = () =>
      (broadcast.mock.calls as PresenceCall[]).map(([, , opts]) => opts.stateVersion?.presence);
    return { broadcast, call, versionsSent };
  }

  it("sends at once in a quiet window, then once at its end for every call inside it, carrying the last version", () => {
    vi.useFakeTimers();
    const { broadcast, call, versionsSent } = setup();

    expect(call()).toBe(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 9; i += 1) {
      call();
    }
    expect(broadcast).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(PRESENCE_COALESCE_DEFAULT_MS);
    expect(versionsSent()).toEqual([1, 10]);

    // A call right after the trailing snapshot waits for the next window end.
    call();
    expect(broadcast).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(PRESENCE_COALESCE_DEFAULT_MS);
    expect(versionsSent()).toEqual([1, 10, 11]);

    // After a quiet window the next call goes out at once again.
    vi.advanceTimersByTime(PRESENCE_COALESCE_DEFAULT_MS);
    call();
    expect(versionsSent()).toEqual([1, 10, 11, 12]);
  });

  it("reads the presence list when it sends, not when it was asked", () => {
    vi.useFakeTimers();
    const { broadcast, call } = setup();
    call();
    call(); // deferred
    upsertPresence("r6-late-client", { host: "r6-late-client", mode: "webchat" });
    vi.advanceTimersByTime(PRESENCE_COALESCE_DEFAULT_MS);

    const calls = broadcast.mock.calls as PresenceCall[];
    expect(calls).toHaveLength(2);
    expect(calls[0][1].presence.some((p) => p.host === "r6-late-client")).toBe(false);
    expect(calls[1][1].presence.some((p) => p.host === "r6-late-client")).toBe(true);
  });

  it("sends every call at once with OPENCLAW_PRESENCE_COALESCE_MS=0", () => {
    process.env.OPENCLAW_PRESENCE_COALESCE_MS = "0";
    const { call, versionsSent } = setup();
    call();
    call();
    call();
    expect(versionsSent()).toEqual([1, 2, 3]);
  });
});
