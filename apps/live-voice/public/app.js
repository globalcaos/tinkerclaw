// Jarvis Live talk page. All URLs are relative: the page runs under /live/ behind the phone door.
const $ = (id) => document.getElementById(id);
const ONSET_MS = 120;
const END_SILENCE_MS = 700;
const CANDIDATE_GAP_MS = 60;
const ACK_AFTER_MS = 1200;
const MIN_UTTERANCE_MS = 250;
const ACK_TEXT = { en: "One moment.", es: "Un momento." };

const st = {
  sid: null,
  chat: null,
  lang: "en",
  on: false,
  stream: null,
  ctx: null,
  analyser: null,
  samples: null,
  floor: 0.004,
  speaking: false,
  candAt: 0,
  lastLoudAt: 0,
  recorder: null,
  chunks: [],
  playing: null,
  speakGen: 0,
  speaking_out: 0,
  turnsInFlight: 0,
  ack: {},
  later: [],
  confirm: null,
  confirmTimer: null,
  timers: [],
  last: {},
};

const now = () => performance.now();

function status(text) {
  if ($("status").textContent !== text) $("status").textContent = text;
}

function log(cls, who, text) {
  const li = document.createElement("li");
  li.className = cls;
  if (who) {
    const b = document.createElement("b");
    b.textContent = `${who}:`;
    li.append(b);
  }
  li.append(document.createTextNode(text));
  $("log").prepend(li);
  while ($("log").children.length > 40) $("log").lastChild.remove();
}

function showMetrics() {
  const m = st.last;
  const parts = [];
  if (m.asr != null) parts.push(`asr ${m.asr} ms`);
  if (m.brain != null) parts.push(`brain ${m.brain} ms`);
  if (m.total != null) parts.push(`turn ${m.total} ms`);
  if (m.first_word_ms != null) parts.push(`first word ${m.first_word_ms} ms`);
  if (m.bargein_ms != null) parts.push(`barge-in ${m.bargein_ms} ms`);
  $("metrics").textContent = parts.join(" · ") || "No turns yet.";
}

function metric(kind, ms) {
  st.last[kind] = Math.round(ms);
  showMetrics();
  if (!st.sid) return; // the service counts only lines from a live talk session
  fetch("api/metrics", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid: st.sid, kind, ms: Math.round(ms) }),
  }).catch(() => {});
}

async function api(pathAndQuery, init) {
  const res = await fetch(pathAndQuery, init);
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) throw new Error(body?.error || `${res.status}`);
  return body;
}

// ─── playback ───

function playUrl(url) {
  return new Promise((resolve) => {
    const audio = new Audio(url);
    st.playing = audio;
    const done = () => {
      if (st.playing === audio) st.playing = null;
      resolve(audio);
    };
    audio.onended = done;
    audio.onpause = done;
    audio.onerror = done;
    audio.play().catch(done);
  });
}

function stopPlayback() {
  st.speakGen += 1;
  if (st.playing) {
    st.playing.pause();
    st.playing = null;
  }
}

// The answer text goes in a POST body, never in a URL (URLs are what gets logged).
function ttsUrl(text, lang) {
  return fetch("api/tts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid: st.sid, lang, text }),
  })
    .then((r) => {
      if (!r.ok) throw new Error(`tts ${r.status}`);
      return r.blob();
    })
    .then((b) => URL.createObjectURL(b));
}

export function sentences(text) {
  const parts = String(text || "").match(/[^.!?¡¿]*[.!?]+["')\]]*|[^.!?]+$/g) || [];
  const out = [];
  for (const p of parts.map((s) => s.trim()).filter(Boolean)) {
    if (out.length && out[out.length - 1].length < 12) out[out.length - 1] += ` ${p}`;
    else out.push(p);
  }
  return out;
}

/** Speak sentence by sentence; every sentence's audio is fetched at once and played in order. */
async function speak(text, lang, endedAt) {
  const list = sentences(text);
  if (!list.length) return;
  st.speaking_out += 1;
  try {
    await speakList(list, lang, endedAt);
  } finally {
    st.speaking_out -= 1;
  }
}

async function speakList(list, lang, endedAt) {
  const gen = st.speakGen;
  const urls = list.map((s) => ttsUrl(s, lang).catch(() => null));
  while (st.playing) {
    await new Promise((r) => setTimeout(r, 40));
    if (gen !== st.speakGen) return;
  }
  for (let i = 0; i < urls.length; i += 1) {
    const url = await urls[i];
    if (gen !== st.speakGen) break;
    if (!url) continue;
    if (i === 0 && endedAt) {
      const p = playUrl(url);
      st.playing?.addEventListener("playing", () => metric("first_word_ms", now() - endedAt), {
        once: true,
      });
      await p;
    } else {
      await playUrl(url);
    }
    URL.revokeObjectURL(url);
  }
}

// ─── turns ───

async function sendTurn(blob, endedAt) {
  st.turnsInFlight += 1;
  const gen = st.speakGen;
  let acked = false;
  const ackTimer = setTimeout(() => {
    const url = st.ack[st.lang];
    if (url && !st.playing && gen === st.speakGen) {
      acked = true;
      metric("ack_ms", now() - endedAt);
      playUrl(url);
    }
  }, ACK_AFTER_MS);
  try {
    const q = new URLSearchParams({ sid: st.sid, lang: st.lang });
    const r = await api(`api/turn?${q}`, {
      method: "POST",
      headers: { "content-type": blob.type || "application/octet-stream" },
      body: blob,
    });
    clearTimeout(ackTimer);
    st.last.asr = r.ms?.asr;
    st.last.brain = r.ms?.brain;
    st.last.total = r.ms?.total;
    showMetrics();
    if (!r.heard) return;
    log("him", "You", r.heard);
    // Old card off first (re-review B): one reply can cancel the old read-back and bring a new one, and a
    // hush cancels it on the service too. Only the card that was cancelled goes; a newer one stays.
    if (r.cancelled && st.confirm?.id === r.cancelled) hideConfirm();
    if (r.done) hideConfirm();
    if (r.hush) return;
    if (r.say) log("jarvis", "Jarvis", r.say);
    if (r.lang && r.lang !== st.lang) setLang(r.lang);
    if (r.confirm) showConfirm(r.confirm);
    if (gen !== st.speakGen) return; // he spoke again: this answer is not played over him
    if (acked) await waitIdle(gen);
    await speak(r.say, r.lang || st.lang, endedAt);
  } catch (err) {
    clearTimeout(ackTimer);
    log("err", "", `Turn failed: ${err.message}`);
  } finally {
    st.turnsInFlight -= 1;
  }
}

async function waitIdle(gen) {
  while (st.playing && gen === st.speakGen) await new Promise((r) => setTimeout(r, 40));
}

// ─── voice activity ───

function pickMime() {
  for (const m of ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4", "audio/webm"]) {
    if (window.MediaRecorder?.isTypeSupported?.(m)) return m;
  }
  return "";
}

function startRecorder() {
  const mimeType = pickMime();
  const rec = new MediaRecorder(st.stream, mimeType ? { mimeType } : undefined);
  st.chunks = [];
  rec.ondataavailable = (e) => e.data.size && st.chunks.push(e.data);
  rec.start();
  st.recorder = rec;
}

function discardRecorder() {
  const rec = st.recorder;
  st.recorder = null;
  if (rec && rec.state !== "inactive") {
    rec.ondataavailable = null;
    rec.onstop = null;
    rec.stop();
  }
  st.chunks = [];
}

function finishUtterance(startedAt, endedAt) {
  const rec = st.recorder;
  st.recorder = null;
  if (!rec || rec.state === "inactive") return;
  rec.onstop = () => {
    const blob = new Blob(st.chunks, { type: rec.mimeType || "audio/webm" });
    st.chunks = [];
    if (endedAt - startedAt < MIN_UTTERANCE_MS || !blob.size) return;
    sendTurn(blob, endedAt);
  };
  rec.stop();
}

function tick() {
  if (!st.analyser) return;
  st.analyser.getFloatTimeDomainData(st.samples);
  let sum = 0;
  for (const v of st.samples) sum += v * v;
  const rms = Math.sqrt(sum / st.samples.length);
  const t = now();
  // His own Jarvis leaks back a little even with echo cancellation: ask for more while it plays.
  const threshold = Math.max(st.floor * 3, 0.012) * (st.playing ? 1.8 : 1);
  const loud = rms > threshold;
  $("level").firstElementChild.style.width = `${Math.min(100, (rms / threshold) * 50)}%`;

  if (!loud && !st.speaking && !st.candAt) st.floor = Math.max(0.002, st.floor * 0.98 + rms * 0.02);
  if (loud) {
    st.lastLoudAt = t;
    if (!st.speaking) {
      if (!st.candAt) {
        st.candAt = t;
        startRecorder();
      } else if (t - st.candAt >= ONSET_MS) {
        st.speaking = true;
        $("talk").classList.add("listening");
        status("Listening…");
        if (st.playing) {
          stopPlayback();
          metric("bargein_ms", now() - st.candAt);
        } else {
          st.speakGen += 1; // an answer still on its way will not start over him
        }
      }
    }
  } else if (!st.speaking && st.candAt && t - st.lastLoudAt > CANDIDATE_GAP_MS) {
    st.candAt = 0;
    discardRecorder();
  }
  if (st.speaking && t - st.lastLoudAt >= END_SILENCE_MS) {
    const startedAt = st.candAt;
    st.speaking = false;
    st.candAt = 0;
    $("talk").classList.remove("listening");
    status("Thinking…");
    // He stopped at the last loud frame, END_SILENCE_MS ago: the speed metrics count from there.
    finishUtterance(startedAt, st.lastLoudAt);
  }
  if (!st.speaking && !st.candAt && !st.playing && !st.speaking_out) {
    if (st.turnsInFlight === 0) status("Your turn, sir.");
    if (st.later.length && st.turnsInFlight === 0 && t - st.lastLoudAt >= END_SILENCE_MS) {
      const item = st.later.shift();
      log("note", "Jarvis", item.say);
      speak(item.say, item.lang || st.lang, null);
    }
  }
}

async function pollPending() {
  if (!st.sid) return;
  try {
    const r = await api(`api/pending?${new URLSearchParams({ sid: st.sid })}`);
    st.later.push(...(r.items || []));
  } catch {}
}

// ─── confirmation card ───

function showConfirm(c) {
  st.confirm = c;
  $("confirm-text").textContent =
    c.kind === "send" ? `Send to ${c.title}: ${c.text}` : `Stop ${c.title}?`;
  $("confirm").hidden = false;
  clearTimeout(st.confirmTimer);
  st.confirmTimer = setTimeout(hideConfirm, 60_000);
}

function hideConfirm() {
  st.confirm = null;
  clearTimeout(st.confirmTimer);
  $("confirm").hidden = true;
}

async function answerConfirm(yes) {
  const c = st.confirm;
  if (!c) return;
  hideConfirm();
  try {
    const res = await fetch("api/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sid: st.sid, id: c.id, yes }),
    });
    const r = await res.json();
    if (r.say) {
      log(r.ok === false ? "err" : "jarvis", "Jarvis", r.say);
      speak(r.say, st.lang, null);
    }
  } catch (err) {
    log("err", "", `Confirm failed: ${err.message}`);
  }
}

// ─── start / stop ───

function setLang(lang) {
  st.lang = lang === "es" ? "es" : "en";
  $("lang").value = st.lang;
  if (st.sid && !st.ack[st.lang]) fetchAck(st.lang);
}

function fetchAck(lang) {
  return ttsUrl(ACK_TEXT[lang], lang)
    .then((u) => (st.ack[lang] = u))
    .catch(() => {});
}

async function start() {
  st.chat = $("chat").value;
  if (!st.chat) return status("No mega-chat to talk to.");
  status("Opening the microphone…");
  st.stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  st.ctx = new AudioContext();
  const src = st.ctx.createMediaStreamSource(st.stream);
  st.analyser = st.ctx.createAnalyser();
  st.analyser.fftSize = 1024;
  st.samples = new Float32Array(st.analyser.fftSize);
  src.connect(st.analyser);
  const s = await api("api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat: st.chat }),
  });
  st.sid = s.sid;
  fetchAck(st.lang);
  st.on = true;
  st.lastLoudAt = now();
  st.timers.push(setInterval(tick, 20), setInterval(pollPending, 2000));
  $("talk").setAttribute("aria-pressed", "true");
  $("talk").textContent = "On";
  log("note", "", `Talking with ${s.title}.`);
  status("Your turn, sir.");
}

function stop() {
  st.on = false;
  for (const t of st.timers) clearInterval(t);
  st.timers = [];
  stopPlayback();
  discardRecorder();
  st.stream?.getTracks().forEach((t) => t.stop());
  st.ctx?.close();
  st.analyser = null;
  st.speaking = false;
  st.candAt = 0;
  for (const u of Object.values(st.ack)) URL.revokeObjectURL(u);
  st.ack = {};
  st.sid = null;
  st.later = [];
  hideConfirm();
  $("talk").setAttribute("aria-pressed", "false");
  $("talk").textContent = "Talk";
  $("talk").classList.remove("listening");
  status("Off");
}

async function init() {
  const params = new URLSearchParams(location.search);
  setLang(params.get("lang") || ((navigator.language || "").startsWith("es") ? "es" : "en"));
  try {
    const { areas } = await api("api/areas");
    for (const a of areas) {
      const o = document.createElement("option");
      o.value = a.root;
      o.textContent = a.title;
      $("chat").append(o);
    }
    const want = params.get("chat");
    if (want && areas.some((a) => a.root === want)) $("chat").value = want;
  } catch (err) {
    status(`Could not load the mega-chats: ${err.message}`);
  }
  $("talk").onclick = () =>
    st.on
      ? stop()
      : start().catch((err) => {
          status(`Could not start: ${err.message}`);
          stop();
        });
  $("lang").onchange = (e) => setLang(e.target.value);
  $("chat").onchange = () =>
    st.on && (stop(), start().catch((err) => status(`Could not start: ${err.message}`)));
  $("confirm-yes").onclick = () => answerConfirm(true);
  $("confirm-no").onclick = () => answerConfirm(false);
}

init();
