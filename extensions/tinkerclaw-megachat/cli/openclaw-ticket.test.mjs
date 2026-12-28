// node --test extensions/tinkerclaw-megachat/cli/openclaw-ticket.test.mjs
// The ticket tool of an area's root chat: the root/ticket definition on the shared vectors, and list, open,
// send and read against a stubbed gateway and a stubbed wake (no real gateway, systemd or home folder).
/* oxlint-disable typescript/no-floating-promises -- node:test's describe() and it() return promises the runner awaits itself. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { WebSocketServer } from "ws";
import {
  addItem,
  answerItem,
  dismissItem,
  hideGuard,
  pendingDirFor,
  readArea,
  readMarkInfo,
  readMarks,
  reportsOf,
  setRead,
  setReceipt,
  takeSweepMark,
} from "../lib/pending-decisions.mjs";
import { nudgeMessage } from "../lib/stuck-guard.mjs";
import {
  addCard,
  addStep,
  dismissCard,
  findCard,
  noteDiscussed,
  readBoard,
  sayCard,
  setStep,
  taskCardsDirFor,
} from "../lib/task-cards.mjs";
import {
  FROM_MARK,
  GatewayError,
  TASK_MARK,
  WAKE_SCRIPT,
  armWake,
  askLineOf,
  disarmWake,
  lazyGateway,
  readWakeRecords,
  rearmWakes,
  wakeRecordPathOf,
  canon,
  isPayPerTokenModelId,
  isTicketOf,
  loadContext,
  main,
  openWorkOf,
  readSeatRoom,
  runningJobChats,
  pathsFrom,
  readBook,
  rootAreaOf,
  rootsOf,
  summaryLines,
  sweepTextOf,
  taskLineOf,
  ticketKeyOf,
  ticketsOf,
  wakeMessageOf,
  wakeUnitOf,
} from "./openclaw-ticket.mjs";

const NOW = Date.parse("2026-12-05T18:00:00Z");
const ROOT1 = "agent:main:tinker:root1";
const GROOT = "agent:main:tinker:groot";

const TABS = [
  { id: "t-root", sessionKey: "agent:main:tinker:root1", title: "Garden" },
  { id: "t-a", sessionKey: "tinker:tka", title: "Beds" },
  { id: "t-b", sessionKey: "agent:main:tinker:tkb", title: "Tools" },
  { id: "t-oth", sessionKey: "agent:main:tinker:oth", title: "Engine" },
  { id: "tab-main", sessionKey: "agent:main:main", title: "Home" },
  { id: "t-loose", sessionKey: "agent:main:tinker:loose", title: "Loose" },
  { id: "t-groot", sessionKey: "agent:main:tinker:groot", title: "Garage" },
];
const BOOK = {
  v: 1,
  at: 1,
  on: true,
  areas: [
    { id: "main", name: "Main", icon: "H" },
    { id: "garden", name: "Garden", icon: "G" },
    { id: "garage", name: "Garage", icon: "W" },
  ],
  tabs: { "t-root": "garden", "t-a": "garden", "t-oth": "garage", "t-groot": "garage" },
  chats: {
    "agent:main:tinker:root1": "garden",
    "agent:main:tinker:tkb": "garden",
    "agent:main:tinker:asleep": "garden",
    "agent:main:tinker:oth": "garage",
    "agent:main:tinker:groot": "garage",
    "agent:main:tinker:gasleep": "garage",
  },
  roots: {
    garden: "agent:main:tinker:root1",
    garage: "tinker:groot",
    ghost: "agent:main:tinker:ghostroot",
  },
};
const REQUESTS = [
  {
    id: "aaaaaaaaaaaa",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:new1",
    title: "New",
  },
  {
    id: "bbbbbbbbbbbb",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:gasleep",
  },
  {
    id: "cccccccccccc",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:loose",
  },
  {
    id: "dddddddddddd",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:main",
  },
  {
    id: "eeeeeeeeeeee",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "tinker:groot",
  },
  {
    id: "ffffffffffff",
    op: "ticket",
    masterKey: "agent:main:tinker:ghostroot",
    slaveKey: "agent:main:tinker:new2",
  },
  {
    id: "111111111111",
    op: "link",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:new3",
  },
];

const deskOf = ({ book = BOOK, tabs = TABS, chains } = {}) => ({
  tabs,
  choices: {
    "areas:book": JSON.stringify(book),
    ...(chains ? { "loop:chains": JSON.stringify(chains) } : {}),
  },
});
const ctxOf = (opts = {}) => {
  const desk = deskOf(opts);
  return { desk, book: readBook(desk), requests: opts.requests ?? REQUESTS };
};

let tmp;
let dir;
let n = 0;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ticket-"));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  dir = path.join(tmp, `w${++n}`);
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
});

/** A desk file, a request file and a state dir in a fresh folder; returns the env the tool reads. */
function world({ desk = deskOf(), deskText, requests = REQUESTS, caller = ROOT1 } = {}) {
  const deskFile = path.join(dir, "data", "tinker-ui-state.json");
  if (deskText !== null) {
    fs.writeFileSync(deskFile, deskText ?? JSON.stringify(desk));
  }
  fs.writeFileSync(path.join(dir, "data", "chain-requests.json"), JSON.stringify({ requests }));
  return {
    TC_SESSION_KEY: caller,
    TINKER_UI_STATE: deskFile,
    OPENCLAW_STATE_DIR: path.join(dir, "state"),
  };
}

/** Stubbed gateway, wake and clock. `answers[method]` is a value, an Error to throw, or a function. */
function stubs(env, answers = {}) {
  const calls = [];
  const s = {
    calls,
    arms: [],
    disarms: [],
    sleeps: 0,
    out: [],
    err: [],
    deps: {
      env,
      gw: {
        call: async (method, params) => {
          calls.push({ method, params });
          let a = answers[method];
          if (typeof a === "function") {
            a = a(params, calls.filter((c) => c.method === method).length);
          }
          if (a instanceof Error) {
            throw a;
          }
          return a ?? {};
        },
      },
      armWake: async (o) => {
        s.arms.push(o);
        return s.wake ?? { ok: true, unit: "ticket-wake-x", log: "/tmp/ticket-wake-x.log" };
      },
      disarmWake: (unit) => s.disarms.push(unit),
      sleep: async () => {
        s.sleeps++;
        s.onSleep?.(s.sleeps);
      },
      now: () => NOW,
      out: (l) => s.out.push(l),
      err: (l) => s.err.push(l),
    },
  };
  return s;
}

/** An env whose state dir is a fresh temp dir, so an armed wake's record never lands in the home folder. */
const wakeEnv = () => ({
  OPENCLAW_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "ticket-wake-state-")),
});

const sorted = (rows) =>
  rows.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

// FORK 2026-12-11 (tasks panel): the sweep prints its board section first; the older tests read what follows.
const dropBoard = (s) => {
  assert.match(s.out[0], /^board: /);
  s.out.shift();
};

const readRequests = (env) => JSON.parse(fs.readFileSync(pathsFrom(env).requests, "utf8")).requests;

describe("the definition on the shared vectors", () => {
  it("names the roots: garden and garage, not the ghost area", () => {
    const { book } = ctxOf();
    assert.deepEqual(
      [...rootsOf(book)],
      [
        ["garden", ROOT1],
        ["garage", GROOT],
      ],
    );
    assert.equal(rootAreaOf(book, "agent:main:tinker:ghostroot"), null);
    assert.equal(rootAreaOf(book, "tinker:root1"), "garden");
  });

  it("gives root1 four tickets and no other", () => {
    const got = ticketsOf(ctxOf(), ROOT1);
    assert.deepEqual(sorted(got.map((t) => [t.key, t.open, t.pending, t.title])), [
      ["agent:main:tinker:asleep", false, false, null],
      ["agent:main:tinker:new1", false, true, "New"],
      ["agent:main:tinker:tka", true, false, "Beds"],
      ["agent:main:tinker:tkb", true, false, "Tools"],
    ]);
  });

  it("gives groot two tickets: oth (open) and gasleep (asleep)", () => {
    const got = ticketsOf(ctxOf(), "tinker:groot");
    assert.deepEqual(sorted(got.map((t) => [t.key, t.open])), [
      ["agent:main:tinker:gasleep", false],
      ["agent:main:tinker:oth", true],
    ]);
  });

  it("refuses every other chat as a ticket of root1, and new2 is nobody's", () => {
    const ctx = ctxOf();
    for (const k of [
      "agent:main:tinker:oth",
      "agent:main:tinker:gasleep",
      "agent:main:tinker:loose",
      "agent:main:main",
      "tinker:groot",
      "agent:main:tinker:new3",
      ROOT1,
    ]) {
      assert.equal(isTicketOf(ctx, k, ROOT1), false, k);
    }
    for (const r of [ROOT1, GROOT, "agent:main:tinker:ghostroot"]) {
      assert.equal(isTicketOf(ctx, "agent:main:tinker:new2", r), false, r);
    }
  });

  it("has no root at all with the switch off or a corrupt book", () => {
    assert.equal(readBook(deskOf({ book: { ...BOOK, on: false } })), null);
    assert.equal(readBook({ tabs: TABS, choices: { "areas:book": "{not json" } }), null);
    assert.equal(readBook(null), null);
    assert.equal(canon("  tinker:x "), "agent:main:tinker:x");
  });
});

describe("list", () => {
  const rows = {
    sessions: [
      {
        key: "agent:main:tinker:tka",
        updatedAt: NOW - 600_000,
        run: { live: false, count: 0, heartbeatCount: 0 },
        model: "claude-opus-5-5",
      },
      {
        key: "agent:main:tinker:tkb",
        updatedAt: NOW - 120_000,
        run: { live: true, count: 1, heartbeatCount: 0, lastActiveAt: NOW - 60_000 },
        modelOverride: "grok-4.6",
        model: "grok-4.6",
      },
      {
        key: "agent:main:tinker:asleep",
        updatedAt: NOW - 86_400_000,
        label: "Old work",
        status: "done",
      },
      { key: "agent:main:tinker:new1", updatedAt: NOW - 30_000 },
    ],
  };
  const previews = {
    previews: [
      {
        key: "agent:main:tinker:tka",
        status: "ok",
        items: [
          { role: "user", text: "plant the beds" },
          { role: "user", text: "⟦AGENT:Garden⟧ a root order" },
          { role: "assistant", text: "done" },
        ],
      },
    ],
  };

  it("plans through the normal root CLI without writing state or dispatching", async () => {
    const s = stubs(world(), { "sessions.list": rows });
    const file = path.join(dir, "plan.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        intent: "Compare soil samples",
        units: [
          {
            id: "soil",
            subject: "soil samples",
            scope: "Compare",
            output: "Findings",
            verify: "Check totals",
            work: 4,
          },
        ],
      }),
    );
    assert.equal(await main(["plan", file], s.deps), 0);
    assert.deepEqual(
      s.calls.map(({ method }) => method),
      ["sessions.list"],
    );
    const output = JSON.parse(s.out[0]);
    assert.deepEqual(output.dispatchNow, ["soil"]);
    assert.equal(output.rows[0].brief.intent, "Compare soil samples");
    assert.equal(s.arms.length, 0);
  });

  it("prints root1's four tickets, open first and newest first, with the live fields", async () => {
    const s = stubs(world(), { "sessions.list": rows, "sessions.preview": previews });
    assert.equal(await main(["list"], s.deps), 0);
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["sessions.list", "sessions.preview", "promptLedger.status"],
    );
    assert.equal(s.out[0], `tickets of the area Garden (root ${ROOT1}): 4`);
    const lines = s.out.slice(1, 5);
    assert.match(
      lines[0],
      /^agent:main:tinker:tkb \| Tools \| open \| busy \| grok-4.6 \| last 2026-12-05 17:59Z \(1 min ago\)$/,
    );
    assert.match(
      lines[1],
      /^agent:main:tinker:tka \| Beds \| open \| idle \| Auto \| last .* \| prompt: plant the beds$/,
    );
    assert.match(lines[2], /^agent:main:tinker:new1 \| New \| pending \| idle \|/);
    assert.match(lines[3], /^agent:main:tinker:asleep \| Old work \| asleep \| idle \|/);
    assert.equal(s.err.length, 0);
  });

  it("gives the same in --json", async () => {
    const s = stubs(world(), { "sessions.list": rows, "sessions.preview": previews });
    assert.equal(await main(["list", "--json"], s.deps), 0);
    const j = JSON.parse(s.out.join("\n"));
    assert.equal(j.gateway, "ok");
    assert.deepEqual(j.area, { id: "garden", name: "Garden" });
    assert.deepEqual(
      j.tickets.map((t) => [t.key, t.tab, t.busy, t.model, t.modelOverride]),
      [
        ["agent:main:tinker:tkb", "open", true, "grok-4.6", "grok-4.6"],
        ["agent:main:tinker:tka", "open", false, "claude-opus-5-5", null],
        ["agent:main:tinker:new1", "pending", false, null, null],
        ["agent:main:tinker:asleep", "asleep", false, null, null],
      ],
    );
  });

  // 2026-12-24 (bug-log `silent-tail-settled-answered`): "idle" alone does not say that a ticket stopped with no result.
  it("marks an idle ticket whose last turn ended silent after its tools, not a busy one", async () => {
    const ends = ["tka", "tkb"].map((id) => ({ sessionKey: `agent:main:tinker:${id}`, tools: 5 }));
    const answers = {
      "sessions.list": rows,
      "sessions.preview": previews,
      "promptLedger.status": { silentEnds: ends },
    };
    const s = stubs(world(), answers);
    assert.equal(await main(["list"], s.deps), 0);
    const marked = s.out.filter((l) => l.includes("ended silent"));
    assert.equal(marked.length, 1, marked.join("\n"));
    assert.match(
      marked[0],
      /^agent:main:tinker:tka \| Beds \| open \| idle \| .* ago\) \| ⚠ ended silent after 5 tools \| prompt: plant the beds$/,
    );
    const sj = stubs(world(), answers);
    assert.equal(await main(["list", "--json"], sj.deps), 0);
    assert.deepEqual(
      JSON.parse(sj.out.join("\n")).tickets.map((t) => t.silentAfterTools),
      [null, 5, null, null],
    );
  });

  it("still prints what the files say when the gateway does not answer", async () => {
    const s = stubs(world(), {
      "sessions.list": new GatewayError("no-answer", "no gateway handshake"),
    });
    assert.equal(await main(["list"], s.deps), 0);
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["sessions.list"],
    );
    assert.equal(s.out.length, 6);
    assert.ok(s.out.slice(1, 5).every((l) => l.includes("busy ?") && l.includes("last ?")));
    assert.match(s.out[5], /^gateway: no answer \(no gateway handshake\)/);
  });

  it("hides a ticket whose chat was deleted, and names it once", async () => {
    const gone = { sessions: rows.sessions.filter((r) => r.key !== "agent:main:tinker:asleep") };
    const s = stubs(world(), { "sessions.list": gone, "sessions.preview": previews });
    assert.equal(await main(["list"], s.deps), 0);
    assert.equal(s.out[0], `tickets of the area Garden (root ${ROOT1}): 3`);
    assert.ok(!s.out.some((l) => l.includes("(untitled)")));
    assert.equal(
      s.out.at(-1),
      "hidden: 1 ticket(s) whose chat was deleted (agent:main:tinker:asleep)",
    );
    const sj = stubs(world(), { "sessions.list": gone, "sessions.preview": previews });
    assert.equal(await main(["list", "--json"], sj.deps), 0);
    assert.deepEqual(JSON.parse(sj.out.join("\n")).deletedChats, ["agent:main:tinker:asleep"]);
  });

  it("leaves out a chat that is the slave end of a chain", async () => {
    const desk = deskOf({ chains: [{ master: "t-oth", slave: "t-b" }] });
    const s = stubs(world({ desk }), {});
    assert.equal(await main(["list", "--json"], s.deps), 0);
    assert.deepEqual(
      JSON.parse(s.out.join("\n"))
        .tickets.map((t) => t.key)
        .toSorted(),
      ["agent:main:tinker:asleep", "agent:main:tinker:new1", "agent:main:tinker:tka"],
    );
  });

  for (const { name, opts } of [
    { name: "a ticket (tka)", opts: { caller: "tinker:tka" } },
    { name: "the home chat", opts: { caller: "agent:main:main" } },
    { name: "an empty caller", opts: { caller: "" } },
    { name: "the switch off", opts: { desk: deskOf({ book: { ...BOOK, on: false } }) } },
    { name: "a corrupt desk file", opts: { deskText: '{"tabs": [' } },
    { name: "no desk file", opts: { deskText: null } },
  ]) {
    it(`exits 2 for ${name}, before any call`, async () => {
      const s = stubs(world(opts));
      assert.equal(await main(["list"], s.deps), 2);
      assert.match(s.err[0], /^not a root: /);
      assert.equal(s.err.length, 1);
      assert.equal(s.calls.length, 0);
    });
  }

  it("exits 1 on bad usage", async () => {
    for (const argv of [
      [],
      ["nope"],
      ["list", "x"],
      ["open"],
      ["send", "k"],
      ["read", "k", "0"],
      ["send", "k", "f", "--thinking"],
      ["list", "--bogus"],
    ]) {
      const s = stubs(world());
      assert.equal(await main(argv, s.deps), 1, argv.join(" "));
      assert.match(s.err[0], /^usage: /);
    }
  });
});

describe("open", () => {
  it("creates the chat with no model, files one request, leaves the desk file alone", async () => {
    const env = world();
    const deskBefore = fs.readFileSync(env.TINKER_UI_STATE);
    const s = stubs(env, { "sessions.create": (p) => ({ ok: true, key: p.key }) });
    assert.equal(await main(["open", "Prune the roses"], s.deps), 0);
    assert.equal(s.calls.length, 2);
    const [{ method, params }, named] = s.calls;
    assert.equal(method, "sessions.create");
    assert.ok(!("model" in params));
    assert.match(params.key, /^agent:main:tinker:[0-9a-z]+$/);
    assert.match(params.label, /^Prune the roses [0-9a-z]{4}$/);
    // 2026-12-18: named at birth, without the key suffix the label needs.
    assert.deepEqual(named, {
      method: "sessions.patch",
      params: { key: params.key, cookiePhrase: "Prune the roses", cookiePhraseUserSet: true },
    });
    const key = s.out.at(-1);
    assert.equal(key, params.key);
    const reqs = readRequests(env);
    assert.equal(reqs.length, REQUESTS.length + 1);
    assert.deepEqual(reqs.slice(0, -1), REQUESTS);
    const r = reqs.at(-1);
    assert.deepEqual(Object.keys(r), ["id", "op", "masterKey", "slaveKey", "title", "at"]);
    assert.match(r.id, /^[0-9a-f]{12}$/);
    assert.deepEqual(
      [r.op, r.masterKey, r.slaveKey, r.title, r.at],
      ["ticket", ROOT1, key, "Prune the roses", new Date(NOW).toISOString()],
    );
    assert.deepEqual(fs.readFileSync(env.TINKER_UI_STATE), deskBefore);
    // The new chat is a ticket of root1 at once, by its pending request.
    assert.equal(isTicketOf(loadContext(pathsFrom(env)), key, ROOT1), true);
    assert.deepEqual(fs.readdirSync(path.join(dir, "data")).toSorted(), [
      "chain-requests.json",
      "tinker-ui-state.json",
    ]);
  });

  it("--model names the new ticket's model at its creation", async () => {
    const s = stubs(world(), { "sessions.create": (p) => ({ ok: true, key: p.key }) });
    assert.equal(
      await main(["open", "Hedge", "--model", "claude-code/claude-haiku-5-5"], s.deps),
      0,
    );
    assert.equal(s.calls[0].params.model, "claude-code/claude-haiku-5-5");
  });

  it("files nothing when the gateway refuses the chat", async () => {
    const env = world();
    const s = stubs(env, {
      "sessions.create": new GatewayError("refused", "label already in use"),
    });
    assert.equal(await main(["open", "X"], s.deps), 4);
    assert.match(s.err[0], /label already in use/);
    assert.equal(readRequests(env).length, REQUESTS.length);
  });

  it("files the chat a late gateway made after the 60 s timeout", async () => {
    const env = world();
    let made = "";
    const s = stubs(env, {
      "sessions.create": (p) => {
        made = p.key;
        const store = path.join(env.OPENCLAW_STATE_DIR, "agents", "main", "sessions");
        fs.mkdirSync(store, { recursive: true });
        fs.writeFileSync(path.join(store, "sessions.json"), JSON.stringify({ [p.key]: {} }));
        return new GatewayError("no-answer", "no answer to sessions.create after 60 s");
      },
    });
    assert.equal(await main(["open", "Late"], s.deps), 0);
    assert.equal(s.out.at(-1), made);
    assert.match(s.err[0], /answered late/);
    assert.equal(readRequests(env).at(-1).slaveKey, made);
  });

  it("names the key that may still appear when a timed-out chat is not in the store", async () => {
    const env = world();
    const s = stubs(env, {
      "sessions.create": new GatewayError("no-answer", "no answer to sessions.create after 60 s"),
    });
    assert.equal(await main(["open", "Gone"], s.deps), 4);
    assert.match(s.err[0], /may still appear as agent:main:tinker:[0-9a-z]+, outside the area/);
    assert.equal(readRequests(env).length, REQUESTS.length);
  });

  // 2026-12-22: 15 of 42 creations outlived the 60 s limit and every one succeeded. Nine hand-overs filed nothing,
  // because each retry asked for a new chat.
  describe("after a creation that timed out", () => {
    const late = new GatewayError("no-answer", "no answer to sessions.create after 60 s");
    const brief = () => {
      const f = path.join(dir, "late-brief.md");
      fs.writeFileSync(f, "Read the supplier's mail, then draft the reply.");
      return f;
    };
    const timedOut = async (env, title = "Answer the supplier") => {
      const s = stubs(env, { "sessions.create": late });
      assert.equal(await main(["delegate", title, brief(), "--ask", "answer him"], s.deps), 4);
      assert.match(s.err[0], /Run this same command again/);
      return s.calls[0].params;
    };
    const retry = async (env, title, minutes = 2) => {
      const s = stubs(env, {
        "sessions.create": (p) => ({ ok: true, key: p.key }),
        "sessions.send": { runId: "r1" },
      });
      s.deps.now = () => NOW + minutes * 60_000;
      const code = await main(["delegate", title, brief(), "--ask", "answer him"], s.deps);
      assert.equal(code, 0, s.err.join("\n"));
      return { s, create: s.calls.find((c) => c.method === "sessions.create")?.params };
    };
    const sentTo = (s) => s.calls.find((c) => c.method === "sessions.send").params.key;

    it("the retry asks for the same chat again and hands over the brief", async () => {
      const env = world();
      const first = await timedOut(env);
      const { s, create } = await retry(env, "Answer the supplier");
      assert.deepEqual([create.key, create.label], [first.key, first.label]);
      assert.equal(sentTo(s), first.key);
      assert.equal(readRequests(env).at(-1).slaveKey, first.key);
    });

    it("the retry takes the chat that appeared in between, with no second creation", async () => {
      const env = world();
      const first = await timedOut(env);
      const store = path.join(env.OPENCLAW_STATE_DIR, "agents", "main", "sessions");
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(path.join(store, "sessions.json"), JSON.stringify({ [first.key]: {} }));
      const { s, create } = await retry(env, "Answer the supplier");
      assert.equal(create, undefined);
      assert.match(s.err[0], /taking that chat/);
      assert.equal(sentTo(s), first.key);
    });

    it("another title, a filed one and one over an hour old each get their own chat", async () => {
      const env = world();
      const first = await timedOut(env);
      assert.notEqual((await retry(env, "Order the discs")).create.key, first.key);
      assert.equal((await retry(env, "Answer the supplier", 3)).create.key, first.key);
      fs.writeFileSync(path.join(dir, "late-brief.md"), "Another brief.");
      assert.notEqual((await retry(env, "Answer the supplier", 4)).create.key, first.key);
      const old = await timedOut(env, "An old one");
      assert.notEqual((await retry(env, "An old one", 61)).create.key, old.key);
    });
  });

  it("is refused for a caller that is no root", async () => {
    const s = stubs(world({ caller: "agent:main:tinker:oth" }));
    assert.equal(await main(["open", "X"], s.deps), 2);
    assert.equal(s.calls.length, 0);
  });
});

describe("send", () => {
  const msg = () => {
    const f = path.join(dir, "ask.md");
    fs.writeFileSync(f, "Check the soil, then report.");
    return f;
  };

  for (const key of [
    "agent:main:tinker:oth",
    "agent:main:tinker:loose",
    "agent:main:main",
    "tinker:groot",
    "agent:main:tinker:gasleep",
    ROOT1,
  ]) {
    it(`refuses ${key} before any call and before any wake`, async () => {
      const s = stubs(world());
      assert.equal(await main(["send", key, msg()], s.deps), 2);
      assert.equal(s.calls.length, 0);
      assert.equal(s.arms.length, 0);
      assert.equal(s.err.length, 1);
      assert.match(
        s.err[0],
        /is not a ticket of the area Garden[:,] .*open a ticket with `open`.* or move that chat into this area on the page$/,
      );
    });
  }

  // 2026-12-20: an ask came back whose ticket sat in another area. The root was refused its `read` and told to open a
  // ticket; the brief of the new one never named the old one, and what that one had found was lost.
  it("a chat of another area: the refusal gives its key and area, and asks for the key in the new brief", async () => {
    for (const [given, key, area] of [
      ["oth", "agent:main:tinker:oth", "Garage"],
      ["agent:main:tinker:gasleep", "agent:main:tinker:gasleep", "Garage"],
      ["loose", "agent:main:tinker:loose", "Main"],
    ]) {
      for (const args of [
        ["read", given],
        ["send", given, msg()],
      ]) {
        const s = stubs(world());
        assert.equal(await main(args, s.deps), 2, args.join(" "));
        assert.equal(s.calls.length, 0);
        assert.equal(s.arms.length, 0);
        assert.equal(
          s.err[0],
          `${key} is not a ticket of the area Garden, it belongs to the area ${area}: to go on with its subject, open a ticket with \`open\` and name ${key} in the brief, so the new worker reads first what that one found; or move that chat into this area on the page`,
        );
      }
    }
    // A key the page does not know, and the root of an area, are no earlier ticket to read.
    for (const key of ["nosuch", "agent:main:tinker:nosuch", "tinker:groot", ROOT1]) {
      const s = stubs(world());
      assert.equal(await main(["read", key], s.deps), 2, key);
      assert.match(
        s.err[0],
        /is not a ticket of the area Garden: open a ticket with `open`, or move that chat into this area on the page$/,
      );
    }
  });

  it("refuses the slave end of a chain before any call and before any wake", async () => {
    const desk = deskOf({ chains: [{ master: "t-oth", slave: "t-b" }] });
    const s = stubs(world({ desk }), {});
    const before = stubs(world());
    await main(["list", "--json"], before.deps);
    const after = stubs(world({ desk }), {});
    await main(["list", "--json"], after.deps);
    const keys = (x) => JSON.parse(x.out.join("\n")).tickets.map((t) => t.key);
    const [gone] = keys(before).filter((k) => !keys(after).includes(k));
    assert.equal(await main(["send", gone, msg()], s.deps), 2);
    assert.equal(s.calls.length, 0);
    assert.equal(s.arms.length, 0);
    assert.match(s.err[0], /is the slave of another chat's chain/);
  });

  it("sends nothing when the wake cannot be armed (exit 3)", async () => {
    const s = stubs(world());
    s.wake = {
      ok: false,
      unit: "ticket-wake-tka",
      log: "/tmp/ticket-wake-tka.log",
      why: "systemd-run failed: no user bus",
    };
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 3);
    assert.equal(s.arms.length, 1);
    assert.equal(s.calls.length, 0);
    assert.match(
      s.err[0],
      /^the wake could not be armed \(systemd-run failed: no user bus; log .*\): nothing was sent/,
    );
  });

  it("arms the wake first, then sends as the root with the agent marker", async () => {
    const s = stubs(world(), { "sessions.send": { runId: "r1" } });
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 0);
    // The wake bubble carries the ticket's name, not the session label ("New chat").
    assert.deepEqual(s.arms, [{ ticketKey: "tinker:tka", rootKey: ROOT1, label: "Beds" }]);
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["sessions.send", "sessions.list"],
    );
    const { method, params } = s.calls[0];
    assert.equal(method, "sessions.send");
    assert.equal(params.key, "agent:main:tinker:tka");
    assert.equal(params.fromSessionKey, ROOT1);
    assert.equal(params.message, "⟦AGENT:Garden⟧ Check the soil, then report.");
    assert.ok(!("thinking" in params));
    assert.match(s.out[1], /^wake armed: unit ticket-wake-x/);
    assert.equal(s.out[2], "busy beside it: none");
  });

  it("sends to a ticket named by its tab id alone", async () => {
    const s = stubs(world(), { "sessions.send": { runId: "r1" } });
    assert.equal(await main(["send", "tka", msg()], s.deps), 0);
    assert.deepEqual(s.arms, [
      { ticketKey: "agent:main:tinker:tka", rootKey: ROOT1, label: "Beds" },
    ]);
    assert.equal(s.calls[0].params.key, "agent:main:tinker:tka");
    assert.match(s.out[0], /^sent to agent:main:tinker:tka/);
  });

  // 2026-12-06: the butler's reply says what runs beside the new task (contract rule 4); send prints it.
  it("ends with the area's other tickets that are in a turn, never the one it just briefed", async () => {
    const s = stubs(world(), {
      "sessions.send": { runId: "r1" },
      "sessions.list": {
        sessions: [
          { key: "agent:main:tinker:tka", run: { live: true } },
          { key: "agent:main:tinker:tkb", run: { live: true } },
          { key: "agent:main:tinker:asleep", label: "Old work", status: "running" },
          { key: "agent:main:tinker:new1", status: "done" },
          { key: "agent:main:tinker:oth", run: { live: true } },
        ],
      },
    });
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 0);
    assert.equal(s.out.at(-1), "busy beside it: Tools · Old work");
  });

  it("says unknown, and still exits 0, when the gateway gives no session list after the send", async () => {
    const s = stubs(world(), {
      "sessions.send": {},
      "sessions.list": new GatewayError("no-answer", "no answer to sessions.list after 30 s"),
    });
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 0);
    assert.equal(s.out.at(-1), "busy beside it: unknown (no answer to sessions.list after 30 s)");
  });

  it("--no-wake sends without a unit; --thinking pins the level; a marked message keeps its marker", async () => {
    const s = stubs(world(), { "sessions.send": {} });
    const f = path.join(dir, "marked.md");
    fs.writeFileSync(f, "⟦AGENT:Garden⟧ quick question");
    assert.equal(
      await main(["send", "agent:main:tinker:tkb", f, "--no-wake", "--thinking", "high"], s.deps),
      0,
    );
    assert.equal(s.arms.length, 0);
    assert.equal(s.calls[0].params.thinking, "high");
    assert.equal(s.calls[0].params.message, "⟦AGENT:Garden⟧ quick question");
  });

  // 2026-12-06: the butler chooses a ticket's model; the tool pins it as the page's model picker does.
  it("--model pins the ticket's model before the wake and the send; auto gives the choice back", async () => {
    const s = stubs(world(), { "sessions.send": {} });
    const opus = "claude-code/claude-opus-5-5";
    assert.equal(await main(["send", "tinker:tka", msg(), "--model", opus], s.deps), 0);
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["sessions.patch", "sessions.send", "sessions.list"],
    );
    assert.deepEqual(s.calls[0].params, { key: "agent:main:tinker:tka", model: opus });
    // 2026-12-17: the default model stores no pin, so the tool says Auto and the butler's line cannot say Opus.
    assert.ok(
      s.out.includes(
        `model: Auto, not ${opus}: it is the default model, so no pin is stored and Thalamus may run a turn on another model`,
      ),
      s.out.join("\n"),
    );
    assert.equal(await main(["send", "tinker:tka", msg(), "--model", "auto"], s.deps), 0);
    assert.equal(s.calls[3].method, "sessions.patch");
    assert.equal(s.calls[3].params.model, null);
    assert.ok(s.out.includes("model: Auto (Thalamus picks it each turn)"), s.out.join("\n"));
    const pin = stubs(world(), {
      "sessions.patch": { entry: { modelOverride: "claude-sonnet-5-5" } },
      "sessions.send": {},
    });
    assert.equal(
      await main(
        ["send", "tinker:tka", msg(), "--model", "claude-code/claude-sonnet-5-5"],
        pin.deps,
      ),
      0,
    );
    assert.ok(pin.out.includes("model: claude-sonnet-5-5 pinned"), pin.out.join("\n"));
  });

  it("sends nothing and arms no wake when the gateway refuses the model", async () => {
    const s = stubs(world(), {
      "sessions.patch": new GatewayError("refused", "unknown model"),
      "sessions.send": {},
    });
    assert.equal(await main(["send", "tinker:tka", msg(), "--model", "nope/x"], s.deps), 4);
    assert.equal(s.arms.length, 0);
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["sessions.patch"],
    );
    assert.match(s.err[0], /did not set the model nope\/x on .*unknown model.*nothing was sent$/);
  });

  it("asks an asleep ticket's card back once, not twice", async () => {
    const env = world();
    const s = stubs(env, { "sessions.send": {} });
    assert.equal(await main(["send", "agent:main:tinker:asleep", msg()], s.deps), 0);
    assert.equal(await main(["send", "agent:main:tinker:asleep", msg()], s.deps), 0);
    const mine = readRequests(env).filter((r) => r.slaveKey === "agent:main:tinker:asleep");
    assert.equal(mine.length, 1);
    assert.deepEqual([mine[0].op, mine[0].masterKey, "title" in mine[0]], ["ticket", ROOT1, false]);
    // A pending ticket already has its request: none is added.
    assert.equal(await main(["send", "agent:main:tinker:new1", msg()], s.deps), 0);
    assert.equal(
      readRequests(env).filter((r) => r.slaveKey === "agent:main:tinker:new1").length,
      1,
    );
    // An open ticket gets none.
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 0);
    assert.equal(readRequests(env).length, REQUESTS.length + 1);
  });

  it("tries a refused send three times, then exits 4 with the gateway's text and stops the wake", async () => {
    const s = stubs(world(), {
      "sessions.send": new GatewayError("refused", "no contract between the two chats"),
    });
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 4);
    assert.equal(s.calls.length, 3);
    assert.equal(s.sleeps, 2);
    assert.deepEqual(s.disarms, ["ticket-wake-x"]);
    assert.match(
      s.err[0],
      /refused the send 3 times, nothing was sent: no contract between the two chats$/,
    );
  });

  it("goes through when the gateway accepts at the third try", async () => {
    const s = stubs(world(), {
      "sessions.send": (_p, n) =>
        n < 3 ? new GatewayError("refused", "not yet") : { runId: "r3" },
    });
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 0);
    assert.equal(s.calls.filter((c) => c.method === "sessions.send").length, 3);
    assert.equal(s.disarms.length, 0);
  });

  it("does not resend when the gateway gives no answer, and keeps the wake", async () => {
    const s = stubs(world(), {
      "sessions.send": new GatewayError("no-answer", "no answer to sessions.send after 60 s"),
    });
    assert.equal(await main(["send", "tinker:tka", msg()], s.deps), 4);
    assert.equal(s.calls.length, 1);
    assert.equal(s.disarms.length, 0);
  });

  describe("a ticket opened in the last minute while the page files it", () => {
    // The page drew the tab, cleared the request, and has not written the book yet.
    const midApply = () =>
      deskOf({
        tabs: [...TABS, { id: "t-fresh", sessionKey: "agent:main:tinker:fresh", title: "Fresh" }],
      });
    const settled = () =>
      deskOf({
        tabs: [...TABS, { id: "t-fresh", sessionKey: "agent:main:tinker:fresh", title: "Fresh" }],
        book: { ...BOOK, tabs: { ...BOOK.tabs, "t-fresh": "garden" } },
      });
    const remember = (env, at) => {
      const f = pathsFrom(env).opened;
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(
        f,
        JSON.stringify({ opened: [{ root: ROOT1, key: "agent:main:tinker:fresh", at }] }),
      );
    };

    it("waits for the page and sends once the book has it", async () => {
      const env = world({ desk: midApply() });
      remember(env, NOW - 5_000);
      const s = stubs(env, { "sessions.send": {} });
      s.onSleep = (k) =>
        k === 2 && fs.writeFileSync(env.TINKER_UI_STATE, JSON.stringify(settled()));
      assert.equal(await main(["send", "agent:main:tinker:fresh", msg()], s.deps), 0);
      assert.equal(s.sleeps, 2);
      assert.equal(s.calls.filter((c) => c.method === "sessions.send").length, 1);
    });

    it("stops after three tries with exit 4 and sends nothing", async () => {
      const env = world({ desk: midApply() });
      remember(env, NOW - 5_000);
      const s = stubs(env, { "sessions.send": {} });
      assert.equal(await main(["send", "agent:main:tinker:fresh", msg()], s.deps), 4);
      assert.equal(s.sleeps, 2);
      assert.equal(s.calls.length, 0);
      assert.equal(s.arms.length, 0);
    });

    it("does not wait for a key opened more than a minute ago", async () => {
      const env = world({ desk: midApply() });
      remember(env, NOW - 61_000);
      const s = stubs(env);
      assert.equal(await main(["send", "agent:main:tinker:fresh", msg()], s.deps), 2);
      assert.equal(s.sleeps, 0);
    });
  });
});

// 2026-12-23: 104 calls in three days ended on a 10 s wait while the gateway was only busy.
describe("lazyGateway", () => {
  it("waits 45 s for the greeting of a busy gateway", async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 }); // accepts, never greets
    await once(server, "listening");
    t.after(() => {
      for (const c of server.clients) {
        c.terminate();
      }
      server.close();
    });
    const connected = once(server, "connection");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let end = null;
    const call = lazyGateway({
      OPENCLAW_GATEWAY_TOKEN: "test",
      OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
    })
      .call("sessions.list", {})
      .catch((e) => {
        end = e;
      });
    await connected;
    t.mock.timers.tick(44_000);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(end, null);
    t.mock.timers.tick(1_000);
    await call;
    assert.equal(end.kind, "no-answer");
    assert.match(end.message, /^no gateway handshake at ws:.* after 45 s$/);
  });
});

// 2026-12-06: contract rule 0 cost one `list` and one `read` per ticket on every turn; sweep is one call.
describe("summaryLines", () => {
  const step = (id, x = {}) => ({
    id,
    label: `Step ${id}`,
    ask: `do ${id}`,
    asked: 1,
    state: "going",
    waitsFor: null,
    until: null,
    need: null,
    ticket: null,
    proof: null,
    changedAt: NOW - 1000,
    ...x,
  });
  const card = (id, x = {}) => ({
    id,
    title: `Card ${id}`,
    line: "",
    lineAt: null,
    steps: [step("s1")],
    changedAt: NOW - 1000,
    doneAt: null,
    dismissedAt: null,
    unchecked: false,
    dropped: null,
    ...x,
  });

  it("skips dismissed, unchecked, dropped, empty, old and current cards", () => {
    assert.deepEqual(
      summaryLines(
        [
          card("d", { dismissedAt: NOW - 5 }),
          card("u", { unchecked: true }),
          card("x", { dropped: { at: NOW } }),
          card("e", { steps: [] }),
          card("o", { changedAt: NOW - 4 * 86_400_000 }),
          card("k", { line: "Done.", lineAt: NOW - 1000 }),
        ],
        NOW,
      ),
      [],
    );
  });

  it("puts finished first, then waits, then repeats; bounds cards and rows", () => {
    const out = summaryLines(
      [
        card("plain", { changedAt: NOW - 10 }),
        card("rep", { steps: [step("s1", { asked: 3, ask: "the same ask again" })] }),
        card("wait", {
          steps: [
            step("s1", { state: "parked", waitsFor: "the parts" }),
            step("s2", { state: "needs-you", need: "n-1" }),
          ],
        }),
        card("fin", {
          doneAt: NOW - 100,
          steps: ["a", "b", "c", "d"].map((i) => step(i, { state: "done", proof: `seen ${i}` })),
        }),
        card("more"),
      ],
      NOW,
    );
    const heads = out.filter((l) => l.startsWith("📝 summary")).map((l) => l.split(" | ")[1]);
    assert.deepEqual(heads, ["fin", "wait", "rep", "plain"]);
    assert.ok(out.includes("   done: +1 more"));
    assert.ok(out.includes("   waits: Step s1 | parked on the parts"));
    assert.ok(out.includes("   waits: Step s2 | needs him (n-1)"));
    assert.ok(out.includes('   asked again: Step s1 ×3: "the same ask again"'));
    assert.ok(out.includes("📝 +1 more cards need a sentence: more"));
    assert.match(out.at(-1), /^→ write each/);
  });
});

describe("sweepTextOf", () => {
  it("leaves out the spoken line and every html-render card, and keeps a choices block", () => {
    const raw = [
      "**Agent:** *A spoken line.*",
      "",
      "The work is merged.",
      "",
      "```choices",
      "? Next?",
      "* Yes",
      "No",
      "```",
      "",
      "Still open: one test.",
      "",
      "```html-render",
      '<div style="padding:8px">Card</div>',
      "```",
    ].join("\n");
    assert.equal(
      sweepTextOf(raw),
      "The work is merged.\n\n```choices\n? Next?\n* Yes\nNo\n```\n\nStill open: one test.",
    );
  });

  it("keeps the whole text when nothing else is left, and a first line that is not a spoken line", () => {
    const card = "```html-render\n<div>Card</div>\n```";
    assert.equal(sweepTextOf(card), card);
    assert.equal(sweepTextOf("**Done.** Merged into develop."), "**Done.** Merged into develop.");
  });
});

describe("sweep", () => {
  const DAY = 86_400_000;
  const sessions = (tkaAt) => ({
    sessions: [
      { key: "agent:main:tinker:tka", updatedAt: tkaAt, run: { live: false } },
      {
        key: "agent:main:tinker:tkb",
        updatedAt: NOW - 120_000,
        run: { live: true, lastActiveAt: NOW - 60_000 },
      },
      { key: "agent:main:tinker:asleep", updatedAt: NOW - 30_000 },
      { key: "agent:main:tinker:oth", updatedAt: NOW - 10_000 },
    ],
  });
  const history = (p) => ({
    messages: p.sessionKey.endsWith(":tka")
      ? [
          { role: "assistant", content: "Beds dug." },
          { role: "assistant", content: "Which compost do you want?" },
          { role: "user", content: "later" },
        ]
      : [{ role: "assistant", content: "a".repeat(700) + "b".repeat(3000) }],
  });

  // A ticket's chart was checked on the board, then another prompt arrived before the root replied.
  const wake = {
    role: "user",
    timestamp: NOW - 90_000,
    content:
      "⟦AGENT:Beds⟧ turn finished, continue\n⟦FROM⟧ agent:main:tinker:tka\n⟦TASK⟧ Show the plot",
  };
  const check = { role: "toolResult", timestamp: NOW - 50_000, content: "Chart checked" };
  const next = { role: "user", timestamp: NOW - 40_000, content: "Another question" };
  function afterWake(messages) {
    const env = world();
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 60_000);
    return stubs(env, {
      "sessions.list": sessions(NOW - 600_000),
      "chat.history": (p) => (p.sessionKey === ROOT1 ? { messages } : history(p)),
    });
  }

  it("flags an interrupted ticket wake once, even on an unchanged ticket, without resending", async () => {
    const s = afterWake([
      wake,
      { role: "assistant", content: "Checking the plot." },
      check,
      { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "exec" }] },
      next,
      check, // A result can arrive on the far side of the interrupt.
      { role: "assistant", content: "Answer to the other question." },
    ]);
    assert.equal(await main(["sweep"], s.deps), 0);
    assert.match(s.out.join("\n"), /interrupted ticket wake.*read agent:main:tinker:tka 5/);
    assert.equal(await main(["sweep"], s.deps), 0);
    assert.equal(s.out.filter((l) => l.includes("interrupted ticket wake")).length, 1);
    const reads = new Set(["sessions.list", "promptLedger.status", "chat.history"]);
    assert.ok(s.calls.every((c) => reads.has(c.method)));
    assert.equal(s.arms.length, 0);
  });

  it("also catches a wake cut off during its first read, before it could sweep", async () => {
    const s = afterWake([{ ...wake, timestamp: NOW - 55_000 }, check, next]);
    assert.equal(await main(["sweep"], s.deps), 0);
    assert.match(s.out.join("\n"), /interrupted ticket wake.*read agent:main:tinker:tka 5/);
  });

  // FORK 2026-12-28 (joined wakes): the gateway joins wakes of different tickets that waited together into one row.
  it("flags every ticket of an interrupted joined wake, the second one too", async () => {
    const joined = {
      ...wake,
      content: `⟦AGENT:Pond⟧ turn finished, continue\n⟦FROM⟧ agent:main:tinker:tkb\n⟦TASK⟧ Fill the pond\n\n${wake.content}`,
    };
    const s = afterWake([joined, check, next]);
    assert.equal(await main(["sweep"], s.deps), 0);
    const out = s.out.join("\n");
    assert.match(out, /interrupted ticket wake.*read agent:main:tinker:tka 5/);
    assert.match(out, /interrupted ticket wake.*read agent:main:tinker:tkb 5/);
  });

  it("keeps ticket and panel results if the root history check fails", async () => {
    const env = world();
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 60_000);
    const s = stubs(env, {
      "sessions.list": sessions(NOW - 600_000),
      "chat.history": (p) => (p.sessionKey === ROOT1 ? new Error("offline") : history(p)),
    });
    assert.equal(await main(["sweep"], s.deps), 0);
    assert.match(s.err.join("\n"), /could not check the previous wake: offline/);
    assert.match(s.out.join("\n"), /agent:main:tinker:tkb[\s\S]*Panel: nothing waits/);
  });

  it("does not flag a delivered, intentionally silent, active, unrelated or out-of-area wake", async () => {
    for (const messages of [
      [wake, check, { role: "assistant", content: "Here is the plot." }, next],
      [wake, check, { role: "assistant", content: "NO_REPLY" }, next],
      [wake, check],
      [{ ...wake, content: `Quoted example:\n${wake.content}` }, check, next],
      [{ ...wake, content: wake.content.replace(":tka", ":oth") }, check, next],
    ]) {
      const s = afterWake(messages);
      assert.equal(await main(["sweep"], s.deps), 0);
      assert.doesNotMatch(s.out.join("\n"), /interrupted ticket wake/);
    }
  });

  it("prints the last answer of each ticket active in the last 7 days, newest first, a long one cut", async () => {
    const s = stubs(world(), {
      "sessions.list": sessions(NOW - 600_000),
      "chat.history": history,
    });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.equal(
      s.out[0],
      "sweep of the area Garden: 3 tickets active in the last 7 days (1 asleep)",
    );
    assert.equal(s.out[3], "--- agent:main:tinker:tkb | Tools | busy | last 1 min ago");
    assert.match(
      s.out[4],
      /^a{600}\n\[… 1700 characters cut; `read agent:main:tinker:tkb` gives all …\]\nb{1400}$/,
    );
    assert.equal(s.out[5], "--- agent:main:tinker:tka | Beds | idle | last 10 min ago");
    assert.equal(s.out[6], "Which compost do you want?");
    assert.equal(s.out[7], "Panel: nothing waits");
    assert.equal(s.out.length, 8);
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["sessions.list", "promptLedger.status", "chat.history", "chat.history", "chat.history"],
    );
  });

  // 2026-12-24 (bug-log `silent-tail-settled-answered`): a ticket's turn wrote a sentence, ran five tools and ended on
  // the silent token. chat.history hides that token, so the sweep gave the sentence as its answer, on a bare line.
  describe("a ticket whose last turn ended silent after its tools", () => {
    const TKA = "agent:main:tinker:tka";
    const quiet = { messages: [{ role: "assistant", content: "Measuring the beds first." }] };
    /** One sweep with what the gateway's ledger answers. -> its lines after the board */
    async function sweepWith(env, ledger) {
      const s = stubs(env, {
        "sessions.list": sessions(NOW - 600_000),
        "chat.history": (p) => (p.sessionKey === TKA ? quiet : history(p)),
        "promptLedger.status": ledger,
      });
      assert.equal(await main(["sweep"], s.deps), 0);
      dropBoard(s);
      return s.out;
    }
    const end = (sessionKey, tools) => ({ sessionKey, runId: "run-1", tools, at: NOW - 600_000 });

    it("is marked on its line, and its text is not called an answer; unchanged, it keeps the mark", async () => {
      const env = world();
      const ledger = { silentEnds: [end(TKA, 5)] };
      const first = await sweepWith(env, ledger);
      const line = `--- ${TKA} | Beds | idle | last 10 min ago`;
      const at = first.indexOf(`${line} | ⚠ ended silent after 5 tools`);
      assert.ok(at > 0, first.join("\n"));
      assert.equal(
        first[at + 1],
        "(no text after its last tool: the text below came before it and may be only narration)",
      );
      assert.equal(first[at + 2], "Measuring the beds first.");
      assert.equal(first.filter((l) => l.includes("ended silent")).length, 1);
      const second = await sweepWith(env, ledger);
      assert.ok(
        second.includes(`${line} | unchanged | ⚠ ended silent after 5 tools`),
        second.join("\n"),
      );
    });

    it("is not marked while a new turn runs, nor when the gateway cannot say", async () => {
      const running = await sweepWith(world(), { silentEnds: [end("agent:main:tinker:tkb", 2)] });
      assert.ok(running.includes("--- agent:main:tinker:tkb | Tools | busy | last 1 min ago"));
      for (const ledger of [
        {},
        new GatewayError("refused", "unknown method: promptLedger.status"),
      ]) {
        const out = (await sweepWith(world(), ledger)).join("\n");
        assert.match(out, /^--- agent:main:tinker:tka \| Beds \| idle \| last 10 min ago/m);
        assert.doesNotMatch(out, /silent/);
      }
    });
  });

  // 2026-12-06: a ticket whose tab was asleep had answered six hours earlier with three questions for the
  // owner. The sweep read only tickets with an open tab, so the butler's first call did not show them.
  it("also prints a ticket whose tab is asleep, marked asleep", async () => {
    const s = stubs(world(), {
      "sessions.list": sessions(NOW - 600_000),
      "chat.history": (p) =>
        p.sessionKey.endsWith(":asleep")
          ? { messages: [{ role: "assistant", content: "Three yes/no decisions for you." }] }
          : history(p),
    });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.match(
      s.out[1],
      /^--- agent:main:tinker:asleep \| .* \| idle \| last 1 min ago \| asleep$/,
    );
    assert.equal(s.out[2], "Three yes/no decisions for you.");
  });

  // 2026-12-06: on a wake the butler holds the waking ticket's answer against the ask. The sweep gave it with
  // its middle cut, so the butler judged a cut answer or paid a `read` on top of every sweep.
  it("prints whole, and marks new, an answer that moved since this root's previous sweep", async () => {
    const env = world();
    // The previous sweep, 45 s ago: the asleep ticket moved after it, the busy one before it.
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 45_000);
    const s = stubs(env, { "sessions.list": sessions(NOW - 600_000), "chat.history": history });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.match(
      s.out[1],
      /^--- agent:main:tinker:asleep \| .* \| idle \| last 1 min ago \| asleep \| new$/,
    );
    assert.match(s.out[2], /^a{700}b{3000}$/);
    assert.equal(s.out[3], "--- agent:main:tinker:tkb | Tools | busy | last 1 min ago");
    assert.match(
      s.out[4],
      /^a{600}\n\[… 1700 characters cut; `read agent:main:tinker:tkb` gives all …\]\nb{1400}$/,
    );
    // The idle ticket did not move since that sweep: one line for it, and the closing count.
    assert.equal(s.out[5], "--- agent:main:tinker:tka | Beds | idle | last 10 min ago | unchanged");
    assert.match(s.out[6], /^1 unchanged since your last sweep \(/);
  });

  it("cuts a new answer too once it is longer than 12,000 characters", async () => {
    const env = world();
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 45_000);
    const s = stubs(env, {
      "sessions.list": sessions(NOW - 600_000),
      "chat.history": (p) =>
        p.sessionKey.endsWith(":asleep")
          ? { messages: [{ role: "assistant", content: "a".repeat(5000) + "b".repeat(9000) }] }
          : history(p),
    });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.match(
      s.out[2],
      /^a{4000}\n\[… 2000 characters cut; `read agent:main:tinker:asleep` gives all …\]\nb{8000}$/,
    );
  });

  it("leaves out a ticket silent for more than 7 days", async () => {
    const s = stubs(world(), {
      "sessions.list": sessions(NOW - 8 * DAY),
      "chat.history": history,
    });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.equal(
      s.out[0],
      "sweep of the area Garden: 2 tickets active in the last 7 days (1 asleep)",
    );
    assert.equal(s.calls.filter((c) => c.method === "chat.history").length, 2);
  });

  // 2026-12-06: every sweep printed every answer again (24 KB for 14 tickets), with the panel last. A caller
  // that cut the output to keep its context small lost the panel and paid a second call for it.
  it("prints one line for an idle ticket that has not moved since the previous sweep, and reads no history for it", async () => {
    const env = world();
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 300_000); // the previous sweep, 5 min ago
    const s = stubs(env, { "sessions.list": sessions(NOW - 600_000), "chat.history": history });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    // The two tickets that moved after that sweep are marked new (the new-answer rule, same day).
    assert.match(
      s.out[1],
      /^--- agent:main:tinker:asleep \| .* \| idle \| last 1 min ago \| asleep \| new$/,
    );
    assert.equal(s.out[3], "--- agent:main:tinker:tkb | Tools | busy | last 1 min ago | new");
    assert.equal(s.out[5], "--- agent:main:tinker:tka | Beds | idle | last 10 min ago | unchanged");
    assert.equal(
      s.out[6],
      "1 unchanged since your last sweep (5 min ago): you read their last answers then; `sweep --all` prints every answer again",
    );
    assert.equal(s.out[7], "Panel: nothing waits");
    assert.equal(s.out.length, 8);
    assert.deepEqual(
      s.calls.filter((c) => c.method === "chat.history").map((c) => c.params.sessionKey),
      [ROOT1, "agent:main:tinker:asleep", "agent:main:tinker:tkb"],
    );
  });

  it("prints a busy ticket's answer even when it has not moved since the previous sweep", async () => {
    const env = world();
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 10_000);
    const s = stubs(env, { "sessions.list": sessions(NOW - 600_000), "chat.history": history });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.match(s.out[1], / \| asleep \| unchanged$/);
    assert.equal(s.out[2], "--- agent:main:tinker:tkb | Tools | busy | last 1 min ago");
    assert.match(s.out[3], /^a{600}\n/);
    assert.match(s.out[4], / \| unchanged$/);
    assert.match(s.out[5], /^2 unchanged since your last sweep \(/);
    assert.deepEqual(
      s.calls.filter((c) => c.method === "chat.history").map((c) => c.params.sessionKey),
      [ROOT1, "agent:main:tinker:tkb"],
    );
  });

  it("prints every answer again with --all", async () => {
    const env = world();
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 10_000);
    const s = stubs(env, { "sessions.list": sessions(NOW - 600_000), "chat.history": history });
    assert.equal(await main(["sweep", "--all"], s.deps), 0);
    dropBoard(s);
    assert.equal(s.out[6], "Which compost do you want?");
    assert.equal(s.out.length, 8);
    assert.ok(!s.out.some((l) => l.includes("unchanged")));
    assert.deepEqual(
      s.calls.filter((c) => c.method === "chat.history").map((c) => c.params.sessionKey),
      [ROOT1, "agent:main:tinker:asleep", "agent:main:tinker:tkb", "agent:main:tinker:tka"],
    );
  });

  // The card repeats the text. With the cut it took the place of the answer's closing lines, where a ticket
  // says what is still open.
  it("leaves the spoken line and the html-render card out of an answer, before the cut", async () => {
    const answer = [
      "**Agent:** *A spoken line.*",
      "",
      "a".repeat(700) + "b".repeat(3000),
      "",
      "Still open: one test.",
      "",
      "```html-render",
      '<div style="padding:8px">Merged, one test open</div>',
      "```",
    ].join("\n");
    const s = stubs(world(), {
      "sessions.list": sessions(NOW - 600_000),
      "chat.history": (p) =>
        p.sessionKey.endsWith(":asleep")
          ? { messages: [{ role: "assistant", content: answer }] }
          : history(p),
    });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.match(
      s.out[2],
      /^a{600}\n\[… \d+ characters cut; `read agent:main:tinker:asleep` gives all …\]\nb+\n\nStill open: one test\.$/,
    );
  });

  it("does not move the mark of the previous sweep when the gateway gives no session list", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    takeSweepMark(pdir, ROOT1, NOW - 300_000);
    const s = stubs(env, {
      "sessions.list": new GatewayError("no-answer", "no gateway handshake"),
    });
    assert.equal(await main(["sweep"], s.deps), 4);
    assert.deepEqual(takeSweepMark(pdir, ROOT1, NOW), { previous: NOW - 300_000 });
  });

  it("exits 4 and sweeps nothing when the gateway gives no session list", async () => {
    const s = stubs(world(), {
      "sessions.list": new GatewayError("no-answer", "no gateway handshake"),
    });
    assert.equal(await main(["sweep"], s.deps), 4);
    assert.equal(s.out.length, 0);
    assert.match(s.err[0], /^no session list from the gateway \(no gateway handshake\)/);
  });

  // 2026-12-23: a gateway that is starting lists the sessions and refuses chat.history. The sweep moved its mark all
  // the same, and the next one called the answers nobody had printed unchanged.
  const refused = new GatewayError("refused", "chat.history unavailable during gateway startup");
  const ASLEEP = "agent:main:tinker:asleep";
  /** One sweep `min` minutes after NOW; the tickets in `unreadable` get no history. -> its output after the board. */
  async function sweepAt(env, min, unreadable = []) {
    const s = stubs(env, {
      "sessions.list": sessions(NOW - 600_000),
      "chat.history": (p) => (unreadable.includes(p.sessionKey) ? refused : history(p)),
    });
    s.deps.now = () => NOW + min * 60_000;
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    return s.out;
  }

  it("reads a ticket again, still as new, when the sweeps before it could not read its history", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    takeSweepMark(pdir, ROOT1, NOW - 300_000);
    for (const min of [0, 1]) {
      const out = await sweepAt(env, min, [ASLEEP]);
      assert.match(out[1], /^--- agent:main:tinker:asleep \| .* \| asleep \| new$/);
      assert.equal(out[2], `(no history: ${refused.message})`);
      takeSweepMark(pdir, "agent:main:tinker:root2", NOW); // another area's sweep changes nothing here
    }
    const out = await sweepAt(env, 2);
    assert.match(out[1], /^--- agent:main:tinker:asleep \| .* \| asleep \| new$/);
    assert.match(out[2], /^a{700}b{3000}$/);
    // Only that ticket kept its older mark: the one read meanwhile is not new again.
    assert.equal(out[3], "--- agent:main:tinker:tkb | Tools | busy | last 3 min ago");
    // Read now, so the next sweep has nothing left to print for it.
    assert.match((await sweepAt(env, 3))[1], / \| asleep \| unchanged$/);
  });

  it("reads a ticket again when the caller's first sweep could not read its history", async () => {
    const env = world();
    await sweepAt(env, 0, [ASLEEP]);
    const out = await sweepAt(env, 1);
    assert.match(out[1], /^--- agent:main:tinker:asleep \| .* \| asleep$/);
    assert.match(out[2], /^a{600}\n\[… 1700 characters cut; /);
  });

  it("marks no ticket when the sweep is stopped before it has printed them all", async () => {
    const env = world();
    takeSweepMark(pendingDirFor(env.TINKER_UI_STATE), ROOT1, NOW - 300_000);
    // A slow gateway: the caller's time runs out while the second ticket's history is on its way.
    await new Promise((stopped) => {
      const s = stubs(env, {
        "sessions.list": sessions(NOW - 600_000),
        "chat.history": (p) => {
          if (!p.sessionKey.endsWith(":tkb")) {
            return history(p);
          }
          stopped();
          return new Promise(() => {});
        },
      });
      void main(["sweep"], s.deps);
    });
    const out = await sweepAt(env, 1);
    assert.match(out[1], /^--- agent:main:tinker:asleep \| .* \| asleep \| new$/);
    assert.equal(out[3], "--- agent:main:tinker:tkb | Tools | busy | last 2 min ago | new");
  });
});

describe("read", () => {
  const history = {
    messages: [
      { role: "user", content: "⟦AGENT:Garden⟧ go" },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        timestamp: NOW - 120_000,
      },
      { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "second answer" }],
        timestamp: NOW - 60_000,
      },
    ],
  };

  it("prints the last n assistant answers of a ticket", async () => {
    const s = stubs(world(), { "chat.history": history });
    assert.equal(await main(["read", "tinker:tka", "2"], s.deps), 0);
    assert.equal(s.calls[0].method, "chat.history");
    assert.equal(s.calls[0].params.sessionKey, "agent:main:tinker:tka");
    assert.deepEqual(s.out, [
      "--- answer 1 of 2 · 2026-12-05 17:58Z",
      "first answer",
      "--- answer 2 of 2 · 2026-12-05 17:59Z",
      "second answer",
    ]);
    const one = stubs(world(), { "chat.history": history });
    assert.equal(await main(["read", "tinker:tka"], one.deps), 0);
    assert.equal(one.out.at(-2), "second answer");
    // 2026-12-24: a final reply split by a late tool call; the reader is told the turn holds more.
    assert.equal(
      one.out.at(-1),
      "(its last turn wrote 1 more text block above this; `read tinker:tka 2` shows them)",
    );
  });

  // 2026-12-06: the butler named a ticket by its tab id alone (the form the notes and the page use) and was
  // refused twice, because a bare id was read as `agent:main:<id>`.
  it("reads a ticket named by its tab id alone, as the root's sibling key", async () => {
    const s = stubs(world(), { "chat.history": history });
    assert.equal(await main(["read", "tka", "2"], s.deps), 0);
    assert.equal(s.calls[0].params.sessionKey, "agent:main:tinker:tka");
    assert.equal(s.out.at(-1), "second answer");
    for (const id of ["oth", "loose", "groot", "root1", "main", "nosuch"]) {
      const no = stubs(world(), { "chat.history": history });
      assert.equal(await main(["read", id], no.deps), 2, id);
      assert.equal(no.calls.length, 0, id);
      assert.match(
        no.err[0],
        new RegExp(`^agent:main:(tinker:)?${id} is not a ticket of the area Garden`),
      );
    }
  });

  it("ticketKeyOf leaves a full key, a ticket and a stranger as given", () => {
    const ctx = loadContext(pathsFrom(world()));
    assert.equal(ticketKeyOf(ctx, "tkb", ROOT1), "agent:main:tinker:tkb");
    assert.equal(ticketKeyOf(ctx, " tka ", ROOT1), "agent:main:tinker:tka");
    for (const k of ["tinker:tka", "agent:main:tinker:tkb", "oth", "agent:main:tinker:oth", ""]) {
      assert.equal(ticketKeyOf(ctx, k, ROOT1), k);
    }
    // The other root's area holds none of these ids.
    assert.equal(ticketKeyOf(ctx, "tkb", GROOT), "tkb");
  });

  it("refuses a chat of another area before any call", async () => {
    for (const key of ["agent:main:tinker:oth", "agent:main:main", "agent:main:tinker:loose"]) {
      const s = stubs(world(), { "chat.history": history });
      assert.equal(await main(["read", key], s.deps), 2);
      assert.equal(s.calls.length, 0);
    }
  });

  // FORK 2026-12-23: a completion wake names the ticket alone. To close its step the butler spent `card list` (no
  // step ids), a refused `card step <card> done` and `card show`: five calls for one move. `read` names it now.
  it("names the ticket's open steps on the board, with their close command, before its answers", async () => {
    const env = world();
    const board = taskCardsDirFor(env.TINKER_UI_STATE);
    const c = addCard(board, "garden", { title: "Shed parts", by: ROOT1 }, NOW - 60_000);
    const mine = { key: "agent:main:tinker:tka", title: "Parts" };
    addStep(
      board,
      "garden",
      c.card.id,
      { label: "Order the parts", ask: "order the parts", ticket: mine },
      NOW,
    );
    addStep(
      board,
      "garden",
      c.card.id,
      {
        label: "Paint the shed",
        ask: "paint the shed",
        ticket: { key: "agent:main:tinker:tkb", title: "Paint" },
      },
      NOW,
    );
    const s = stubs(env, { "chat.history": history });
    assert.equal(await main(["read", "tinker:tka"], s.deps), 0, s.err.join("\n"));
    assert.deepEqual(s.out, [
      `on the board: card ${c.card.id} step s1 going "Order the parts"; close it with: card step ${c.card.id} s1 --done --proof "<check>"`,
      "--- answer 1 of 1 · 2026-12-05 17:59Z",
      "second answer",
      "(its last turn wrote 1 more text block above this; `read tinker:tka 2` shows them)",
    ]);
    // A standing ticket's several steps: one line each, then one shared form, not a command per line.
    const d = addCard(board, "garden", { title: "Shed roof", by: ROOT1 }, NOW);
    addStep(
      board,
      "garden",
      d.card.id,
      { label: "Fix the roof", ask: "fix the roof", ticket: mine },
      NOW,
    );
    const two = stubs(env, { "chat.history": history });
    assert.equal(await main(["read", "tinker:tka"], two.deps), 0, two.err.join("\n"));
    assert.deepEqual(two.out.slice(0, 3), [
      `on the board: card ${c.card.id} step s1 going "Order the parts"`,
      `on the board: card ${d.card.id} step s1 going "Fix the roof"`,
      'close one with: card step <card> <step> --done --proof "<check>"',
    ]);
    // FORK 2026-12-24: a parked step says here too what it waits for.
    const wait = { state: "parked", waitsFor: "a dry day on the roof" };
    setStep(board, "garden", d.card.id, "s1", wait, NOW);
    const parked = stubs(env, { "chat.history": history });
    assert.equal(await main(["read", "tinker:tka"], parked.deps), 0, parked.err.join("\n"));
    assert.deepEqual(parked.out.slice(0, 2), [
      `on the board: card ${c.card.id} step s1 going "Order the parts"`,
      `on the board: card ${d.card.id} step s1 parked "Fix the roof", waits for: a dry day on the roof`,
    ]);
    // Once done, a step leaves the lines: only steps still to move are named.
    setStep(board, "garden", c.card.id, "s1", { state: "done", proof: "parts ordered" }, NOW);
    setStep(board, "garden", d.card.id, "s1", { state: "done", proof: "roof fixed" }, NOW);
    const after = stubs(env, { "chat.history": history });
    assert.equal(await main(["read", "tinker:tka"], after.deps), 0, after.err.join("\n"));
    assert.equal(after.out[0], "--- answer 1 of 1 · 2026-12-05 17:59Z");
  });
});

describe("the wake unit", () => {
  it("runs this repo's wake-on-finish.mjs, watching the ticket and waking the root", async () => {
    assert.ok(fs.existsSync(WAKE_SCRIPT), WAKE_SCRIPT);
    assert.equal(
      path.relative(path.resolve(import.meta.dirname, "..", "..", ".."), WAKE_SCRIPT),
      "skills/conversation-loop/scripts/wake-on-finish.mjs",
    );
    const { unit, ready, log } = wakeUnitOf("tinker:tka");
    assert.equal(unit, "ticket-wake-tka");
    const ran = [];
    const run = (cmd, args) => {
      ran.push([cmd, ...args]);
      if (cmd === "systemd-run") {
        fs.writeFileSync(ready, "1");
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    try {
      const got = await armWake(
        { ticketKey: "tinker:tka", rootKey: "tinker:root1", label: "Beds", env: wakeEnv() },
        { run, sleep: async () => {} },
      );
      assert.deepEqual(got, { ok: true, unit, log });
    } finally {
      fs.rmSync(ready, { force: true });
    }
    assert.deepEqual(ran[0], ["systemctl", "--user", "stop", unit]);
    const sr = ran[1];
    assert.equal(sr[0], "systemd-run");
    assert.ok(sr.includes(`--unit=${unit}`) && sr.includes("--collect") && sr.includes("--brief"));
    assert.equal(sr[sr.indexOf("--watch") + 1], "agent:main:tinker:tka");
    assert.equal(sr[sr.indexOf("--wake") + 1], ROOT1);
    assert.equal(sr[sr.indexOf("--label") + 1], "Beds");
    assert.equal(sr[sr.indexOf(WAKE_SCRIPT) - 1], process.execPath);
    assert.ok(sr.includes(`StandardOutput=append:${log}`));
    // The watcher's exit codes 3, 4 and 5 are ends, not crashes: only a record that is left arms it again (`rearm`).
    assert.ok(!sr.some((a) => a.startsWith("Restart")), sr.join(" "));
  });

  it("reports a unit that systemd would not start", async () => {
    const run = (cmd) =>
      cmd === "systemd-run"
        ? { status: 1, stdout: "", stderr: "Failed to connect to bus" }
        : { status: 0 };
    const got = await armWake(
      { ticketKey: "tinker:tka", rootKey: ROOT1, env: wakeEnv() },
      { run, sleep: async () => {} },
    );
    assert.equal(got.ok, false);
    assert.match(got.why, /Failed to connect to bus/);
  });
});

// ─── need: the decisions on the panel of the area's mega-chat (2026-12-06) ───

const TKA = "agent:main:tinker:tka";
const TKB = "agent:main:tinker:tkb";
const OTH = "agent:main:tinker:oth";
const panelOf = (env, area = "garden") => readArea(pendingDirFor(env.TINKER_UI_STATE), area).items;
const addArgs = (...extra) => [
  "need",
  "add",
  "--title",
  "The parts list",
  "--why",
  "Two suppliers quote for the parts. One is cheaper, the other ships this week.",
  "--option",
  "* Order => Order the parts from the faster supplier now",
  "--option",
  "Wait a week",
  ...extra,
];

describe("need add", () => {
  it("a root files for one of its tickets, with no gateway call", async () => {
    const env = world();
    const s = stubs(env);
    assert.equal(await main(addArgs("--ticket", "tinker:tka"), s.deps), 0, s.err.join("\n"));
    assert.equal(
      s.out[0],
      'filed on the panel of the area Garden: he sees "The parts list" with Order (recommended) · Wait a week',
    );
    const [item] = panelOf(env);
    assert.equal(s.out[1], item.id);
    assert.equal(s.out.length, 2);
    assert.equal(item.ticket, TKA);
    assert.equal(item.by, ROOT1);
    assert.equal(item.area, "garden");
    assert.equal(item.recommended, 0);
    assert.equal(item.before, null);
    assert.deepEqual(item.options, [
      { label: "Order", text: "Order the parts from the faster supplier now" },
      { label: "Wait a week", text: "Wait a week" },
    ]);
    assert.deepEqual(s.calls, []);
  });

  it("FORK 2026-12-14 (Daa live): the ticket's going step waits for the decision on the board", async () => {
    const env = world();
    const dir = taskCardsDirFor(env.TINKER_UI_STATE);
    const c = addCard(dir, "garden", { title: "Shed parts", by: ROOT1 }, NOW - 60_000);
    addStep(
      dir,
      "garden",
      c.card.id,
      {
        label: "Order the parts",
        ask: "order the parts for the shed",
        ticket: { key: TKA, title: "Parts" },
      },
      NOW - 60_000,
    );
    let s = stubs(env);
    assert.equal(await main(addArgs("--ticket", "tinker:tka"), s.deps), 0, s.err.join("\n"));
    const [item] = panelOf(env);
    assert.equal(s.out[1], `on the board: card ${c.card.id} step s1 now waits for it`);
    assert.equal(s.out.at(-1), item.id);
    const st = readBoard(dir, "garden").cards[0].steps[0];
    assert.equal(st.state, "needs-you");
    assert.equal(st.need, item.id);
    // Filed again (same title, same id): the same step, nothing new.
    s = stubs(env);
    assert.equal(await main(addArgs("--ticket", "tinker:tka"), s.deps), 0, s.err.join("\n"));
    assert.equal(s.out[1], `on the board: card ${c.card.id} step s1 already waits for it`);
    assert.equal(s.out.at(-1), item.id);
  });

  it("a root must name the ticket, and only one of its own area", async () => {
    const env = world();
    let s = stubs(env);
    assert.equal(await main(addArgs(), s.deps), 1);
    assert.match(s.err[0], /a root files for one of its tickets: pass --ticket <key>/);
    s = stubs(env);
    assert.equal(await main(addArgs("--ticket", OTH), s.deps), 2);
    assert.match(s.err[0], /^agent:main:tinker:oth is not a ticket of the area Garden/);
    assert.deepEqual(panelOf(env), []);
    assert.deepEqual(panelOf(env, "garage"), []);
  });

  it("a root may name the ticket by its tab id alone", async () => {
    const env = world();
    const s = stubs(env);
    assert.equal(await main(addArgs("--ticket", "tka"), s.deps), 0);
    assert.equal(panelOf(env)[0].ticket, "agent:main:tinker:tka");
  });

  it("a ticket files for itself, and a second filing of the same title replaces the first", async () => {
    const env = world({ caller: TKA });
    let s = stubs(env);
    assert.equal(await main(addArgs(), s.deps), 0, s.err.join("\n"));
    const id = s.out[1];
    s = stubs(env);
    assert.equal(
      await main(
        [
          "need",
          "add",
          "--title",
          "the parts LIST",
          "--why",
          "Still open.",
          "--option",
          "Yes",
          "--option",
          "No",
          "--ticket",
          "tinker:tka",
        ],
        s.deps,
      ),
      0,
    );
    assert.match(
      s.out[0],
      /^replaced on the panel of the area Garden: he sees "the parts LIST" with Yes · No$/,
    );
    assert.equal(s.out[1], id);
    const items = panelOf(env);
    assert.equal(items.length, 1);
    assert.equal(items[0].by, TKA);
    assert.equal(items[0].ticket, TKA);
    assert.equal(items[0].recommended, null);
  });

  it("a ticket cannot file for another chat", async () => {
    const env = world({ caller: TKA });
    const s = stubs(env);
    assert.equal(await main(addArgs("--ticket", TKB), s.deps), 2);
    assert.match(s.err[0], /^a ticket files only for itself/);
    assert.deepEqual(panelOf(env), []);
  });

  it("a ticket of the other area files in its own area; a chat of no area's root is refused", async () => {
    const env = world({ caller: OTH });
    let s = stubs(env);
    assert.equal(await main(addArgs(), s.deps), 0, s.err.join("\n"));
    assert.equal(panelOf(env, "garage").length, 1);
    assert.equal(panelOf(env, "garden").length, 0);
    for (const caller of ["agent:main:tinker:loose", "agent:main:main", ""]) {
      s = stubs(world({ caller }));
      assert.equal(await main(addArgs(), s.deps), 2, caller);
      assert.match(s.err[0], /^not a root or a ticket: /);
    }
  });

  it("refuses a command-shaped option, saying which one and why, and files nothing", async () => {
    const env = world();
    const s = stubs(env);
    const args = [
      "need",
      "add",
      "--title",
      "Tidy up",
      "--why",
      "The chat is long.",
      "--option",
      "Keep it",
      "--option",
      "Clear it => /clear",
      "--ticket",
      TKA,
    ];
    assert.equal(await main(args, s.deps), 1);
    assert.match(s.err[0], /^nothing was filed: option 2: its text "\/clear" is a command/);
    assert.equal(
      fs.existsSync(path.join(pendingDirFor(env.TINKER_UI_STATE), "garden.json")),
      false,
    );
  });

  it("reads --before as local wall time and refuses a past or unreadable one", async () => {
    const env = world();
    let s = stubs(env);
    assert.equal(await main(addArgs("--ticket", TKA, "--before", "2026-12-09 15:00"), s.deps), 0);
    assert.equal(panelOf(env)[0].before, new Date(2026, 11, 9, 15, 0).toISOString());
    for (const [when, why] of [
      ["2026-12-01 10:00", /is in the past/],
      ["tomorrow", /is not a local time like 2026-12-09 15:00/],
      ["2026-02-31 10:00", /is not a local time/],
    ]) {
      s = stubs(env);
      assert.equal(await main(addArgs("--ticket", TKB, "--before", when), s.deps), 1, when);
      assert.match(s.err[0], why);
    }
    assert.equal(panelOf(env).length, 1);
  });

  it("takes the item from a JSON file", async () => {
    const env = world();
    const file = path.join(dir, "item.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        title: "Paint colour",
        why: "The shed needs paint before the rain.",
        ticket: "tinker:tkb",
        options: ["Green", "* Brown => Paint it brown like the fence"],
      }),
    );
    let s = stubs(env);
    assert.equal(await main(["need", "add", file], s.deps), 0, s.err.join("\n"));
    const [item] = panelOf(env);
    assert.equal(item.ticket, TKB);
    assert.equal(item.recommended, 1);
    fs.writeFileSync(file, JSON.stringify({ title: "x", why: "y", options: [1, 2] }));
    s = stubs(env);
    assert.equal(await main(["need", "add", file], s.deps), 1);
    assert.match(s.err[0], /must hold \{title, why, ticket\?, before\?, again\?, options/);
    s = stubs(env);
    assert.equal(await main(["need", "add", path.join(dir, "none.json")], s.deps), 1);
    assert.match(s.err[0], /cannot read the item file .*ENOENT/);
  });

  it("exits 1 on bad usage", async () => {
    for (const argv of [
      ["need"],
      ["need", "nope"],
      ["need", "add", "a.json", "--title", "x"],
      ["need", "list", "extra"],
      ["need", "list", "--title", "x"],
      ["need", "drop"],
      ["need", "drop", "n-1", "--all"],
      ["need", "add", "--title"],
      ["list", "--title", "x"],
      ["sweep", "--title", "x"],
      ["list", "--all"],
    ]) {
      const s = stubs(world());
      assert.equal(await main(argv, s.deps), 1, argv.join(" "));
      assert.match(s.err[0], /^usage: /);
    }
  });
});

describe("the stuck guard's suggested commands", () => {
  // FORK 2026-12-14: the guard told every ticket `card step <card> <s> --claimed --proof "…"`, which this CLI refuses
  // with its usage line (`--proof` goes with `--done` only), so a finished ticket could not follow its own wake.
  it("passes the CLI's own usage check", async () => {
    const lines = nudgeMessage([{ card: "t-a", step: "s1", label: "do s1" }], "/x/t.mjs").split(
      "\n",
    );
    const cmds = lines
      .map((l) => /`node \S+ (card step [^`]*)`|`… (--parked[^`]*)`/.exec(l))
      .filter(Boolean);
    assert.equal(cmds.length, 2);
    for (const m of cmds) {
      const text = m[1] ?? `card step <card> <s> ${m[2]}`;
      const argv = [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((x) => x[1] ?? x[2]);
      const filled = argv.map((a) => (a === "<card>" ? "t-a" : a === "<s>" ? "s1" : a));
      const s = stubs(world());
      await main(filled, s.deps);
      assert.doesNotMatch(String(s.err[0] ?? ""), /^usage: /, filled.join(" "));
    }
  });
});

describe("need list and need drop", () => {
  /** root1's area with two items for tka (one answered) and one for tkb; garage with one item for oth. */
  function filed() {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    const base = {
      why: "A reason in plain words.",
      options: [
        { label: "Yes", text: "Yes, go ahead" },
        { label: "No", text: "No, leave it" },
      ],
      recommended: null,
      by: ROOT1,
    };
    const a = addItem(
      pdir,
      { ...base, area: "garden", ticket: TKA, title: "Beds first" },
      NOW - 3 * 3600_000,
    );
    const b = addItem(
      pdir,
      { ...base, area: "garden", ticket: TKB, title: "Tool shed", before: "2026-12-07T09:00:00Z" },
      NOW - 600_000,
    );
    const c = addItem(
      pdir,
      { ...base, area: "garden", ticket: TKA, title: "Old one" },
      NOW - 5 * 3600_000,
    );
    answerItem(pdir, "garden", c.item.id, 1, NOW - 2 * 3600_000);
    const g = addItem(
      pdir,
      { ...base, area: "garage", ticket: OTH, title: "Engine oil", by: GROOT },
      NOW,
    );
    return { env, a: a.item, b: b.item, c: c.item, g: g.item };
  }

  it("a root lists its whole area's open items, a deadline first", async () => {
    const { env, a, b } = filed();
    const s = stubs(env);
    assert.equal(await main(["need", "list"], s.deps), 0);
    assert.deepEqual(s.out, [
      "panel of the area Garden: 2 waiting",
      `${b.id} | Tools | Tool shed | 10 min ago | before ${(() => {
        const t = new Date("2026-12-07T09:00:00Z");
        const p = (x) => String(x).padStart(2, "0");
        return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
      })()}`,
      `${a.id} | Beds | Beds first | 3 h ago`,
    ]);
  });

  it("--all adds the answered line: which option, its text, when; a ticket sees only its own", async () => {
    const { env, a, c } = filed();
    let s = stubs(env);
    assert.equal(await main(["need", "list", "--all"], s.deps), 0);
    assert.equal(s.out[3], "answered, dropped or dismissed in the last 14 days: 1");
    assert.equal(
      s.out[4],
      `${c.id} | Beds | Old one | answered with option 2, No: "No, leave it" 2 h ago`,
    );
    s = stubs({ ...env, TC_SESSION_KEY: TKA });
    assert.equal(await main(["need", "list", "--all", "--json"], s.deps), 0);
    const got = JSON.parse(s.out.join("\n"));
    assert.equal(got.area, "garden");
    assert.equal(got.scope, TKA);
    assert.deepEqual(
      got.open.map((i) => i.id),
      [a.id],
    );
    assert.deepEqual(
      got.closed.map((i) => i.id),
      [c.id],
    );
  });

  it("drops an item with who and why; twice is a no-op, exit 0; an unknown id is exit 1", async () => {
    const { env, b } = filed();
    let s = stubs(env);
    assert.equal(await main(["need", "drop", b.id, "--why", "settled in the chat"], s.deps), 0);
    assert.equal(s.out[0], `dropped ${b.id}: "Tool shed" left the panel`);
    const item = panelOf(env).find((i) => i.id === b.id);
    assert.equal(item.state, "dropped");
    assert.equal(item.dropped.by, ROOT1);
    assert.equal(item.dropped.why, "settled in the chat");
    s = stubs(env);
    assert.equal(await main(["need", "drop", b.id], s.deps), 0);
    assert.deepEqual(s.err, []);
    assert.match(s.out[0], /was off the panel already: dropped /);
    assert.equal(panelOf(env).find((i) => i.id === b.id).dropped.why, "settled in the chat");
    s = stubs(env);
    assert.equal(await main(["need", "drop", "n-nothere"], s.deps), 1);
    assert.match(s.err[0], /^no item n-nothere on the panel of the area Garden/);
  });

  it("a drop after his tap changes nothing, exits 0 and shows his answer", async () => {
    const { env, c } = filed();
    const before = panelOf(env).find((i) => i.id === c.id);
    assert.equal(before.state, "answered");
    const s = stubs(env);
    assert.equal(await main(["need", "drop", c.id, "--why", "he wrote it"], s.deps), 0);
    assert.deepEqual(s.err, []);
    assert.match(s.out[0], /was off the panel already: answered with option \d, /);
    assert.deepEqual(
      panelOf(env).find((i) => i.id === c.id),
      before,
    );
  });

  it("refuses another area's item and, for a ticket, another ticket's item (exit 2)", async () => {
    const { env, a, b, g } = filed();
    let s = stubs(env);
    assert.equal(await main(["need", "drop", g.id], s.deps), 2);
    assert.match(s.err[0], /is not on the panel of the area Garden: it belongs to another area/);
    s = stubs({ ...env, TC_SESSION_KEY: TKA });
    assert.equal(await main(["need", "drop", b.id], s.deps), 2);
    assert.match(s.err[0], /was filed for another ticket of the area Garden/);
    s = stubs({ ...env, TC_SESSION_KEY: TKA });
    assert.equal(await main(["need", "drop", a.id], s.deps), 0);
    assert.equal(panelOf(env, "garage")[0].state, "open");
  });
});

describe("the sweep's panel section", () => {
  const sessions = {
    sessions: [{ key: "agent:main:tinker:tka", updatedAt: NOW - 60_000, run: { live: false } }],
  };
  const history = () => ({ messages: [{ role: "assistant", content: "Beds dug." }] });
  const base = {
    why: "A reason in plain words.",
    options: [
      { label: "Yes", text: "Yes, go ahead" },
      { label: "No", text: "No, leave it" },
    ],
    recommended: 0,
    area: "garden",
    by: ROOT1,
  };

  it("lists what waits, then the answers since the previous sweep; the first sweep looks back 24 h", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    const open = addItem(pdir, { ...base, ticket: TKA, title: "Beds first" }, NOW - 3600_000).item;
    const recent = addItem(
      pdir,
      { ...base, ticket: TKB, title: "Tool shed" },
      NOW - 5 * 3600_000,
    ).item;
    answerItem(pdir, "garden", recent.id, 1, NOW - 2 * 3600_000);
    const old = addItem(
      pdir,
      { ...base, ticket: TKB, title: "Last week" },
      NOW - 3 * 86_400_000,
    ).item;
    answerItem(pdir, "garden", old.id, 0, NOW - 2 * 86_400_000);

    let s = stubs(env, { "sessions.list": sessions, "chat.history": history });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(3), [
      "Panel: 1 waiting",
      `- ${open.id} | Beds | Beds first | 1 h ago`,
      "Answered since your last sweep:",
      "- Tool shed → No (2 h ago)",
    ]);

    // second sweep ten minutes later: nothing answered meanwhile, so no second heading
    s = stubs(env, { "sessions.list": sessions, "chat.history": history });
    s.deps.now = () => NOW + 600_000;
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(3), [
      "Panel: 1 waiting",
      `- ${open.id} | Beds | Beds first | 1 h ago`,
    ]);

    // he answers on the page; the third sweep shows that answer only, and the panel is empty
    answerItem(pdir, "garden", open.id, 0, NOW + 700_000);
    s = stubs(env, { "sessions.list": sessions, "chat.history": history });
    s.deps.now = () => NOW + 900_000;
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(3), [
      "Panel: nothing waits",
      "Answered since your last sweep:",
      "- Beds first → Yes (3 min ago)",
    ]);
  });

  it("reports a Discuss reply in both views without inventing a selected option", async () => {
    const env = world();
    const dir = pendingDirFor(env.TINKER_UI_STATE);
    const item = addItem(dir, { ...base, ticket: TKA, title: "Plant bulbs" }, NOW - 120_000).item;
    assert.equal(answerItem(dir, "garden", item.id, "discuss", NOW - 60_000).ok, true);

    const sweep = stubs(env, { "sessions.list": sessions, "chat.history": history });
    assert.equal(await main(["sweep"], sweep.deps), 0);
    const list = stubs(env);
    assert.equal(await main(["need", "list", "--all"], list.deps), 0);
    assert.deepEqual(
      [sweep.out.at(-1), list.out.at(-1)],
      [
        "- Plant bulbs → Discuss in the mega-chat, no option selected (1 min ago)",
        `${item.id} | Beds | Plant bulbs | answered via Discuss in the mega-chat, no option selected 1 min ago`,
      ],
    );
  });

  it("keeps each root's own mark", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    let s = stubs(env, { "sessions.list": sessions, "chat.history": history });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    const marks = JSON.parse(fs.readFileSync(path.join(pdir, "_sweeps.json"), "utf8"));
    assert.deepEqual(marks, { v: 1, roots: { [ROOT1]: new Date(NOW).toISOString() } });
    s = stubs(
      { ...env, TC_SESSION_KEY: GROOT },
      { "sessions.list": sessions, "chat.history": history },
    );
    s.deps.now = () => NOW + 1000;
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(path.join(pdir, "_sweeps.json"), "utf8")).roots),
      [ROOT1, GROOT],
    );
  });
});

// ─── report acts, round 2 (2026-12-06): the task line, the butler's report command, the sweep's new section ───

const hm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

describe("the task line", () => {
  it("askLineOf takes the first quoted passage of 12 characters or more, its first sentence", () => {
    const cases = [
      [
        'He wrote: "Order the parts for the second batch. Then tell me."',
        "Order the parts for the second batch.",
      ],
      [
        "He asked “can the beds wait until spring? I doubt it” and left.",
        "can the beds wait until spring?",
      ],
      ['Short "yes" first, then "Fix the gate latch\nand oil it" later.', "Fix the gate latch"],
      ['"Is v2.1 out yet or not"', "Is v2.1 out yet or not"],
      ["No quotes here at all.", ""],
      ['Only "too short" ones.', ""],
      ['"⟦AGENT:x⟧ sort   the\tinbox please"', "AGENT:x sort the inbox please"],
      ['"/reset the whole chat now"', ""],
    ];
    for (const [text, want] of cases) {
      assert.equal(askLineOf(text), want, text);
    }
    const long = askLineOf(`"${"word ".repeat(40)}"`);
    assert.ok(long.length <= 140 && long.endsWith("word"), long);
  });

  it("taskLineOf keeps one line of 140 characters at most, cut at a word end, without ⟦ ⟧", () => {
    assert.equal(taskLineOf("  sort\n the ⟦inbox⟧  "), "sort the inbox");
    assert.equal(taskLineOf(`${"a".repeat(130)} bbbbbbbbbbbbbbb`), "a".repeat(130));
    assert.equal(taskLineOf("allow JEV-12 now"), "");
  });

  const msgWith = (text) => {
    const f = path.join(dir, "ask.md");
    fs.writeFileSync(f, text);
    return f;
  };

  it("send --ask gives the wake its task line, and says so", async () => {
    const s = stubs(world(), { "sessions.send": { runId: "r1" } });
    const code = await main(
      [
        "send",
        "tinker:tka",
        msgWith("Check the soil."),
        "--ask",
        "Is the soil\nready for the beds?",
      ],
      s.deps,
    );
    assert.equal(code, 0);
    assert.deepEqual(s.arms, [
      {
        ticketKey: "tinker:tka",
        rootKey: ROOT1,
        label: "Beds",
        task: "Is the soil ready for the beds?",
      },
    ]);
    assert.match(s.out[1], /wakes this chat with the task line "Is the soil ready for the beds\?"/);
  });

  it("send with no --ask takes the line from the brief's first quoted passage; none gives no task", async () => {
    let s = stubs(world(), { "sessions.send": { runId: "r1" } });
    await main(
      ["send", "tinker:tka", msgWith('He asked: "dig the north beds first. Today."')],
      s.deps,
    );
    assert.equal(s.arms[0].task, "dig the north beds first.");
    s = stubs(world(), { "sessions.send": { runId: "r1" } });
    await main(["send", "tinker:tka", msgWith("Dig the beds.")], s.deps);
    assert.equal("task" in s.arms[0], false);
    assert.doesNotMatch(s.out[1], /task line/);
    // an --ask that reads as a command gives no task line, and does not fall back to the brief
    s = stubs(world(), { "sessions.send": { runId: "r1" } });
    await main(
      ["send", "tinker:tka", msgWith('"dig the north beds first"'), "--ask", "/reset"],
      s.deps,
    );
    assert.equal("task" in s.arms[0], false);
  });

  it("--ask belongs to send only", async () => {
    for (const argv of [
      ["list", "--ask", "x"],
      ["sweep", "--ask", "x"],
      ["need", "list", "--ask", "x"],
      ["report", "list", "--ask", "x"],
      ["send", "tinker:tka", "f", "--ask"],
    ]) {
      const s = stubs(world());
      assert.equal(await main(argv, s.deps), 1, argv.join(" "));
      assert.match(s.err[0], /^usage:/);
    }
  });

  // FORK 2026-12-06 (report open, contract C7): every wake names its ticket; the task line comes after.
  it("armWake always passes a message: the wake line, ⟦FROM⟧ with the canonical key, then ⟦TASK⟧; each $ doubled", async () => {
    const ran = [];
    const warned = [];
    const arm = async (ticketKey, task) => {
      const { ready } = wakeUnitOf(ticketKey);
      const run = (cmd, args) => {
        ran.push([cmd, ...args]);
        if (cmd === "systemd-run") {
          fs.writeFileSync(ready, "1");
        }
        return { status: 0 };
      };
      ran.length = 0;
      try {
        const got = await armWake(
          { ticketKey, rootKey: ROOT1, label: "Beds", task, env: wakeEnv() },
          { run, sleep: async () => {}, warn: (line) => warned.push(line) },
        );
        assert.equal(got.ok, true);
      } finally {
        fs.rmSync(ready, { force: true });
      }
      const sr = ran.find((r) => r[0] === "systemd-run");
      assert.equal(sr.filter((x) => x === "--message").length, 1);
      return sr[sr.indexOf("--message") + 1];
    };
    assert.equal(FROM_MARK, "⟦FROM⟧");
    assert.equal(TASK_MARK, "⟦TASK⟧");
    assert.equal(
      await arm("tinker:tka", "Spend $20 on ${HOME} seeds"),
      "turn finished, continue\n⟦FROM⟧ agent:main:tinker:tka\n⟦TASK⟧ Spend $$20 on $${HOME} seeds",
    );
    assert.equal(
      await arm("agent:main:tinker:tka"),
      "turn finished, continue\n⟦FROM⟧ agent:main:tinker:tka",
      "no task: the wake line and the ticket line",
    );
    assert.deepEqual(warned, []);
    // a key the page could not open: the line is left out, the wake still goes, one line on stderr
    assert.equal(
      await arm("tinker:odd key", "Dig the north beds"),
      "turn finished, continue\n⟦TASK⟧ Dig the north beds",
    );
    assert.equal(await arm("tinker:odd key"), "turn finished, continue");
    assert.equal(warned.length, 2);
    assert.match(
      warned[0],
      /^the wake of "agent:main:tinker:odd key" goes without its ⟦FROM⟧ line/,
    );
    assert.deepEqual(wakeMessageOf(`tinker:${"a".repeat(200)}`, ""), {
      message: "turn finished, continue",
      fromOk: false,
    });
  });
});

describe("report", () => {
  const T = NOW - 3 * 3600_000;
  let k = 0;
  const at = () => T + k++ * 60_000;
  const u = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: at() });
  const a = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: at() });
  const rows = () => {
    k = 0;
    return [
      u("Plan the week"),
      a("Here is the week."),
      u(
        "⟦AGENT:Beds⟧ turn finished, continue\n⟦FROM⟧ agent:main:tinker:tka\n⟦TASK⟧ Dig the north beds",
      ),
      a("The north beds are dug.\n\n```points\nNorth beds dug\n```"),
      u("⟦AGENT:Tools⟧ turn finished, continue"),
      a("The shed is sorted: rakes left, spades right."),
      u("[System] The gateway restarted and interrupted a turn"),
      a("Nothing was lost in the restart."),
      u("⟦AGENT:Beds⟧ turn finished, continue\n⟦TASK⟧ Water the beds"),
      a("Watering now"), // the caller's own turn, still being written
    ];
  };
  const history = { "chat.history": () => ({ messages: rows() }) };
  const keys = () =>
    reportsOf(rows(), { tailInFlight: true })
      .map((r) => r.key)
      .filter(Boolean);
  const marksDir = (env) => pendingDirFor(env.TINKER_UI_STATE);

  // FORK 2026-12-13 (response receipts): each report says whether HE has seen it, from the file, no wake.
  it("list --json: receipt unseen, glimpsed or read, his acts only; a butler fold stays unseen", async () => {
    const env = world();
    const [kWeek, kBeds, kTools, kSys] = keys();
    const pdir = marksDir(env);
    setReceipt(pdir, "tinker:root1", kWeek, "glimpsed", NOW - 900_000);
    setReceipt(pdir, ROOT1, kTools, "read", NOW - 600_000);
    setReceipt(pdir, "tinker:root1", kTools, "glimpsed", NOW - 500_000); // the other key form: read still wins
    setRead(pdir, ROOT1, kSys, true, NOW - 300_000, { by: "butler", why: "obsolete" });
    setReceipt(pdir, "agent:main:tinker:tka", kBeds, "read", NOW); // another chat's receipt: not this one
    // an owner's Dismiss from before receipts (a fold mark, no receipt) reads as his reading
    setRead(pdir, ROOT1, kBeds, true, NOW - 100_000, { title: "Beds" });
    const s = stubs(env, history);
    assert.equal(await main(["report", "list", "--all", "--json"], s.deps), 0);
    assert.deepEqual(
      JSON.parse(s.out.join("\n")).reports.map((r) => [r.key, r.state, r.receipt]),
      [
        [kWeek, "open", "glimpsed"],
        [kBeds, "dismissed", "read"],
        [kTools, "open", "read"],
        [kSys, "collapsed", "unseen"],
      ],
    );
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["chat.history"],
      "no wake, no event",
    );
  });

  it("list: the open reports, oldest first, then the count of the folded; --all every one", async () => {
    const env = world();
    const [kWeek, kBeds, kTools, kSys] = keys();
    // 2026-12-11: the answer to his own prompt is listed too; the report still being written is not
    assert.equal(keys().length, 4, "the report still being written is not listed");
    const pdir = marksDir(env);
    // the page may name the chat in its short form; the tool reads both
    setRead(pdir, "tinker:root1", kTools, true, NOW - 600_000, {
      title: "Tools",
      task: "The shed",
    });
    setRead(pdir, ROOT1, kSys, true, NOW - 300_000, { by: "butler", why: "obsolete" });
    setRead(pdir, "agent:main:tinker:tka", kBeds, true, NOW, {}); // another chat's mark: not this one
    let s = stubs(env, history);
    assert.equal(await main(["report", "list"], s.deps), 0);
    assert.deepEqual(s.calls, [
      { method: "chat.history", params: { sessionKey: ROOT1, limit: 200 } },
    ]);
    const t = rows();
    assert.deepEqual(s.out, [
      `${kWeek}  ${hm(t[1].timestamp)}  He asked: Plan the week · Here is the week.  —  open`,
      `${kBeds}  ${hm(t[3].timestamp)}  Beds · Dig the north beds  —  open`,
      "2 open; 2 folded (report list --all shows them)",
    ]);
    s = stubs(env, history);
    assert.equal(await main(["report", "list", "--all"], s.deps), 0);
    assert.deepEqual(s.out, [
      `${kWeek}  ${hm(t[1].timestamp)}  He asked: Plan the week · Here is the week.  —  open`,
      `${kBeds}  ${hm(t[3].timestamp)}  Beds · Dig the north beds  —  open`,
      `${kTools}  ${hm(t[5].timestamp)}  Tools · The shed is sorted: rakes left, spades right.  —  dismissed by him ${hm(NOW - 600_000)}`,
      `${kSys}  ${hm(t[7].timestamp)}  System · Nothing was lost in the restart.  —  collapsed by you (obsolete) ${hm(NOW - 300_000)}`,
    ]);
    s = stubs(env, history);
    assert.equal(await main(["report", "list", "--json"], s.deps), 0);
    const j = JSON.parse(s.out.join("\n"));
    assert.equal(j.chat, ROOT1);
    assert.deepEqual(
      j.reports.map((r) => [r.key, r.state, r.title]),
      [
        [kWeek, "open", "Here is the week."],
        [kBeds, "open", "North beds dug"],
      ],
    );
    assert.equal(j.folded, 2);
    // C7: `from` is the ticket's key on the wake, or null; `label` is who opened the report
    s = stubs(env, history);
    assert.equal(await main(["report", "list", "--all", "--json"], s.deps), 0);
    assert.deepEqual(
      JSON.parse(s.out.join("\n")).reports.map((r) => [r.key, r.from, r.label, r.task]),
      [
        [kWeek, null, "He asked: Plan the week", ""],
        [kBeds, "agent:main:tinker:tka", "Beds", "Dig the north beds"],
        [kTools, null, "Tools", ""],
        [kSys, null, "System", ""],
      ],
    );
  });

  it("collapse: a butler's mark with the report's name and task; refuses an unknown key and folds nothing", async () => {
    const env = world();
    const [kWeek, kBeds, kTools, kSys] = keys();
    let s = stubs(env, history);
    assert.equal(
      await main(["report", "collapse", kBeds, "rp:nope.1.1", "--why", "answered"], s.deps),
      1,
    );
    assert.match(s.err[0], /^no report rp:nope\.1\.1 in this chat .*; nothing was folded$/);
    assert.deepEqual(readMarkInfo(marksDir(env)), {});

    s = stubs(env, history);
    assert.equal(
      await main(
        [
          "report",
          "collapse",
          kBeds,
          kTools,
          "--why",
          "answered",
          "--note",
          "he chose on the panel",
        ],
        s.deps,
      ),
      0,
    );
    assert.deepEqual(s.out, [
      `collapsed ${kBeds}: Beds · Dig the north beds (answered); he opens it with a tap`,
      `collapsed ${kTools}: Tools · The shed is sorted: rakes left, spades right. (answered); he opens it with a tap`,
    ]);
    assert.deepEqual(readMarkInfo(marksDir(env))[ROOT1][kBeds], {
      at: NOW,
      by: "butler",
      why: "answered",
      note: "he chose on the panel",
      title: "Beds",
      task: "Dig the north beds",
    });
    // one he dismissed is left as he set it
    setRead(marksDir(env), ROOT1, kSys, true, NOW - 60_000, { title: "System" });
    s = stubs(env, history);
    assert.equal(await main(["report", "collapse", kSys, "--why", "obsolete"], s.deps), 0);
    assert.deepEqual(s.out, [`${kSys} is already folded: dismissed by him ${hm(NOW - 60_000)}`]);
    assert.equal(readMarkInfo(marksDir(env))[ROOT1][kSys].by, "owner");
    // 2026-12-11: an obsolete answer to his own prompt folds the same way, named by his words
    s = stubs(env, history);
    assert.equal(await main(["report", "collapse", kWeek, "--why", "overtaken"], s.deps), 0);
    assert.deepEqual(s.out, [
      `collapsed ${kWeek}: He asked: Plan the week · Here is the week. (overtaken); he opens it with a tap`,
    ]);
    assert.deepEqual(readMarkInfo(marksDir(env))[ROOT1][kWeek], {
      at: NOW,
      by: "butler",
      why: "overtaken",
      title: "He asked: Plan the week",
      task: "Here is the week.",
    });
  });

  it("collapse checks its reason; the gateway's silence is exit 4 and folds nothing", async () => {
    const env = world();
    const [kBeds] = keys();
    let s = stubs(env, history);
    assert.equal(await main(["report", "collapse", kBeds, "--why", "done"], s.deps), 1);
    assert.match(s.err[0], /^--why must be one of obsolete, answered, overtaken/);
    assert.equal(s.calls.length, 0);
    s = stubs(env, { "chat.history": new GatewayError("no-answer", "no gateway handshake") });
    assert.equal(await main(["report", "collapse", kBeds, "--why", "obsolete"], s.deps), 4);
    assert.match(s.err[0], /no gateway handshake; nothing was folded$/);
    s = stubs(env, { "chat.history": new GatewayError("no-answer", "no gateway handshake") });
    assert.equal(await main(["report", "list"], s.deps), 4);
    assert.deepEqual(readMarkInfo(marksDir(env)), {});
  });

  it("open removes the mark, whoever set it, in every form of the chat's key", async () => {
    const env = world();
    const pdir = marksDir(env);
    setRead(pdir, "tinker:root1", "rp:a.b.c", true, NOW, {});
    setRead(pdir, ROOT1, "rp:a.b.c", true, NOW, { by: "butler", why: "overtaken" });
    setRead(pdir, ROOT1, "rp:d.e.f", true, NOW, {});
    let s = stubs(env);
    assert.equal(await main(["report", "open", "rp:a.b.c", "rp:x.y.z"], s.deps), 1);
    assert.match(s.err[0], /^rp:x\.y\.z is not folded in this chat; nothing was opened$/);
    s = stubs(env);
    assert.equal(await main(["report", "open", "rp:a.b.c"], s.deps), 0);
    assert.deepEqual(s.out, ["opened rp:a.b.c: he sees it whole again"]);
    assert.deepEqual(readMarks(pdir), { [ROOT1]: ["rp:d.e.f"] });
    assert.equal(s.calls.length, 0, "open needs no gateway");
  });

  it("checks its arguments like need, and serves the root only", async () => {
    for (const argv of [
      ["report"],
      ["report", "fold", "k"],
      ["report", "list", "k"],
      ["report", "list", "--why", "obsolete"],
      ["report", "collapse", "k"],
      ["report", "collapse", "--why", "obsolete"],
      ["report", "open"],
      ["report", "open", "k", "--note", "x"],
      ["report", "collapse", "k", "--why", "obsolete", "--json"],
      ["report", "list", "--no-wake"],
      ["list", "--note", "x"],
    ]) {
      const s = stubs(world());
      assert.equal(await main(argv, s.deps), 1, argv.join(" "));
      assert.match(s.err[0], /^usage:/);
    }
    const s = stubs(world({ caller: "agent:main:tinker:tka" }), history);
    assert.equal(await main(["report", "list"], s.deps), 2);
    assert.match(s.err[0], /^not a root: agent:main:tinker:tka is not the root chat of any area/);
    assert.equal(s.calls.length, 0);
  });

  it("says so when the chat holds no report yet", async () => {
    const s = stubs(world(), { "chat.history": { messages: [] } });
    assert.equal(await main(["report", "list"], s.deps), 0);
    assert.deepEqual(s.out, ["no reports in this chat yet"]);
  });
});

describe("the sweep's dismissed section", () => {
  const sessions = { sessions: [] };
  it("lists his dismissals in this chat since the previous sweep, and nothing when there are none", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    takeSweepMark(pdir, ROOT1, NOW - 3600_000); // the previous sweep, an hour ago
    setRead(pdir, ROOT1, "rp:before.1.1", true, NOW - 2 * 3600_000, { title: "Old" });
    setRead(pdir, "tinker:root1", "rp:a.1.1", true, NOW - 600_000, {
      title: "Beds",
      task: "Dig the north beds",
    });
    setRead(pdir, ROOT1, "rp:b.1.1", true, NOW - 300_000, {});
    setRead(pdir, ROOT1, "rp:c.1.1", true, NOW - 200_000, {
      by: "butler",
      why: "obsolete",
      title: "Mine",
    });
    setRead(pdir, GROOT, "rp:d.1.1", true, NOW - 100_000, { title: "Another area" });
    let s = stubs(env, { "sessions.list": sessions });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(1), [
      "Panel: nothing waits",
      "He dismissed since your last sweep (seen: raise again only what blocks work or has a closing time):",
      `  ${hm(NOW - 600_000)}  Beds · Dig the north beds`,
      `  ${hm(NOW - 300_000)}  rp:b.1.1`,
    ]);
    // the next sweep: nothing new, no section
    s = stubs(env, { "sessions.list": sessions });
    s.deps.now = () => NOW + 60_000;
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(1), ["Panel: nothing waits"]);
  });
});

// ─── need dismiss, contract C8 (2026-12-06): a card he dismissed is seen, not answered ───

const localMin = (ms) => {
  const t = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
};

describe("need add after he dismissed the card (C8)", () => {
  /** The parts list filed for tka by root1, then dismissed by him two hours ago. */
  async function dismissedOne() {
    const env = world();
    const s = stubs(env);
    assert.equal(await main(addArgs("--ticket", "tinker:tka"), s.deps), 0, s.err.join("\n"));
    const id = s.out[1];
    dismissItem(pendingDirFor(env.TINKER_UI_STATE), "garden", id, NOW - 2 * 3600_000);
    return { env, id };
  }

  it("refuses the same question, files nothing, and says in plain words what to do instead", async () => {
    const { env, id } = await dismissedOne();
    const before = JSON.stringify(panelOf(env));
    const s = stubs(env);
    assert.equal(await main(addArgs("--ticket", "tinker:tka"), s.deps), 1);
    assert.deepEqual(s.err, [
      `nothing was filed: he dismissed this question on the panel 2 h ago (${localMin(NOW - 2 * 3600_000)}, item ${id}).`,
      "Dismissed is seen, not answered: he read it and chose not to answer it.",
      "Go on with the option it recommended (Order) or your own default, where the work allows; otherwise wait.",
      'File it again only when it blocks work or has a closing time: the same need add with --again "<why it is back>". He sees that line on the card.',
    ]);
    assert.deepEqual(s.out, []);
    assert.equal(JSON.stringify(panelOf(env)), before);
    // a ticket filing for itself gets the same answer
    const t = stubs({ ...env, TC_SESSION_KEY: TKA });
    assert.equal(await main(addArgs(), t.deps), 1);
    assert.match(t.err[0], /^nothing was filed: he dismissed this question on the panel/);
  });

  it("names no option when the card recommended none", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    const args = [
      "need",
      "add",
      "--title",
      "Paint",
      "--why",
      "Which colour.",
      "--option",
      "Green",
      "--option",
      "Brown",
      "--ticket",
      TKB,
    ];
    let s = stubs(env);
    assert.equal(await main(args, s.deps), 0);
    dismissItem(pdir, "garden", s.out[1], NOW - 600_000);
    s = stubs(env);
    assert.equal(await main(args, s.deps), 1);
    assert.equal(s.err[2], "Go on with your own default where the work allows; otherwise wait.");
  });

  it("--again files it again in place, prints the line he sees, and the same id", async () => {
    const { env, id } = await dismissedOne();
    const s = stubs(env);
    assert.equal(
      await main(
        addArgs("--ticket", "tinker:tka", "--again", "The supplier closes its list on Friday."),
        s.deps,
      ),
      0,
      s.err.join("\n"),
    );
    assert.deepEqual(s.out, [
      'filed again on the panel of the area Garden: he sees "The parts list" with Order (recommended) · Wait a week, and why it is back: "The supplier closes its list on Friday."',
      id,
    ]);
    const [item] = panelOf(env);
    assert.equal(item.state, "open");
    assert.equal(item.again, "The supplier closes its list on Friday.");
    assert.equal(item.dismissed, undefined);
  });

  it("refuses an empty or command-shaped --again, and --again on another command is bad usage", async () => {
    const { env } = await dismissedOne();
    for (const again of ["", "   ", "/stop it"]) {
      const s = stubs(env);
      assert.equal(await main(addArgs("--ticket", "tinker:tka", "--again", again), s.deps), 1);
      assert.deepEqual(s.err, [
        "nothing was filed: --again must be one plain line saying why the question is back, not empty and not a command",
      ]);
    }
    assert.equal(panelOf(env)[0].state, "dismissed");
    for (const argv of [
      ["need", "list", "--again", "x"],
      ["need", "drop", "n-x", "--again", "x"],
      ["send", "tinker:tka", "/tmp/x", "--again", "x"],
      ["report", "list", "--again", "x"],
      ["need", "add", "--again"],
    ]) {
      const s = stubs(env);
      assert.equal(await main(argv, s.deps), 1, argv.join(" "));
      assert.match(s.err[0], /^usage:/);
    }
  });

  // 2026-12-16: a butler wrote `send … --step s7 --again "the six areas named"` (the card form takes words) and got the
  // whole usage dump, about 2 KB, with nothing pointing at the one word too many.
  it("send --again with words says in one line where the words go", async () => {
    const { env } = await dismissedOne();
    const s = stubs(env);
    const argv = [
      "send",
      "tinker:tka",
      "/tmp/x",
      "--card",
      "t-x",
      "--step",
      "s1",
      "--again",
      "new words",
    ];
    assert.equal(await main(argv, s.deps), 1);
    assert.deepEqual(s.err, [
      'usage: on send, --again takes no words: put his words in --ask; the extra "new words" was not sent',
    ]);
  });

  it("takes again from the JSON file form", async () => {
    const { env, id } = await dismissedOne();
    const file = path.join(dir, "again.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        title: "The parts list",
        why: "Still two suppliers.",
        ticket: "tinker:tka",
        again: "It now blocks the order.",
        options: ["Yes", "No"],
      }),
    );
    const s = stubs(env);
    assert.equal(await main(["need", "add", file], s.deps), 0, s.err.join("\n"));
    assert.equal(s.out[1], id);
    assert.equal(panelOf(env)[0].again, "It now blocks the order.");
  });

  it("need list shows again on the open line; --all shows a dismissed item; --json carries state, dismissed, again", async () => {
    const { env, id } = await dismissedOne();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    const base = {
      why: "A reason.",
      options: [
        { label: "Yes", text: "Yes, go ahead" },
        { label: "No", text: "No, leave it" },
      ],
      recommended: null,
      area: "garden",
      by: ROOT1,
    };
    const back = addItem(pdir, { ...base, ticket: TKB, title: "Shed roof" }, NOW - 3600_000).item;
    dismissItem(pdir, "garden", back.id, NOW - 1800_000);
    addItem(
      pdir,
      { ...base, ticket: TKB, title: "Shed roof", again: "Rain is due." },
      NOW - 600_000,
    );
    let s = stubs(env);
    assert.equal(await main(["need", "list"], s.deps), 0);
    assert.deepEqual(s.out, [
      "panel of the area Garden: 1 waiting",
      `${back.id} | Tools | Shed roof | 10 min ago | again: Rain is due.`,
    ]);
    s = stubs(env);
    assert.equal(await main(["need", "list", "--all"], s.deps), 0);
    assert.deepEqual(s.out.slice(2), [
      "answered, dropped or dismissed in the last 14 days: 1",
      `${id} | Beds | The parts list | dismissed 2 h ago`,
    ]);
    s = stubs(env);
    assert.equal(await main(["need", "list", "--all", "--json"], s.deps), 0);
    const got = JSON.parse(s.out.join("\n"));
    assert.equal(got.open[0].again, "Rain is due.");
    assert.equal(got.closed[0].state, "dismissed");
    assert.deepEqual(got.closed[0].dismissed, { at: new Date(NOW - 2 * 3600_000).toISOString() });
  });

  it("need drop of a dismissed item drops it", async () => {
    const { env, id } = await dismissedOne();
    const s = stubs(env);
    assert.equal(
      await main(["need", "drop", id, "--why", "overtaken"], s.deps),
      0,
      s.err.join("\n"),
    );
    assert.equal(panelOf(env)[0].state, "dropped");
    // dropped, the same question may be filed again without --again
    const t = stubs(env);
    assert.equal(await main(addArgs("--ticket", "tinker:tka"), t.deps), 0, t.err.join("\n"));
    assert.match(t.out[0], /^filed on the panel/);
  });
});

describe("the sweep's section on dismissed cards (C8)", () => {
  const sessions = { sessions: [] };
  const HEAD =
    "He dismissed on the panel since your last sweep (seen, not answered: do not file again; go on with your default where the work allows):";
  const base = {
    why: "A reason.",
    options: [
      { label: "Yes", text: "Yes, go ahead" },
      { label: "No", text: "No, leave it" },
    ],
    recommended: 0,
    area: "garden",
    by: ROOT1,
  };

  it("lists the items he dismissed and the guard cards he hid since the previous sweep, once", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    takeSweepMark(pdir, ROOT1, NOW - 3600_000); // the previous sweep, an hour ago
    const old = addItem(
      pdir,
      { ...base, ticket: TKA, title: "Before the sweep" },
      NOW - 3 * 3600_000,
    ).item;
    dismissItem(pdir, "garden", old.id, NOW - 2 * 3600_000);
    const a = addItem(pdir, { ...base, ticket: TKA, title: "Beds first" }, NOW - 3 * 3600_000).item;
    dismissItem(pdir, "garden", a.id, NOW - 1200_000);
    const b = addItem(
      pdir,
      { ...base, ticket: TKB, title: "Tool shed", before: "2026-12-07T09:00:00Z" },
      NOW - 3 * 3600_000,
    ).item;
    dismissItem(pdir, "garden", b.id, NOW - 600_000);
    hideGuard(
      pdir,
      "garden",
      "aegis:7",
      { ticket: TKA, title: "Delete the old build folder" },
      NOW - 300_000,
    );
    hideGuard(pdir, "garden", "aegis:8", { ticket: TKB }, NOW - 240_000);
    hideGuard(
      pdir,
      "garden",
      "aegis:1",
      { ticket: TKA, title: "Hidden long ago" },
      NOW - 2 * 3600_000,
    );
    hideGuard(pdir, "garage", "aegis:9", { ticket: OTH, title: "Another area" }, NOW - 60_000);

    let s = stubs(env, { "sessions.list": sessions });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(1), [
      "Panel: nothing waits",
      HEAD,
      "- 20 min ago | Beds | Beds first",
      `- 10 min ago | Tools | Tool shed | before ${localMin(Date.parse("2026-12-07T09:00:00Z"))}`,
      "- 5 min ago | Beds | Delete the old build folder | guard card hidden: nothing was released or refused",
      "- 4 min ago | Tools | (a held step) | guard card hidden: nothing was released or refused",
    ]);
    // the next sweep: nothing new, no section
    s = stubs(env, { "sessions.list": sessions });
    s.deps.now = () => NOW + 60_000;
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(1), ["Panel: nothing waits"]);
  });

  it("comes after the answers and before the reports he dismissed, and only with a line", async () => {
    const env = world();
    const pdir = pendingDirFor(env.TINKER_UI_STATE);
    takeSweepMark(pdir, ROOT1, NOW - 3600_000);
    const a = addItem(
      pdir,
      { ...base, ticket: TKA, title: "Answered one" },
      NOW - 3 * 3600_000,
    ).item;
    answerItem(pdir, "garden", a.id, 1, NOW - 900_000);
    hideGuard(pdir, "garden", "aegis:7", { ticket: TKA, title: "A held step" }, NOW - 300_000);
    setRead(pdir, ROOT1, "rp:a.1.1", true, NOW - 200_000, { title: "A report" });
    const s = stubs(env, { "sessions.list": sessions });
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    assert.deepEqual(s.out.slice(1), [
      "Panel: nothing waits",
      "Answered since your last sweep:",
      "- Answered one → No (15 min ago)",
      HEAD,
      "- 5 min ago | Beds | A held step | guard card hidden: nothing was released or refused",
      "He dismissed since your last sweep (seen: raise again only what blocks work or has a closing time):",
      `  ${hm(NOW - 200_000)}  A report`,
    ]);
  });
});

describe("wake (from a ticket)", () => {
  it("a ticket arms its own key toward its area's root, with its title and the task", async () => {
    const s = stubs(world({ caller: TKA }));
    assert.equal(await main(["wake", "--task", "Check the beds"], s.deps), 0, s.err.join("\n"));
    assert.equal(s.arms.length, 1);
    assert.equal(s.arms[0].ticketKey, TKA);
    assert.equal(s.arms[0].rootKey, ROOT1);
    assert.equal(s.arms[0].label, "Beds");
    assert.equal(s.arms[0].task, "Check the beds");
    assert.deepEqual(s.out, ["the butler is woken when this turn ends"]);
  });

  it("without --task it passes no task, and a ticket with no title gets an empty label", async () => {
    const s = stubs(world({ caller: "agent:main:tinker:tkb" }));
    assert.equal(await main(["wake"], s.deps), 0, s.err.join("\n"));
    assert.equal(s.arms[0].rootKey, ROOT1);
    assert.equal(s.arms[0].label, "Tools");
    assert.equal("task" in s.arms[0], false);
    const s2 = stubs(world({ caller: "agent:main:tinker:asleep" }));
    assert.equal(await main(["wake"], s2.deps), 0, s2.err.join("\n"));
    assert.equal(s2.arms[0].label, "");
  });

  it("a root, a chat of no area and an empty key are refused with exit 2 and arm nothing", async () => {
    for (const caller of [ROOT1, "agent:main:tinker:loose", ""]) {
      const s = stubs(world({ caller }));
      assert.equal(await main(["wake"], s.deps), 2, caller);
      assert.match(s.err[0], /^not a ticket: /);
      assert.equal(s.arms.length, 0);
    }
  });

  // FORK 2026-12-24 (bug-log `wake-armed-with-no-turn`): a timer's script ran `wake` for an idle ticket and took it for
  // sending its message. Every answer below reads idle; each case changes one.
  const idleRow = (over) => ({
    sessions: [
      { key: `${TKA}-other`, status: "running", run: { live: true, count: 1, heartbeatCount: 0 } },
      { key: TKA, status: "done", run: { live: false, count: 0, heartbeatCount: 0 }, ...over },
    ],
  });
  const lastRow = (over) => ({
    messages: [{ role: "assistant", stopReason: "stop", content: "Done.", ...over }],
  });
  const IDLE = {
    "sessions.list": idleRow(),
    "promptLedger.status": { open: [{ key: "k", sessionKey: `${TKA}-other` }], silentEnds: [] },
    "chat.history": lastRow(),
  };

  /** The ledger with nothing open and a silent end of the ticket, `at` as the gateway stamps it. */
  const silentAt = (at) => ({
    open: [],
    silentEnds: [{ sessionKey: TKA, runId: "run-1", tools: 3, at }],
  });

  it("a ticket with no turn running is refused with exit 4: nothing is armed, and the line says what sends", async () => {
    const cases = {
      "its last turn answered": {},
      "its last turn ended silent, on a tool step": {
        "promptLedger.status": silentAt(NOW - 60_000),
        "chat.history": lastRow({ role: "toolResult", timestamp: NOW - 61_000 }),
      },
      "that tool step and the end in the same millisecond": {
        "promptLedger.status": silentAt(NOW - 60_000),
        "chat.history": lastRow({ role: "toolResult", timestamp: NOW - 60_000 }),
      },
      "an earlier turn ended silent, and the last one answered": {
        "promptLedger.status": silentAt(NOW - 600_000),
        "chat.history": lastRow({ timestamp: NOW - 60_000 }),
      },
      "it never had a turn": { "chat.history": { messages: [] } },
    };
    for (const [why, over] of Object.entries(cases)) {
      const s = stubs(world({ caller: TKA }), { ...IDLE, ...over });
      assert.equal(await main(["wake", "--task", "Check the beds"], s.deps), 4, why);
      assert.equal(s.arms.length, 0, why);
      assert.deepEqual(s.out, [], why);
      assert.match(s.err[0], /`wake` arms a watcher for a running turn and does not send anything/);
      assert.match(s.err[0], /use chat\.send with an idempotency key/);
    }
  });

  it("inside its own turn, or when the gateway cannot tell, it arms as before", async () => {
    const down = new Error("no answer");
    const cases = {
      "a live run": { "sessions.list": idleRow({ run: { live: true, count: 1 } }) },
      "a turn a restart cut, not resumed yet": { "sessions.list": idleRow({ status: "running" }) },
      "a run that is being prepared": {
        "sessions.list": idleRow({ pendingPrompts: [{ key: "k", state: "preparing", since: 1 }] }),
      },
      "a run asked for and not started": {
        "promptLedger.status": { open: [{ key: "bg-turn-1", sessionKey: TKA }], silentEnds: [] },
      },
      "a tool step under a row that reads done": {
        "chat.history": lastRow({ stopReason: "toolUse" }),
      },
      "the same step, imported from the claude CLI": {
        "chat.history": lastRow({ stopReason: "tool_use", content: [{ type: "toolcall" }] }),
      },
      "its result, imported from the claude CLI": {
        "chat.history": lastRow({
          role: "user",
          stopReason: undefined,
          content: [{ type: "tool_result" }],
        }),
      },
      // The end of an earlier turn says nothing about a step written after it.
      "a tool step newer than the silent end of an earlier turn": {
        "promptLedger.status": silentAt(NOW - 600_000),
        "chat.history": lastRow({ role: "toolResult", timestamp: NOW - 1_000 }),
      },
      "a tool step with no time beside a silent end": {
        "promptLedger.status": silentAt(NOW - 600_000),
        "chat.history": lastRow({ role: "toolResult" }),
      },
      "a tool step with an empty time beside a silent end": {
        "promptLedger.status": silentAt(NOW - 600_000),
        "chat.history": lastRow({ role: "toolResult", timestamp: null }),
      },
      "a run that shows at the second look": {
        "sessions.list": (_p, n) => idleRow(n > 1 ? { run: { live: true, count: 1 } } : {}),
      },
      "no answer to the row": { "sessions.list": down },
      "no row for it": { "sessions.list": { sessions: [] } },
      "no answer from the ledger": { "promptLedger.status": down },
      "a gateway that lists no open prompts": { "promptLedger.status": {} },
      "no answer to the history": { "chat.history": down },
    };
    for (const [why, over] of Object.entries(cases)) {
      const s = stubs(world({ caller: TKA }), { ...IDLE, ...over });
      assert.equal(await main(["wake"], s.deps), 0, `${why}: ${s.err.join("\n")}`);
      assert.equal(s.arms.length, 1, why);
      assert.deepEqual(s.out, ["the butler is woken when this turn ends"], why);
    }
  });

  it("inside its own turn it costs one read, of its own row only", async () => {
    const s = stubs(world({ caller: TKA }), {
      ...IDLE,
      "sessions.list": idleRow({ run: { live: true, count: 1 } }),
    });
    assert.equal(await main(["wake"], s.deps), 0, s.err.join("\n"));
    assert.deepEqual(s.calls, [{ method: "sessions.list", params: { search: TKA } }]);
    assert.equal(s.sleeps, 0);
  });

  it("exit 3 when arming fails, and says so", async () => {
    const s = stubs(world({ caller: TKA }));
    s.wake = { ok: false, why: "no ready file", log: "/tmp/w.log" };
    assert.equal(await main(["wake"], s.deps), 3);
    assert.match(s.err[0], /^the wake could not be armed \(no ready file; log \/tmp\/w\.log\)/);
    assert.deepEqual(s.out, []);
  });

  it("refuses arguments and flags it does not take", async () => {
    for (const argv of [
      ["wake", "x"],
      ["wake", "--json"],
      ["wake", "--no-wake"],
      ["wake", "--ask", "x"],
      ["send", "k", "f", "--task", "x"],
    ]) {
      const s = stubs(world({ caller: TKA }));
      assert.equal(await main(argv, s.deps), 1, argv.join(" "));
      assert.equal(s.arms.length, 0);
    }
  });
});

// FORK 2026-12-08 (ticket controls): stop, model, effort, close, delete and usage, as the ticket card's controls.
describe("ticket controls", () => {
  it("stop aborts the ticket's turn, then its child runs; a key outside the area changes nothing", async () => {
    const s = stubs(world(), {
      "chat.abort": { ok: true, aborted: true },
      "fork.subagents.stopChat": { children: 2, killed: 3 },
    });
    assert.equal(await main(["stop", "tka"], s.deps), 0);
    assert.deepEqual(
      s.calls.map((c) => [c.method, c.params.sessionKey]),
      [
        ["chat.abort", "agent:main:tinker:tka"],
        ["fork.subagents.stopChat", "agent:main:tinker:tka"],
      ],
    );
    assert.equal(s.out[0], "stopped agent:main:tinker:tka: its turn, 3 helpers, 0 background jobs");
    const bg = stubs(world(), {
      "chat.abort": { ok: true, aborted: false },
      "fork.subagents.stopChat": { children: 0, killed: 0, tasks: 1 },
    });
    assert.equal(await main(["stop", "tka"], bg.deps), 0);
    assert.equal(
      bg.out[0],
      "stopped agent:main:tinker:tka: no turn was running, 0 helpers, 1 background job",
    );
    const idle = stubs(world(), { "chat.abort": { ok: true, aborted: false } });
    assert.equal(await main(["stop", "tka"], idle.deps), 0);
    assert.match(idle.out[0], /was not thinking/);
    const other = stubs(world());
    assert.equal(await main(["stop", "tinker:oth"], other.deps), 2);
    assert.equal(other.calls.length, 0);
  });

  it("stop also ends the ticket's long jobs without a wake, and leaves another chat's jobs alone", async () => {
    // 2026-12-16: a stopped ticket kept two long jobs running and the board still showed it as working.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ticket-stop-lj-"));
    const script = path.join(root, "longjob.mjs");
    fs.writeFileSync(script, "");
    const job = (dir, id, session) => {
      fs.mkdirSync(path.join(dir, `lj-${id}`), { recursive: true });
      const f = path.join(dir, `lj-${id}`, "state.json");
      fs.writeFileSync(f, JSON.stringify({ id, status: "running", session, label: id }));
      fs.utimesSync(f, NOW / 1000, NOW / 1000);
    };
    const ran = [];
    const run = (cmd, args) => {
      ran.push([cmd, ...args]);
      return { status: 0, stdout: "wait1: stopped, no wake (wait1)\n", stderr: "" };
    };
    try {
      job(root, "wait1", "agent:main:tinker:tka");
      const s = stubs(world(), {
        "chat.abort": { ok: true, aborted: false },
        "fork.subagents.stopChat": { killed: 0 },
      });
      Object.assign(s.deps, { longjobRoot: root, longjobScript: script, run });
      assert.equal(await main(["stop", "tka"], s.deps), 0);
      assert.deepEqual(
        ran.map((r) => r.slice(1, 6)),
        [[script, "stop", "--session", "agent:main:tinker:tka", "--no-wake"]],
      );
      assert.equal(
        s.out[0],
        "stopped agent:main:tinker:tka: no turn was running, 0 helpers, 0 background jobs, 1 long job ended without a wake",
      );
      const otherRoot = path.join(root, "other");
      job(otherRoot, "elsewhere1", "agent:main:tinker:tkb");
      const none = stubs(world(), { "chat.abort": { ok: true, aborted: false } });
      Object.assign(none.deps, { longjobRoot: otherRoot, longjobScript: script, run });
      assert.equal(await main(["stop", "tka"], none.deps), 0);
      assert.equal(ran.length, 1, "the long-job tool ran for a ticket with no running job");
      assert.match(none.out[0], /was not thinking/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("model pins, auto clears, and the default model is reported as Auto", async () => {
    const pin = stubs(world(), {
      "sessions.patch": { entry: { modelOverride: "claude-sonnet-5-5" } },
    });
    assert.equal(await main(["model", "tka", "claude-code/claude-sonnet-5-5"], pin.deps), 0);
    assert.deepEqual(pin.calls[0].params, {
      key: "agent:main:tinker:tka",
      model: "claude-code/claude-sonnet-5-5",
    });
    assert.match(pin.out[0], /model claude-sonnet-5-5 from the next turn/);
    const def = stubs(world(), { "sessions.patch": { entry: {} } });
    assert.equal(await main(["model", "tka", "claude-code/claude-opus-5-5"], def.deps), 0);
    assert.match(def.out[0], /is the default model, so no pin is stored/);
    const auto = stubs(world());
    assert.equal(await main(["model", "tka", "auto"], auto.deps), 0);
    assert.equal(auto.calls[0].params.model, null);
  });

  it("model --idle pins every idle ticket of the area and leaves busy ones", async () => {
    const s = stubs(world(), {
      "sessions.list": {
        sessions: [
          {
            key: "agent:main:tinker:tkb",
            run: { live: true, lastActiveAt: NOW },
            modelOverride: "grok-4.6",
          },
          { key: "agent:main:tinker:tka", run: { live: false } },
          { key: "agent:main:tinker:asleep", status: "done" },
          { key: "agent:main:tinker:new1" },
        ],
      },
      "sessions.patch": { entry: { modelOverride: "grok-4.6" } },
    });
    assert.equal(await main(["model", "--idle", "xai/grok-4.6"], s.deps), 0, s.err.join("\n"));
    const patched = s.calls.filter((c) => c.method === "sessions.patch").map((c) => c.params.key);
    assert.deepEqual(patched, [
      "agent:main:tinker:tka",
      "agent:main:tinker:asleep",
      "agent:main:tinker:new1",
    ]);
    assert.match(s.out[0], /pinned 3 idle tickets to grok-4.6; left 1 busy/);
    assert.equal(
      s.calls
        .filter((c) => c.method === "sessions.patch")
        .every((c) => c.params.model === "xai/grok-4.6"),
      true,
    );
    const refuse = stubs(world());
    assert.equal(await main(["model", "--idle"], refuse.deps), 1);
    assert.equal(await main(["model", "tka", "xai/grok-4.6", "--idle"], refuse.deps), 1);
  });

  it("effort stores a level or clears it", async () => {
    const s = stubs(world(), { "sessions.patch": { entry: { thinkingLevel: "high" } } });
    assert.equal(await main(["effort", "tka", "high"], s.deps), 0);
    assert.deepEqual(s.calls[0].params, { key: "agent:main:tinker:tka", thinkingLevel: "high" });
    const auto = stubs(world());
    assert.equal(await main(["effort", "tka", "Auto"], auto.deps), 0);
    assert.equal(auto.calls[0].params.thinkingLevel, null);
    assert.match(auto.out[0], /effort Auto/);
  });

  it("close files a close request for the page and calls no gateway", async () => {
    const env = world({ requests: [] });
    const s = stubs(env);
    assert.equal(await main(["close", "tka"], s.deps), 0);
    assert.equal(s.calls.length, 0);
    const r = readRequests(env);
    assert.equal(r.length, 1);
    assert.equal(r[0].op, "close");
    assert.equal(r[0].masterKey, ROOT1);
    assert.equal(r[0].slaveKey, "agent:main:tinker:tka");
  });

  it("delete needs --yes, then stops, closes the tab and deletes with the transcript kept", async () => {
    const env = world({ requests: [] });
    const no = stubs(env);
    assert.equal(await main(["delete", "tka"], no.deps), 1);
    assert.equal(no.calls.length, 0);
    assert.deepEqual(readRequests(env), []);
    const s = stubs(env, {
      "chat.abort": { aborted: true },
      "fork.subagents.stopChat": { killed: 0 },
    });
    assert.equal(await main(["delete", "tka", "--yes"], s.deps), 0);
    assert.deepEqual(
      s.calls.map((c) => c.method),
      ["chat.abort", "fork.subagents.stopChat", "sessions.delete"],
    );
    assert.deepEqual(s.calls[2].params, { key: "agent:main:tinker:tka", deleteTranscript: false });
    assert.equal(readRequests(env)[0].op, "close");
    assert.match(s.out[0], /deleted agent:main:tinker:tka \(stopped first: its turn, 0 helpers\)/);
  });

  it("refuses a control with a missing value or a foreign flag", async () => {
    for (const argv of [
      ["stop"],
      ["model", "tka"],
      ["effort", "tka", " "],
      ["stop", "tka", "--json"],
      ["close", "tka", "--yes"],
      ["usage", "tka"],
    ]) {
      const s = stubs(world());
      assert.equal(await main(argv, s.deps), 1, argv.join(" "));
      assert.equal(s.calls.length, 0);
    }
  });

  it("usage gives each ticket's tokens and its share of the Claude week and the seat", async () => {
    const day = (ms) => new Date(ms).toLocaleDateString("sv-SE");
    const s = stubs(world(), {
      "budget.usage": {
        claude: {
          limits: {
            seven_day: { utilization: 50, resets_at: new Date(NOW + 5 * 86_400_000).toISOString() },
          },
        },
      },
      "sessions.usage": {
        sessions: [
          {
            key: "agent:main:tinker:tka",
            modelProvider: "claude-code",
            usage: {
              dailyBreakdown: [
                { date: day(NOW), tokens: 3_000_000 },
                { date: day(NOW - 86_400_000), tokens: 1_000_000 },
              ],
            },
          },
          {
            key: "agent:main:tinker:elsewhere",
            modelProvider: "claude-code",
            usage: { dailyBreakdown: [{ date: day(NOW), tokens: 4_000_000 }] },
          },
          {
            key: "agent:main:tinker:tkb",
            modelProvider: "deepinfra",
            usage: { dailyBreakdown: [{ date: day(NOW), tokens: 9 }] },
          },
        ],
      },
    });
    assert.equal(await main(["usage", "--json"], s.deps), 0);
    const j = JSON.parse(s.out.join("\n"));
    assert.equal(j.seatWeek, 50);
    assert.equal(j.since, day(NOW - 2 * 86_400_000));
    const tka = j.tickets.find((t) => t.key === "agent:main:tinker:tka");
    assert.deepEqual([tka.today, tka.week, tka.share, tka.seat], [3_000_000, 4_000_000, 0.5, 25]);
    assert.equal(j.tickets.find((t) => t.key === "agent:main:tinker:tkb").share, null);
    assert.equal(j.tickets[0].key, "agent:main:tinker:tka");
    const text = stubs(world(), { "sessions.usage": { sessions: [] } });
    assert.equal(await main(["usage"], text.deps), 0);
    assert.match(text.out[0], /tokens of the area .*'s tickets since/);
  });
});

describe("pay-per-token models need --paid (2026-12-08)", () => {
  it("names Kimi, DeepInfra, OpenRouter and Moonshot routes, not the flat seats", () => {
    for (const m of ["kimi", "deepinfra/moonshotai/Kimi-K3", "openrouter/x/y", "moonshot/k"]) {
      assert.equal(isPayPerTokenModelId(m), true, m);
    }
    for (const m of [
      "auto",
      "claude-code/claude-opus-5-5",
      "xai/grok-4.6",
      "openai-codex/gpt-5.5",
      "",
    ]) {
      assert.equal(isPayPerTokenModelId(m), false, m);
    }
  });
  it("refuses send --model, model <key> and model --idle with one, before any gateway call", () => {
    const tool = new URL("./openclaw-ticket.mjs", import.meta.url).pathname;
    for (const argv of [
      ["send", "abc", "/nonexistent", "--model", "kimi"],
      ["model", "abc", "deepinfra/moonshotai/Kimi-K3"],
      ["model", "--idle", "openrouter/x/y"],
      ["open", "t", "--model", "kimi"],
    ]) {
      const r = spawnSync(process.execPath, [tool, ...argv], { encoding: "utf8", timeout: 20_000 });
      assert.equal(r.status, 2, argv.join(" "));
      assert.match(r.stderr, /pay-per-token/, argv.join(" "));
    }
  });
});

// 2026-12-08 (butler flow study, private notes).
describe("open work and the seat (butler flow study)", () => {
  it("openWorkOf names open work, skips his decisions, the panel, the spoken line and 'nothing owed'", () => {
    assert.equal(
      openWorkOf("Built.\n\n**Still open:**\n1. Shadows are off until far houses are lighter."),
      "Still open: 1. Shadows are off until far houses are lighter.",
    );
    assert.equal(openWorkOf("Merged and live. Nothing further is owed on this ticket."), "");
    assert.equal(openWorkOf("The valley is waiting for your OK on the panel."), "");
    assert.equal(openWorkOf("Done.\n\n```choices\n* Go => I will start the valley\nNo\n```"), "");
    assert.equal(
      openWorkOf("**Jarvis:** *I will keep my hands off it.*\n\nAll merged and live."),
      "",
    );
  });

  it("runningJobChats reads only running jobs whose state moved in the last 6 h", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lj-root-"));
    const job = (id, st, ageMs) => {
      fs.mkdirSync(path.join(root, `lj-${id}`));
      const f = path.join(root, `lj-${id}`, "state.json");
      fs.writeFileSync(f, JSON.stringify(st));
      const t = (Date.now() - ageMs) / 1000;
      fs.utimesSync(f, t, t);
    };
    job("a", { status: "running", session: "agent:main:tinker:tka" }, 60_000);
    job("b", { status: "ok", session: "agent:main:tinker:tkb" }, 60_000);
    job("c", { status: "running", session: "agent:main:tinker:old" }, 7 * 3_600_000);
    assert.deepEqual([...runningJobChats(root, Date.now())], ["agent:main:tinker:tka"]);
    fs.rmSync(root, { recursive: true });
  });

  it("sweep marks an idle ticket that stopped with open work and no job, quiet for over an hour", async () => {
    const env = world();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lj-root-"));
    const s = stubs(env, {
      "sessions.list": {
        sessions: [
          { key: "agent:main:tinker:tka", updatedAt: NOW - 3 * 3_600_000, run: { live: false } },
        ],
      },
      "chat.history": {
        messages: [
          {
            role: "assistant",
            content: "Trees in.\n\nStill open: the bush in the gateway goes next round.",
          },
        ],
      },
    });
    s.deps.longjobRoot = root;
    assert.equal(await main(["sweep"], s.deps), 0);
    dropBoard(s);
    // The first sweep reads the answer and keeps its open line; the second shows the mark on the unchanged row.
    const again = stubs(env, {
      "sessions.list": {
        sessions: [
          { key: "agent:main:tinker:tka", updatedAt: NOW - 3 * 3_600_000, run: { live: false } },
        ],
      },
    });
    again.deps.longjobRoot = root;
    assert.equal(await main(["sweep"], again.deps), 0);
    const row = again.out.find((l) => l.startsWith("--- agent:main:tinker:tka"));
    assert.match(
      row,
      /\| unchanged \| ⚠ open work, quiet 3 h, no job running: "Still open: the bush in the gateway goes next round\."$/,
    );
    // A running job of that ticket clears the mark.
    fs.mkdirSync(path.join(root, "lj-x"));
    fs.writeFileSync(
      path.join(root, "lj-x", "state.json"),
      JSON.stringify({ status: "running", session: "agent:main:tinker:tka" }),
    );
    const third = stubs(env, {
      "sessions.list": {
        sessions: [
          { key: "agent:main:tinker:tka", updatedAt: NOW - 3 * 3_600_000, run: { live: false } },
        ],
      },
    });
    third.deps.longjobRoot = root;
    assert.equal(await main(["sweep"], third.deps), 0);
    assert.doesNotMatch(
      third.out.find((l) => l.startsWith("--- agent:main:tinker:tka")),
      /⚠/,
    );
    fs.rmSync(root, { recursive: true });
  });

  it("send ends with the Claude seat when the CLI can read it", async () => {
    const full = stubs(world(), { "sessions.send": { runId: "r1" } });
    full.deps.seatRoom = () => ({ room: false, full: ["a@x: 5-hour full until 14:00"] });
    const f = path.join(dir, "ask.md");
    fs.writeFileSync(f, "Check the soil.");
    assert.equal(await main(["send", "tka", f], full.deps), 0);
    assert.match(
      full.out.at(-1),
      /^Claude seat: NO ROOM \(a@x: 5-hour full until 14:00\)\. A Claude lane started now dies at start/,
    );
    // 2026-12-16: weeks full but extra usage on for one seat. Worker lanes started on Opus and billed it
    // (journal `[thalamus-auto] billing=claude-extra-usage`, three sends that evening), so "dies at start" was false.
    const extra = stubs(world(), { "sessions.send": { runId: "r1" } });
    extra.deps.seatRoom = () => ({ room: false, full: ["a@x: week full"], extra: ["b@x"] });
    assert.equal(await main(["send", "tka", f], extra.deps), 0);
    assert.match(
      extra.out.at(-1),
      /^Claude seat: weeks full \(a@x: week full\)\. Extra usage is on for b@x/,
    );
    assert.doesNotMatch(extra.out.at(-1), /dies at start/);
    const room = stubs(world(), { "sessions.send": { runId: "r1" } });
    room.deps.seatRoom = () => ({ room: true, full: [] });
    assert.equal(await main(["send", "tka", f], room.deps), 0);
    assert.equal(room.out.at(-1), "Claude seat: room for new Claude lanes");
    assert.equal(readSeatRoom(path.join(dir, "no-such-keeper.py")), null);
  });
});

// ─── the wake record (2026-12-11, bug-log `ticket-wake-dies-with-its-process`) ───

/** A systemd stub: `live` is the set of active unit names; systemd-run makes its unit live. */
function systemdStub(live = new Set()) {
  const ran = [];
  const run = (cmd, args) => {
    ran.push([cmd, ...args]);
    if (cmd === "systemctl" && args[1] === "is-active") {
      return {
        status: live.has(args[2]) ? 0 : 3,
        stdout: live.has(args[2]) ? "active\n" : "inactive\n",
      };
    }
    if (cmd === "systemd-run") {
      const unit = args.find((a) => a.startsWith("--unit="))?.slice(7);
      live.add(unit);
      const at = args.indexOf("--ready-file");
      const ready = at >= 0 ? args[at + 1] : null;
      if (ready) {
        fs.writeFileSync(ready, "1");
      }
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { run, ran, live, starts: () => ran.filter((r) => r[0] === "systemd-run") };
}

const putRecord = (env, unit, { armedAt = NOW - 60_000, timeoutEnd = NOW + 3_600_000 } = {}) => {
  const file = wakeRecordPathOf(unit, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const argv = [
    "--user",
    `--unit=${unit}`,
    "--collect",
    process.execPath,
    "wake.mjs",
    "--armed-at",
    String(armedAt),
  ];
  fs.writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      unit,
      argv,
      ticketKey: `agent:main:tinker:${unit}`,
      rootKey: ROOT1,
      armedAt,
      timeoutEnd,
    }),
  );
  return { file, argv };
};

describe("the wake record", () => {
  it("arm writes the record before the unit starts: the unit, its exact argv, the keys, the arm time, the timeout's end", async () => {
    const env = wakeEnv();
    const sd = systemdStub();
    let atStart = null;
    const run = (cmd, args, o) => {
      if (cmd === "systemd-run") {
        atStart = readWakeRecords(env);
      }
      return sd.run(cmd, args, o);
    };
    const { unit, ready } = wakeUnitOf("tinker:tka");
    try {
      const got = await armWake(
        { ticketKey: "tinker:tka", rootKey: ROOT1, label: "Beds", env },
        { run, sleep: async () => {}, now: () => NOW, hours: 2 },
      );
      assert.equal(got.ok, true);
    } finally {
      fs.rmSync(ready, { force: true });
    }
    assert.equal(atStart?.length, 1, "no record when systemd-run ran");
    const { record, file } = atStart[0];
    assert.equal(file, wakeRecordPathOf(unit, env));
    assert.equal(path.dirname(file), path.join(env.OPENCLAW_STATE_DIR, "ticket-wakes"));
    const started = sd.starts()[0].slice(1);
    assert.deepEqual(record, {
      v: 1,
      unit,
      argv: started,
      ticketKey: "agent:main:tinker:tka",
      rootKey: ROOT1,
      armedAt: NOW,
      timeoutEnd: NOW + 2 * 3_600_000,
    });
    // The watcher gets the arm time and the record, so a re-arm runs the identical command.
    assert.equal(started[started.indexOf("--armed-at") + 1], String(NOW));
    assert.equal(started[started.indexOf("--record") + 1], file);
    assert.deepEqual(
      fs.readdirSync(path.dirname(file)),
      [path.basename(file)],
      "the tmp file of the write is gone",
    );
  });

  it("a unit systemd would not start leaves no record; disarmWake removes the record", async () => {
    const env = wakeEnv();
    const fail = (cmd) =>
      cmd === "systemd-run"
        ? { status: 1, stdout: "", stderr: "Failed to connect to bus" }
        : { status: 0 };
    const got = await armWake(
      { ticketKey: "tinker:tka", rootKey: ROOT1, env },
      { run: fail, sleep: async () => {} },
    );
    assert.equal(got.ok, false);
    assert.deepEqual(readWakeRecords(env), []);
    const { file } = putRecord(env, "ticket-wake-tkb");
    const sd = systemdStub();
    disarmWake("ticket-wake-tkb", { run: sd.run, env });
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(sd.ran, [["systemctl", "--user", "stop", "ticket-wake-tkb"]]);
  });

  it("rearm starts only the records with no live unit, with their argv; a second rearm starts nothing", () => {
    const env = wakeEnv();
    const dead = putRecord(env, "ticket-wake-dead");
    putRecord(env, "ticket-wake-live");
    const sd = systemdStub(new Set(["ticket-wake-live"]));
    const lines = rearmWakes({ env, run: sd.run, now: NOW });
    assert.deepEqual(lines, [
      "ticket-wake-dead: re-armed (agent:main:tinker:ticket-wake-dead)",
      "ticket-wake-live: still live (agent:main:tinker:ticket-wake-live)",
    ]);
    assert.deepEqual(
      sd.starts().map((r) => r.slice(1)),
      [dead.argv],
    );
    const again = rearmWakes({ env, run: sd.run, now: NOW });
    assert.equal(sd.starts().length, 1, again.join("\n"));
    assert.ok(
      again.every((l) => l.includes(" still live ")),
      again.join("\n"),
    );
    assert.equal(readWakeRecords(env).length, 2, "rearm deletes no live duty");
  });

  it("rearm removes an expired record and starts nothing for it; a record that does not parse is set aside", () => {
    const env = wakeEnv();
    const old = putRecord(env, "ticket-wake-old", { timeoutEnd: NOW - 1 });
    const badFile = wakeRecordPathOf("ticket-wake-bad", env);
    fs.writeFileSync(badFile, "{ not json");
    const sd = systemdStub();
    const lines = rearmWakes({ env, run: sd.run, now: NOW });
    assert.deepEqual(lines, [
      "ticket-wake-bad.json: unreadable, set aside as .bad",
      "ticket-wake-old: expired, removed (agent:main:tinker:ticket-wake-old)",
    ]);
    assert.equal(sd.starts().length, 0);
    assert.equal(fs.existsSync(old.file), false);
    assert.equal(fs.existsSync(`${badFile}.bad`), true);
    assert.deepEqual(rearmWakes({ env, run: sd.run, now: NOW }), []);
  });

  it("`rearm` runs from any caller (no TC_SESSION_KEY); --dry-run starts and removes nothing", async () => {
    const env = wakeEnv();
    putRecord(env, "ticket-wake-dead");
    const old = putRecord(env, "ticket-wake-old", { timeoutEnd: NOW - 1 });
    const sd = systemdStub();
    const s = stubs(env);
    s.deps.run = sd.run;
    assert.equal(await main(["rearm", "--dry-run"], s.deps), 0, s.err.join("\n"));
    assert.deepEqual(s.out, [
      "ticket-wake-dead: would be re-armed (agent:main:tinker:ticket-wake-dead)",
      "ticket-wake-old: expired, would be removed (agent:main:tinker:ticket-wake-old)",
    ]);
    assert.equal(sd.starts().length, 0);
    assert.equal(fs.existsSync(old.file), true);
    s.out.length = 0;
    assert.equal(await main(["rearm"], s.deps), 0, s.err.join("\n"));
    assert.deepEqual(s.out, [
      "ticket-wake-dead: re-armed (agent:main:tinker:ticket-wake-dead)",
      "ticket-wake-old: expired, removed (agent:main:tinker:ticket-wake-old)",
    ]);
    assert.equal(sd.starts().length, 1);
    assert.equal(await main(["rearm", "extra"], s.deps), 1);
    assert.equal(await main(["list", "--dry-run"], s.deps), 1);
  });
});

// FORK 2026-12-11 (tasks panel): the board's verbs, send --ask on the board, and the sweep's board section.
describe("the Tasks panel board", () => {
  const TKA_KEY = "agent:main:tinker:tka";
  const TKB_KEY = "agent:main:tinker:tkb";
  const boardOf = (env) => taskCardsDirFor(env.TINKER_UI_STATE);
  const cardsOf = (env) => readBoard(boardOf(env), "garden").cards;
  const run = async (env, argv, answers) => {
    const s = stubs(env, answers);
    const code = await main(argv, s.deps);
    return { s, code };
  };
  /** A garden card with one going step of tka, made `ago` ms before NOW. */
  const seeded = (
    env,
    { ago = 0, ticket = { key: TKA_KEY, title: "Beds" }, title = "North beds" } = {},
  ) => {
    const dir = boardOf(env);
    const c = addCard(dir, "garden", { title, by: ROOT1 }, NOW - ago);
    const st = addStep(
      dir,
      "garden",
      c.card.id,
      { label: "Dig the north beds", ask: "dig the north beds before the frost comes", ticket },
      NOW - ago,
    );
    return { dir, id: c.card.id, step: st.step.id };
  };
  const brief = () => {
    const f = path.join(dir, "brief.md");
    fs.writeFileSync(f, "Dig the beds.");
    return f;
  };
  const sent = { "sessions.send": { runId: "r1" } };

  it("card add: the root makes a card, its id last; a ticket is refused; a bad link writes nothing", async () => {
    const env = world();
    const { s, code } = await run(env, [
      "card",
      "add",
      "--title",
      "North beds",
      "--link",
      "doc|The plan|/srv/plan.pdf",
    ]);
    assert.equal(code, 0);
    assert.equal(s.out[0], 'card "North beds" is on the board of the area Garden');
    const card = cardsOf(env)[0];
    assert.equal(s.out[1], card.id);
    assert.deepEqual(card.link, { kind: "doc", label: "The plan", href: "/srv/plan.pdf" });
    assert.equal(card.by, ROOT1);
    assert.equal(s.calls.length, 0);
    const t = await run(world({ caller: "tinker:tka" }), ["card", "add", "--title", "Mine"]);
    assert.equal(t.code, 2);
    assert.match(t.s.err[0], /^only the butler makes a card/);
    const bad = await run(env, ["card", "add", "--title", "X", "--link", "doc|x|javascript:1"]);
    assert.equal(bad.code, 1);
    assert.match(bad.s.err[0], /^refused: the link must be/);
    assert.equal(cardsOf(env).length, 1);
    for (const argv of [
      ["card", "add"],
      ["card", "add", "--title", "X", "--ask", "y"],
      ["card", "nope"],
      ["card", "list", "--title", "x"],
      ["list", "--label", "x"],
    ]) {
      assert.equal((await run(env, argv)).code, 1, argv.join(" "));
    }
  });

  it("card icon (2026-12-17, mega-chat subjects): add --icon, card icon, list shows it; tickets and bad icons refused", async () => {
    const env = world();
    const a = await run(env, ["card", "add", "--title", "North beds", "--icon", "🌱"]);
    assert.equal(a.code, 0);
    const id = cardsOf(env)[0].id;
    assert.equal(cardsOf(env)[0].icon, "🌱");
    const i = await run(env, ["card", "icon", id, "🪴"]);
    assert.equal(i.code, 0);
    assert.equal(i.s.out[0], `card ${id}: icon 🪴`);
    assert.equal(cardsOf(env)[0].icon, "🪴");
    const l = await run(env, ["card", "list"]);
    assert.match(l.s.out[0], new RegExp(`^${id} \\| \\w+ \\| 🪴 North beds \\|`));
    const bad = await run(env, ["card", "icon", id, "plant"]);
    assert.equal(bad.code, 1);
    assert.match(bad.s.err[0], /the icon must be one emoji/);
    const badAdd = await run(env, ["card", "add", "--title", "Y", "--icon", "yes"]);
    assert.equal(badAdd.code, 1);
    assert.equal(cardsOf(env).length, 1);
    const t = await run(world({ caller: "tinker:tka" }), ["card", "icon", id, "🌱"]);
    assert.equal(t.code, 2);
    assert.match(t.s.err[0], /^only the butler chooses a card's icon/);
    for (const argv of [
      ["card", "icon", id],
      ["card", "icon"],
      ["card", "say", id, "x", "--icon", "🌱"],
      ["send", "tka", "/tmp/f", "--icon", "🌱"],
      ["send", "tka", "/tmp/f", "--card", id, "--ask", "x", "--icon", "🌱"],
    ]) {
      assert.equal((await run(env, argv)).code, 1, argv.join(" "));
    }
  });

  it("card step add: the root names any ticket of its area; a ticket adds only for itself, on its own card", async () => {
    const env = world();
    const { id } = seeded(env);
    let r = await run(env, [
      "card",
      "step",
      id,
      "add",
      "--label",
      "Rake",
      "--ask",
      "rake it",
      "--ticket",
      "tinker:tkb",
    ]);
    assert.equal(r.code, 0);
    assert.equal(r.s.out[1], "s2");
    assert.deepEqual(cardsOf(env)[0].steps[1].ticket, { key: TKB_KEY, title: "Tools" });
    r = await run(env, [
      "card",
      "step",
      id,
      "add",
      "--label",
      "X",
      "--ask",
      "x",
      "--ticket",
      "tinker:oth",
    ]);
    assert.equal(r.code, 2);
    const tka = world({ caller: "tinker:tka" });
    r = await run(tka, ["card", "step", id, "add", "--label", "Water", "--ask", "water the beds"]);
    assert.equal(r.code, 0);
    assert.deepEqual(cardsOf(env)[0].steps[2].ticket, { key: TKA_KEY, title: "Beds" });
    r = await run(tka, [
      "card",
      "step",
      id,
      "add",
      "--label",
      "X",
      "--ask",
      "x",
      "--ticket",
      TKB_KEY,
    ]);
    assert.equal(r.code, 2);
    const other = seeded(env, { ticket: null, title: "Shed" });
    r = await run(tka, ["card", "step", other.id, "add", "--label", "X", "--ask", "x"]);
    assert.equal(r.code, 2);
    assert.match(r.s.err[0], /holds no step of this ticket/);
    r = await run(env, ["card", "step", "t-none", "add", "--label", "X", "--ask", "x"]);
    assert.equal(r.code, 1);
    assert.match(r.s.err[0], /^no card t-none on the board of the area Garden/);
  });

  it("card step add: a root and ticket filing one handoff get one id in either order", async () => {
    const env = world();
    const worker = { ...env, TC_SESSION_KEY: TKA_KEY };
    for (const rootFirst of [true, false]) {
      const { id } = seeded(env);
      const file = (root) =>
        run(root ? env : worker, [
          "card",
          "step",
          id,
          "add",
          "--ticket",
          TKA_KEY,
          "--ask",
          "Go ahead.",
          "--label",
          root ? "Build the shed" : "Assemble the garden shed",
        ]);
      const first = await file(rootFirst);
      assert.equal(first.code, 0);
      const before = cardsOf(env);
      const second = await file(!rootFirst);
      assert.equal(second.code, 0);
      assert.equal(second.s.out.at(-1), first.s.out.at(-1));
      assert.match(second.s.out[0], /already going/);
      assert.deepEqual(cardsOf(env), before);
    }
  });

  it("send --ask: a ticket adopts its handoff, not another ticket's or a closed step", async () => {
    const env = world();
    const { id } = seeded(env);
    const ask = "Start now.";
    const r = await run(env, ["send", TKA_KEY, brief(), "--ask", ask, "--card", id], sent);
    assert.equal(r.code, 0);
    assert.ok(r.s.out.includes(`card ${id} step s2`));
    assert.ok(r.s.out.some((line) => line.startsWith("wake armed:")));
    const worker = { ...env, TC_SESSION_KEY: TKA_KEY };
    const add = (caller, ticket, label, words = ask) =>
      run(caller, [
        "card",
        "step",
        id,
        "add",
        "--ticket",
        ticket,
        "--label",
        label,
        "--ask",
        words,
      ]);
    assert.equal((await add(worker, TKA_KEY, "Build it")).s.out.at(-1), "s2");
    assert.equal((await add(env, TKB_KEY, "Buy tools")).s.out.at(-1), "s3");
    assert.equal((await add(worker, TKA_KEY, "Inspect", "Inspect the roof")).s.out.at(-1), "s4");
    assert.equal((await add(worker, TKA_KEY, "Report", "Inspect the roof")).s.out.at(-1), "s5");
    assert.equal((await add(worker, TKA_KEY, "x".repeat(61))).code, 1);
    assert.equal((await add(worker, TKB_KEY, "Buy tools")).code, 2);
    assert.equal(
      (await run(env, ["card", "step", id, "s2", "--done", "--proof", "Inspected"])).code,
      0,
    );
    assert.equal((await add(worker, TKA_KEY, "Next shed")).s.out.at(-1), "s6");
    // Two real subtasks share the brief; do not silently select the first.
    assert.equal((await add(env, TKA_KEY, "Roof", "Inspect the roof")).s.out.at(-1), "s7");
    assert.equal(cardsOf(env)[0].steps[1].asked, 1);
  });

  // FORK 2026-12-23: `card step <card> done --proof …` (the move typed as a word, no step id) printed the whole 2 KB
  // usage, and the butler spent a `card show` on the step id. The refusal names the form and the open steps.
  it("card step <card> <move word>: names the step id and the flag form; nothing moves", async () => {
    const env = world();
    const { id } = seeded(env);
    let r = await run(env, ["card", "step", id, "done", "--proof", "dug"]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.s.err, [
      `usage: the step id comes first, then the move as a flag: card step ${id} s1 --done --proof "<check>" (open steps: s1 going); nothing was written`,
    ]);
    assert.equal(cardsOf(env)[0].steps[0].state, "going");
    r = await run(env, ["card", "step", "t-nosuch", "parked"]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.s.err, [
      'usage: the step id comes first, then the move as a flag: card step t-nosuch <step> --parked --waits-for "<what>" (`card show t-nosuch` lists its steps); nothing was written',
    ]);
  });

  it("card step moves: a ticket moves only its own steps on a shared card", async () => {
    const env = world();
    const { id } = seeded(env);
    let r = await run(env, [
      "card",
      "step",
      id,
      "add",
      "--label",
      "Rake",
      "--ask",
      "rake it",
      "--ticket",
      "tinker:tkb",
    ]);
    assert.equal(r.code, 0);
    const tka = world({ caller: "tinker:tka" });
    r = await run(tka, ["card", "step", id, "s2", "--claimed"]);
    assert.equal(r.code, 2);
    assert.match(r.s.err[0], /^step s2 belongs to another ticket/);
    assert.equal(cardsOf(env)[0].steps[1].state, "going");
    r = await run(tka, ["card", "step", id, "s1", "--claimed"]);
    assert.equal(r.code, 0);
  });

  it("card step moves: a ticket goes, claims, parks and needs; only the butler marks done (with proof) and counts again", async () => {
    const env = world();
    const { id, step } = seeded(env);
    const tka = world({ caller: "tinker:tka" });
    const stepNow = () => cardsOf(env)[0].steps[0];
    let r = await run(tka, ["card", "step", id, step, "--claimed"]);
    assert.equal(r.code, 0);
    assert.equal(r.s.out[0], `step s1 of the card ${id}: claimed`);
    assert.equal(stepNow().proof, null);
    // FORK 2026-12-25: a claim may carry its own short proof note.
    r = await run(tka, [
      "card",
      "step",
      id,
      step,
      "--claimed",
      "--proof",
      "dug, photo in the card link",
    ]);
    assert.equal(r.code, 0);
    assert.equal(stepNow().state, "claimed");
    assert.equal(stepNow().proof, "dug, photo in the card link");
    r = await run(tka, ["card", "step", id, step, "--done", "--proof", "dug"]);
    assert.equal(r.code, 2);
    assert.deepEqual(r.s.err, [
      "only the butler marks a step done: say `claimed` and what you checked",
    ]);
    r = await run(tka, ["card", "step", id, step, "--again"]);
    assert.equal(r.code, 2);
    r = await run(tka, [
      "card",
      "step",
      id,
      step,
      "--parked",
      "--waits-for",
      "the frost to pass",
      "--until",
      "2026-12-06 09:00",
    ]);
    assert.equal(r.code, 0);
    assert.equal(stepNow().waitsFor, "the frost to pass");
    assert.equal(stepNow().until, new Date(2026, 11, 6, 9, 0).getTime());
    r = await run(tka, ["card", "step", id, step, "--parked"]);
    assert.equal(r.code, 1);
    r = await run(tka, ["card", "step", id, step, "--needs", "n-none"]);
    assert.equal(r.code, 1);
    assert.match(r.s.err[0], /^no item n-none on the panel of the area Garden/);
    const item = addItem(
      pendingDirFor(env.TINKER_UI_STATE),
      {
        area: "garden",
        ticket: TKA_KEY,
        title: "Which compost",
        why: "Two kinds are at hand.",
        options: [
          { label: "Leaf", text: "Leaf" },
          { label: "Horse", text: "Horse" },
        ],
        recommended: null,
        by: TKA_KEY,
      },
      NOW,
    ).item;
    r = await run(tka, ["card", "step", id, step, "--needs", item.id]);
    assert.equal(r.code, 0);
    assert.equal(stepNow().state, "needs-you");
    assert.equal(stepNow().need, item.id);
    r = await run(env, ["card", "step", id, step, "--done"]);
    assert.equal(r.code, 1);
    assert.match(r.s.err[0], /^refused: a step is done only with --proof/);
    r = await run(env, [
      "card",
      "step",
      id,
      step,
      "--done",
      "--proof",
      "the beds are dug, seen on the photo",
    ]);
    assert.equal(r.code, 0);
    assert.equal(stepNow().state, "done");
    assert.equal(typeof cardsOf(env)[0].doneAt, "number");
    r = await run(env, ["card", "step", id, step, "--again", "dig the north beds again, deeper"]);
    assert.equal(r.code, 0);
    assert.equal(r.s.out[0], "repeat of step s1 (asked 2×), going");
    assert.equal(stepNow().ask, "dig the north beds again, deeper");
    assert.equal(cardsOf(env)[0].doneAt, null);
    for (const argv of [
      ["card", "step", id, step],
      ["card", "step", id, step, "--going", "--claimed"],
      ["card", "step", id, step, "--going", "--proof", "x"],
      ["card", "step", id, step, "--claimed", "--waits-for", "x"],
    ]) {
      assert.equal((await run(env, argv)).code, 1, argv.join(" "));
    }
  });

  it("card say, link, drop and reopen: the butler's; a ticket sets only the link of its own card", async () => {
    const env = world();
    const { id } = seeded(env);
    const tka = world({ caller: "tinker:tka" });
    let r = await run(env, [
      "card",
      "say",
      id,
      "The beds are half dug.",
      "--link",
      "picture|Photo|https://x.example/p.jpg",
    ]);
    assert.equal(r.code, 0);
    assert.equal(cardsOf(env)[0].line, "The beds are half dug.");
    assert.equal(cardsOf(env)[0].link.kind, "picture");
    r = await run(env, ["card", "say", id, "a".repeat(141)]);
    assert.equal(r.code, 1);
    assert.match(r.s.err[0], /the sentence is 141 characters, 140 at most/);
    for (const argv of [
      ["card", "say", id, "Mine."],
      ["card", "drop", id, "--why", "x"],
      ["card", "reopen", id, "--why", "x"],
    ]) {
      r = await run(tka, argv);
      assert.equal(r.code, 2, argv.join(" "));
      assert.match(r.s.err[0], /^only the butler/);
    }
    r = await run(tka, ["card", "link", id, "doc|Bed plan|~/plans/beds.pdf"]);
    assert.equal(r.code, 0);
    assert.equal(cardsOf(env)[0].link.href, "~/plans/beds.pdf");
    const other = seeded(env, { ticket: null, title: "Shed" });
    r = await run(tka, ["card", "link", other.id, "doc|x|/x"]);
    assert.equal(r.code, 2);
    // FORK 2026-12-14: a card on the board with an open step is reopened by restarting that step's quiet clock.
    setStep(boardOf(env), "garden", id, "s1", { state: "going" }, NOW - 3_600_000);
    assert.equal(cardsOf(env)[0].steps[0].changedAt, NOW - 3_600_000);
    r = await run(env, ["card", "reopen", id, "--why", "he wants it"]);
    assert.equal(r.code, 0);
    assert.match(r.s.out.at(-1), /the quiet clock of s1 starts again now\)$/);
    assert.equal(cardsOf(env)[0].steps[0].changedAt, NOW);
    dismissCard(boardOf(env), "garden", id, NOW - 60_000);
    r = await run(env, ["card", "reopen", id, "--why", "the frost date moved"]);
    assert.equal(r.code, 0);
    assert.match(r.s.out.at(-1), /\(it was dismissed; the quiet clock of s1 starts again now\)$/);
    assert.equal(cardsOf(env)[0].dismissedAt, null);
    assert.deepEqual(cardsOf(env)[0].reopened.at(-1).why, "the frost date moved");
    r = await run(env, ["card", "drop", other.id, "--why", "made twice"]);
    assert.equal(r.code, 0);
    assert.equal(findCard(boardOf(env), other.id).card.dropped.why, "made twice");
    assert.equal((await run(env, ["card", "drop", other.id])).code, 1);
    // A card dropped by mistake comes back with reopen; a finished card on the board has nothing to reopen.
    r = await run(env, ["card", "reopen", other.id, "--why", "it was not a mistake"]);
    assert.equal(r.code, 0);
    assert.match(
      r.s.out.at(-1),
      /\(it was dropped by mistake; the quiet clock of s1 starts again now\)$/,
    );
    assert.equal(findCard(boardOf(env), other.id).card.dropped, null);
    setStep(boardOf(env), "garden", other.id, "s1", { state: "done", proof: "seen" }, NOW);
    r = await run(env, ["card", "reopen", other.id, "--why", "again"]);
    assert.equal(r.code, 1);
    assert.match(r.s.err[0], /nothing to reopen/);
  });

  it("card list: one line per open card; --all adds done and dismissed; --json gives the feed cards", async () => {
    const env = world();
    const a = seeded(env);
    const b = seeded(env, { title: "Shed" });
    setStep(boardOf(env), "garden", b.id, b.step, { state: "done", proof: "built" }, NOW);
    const c = seeded(env, { title: "Pond" });
    dismissCard(boardOf(env), "garden", c.id, NOW);
    let r = await run(env, ["card", "list"]);
    assert.deepEqual(r.s.out, [`${a.id} | going | North beds | 1 open step | no line`]);
    r = await run(env, ["card", "list", "--all"]);
    assert.equal(r.s.out.length, 3);
    assert.ok(r.s.out.includes(`${b.id} | done | Shed | 0 open steps | no line`));
    assert.ok(r.s.out.includes(`${c.id} | dismissed | Pond | 1 open step | no line`));
    r = await run(env, ["card", "list", "--json"]);
    const doc = JSON.parse(r.s.out[0]);
    assert.equal(doc.area, "garden");
    assert.deepEqual(
      doc.cards.map((x) => x.id),
      [a.id],
    );
    assert.equal(doc.cards[0].steps[0].dropped, null);
    r = await run(world({ caller: "tinker:tka" }), ["card", "list"]);
    assert.equal(r.code, 0);
  });

  // FORK 2026-12-16: one card's steps in one call (a root read them through `card list --json` and a parser).
  it("card show: the card line, then one line per step; an unknown id fails", async () => {
    const env = world();
    const a = seeded(env);
    let r = await run(env, ["card", "show", a.id]);
    assert.equal(r.code, 0, r.s.err.join("\n"));
    assert.equal(r.s.out[0], `${a.id} | going | North beds | 1 open step | no line`);
    assert.equal(r.s.out.length, 2);
    assert.match(r.s.out[1], new RegExp(`^  ${a.step} \\| going \\| `));
    assert.doesNotMatch(r.s.out[1], /waits for/);
    // FORK 2026-12-24: a parked step says what it waits for, so a proof brief can ask for that very case.
    const waitsFor = "a real frost on the open beds";
    const until = new Date(2026, 11, 8, 9, 0).getTime();
    setStep(boardOf(env), "garden", a.id, a.step, { state: "parked", waitsFor, until }, NOW);
    r = await run(env, ["card", "show", a.id]);
    assert.match(
      r.s.out[1],
      / \| ticket: .+ \| waits for: a real frost on the open beds until 2026-12-08 09:00$/,
    );
    setStep(boardOf(env), "garden", a.id, a.step, { state: "parked", waitsFor }, NOW);
    r = await run(env, ["card", "show", a.id]);
    assert.match(r.s.out[1], / \| waits for: a real frost on the open beds$/);
    r = await run(env, ["card", "show", "t-nope"]);
    assert.equal(r.code, 1);
  });

  // FORK 2026-12-14 (stuck guard): every stuck step of an area, and the blue sweep into any area's root.
  it("card stuck: lists the claimed step; a ticket reads only its own area; --send goes from the root", async () => {
    const env = world();
    const a = seeded(env);
    setStep(boardOf(env), "garden", a.id, a.step, { state: "claimed" }, NOW);
    let r = await run(env, ["card", "stuck"]);
    assert.equal(r.code, 0);
    assert.match(r.s.out[0], /^garden: 1 stuck · 1 to check · 0 stopped · 0 overdue · 0 backfill$/);
    assert.match(r.s.out[1], new RegExp(`^- ${a.id} · ${a.step} · check · `));
    r = await run(world({ caller: "tinker:tka" }), ["card", "stuck", "garage"]);
    assert.equal(r.code, 2);
    r = await run(world({ caller: "tinker:tka" }), ["card", "stuck", "--send"]);
    assert.equal(r.code, 2);
    r = await run(env, ["card", "stuck", "--send"]);
    assert.equal(r.code, 0);
    const sends = r.s.calls.filter((c) => c.method === "sessions.send");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].params.key, ROOT1);
    assert.equal(sends[0].params.fromSessionKey, ROOT1);
    assert.match(sends[0].params.message, /^⟦AGENT:⏰ Reminder⟧ stuck sweep: 1 to check/);
    assert.equal((await run(env, ["list", "--send"])).code, 1);
  });

  it("send --ask on a new ticket makes a card titled from the ticket and a going step", async () => {
    const env = world();
    const { s, code } = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "dig the north beds before the frost comes"],
      sent,
    );
    assert.equal(code, 0);
    const card = cardsOf(env)[0];
    assert.equal(card.title, "Beds");
    assert.equal(card.steps[0].state, "going");
    assert.equal(card.steps[0].label, "dig the north beds before the frost comes");
    assert.deepEqual(card.steps[0].ticket, { key: TKA_KEY, title: "Beds" });
    assert.ok(s.out.includes(`card ${card.id} step s1`));
    assert.equal(s.out.at(-1), "busy beside it: none");
  });

  it("send --ask goes on the ticket's open card, a named card, or a new card", async () => {
    const env = world();
    const a = seeded(env);
    let r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "water the south lawn tonight"],
      sent,
    );
    assert.ok(r.s.out.includes(`card ${a.id} step s2`));
    const b = seeded(env, { ticket: null, title: "Shed" });
    r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "paint the shed door green", "--card", b.id],
      sent,
    );
    assert.ok(r.s.out.includes(`card ${b.id} step s2`));
    r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "order seeds for spring", "--card-new", "Seeds"],
      sent,
    );
    const c = cardsOf(env).find((x) => x.title === "Seeds");
    assert.ok(r.s.out.includes(`card ${c.id} step s1`));
    assert.equal(c.steps[0].ticket.key, TKA_KEY);
    for (const argv of [
      ["send", "tinker:tka", brief(), "--ask", "x", "--card", b.id, "--card-new", "Y"],
      ["send", "tinker:tka", brief(), "--step", "s1", "--card", b.id],
      ["send", "tinker:tka", brief(), "--again"],
      ["send", "tinker:tka", brief(), "--card-new", "Y"],
      ["send", "tinker:tka", brief(), "--card", b.id],
    ]) {
      assert.equal((await run(env, argv, sent)).code, 1, argv.join(" "));
    }
  });

  // 2026-12-18: a worker's name follows the last task handed to it (the card its send carries), never a notice.
  it("send names the ticket after the card it carries; no card or the same name leaves it", async () => {
    const env = world();
    const named = (name) => {
      const f = path.join(env.OPENCLAW_STATE_DIR, "agents", "main", "sessions", "sessions.json");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ [TKA_KEY]: { cookiePhrase: name } }));
    };
    const patches = (s) =>
      s.calls.filter((c) => c.method === "sessions.patch").map((c) => c.params);
    named("🌱 Beds");
    const b = seeded(env, { ticket: null, title: "Shed door" });
    let r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "paint it green", "--card", b.id],
      sent,
    );
    assert.equal(r.code, 0);
    assert.deepEqual(patches(r.s), [
      { key: TKA_KEY, cookiePhrase: "🌱 Shed door", cookiePhraseUserSet: true },
    ]);
    assert.ok(r.s.out.includes('name: "🌱 Shed door" (send)'));
    r = await run(
      env,
      [
        "send",
        "tinker:tka",
        brief(),
        "--ask",
        "order seeds",
        "--card-new",
        "Spring seeds",
        "--icon",
        "🌾",
      ],
      sent,
    );
    assert.deepEqual(patches(r.s), [
      { key: TKA_KEY, cookiePhrase: "🌾 Spring seeds", cookiePhraseUserSet: true },
    ]);
    r = await run(env, ["send", "tinker:tka", brief(), "--ask", "water the lawn"], sent);
    assert.deepEqual(patches(r.s), []);
    named("🌱 Shed door");
    r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "a second coat", "--card", b.id],
      sent,
    );
    assert.deepEqual(patches(r.s), []);
    assert.ok(r.s.out.includes('name: kept "🌱 Shed door" (send: same task subject)'));
    // An older card copied the ticket's label: its key suffix never reaches the name.
    const c = seeded(env, { ticket: null, title: "Pond pump tka" });
    r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "fix the pump", "--card", c.id],
      sent,
    );
    assert.equal(patches(r.s)[0].cookiePhrase, "🌱 Pond pump");
    // A card another worker also works on names neither of them.
    const d = seeded(env, { ticket: { key: TKB_KEY, title: "Tools" }, title: "Garden season" });
    r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "rake leaves", "--card", d.id],
      sent,
    );
    assert.deepEqual(patches(r.s), []);
    assert.ok(r.s.out.includes("name: kept (send: the card is shared with other workers)"));
  });

  it("a repeat counts on its step: --step --again, and an ask that shares most of its words", async () => {
    const env = world();
    const a = seeded(env);
    setStep(boardOf(env), "garden", a.id, a.step, { state: "done", proof: "dug" }, NOW);
    let r = await run(
      env,
      ["send", "tinker:tka", brief(), "--card", a.id, "--step", a.step, "--again"],
      sent,
    );
    assert.equal(r.code, 0);
    assert.ok(r.s.out.includes("repeat of step s1 (asked 2×)"));
    assert.equal(cardsOf(env)[0].steps[0].state, "going");
    r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "please dig those north beds before frost"],
      sent,
    );
    assert.ok(r.s.out.includes("repeat of step s1 (asked 3×)"));
    assert.ok(r.s.out.includes(`card ${a.id} step s1`));
    assert.equal(cardsOf(env)[0].steps.length, 1);
  });

  it("FORK 2026-12-20: a repeat sent to another ticket moves the step to it (the sweep reads that one)", async () => {
    const env = world();
    const a = seeded(env, { ticket: { key: TKB_KEY, title: "Tools" } });
    const r = await run(
      env,
      ["send", "tinker:tka", brief(), "--card", a.id, "--step", a.step, "--again"],
      sent,
    );
    assert.equal(r.code, 0);
    assert.ok(r.s.out.includes("repeat of step s1 (asked 2×)"));
    assert.equal(cardsOf(env)[0].steps[0].ticket.key, TKA_KEY);
  });

  it("an ask for a card he dismissed reopens that same card, then attaches", async () => {
    const env = world();
    const a = seeded(env);
    dismissCard(boardOf(env), "garden", a.id, NOW - 600_000);
    let r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "dig the north beds, before the frost"],
      sent,
    );
    assert.ok(r.s.out.includes(`reopened card ${a.id} (he dismissed it ${hm(NOW - 600_000)})`));
    assert.ok(r.s.out.includes("repeat of step s1 (asked 2×)"));
    assert.equal(cardsOf(env).length, 1);
    assert.equal(cardsOf(env)[0].reopened.at(-1).why, "he asked again");
    dismissCard(boardOf(env), "garden", a.id, NOW - 60_000);
    r = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "plant tulips", "--card", a.id],
      sent,
    );
    assert.ok(r.s.out.includes(`reopened card ${a.id} (he dismissed it ${hm(NOW - 60_000)})`));
    assert.ok(r.s.out.includes(`card ${a.id} step s2`));
  });

  it("a board that cannot be written never fails the send", async () => {
    const env = world();
    fs.writeFileSync(boardOf(env), "not a dir");
    const { s, code } = await run(
      env,
      ["send", "tinker:tka", brief(), "--ask", "dig the beds"],
      sent,
    );
    assert.equal(code, 0);
    assert.match(s.out[0], /^sent to agent:main:tinker:tka/);
    assert.ok(s.out.some((l) => /^board: not written \(.+\)$/.test(l)));
    assert.equal(s.out.at(-1), "busy beside it: none");
    assert.equal(s.calls.filter((c) => c.method === "sessions.send").length, 1);
  });

  describe("the sweep's board section", () => {
    const rowOf = (updatedAt, live = false) => ({
      "sessions.list": { sessions: [{ key: TKA_KEY, updatedAt, run: { live } }] },
      "chat.history": { messages: [{ role: "assistant", content: "Digging." }] },
    });
    const sweep = async (env, answers, longjobRoot) => {
      const s = stubs(env, answers);
      if (longjobRoot) {
        s.deps.longjobRoot = longjobRoot;
      }
      assert.equal(await main(["sweep"], s.deps), 0);
      return s.out;
    };

    it("prints a dropped step first: amber at 31 min, red at 2 h, none while busy or a job runs", async () => {
      const env = world();
      const a = seeded(env, { ago: 5 * 3_600_000 });
      let out = await sweep(env, rowOf(NOW - 31 * 60_000));
      assert.deepEqual(out.slice(0, 2), [
        `⚠ dropped amber 31 min | ${a.id} North beds | s1 Dig the north beds | ${TKA_KEY}`,
        "board: 1 cards, 1 open steps, 1 dropped",
      ]);
      assert.match(out[2], /^sweep of the area Garden/);
      out = await sweep(env, rowOf(NOW - 2 * 3_600_000));
      assert.equal(
        out[0],
        `⚠ dropped red 2 h | ${a.id} North beds | s1 Dig the north beds | ${TKA_KEY}`,
      );
      out = await sweep(env, rowOf(NOW - 3 * 3_600_000, true));
      assert.equal(out[0], "board: 1 cards, 1 open steps, 0 dropped");
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "lj-board-"));
      fs.mkdirSync(path.join(root, "lj-y"));
      fs.writeFileSync(
        path.join(root, "lj-y", "state.json"),
        JSON.stringify({ status: "running", session: TKA_KEY }),
      );
      out = await sweep(env, rowOf(NOW - 3 * 3_600_000), root);
      assert.equal(out[0], "board: 1 cards, 1 open steps, 0 dropped");
      fs.rmSync(root, { recursive: true });
    });

    it("lists the longest quiet first", async () => {
      const env = world();
      const a = seeded(env, { ago: 5 * 3_600_000 });
      const b = seeded(env, { ago: 4 * 3_600_000, ticket: null, title: "Shed" });
      const out = await sweep(env, rowOf(NOW - 40 * 60_000));
      assert.deepEqual(out.slice(0, 3), [
        `⚠ dropped red 4 h | ${b.id} Shed | s1 Dig the north beds | no ticket`,
        `⚠ dropped amber 40 min | ${a.id} North beds | s1 Dig the north beds | ${TKA_KEY}`,
        "board: 2 cards, 2 open steps, 2 dropped",
      ]);
    });

    it("says an empty board while a ticket works is to be filled", async () => {
      const out = await sweep(world(), rowOf(NOW - 60_000, true));
      assert.equal(
        out[0],
        "board: empty while tickets have open work: fill it from this sweep (contract rule 6)",
      );
    });

    it("prints what he dismissed and discussed since the previous sweep, once", async () => {
      const env = world();
      const dir = boardOf(env);
      const gone = seeded(env, { title: "Pond" });
      addStep(
        dir,
        "garden",
        gone.id,
        { label: "Pump", ask: "fix the pump", ticket: { key: TKB_KEY, title: "Tools" } },
        NOW,
      );
      const kept = seeded(env, { ticket: { key: TKB_KEY, title: "Tools" }, title: "Shed" });
      dismissCard(dir, "garden", gone.id, NOW - 10 * 60_000);
      noteDiscussed(dir, "garden", kept.id, "s1", NOW - 5 * 60_000);
      noteDiscussed(dir, "garden", kept.id, null, NOW - 4 * 60_000);
      const busy = {
        "sessions.list": { sessions: [{ key: TKB_KEY, updatedAt: NOW, run: { live: true } }] },
      };
      let out = await sweep(env, busy);
      assert.deepEqual(out.slice(0, 4), [
        `✋ dismissed by him ${hm(NOW - 10 * 60_000)} | ${gone.id} | Pond | stop: ${TKA_KEY} | keep: ${TKB_KEY}`,
        `💬 discussed by him ${hm(NOW - 5 * 60_000)} | ${kept.id} step s1 | Shed`,
        `💬 discussed by him ${hm(NOW - 4 * 60_000)} | ${kept.id} | Shed`,
        "board: 1 cards, 1 open steps, 0 dropped",
      ]);
      out = await sweep(env, busy);
      assert.equal(out[0], "board: 1 cards, 1 open steps, 0 dropped");
    });

    it("ends with the cards that need a sentence: missing, then stale after a change, gone once said", async () => {
      const env = world();
      const dir = boardOf(env);
      const a = seeded(env, { ago: 60 * 60_000 });
      const busy = {
        "sessions.list": { sessions: [{ key: TKA_KEY, updatedAt: NOW, run: { live: true } }] },
      };
      let out = await sweep(env, busy);
      const at = out.findIndex((l) => l.startsWith("📝"));
      assert.deepEqual(out.slice(at), [
        `📝 summary missing | ${a.id} | North beds | done 0/1 | changed ${hm(NOW - 60 * 60_000)}`,
        "   open: Dig the north beds (going)",
        out.at(-1),
      ]);
      assert.match(out.at(-1), /^→ write each with `card say <card> "<the outcome first/);
      sayCard(dir, "garden", a.id, { line: "Digging the north beds." }, NOW - 30 * 60_000);
      out = await sweep(env, busy);
      assert.equal(
        out.some((l) => l.startsWith("📝") || l.startsWith("→ write")),
        false,
      );
      setStep(
        dir,
        "garden",
        a.id,
        a.step,
        { state: "done", proof: "photo of the dug beds" },
        NOW - 10 * 60_000,
      );
      out = await sweep(env, busy);
      assert.deepEqual(
        out.filter((l) => l.startsWith("📝") || l.startsWith("   ")),
        [
          `📝 summary stale (said ${hm(NOW - 30 * 60_000)}: "Digging the north beds.") | ${a.id} | North beds | finished | changed ${hm(NOW - 10 * 60_000)}`,
          "   done: Dig the north beds | proof: photo of the dug beds",
          "   changed since: Dig the north beds -> done",
        ],
      );
    });
  });
});

// 2026-12-15: the mega-chat hands a new subject over in ONE call (open, then send), so that its first tool call on
// an ask is the hand-over (one area root on Astra 6.3 spent 81-307 s and 10-29 calls per ask before handing anything over).
describe("delegate", () => {
  const brief = (text = "Check the soil, then report.") => {
    const f = path.join(dir, "brief.md");
    fs.writeFileSync(f, text);
    return f;
  };

  it("opens a ticket and sends it the brief in one call", async () => {
    const env = world();
    const s = stubs(env, {
      "sessions.create": (p) => ({ ok: true, key: p.key }),
      "sessions.send": { runId: "r1" },
    });
    assert.equal(
      await main(["delegate", "Prune the roses", brief(), "--ask", "prune the roses"], s.deps),
      0,
    );
    const methods = s.calls.map((c) => c.method);
    assert.equal(methods[0], "sessions.create");
    assert.ok(methods.includes("sessions.send"));
    const key = s.calls[0].params.key;
    const sent = s.calls.find((c) => c.method === "sessions.send");
    assert.equal(sent.params.key, key);
    assert.equal(sent.params.fromSessionKey, ROOT1);
    assert.match(sent.params.message, /Check the soil, then report\.$/);
    assert.ok(s.out.some((l) => l.startsWith(`sent to ${key}`)));
    assert.equal(isTicketOf(loadContext(pathsFrom(env)), key, ROOT1), true);
  });

  it("opens nothing when the brief is missing or empty", async () => {
    for (const file of [path.join(dir, "nope.md"), brief("  \n")]) {
      const s = stubs(world(), { "sessions.create": (p) => ({ ok: true, key: p.key }) });
      assert.equal(await main(["delegate", "X", file, "--ask", "x"], s.deps), 1);
      assert.equal(s.calls.length, 0);
      assert.match(s.err[0], /no ticket was opened$/);
    }
  });

  it("needs --ask, his words, so the report has its title", async () => {
    const s = stubs(world());
    assert.equal(await main(["delegate", "X", brief()], s.deps), 1);
    assert.equal(s.calls.length, 0);
  });
});

// 2026-12-19: the IE3 vendor-block worker was sent the PLC work order another ticket had received two minutes
// before, and started on the plant PLC. A brief is written for one ticket.
describe("one brief, one ticket", () => {
  const PLC =
    "WORK ORDER 1/1\n\nHis words: Have NX2 connect to the PLC and extract as much information as we can from it.\n\n" +
    "Do:\n- From NX2, connect to the real PLC and upload the blocks to a folder we keep. Read only.\n" +
    "Return: what was extracted, with the call that produced it.";
  const file = (text = PLC, name = "brief.md") => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, text);
    return f;
  };
  const sendTo = async (key, f, env = world()) => {
    const s = stubs(env, {
      "sessions.create": (p) => ({ ok: true, key: p.key }),
      "sessions.send": { runId: "r1" },
    });
    return { s, code: await main(["send", key, f], s.deps) };
  };

  it("refuses a brief that already went to another ticket, before any call and before any wake", async () => {
    assert.equal((await sendTo("tinker:tka", file())).code, 0);
    const { s, code } = await sendTo("tinker:tkb", file());
    assert.equal(code, 1);
    assert.equal(s.calls.length, 0);
    assert.equal(s.arms.length, 0);
    assert.match(
      s.err[0],
      /^this brief already went to agent:main:tinker:tka \(Beds\) at \d\d:\d\d: a brief is written for one ticket, and nothing was sent\. Write this ticket its own brief/,
    );
  });

  it("sends the same brief to the same ticket again", async () => {
    assert.equal((await sendTo("tinker:tka", file())).code, 0);
    assert.equal((await sendTo("tinker:tka", file())).code, 0);
  });

  it("sends a brief written for the second ticket, and short lines to both", async () => {
    assert.equal((await sendTo("tinker:tka", file())).code, 0);
    assert.equal(
      (await sendTo("tinker:tkb", file(`${PLC}\nThis part is yours: the IE3 hold.`))).code,
      0,
    );
    assert.equal((await sendTo("tinker:tka", file("Stop: he cancelled this."))).code, 0);
    assert.equal((await sendTo("tinker:tkb", file("Stop: he cancelled this."))).code, 0);
  });

  it("forgets a brief after a day", async () => {
    const env = world();
    const sent = pathsFrom(env).sent;
    fs.mkdirSync(path.dirname(sent), { recursive: true });
    const old = { root: ROOT1, key: "agent:main:tinker:tka", at: NOW - 25 * 60 * 60_000 };
    const hash = crypto.createHash("sha256").update(PLC.trim()).digest("hex").slice(0, 16);
    fs.writeFileSync(sent, JSON.stringify({ sent: [{ ...old, hash }] }));
    assert.equal((await sendTo("tinker:tkb", file(), env)).code, 0);
  });

  it("delegate refuses a brief that already went to a ticket, and opens nothing", async () => {
    assert.equal((await sendTo("tinker:tka", file())).code, 0);
    const s = stubs(world(), { "sessions.create": (p) => ({ ok: true, key: p.key }) });
    assert.equal(await main(["delegate", "PLC read", file(), "--ask", "read the PLC"], s.deps), 1);
    assert.equal(s.calls.length, 0);
    assert.match(s.err[0], /a brief is written for one ticket, and no ticket was opened\./);
  });
});
