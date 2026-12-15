// node --test scripts/wake-on-finish.test.mjs
// The watcher the ticket tool arms (skills/conversation-loop/scripts/wake-on-finish.mjs), run for real against a
// mock gateway: it wakes the master when the watched chat's work ends, not at the first idle moment.
/* oxlint-disable typescript/no-floating-promises -- node:test's describe() and it() return promises the runner awaits itself. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";
import { rearmWakes } from "../extensions/tinkerclaw-megachat/cli/openclaw-ticket.mjs";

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
 * `reply`: the watched chat's last answer; `tailAt`: its timestamp (default: the time of the read). `armedAt`,
 * `record`, `timeout`: the watcher's --armed-at, --record, --timeout. `sendFails`: every sessions.send is refused.
 * `killAfterMs`: SIGTERM the watcher then (a stopped unit).
 * -> { code, signal, log, wakes: [{ atMs, params }] }
 */
async function watch(
  phases,
  {
    message,
    reply = "report",
    tailAt,
    armedAt,
    record,
    timeout = 60,
    sendFails = false,
    killAfterMs,
  } = {},
) {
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
        const at = f.params?.sessionKey === MASTER ? Date.now() : (tailAt ?? Date.now());
        return ok({
          messages: [{ role: "assistant", timestamp: at, content: [{ type: "text", text }] }],
        });
      }
      if (f.method === "sessions.send") {
        if (sendFails) {
          return sock.send(
            JSON.stringify({ type: "res", id: f.id, ok: false, error: { message: "unavailable" } }),
          );
        }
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
      String(timeout),
      ...(message === undefined ? [] : ["--message", message]),
      ...(armedAt === undefined ? [] : ["--armed-at", String(armedAt)]),
      ...(record === undefined ? [] : ["--record", record]),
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
        WOF_SEND_RETRY_MS: "50",
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let log = "";
  child.stderr.on("data", (d) => (log += d));
  if (killAfterMs !== undefined) {
    setTimeout(() => child.kill("SIGTERM"), killAfterMs);
  }
  let signal = null;
  const code = await new Promise((resolve) => {
    const kill = setTimeout(() => {
      child.kill();
      resolve("killed");
    }, 20_000);
    child.on("exit", (c, sig) => {
      clearTimeout(kill);
      signal = sig;
      resolve(c);
    });
  });
  for (const c of wss.clients) {
    c.terminate();
  }
  wss.close();
  return { code, signal, log, wakes, lists };
}

/** A wake record as the ticket tool writes it, under a fresh temp state dir (`<state>/ticket-wakes/`). -> its path */
function recordFile() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "wof-state-"));
  const file = path.join(state, "ticket-wakes", "ticket-wake-ticket-test.json");
  fs.mkdirSync(path.dirname(file));
  const armedAt = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      unit: "ticket-wake-ticket-test",
      argv: ["--user", "--unit=ticket-wake-ticket-test"],
      ticketKey: SLAVE,
      rootKey: MASTER,
      armedAt,
      timeoutEnd: armedAt + 3_600_000,
    }),
  );
  return file;
}
const stateOf = (record) => path.dirname(path.dirname(record));
/** rearm over the record's state dir with every unit dead. -> systemd-run calls */
function rearmStarts(record) {
  const starts = [];
  const run = (cmd, args) => {
    if (cmd === "systemd-run") {
      starts.push(args);
    }
    return { status: cmd === "systemctl" && args[1] === "is-active" ? 3 : 0, stdout: "inactive\n" };
  };
  rearmWakes({ env: { OPENCLAW_STATE_DIR: stateOf(record) }, run, now: Date.now() });
  return starts;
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

// 2026-12-11 (bug-log `ticket-wake-dies-with-its-process`): the duty is on disk; the watcher drops it only when the
// duty is done, and a watcher started again from it reads the transcript against the original arm time.
describe("wake-on-finish.mjs and its wake record", () => {
  it("a delivered wake removes the record and exits 0", async () => {
    const record = recordFile();
    const { code, log, wakes } = await watch([[400, "running"]], { record });
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    assert.equal(fs.existsSync(record), false, log);
    // A stop after the delivery: the reported turn is not reported again, nothing is re-armed.
    assert.deepEqual(rearmStarts(record), []);
  });

  it("a killed watcher leaves the record", async () => {
    const record = recordFile();
    const { code, signal, log, wakes } = await watch([[60_000, "running"]], {
      record,
      killAfterMs: 1500,
    });
    assert.equal(signal, "SIGTERM", `code ${String(code)}\n${log}`);
    assert.equal(wakes.length, 0, log);
    assert.equal(fs.existsSync(record), true, log);
    assert.equal(rearmStarts(record).length, 1, "the killed watcher's duty is armed again");
  });

  it("a wake the gateway never acks leaves the record and exits 3, not 0", async () => {
    const record = recordFile();
    const { code, log, wakes } = await watch([[400, "running"]], { record, sendFails: true });
    assert.equal(code, 3, log);
    assert.equal(wakes.length, 0, log);
    assert.equal(fs.existsSync(record), true, log);
    assert.match(log, /the record stays for a re-arm/);
  });

  it("its own timeout removes the record and exits 4; the timeout counts from --armed-at", async () => {
    const record = recordFile();
    const started = Date.now();
    // Armed 58 s ago with a 60 s timeout: 2 s are left, not 60.
    const { code, log, wakes } = await watch([[60_000, "running"]], {
      record,
      armedAt: started - 58_000,
      timeout: 60,
    });
    assert.equal(code, 4, log);
    assert.ok(Date.now() - started < 15_000, `ran ${Date.now() - started} ms\n${log}`);
    assert.equal(wakes.length, 1, log);
    assert.match(wakes[0].params.message, /no terminal event from the watched session/);
    assert.equal(fs.existsSync(record), false, log);
  });

  it("re-armed: a turn that ended before the arm is not reported as a finish", async () => {
    // The chat is idle throughout; its last reply was written before the original arm (a turn already reported,
    // or one that is not this wake's). Only the timeout ends this watch.
    const armedAt = Date.now() - 30_000;
    const { code, log, wakes } = await watch([], {
      armedAt,
      tailAt: armedAt - 60_000,
      timeout: 33,
    });
    assert.equal(code, 4, log);
    assert.equal(wakes.length, 1, log);
    assert.match(wakes[0].params.message, /no terminal event/);
    assert.doesNotMatch(log, /finish seen/);
  });

  it("re-armed: a turn that ended while no watcher lived is reported once, at once", async () => {
    // Armed 10 minutes ago; the watcher died; the ticket's reply was written 2 minutes ago; the chat is idle now.
    const armedAt = Date.now() - 600_000;
    const record = recordFile();
    const { code, log, wakes } = await watch([], {
      armedAt,
      record,
      tailAt: Date.now() - 120_000,
      timeout: 3600,
    });
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    assert.match(wakes[0].params.message, /^⟦AGENT:Ticket⟧ turn finished, continue/);
    assert.equal(wakes[0].params.idempotencyKey, `wake-${SLAVE}-${armedAt}`);
    assert.equal(fs.existsSync(record), false, log);
  });

  it("re-armed on a turn the stop cut (still `running` until recovery resumes it): wakes once at the resumed end", async () => {
    // L4b: a run cut by the stop stays `running` in the store; recovery resumes it a little later.
    const armedAt = Date.now() - 600_000;
    const { code, log, wakes } = await watch([[2000, "running"]], {
      armedAt,
      tailAt: Date.now() - 300_000,
      timeout: 3600,
    });
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 1, log);
    assert.ok(
      wakes[0].atMs >= 2000,
      `woke at ${wakes[0].atMs} ms, before the resumed turn ended\n${log}`,
    );
  });
});
