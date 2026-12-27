#!/usr/bin/env node
// test-wake-limit.mjs — a usage limit is not a finished turn, and a wake refused by one is sent again (2026-10-09).
//
// Two scenarios against a mock gateway:
//   master-limit  the worker finishes with a reply; the master's first answer to the wake is a rate_limit
//                 envelope, so the watcher must send the wake again (with a note) and then exit 0.
//   slave-limit   the worker's turn ends on a rate_limit envelope; the watcher must wake the master only after
//                 the wait, saying the turn was cut by the limit.
// Before the fix the first scenario sent once and exited, and the second woke the master into the same limit.
//
//   node test-wake-limit.mjs      → prints PASS and exits 0, or FAIL and exits 1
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
const LIMIT =
  '__ERR_ENV__:{"kind":"error","fatal":true,"category":"rate_limit","headline":"Rate limited",' +
  '"explanation":"You hit your Claude session limit. You can prompt again when it resets at 8:30pm Europe/Madrid."}';
const text = (t) => ({
  role: "assistant",
  timestamp: Date.now(),
  content: [{ type: "text", text: t }],
});

async function run(scenario) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.on("listening", r));
  const port = wss.address().port;
  const sends = [];
  wss.on("connection", (sock) => {
    sock.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }));
    let polls = 0;
    sock.on("message", (buf) => {
      const f = JSON.parse(buf.toString());
      const ok = (result) => sock.send(JSON.stringify({ type: "res", id: f.id, ok: true, result }));
      if (f.method === "sessions.list") {
        polls += 1;
        return ok({ sessions: [{ key: SLAVE, status: polls < 2 ? "running" : "done" }] });
      }
      if (f.method === "chat.history") {
        if (f.params?.sessionKey === MASTER) {
          if (sends.length === 0) return ok({ messages: [] });
          // The master's answer to the first wake is a limit in the master-limit scenario.
          const limited = scenario === "master-limit" && sends.length === 1;
          return ok({ messages: [text(limited ? LIMIT : "reviewing the phase")] });
        }
        return ok({ messages: [text(scenario === "slave-limit" ? LIMIT : REPLY)] });
      }
      if (f.method === "sessions.send") {
        sends.push(f.params);
        return ok({});
      }
      ok({});
    });
  });
  const child = spawn(
    process.execPath,
    [path.join(here, "wake-on-finish.mjs"), "--watch", SLAVE, "--wake", MASTER, "--timeout", "60"],
    {
      env: {
        ...process.env,
        OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${port}`,
        OPENCLAW_GATEWAY_TOKEN: "test",
        WOF_POLL_MS: "300",
        WOF_MASTER_CHECK_MS: "200",
        WOF_LIMIT_WAIT_MS: "300",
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
    }, 40_000);
  });
  wss.close();
  return { code, sends, log };
}

const a = await run("master-limit");
const passA =
  a.code === 0 &&
  a.sends.length === 2 &&
  a.sends[0].message.includes(REPLY) &&
  a.sends[1].message.includes("refused by the Claude usage limit") &&
  a.sends[1].idempotencyKey !== a.sends[0].idempotencyKey;
const b = await run("slave-limit");
const passB =
  b.code === 0 &&
  b.sends.length === 1 &&
  b.sends[0].message.includes("cut by the Claude usage limit");
console.log(passA && passB ? "PASS" : "FAIL", {
  masterLimit: { exit: a.code, sends: a.sends.length },
  slaveLimit: { exit: b.code, sends: b.sends.length },
});
if (!passA) console.log(a.log);
if (!passB) console.log(b.log);
process.exit(passA && passB ? 0 : 1);
