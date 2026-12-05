// FORK 2026-11-28 (Secret Keeper unit 2.6, turn 07): `keeper.status`, read-only, never a value.
// The Tinker page asks it every minute with its open session and a byte cursor into the scrubber's ledger:
//   -> ingest: the ingest filter is on (the composer says what happens to a pasted key)
//   -> redacted: values redacted in this session's transcript since the cursor (the page reloads its history)
// See src/secret-keeper/redaction-feed.ts.
// 2026-12-03 (Secrets button): with `door: true` the answer also carries keeperUp and the Door's url, read from the
// keeper's own status on its socket (src/secret-keeper/door-address.ts). Without it the answer is unchanged.
import { ingestActive, redactionStatus } from "../../secret-keeper/api.js";
import { readDoorAddress } from "../../secret-keeper/door-address.js";
import { loadSessionEntry } from "../session-utils.js";
import type { GatewayRequestHandlers } from "./types.js";

export const keeperHandlers: GatewayRequestHandlers = {
  "keeper.status": async ({ params, respond }) => {
    const p = (params ?? {}) as { sessionKey?: unknown; cursor?: unknown; door?: unknown };
    let sessionId: string | null = null;
    if (typeof p.sessionKey === "string" && p.sessionKey) {
      try {
        sessionId = loadSessionEntry(p.sessionKey).entry?.sessionId ?? null;
      } catch {
        sessionId = null;
      }
    }
    const cursor = typeof p.cursor === "number" && Number.isFinite(p.cursor) ? p.cursor : null;
    const r = redactionStatus({ sessionId, cursor });
    const answer = { ingest: ingestActive(), cursor: r.cursor, redacted: r.redacted };
    if (p.door !== true) {
      respond(true, answer, undefined);
      return;
    }
    const d = await readDoorAddress();
    respond(true, { ...answer, keeperUp: d.keeperUp, door: d.door }, undefined);
  },
};
