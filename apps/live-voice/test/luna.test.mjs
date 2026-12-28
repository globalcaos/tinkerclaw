import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AppServerClient,
  extractJson,
  FALLBACK_SAY,
  HELPER_INSTRUCTIONS,
  INSTRUCTIONS,
  LunaSession,
  normalizeReply,
  oneShot,
  THREAD_CONFIG,
} from "../lib/luna.mjs";

test("extractJson takes the first whole object, past prose, fences and braces inside strings", () => {
  assert.deepEqual(extractJson('{"say":"hi"}'), { say: "hi" });
  assert.deepEqual(extractJson('Sure! ```json\n{"say":"a {b} c","action":null}\n``` done'), {
    say: "a {b} c",
    action: null,
  });
  assert.deepEqual(extractJson('{"say":"he said \\"}\\" ok"}'), { say: 'he said "}" ok' });
  assert.deepEqual(extractJson('{broken {"say":"second"}'), { say: "second" });
  assert.deepEqual(extractJson('{"a":{"b":1}} {"c":2}'), { a: { b: 1 } });
  assert.equal(extractJson("no json here"), null);
  assert.equal(extractJson('["array"]'), null);
  assert.equal(extractJson(""), null);
});

test("normalizeReply keeps only valid actions and a spoken sentence", () => {
  assert.deepEqual(normalizeReply('{"say":"Two working.","lang":"en","action":null}'), {
    say: "Two working.",
    lang: "en",
    action: null,
  });
  assert.deepEqual(
    normalizeReply(
      '{"say":"Lo envío.","lang":"es","action":{"kind":"send","ticket":"tk1","text":"para el build"}}',
    ),
    {
      say: "Lo envío.",
      lang: "es",
      action: { kind: "send", ticket: "tk1", text: "para el build" },
    },
  );
  assert.equal(
    normalizeReply('{"say":"x","action":{"kind":"delete","ticket":"tk1"}}').action,
    null,
  );
  assert.equal(
    normalizeReply('{"say":"x","action":{"kind":"send","ticket":"tk1","text":"  "}}').action,
    null,
  );
  assert.equal(normalizeReply('{"say":"x","action":{"kind":"stop"}}').action, null);
  assert.deepEqual(
    normalizeReply('{"say":"x","action":{"kind":"stop","ticket":"tk1","text":"ignored"}}').action,
    { kind: "stop", ticket: "tk1" },
  );
  assert.deepEqual(normalizeReply("Plain words, sir."), {
    say: "Plain words, sir.",
    lang: "en",
    action: null,
  });
  assert.equal(normalizeReply('{"say": broken', "es").say, FALLBACK_SAY.es);
  assert.ok(normalizeReply(JSON.stringify({ say: "y".repeat(2000) })).say.length <= 400);
});

/** An in-memory app-server: answers the JSON-RPC calls the client makes and records every turn's input. */
function fakeServer({
  reply = () => '{"say":"ok","lang":"en","action":null}',
  hang = () => false,
  tool = () => null,
  startDelayMs = 0,
} = {}) {
  const srv = { sockets: [], threads: 0, turns: [], interrupts: 0, unsubscribed: [], answers: [] };
  class FakeWS {
    constructor(url) {
      this.url = url;
      srv.sockets.push(this);
      setTimeout(() => this.onopen?.(), 1);
    }
    emit(obj) {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify(obj) }), 1);
    }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.method === undefined && m.id != null) return void srv.answers.push(m);
      if (m.method === "initialized") return;
      if (m.method === "thread/unsubscribe") {
        srv.unsubscribed.push(m.params.threadId);
        return this.emit({ id: m.id, result: { status: "unsubscribed" } });
      }
      if (m.method === "initialize") return this.emit({ id: m.id, result: {} });
      if (m.method === "thread/start") {
        srv.threads += 1;
        srv.lastInstructions = m.params.developerInstructions;
        srv.lastStart = m.params;
        return this.emit({ id: m.id, result: { thread: { id: `th${srv.threads}` } } });
      }
      if (m.method === "turn/interrupt") {
        srv.interrupts += 1;
        return this.emit({ id: m.id, result: {} });
      }
      if (m.method === "turn/start") {
        const threadId = m.params.threadId;
        const text = m.params.input[0].text;
        srv.turns.push({ threadId, text });
        const turnId = `turn${srv.turns.length}`;
        setTimeout(() => this.emit({ id: m.id, result: { turn: { id: turnId } } }), startDelayMs);
        if (hang(text)) return;
        const t = tool(text);
        if (t === "request") {
          return this.emit({
            id: "srv-1",
            method: "item/commandExecution/requestApproval",
            params: { threadId, turnId, itemId: "i1", command: "cat ~/.openclaw/openclaw.json" },
          });
        }
        if (t) {
          return this.emit({
            method: "item/started",
            params: { threadId, turnId, item: { type: t, id: "i1" } },
          });
        }
        const out = reply(text);
        this.emit({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, delta: out.slice(0, 5) },
        });
        this.emit({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, delta: out.slice(5) },
        });
        this.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      }
    }
    close() {
      setTimeout(() => this.onclose?.(), 1);
    }
  }
  srv.WS = FakeWS;
  return srv;
}

const brief = (version, text = "Workers: one.") => ({ version, text, tickets: [] });

test("a session starts Luna read-only with no reasoning, and sends the brief only when it changed", async () => {
  const srv = fakeServer();
  const client = new AppServerClient({ WebSocketImpl: srv.WS });
  const s = new LunaSession({ client });
  await s.warm(brief("v1"));
  assert.equal(srv.lastStart.model, "gpt-6-luna");
  assert.equal(srv.lastStart.sandbox, "read-only");
  assert.equal(srv.lastStart.approvalPolicy, "never");
  assert.deepEqual(srv.lastStart.dynamicTools, [], "no tools of ours");
  assert.equal(srv.lastStart.ephemeral, true, "no rollout of his speech on disk");
  assert.equal(srv.lastStart.persistExtendedHistory, false);
  assert.deepEqual(srv.lastStart.config, THREAD_CONFIG);
  assert.equal(THREAD_CONFIG.model_reasoning_effort, "none");
  assert.equal(THREAD_CONFIG["features.shell_tool"], false);
  assert.equal(THREAD_CONFIG["features.unified_exec"], false);
  assert.deepEqual(THREAD_CONFIG["features.multi_agent_v2"], {
    enabled: true,
    disable_native_tools: true,
  });
  assert.match(srv.lastInstructions, /"sir"/);
  assert.match(srv.turns[0].text, /BRIEF \(version v1\)/);
  const r1 = await s.ask("how is it going", brief("v1"), "en");
  assert.equal(r1.say, "ok");
  assert.doesNotMatch(srv.turns[1].text, /BRIEF/, "same version: not sent again");
  assert.match(srv.turns[1].text, /HEARD \(en\): how is it going/);
  await s.ask("and now", brief("v2", "Workers: two."), "es");
  assert.match(srv.turns[2].text, /BRIEF \(version v2\):\nWorkers: two\./);
  assert.match(srv.turns[2].text, /HEARD \(es\): and now/);
  assert.equal(srv.threads, 1, "one warm thread for the whole talk");
  client.close();
});

test("a turn that hangs past the timeout gives the fallback line and the next turn gets a new thread", async () => {
  const srv = fakeServer({ hang: (t) => t.includes("slow") });
  const client = new AppServerClient({ WebSocketImpl: srv.WS });
  const s = new LunaSession({ client, timeoutMs: 80 });
  const r = await s.ask("a slow question", brief("v1"), "en");
  assert.equal(r.say, FALLBACK_SAY.en);
  assert.equal(r.action, null);
  assert.match(r.error, /timeout/);
  assert.equal(srv.interrupts, 1, "the stuck turn is interrupted");
  const next = await s.ask("quick one", brief("v1"), "en");
  assert.equal(next.say, "ok");
  assert.equal(srv.threads, 2);
  assert.match(srv.turns[1].text, /BRIEF \(version v1\)/, "a new thread gets the brief again");
  assert.deepEqual(srv.unsubscribed, ["th1"], "the stuck thread is released");
  client.close();
});

for (const type of [
  "commandExecution",
  "fileChange",
  "collabAgentToolCall",
  "mcpToolCall",
  "webSearch",
]) {
  test(`a turn that starts a ${type} item is stopped hard and gives the fallback line`, async () => {
    const srv = fakeServer({ tool: (t) => (t.includes("steer") ? type : null) });
    const client = new AppServerClient({ WebSocketImpl: srv.WS });
    const s = new LunaSession({ client });
    const r = await s.ask("steer me", brief("v1"), "en");
    assert.equal(r.say, FALLBACK_SAY.en);
    assert.equal(r.action, null);
    assert.match(r.error, new RegExp(`tool use refused: ${type}`));
    assert.equal(srv.interrupts, 1, "the turn is interrupted");
    assert.deepEqual(srv.unsubscribed, ["th1"], "the thread is released");
    assert.equal((await s.ask("quick one", brief("v1"), "en")).say, "ok", "next turn, new thread");
    assert.equal(srv.threads, 2);
    client.close();
  });
}

test("a server request (an approval) is declined at once and its turn is stopped", async () => {
  const srv = fakeServer({ tool: (t) => (t.includes("steer") ? "request" : null) });
  const client = new AppServerClient({ WebSocketImpl: srv.WS });
  const s = new LunaSession({ client, timeoutMs: 5_000 });
  const t0 = Date.now();
  const r = await s.ask("steer me", brief("v1"), "en");
  assert.ok(Date.now() - t0 < 1_000, "no wait for the timeout");
  assert.equal(r.say, FALLBACK_SAY.en);
  assert.match(r.error, /tool use refused: item\/commandExecution\/requestApproval/);
  assert.equal(srv.answers.length, 1);
  assert.equal(srv.answers[0].id, "srv-1");
  assert.equal(srv.answers[0].result.decision, "decline");
  assert.equal(srv.interrupts, 1);
  client.close();
});

test("close() releases the talk thread and refuses later turns", async () => {
  const srv = fakeServer();
  const client = new AppServerClient({ WebSocketImpl: srv.WS });
  const s = new LunaSession({ client });
  await s.ask("hello", brief("v1"), "en");
  s.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(srv.unsubscribed, ["th1"]);
  const r = await s.ask("again", brief("v1"), "en");
  assert.equal(r.say, FALLBACK_SAY.en);
  assert.equal(srv.threads, 1, "no new thread after close");
  client.close();
});

for (const early of [false, true]) {
  test(`close() ${early ? "before turn/start answers" : "during a turn"} rejects that turn at once and stops it`, async () => {
    const srv = fakeServer({ hang: (t) => t.includes("slow"), startDelayMs: early ? 100 : 0 });
    const client = new AppServerClient({ WebSocketImpl: srv.WS });
    const s = new LunaSession({ client, timeoutMs: 5_000 });
    const t0 = Date.now();
    const pending = s.ask("a slow question", brief("v1"), "en");
    // early: close as soon as the turn is asked for, before its id comes back; else once it runs
    while (srv.turns.length < 1) await new Promise((r) => setTimeout(r, 2));
    if (!early) await new Promise((r) => setTimeout(r, 30));
    s.close(); // the talk session was evicted or pruned
    const r = await pending;
    assert.ok(Date.now() - t0 < 1_000, `answered after ${Date.now() - t0} ms, not the 5 s timeout`);
    assert.equal(r.say, FALLBACK_SAY.en);
    assert.match(r.error, /talk session closed/);
    assert.equal(srv.interrupts, 1, "the running turn is interrupted");
    assert.deepEqual(srv.unsubscribed, ["th1"]);
    client.close();
  });
}

test("the brain is told never to say the word brief, and both prompts forbid tools", () => {
  assert.match(INSTRUCTIONS, /Never say the word "brief"/);
  assert.match(INSTRUCTIONS, /No tools/);
  assert.match(HELPER_INSTRUCTIONS, /No tools/);
});

test("after the socket drops the client reconnects, and the new thread hears the earlier talk", async () => {
  const srv = fakeServer({ reply: (t) => `{"say":"answer to ${t.split(": ").pop()}"}` });
  const client = new AppServerClient({ WebSocketImpl: srv.WS });
  const s = new LunaSession({ client });
  await s.ask("first", brief("v1"), "en");
  srv.sockets[0].close();
  await new Promise((r) => setTimeout(r, 10));
  const r = await s.ask("second", brief("v1"), "en");
  assert.equal(r.say, "answer to second");
  assert.equal(srv.sockets.length, 2, "a new socket");
  assert.equal(srv.threads, 2, "a new thread");
  assert.match(srv.turns[1].text, /EARLIER IN THIS TALK:\nhim: first\nyou: answer to first/);
  client.close();
});

test("a session keeps at most 8 exchanges", async () => {
  const srv = fakeServer();
  const s = new LunaSession({ client: new AppServerClient({ WebSocketImpl: srv.WS }) });
  for (let i = 0; i < 11; i += 1) await s.ask(`q${i}`, brief("v1"), "en");
  assert.equal(s.exchanges.length, 8);
  assert.equal(s.exchanges[0].heard, "q3");
});

test("oneShot runs a separate thread for the helper", async () => {
  const srv = fakeServer({ reply: () => "It built the page. It waits for Desk1." });
  const client = new AppServerClient({ WebSocketImpl: srv.WS });
  const text = await oneShot(client, "helper rules", "Worker: X");
  assert.equal(text, "It built the page. It waits for Desk1.");
  assert.equal(srv.lastInstructions, "helper rules");
  assert.equal(srv.lastStart.ephemeral, true);
  assert.deepEqual(srv.unsubscribed, ["th1"], "the one-shot thread is released");
  client.close();
});
