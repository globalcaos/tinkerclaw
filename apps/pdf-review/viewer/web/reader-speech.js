import { BASE } from "./base.js";
import { pref, setPref } from "./prefs.js";

// Each document adapter supplies a one-based page cursor, sentence lists and
// painting. Only the PDF adapter has bookmarks, split sentences and live edits.
export function speechState() {
  return {
    doc: null, // document identity for the native queue
    pages: new Map(), // page -> Promise<{list}>: the reading list that starts on this page
    ready: new Map(), // page -> resolved {list}
    audio: new Audio(),
    clips: new Map(), // "voice|page|idx" -> Promise<blob URL>
    cur: null, // {page, idx} being read
    playing: false,
    gen: 0, // bumped on every jump; a stale reading loop sees the change and exits
    wake: null,
    mark: null, // saved place, from the server
    ownFlip: false,
    follow: true, // the view turns pages with the voice; false while you look at another page
    alias: new Set(), // earlier fingerprints of this file (rebuilt PDFs): the phone app's list still names them
    carry: Promise.resolve(), // a rebuilt PDF came in: the place being found in it again (onDocument)
  };
}

// Account for the silence already in each clip. The remaining gap scales with speed.
const GAP = 0.85;
const EXTRA = { para: 0.5 * GAP, head: 2 - GAP };
const speed = () => Number(pref("speed", "1")); // per device (prefs.js)
const voiceName = () => localStorage.getItem("reader.voice") || "";

// The mobile speech bridge can live on the page around the reader.
const NATIVE = (() => {
  try {
    const host = window.parent !== window ? window.parent : window;
    return typeof host.JarvisNative?.speak === "function" ? host : null;
  } catch {
    return null; // a parent on another origin
  }
})();
const PHONE_VOICE = "phone";
const usePhone = () => Boolean(NATIVE) && (voiceName() === PHONE_VOICE || voiceName().startsWith("phone:"));

export function installSpeech({
  st, app, sentences, draw, save = () => {}, spokenText, piece,
  forget = () => {}, fileName = () => "", findSaid, fromSelection, markPos,
  update, ended,
}) {
  const phoneLang = () => (voiceName().startsWith("phone:") ? "voice:" + voiceName().slice(6) : docLang);
  // The paper's language for the phone voice: English unless its words are clearly Catalan or Spanish.
  function guessLang(text) {
    const words = text.toLowerCase().match(/\p{L}+/gu) || [];
    const n = (set) => words.filter((w) => set.has(w)).length;
    const en = n(new Set(["the", "and", "of", "to", "is", "that", "with", "for"]));
    const ca = n(new Set(["els", "amb", "per", "és", "una", "dels", "als", "i"]));
    const es = n(new Set(["los", "con", "por", "es", "una", "del", "y", "las"]));
    if (en >= ca && en >= es) return "en-GB";
    return ca >= es ? "ca-ES" : "es-ES";
  }

  // Newer apps own the queue while the screen is locked. Follow each native
  // reader event to turn pages, highlight the current sentence and save it.
  const QUEUE = Boolean(NATIVE && typeof NATIVE.JarvisNative.readQueue === "function");
  const useQueue = () => QUEUE && usePhone();
  const nat = { active: false, healed: false };
  let queueSeq = 0;
  const rlog = (ev, d = {}) => window.__clientLog?.(ev, { voice: voiceName(), ...d });
  const natState = () => ({ nat: QUEUE ? { active: nat.active, stale: Boolean(nat.stale), held: Boolean(nat.held) } : null });
  const docTitle = () => (document.title || fileName()).replace(/\.pdf$/i, "");
  // gate (holdQueue): the list is built from `pos` but its first part waits for the gate, and the page's place is
  // left to the app's events meanwhile.
  async function readNative(pos, gate = null, job = null) {
    const gen = gate ? st.gen : ++st.gen;
    if (!gate) rlog("reader-start", { via: "app", page: pos?.page, idx: pos?.idx, from: pos?.from ?? null, ...natState() });
    if (!gate) {
      nat.held?.cancel();
      st.audio.pause();
      st.wake?.();
      st.cur = pos;
      st.follow = true;
      st.playing = true;
      nat.active = true;
      ui();
    }
    const first = (await sentences(pos.page)).list;
    if (st.gen !== gen) return job?.cancel();
    if (!docLang) docLang = guessLang(first.map((x) => x.text).join(" "));
    if (!gate) { draw(); save(); }
    const q = `${Date.now()}-${++queueSeq}`;
    // "page|idx|from" of this list -> its words, and the rows in order: the app names its rows so, also after a swap.
    const said = new Map(), order = [];
    let rows = [];
    let para = 0;
    let sent = false;
    const flush = (more) => {
      const msg = JSON.stringify({ q, doc: st.doc, title: docTitle(), rate: speed(), lang: phoneLang(), items: rows, more });
      if (!sent) { nat.stale = false; nat.said = said; nat.order = order; nat.listDoc = st.doc; } // the app's list from now on
      if (sent) NATIVE.JarvisNative.readAppend(msg);
      else NATIVE.JarvisNative.readQueue(msg);
      sent = true;
      rows = [];
    };
    const opened = async () => { // a held list: its first part goes when the gate opens, or never
      job.ready = true;
      job.check?.();
      return (await gate) && st.gen === gen;
    };
    let lastPage = pos.page;
    for (let p = pos; p && st.gen === gen; p = await after(p)) {
      const e = (await sentences(p.page)).list[p.idx];
      if (!e || st.gen !== gen) break;
      const words = spoken(p);
      // [words, printed page, pause after it, paragraph number, then this sentence's place in the page's list]
      if (words) rows.push([words, e.page, e.pause || "", para, p.page, p.idx, p.from ?? -1]);
      if (words) { said.set(`${p.page}|${p.idx}|${p.from ?? -1}`, words); order.push(`${p.page}|${p.idx}|${p.from ?? -1}`); }
      if (e.pause) para++;
      if (p.page !== lastPage) {
        forget(lastPage - 3);
        lastPage = p.page;
      }
      // The first sentences go at once so the voice starts; the rest follows in larger parts.
      if (rows.length >= (sent ? 120 : 6)) {
        if (!sent && gate && !(await opened())) return;
        flush(true);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    if (st.gen !== gen || (!sent && gate && !(await opened()))) return;
    flush(false);
  }

  // A row of the app's list ("page|idx|from"), as a place in the file shown now: the same numbers while the list was
  // made from this file, else found by its words (a rebuilt PDF came in since).
  async function appPlace(key) {
    if (!key) return null;
    const [page, idx, from] = key.split("|").map(Number);
    if (nat.listDoc === st.doc) return { page, idx, ...(from >= 0 ? { from } : {}) };
    const words = nat.said?.get(key);
    return words ? findSaid(words, page) : null;
  }

  // 2026-11-20. The app starts a new list from its first row at once (JarvisReader.kt `load`, QUEUE_FLUSH), so a list
  // sent while it speaks cuts the sentence. After an edit or a rebuilt PDF the app's list holds old words (or places in
  // the old file): a new one is built ahead, from the sentence after the one being spoken, and sent from the event
  // handler the moment the app says it has started that sentence (expect), so the app starts it again within a few ms.
  function holdQueue() {
    nat.held?.cancel();
    if (!useQueue() || !nat.active) return;
    let open;
    const gate = new Promise((r) => (open = r));
    const job = {
      ready: false, expect: null,
      go() { if (!job.ready || nat.held !== job) return false; nat.held = null; open(true); return true; },
      cancel() { if (nat.held === job) nat.held = null; open(false); },
      // Built too late: the app has started that sentence, or gone past it. Build again from where it is now.
      check() {
        if (nat.held !== job || !job.ready || !job.expect) return;
        const o = nat.order || [];
        if (o.indexOf(nat.last) >= o.indexOf(job.expect)) { job.cancel(); holdQueue(); }
      },
    };
    nat.held = job;
    (async () => {
      await st.carry;
      const i = nat.order?.indexOf(nat.last) ?? -1;
      job.expect = i >= 0 ? nat.order[i + 1] : null;
      // From the app's own next row, not from the page's place: the page follows the app's events a moment late.
      let from = await appPlace(job.expect);
      if (!from && job.expect) { const here = await appPlace(nat.last); from = here ? await after(here) : null; }
      if (!from || nat.held !== job) return job.cancel();
      await readNative(from, gate, job);
    })().catch((err) => { console.error("[reader] building the app's new list failed", err); job.cancel(); });
  }
  // After a long time behind the lock screen the events of every sentence read arrive together: only
  // the newest one is acted on, so the page saves the place once, not once per missed sentence.
  let newest = null;
  let following = false;
  NATIVE?.addEventListener("jarvis-native", async (ev) => {
    if (ev.detail?.ev !== "reader") return;
    const d = ev.detail;
    if (Number.isInteger(d.page) && (d.doc === st.doc || st.alias.has(d.doc))) {
      const key = `${d.page}|${d.idx}|${d.from ?? -1}`;
      // The app has just started the sentence a list built ahead begins with: that list goes now, in this handler.
      if (d.state === "at" && d.playing && key === nat.held?.expect) nat.held.go();
      nat.last = key;
      nat.held?.check();
    }
    newest = d;
    if (following) return;
    following = true;
    try {
      while (newest) {
        const d = newest;
        newest = null;
        await onNative(d);
      }
    } catch (err) {
      console.error("[reader] following the app's reading failed", err);
    } finally {
      following = false;
    }
  });
  let lastApp = "";
  async function onNative(d) {
    // Every NEW state the service reports, once (a long reading repeats "at" for each sentence).
    const key = `${d.state}|${d.playing}|${d.active}|${d.doc === st.doc}|${d.message || ""}`;
    if (key !== lastApp) {
      lastApp = key;
      rlog("reader-app", { state: d.state, playing: d.playing, active: d.active, page: d.page, idx: d.idx, sameDoc: d.doc === st.doc || st.alias.has(d.doc), message: d.message ? String(d.message).slice(0, 160) : undefined, ...natState() });
    }
    // Speed changed on the notification or the cover screen: the menu here shows it.
    if (d.rate && d.rate !== String(speed())) {
      setPref("speed", d.rate);
      $("readerSpeed").value = d.rate;
    }
    if (!st.doc || (d.doc !== st.doc && !st.alias.has(d.doc))) {
      if (d.active === false) nat.active = false;
      return; // nothing kept, or the app is reading another document
    }
    // A native stop acknowledgement can still include the last row.
    if (d.state === "stopped" && !nat.active) return;
    if (ended && !st.cur && !nat.active) return;
    await st.carry;
    if (!d.active) {
      // Only a kept place (the app was closed since): take it when it is newer than the saved one.
      nat.active = false;
      if (st.playing && !useQueue()) return;
      if (st.mark && !(d.ts > Date.parse(st.mark.at))) {
        if (useQueue()) { rlog("reader-kept-place", { wasPlaying: st.playing, state: d.state, ts: d.ts }); st.playing = false; ui(); }
        return;
      }
    } else nat.active = true;
    const gen = st.gen;
    if (Number.isInteger(d.page)) {
      let pos = { page: d.page, idx: d.idx, ...(d.from >= 0 ? { from: d.from } : {}) };
      // A row of a list made before a rebuilt PDF came in: its place there, found again in the file shown by its words.
      if (d.doc !== st.doc) {
        const words = nat.said?.get(`${d.page}|${d.idx}|${d.from ?? -1}`);
        pos = (words && (await findSaid(words, d.page))) || (st.cur && d.state === "at" ? await after(st.cur) : st.cur) || pos;
      }
      await sentences(pos.page);
      if (st.gen !== gen) return;
      // The app's list holds old words and no list is being built ahead (holdQueue): a new list from the sentence the app
      // has just started.
      if (nat.stale && !nat.held && d.playing && d.state === "at" && useQueue()) return readNative(pos);
      const e = entry(pos);
      if (e) {
        const moved = !st.cur || st.cur.page !== pos.page || st.cur.idx !== pos.idx;
        st.cur = pos;
        if (d.playing && st.follow && app.page !== e.page) {
          st.ownFlip = true;
          app.page = e.page;
          st.ownFlip = false;
        }
        draw();
        if (moved) save();
      }
    }
    st.playing = Boolean(d.playing);
    ui();
    if (d.playing && d.state === "at") nat.healed = false; // reading: the next failure may be healed again
    if (ended && (d.state === "ended" || d.state === "stopped")) {
      nat.active = false;
      ended();
    }
    if (d.state === "error") {
      showError(new Error(d.message || "the phone voice failed"));
      if (useQueue() && !nat.healed) healApp();
    }
  }

  // Stop forces the phone service to rebuild its engine. Retry once from the
  // failed sentence. A new press or successful "at" event allows another heal.
  function healApp() {
    nat.healed = true;
    const at = st.cur;
    rlog("reader-heal", { at: at ? `${at.page}:${at.idx}` : null, ...natState() });
    NATIVE.JarvisNative.readCtl("stop", "");
    nat.active = false;
    if (!at) return;
    const gen = st.gen;
    setTimeout(() => { if (st.gen === gen && !st.playing) read(at); }, 500);
  }
  // The page slept behind the lock screen while the app read on: ask where it is now.
  if (QUEUE) document.addEventListener("visibilitychange", () => !document.hidden && NATIVE.JarvisNative.readCtl("state", ""));

  // The phone voice's sentence in flight: its id and how to finish it.
  let saying = null;
  let sayId = 0;
  NATIVE?.addEventListener("jarvis-native", (ev) => {
    const d = ev.detail;
    if (d?.ev !== "tts" || !saying || d.id !== saying.id) return;
    const s0 = saying;
    saying = null;
    if (d.state === "done") s0.resolve();
    else s0.reject(new Error(d.message || "the phone voice failed"));
  });
  let docLang = "";
  // The accent and voice codes are the same in both readers.
  const ACCENT = { "en-GB": "British", "en-US": "American", "en-AU": "Australian", "en-IN": "Indian", "es-ES": "Spanish", "es-US": "Latin American", "ca-ES": "Catalan" };
  const MALE = new Set(["gbb", "gbd", "rjs", "iol", "iom", "tpd", "eed", "eef", "esd", "esf", "bmj", "rjm"]);
  const FEMALE = new Set(["gba", "gbc", "gbg", "fis", "iob", "iog", "sfg", "tpc", "tpf", "eea", "eec", "eee", "esc", "ese", "caf", "bmh"]);
  function prettyVoice(v) {
    const code = (v.name.match(/-x-([a-z]{3})/) || [])[1] || "";
    const who = MALE.has(code) ? "Male" : FEMALE.has(code) ? "Female" : "Voice";
    const accent = ACCENT[v.locale] || v.locale;
    return `📱 ${accent} ${who}${code ? " · " + code.toUpperCase() : ""}${v.network ? " (online)" : ""}`;
  }
  const DEFAULT_PHONE = /-x-gbd-/;
  // The phone's voices, English, Spanish and Catalan only, appended to the voice menu.
  NATIVE?.addEventListener("jarvis-native", (ev) => {
    const d = ev.detail;
    if (d?.ev !== "voices" || !Array.isArray(d.list)) return;
    const sel = $("readerVoice");
    sel.querySelectorAll("option[data-phone]").forEach((o) => o.remove());
    // Men first, then by accent: the voice he is looking for is near the top.
    const rank = (v) => (MALE.has((v.name.match(/-x-([a-z]{3})/) || [])[1]) ? 0 : 1);
    for (const v of [...d.list].sort((a, b) => rank(a) - rank(b) || a.locale.localeCompare(b.locale))) {
      if (!/^(en|es|ca)\b/.test(v.locale) || !v.installed && !v.network) continue;
      const o = document.createElement("option");
      o.value = "phone:" + v.name;
      o.dataset.phone = "1";
      o.textContent = prettyVoice(v);
      sel.append(o);
    }
    // 2026-11-08 (need: no clipped first words, short gaps): the offline copy of the voice first. The
    // network copy fetches every sentence before speaking it. The flag was renamed so phones pick again once.
    if (voiceName() === PHONE_VOICE || !localStorage.getItem("reader.gbdLocal")) {
      const gbd = d.list.filter((v) => DEFAULT_PHONE.test(v.name)).sort((a, b) => b.installed - a.installed || a.network - b.network)[0];
      if (gbd) {
        localStorage.setItem("reader.voice", "phone:" + gbd.name);
        localStorage.setItem("reader.gbdLocal", "1");
      }
    }
    sel.value = voiceName();
  });
  async function firstFrom(page) {
    for (let p = page; p <= app.pagesCount; p++) {
      if ((await sentences(p)).list.length) return { page: p, idx: 0 };
    }
    return null;
  }

  async function after(pos) {
    const d = await sentences(pos.page);
    const cur = d.list[pos.idx];
    let n = pos.idx + 1 < d.list.length ? { page: pos.page, idx: pos.idx + 1 }
      : pos.page < app.pagesCount ? await firstFrom(pos.page + 1) : null;
    if (n && cur?.cont) {
      const e = (await sentences(n.page)).list[n.idx];
      if (e && e.page === cur.cont.page && e.start === cur.cont.start) n = await after(n); // its end, already read
    }
    return n;
  }

  // The stretch of text a position covers: its sentence, or from `pos.from` to the sentence end.
  const entry = (pos) => st.ready.get(pos.page)?.list[pos.idx];
  // All voices get identical casing and emoji filtering.
  function smallCaps(t) {
    return t.replace(/(?<![\p{L}\p{N}])\p{Lu}[\p{Lu}'’]+(?![\p{L}\p{N}])/gu, (w) => w.toLowerCase());
  }
  const EMOJI = /[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\p{Co}|[\uFE0E\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/gu;
  function noEmoji(t) {
    return t.replace(EMOJI, "").replace(/\s{2,}/g, " ").trim();
  }
  // Every voice gets its words here: the server's (clip), the phone's sentence (read) and the phone app's list (readNative).
  function spoken(pos) {
    return smallCaps(noEmoji(spokenText ? spokenText(pos) : entry(pos).text));
  }
  // Local Piper falls back to the same voice on the server if the worker fails.
  const LOCAL = "browser:";
  let localWorker = null;
  let localSeq = 0;
  const localWait = new Map(); // id -> {resolve, reject}
  function localTts(text, voice) {
    if (!localWorker) {
      localWorker = new Worker(BASE + "/viewer/web/localvoice-worker.js");
      localWorker.onmessage = ({ data }) => {
        const w = localWait.get(data.id);
        localWait.delete(data.id);
        if (data.error) w?.reject(new Error(data.error));
        else w?.resolve(new Blob([data.wav], { type: "audio/wav" }));
      };
      localWorker.onerror = (e) => {
        console.error("[reader] the browser voice failed to start", e.message || e);
        for (const w of localWait.values()) w.reject(new Error("browser voice worker failed"));
        localWait.clear();
        localWorker = null;
      };
    }
    const id = ++localSeq;
    return new Promise((resolve, reject) => {
      localWait.set(id, { resolve, reject });
      localWorker.postMessage({ id, text, voice });
    });
  }
  function serverTts(text, voice) {
    return fetch(BASE + "/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice }),
    }).then((r) => {
      if (!r.ok) throw new Error(`tts HTTP ${r.status}`);
      return r.blob();
    });
  }

  const clipKey = (pos) => `${voiceName()}|${pos.page}|${pos.idx}|${pos.from ?? ""}`;
  function clip(pos) {
    const key = clipKey(pos);
    if (!st.clips.has(key)) {
      const v = voiceName();
      st.clips.set(key, sentences(pos.page).then(() => {
        const text = spoken(pos);
        if (!v.startsWith(LOCAL)) return serverTts(text, v);
        return localTts(text, v.slice(LOCAL.length)).catch((err) => {
          console.error("[reader] browser voice failed, asking the server", err);
          return serverTts(text, v.slice(LOCAL.length));
        });
      }).then((b) => URL.createObjectURL(b)));
    }
    return st.clips.get(key);
  }

  function dropClip(pos) {
    const key = clipKey(pos);
    st.clips.get(key)?.then((u) => URL.revokeObjectURL(u)).catch(() => {});
    st.clips.delete(key);
  }

  async function read(pos) {
    if (pos && useQueue()) return readNative(pos);
    if (pos) rlog("reader-start", { via: usePhone() ? "page-phone" : NATIVE ? "pi-in-app" : "pi", page: pos.page, idx: pos.idx, from: pos.from ?? null, ...natState() });
    if (QUEUE && nat.active) { // another voice was picked: the app's own reading ends
      nat.active = false;
      NATIVE.JarvisNative.readCtl("stop", "");
    }
    const gen = ++st.gen;
    st.audio.pause();
    st.wake?.();
    st.cur = pos;
    st.follow = true;
    st.playing = Boolean(pos);
    ui();
    while (st.cur && st.gen === gen) {
      await st.carry;
      if (st.gen !== gen || !st.cur) break;
      const pos = st.cur;
      const e = (await sentences(pos.page)).list[pos.idx];
      if (!e) break;
      if (st.gen !== gen) return;
      if (st.cur !== pos) continue; // a rebuilt PDF came in meanwhile: its place is st.cur now
      if (!spoken(pos)) {
        const next = await after(pos);
        if (st.gen === gen) st.cur = next;
        continue;
      }
      if (st.follow && app.page !== e.page) {
        st.ownFlip = true;
        app.page = e.page;
        st.ownFlip = false;
      }
      draw();
      save();
      ui();
      if (usePhone()) {
        if (!docLang) docLang = guessLang((await sentences(pos.page)).list.map((x) => x.text).join(" "));
        try {
          await new Promise((resolve, reject) => {
            const id = String(++sayId);
            saying = { id, resolve, reject };
            st.wake = () => { if (saying?.id === id) saying = null; resolve(); };
            NATIVE.JarvisNative.speak(id, spoken(pos), String(speed()), phoneLang());
          });
        } catch (err) {
          console.error("[reader] the phone voice failed", err);
          showError(err);
          break;
        }
        if (st.gen !== gen) return;
        const extra = EXTRA[e.pause] || 0;
        if (extra) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, (1000 * extra) / speed());
            st.wake = () => { clearTimeout(t); resolve(); };
          });
          if (st.gen !== gen) return;
        }
        await st.carry;
        if (st.gen !== gen) return;
        const next = await after(st.cur);
        if (st.gen === gen) st.cur = next;
        continue;
      }
      let url;
      try {
        url = await clip(pos);
      } catch (err) {
        if (st.gen !== gen) return;
        dropClip(pos);
        console.error("[reader] speech for this sentence failed", err);
        showError(err);
        break;
      }
      // A canceled read must not start more speech requests for the old document.
      st.carry.then(async () => {
        if (st.cur !== pos || st.gen !== gen) return;
        let next = pos;
        for (let i = 0; i < 2; i++) {
          next = await after(next);
          if (!next || st.gen !== gen) return;
          clip(next).catch(() => {}); // reported when this sentence is reached
        }
      });
      if (st.gen !== gen) return;
      const doc0 = st.doc;
      st.audio.src = url;
      st.audio.playbackRate = speed();
      const done = new Promise((resolve) => {
        st.wake = resolve;
        st.audio.onended = resolve;
      });
      if (st.playing) {
        try { await st.audio.play(); }
        catch (err) {
          if (st.gen !== gen) return;
          // Pause can interrupt play() while the browser is starting the clip.
          // Keep the completion waiter alive for the subsequent resume.
          if (st.playing) {
            showError(err);
            st.audio.removeAttribute("src");
            break;
          }
        }
      }
      if (e.cont) {
        // Turn the page about when the voice reaches the page break.
        const share = (piece(e, pos.from).own || "").length / Math.max(1, piece(e, pos.from).text.length);
        const flip = () => {
          if (st.gen !== gen || st.cur !== pos || st.audio.paused || !st.follow || app.page === e.cont.page) return;
          st.ownFlip = true;
          app.page = e.cont.page;
          st.ownFlip = false;
        };
        const later = () => setTimeout(flip, (1000 * share * st.audio.duration) / speed());
        if (st.audio.duration) later(); else st.audio.addEventListener("loadedmetadata", later, { once: true });
      }
      await done;
      if (st.doc === doc0 && st.gen === gen) dropClip(pos); // after a swap the key names a place in the new file
      if (st.gen !== gen) return;
      const extra = EXTRA[e.pause] || 0;
      if (extra) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, (1000 * extra) / speed());
          st.wake = () => { clearTimeout(t); resolve(); };
        });
        if (st.gen !== gen) return;
      }
      // A rebuilt PDF that came in while this sentence was spoken has moved the place to the same sentence in it.
      await st.carry;
      if (st.gen !== gen) return;
      const next = await after(st.cur);
      if (st.gen === gen) st.cur = next;
    }
    if (st.gen === gen) {
      st.playing = false;
      ui();
      if (!st.cur) ended?.();
    }
  }

  function pause() {
    rlog("reader-pause", natState());
    st.playing = false;
    st.audio.pause();
    if (QUEUE && nat.active) {
      NATIVE.JarvisNative.readCtl("pause", ""); // the app keeps the sentence; Read goes on with it
      return ui();
    }
    if (NATIVE) {
      // The phone voice cannot be paused mid-sentence: stop it and end this reading; ▶ Read starts
      // again from the saved sentence.
      NATIVE.JarvisNative.stopSpeaking();
      st.gen++;
      st.wake?.();
    }
    ui();
  }
  async function toggle() {
    nat.healed = false; // every press gets one heal after an app error
    const took = (path) => rlog("reader-press", { path, playing: st.playing, cur: st.cur ? `${st.cur.page}:${st.cur.idx}` : null, ...natState() });
    // Selected words win even while it reads: Read jumps there instead of pausing.
    const sel = await fromSelection?.();
    if (sel) { took("selection"); return read(sel); }
    if (st.playing) { took("pause"); return pause(); }
    if (QUEUE && nat.active && st.cur && useQueue() && nat.stale) { took("new-list"); return read(st.cur); } // its list holds old words
    if (QUEUE && nat.active && st.cur && useQueue()) { // the app paused on this sentence: it goes on
      took("app-resume");
      st.playing = true;
      st.follow = true;
      ui();
      return NATIVE.JarvisNative.readCtl("resume", "");
    }
    // 2026-11-09 (need: after a pause, go on from the remembered sentence wherever the view is).
    if (st.cur && !NATIVE && st.audio.src && !st.audio.ended) {
      took("audio-resume");
      st.playing = true;
      st.follow = true;
      const e = entry(st.cur);
      if (e && app.page !== e.page) {
        st.ownFlip = true;
        app.page = e.page;
        st.ownFlip = false;
      }
      ui();
      return st.audio.play().catch((err) => console.error("[reader] audio play failed", err));
    }
    if (st.cur) { took("from-place"); return read(st.cur); }
    if (st.mark) { took("from-saved"); return read(await markPos()); }
    took("from-page");
    const gen = st.gen;
    const pos = await firstFrom(app.page);
    if (st.gen === gen) return read(pos);
  }

  function skipNative(dir) {
    if (!useQueue() || !nat.active) return false;
    NATIVE.JarvisNative.readCtl(dir > 0 ? "next" : "prev", "");
    return true;
  }

  // Rebuild queue entries after the current utterance without cutting it short.
  function invalidateSpeech({ rebuilt = false } = {}) {
    const pos = st.cur;
    const playing = pos && clipKey(pos);
    for (const [key, url] of st.clips) {
      if (key !== playing) url.then((u) => URL.revokeObjectURL(u)).catch(() => {});
      if (rebuilt || key !== playing) st.clips.delete(key);
    }
    if (useQueue() && nat.active) {
      nat.stale = true;
      if (rebuilt) setTimeout(holdQueue, 0);
      else holdQueue();
    }
  }

  function stop() {
    if (saying) NATIVE.JarvisNative.stopSpeaking();
    nat.held?.cancel();
    read(null);
    st.audio.removeAttribute("src");
    st.audio.load();
    invalidateSpeech();
    draw();
  }

  // ---- toolbar -------------------------------------------------------------------------------
  const bar = document.createElement("div");
  bar.id = "readerControls";
  bar.innerHTML = `
    <button id="readerPlay" class="toolbarButton readerBtn" title="Read aloud from the selected text, your saved place, or the top of this page">▶ Read</button>
    <button id="readerSettings" class="toolbarButton readerBtn" title="Reading settings: speed and voice" aria-label="Reading settings">Settings</button>
    <span id="readerError" hidden></span>`;
  document.getElementById("toolbarViewerRight").prepend(bar);
  const $ = (id) => document.getElementById(id);
  // Speed and voice change rarely, so they live in a pop-up (2026-11-10). A pick applies at once and is
  // remembered: the pop-up has no save button, it closes on ✕, Esc or a click outside.
  const settings = document.createElement("dialog");
  settings.id = "readerSettingsDialog";
  settings.innerHTML = `
    <div class="recentHead"><b>Reading settings</b><button type="button" class="recentClose" aria-label="Close">✕</button></div>
    <label class="setRow">Speed
      <select id="readerSpeed">${[0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2].map((v) => `<option value="${v}">${v}×</option>`).join("")}</select>
    </label>
    <label class="setRow">Voice <select id="readerVoice"></select></label>`;
  document.body.append(settings);
  $("readerSettings").addEventListener("click", () => settings.showModal());
  settings.querySelector(".recentClose").addEventListener("click", () => settings.close());
  settings.addEventListener("click", (e) => { if (e.target === settings) settings.close(); });
  $("readerSpeed").value = String(speed());

  function ui() {
    $("readerPlay").textContent = st.playing ? "⏸ Pause" : "▶ Read";
    $("readerPlay").classList.toggle("on", st.playing);
    $("readerPlay").setAttribute("aria-label", st.playing ? "Pause" : "Read aloud");
    update?.();
    $("readerError").hidden = true;
  }

  function showError(err) {
    const msg = err instanceof Error ? err.message : String(err);
    rlog("reader-error", { msg: msg.slice(0, 200) });
    // The red line at the end of a phone's toolbar was easy to miss: a press that fails also says so in a note.
    document.querySelector(".rdNote")?.remove();
    const note = document.createElement("div");
    note.className = "wrNote rdNote";
    note.textContent = `Reading stopped: ${msg.slice(0, 120)}`;
    document.body.append(note);
    setTimeout(() => note.remove(), 6000);
    $("readerError").textContent = `Reading stopped: ${msg} (devtools console has full error)`;
    $("readerError").hidden = false;
  }

  $("readerPlay").addEventListener("pointerdown", (e) => e.preventDefault()); // keep the selection alive
  $("readerPlay").addEventListener("click", toggle);
  $("readerSpeed").addEventListener("change", (e) => {
    setPref("speed", e.target.value);
    st.audio.playbackRate = speed();
    if (QUEUE && nat.active) NATIVE.JarvisNative.readCtl("rate", e.target.value);
  });
  $("readerVoice").addEventListener("change", (e) => {
    localStorage.setItem("reader.voice", e.target.value);
    if (st.playing && st.cur) read(st.cur); // restart the sentence in the new voice
    else if (st.cur) {
      // A paused clip or phone queue belongs to the old voice.
      const pos = st.cur;
      stop();
      st.cur = pos;
      draw();
    }
  });

  fetch(BASE + "/api/voices").then((r) => r.json()).then(({ default: def, voices }) => {
    // one-time move to Kokoro (2026-10-18); after that, his own pick sticks
    // A voice this server does not have (Kokoro saved on the laptop, opened on the Pi) falls back too.
    if (NATIVE) voices = [PHONE_VOICE, ...voices];
    else voices = [...voices.filter((v) => !v.startsWith("kokoro:")).map((v) => LOCAL + v), ...voices];
    if (NATIVE && !localStorage.getItem("reader.phoneVoice")) {
      localStorage.setItem("reader.voice", PHONE_VOICE); // once: the app's own voice by default
      localStorage.setItem("reader.phoneVoice", "1");
      localStorage.setItem("reader.kokoro", "1");
    }
    const phoneNamed = NATIVE && voiceName().startsWith("phone:");
    if (!voiceName() || !localStorage.getItem("reader.kokoro") || (!phoneNamed && !voices.includes(voiceName()))) {
      localStorage.setItem("reader.voice", def);
      localStorage.setItem("reader.kokoro", "1");
    }
    // Once (2026-11-28): a browser moves to the voice made on its own machine, unless the server speaks Kokoro on a GPU.
    if (!NATIVE && !localStorage.getItem("reader.guestVoice")) {
      localStorage.setItem("reader.guestVoice", "1");
      const v = voiceName();
      if (!def.startsWith("kokoro:") && voices.includes(LOCAL + v)) localStorage.setItem("reader.voice", LOCAL + v);
    }
    const label = (v) => v === PHONE_VOICE ? "📱 Phone (automatic)"
      : v.startsWith(LOCAL) ? `💻 ${v.slice(LOCAL.length).replace(/-(medium|high|low|x_low)$/, "")} (this computer)`
      : v.replace(/-(medium|high|low|x_low)$/, "");
    $("readerVoice").replaceChildren(...voices.map((v) => new Option(label(v), v)));
    $("readerVoice").value = voiceName();
    NATIVE?.JarvisNative.voices?.(); // older apps have no voice list; the answer arrives as an event
  }).catch((err) => console.error("[reader] voice list failed", err));

  if ("mediaSession" in navigator) {
    navigator.mediaSession.setActionHandler("play", () => !st.playing && toggle());
    navigator.mediaSession.setActionHandler("pause", () => st.playing && pause());
  }

  return {
    read, toggle, stop, firstFrom, after, entry, ui, skipNative, invalidateSpeech,
    resetLanguage() { docLang = ""; },
    askNative() { if (QUEUE) NATIVE.JarvisNative.readCtl("state", ""); },
  };
}
