// The Door's address, for the Secrets button in Tinker: the keeper's own page, opened in a new window on its origin.
//
// FOR: the `keeper.status` gateway method with `door: true`. The browser cannot reach the keeper's socket, so the
//      gateway asks the keeper and hands the page one string: the Door's url (or null) and whether the keeper
//      answered at all. Never a value, never any other field of the keeper's status.
// DERIVED: 2026-12-03. The framing follows extensions/tinkerclaw-secret-keeper/keeper/keeper_client.py: one JSON
//      line `{"op":"status"}` on the unix socket (KEEPER_SOCKET, default /run/keeper/keeper.sock), one JSON line
//      back. keeperd.py's status answers `"door": Door.summary()` (door.py: {pending, grants_active, passkeys, url})
//      or `"door": null` when the keeper runs no Door.
// CHANGE: a keeper that is slow (DOOR_TIMEOUT_MS), refuses, answers garbage or answers more than
//      DOOR_MAX_REPLY_BYTES counts as unreachable. Never throws.

import net from "node:net";

export const KEEPER_SOCKET_ENV = "KEEPER_SOCKET";
export const DEFAULT_KEEPER_SOCKET = "/run/keeper/keeper.sock";
export const DOOR_TIMEOUT_MS = 2000;
/** The status reply is a few KB (counts, service names); anything far bigger is not a status reply. */
export const DOOR_MAX_REPLY_BYTES = 256 * 1024;
const DOOR_MAX_URL_LENGTH = 2048;

export type DoorAddress = { keeperUp: boolean; door: string | null };

const DOWN: DoorAddress = { keeperUp: false, door: null };

/** The Door's url from a parsed status reply; the page decides whether the url is acceptable. */
function fromReply(raw: string): DoorAddress {
  let reply: unknown;
  try {
    reply = JSON.parse(raw);
  } catch {
    return DOWN;
  }
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
    return DOWN;
  }
  const r = reply as { ok?: unknown; door?: unknown };
  if (r.ok !== true) {
    return DOWN;
  }
  const url = r.door && typeof r.door === "object" ? (r.door as { url?: unknown }).url : undefined;
  const door =
    typeof url === "string" && url.trim() && url.length <= DOOR_MAX_URL_LENGTH ? url.trim() : null;
  return { keeperUp: true, door };
}

export function readDoorAddress(
  opts: {
    socketPath?: string;
    timeoutMs?: number;
    maxBytes?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<DoorAddress> {
  const env = opts.env ?? process.env;
  const socketPath = opts.socketPath || env[KEEPER_SOCKET_ENV] || DEFAULT_KEEPER_SOCKET;
  const timeoutMs = opts.timeoutMs ?? DOOR_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DOOR_MAX_REPLY_BYTES;

  return new Promise<DoorAddress>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let conn: net.Socket;

    const finish = (out: DoorAddress) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(out);
    };
    const parse = () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const line = text.split("\n", 1)[0] ?? "";
      finish(line.trim() ? fromReply(line) : DOWN);
    };

    const timer = setTimeout(() => finish(DOWN), timeoutMs);
    try {
      conn = net.createConnection({ path: socketPath });
    } catch {
      clearTimeout(timer);
      resolve(DOWN);
      return;
    }
    conn.on("connect", () => {
      conn.write(`${JSON.stringify({ op: "status" })}\n`);
    });
    conn.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish(DOWN);
        return;
      }
      chunks.push(chunk);
      if (chunk.includes(0x0a)) {
        parse();
      }
    });
    conn.on("end", parse);
    conn.on("close", () => finish(DOWN));
    conn.on("error", () => finish(DOWN));
  });
}
