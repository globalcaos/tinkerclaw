// FORK 2026-12-22 (owner 12:47, butler 16:25): the last effort each chat's run really reported, kept on this
// machine so a page opened fresh shows it on every worker card. Until now only an open page heard the gateway's
// `stream:"effort"` events (bridge stream.ts emitEffort, infra/effort-telemetry.ts) and kept them in its own
// localStorage, so a new page, the phone or a reload showed no effort at all.
//
// The page server holds one connection of its own to the gateway (operator.read, the same events every page
// gets), takes the level by the page's own rule (tinker-ui tickets-rail.ts effortOfStreamEvent) and keeps the
// newest reading per chat in ~/.openclaw/data/worker-effort.json. A level is only ever one a run reported.

import fs from "node:fs";
import path from "node:path";

const MAX_CHATS = 1000;
const SAVE_EVERY_MS = 10_000;

/** The level and model of one effort event, as the page reads it; null when the event names no level. */
export function effortReading(data) {
  if (!data || typeof data !== "object") {
    return null;
  }
  const model = typeof data.model === "string" ? data.model : "";
  if (typeof data.effort === "string" && data.effort) {
    return { level: data.effort, model };
  }
  const think = typeof data.thinkLevel === "string" ? data.thinkLevel : "";
  if (think && (think !== "off" || data.thinkSource === "pin")) {
    return { level: think, model };
  }
  return null;
}

/** Keep the reading as the chat's newest; the oldest chats leave past MAX_CHATS. True when the level or model changed. */
export function noteReading(map, sessionKey, reading, at) {
  const prev = map.get(sessionKey);
  map.delete(sessionKey);
  map.set(sessionKey, { level: reading.level, model: reading.model, at });
  while (map.size > MAX_CHATS) {
    map.delete(map.keys().next().value);
  }
  return !prev || prev.level !== reading.level || prev.model !== reading.model;
}

function load(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const rows = Object.entries(raw?.sessions ?? {})
      .filter(([, v]) => v && typeof v.level === "string" && typeof v.at === "number")
      .toSorted((a, b) => a[1].at - b[1].at);
    return new Map(rows);
  } catch {
    return new Map();
  }
}

/**
 * Start listening. Returns { snapshot() } for the route. Never throws into the server: a gateway that is down or
 * restarting is retried every 5 s, then up to every 60 s.
 */
export function startWorkerEffortStore({ gwHost, gwPort, token, file, log = () => {} }) {
  const map = load(file);
  let dirty = false;
  let backoff = 5_000;
  let saveTimer = null;

  const save = () => {
    saveTimer = null;
    if (!dirty) {
      return;
    }
    dirty = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ sessions: Object.fromEntries(map) }));
      fs.renameSync(tmp, file);
    } catch (err) {
      log(`worker-effort: save failed: ${String(err?.message ?? err)}`);
    }
  };

  const connect = () => {
    let ws;
    try {
      ws = new WebSocket(`ws://${gwHost}:${gwPort}`);
    } catch (err) {
      log(`worker-effort: connect failed: ${String(err?.message ?? err)}`);
      setTimeout(connect, backoff);
      return;
    }
    ws.addEventListener("message", (ev) => {
      let f;
      try {
        f = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (f.type === "event" && f.event === "connect.challenge") {
        ws.send(
          JSON.stringify({
            type: "req",
            id: "connect",
            method: "connect",
            params: {
              minProtocol: 3,
              maxProtocol: 3,
              client: {
                id: "cli",
                displayName: "tinker-prod-ui worker effort",
                version: "0.1",
                platform: "linux",
                mode: "cli",
              },
              role: "operator",
              scopes: ["operator.read"],
              caps: [],
              auth: { token },
            },
          }),
        );
        return;
      }
      if (f.type === "res" && f.id === "connect") {
        if (f.ok) {
          backoff = 5_000;
        } else {
          log(`worker-effort: gateway refused: ${f.error?.message ?? "?"}`);
        }
        return;
      }
      const p = f.payload;
      if (
        f.event !== "agent" ||
        p?.stream !== "effort" ||
        typeof p.sessionKey !== "string" ||
        !p.sessionKey
      ) {
        return;
      }
      const reading = effortReading(p.data);
      if (!reading) {
        return;
      }
      noteReading(map, p.sessionKey, reading, Date.now());
      dirty = true;
      saveTimer ??= setTimeout(save, SAVE_EVERY_MS);
    });
    ws.addEventListener("close", () => {
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    });
    ws.addEventListener("error", () => {
      /* close follows and retries */
    });
  };

  connect();
  return {
    snapshot: () => Object.fromEntries(map),
  };
}
