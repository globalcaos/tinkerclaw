#!/usr/bin/env node
// test-wake-reconnect.mjs — wake-on-finish must survive a gateway restart (2026-09-30).
//
// A mock gateway reports the slave running, then drops the socket the way a restart does. On the
// next connection the slave is done and has a reply. The watcher passes only if it reconnects and
// wakes the master with that reply. Before the fix it exited 1 on the first close.
//
//   node test-wake-reconnect.mjs      → prints PASS and exits 0, or FAIL and exits 1
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire("/home/user/src/tinkerclaw/package.json");
const { WebSocketServer } = require("ws");

const here = path.dirname(fileURLToPath(import.meta.url));
const SLAVE = "agent:main:tinker:slave-test";
const MASTER = "agent:main:tinker:master-test";
const REPLY = "PHASE X DONE, status file written";

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await new Promise((r) => wss.on("listening", r));
const port = wss.address().port;
let connections = 0;
let woke = null;

wss.on("connection", (sock) => {
  connections += 1;
  const n = connections;
  sock.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }));
  sock.on("message", (buf) => {
    const f = JSON.parse(buf.toString());
    const ok = (result) => sock.send(JSON.stringify({ type: "res", id: f.id, ok: true, result }));
    if (f.method === "connect") return ok({});
    if (f.method === "sessions.list")
      return ok({
        sessions: [{ key: SLAVE, title: "Worker", status: n === 1 ? "running" : "done" }],
      });
    if (f.method === "chat.history")
      return ok({
        messages:
          n === 1
            ? []
            : [
                {
                  role: "assistant",
                  timestamp: Date.now(),
                  content: [{ type: "text", text: REPLY }],
                },
              ],
      });
    if (f.method === "sessions.send") {
      woke = f.params;
      return ok({});
    }
    ok({});
  });
  if (n === 1) setTimeout(() => sock.terminate(), 1500); // the "restart"
});

const child = spawn(
  process.execPath,
  [path.join(here, "wake-on-finish.mjs"), "--watch", SLAVE, "--wake", MASTER, "--timeout", "60"],
  {
    env: {
      ...process.env,
      OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${port}`,
      OPENCLAW_GATEWAY_TOKEN: "test",
      WOF_POLL_MS: "500",
      WOF_MASTER_CHECK_MS: "200",
    },
    stdio: ["ignore", "ignore", "pipe"],
  },
);
let log = "";
child.stderr.on("data", (d) => (log += d));
const code = await new Promise((r) => {
  child.on("exit", r);
  setTimeout(() => {
    child.kill();
    r("killed");
  }, 30_000);
});
wss.close();
const pass =
  code === 0 && connections >= 2 && woke?.key === MASTER && woke?.message?.includes(REPLY);
console.log(pass ? "PASS" : "FAIL", { exit: code, connections, wokeKey: woke?.key ?? null });
if (!pass) console.log(log);
process.exit(pass ? 0 : 1);
