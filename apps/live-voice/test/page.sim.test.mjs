// node --test apps/live-voice/test/page.sim.test.mjs (about 20 s of scripted sound)
//
// Runs the REAL apps/live-voice/public/app.js in a Node vm with a fake DOM, microphone, recorder, audio and
// fetch, and drives the microphone level over time. It checks the page's own voice-activity, barge-in, echo
// margin, acknowledgement and pending-speech logic. It is not a browser: real echo, codecs and timing on a
// phone are not covered.
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const APP = fileURLToPath(new URL("../public/app.js", import.meta.url));
const src = fs.readFileSync(APP, "utf8").replace(/^export function /m, "function ");

const log = [];
const note = (kind, data = {}) => log.push({ t: Math.round(performance.now()), kind, ...data });
let level = 0;
let turnDelay = 200;
let turnSay = "Fine, sir. All good.";
let pendingOnce = [];
let turnReply = null; // when set, the whole /api/turn answer (case 7)
let audioMs = 400;
const audios = [];

function el(id) {
  const kids = [];
  return {
    id,
    textContent: "",
    hidden: false,
    value: "",
    onclick: null,
    onchange: null,
    style: {},
    classList: { add() {}, remove() {} },
    setAttribute() {},
    get children() {
      return kids;
    },
    get lastChild() {
      return { remove: () => kids.pop() };
    },
    get firstElementChild() {
      return { style: {} };
    },
    append(c) {
      if (typeof c === "object") kids.push(c);
    },
    prepend(c) {
      kids.unshift(c);
    },
  };
}
const els = {};
const document = {
  getElementById: (id) => (els[id] ??= el(id)),
  createElement: () => ({ className: "", textContent: "", append() {}, remove() {} }),
  createTextNode: (t) => t,
};

class FakeRecorder {
  static isTypeSupported(m) {
    return m === "audio/webm;codecs=opus";
  }
  constructor(stream, opts) {
    this.mimeType = opts?.mimeType ?? "";
    this.state = "inactive";
  }
  start() {
    this.state = "recording";
    this.t0 = performance.now();
    note("rec_start");
  }
  stop() {
    this.state = "inactive";
    const ms = performance.now() - this.t0;
    setTimeout(() => {
      this.ondataavailable?.({ data: { size: Math.round(ms * 16) } });
      note(this.onstop ? "rec_stop" : "rec_discard", { ms: Math.round(ms) });
      this.onstop?.();
    }, 5);
  }
}

class FakeAudio {
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.paused = true;
    audios.push(this);
  }
  addEventListener(k, fn) {
    (this.listeners[k] ??= []).push(fn);
  }
  play() {
    this.paused = false;
    note("play", { url: this.url });
    setTimeout(() => (this.listeners.playing ?? []).forEach((f) => f()), 30);
    this.timer = setTimeout(() => {
      if (!this.paused) {
        this.paused = true;
        note("ended", { url: this.url });
        this.onended?.();
      }
    }, audioMs);
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    clearTimeout(this.timer);
    note("pause", { url: this.url });
    this.onpause?.();
  }
}

let blobN = 0;
class FakeBlob {
  constructor(parts, o) {
    this.parts = parts;
    this.type = o?.type ?? "";
    this.size = parts.reduce((a, p) => a + (p.size ?? 1), 0) || 1;
  }
}

async function fetchFake(url, init = {}) {
  const u = String(url);
  const json = (obj, delay = 0) =>
    new Promise((r) =>
      setTimeout(
        () =>
          r({
            ok: true,
            status: 200,
            headers: { get: () => "application/json" },
            json: async () => obj,
          }),
        delay,
      ),
    );
  if (u.startsWith("api/areas"))
    return json({ areas: [{ area: "tc", title: "TinkerClaw", root: "agent:main:tinker:r" }] });
  if (u.startsWith("api/session"))
    return json({ sid: "sid-1", chat: "agent:main:tinker:r", title: "TinkerClaw" });
  if (u.startsWith("api/tts")) {
    assert.equal(init?.method, "POST", "speech text goes in a POST body");
    assert.equal(u, "api/tts", "no answer text in the URL");
    const { text } = JSON.parse(init.body);
    note("tts", { text });
    return { ok: true, status: 200, blob: async () => ({ tts: text, n: ++blobN }) };
  }
  if (u.startsWith("api/turn")) {
    note("turn_post", { bytes: init.body?.size, type: init.headers?.["content-type"] });
    if (turnReply)
      return json({ ms: { asr: 1, brain: 1, total: 2 }, lang: "en", ...turnReply }, turnDelay);
    return json(
      {
        heard: "how is it going",
        say: turnSay,
        lang: "en",
        ms: { asr: 1000, brain: 2000, total: 3000 },
      },
      turnDelay,
    );
  }
  if (u.startsWith("api/pending")) {
    const items = pendingOnce;
    pendingOnce = [];
    return json({ items });
  }
  if (u.startsWith("api/metrics")) {
    const b = JSON.parse(init.body);
    assert.equal(b.sid, "sid-1", "a metric names its live talk session");
    note("metric", { metric: b.kind, ms: b.ms });
    return json({ ok: true });
  }
  throw new Error(`unexpected fetch ${u}`);
}

const URLx = Object.assign(
  function (...a) {
    return new URL(...a);
  },
  {
    createObjectURL: (b) => `blob:${b.tts}#${b.n}`,
    revokeObjectURL() {},
  },
);

const ctx = vm.createContext({
  document,
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  performance,
  Promise,
  Math,
  JSON,
  URLSearchParams,
  Float32Array,
  String,
  Object,
  Array,
  Number,
  Error,
  Blob: FakeBlob,
  URL: URLx,
  location: { search: "?chat=agent:main:tinker:r" },
  navigator: {
    language: "en-GB",
    mediaDevices: {
      getUserMedia: async (c) => {
        note("gum", { audio: c.audio });
        return { getTracks: () => [{ stop() {} }] };
      },
    },
  },
  AudioContext: class {
    createMediaStreamSource() {
      return { connect() {} };
    }
    createAnalyser() {
      return {
        fftSize: 0,
        getFloatTimeDomainData(a) {
          a.fill(level);
        },
      };
    }
    close() {
      return Promise.resolve();
    }
  },
  MediaRecorder: FakeRecorder,
  Audio: FakeAudio,
  fetch: fetchFake,
  window: { MediaRecorder: FakeRecorder },
});
vm.runInContext(src, ctx, { filename: "app.js" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const since = (t0, kind) => log.filter((e) => e.t >= t0 && e.kind === kind);
const result = {};

await sleep(50);
await els.talk.onclick();
await sleep(300); // silence: the floor settles, the ack clip is fetched
const gum = log.find((e) => e.kind === "gum").audio;
assert.equal(
  JSON.stringify(gum),
  JSON.stringify({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
);
assert.ok(
  log.some((e) => e.kind === "tts" && e.text === "One moment."),
  "ack clip fetched at start",
);

// 1. a 40 ms click is not speech
let t0 = performance.now();
level = 0.1;
await sleep(40);
level = 0;
await sleep(900);
result.blip = { turns: since(t0, "turn_post").length, discarded: since(t0, "rec_discard").length };
assert.equal(result.blip.turns, 0);
assert.equal(result.blip.discarded, 1);

// 2. one 600 ms utterance → one turn, answer spoken, first_word_ms posted
t0 = performance.now();
level = 0.1;
await sleep(600);
level = 0;
const tEnd = performance.now();
await sleep(1600);
const turns = since(t0, "turn_post");
const firstWord = since(t0, "metric").find((m) => m.metric === "first_word_ms");
result.utterance = {
  turns: turns.length,
  sentToServerAfterSpeechEndMs: turns[0] ? Math.round(turns[0].t - tEnd) : null,
  tts: since(t0, "tts").map((e) => e.text),
  first_word_ms: firstWord?.ms,
};
assert.equal(turns.length, 1);
assert.equal(turns[0].type, "audio/webm;codecs=opus");
assert.deepEqual(result.utterance.tts, ["Fine, sir. All good."]);
assert.ok(firstWord && firstWord.ms > 700 && firstWord.ms < 1400, `first_word_ms ${firstWord?.ms}`);

// 3. echo margin: while Jarvis plays, a level 1.5x the quiet threshold does not interrupt
turnSay = "This is a long answer that keeps talking for a while, sir.";
audioMs = 3000;
t0 = performance.now();
level = 0.1;
await sleep(500);
level = 0;
await sleep(1100); // turn + answer starts playing
const playingAt = performance.now();
level = 0.018;
await sleep(700);
level = 0; // echo-like level
result.echo = {
  pausesDuringEcho: log.filter((e) => e.t >= playingAt && e.kind === "pause").length,
  playStarted: since(t0, "play").length,
};
assert.ok(result.echo.playStarted >= 1, "answer was playing");
assert.equal(result.echo.pausesDuringEcho, 0, "echo-level sound did not barge in");

// 4. barge-in: real speech over the answer pauses it at once and posts bargein_ms
const tb = performance.now();
level = 0.1;
await sleep(400);
level = 0;
await sleep(1200);
const pause = log.find((e) => e.t >= tb && e.kind === "pause");
const barge = log.find((e) => e.t >= tb && e.kind === "metric" && e.metric === "bargein_ms");
result.bargein = {
  pausedAfterOnsetMs: pause ? Math.round(pause.t - tb) : null,
  bargein_ms: barge?.ms,
  newTurn: log.filter((e) => e.t >= tb && e.kind === "turn_post").length,
};
assert.ok(pause, "playback paused");
assert.ok(
  result.bargein.pausedAfterOnsetMs < 250,
  `paused after ${result.bargein.pausedAfterOnsetMs} ms`,
);
assert.ok(barge && barge.ms >= 100 && barge.ms < 250, `bargein_ms ${barge?.ms}`);
assert.equal(result.bargein.newTurn, 1, "his words became the next turn");
await sleep(3500);
audioMs = 400;

// 5. slow turn: the ack plays after 1.2 s, then the answer
turnSay = "Here it is, sir.";
turnDelay = 1700;
t0 = performance.now();
level = 0.1;
await sleep(500);
level = 0;
const tEnd5 = performance.now();
await sleep(3000);
const ack = since(t0, "metric").find((m) => m.metric === "ack_ms");
const plays = since(t0, "play").map((e) => e.url.split("#")[0]);
result.ack = { ack_ms: ack?.ms, playOrder: plays };
// The ack plays 1.2 s after the turn is sent, i.e. ~1.9 s after he stopped speaking.
assert.ok(ack && ack.ms >= 1850 && ack.ms < 2200, `ack_ms ${ack?.ms}`);
assert.deepEqual(plays, ["blob:One moment.", "blob:Here it is, sir."]);
turnDelay = 200;

// 6. a pending helper result waits for silence, and is not spoken while he talks
pendingOnce = [
  { id: "p1", say: "The forest worker built the oak. It waits for review.", lang: "en" },
];
t0 = performance.now();
level = 0.1;
await sleep(2600); // he keeps talking through the next poll
const spokenWhileTalking = since(t0, "tts").filter((e) => e.text.startsWith("The forest")).length;
level = 0;
const tq = performance.now();
await sleep(1800);
const spoken = log.find((e) => e.t >= tq && e.kind === "tts" && e.text.startsWith("The forest"));
result.pending = {
  spokenWhileTalking,
  spokenAfterSilenceMs: spoken ? Math.round(spoken.t - tq) : null,
};
assert.equal(spokenWhileTalking, 0);
assert.ok(spoken, "pending result spoken after silence");

// 7. the Confirm card (re-review B): one reply that cancels the old read-back and brings a new one keeps the
// new card; a hush takes the card away, because the service cancelled it.
const card = () => ({
  id: vm.runInContext("st.confirm?.id ?? null", ctx),
  hidden: els.confirm.hidden,
  text: els["confirm-text"].textContent,
});
const utter = async (reply) => {
  turnReply = reply;
  level = 0.1;
  await sleep(500);
  level = 0;
  await sleep(1500);
};
const rb = (id, title, text) => ({ id, kind: "send", ticket: `t-${id}`, title, text, expires: 0 });
await utter({
  heard: "tell forest to use oak",
  say: "Send to Forest: use oak. Say yes to confirm.",
  confirm: rb("c1", "Forest", "use oak"),
});
result.card = { first: card() };
assert.deepEqual(result.card.first, { id: "c1", hidden: false, text: "Send to Forest: use oak" });
await utter({
  heard: "actually tell water instead: use oak",
  say: "Send to Water: use oak. Say yes to confirm.",
  cancelled: "c1",
  confirm: rb("c2", "Water", "use oak"),
});
result.card.replaced = card();
assert.deepEqual(
  result.card.replaced,
  { id: "c2", hidden: false, text: "Send to Water: use oak" },
  "the new card stays",
);
await utter({ heard: "quiet", hush: true, say: "", cancelled: "c2" });
result.card.hushed = card();
assert.equal(result.card.hushed.id, null, "a hush takes the cancelled card away");
assert.equal(result.card.hushed.hidden, true);
turnReply = null;

await els.talk.onclick(); // stop
console.log(JSON.stringify(result));
