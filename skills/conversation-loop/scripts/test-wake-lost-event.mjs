#!/usr/bin/env node
// test-wake-lost-event.mjs — a turn end is still noticed when its event is lost (2026-12-23).
//
// A: the mock gateway sends no run event at all. The slave runs, then is done with a reply. The watcher
//    must wake the master from its poll alone (WOF_POLL_MS short, so the test is quick).
// B: without WOF_POLL_MS the watcher polls every 120 s (bug-log `wake-watchers-poll-history`); it says so
//    in its "armed" line, so the default is checked without waiting two minutes.
//
//   node test-wake-lost-event.mjs      → prints PASS and exits 0, or FAIL and exits 1
// TC_REPO names a TinkerClaw checkout that has `ws` installed (default ~/src/tinkerclaw).
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const repo = process.env.TC_REPO ?? path.join(os.homedir(), "src/tinkerclaw");
const require = createRequire(path.join(repo, "package.json"));
const { WebSocketServer } = require("ws");

const here = path.dirname(fileURLToPath(import.meta.url));
const SLAVE = "agent:main:tinker:slave-test";
const MASTER = "agent:main:tinker:master-test";
const REPLY = "LOST EVENT CASE DONE";

async function gateway(doneAfterMs) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.on("listening", r));
  const started = Date.now();
  const state = { woke: null, histories: 0 };
  wss.on("connection", (sock) => {
    sock.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }));
    sock.on("message", (buf) => {
      const f = JSON.parse(buf.toString());
      const ok = (result) => sock.send(JSON.stringify({ type: "res", id: f.id, ok: true, result }));
      const finished = Date.now() - started > doneAfterMs;
      if (f.method === "connect") return ok({});
      if (f.method === "sessions.list")
        return ok({
          sessions: [{ key: SLAVE, title: "Worker", status: finished ? "done" : "running" }],
        });
      if (f.method === "chat.history") {
        state.histories += 1;
        return ok({
          messages: finished
            ? [
                {
                  role: "assistant",
                  timestamp: Date.now(),
                  content: [{ type: "text", text: REPLY }],
                },
              ]
            : [],
        });
      }
      if (f.method === "sessions.send") {
        state.woke = f.params;
        return ok({});
      }
      ok({}); // never any "agent" / "chat" event: the end of the run is lost
    });
  });
  return { wss, state, port: wss.address().port };
}

function watcher(port, env, until) {
  const child = spawn(
    process.execPath,
    [path.join(here, "wake-on-finish.mjs"), "--watch", SLAVE, "--wake", MASTER, "--timeout", "60"],
    {
      env: {
        ...process.env,
        OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${port}`,
        OPENCLAW_GATEWAY_TOKEN: "test",
        WOF_MASTER_CHECK_MS: "200",
        ...env,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let log = "";
  child.stderr.on("data", (d) => {
    log += d;
    if (until && until(log)) child.kill();
  });
  return new Promise((r) => {
    child.on("exit", (code) => r({ code, log }));
    setTimeout(() => child.kill(), 30_000);
  });
}

delete process.env.WOF_POLL_MS;
const a = await gateway(1500);
const ra = await watcher(a.port, { WOF_POLL_MS: "400" });
a.wss.close();
const passA =
  ra.code === 0 && a.state.woke?.key === MASTER && a.state.woke?.message?.includes(REPLY);

const b = await gateway(60_000);
const rb = await watcher(b.port, {}, (log) => /armed: .*\(poll every/.test(log));
b.wss.close();
const passB = /armed: .*\(poll every 120 s\)/.test(rb.log);

const pass = passA && passB;
console.log(pass ? "PASS" : "FAIL", {
  lostEventWoke: passA,
  wokeKey: a.state.woke?.key ?? null,
  defaultPoll120: passB,
});
if (!pass) console.log(ra.log, rb.log);
process.exit(pass ? 0 : 1);
