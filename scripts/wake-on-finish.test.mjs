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
/** Each watch has its own gateway, process and folder, and mostly waits. One after the other they outlast the bible gate's 30 s. */
const SIDE_BY_SIDE = { concurrency: 4 };

/**
 * Run the watcher against a mock gateway whose watched chat follows `phases`: [untilMs, status] pairs counted
 * from the watcher's first connection; after the last pair the chat is "done". `message`: the watcher's --message;
 * `reply`: the watched chat's last answer; `tailAt`: its timestamp (default: the time of the read). `armedAt`,
 * `record`, `timeout`: the watcher's --armed-at, --record, --timeout. `fails`: the methods the gateway refuses.
 * `killAfterMs`: SIGTERM the watcher then (a stopped unit). `silentEnds`: what the ledger lists (default: a gateway that
 * has no such field). `tail`: fields of the watched chat's last row, null for a chat with no row. `brief: false`: a
 * watcher that quotes the reply. `args`: more flags. `open`: the ledger's open prompts (default: a gateway that has no such
 * field); `row`: more fields of the watched chat's session row, null for a chat the gateway does not list. `tailAt`, `open`
 * and `row` may be a function of the ms since the first connection. `ledgerUntil`: the ms before which the ledger does not
 * answer (what it says is true then), or a function asked at each request. `events`: [ms, payload] of the chat events the
 * gateway sends. `dropAt`: the ms at which it closes the first connection. `env`: more of the watcher's environment.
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
    fails = [],
    killAfterMs,
    silentEnds,
    tail,
    brief = true,
    args = [],
    open,
    row,
    ledgerUntil = 0,
    events = [],
    dropAt,
    env = {},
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
  const valueNow = (v) => (typeof v === "function" ? v(Date.now() - t0) : v);
  wss.on("connection", (sock) => {
    if (!t0) {
      t0 = Date.now();
      for (const [at, payload] of events) {
        setTimeout(() => sock.send(JSON.stringify({ type: "event", event: "chat", payload })), at);
      }
      if (dropAt !== undefined) {
        setTimeout(() => sock.terminate(), dropAt);
      }
    }
    sock.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }));
    sock.on("message", (buf) => {
      const f = JSON.parse(buf.toString());
      const ok = (result) => sock.send(JSON.stringify({ type: "res", id: f.id, ok: true, result }));
      if (fails.includes(f.method)) {
        const error = { message: "unavailable" };
        return sock.send(JSON.stringify({ type: "res", id: f.id, ok: false, error }));
      }
      if (f.method === "sessions.list") {
        lists.push(f.params);
        // The gateway's `search` is a substring match: a longer key that contains the watched one comes back too.
        const fields = valueNow(row);
        const watched = { key: SLAVE, title: "Ticket", status: statusNow(), ...fields };
        return ok({ sessions: fields === null ? others : [...others, watched] });
      }
      if (f.method === "chat.history") {
        // The watched chat's last line is a finished reply; the master's is its answer to the wake.
        const text = f.params?.sessionKey === MASTER ? "On it." : reply;
        const at = f.params?.sessionKey === MASTER ? Date.now() : (valueNow(tailAt) ?? Date.now());
        const row = { role: "assistant", timestamp: at, content: [{ type: "text", text }] };
        if (f.params?.sessionKey !== MASTER && tail === null) {
          return ok({ messages: [] });
        }
        return ok({ messages: [f.params?.sessionKey === MASTER ? row : { ...row, ...tail }] });
      }
      if (f.method === "promptLedger.status") {
        const answer = () => ok({ silentEnds, open: valueNow(open) });
        const wait = t0 + valueNow(ledgerUntil) - Date.now();
        return wait > 0 ? setTimeout(answer, wait) : answer();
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
      ...(brief ? ["--brief"] : []),
      "--label",
      "Ticket",
      "--timeout",
      String(timeout),
      ...(message === undefined ? [] : ["--message", message]),
      ...(armedAt === undefined ? [] : ["--armed-at", String(armedAt)]),
      ...(record === undefined ? [] : ["--record", record]),
      ...args,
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
        ...env,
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

describe("wake-on-finish.mjs, the watcher behind a ticket's wake", SIDE_BY_SIDE, () => {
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

  it("a turn an error cut is not called finished (login renewal, 2026-12-21)", async () => {
    const cut =
      '__ERR_ENV__:{"kind":"error","category":"auth","headline":"Turn cut: the \\"login\\" changed","raw":"x"}';
    const [ticket, plain] = await Promise.all([
      watch([[400, "running"]], { message: C7, reply: cut }),
      watch([[400, "running"]], { reply: cut }),
    ]);
    assert.equal(ticket.wakes.length, 1, ticket.log);
    const lines = ticket.wakes[0].params.message.split("\n");
    assert.deepEqual(lines.slice(0, 3), [
      "⟦AGENT:Ticket⟧ turn cut, not finished",
      "⟦FROM⟧ agent:main:tinker:ticket-test",
      "⟦TASK⟧ Dig the north beds",
    ]);
    assert.match(lines[3], /^— Turn cut: the "login" changed\. The work of that turn is not done/);
    assert.match(plain.wakes[0].params.message, /^⟦AGENT:Ticket⟧ turn cut, not finished — /);
    assert.doesNotMatch(plain.wakes[0].params.message, /turn finished/);
  });

  it("a cut after some written text is a cut; a Stop and a quoted envelope are not", async () => {
    const env = (category) =>
      `__ERR_ENV__:{"kind":"error","category":"${category}","headline":"Stopped here","raw":"x"}`;
    const [half, stopped, quoted] = await Promise.all([
      watch([[400, "running"]], { reply: `Half of it is done.${env("network")}` }),
      watch([[400, "running"]], { reply: `Half of it is done.${env("interrupted")}` }),
      watch([[400, "running"]], { reply: `The log had ${env("auth")} in it.` }),
    ]);
    assert.match(half.wakes[0].params.message, /turn cut, not finished — Stopped here\./);
    assert.match(stopped.wakes[0].params.message, /turn finished, continue/);
    assert.doesNotMatch(stopped.wakes[0].params.message, /not done: tell/);
    assert.match(quoted.wakes[0].params.message, /turn finished, continue/);
  });

  // 2026-12-24 (bug-log `silent-tail-settled-answered`): a ticket's turn wrote a sentence, ran its tools and ended on
  // the silent token, which chat.history does not show. Its wake read as a finished turn, answer included.
  it("says a turn ended silent after its tools, and never quotes what it wrote before them", async () => {
    const armedAt = Date.now() - 5_000;
    const reply = "Measuring the north beds first.";
    const end = { sessionKey: SLAVE, runId: "run-1", tools: 5, at: Date.now() };
    const [ticket, full, others] = await Promise.all([
      watch([[400, "running"]], { armedAt, reply, silentEnds: [end], message: C7 }),
      watch([[400, "running"]], {
        armedAt,
        reply,
        silentEnds: [{ ...end, tools: 1 }],
        brief: false,
      }),
      // A silent end from before this watch, and another chat's, say nothing about the watched turn.
      watch([[400, "running"]], {
        armedAt,
        reply,
        silentEnds: [
          { ...end, at: armedAt - 1 },
          { ...end, sessionKey: `${SLAVE}-other` },
        ],
        brief: false,
      }),
    ]);
    assert.equal(ticket.code, 0, ticket.log);
    assert.equal(ticket.wakes.length, 1, ticket.log);
    const lines = ticket.wakes[0].params.message.split("\n");
    assert.equal(lines.slice(0, 3).join("\n"), `⟦AGENT:Ticket⟧ ${C7}`);
    assert.match(
      lines[3],
      /^— but the turn ended silent after 5 tools: it wrote no text after its last tool\./,
    );
    assert.equal(lines.length, 4);
    const text = full.wakes[0].params.message;
    assert.match(
      text,
      /^⟦AGENT:Ticket⟧ turn finished, continue — but the turn ended silent after 1 tool: /,
    );
    assert.ok(!text.includes(reply), text);
    assert.ok(others.wakes[0].params.message.includes(reply), others.log);
    assert.doesNotMatch(others.wakes[0].params.message, /silent/);
  });

  it("wakes after a silent end whose last visible row is a tool step; without one it is still at work", async () => {
    const armedAt = Date.now() - 5_000;
    const tail = { role: "toolResult" };
    const end = { sessionKey: SLAVE, runId: "run-1", tools: 5, at: Date.now() };
    const [ended, working] = await Promise.all([
      watch([[400, "running"]], { armedAt, tail, silentEnds: [end] }),
      watch([[400, "running"]], { armedAt, tail, silentEnds: [], timeout: 9 }),
    ]);
    assert.equal(ended.code, 0, ended.log);
    assert.match(ended.wakes[0]?.params.message, /ended silent after 5 tools/);
    assert.equal(working.code, 4, working.log);
    assert.match(working.log, /mid-tool-loop — still watching/);
  });
});

// 2026-12-11 (bug-log `ticket-wake-dies-with-its-process`): the duty is on disk; the watcher drops it only when the
// duty is done, and a watcher started again from it reads the transcript against the original arm time.
describe("wake-on-finish.mjs and its wake record", SIDE_BY_SIDE, () => {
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
    const { code, log, wakes } = await watch([[400, "running"]], {
      record,
      fails: ["sessions.send"],
    });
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

// 2026-12-24 (bug-log `wake-armed-with-no-turn`): a timer's script armed a wake on an idle ticket and took that for
// sending its message. No turn was coming, and the watcher only said so when its 6 h timeout ran out.
describe("wake-on-finish.mjs on a chat that has no turn", SIDE_BY_SIDE, () => {
  const MESSAGE = `turn finished, continue\n⟦FROM⟧ ${SLAVE}\n⟦TASK⟧ Dig the north beds`;
  const MARKS = MESSAGE.split("\n").slice(1);
  const stamp = (ms) => {
    const d = new Date(ms);
    const two = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  };
  /** A prompt the ledger holds for the watched chat, as promptLedger.status lists it. */
  const prompt = (over) => ({
    key: "ticket-1",
    sessionKey: SLAVE,
    state: "accepted",
    seq: 1,
    acceptedAt: Date.now(),
    ...over,
  });

  it("nothing ran and nothing is queued: tells the master after the grace, drops the record, exits 5", async () => {
    const record = recordFile();
    // Re-armed after a restart: the grace counts from the watcher's own start, not from the first arm.
    const armedAt = Date.now() - 300_000;
    const { code, log, wakes } = await watch([], {
      armedAt,
      tailAt: armedAt - 60_000,
      message: MESSAGE,
      record,
      open: [prompt({ sessionKey: `${SLAVE}-other` })],
      args: ["--no-turn-grace", "1"],
      timeout: 306,
    });
    assert.equal(code, 5, log);
    assert.equal(wakes.length, 1, log);
    assert.ok(wakes[0].atMs >= 800, `woke at ${wakes[0].atMs} ms, before the grace\n${log}`);
    const [first, ...marks] = wakes[0].params.message.split("\n");
    assert.equal(
      first,
      `⟦AGENT:Ticket⟧ ${SLAVE}, armed ${stamp(armedAt)}: no turn ran and nothing is queued for it: the wake was armed outside a turn, so the message it was meant to carry was never sent`,
    );
    assert.deepEqual(marks, MARKS);
    // Its own key: a lost ack on this notice must not make the gateway drop a later final wake (round-2 review).
    assert.equal(wakes[0].params.idempotencyKey, `wake-${SLAVE}-${armedAt}-no-turn`);
    assert.equal(fs.existsSync(record), false, log);
    assert.deepEqual(rearmStarts(record), [], "exit 5 ends the duty: nothing is armed again");
  });

  it("a prompt was accepted and has not started: tells the master once, then still wakes it at the end", async () => {
    const acceptedAt = Date.now() - 45 * 60_000;
    const nextTryAt = Date.now() + 5 * 60_000;
    const held = [
      prompt({ acceptedAt, state: "waiting", lastError: "no-capacity", nextTryAt }),
      prompt({ key: "ticket-2", seq: 2 }),
    ];
    const { code, log, wakes } = await watch(
      [
        [2500, "done"], // both prompts wait
        [3200, "running"], // their turn
      ],
      {
        tailAt: acceptedAt,
        message: MESSAGE,
        open: (t) => (t < 2500 ? held : []),
        args: ["--no-turn-grace", "1", "--queued-limit", "1"],
      },
    );
    assert.equal(code, 0, log);
    assert.equal(wakes.length, 2, log);
    const [first, ...marks] = wakes[0].params.message.split("\n");
    assert.ok(
      first.startsWith(`⟦AGENT:Ticket⟧ ${SLAVE}: accepted, no turn yet after 45 min: `),
      first,
    );
    assert.ok(first.includes(`prompt ticket-1, accepted ${stamp(acceptedAt)}`), first);
    assert.ok(first.includes(`waiting (no-capacity), next try ${stamp(nextTryAt)}`), first);
    assert.ok(first.includes("first of 2"), first);
    assert.deepEqual(marks, MARKS);
    assert.ok(wakes[0].atMs < 2500, log);
    assert.equal(wakes[1].params.message, `⟦AGENT:Ticket⟧ ${MESSAGE}`);
    assert.ok(wakes[1].atMs >= 3200, log);
    // The gateway drops a second send under a key it knows: the notice must not use up the wake's.
    assert.notEqual(wakes[0].params.idempotencyKey, wakes[1].params.idempotencyKey);
  });

  it("a prompt that was queued and left with no turn is named, not called never sent", async () => {
    const { code, log, wakes } = await watch([], {
      tailAt: Date.now() - 60_000,
      open: (t) => (t < 1800 ? [prompt()] : []),
      args: ["--no-turn-grace", "1"],
      timeout: 6,
    });
    assert.equal(code, 5, log);
    assert.equal(wakes.length, 1, log);
    assert.match(
      wakes[0].params.message,
      /no turn ran.*prompt ticket-1, accepted .* left the queue/,
    );
    assert.doesNotMatch(wakes[0].params.message, /never sent/);
  });

  // Round 2: what the master was told, message by message. A text that none of these knows is given whole.
  const TOLD = {
    finished: /^⟦AGENT:Ticket⟧ turn finished, continue\n⟦FROM⟧ \S+\n⟦TASK⟧ Dig the north beds$/,
    waits: /: accepted, no turn yet after 45 min: prompt ticket-1, accepted /, // longAgo
    "never sent": /: no turn ran and nothing is queued for it: the wake was armed outside a turn, /,
    "not listed": /: no turn ran and nothing is queued for it: the gateway lists no such chat/,
    "left the queue":
      /: no turn ran .*: prompt ticket-1, accepted .*, left the queue without a turn/,
    "timed out": /no terminal event from the watched session/,
  };
  const outcome = ({ code, wakes }) => {
    const told = wakes.map(({ params }) => params.message);
    const names = Object.keys(TOLD);
    return `exit ${code}: ${told.map((t) => names.find((n) => TOLD[n].test(t)) ?? t).join(", ")}`;
  };
  /** The watches of the table side by side, all their outcomes in one comparison. `expected`: one for all, or by row. */
  async function outcomes(table, expected) {
    const rows = Object.keys(table);
    const got = await Promise.all(rows.map((row) => table[row]()));
    const by = (f) => Object.fromEntries(rows.map((row, i) => [row, f(got[i])]));
    assert.deepEqual(
      by(outcome),
      typeof expected === "string" ? by(() => expected) : expected,
      JSON.stringify(
        by((r) => r.log.split("\n")),
        null,
        2,
      ),
    );
    return by((r) => r);
  }
  const longAgo = () => Date.now() - 45 * 60_000;

  // The row and the last line are read first and the ledger after them. A gateway that is slow to answer can let a whole
  // turn run in between, and then all three answers together say that nothing ever ran.
  it("a queued turn that starts and ends while the ledger's answer is late still gets its final wake", async () => {
    const armedAt = Date.now();
    const [starts, ends] = [1600, 2000];
    const final = { runId: "ticket-1", sessionKey: SLAVE, state: "final", message: "report" };
    const signs = {
      "its end came as an event, and the reads show nothing of it yet": {
        events: [[ends, final]],
      },
      "no event came through, and its answer is in the chat": {
        tailAt: (t) => armedAt + (t < ends ? -60_000 : ends),
      },
    };
    const table = {};
    for (const [sign, over] of Object.entries(signs)) {
      // Late at the second poll: the first one was right to find nothing, and the prompt came after it.
      for (const latePoll of [1, 2]) {
        let asked = 0;
        table[`poll ${latePoll} late: ${sign}`] = () =>
          watch(
            [
              [starts, "done"],
              [ends, "running"],
            ],
            {
              armedAt,
              tailAt: armedAt - 60_000,
              message: MESSAGE,
              open: [],
              ledgerUntil: () => (++asked >= latePoll ? ends + 300 : 0),
              args: ["--no-turn-grace", "1"],
              timeout: 9,
              ...over,
            },
          );
      }
    }
    await outcomes(table, "exit 0: finished");
  });

  it("an empty ledger ends the watch only when the next poll finds it empty too", async () => {
    let asked = 0;
    const over = {
      tailAt: longAgo(),
      message: MESSAGE,
      args: ["--no-turn-grace", "1"],
      timeout: 9,
    };
    await outcomes(
      {
        "the prompt shows in every second answer only, until its turn starts": () =>
          watch(
            [
              [2000, "done"],
              [2400, "running"],
            ],
            { ...over, open: () => (asked++ % 2 ? [prompt()] : []) },
          ),
        // Polls at 1.5 and 3 s. The check that follows a reconnect comes between them and is not the second one.
        "the connection breaks after the first empty poll, and the turn starts after the reconnect":
          () =>
            watch(
              [
                [2850, "done"],
                [3300, "running"],
              ],
              { ...over, open: [], dropAt: 1650, env: { WOF_POLL_MS: "1500" } },
            ),
      },
      "exit 0: finished",
    );
    assert.ok(asked > 4, `the ledger was asked ${asked} times only`);
  });

  it("a prompt is not reported as waiting when its turn began, or the watch ended, while the ledger's answer was late", async () => {
    const held = [prompt({ acceptedAt: longAgo() })];
    const over = { tailAt: longAgo(), message: MESSAGE, args: ["--queued-limit", "1"] };
    await outcomes(
      {
        "its turn began": () =>
          watch(
            [
              [1600, "done"],
              [2900, "running"],
            ],
            { ...over, open: (t) => (t < 2900 ? held : []), ledgerUntil: 2200, timeout: 9 },
          ),
        // The master hears of the timeout, and the watcher still lives to read its answer.
        "the watch timed out": () =>
          watch([], {
            ...over,
            open: held,
            ledgerUntil: 2400,
            timeout: 2,
            env: { WOF_MASTER_CHECK_MS: "1000" },
          }),
      },
      { "its turn began": "exit 0: finished", "the watch timed out": "exit 4: timed out" },
    );
  });

  it("a chat the gateway does not list is no outage: the ledger says whether a prompt waits for it", async () => {
    const held = [prompt({ acceptedAt: longAgo() })];
    const over = {
      row: null,
      tail: null,
      message: MESSAGE,
      args: ["--no-turn-grace", "1", "--queued-limit", "1"],
      timeout: 9,
    };
    const { nothing } = await outcomes(
      {
        nothing: () => watch([], { ...over, open: [prompt({ sessionKey: `${SLAVE}-other` })] }),
        // Its first prompt waits for a turn; the gateway lists the chat once that turn starts.
        "a first prompt": () =>
          watch(
            [
              [2500, "done"],
              [3200, "running"],
            ],
            {
              ...over,
              row: (t) => (t < 2500 ? null : {}),
              open: (t) => (t < 2500 ? held : []),
            },
          ),
      },
      { nothing: "exit 5: not listed", "a first prompt": "exit 0: waits, finished" },
    );
    assert.deepEqual(nothing.wakes[0].params.message.split("\n").slice(1), MARKS);
  });

  it("re-armed: a waiting prompt the master was told of is not told again, and is named if it leaves with no turn", async () => {
    const [record, other] = [recordFile(), recordFile()];
    const written = JSON.parse(fs.readFileSync(record, "utf8"));
    const run = (phases, over) =>
      watch(phases, {
        armedAt: written.armedAt,
        tailAt: longAgo(),
        message: MESSAGE,
        args: ["--no-turn-grace", "1", "--queued-limit", "1"],
        timeout: 60,
        ...over,
      });
    const held = prompt({ acceptedAt: longAgo() });
    const before = await run([], { record, open: [held], killAfterMs: 2500 });
    assert.equal(before.signal, "SIGTERM", before.log);
    assert.equal(outcome(before), "exit null: waits", before.log);
    // The record still arms the same duty, and nothing else was left beside it.
    assert.deepEqual(rearmStarts(record), [written.argv]);
    assert.deepEqual(fs.readdirSync(path.dirname(record)), [path.basename(record)]);
    fs.copyFileSync(record, other);
    await outcomes(
      {
        "its turn comes": () =>
          run(
            [
              [2500, "done"],
              [2900, "running"],
            ],
            { record, open: (t) => (t < 2500 ? [held] : []) },
          ),
        "it left while no watcher lived": () => run([], { record: other, open: [] }),
      },
      {
        "its turn comes": "exit 0: finished",
        "it left while no watcher lived": "exit 5: left the queue",
      },
    );
    assert.deepEqual([record, other].filter(fs.existsSync), [], "both duties are done");
  });

  it("refuses a grace or a limit that is no number of seconds above 0: the default stands, and a line says so", async () => {
    const flags = {
      "--no-turn-grace": { open: [] },
      "--queued-limit": { open: [prompt({ acceptedAt: longAgo() })] },
    };
    const table = {};
    for (const [flag, over] of Object.entries(flags)) {
      for (const value of ["ten", "0", "-5", "Infinity"]) {
        table[`${flag} ${JSON.stringify(value)}`] = () =>
          watch([], { tailAt: longAgo(), args: [flag, value], timeout: 3, ...over });
      }
    }
    const got = await outcomes(table, "exit 4: timed out");
    for (const [given, { log }] of Object.entries(got)) {
      assert.match(
        log,
        new RegExp(`^wake-on-finish: ${given} is no number of seconds above 0`, "m"),
      );
    }
  });

  it("is quiet when the gateway cannot say, a prompt is held, or there is any sign of a turn since the arm", async () => {
    const armedAt = Date.now();
    const cases = {
      "a gateway that lists no open prompts": {},
      "a gateway that refuses the ledger": { open: [], fails: ["promptLedger.status"] },
      "a gateway that refuses the session list": { open: [], fails: ["sessions.list"] },
      "a gateway that refuses the history": { open: [], fails: ["chat.history"] },
      "a prompt in the ledger": { open: [prompt()] },
      "a prompt a holder has in memory only": {
        open: [],
        row: { pendingPrompts: [{ key: "run-1", state: "preparing", since: armedAt }] },
      },
      "a live run under a stale status": {
        open: [],
        row: { run: { live: true, count: 1, heartbeatCount: 0 } },
      },
      "a turn that started after the arm": { open: [], row: { startedAt: armedAt + 300 } },
      "a prompt row written after the arm": {
        open: [],
        tailAt: armedAt + 300,
        tail: { role: "user" },
      },
    };
    await Promise.all(
      Object.entries(cases).map(async ([why, over]) => {
        const { code, log, wakes } = await watch([], {
          armedAt,
          tailAt: armedAt - 60_000,
          args: ["--no-turn-grace", "1"],
          timeout: 4,
          ...over,
        });
        assert.equal(code, 4, `${why}\n${log}`);
        assert.equal(wakes.length, 1, `${why}\n${log}`);
        assert.match(wakes[0].params.message, /no terminal event/, why);
      }),
    );
  });
});
