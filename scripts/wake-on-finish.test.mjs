// node --test scripts/wake-on-finish.test.mjs
// The watcher the ticket tool arms (skills/conversation-loop/scripts/wake-on-finish.mjs), run for real against a
// mock gateway: it wakes the master when the watched chat's work ends, not at the first idle moment.
/* oxlint-disable typescript/no-floating-promises -- node:test's describe() and it() return promises the runner awaits itself. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";

const WATCHER = path.resolve(
  import.meta.dirname,
  "../skills/conversation-loop/scripts/wake-on-finish.mjs",
);
const SLAVE = "agent:main:tinker:ticket-test";
const MASTER = "agent:main:tinker:root-test";
const SETTLE_MS = 800;

/**
 * Run the watcher against a mock gateway whose watched chat follows `phases`: [untilMs, status] pairs counted
 * from the watcher's first connection; after the last pair the chat is "done". `message`: the watcher's --message;
 * `reply`: the watched chat's last answer.
 * -> { code, log, wakes: [{ atMs, params }] }
 */
async function watch(phases, { message, reply = "report" } = {}) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.on("listening", r));
  let t0 = 0;
  const wakes = [];
  const lists = []; // the params of every sessions.list call
  const others = [
    {
      key: `${SLAVE}-other`,
      title: "Another chat whose key starts with the same words",
      status: "done",
    },
  ];
  const statusNow = () => {
    const t = Date.now() - t0;
    return (phases.find(([until]) => t < until) ?? [0, "done"])[1];
  };
  wss.on("connection", (sock) => {
    t0 ||= Date.now();
    sock.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }));
    sock.on("message", (buf) => {
      const f = JSON.parse(buf.toString());
      const ok = (result) => sock.send(JSON.stringify({ type: "res", id: f.id, ok: true, result }));
      if (f.method === "sessions.list") {
        lists.push(f.params);
        // The gateway's `search` is a substring match: a longer key that contains the watched one comes back too.
        return ok({ sessions: [...others, { key: SLAVE, title: "Ticket", status: statusNow() }] });
      }
      if (f.method === "chat.history") {
        // The watched chat's last line is a finished reply; the master's is its answer to the wake.
        const text = f.params?.sessionKey === MASTER ? "On it." : reply;
        return ok({
          messages: [
            { role: "assistant", timestamp: Date.now(), content: [{ type: "text", text }] },
          ],
        });
      }
      if (f.method === "sessions.send") {
        wakes.push({ atMs: Date.now() - t0, params: f.params });
      }
      return ok({});
    });
  });
  const child = spawn(
    process.execPath,
    [
      WATCHER,
      "--watch",
      SLAVE,
      "--wake",
      MASTER,
      "--brief",
      "--label",
      "Ticket",
      "--timeout",
      "60",
      ...(message === undefined ? [] : ["--message", message]),
    ],
    {
      env: {
        ...process.env,
        OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${wss.address().port}`,
        OPENCLAW_GATEWAY_TOKEN: "test",
        OPENCLAW_WS_REQUIRE_BASE: path.resolve(import.meta.dirname, "../package.json"),
        WOF_POLL_MS: "100",
        WOF_MASTER_CHECK_MS: "50",
        WOF_SETTLE_MS: String(SETTLE_MS),
        WOF_LIMIT_WAIT_MS: "0",
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let log = "";
  child.stderr.on("data", (d) => (log += d));
  const code = await new Promise((resolve) => {
    const kill = setTimeout(() => {
      child.kill();
      resolve("killed");
    }, 20_000);
    child.on("exit", (c) => {
      clearTimeout(kill);
      resolve(c);
    });
  });
  for (const c of wss.clients) {
    c.terminate();
  }
  wss.close();
  return { code, log, wakes, lists };
}

describe("wake-on-finish.mjs, the watcher behind a ticket's wake", () => {
  it("waits for a turn queued behind the running one, and wakes the master once at its end", async () => {
    // 2026-12-06: a brief was sent to a busy ticket. Its running turn ended, the queued turn started one second
    // later, and a poll inside that second woke the root and ended the watch. The queued turn ended unwatched.
    const { code, log, wakes } = await watch([
      [1000, "running"], // the turn that was running when the brief was sent
      [1400, "done"], // the gap before the queued turn starts
      [3000, "running"], // the queued turn
    ]);
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    assert.equal(wakes[0].params.key, MASTER);
    assert.ok(
      wakes[0].atMs >= 3000,
      `woke at ${wakes[0].atMs} ms, before the queued turn ended\n${log}`,
    );
    assert.match(log, /running again after a finish/);
  });

  it("asks the gateway for the watched row only, never the whole session list", async () => {
    // 2026-12-08: 14 watchers each listed every session every 10 s; it was the gateway's biggest load.
    const { code, log, wakes, lists } = await watch([[600, "running"]]);
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    assert.ok(lists.length > 0, log);
    for (const p of lists) {
      assert.deepEqual(p, { search: SLAVE });
    }
  });

  it("still wakes after a plain finish, one settle later", async () => {
    const { code, log, wakes } = await watch([[600, "running"]]);
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    assert.ok(
      wakes[0].atMs >= 600 + SETTLE_MS - 100,
      `woke at ${wakes[0].atMs} ms, before the settle\n${log}`,
    );
    assert.match(wakes[0].params.message, /^⟦AGENT:Ticket⟧ turn finished, continue/);
  });

  // 2026-12-06 (report open, contract C7): a ticket's wake is three lines; the page reads the key line whole.
  const C7 =
    "turn finished, continue\n⟦FROM⟧ agent:main:tinker:ticket-test\n⟦TASK⟧ Dig the north beds";
  it("writes a three-line message into the master's chat unchanged, line breaks kept", async () => {
    const { code, log, wakes } = await watch([[400, "running"]], { message: C7 });
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    assert.equal(wakes[0].params.message, `⟦AGENT:Ticket⟧ ${C7}`);
  });

  it("after a usage limit, puts its sentence on a line of its own, below the key line", async () => {
    const limit = '__ERR_ENV__:{"category":"rate_limit","message":"limit"}';
    const twoLines = "turn finished, continue\n⟦FROM⟧ agent:main:tinker:ticket-test";
    const { code, log, wakes } = await watch([[400, "running"]], {
      message: twoLines,
      reply: limit,
    });
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    const lines = wakes[0].params.message.split("\n");
    assert.deepEqual(lines.slice(0, 2), [
      "⟦AGENT:Ticket⟧ turn finished, continue",
      "⟦FROM⟧ agent:main:tinker:ticket-test",
    ]);
    assert.match(lines[2], /^— but the watched turn was cut by the Claude usage limit/);
    // a one-line message reads as before
    const one = await watch([[400, "running"]], { reply: limit });
    assert.match(
      one.wakes[0].params.message,
      /^⟦AGENT:Ticket⟧ turn finished, continue — but the watched turn was cut/,
    );
  });
});
