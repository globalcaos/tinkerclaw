import { listSystemPresence } from "../../infra/system-presence.js";
import type { GatewayBroadcastFn } from "../server-broadcast-types.js";

type PresenceSnapshotParams = {
  broadcast: GatewayBroadcastFn;
  incrementPresenceVersion: () => number;
  getHealthVersion: () => number;
};

/**
 * FORK 2026-12-08 (offload v2, lane R6; bible turn-latency.md §14-R6): presence
 * snapshots are coalesced. Every short-lived script client (ticket tool, relay, longjob, each
 * wake-on-finish watcher) sent the whole presence list to every client when it disconnected, about
 * 250 times an hour, and it was the largest single broadcast source in the 12-08 profile. A snapshot
 * now goes out at once when none went out in the last window; calls inside the window schedule ONE
 * trailing snapshot at its end, which reads the list and the version as they are then (last one
 * wins). What a client can miss: a presence state that lasted less than the window (a script that
 * connected and left inside it). Nothing more, because every snapshot is the WHOLE list, not a delta,
 * and the next one is at most one window away. `OPENCLAW_PRESENCE_COALESCE_MS=0` sends every call at
 * once, as before. 2 s: on the live log of 12-08 (303 disconnects in 66 min) a 1 s window merged 8 %
 * of the snapshots, 2 s 12 %, 5 s 28 %; the disconnects are spread out, so the window only catches
 * bursts. The per-snapshot cost is cut in server-broadcast.ts: one serialization for all clients.
 */
export const PRESENCE_COALESCE_DEFAULT_MS = 2000;

function coalesceWindowMs(): number {
  const raw = process.env.OPENCLAW_PRESENCE_COALESCE_MS;
  if (raw === undefined || raw.trim() === "") {
    return PRESENCE_COALESCE_DEFAULT_MS;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : PRESENCE_COALESCE_DEFAULT_MS;
}

type CoalesceState = {
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  latest: { params: PresenceSnapshotParams; presenceVersion: number } | null;
};

// Keyed by the broadcaster: one gateway has one, and each test's broadcaster starts clean.
const coalesceStates = new WeakMap<GatewayBroadcastFn, CoalesceState>();

function sendLatest(state: CoalesceState): void {
  const latest = state.latest;
  state.latest = null;
  if (!latest) {
    return;
  }
  state.lastSentAt = Date.now();
  latest.params.broadcast(
    "presence",
    { presence: listSystemPresence() },
    {
      dropIfSlow: true,
      stateVersion: {
        presence: latest.presenceVersion,
        health: latest.params.getHealthVersion(),
      },
    },
  );
}

/** Bumps the presence version and broadcasts the snapshot now or at the end of the window. */
export function broadcastPresenceSnapshot(params: PresenceSnapshotParams): number {
  const presenceVersion = params.incrementPresenceVersion();
  let state = coalesceStates.get(params.broadcast);
  if (!state) {
    state = { lastSentAt: Number.NEGATIVE_INFINITY, timer: null, latest: null };
    coalesceStates.set(params.broadcast, state);
  }
  state.latest = { params, presenceVersion };
  if (state.timer) {
    return presenceVersion; // the trailing snapshot already scheduled will carry this one
  }
  const wait = state.lastSentAt + coalesceWindowMs() - Date.now();
  if (wait <= 0) {
    sendLatest(state);
    return presenceVersion;
  }
  const scheduled = state;
  scheduled.timer = setTimeout(() => {
    scheduled.timer = null;
    sendLatest(scheduled);
  }, wait);
  scheduled.timer.unref?.();
  return presenceVersion;
}
