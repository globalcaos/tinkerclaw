import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compactBrief } from "../lib/brief.mjs";
import { createApp, listen } from "../server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", n), "utf8"));
const ROOT = "agent:main:tinker:root0001";
const BRIEF = compactBrief(
  { title: "Synthetic", list: fx("list.json"), cards: fx("cards.json"), needs: fx("needs.json") },
  1000000600000,
);

/** The app on a free loopback port with every outside effect faked; `replies` scripts the brain. */
async function start(t, { replies = [], textTurns = true, askDelayMs = 0, hold = {}, now } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "lv-server-"));
  const calls = { run: [], asr: [], tts: [], asks: [], warm: 0, closed: 0 };
  const app = createApp({
    areas: async () => [{ area: "syn", title: "Synthetic", root: ROOT }],
    briefs: { get: async () => BRIEF, forget: () => {} },
    newLuna: () => ({
      warm: async () => {
        calls.warm += 1;
      },
      ask: async (heard, brief, lang) => {
        calls.asks.push({ heard, version: brief.version, lang });
        const scripted = replies.shift() ?? {}; // picked in call order, so overlapping turns keep theirs
        if (askDelayMs) await new Promise((r) => setTimeout(r, askDelayMs));
        if (hold[heard]) await hold[heard]; // the brain is still thinking about this utterance
        return { say: "Fine, sir.", lang, action: null, ...scripted };
      },
      close: () => {
        calls.closed += 1;
      },
    }),
    helperAsk: async (text) =>
      `Helper read: ${text.includes("Waits for the Desk1 voice") ? "waits for Desk1" : "?"}.`,
    run: async (args, root) => {
      calls.run.push({ args, root });
      if (args[0] === "read")
        return {
          code: 0,
          stdout: "--- answer 1 of 1\nBuilt the page. Waits for the Desk1 voice.\n",
          stderr: "",
        };
      return { code: 0, stdout: "ok", stderr: "" };
    },
    desk: {
      asr: async (buf, opts) => {
        calls.asr.push({ size: buf.length, ...opts });
        return { text: "how is the forest going", lang: "en" };
      },
      tts: async (text, lang) => {
        calls.tts.push({ text, lang });
        return Buffer.from("RIFFfakewav");
      },
    },
    metricsFile: path.join(dir, "metrics.jsonl"),
    textTurns,
    pruneEveryMs: 0,
    ...(now ? { now } : {}),
  });
  const server = await listen(app, 0);
  t.after(() => {
    app.stop();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p) => fetch(base + p);
  const post = (p, body, type = "application/json") =>
    fetch(base + p, {
      method: "POST",
      headers: { "content-type": type },
      body: typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  const session = async () => (await (await post("/api/session", { chat: ROOT })).json()).sid;
  const say = async (sid, text, lang = "en") =>
    (await post(`/api/turn?sid=${sid}&lang=${lang}&text=${encodeURIComponent(text)}`, "")).json();
  return { server, app, calls, get, post, session, say, dir };
}

test("the service binds 127.0.0.1 only", async (t) => {
  const { server } = await start(t);
  assert.equal(server.address().address, "127.0.0.1");
});

test("static page, areas, and the 404 and 400 answers", async (t) => {
  const { get, post } = await start(t);
  const page = await get("/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(await page.text(), /<script type="module" src="app.js">/);
  assert.equal((await get("/app.js")).status, 200);
  assert.deepEqual(await (await get("/api/areas")).json(), {
    areas: [{ area: "syn", title: "Synthetic", root: ROOT }],
  });
  assert.equal((await get("/nope")).status, 404);
  assert.equal((await get("/api/nope")).status, 404);
  assert.equal((await post("/api/areas", {})).status, 404, "wrong method");
  assert.equal((await get("/api/brief")).status, 400);
  assert.equal(
    (await get("/api/brief?chat=agent:main:tinker:other")).status,
    400,
    "not a mega-chat root",
  );
  assert.equal((await post("/api/session", { chat: "agent:main:tinker:other" })).status, 400);
  assert.equal((await post("/api/session", "not json", "text/plain")).status, 400);
  assert.equal((await post("/api/turn?sid=nope&text=hi", "")).status, 400);
  assert.equal((await get("/api/pending?sid=nope")).status, 400);
  assert.equal((await post("/api/tts", { sid: "nope", text: "hi" })).status, 400);
  assert.equal((await post("/api/confirm", { sid: "nope", id: "x", yes: true })).status, 400);
  assert.equal(
    (await post("/api/metrics", { kind: "first_word_ms", ms: 5 })).status,
    400,
    "no sid",
  );
  const sid = (await (await post("/api/session", { chat: ROOT })).json()).sid;
  assert.equal((await post("/api/metrics", { sid, kind: "secret_text", ms: 5 })).status, 400);
  assert.equal((await post("/api/metrics", { sid, kind: "first_word_ms", ms: "abc" })).status, 400);
  assert.equal((await get(`/api/tts?sid=${sid}&text=hi`)).status, 404, "no answer text in a URL");
});

/** A raw request with chosen Host and Origin headers (fetch will not set Host). */
function rawGet(server, pathName, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: server.address().port, path: pathName, headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("only its own loopback Host and Origin get an answer (DNS rebinding, foreign pages)", async (t) => {
  const { server } = await start(t);
  const port = server.address().port;
  assert.equal(await rawGet(server, "/api/areas", { host: `127.0.0.1:${port}` }), 200);
  assert.equal(await rawGet(server, "/api/areas", { host: `localhost:${port}` }), 200);
  assert.equal(
    await rawGet(server, "/api/areas", {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
    }),
    200,
  );
  assert.equal(await rawGet(server, "/api/areas", { host: `evil.example:${port}` }), 403);
  assert.equal(await rawGet(server, "/", { host: "evil.example" }), 403, "the page too");
  assert.equal(await rawGet(server, "/api/areas", { host: `127.0.0.1:${port + 1}` }), 403);
  assert.equal(
    await rawGet(server, "/api/areas", {
      host: `127.0.0.1:${port}`,
      origin: "http://evil.example",
    }),
    403,
  );
  assert.equal(
    await rawGet(server, "/api/areas", { host: `127.0.0.1:${port}`, origin: "null" }),
    403,
  );
  assert.equal(
    await rawGet(server, "/api/areas", {
      host: `127.0.0.1:${port}`,
      origin: "http://127.0.0.1:18793",
    }),
    403,
    "another loopback port is another page",
  );
});

test("the brief route answers for a known root", async (t) => {
  const { get } = await start(t);
  const b = await (await get(`/api/brief?chat=${encodeURIComponent(ROOT)}`)).json();
  assert.equal(b.version, BRIEF.version);
  assert.equal(b.tickets.length, 3);
  assert.ok(b.vocab.includes("Forest trees"));
});

test("text turns are refused unless switched on", async (t) => {
  const { session, post } = await start(t, { textTurns: false });
  const sid = await session();
  assert.equal((await post(`/api/turn?sid=${sid}&text=hi`, "")).status, 403);
});

test("an audio turn goes through Desk1 speech recognition with the brief's vocabulary", async (t) => {
  const { session, post, calls } = await start(t);
  const sid = await session();
  const r = await (
    await post(`/api/turn?sid=${sid}&lang=en`, Buffer.alloc(3000, 1), "audio/webm;codecs=opus")
  ).json();
  assert.equal(r.heard, "how is the forest going");
  assert.equal(r.say, "Fine, sir.");
  assert.deepEqual(Object.keys(r.ms).sort(), ["asr", "brain", "total"]);
  assert.equal(calls.asr[0].size, 3000);
  assert.equal(calls.asr[0].contentType, "audio/webm;codecs=opus");
  assert.equal(calls.asr[0].prompt, BRIEF.vocab);
  assert.equal(calls.warm, 1, "the session warmed its thread");
  assert.equal((await post(`/api/turn?sid=${sid}`, "")).status, 400, "empty audio");
});

test("send: read back, a yes runs it once, a second yes runs nothing", async (t) => {
  const { session, say, calls } = await start(t, {
    replies: [
      {
        say: "I will tell it.",
        action: { kind: "send", ticket: "tk000002", text: "use oak for the trunks" },
      },
    ],
  });
  const sid = await session();
  const r = await say(sid, "tell the forest worker to use oak");
  assert.equal(r.say, "Send to Forest trees: use oak for the trunks. Say yes to confirm.");
  assert.equal(r.confirm.kind, "send");
  assert.equal(r.confirm.ticket, "agent:main:tinker:tk000002");
  assert.equal(calls.run.length, 0, "nothing runs before the yes");
  const yes = await say(sid, "yes");
  assert.equal(yes.say, "Done, sir. Sent to Forest trees.");
  assert.equal(yes.done.kind, "send");
  const sends = calls.run.filter((c) => c.args[0] === "send");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].root, ROOT);
  assert.deepEqual(
    [sends[0].args[1], sends[0].args[3], sends[0].args[4]],
    ["agent:main:tinker:tk000002", "--ask", "use oak for the trunks"],
  );
  assert.equal(calls.asks.length, 1, "the yes never reached the brain");
  await say(sid, "yes");
  assert.equal(calls.run.filter((c) => c.args[0] === "send").length, 1, "used once");
  assert.equal(calls.asks.length, 2, "a later yes is a normal turn");
});

test("stop by the Confirm button: wrong session refused, then once", async (t) => {
  const { session, say, post, calls } = await start(t, {
    replies: [{ say: "Stopping.", action: { kind: "stop", ticket: "Voice page" } }],
  });
  const sid = await session();
  const other = await session();
  const r = await say(sid, "stop the voice page worker");
  assert.equal(r.say, "Stop Voice page? Say yes to confirm.");
  const wrong = await post("/api/confirm", { sid: other, id: r.confirm.id, yes: true });
  assert.equal(wrong.status, 409);
  assert.equal((await wrong.json()).reason, "wrong-session");
  const ok = await (await post("/api/confirm", { sid, id: r.confirm.id, yes: true })).json();
  assert.equal(ok.ok, true);
  assert.equal(ok.say, "Done, sir. Voice page is stopped.");
  assert.deepEqual(
    calls.run.filter((c) => c.args[0] === "stop").map((c) => c.args),
    [["stop", "agent:main:tinker:tk000001"]],
  );
  const again = await post("/api/confirm", { sid, id: r.confirm.id, yes: true });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).reason, "used");
});

test("no, cancel, and a ticket outside the mega-chat never make a confirmation", async (t) => {
  const { session, say, post, calls } = await start(t, {
    replies: [
      { action: { kind: "stop", ticket: "tk000002" } },
      { action: { kind: "send", ticket: "agent:main:tinker:elsewhere", text: "x" } },
      { action: { kind: "stop", ticket: "tk000002" } },
    ],
  });
  const sid = await session();
  await say(sid, "stop forest");
  const no = await say(sid, "no");
  assert.equal(no.say, "Cancelled, sir.");
  const outside = await say(sid, "tell elsewhere x");
  assert.equal(outside.confirm, undefined);
  assert.equal(outside.action, undefined);
  const r = await say(sid, "stop forest");
  const cancel = await (await post("/api/confirm", { sid, id: r.confirm.id, yes: false })).json();
  assert.equal(cancel.ok, true);
  assert.equal((await post("/api/confirm", { sid, id: r.confirm.id, yes: true })).status, 409);
  assert.equal(calls.run.filter((c) => c.args[0] !== "read").length, 0);
});

test("an unrelated turn cancels the read-back: a later yes runs nothing", async (t) => {
  const { session, say, calls } = await start(t, {
    replies: [
      { action: { kind: "send", ticket: "tk000002", text: "stop the shader work" } },
      { say: "The oak worker builds trunks. Shall I check it in more detail?" },
    ],
  });
  const sid = await session();
  const r = await say(sid, "tell the forest worker to stop the shader work");
  assert.ok(r.confirm, "read back");
  const other = await say(sid, "what is the oak worker doing");
  assert.equal(other.cancelled, r.confirm.id, "the page hides the card");
  assert.match(other.say, /oak worker/);
  const yes = await say(sid, "yes");
  assert.equal(yes.done, undefined);
  assert.equal(calls.run.filter((c) => c.args[0] === "send").length, 0, "nothing was sent");
  assert.equal(calls.asks.length, 3, "the yes went to the brain as a normal turn");
});

test("overlapping turns: a read-back made after a newer turn started is dropped, a later yes runs nothing", async (t) => {
  let release;
  const thinking = new Promise((r) => (release = r));
  const A = "tell the forest worker to stop the shader work";
  const { session, say, app, calls } = await start(t, {
    hold: { [A]: thinking },
    replies: [
      {
        say: "I will tell it.",
        action: { kind: "send", ticket: "tk000002", text: "stop the shader work" },
      },
      { say: "The oak worker builds trunks. Shall I check it in more detail?" },
    ],
  });
  const sid = await session();
  const a = say(sid, A); // the page does not wait for this answer
  await new Promise((r) => setTimeout(r, 50));
  const b = await say(sid, "and what is the oak worker doing");
  assert.match(b.say, /oak worker/);
  assert.equal(b.cancelled, undefined, "nothing was pending when B started");
  release();
  const ra = await a;
  assert.equal(ra.confirm, undefined, "A made no read-back");
  assert.equal(ra.dropped, true);
  assert.equal(ra.say, "Say that again, sir.");
  assert.equal(app.confirmations.pendingFor(sid), null, "nothing left to confirm");
  const yes = await say(sid, "yes");
  assert.equal(yes.done, undefined);
  assert.equal(calls.run.filter((c) => c.args[0] === "send").length, 0, "nothing was sent");
});

test("a hush cancels the read-back too", async (t) => {
  const { session, say, post, calls } = await start(t, {
    replies: [{ action: { kind: "stop", ticket: "tk000002" } }],
  });
  const sid = await session();
  const r = await say(sid, "stop forest");
  const hush = await say(sid, "quiet");
  assert.equal(hush.hush, true);
  assert.equal(hush.cancelled, r.confirm.id);
  await say(sid, "yes");
  assert.equal((await post("/api/confirm", { sid, id: r.confirm.id, yes: true })).status, 409);
  assert.equal(calls.run.filter((c) => c.args[0] === "stop").length, 0);
});

test("a read-back whose request was abandoned is cancelled, so no later yes can run it", async (t) => {
  const { server, session, say, app, calls } = await start(t, {
    askDelayMs: 150,
    replies: [{ action: { kind: "stop", ticket: "tk000002" } }],
  });
  const sid = await session();
  await new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port: server.address().port,
      method: "POST",
      path: `/api/turn?sid=${sid}&text=${encodeURIComponent("stop forest")}`,
    });
    req.on("error", () => resolve());
    req.on("close", resolve);
    req.end();
    setTimeout(() => req.destroy(), 40); // the page goes away while the brain is still thinking
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(calls.asks.length, 1, "the turn did reach the brain");
  assert.equal(app.confirmations.pendingFor(sid), null, "nothing left to confirm");
  await say(sid, "yes");
  assert.equal(calls.run.filter((c) => c.args[0] === "stop").length, 0);
});

test("a bare stop only hushes, Spanish answers carry their language", async (t) => {
  const { session, say, calls } = await start(t, {
    replies: [{ say: "Dos trabajando.", lang: "es" }],
  });
  const sid = await session();
  const hush = await say(sid, "stop");
  assert.equal(hush.hush, true);
  assert.equal(hush.say, "");
  assert.equal(calls.asks.length, 0);
  const es = await say(sid, "¿cómo va?", "es");
  assert.equal(es.lang, "es");
  assert.equal(calls.asks[0].lang, "es");
});

test("progress answers at once and the helper's report waits in pending", async (t) => {
  const { session, say, get, calls } = await start(t, {
    replies: [{ say: "", action: { kind: "progress", ticket: "tk000001" } }],
  });
  const sid = await session();
  const r = await say(sid, "what has the voice page done");
  assert.equal(r.say, "Checking Voice page.");
  assert.deepEqual(r.action, {
    kind: "progress",
    ticket: "agent:main:tinker:tk000001",
    title: "Voice page",
  });
  let items = [];
  for (let i = 0; i < 20 && !items.length; i += 1) {
    await new Promise((res) => setTimeout(res, 10));
    items = (await (await get(`/api/pending?sid=${sid}`)).json()).items;
  }
  assert.equal(items.length, 1);
  assert.equal(items[0].say, "Helper read: waits for Desk1.");
  assert.deepEqual(calls.run.find((c) => c.args[0] === "read").args, [
    "read",
    "agent:main:tinker:tk000001",
    "4",
  ]);
  assert.deepEqual((await (await get(`/api/pending?sid=${sid}`)).json()).items, [], "drained");
});

test("tts proxies Desk1 as wav from a POST body, and metrics append one numeric line", async (t) => {
  const { session, post, calls, dir } = await start(t);
  const sid = await session();
  const wav = await post("/api/tts", { sid, lang: "es", text: "Un momento." });
  assert.equal(wav.status, 200);
  assert.equal(wav.headers.get("content-type"), "audio/wav");
  assert.equal(Buffer.from(await wav.arrayBuffer()).toString(), "RIFFfakewav");
  assert.deepEqual(calls.tts, [{ text: "Un momento.", lang: "es" }]);
  assert.equal((await post("/api/tts", { sid, text: "x".repeat(601) })).status, 400);
  assert.equal((await post("/api/tts", { sid, text: 5 })).status, 400);
  assert.equal(
    (await post("/api/metrics", { sid, kind: "first_word_ms", ms: 1234.4 })).status,
    200,
  );
  const lines = fs
    .readFileSync(path.join(dir, "metrics.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(Object.keys(lines.at(-1)).sort(), ["kind", "ms", "t"]);
  assert.equal(lines.at(-1).ms, 1234);
});

test("metrics are capped at 120 lines a minute", async (t) => {
  let clock = 1_000_000_000_000;
  const { session, post, dir } = await start(t, { now: () => clock });
  const sid = await session();
  let ok = 0;
  for (let i = 0; i < 125; i += 1)
    if ((await post("/api/metrics", { sid, kind: "ack_ms", ms: i })).status === 200) ok += 1;
  assert.equal(ok, 120);
  clock += 60_000;
  assert.equal(
    (await post("/api/metrics", { sid, kind: "ack_ms", ms: 1 })).status,
    200,
    "next minute",
  );
  const lines = fs.readFileSync(path.join(dir, "metrics.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 121);
});

test("an evicted or idle talk session releases its Luna thread", async (t) => {
  let clock = 1_000_000_000_000;
  const { session, app, calls } = await start(t, { now: () => clock });
  for (let i = 0; i < 16; i += 1) await session();
  assert.equal(calls.closed, 0);
  await session();
  assert.equal(calls.closed, 1, "the oldest of 16 made room");
  assert.equal(app.sessions.size, 16);
  clock += 31 * 60_000;
  await session();
  assert.equal(calls.closed, 17, "every idle one released");
  assert.equal(app.sessions.size, 1);
});
