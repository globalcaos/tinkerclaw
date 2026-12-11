#!/usr/bin/env node
/**
 * Self-test of real-proxy.mjs's scratch door (2026-12-06), no browser: the proxy runs against
 * fake-gateway.mjs under a throwaway HOME (its own openclaw.json and token), so it can neither read
 * the real token nor reach a real gateway. Checks that without --scratch no chat.send goes upstream;
 * that with it only the scratch key's chat.send does, and the reply's events come back; that any
 * other key is refused and logged; that a bad --scratch value stops the start; and that the token
 * is never printed. FORK 2026-12-06 (pending decisions): with --desk, the desk file, /api/pending, its answer route
 * and the `pending` event answer through the store's code; a chat.send to the desk's mega-chat root is refused and
 * logged; a desk under ~/.openclaw stops the start; without --desk those routes answer as before. FORK 2026-12-06
 * (need dismiss, C8): with --desk, POST /api/pending/dismiss dismisses and puts back through the store's code, the
 * stream says so, the log has one line per POST, and nothing reaches the gateway; without --desk it is not served.
 *
 *   node scratch-selftest.mjs      exit 1 on any failure
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WebSocket = createRequire(new URL("../../../package.json", import.meta.url))("ws");
const KEY = "agent:main:tinker:scratch-abc123";
const TOKEN = "selftest-token-must-never-print";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-selftest-"));
fs.mkdirSync(path.join(tmp, ".openclaw"));
fs.writeFileSync(
  path.join(tmp, ".openclaw", "openclaw.json"),
  JSON.stringify({ gateway: { auth: { token: TOKEN } } }),
);

const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(what);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });

const portFile = path.join(tmp, "port");
const fake = spawn(
  process.execPath,
  [path.join(HERE, "fake-gateway.mjs"), "--port", "0", "--port-file", portFile, "--step-ms", "50"],
  { stdio: "ignore" },
);
let fakePort = 0;
const fakeLog = async () => (await fetch(`http://127.0.0.1:${fakePort}/__fake/log`)).json();

/** Starts the proxy; resolves when it listens or exits, with its output so far. */
async function startProxy(extra) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      path.join(HERE, "real-proxy.mjs"),
      "--port",
      String(port),
      "--log",
      path.join(tmp, "reads.jsonl"),
      ...extra,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        TINKER_GATEWAY_PORT: String(fakePort),
        TINKER_PROD_PORT: "9",
      },
    },
  );
  const out = { text: "", code: null };
  child.stdout.on("data", (c) => (out.text += c));
  child.stderr.on("data", (c) => (out.text += c));
  child.on("exit", (code) => (out.code = code));
  for (let i = 0; i < 50 && out.code === null && !out.text.includes("real-data proxy on"); i++)
    await sleep(100);
  return { child, port, out };
}

/** A page-side client: the handshake, then req() and the events it saw. */
async function pageClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const events = [];
  const pending = new Map();
  let n = 0;
  ws.on("message", (raw) => {
    const f = JSON.parse(String(raw));
    if (f.type === "res") pending.get(f.id)?.(f);
    else if (f.type === "event" && f.event !== "connect.challenge") events.push(f);
  });
  await new Promise((r) => ws.on("open", r));
  const req = (method, params) =>
    new Promise((ok) => {
      const id = `p${++n}`;
      pending.set(id, ok);
      ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
  await req("connect", {});
  return { ws, req, events };
}
const sent = (log, method) => log.requests.filter((r) => r.method === method);

// ── the desk door (--desk) ──
const STORE = path.join(HERE, "../../../scripts/pending-decisions.mjs");
const ROOT = "agent:main:tinker:scratch-root-abcdef12";
/** The store's addItem run in a child process, the way the ticket tool writes. */
const addFromOutside = (dir, input) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(pathToFileURL(STORE).href)}); console.log(JSON.stringify(m.addItem(...${JSON.stringify([dir, input, Date.now()])})));`,
      ],
      { encoding: "utf8" },
    ).trim(),
  );
/** A page's event stream: the `pending` events it got, parsed. */
function eventStream(port) {
  const got = [];
  const req = http.get({ host: "127.0.0.1", port, path: "/api/ui-events?have=x" }, (res) => {
    got.type = res.headers["content-type"];
    let buf = "";
    res.on("data", (c) => {
      buf += c;
      let at;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const ev = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (ev) got.push({ event: ev, data: data ? JSON.parse(data) : null });
      }
    });
  });
  req.on("error", () => {});
  return { got, close: () => req.destroy() };
}
const getJson = async (port, p, init) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, init);
  const type = r.headers.get("content-type") ?? "";
  return { status: r.status, type, body: type.includes("json") ? await r.json() : await r.text() };
};

try {
  for (let i = 0; i < 50 && !fs.existsSync(portFile); i++) await sleep(100);
  fakePort = Number(fs.readFileSync(portFile, "utf-8"));

  // ── without --scratch: as before, nothing writes ──
  {
    const { child, port, out } = await startProxy([]);
    check(
      out.text.trim() === `real-data proxy on http://127.0.0.1:${port}/tinker/ (events off)`,
      "without --scratch the proxy starts as before",
      out.text.trim(),
    );
    const page = await pageClient(port);
    const h = await page.req("chat.history", { sessionKey: KEY, limit: 50 });
    const s = await page.req("chat.send", { sessionKey: KEY, message: "hi", idempotencyKey: "k0" });
    const sub = await page.req("sessions.subscribe", {});
    const log = await fakeLog();
    check(h.ok && sent(log, "chat.history").length === 1, "chat.history is forwarded");
    check(
      !s.ok &&
        s.error?.message === "harness: chat.send not forwarded" &&
        sent(log, "chat.send").length === 0,
      "chat.send is answered locally and never reaches the gateway",
      s.error?.message,
    );
    check(sub.ok && sent(log, "sessions.subscribe").length === 0, "sessions.subscribe stays local");
    check(
      JSON.stringify(log.connects.at(-1)?.params?.scopes) === '["operator.read"]',
      "the upstream socket asks for operator.read only",
      JSON.stringify(log.connects.at(-1)?.params?.scopes),
    );
    page.ws.close();
    child.kill();
    await fetch(`http://127.0.0.1:${fakePort}/__fake/reset`, { method: "POST" });
  }

  // ── with --scratch: the scratch key's chat.send only ──
  {
    const { child, port, out } = await startProxy(["--scratch", KEY]);
    check(
      out.text.includes(`(events on, scratch door ${KEY})`),
      "with --scratch it says the door is open and events are on",
      out.text.trim(),
    );
    const page = await pageClient(port);
    await page.req("sessions.subscribe", {});
    const prompt = `Test of the choice buttons, nothing to do. Reply with only this block and no other text:\n\n\`\`\`choices\n? Which colour?\n* Blue => I pick blue.\nGreen => I pick green.\n\`\`\``;
    const ok = await page.req("chat.send", {
      sessionKey: KEY,
      message: prompt,
      idempotencyKey: "run-1",
    });
    const other = await page.req("chat.send", {
      sessionKey: "agent:main:main",
      message: "must not go",
      idempotencyKey: "x1",
    });
    const short = await page.req("chat.send", {
      sessionKey: "tinker:scratch-abc123",
      message: "nor this",
      idempotencyKey: "x2",
    });
    const patch = await page.req("sessions.patch", { key: KEY, model: "x" });
    const abort = await page.req("chat.abort", { sessionKey: KEY });
    await sleep(600);
    const log = await fakeLog();
    const up = sent(log, "chat.send");
    check(
      ok.ok && ok.payload?.runId === "run-1" && ok.payload?.status === "started",
      "the scratch key's chat.send is forwarded and its ack comes back",
      JSON.stringify(ok.payload ?? ok.error),
    );
    check(
      up.length === 1 &&
        up[0].params.sessionKey === KEY &&
        up[0].params.message === prompt &&
        up[0].params.idempotencyKey === "run-1",
      "exactly one chat.send reached the gateway, unchanged",
      `${up.length} upstream`,
    );
    check(
      !other.ok &&
        /refused/.test(other.error?.message) &&
        !short.ok &&
        /refused/.test(short.error?.message),
      "chat.send for another key (agent:main:main, the short tinker:scratch-… form) is refused",
      `${other.error?.message} | ${short.error?.message}`,
    );
    check(
      !patch.ok &&
        !abort.ok &&
        sent(log, "sessions.patch").length === 0 &&
        sent(log, "chat.abort").length === 0,
      "sessions.patch and chat.abort stay local, even for the scratch key",
    );
    check(
      sent(log, "sessions.subscribe").length === 1,
      "sessions.subscribe is forwarded with the door open",
    );
    const finals = page.events.filter(
      (e) => e.event === "chat" && e.payload.runId === "run-1" && e.payload.state === "final",
    );
    check(
      page.events.some((e) => e.event === "chat" && e.payload.state === "delta") &&
        finals.length === 1 &&
        finals[0].payload.message.content[0].text.startsWith("```choices"),
      "the reply's delta and final events reach the page",
      `${page.events.length} events`,
    );
    check(
      JSON.stringify(log.connects.at(-1)?.params?.scopes) ===
        '["operator.read","operator.write"]' && log.connects.at(-1)?.params?.auth?.token === TOKEN,
      "the upstream socket asks for operator.write and uses the token from openclaw.json",
      JSON.stringify(log.connects.at(-1)?.params?.scopes),
    );
    const lines = out.text.split("\n");
    const fwd = lines.filter((l) => l.startsWith("harness: forward chat.send"));
    check(
      fwd.length === 1 &&
        fwd[0] === `harness: forward chat.send ${KEY} ${JSON.stringify(prompt.slice(0, 80))}`,
      "one log line for the forwarded write: method, key, first 80 characters",
      fwd[0],
    );
    check(
      lines.filter((l) => l.startsWith("harness: REFUSED chat.send")).length === 2,
      "each refused chat.send is logged",
    );
    check(!out.text.includes(TOKEN), "the token is never printed");
    console.log(out.text.trim().replace(/^/gm, "    | "));
    page.ws.close();
    child.kill();
  }

  // ── without --desk: the desk routes answer as before ──
  {
    const { child, port } = await startProxy(["--scratch", KEY]);
    const pend = await getJson(port, "/api/pending");
    const state = await getJson(port, "/api/ui-state");
    const dis = await getJson(port, "/api/pending/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ area: "scratch", id: "n-x", dismissed: true }),
    });
    check(
      !pend.type.includes("json") && !state.type.includes("json") && !dis.type.includes("json"),
      "without --desk, /api/pending, /api/pending/dismiss and /api/ui-state are not answered by a store or a desk",
      `${pend.status} ${pend.type} | ${dis.status} ${dis.type} | ${state.status} ${state.type}`,
    );
    child.kill();
  }

  // ── --desk: the desk file, the store's routes and its event, the root refused ──
  {
    const desk = path.join(tmp, "desk");
    const deskFile = path.join(desk, "tinker-ui-state.json");
    const store = await import(pathToFileURL(STORE).href);
    const dir = store.pendingDirFor(deskFile);
    const bookAt = (at) =>
      JSON.stringify({
        v: 1,
        at,
        on: true,
        areas: [
          { id: "main", name: "Main", icon: "🏠" },
          { id: "scratch", name: "Scratch", icon: "🧪" },
        ],
        tabs: {},
        chats: { [ROOT]: "scratch", [KEY]: "scratch" },
        roots: { scratch: ROOT },
      });
    fs.mkdirSync(desk, { recursive: true });
    fs.writeFileSync(
      deskFile,
      JSON.stringify({ choices: { "areas:book": bookAt(2000) }, tabs: [] }),
    );
    const { child, port, out } = await startProxy(["--scratch", KEY, "--desk", desk]);
    check(
      out.text.includes("desk in a scratch directory") && !out.text.includes(desk),
      "with --desk it says so, without printing the directory",
      out.text.trim().split("\n")[0],
    );
    const st = await getJson(port, "/api/ui-state");
    check(
      st.status === 200 &&
        JSON.parse(st.body.choices?.["areas:book"] ?? "{}").roots?.scratch === ROOT,
      "GET /api/ui-state serves the desk file",
      `${st.status} ${st.type}`,
    );
    const post = await getJson(port, "/api/ui-state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        choices: { "areas:book": bookAt(1000), "tab:active": "tab-x" },
        tabs: [],
      }),
    });
    const onDisk = JSON.parse(fs.readFileSync(deskFile, "utf8"));
    check(
      post.status === 200 &&
        onDisk.choices["tab:active"] === "tab-x" &&
        JSON.parse(onDisk.choices["areas:book"]).at === 2000,
      "POST /api/ui-state writes the desk file, and an older area book does not undo the newer one",
      JSON.stringify({
        status: post.status,
        active: onDisk.choices["tab:active"],
        at: JSON.parse(onDisk.choices["areas:book"]).at,
      }),
    );
    // A page that posts before it has its tabs, or a book from a build without `roots`, loses nothing on the desk.
    const tab = { id: "tab-r", sessionKey: ROOT, title: "Scratch" };
    await getJson(port, "/api/ui-state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ choices: { "areas:book": bookAt(3000) }, tabs: [tab] }),
    });
    const { roots: _roots, ...noRoots } = JSON.parse(bookAt(4000));
    await getJson(port, "/api/ui-state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ choices: { "areas:book": JSON.stringify(noRoots) } }),
    });
    const kept = JSON.parse(fs.readFileSync(deskFile, "utf8"));
    const keptBook = JSON.parse(kept.choices["areas:book"]);
    check(
      kept.tabs?.length === 1 &&
        kept.tabs[0].id === "tab-r" &&
        keptBook.at === 4000 &&
        keptBook.roots?.scratch === ROOT,
      "a POST without tabs keeps the desk's tabs, and a newer book without roots keeps them",
      JSON.stringify({ tabs: kept.tabs?.map((t) => t.id), at: keptBook.at, roots: keptBook.roots }),
    );
    const sse = eventStream(port);
    await sleep(400);
    const empty = await getJson(port, "/api/pending");
    check(
      empty.status === 200 &&
        JSON.stringify(empty.body.areas) === "{}" &&
        Object.keys(empty.body).join() === "areas,read,marks,dismissed,hidden",
      "GET /api/pending answers the empty store (its keys as the store gives them since C8)",
      JSON.stringify(empty.body),
    );
    check(
      sse.got.type?.startsWith("text/event-stream") &&
        sse.got.length === 1 &&
        sse.got[0].event === "pending" &&
        JSON.stringify(sse.got[0].data) === JSON.stringify(empty.body),
      "/api/ui-events sends `pending` on connect, and only that event",
      JSON.stringify(sse.got),
    );
    const input = {
      area: "scratch",
      ticket: KEY,
      by: ROOT,
      title: "the scratch question",
      why: "A test.",
      options: [
        { label: "Blue", text: "I pick blue." },
        { label: "Green", text: "I pick green." },
      ],
      recommended: null,
      before: null,
    };
    const added = addFromOutside(dir, input);
    for (let i = 0; i < 40 && sse.got.length < 2; i++) await sleep(100);
    const pushed = sse.got[1]?.data?.areas?.scratch ?? [];
    check(
      added.ok && pushed.length === 1 && pushed[0].id === added.item.id,
      "an item filed from outside (another process) reaches the stream",
      `${sse.got.length} events; ${JSON.stringify(pushed.map((i) => i.id))}`,
    );
    const listed = await getJson(port, "/api/pending");
    check(
      listed.body.areas?.scratch?.[0]?.id === added.item.id,
      "GET /api/pending lists it",
      JSON.stringify(Object.keys(listed.body.areas ?? {})),
    );
    const answer = (option) =>
      getJson(port, "/api/pending/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ area: "scratch", id: added.item.id, option }),
      });
    const a1 = await answer(1);
    const a2 = await answer(1);
    for (let i = 0; i < 40 && sse.got.length < 3; i++) await sleep(100);
    const stored = store.readArea(dir, "scratch").items[0];
    check(
      a1.status === 200 &&
        a2.status === 409 &&
        stored.state === "answered" &&
        stored.answer.option === 1 &&
        JSON.stringify(sse.got[2]?.data?.areas) === '{"scratch":[]}',
      "POST /api/pending/answer answers it (200), a second answer is 409, the stream says it left",
      `${a1.status} ${a2.status} ${stored.state} ${JSON.stringify(sse.got[2]?.data?.areas)}`,
    );
    const page = await pageClient(port);
    await page.req("sessions.subscribe", {});
    const toRoot = await page.req("chat.send", {
      sessionKey: ROOT,
      message: "must not reach the mega-chat",
      idempotencyKey: "r1",
    });
    const toKey = await page.req("chat.send", {
      sessionKey: KEY,
      message: "I pick green.",
      idempotencyKey: "k1",
    });
    await sleep(300);
    const writes = (await getJson(port, "/__proxy/writes")).body;
    const log = await fakeLog();
    check(
      !toRoot.ok &&
        /refused/.test(toRoot.error?.message) &&
        sent(log, "chat.send").every((r) => r.params.sessionKey !== ROOT),
      "chat.send to the desk's mega-chat root is refused and never reaches the gateway",
      toRoot.error?.message,
    );
    check(
      out.text.includes(
        `harness: REFUSED chat.send ${JSON.stringify(ROOT)} (the desk's mega-chat root)`,
      ),
      "the refusal is logged and names the root",
      out.text.split("\n").find((l) => l.includes("REFUSED")),
    );
    check(
      toKey.ok &&
        JSON.stringify(writes.map((w) => [w.key, w.outcome, w.root])) ===
          JSON.stringify([
            [ROOT, "refused", true],
            [KEY, "forwarded", false],
          ]) &&
        !JSON.stringify(writes).includes("must not reach"),
      "GET /__proxy/writes lists both, the scratch key forwarded, the root refused, no text",
      JSON.stringify(writes),
    );
    // FORK 2026-12-06 (need dismiss, C8): his Dismiss and his Put back, through the same store code.
    const second = addFromOutside(dir, { ...input, title: "the second scratch question" });
    for (let i = 0; i < 40 && !sse.got.at(-1)?.data?.areas?.scratch?.length; i++) await sleep(100);
    const firstAt = second.item?.at;
    const upBefore = sent(await fakeLog(), "chat.send").length;
    const writesBefore = (await getJson(port, "/__proxy/writes")).body.length;
    const nEvents = sse.got.length;
    const dismiss = (dismissed) =>
      getJson(port, "/api/pending/dismiss", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ area: "scratch", id: second.item.id, dismissed }),
      });
    const d1 = await dismiss(true);
    const d2 = await dismiss(true);
    for (let i = 0; i < 40 && sse.got.length < nEvents + 1; i++) await sleep(100);
    const afterDismiss = store.readArea(dir, "scratch").items.find((i) => i.id === second.item.id);
    const ev = sse.got[nEvents]?.data;
    check(
      second.ok &&
        d1.status === 200 &&
        d1.body?.ok === true &&
        d2.status === 409 &&
        d2.body?.why === "not-open" &&
        afterDismiss?.state === "dismissed" &&
        typeof afterDismiss.dismissed?.at === "string",
      "POST /api/pending/dismiss dismisses it (200), a second dismiss is 409 not-open, the store says dismissed",
      `${d1.status} ${JSON.stringify(d1.body)} | ${d2.status} ${JSON.stringify(d2.body)} | ${afterDismiss?.state} ${JSON.stringify(afterDismiss?.dismissed)}`,
    );
    check(
      JSON.stringify(ev?.areas) === '{"scratch":[]}' &&
        ev?.dismissed?.scratch?.map((i) => i.id).join() === second.item.id,
      "the stream says it left the cards and lists it under dismissed",
      JSON.stringify({ areas: ev?.areas, dismissed: ev?.dismissed?.scratch?.map((i) => i.id) }),
    );
    const listedGone = await getJson(port, "/api/pending");
    check(
      listedGone.body.dismissed?.scratch?.[0]?.id === second.item.id,
      "GET /api/pending lists it under dismissed",
      JSON.stringify(listedGone.body.dismissed),
    );
    const nBack = sse.got.length;
    const r1 = await dismiss(false);
    for (let i = 0; i < 40 && sse.got.length < nBack + 1; i++) await sleep(100);
    const back = store.readArea(dir, "scratch").items.find((i) => i.id === second.item.id);
    check(
      r1.status === 200 &&
        back?.state === "open" &&
        back.at === firstAt &&
        !("dismissed" in back) &&
        sse.got[nBack]?.data?.areas?.scratch?.[0]?.id === second.item.id &&
        JSON.stringify(sse.got[nBack]?.data?.dismissed) === '{"scratch":[]}',
      "Put back (dismissed: false) opens it again with its first time, and the stream brings it back",
      `${r1.status} ${back?.state} at ${back?.at} (first ${firstAt}) ${JSON.stringify(back?.dismissed)}`,
    );
    const bad = await getJson(port, "/api/pending/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ area: "scratch", id: second.item.id }),
    });
    check(
      bad.status === 400 && bad.body?.why === "bad-body",
      "a dismiss without `dismissed` is 400 bad-body",
      `${bad.status} ${JSON.stringify(bad.body)}`,
    );
    await sleep(200);
    const lines = out.text.split("\n");
    const want = [
      `harness: [pending] dismissed area=scratch id=${second.item.id} pages=1`,
      "harness: desk POST /api/pending/dismiss 200",
      "harness: desk POST /api/pending/dismiss 409",
      `harness: [pending] restored area=scratch id=${second.item.id} pages=1`,
      "harness: desk POST /api/pending/dismiss 400",
      "harness: desk POST /api/pending/answer 200",
      `harness: [pending] answered area=scratch id=${added.item.id} option=1 pages=1`,
    ];
    check(
      want.every((w) => lines.includes(w)) &&
        lines.filter((l) => l.startsWith("harness: desk POST /api/pending/dismiss")).length === 4,
      "the log has one line per dismiss POST with its status, and the store's line, as for an answer",
      want.filter((w) => !lines.includes(w)).join(" | ") || "all lines there",
    );
    check(
      sent(await fakeLog(), "chat.send").length === upBefore &&
        (await getJson(port, "/__proxy/writes")).body.length === writesBefore &&
        !lines.some((l) => /^harness: (forward|REFUSED)/.test(l) && l.includes("second scratch")),
      "dismiss and Put back send nothing to the gateway and add no write",
      `chat.send upstream ${upBefore} → ${sent(await fakeLog(), "chat.send").length}`,
    );
    check(!out.text.includes(TOKEN), "the token is never printed (desk run)");
    sse.close();
    page.ws.close();
    child.kill();
  }

  // ── a desk under ~/.openclaw: no start ──
  {
    const stateHome = path.join(tmp, ".openclaw");
    fs.symlinkSync(path.join(stateHome, "data"), path.join(tmp, "sneaky"), "dir");
    fs.mkdirSync(path.join(stateHome, "data"), { recursive: true });
    for (const bad of [
      ["--desk", path.join(stateHome, "data")],
      ["--desk", stateHome],
      ["--desk", path.join(tmp, "sneaky")],
      ["--desk", path.join(tmp, "sneaky", "inner")],
      ["--desk"],
    ]) {
      const { child, out } = await startProxy(["--scratch", KEY, ...bad]);
      for (let i = 0; i < 30 && out.code === null; i++) await sleep(100);
      check(
        out.code === 2 && !out.text.includes("real-data proxy on"),
        `refuses to start with --desk ${bad[1] ? bad[1].replace(tmp, "<home>") : "(none)"}`,
        out.text.trim().replace(tmp, "<home>"),
      );
      child.kill();
    }
  }

  // ── a bad --scratch value: no start ──
  for (const bad of [
    ["--scratch", "agent:main:main"],
    ["--scratch", "agent:main:tinker:1781234567"],
    ["--scratch", "agent:main:tinker:scratch-ABC123"],
    ["--scratch", "agent:main:tinker:scratch-abc12"],
    ["--scratch", "agent:main:tinker:scratch-abc123 "],
    ["--scratch", "agent:main:tinker:scratch-abc123:x"],
    ["--scratch"],
  ]) {
    const { child, out } = await startProxy(bad);
    for (let i = 0; i < 30 && out.code === null; i++) await sleep(100);
    check(
      out.code === 2 && !out.text.includes("real-data proxy on"),
      `refuses to start with ${JSON.stringify(bad.slice(1))}`,
      out.text.trim(),
    );
    child.kill();
  }
} catch (e) {
  check(false, "selftest crashed", String(e?.stack ?? e));
} finally {
  fake.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} FAILED` : "\nALL PASS");
process.exit(failures.length ? 1 : 0);
