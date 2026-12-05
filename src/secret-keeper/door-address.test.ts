// The Door's address from the keeper's status, for the Secrets button in Tinker. Every case drives a fake keeper on a
// scratch unix socket; no real keeper, no real socket, no value anywhere.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keeperHandlers } from "../gateway/server-methods/keeper.js";
import {
  DEFAULT_KEEPER_SOCKET,
  DOOR_MAX_REPLY_BYTES,
  DOOR_TIMEOUT_MS,
  KEEPER_SOCKET_ENV,
  readDoorAddress,
} from "./door-address.js";

const SCRATCH_ROOT = "/tmp/jarvis/registry-tests";
const DOOR = "https://keeper.example.test:8447";

type Behaviour = (conn: net.Socket, request: string) => void;

function statusReply(door: unknown): string {
  return (
    JSON.stringify({
      ok: true,
      vault_entries: 3,
      bound: ["fake-service"],
      services: ["fake-service"],
      door,
      programs: [],
      owned: { entries: [] },
    }) + "\n"
  );
}

describe("readDoorAddress", () => {
  let dir: string;
  let sock: string;
  let server: net.Server | null;
  let requests: string[];
  const sockets = new Set<net.Socket>();

  beforeEach(() => {
    fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
    dir = fs.mkdtempSync(path.join(SCRATCH_ROOT, "door-"));
    sock = path.join(dir, "keeper.sock");
    server = null;
    requests = [];
  });

  afterEach(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function fakeKeeper(behaviour: Behaviour): Promise<void> {
    server = net.createServer((conn) => {
      sockets.add(conn);
      let buf = "";
      conn.on("error", () => {});
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.endsWith("\n")) {
          requests.push(buf);
          behaviour(conn, buf);
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(sock, () => resolve()));
  }

  it("asks for the status in one JSON line and answers the door url", async () => {
    await fakeKeeper((conn) => conn.end(statusReply({ pending: 0, passkeys: 1, url: DOOR })));
    const r = await readDoorAddress({ socketPath: sock });
    expect(r).toEqual({ keeperUp: true, door: DOOR });
    expect(requests).toEqual(['{"op":"status"}\n']);
  });

  it("keeps only keeperUp and door from the reply, nothing else the keeper says", async () => {
    await fakeKeeper((conn) => conn.end(statusReply({ url: DOOR })));
    const r = await readDoorAddress({ socketPath: sock });
    expect(Object.keys(r).sort()).toEqual(["door", "keeperUp"]);
  });

  it("reads a reply split over several writes", async () => {
    await fakeKeeper((conn) => {
      const line = statusReply({ url: DOOR });
      conn.write(line.slice(0, 10));
      setTimeout(() => conn.end(line.slice(10)), 30);
    });
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: true, door: DOOR });
  });

  it("reads a last line the keeper closes without a newline", async () => {
    await fakeKeeper((conn) => conn.end(statusReply({ url: DOOR }).trimEnd()));
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: true, door: DOOR });
  });

  it("says the keeper is up with no door when the keeper runs no Door", async () => {
    await fakeKeeper((conn) => conn.end(statusReply(null)));
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: true, door: null });
  });

  it("answers no door when the url is not a string", async () => {
    await fakeKeeper((conn) => conn.end(statusReply({ url: 8447 })));
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: true, door: null });
  });

  it("answers no door when the url is absurdly long", async () => {
    await fakeKeeper((conn) => conn.end(statusReply({ url: `${DOOR}/${"a".repeat(5000)}` })));
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: true, door: null });
  });

  it("says the keeper is down when nothing listens at the path", async () => {
    expect(await readDoorAddress({ socketPath: path.join(dir, "absent.sock") })).toEqual({
      keeperUp: false,
      door: null,
    });
  });

  it("says the keeper is down on a stale socket file with no listener", async () => {
    await fakeKeeper(() => {});
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    fs.writeFileSync(sock, "");
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: false, door: null });
  });

  it("treats a refusal from the keeper as unreachable", async () => {
    await fakeKeeper((conn) =>
      conn.end(JSON.stringify({ ok: false, status: 403, error: "caller uid not allowed" }) + "\n"),
    );
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: false, door: null });
  });

  it("treats a garbage reply as unreachable", async () => {
    await fakeKeeper((conn) => conn.end("this is not json\n"));
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: false, door: null });
  });

  it("treats a JSON reply that is not an object as unreachable", async () => {
    await fakeKeeper((conn) => conn.end('["ok"]\n'));
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: false, door: null });
  });

  it("treats an empty close as unreachable", async () => {
    await fakeKeeper((conn) => conn.end());
    expect(await readDoorAddress({ socketPath: sock })).toEqual({ keeperUp: false, door: null });
  });

  it("stops reading an oversized reply at the bound, before the timeout", async () => {
    await fakeKeeper((conn) => {
      // no newline and the connection stays open: a reader without a bound would keep buffering
      conn.write("x".repeat(DOOR_MAX_REPLY_BYTES + 4096));
    });
    const t0 = Date.now();
    const r = await readDoorAddress({ socketPath: sock, timeoutMs: 1500 });
    expect(r).toEqual({ keeperUp: false, door: null });
    expect(Date.now() - t0).toBeLessThan(1400);
  });

  it("gives up on a slow keeper after the timeout", async () => {
    await fakeKeeper(() => {
      /* never answers */
    });
    const t0 = Date.now();
    const r = await readDoorAddress({ socketPath: sock, timeoutMs: 300 });
    const took = Date.now() - t0;
    expect(r).toEqual({ keeperUp: false, door: null });
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(1500);
  });

  it("uses a 2 s timeout, a bounded reply and the keeper's default socket", () => {
    expect(DOOR_TIMEOUT_MS).toBe(2000);
    expect(DOOR_MAX_REPLY_BYTES).toBeGreaterThan(4096);
    expect(DOOR_MAX_REPLY_BYTES).toBeLessThanOrEqual(1024 * 1024);
    expect(DEFAULT_KEEPER_SOCKET).toBe("/run/keeper/keeper.sock");
    expect(KEEPER_SOCKET_ENV).toBe("KEEPER_SOCKET");
  });

  it("reads the socket path from KEEPER_SOCKET when none is given", async () => {
    await fakeKeeper((conn) => conn.end(statusReply({ url: DOOR })));
    expect(await readDoorAddress({ env: { [KEEPER_SOCKET_ENV]: sock } })).toEqual({
      keeperUp: true,
      door: DOOR,
    });
  });
});

describe("keeper.status with door: true", () => {
  let dir: string;
  let sock: string;
  let server: net.Server | null = null;
  const saved = {
    cfg: process.env.KEEPER_CONFIG,
    sw: process.env.TINKERCLAW_KEEPER_INGEST,
    sock: process.env.KEEPER_SOCKET,
  };

  beforeEach(() => {
    fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
    dir = fs.mkdtempSync(path.join(SCRATCH_ROOT, "door-gw-"));
    sock = path.join(dir, "keeper.sock");
    // a scratch scrubber config, so the handler never reads the machine's own
    fs.writeFileSync(
      path.join(dir, "scrubber.json"),
      JSON.stringify({ state_dir: dir, recipients: path.join(dir, "none.txt") }),
    );
    process.env.KEEPER_CONFIG = path.join(dir, "scrubber.json");
    process.env.KEEPER_SOCKET = sock;
    delete process.env.TINKERCLAW_KEEPER_INGEST;
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    for (const [k, v] of [
      ["KEEPER_CONFIG", saved.cfg],
      ["TINKERCLAW_KEEPER_INGEST", saved.sw],
      ["KEEPER_SOCKET", saved.sock],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function call(params: unknown) {
    let out: { ok: boolean; payload: Record<string, unknown> } | null = null;
    await (keeperHandlers["keeper.status"] as (a: unknown) => Promise<void>)({
      params,
      respond: (ok: boolean, payload: Record<string, unknown>) => {
        out = { ok, payload };
      },
    });
    return out as unknown as { ok: boolean; payload: Record<string, unknown> };
  }

  async function listen(reply: string) {
    server = net.createServer((conn) => {
      conn.on("error", () => {});
      conn.on("data", () => conn.end(reply));
    });
    await new Promise<void>((resolve) => server!.listen(sock, () => resolve()));
  }

  it("without the param answers exactly as before", async () => {
    await listen(statusReply({ url: DOOR }));
    const r = await call({});
    expect(r.ok).toBe(true);
    expect(Object.keys(r.payload).sort()).toEqual(["cursor", "ingest", "redacted"]);
  });

  it("with door: true adds keeperUp and the door url", async () => {
    await listen(statusReply({ url: DOOR }));
    const r = await call({ door: true });
    expect(r.ok).toBe(true);
    expect(r.payload.keeperUp).toBe(true);
    expect(r.payload.door).toBe(DOOR);
    expect(Object.keys(r.payload).sort()).toEqual([
      "cursor",
      "door",
      "ingest",
      "keeperUp",
      "redacted",
    ]);
  });

  it("with door: true and no keeper says keeperUp false, door null", async () => {
    const r = await call({ door: true });
    expect(r.ok).toBe(true);
    expect(r.payload.keeperUp).toBe(false);
    expect(r.payload.door).toBeNull();
  });

  it("only the literal true asks for the door", async () => {
    await listen(statusReply({ url: DOOR }));
    const r = await call({ door: "yes" });
    expect("door" in r.payload).toBe(false);
    expect("keeperUp" in r.payload).toBe(false);
  });
});
