import { BASE } from "./base.js";
import { deckPath } from "./deck.js";
import { prefsReady } from "./prefs.js";
import { installSpeech, speechState } from "./reader-speech.js";

const view = window.deckView;
const st = speechState();
// The reader counts pages from one. The channel counts slides from zero.
// Requesting text (including lookahead for audio and the native queue) never turns a slide.
const app = {
  get page() {
    return view.index + 1;
  },
  set page(page) {
    view.go(page - 1);
  },
  get pagesCount() {
    return view.count;
  },
};

const pending = new Map();
function sentences(page) {
  if (!st.pages.has(page)) {
    const result = new Promise((resolve) => {
      pending.set(page, resolve);
      if (!view.send({ t: "text", index: page - 1 })) {
        pending.delete(page);
        resolve({ list: [] });
      }
    });
    st.pages.set(page, result);
  }
  return st.pages.get(page);
}
view.on("text", (message) => {
  const page = message.index + 1;
  const resolve = pending.get(page);
  if (!resolve) return;
  pending.delete(page);
  const data = {
    list: message.sentences.map(({ id, text, head, end, start }) => ({
      start,
      id,
      text,
      page,
      pause: head ? "head" : end ? "para" : "",
    })),
  };
  st.ready.set(page, data);
  resolve(data);
});

function draw() {
  const sentence = st.cur && st.ready.get(st.cur.page)?.list[st.cur.idx];
  view.send({ t: "mark", id: sentence?.id ?? null });
}

// Only a reader control may start speech. A selection in the frame supplies
// a position, never a command. Offsets distinguish repeated words on the slide.
let selected;
view.on("sel", ({ index, offset, quote }) => {
  selected = Number.isInteger(offset) && quote.trim() ? { page: index + 1, offset } : null;
});
view.on("selClear", () => {
  selected = null;
});
view.on("at", ({ index }) => {
  if (selected?.page !== index + 1) selected = null;
});
async function fromSelection() {
  const pos = selected,
    doc = st.doc;
  if (!pos || !doc) return;
  selected = null;
  view.send({ t: "selClear" });
  const { list } = await sentences(pos.page);
  if (doc !== st.doc || !list.length) return;
  return {
    page: pos.page,
    idx: Math.max(
      0,
      list.findLastIndex((s) => s.start <= pos.offset),
    ),
  };
}

await prefsReady;
const stopButton = document.createElement("button");
stopButton.id = "readerStop";
stopButton.className = "toolbarButton readerBtn";
stopButton.type = "button";
stopButton.title = stopButton.textContent = "Stop reading";
const speech = installSpeech({
  st,
  app,
  sentences,
  draw,
  save,
  fromSelection,
  ended() {
    st.cur = null;
    draw();
  },
});
const read = document.getElementById("readerPlay");
read.title = "Read from the selected sentence or this slide and continue to the end";
read.after(stopButton);
stopButton.addEventListener("click", speech.stop);

// Play always starts on the visible slide. Resume is a separate, explicit jump.
const controls = document.getElementById("readerControls");
controls.insertAdjacentHTML(
  "afterbegin",
  `
  <button id="readerResume" type="button" class="toolbarButton readerBtn" hidden></button>
  <button id="readerPrev" type="button" class="toolbarButton readerBtn" title="Previous paragraph" aria-label="Previous paragraph">⏮ ¶</button>
  <button id="readerNext" type="button" class="toolbarButton readerBtn" title="Next paragraph" aria-label="Next paragraph">¶ ⏭</button>
`,
);
const resume = document.getElementById("readerResume");
let saved,
  writes = Promise.resolve();
const bookmark = (path) => BASE + "/api/bookmark?doc=" + encodeURIComponent(path);
function showSaved(pos) {
  saved = pos;
  resume.hidden = !pos;
  if (!pos) return;
  resume.textContent = "↻ " + pos.page;
  resume.title = "Resume reading on slide " + pos.page;
}
function save() {
  const path = deckPath();
  const sentence = st.cur && speech.entry(st.cur);
  if (!path || !sentence) return;
  const pos = { page: st.cur.page, idx: st.cur.idx, text: sentence.text.slice(0, 120) };
  showSaved(pos);
  writes = writes
    .then(async () => {
      const response = await fetch(bookmark(path), { method: "PUT", body: JSON.stringify(pos), keepalive: true });
      if (!response.ok) throw new Error("Bookmark save failed: " + response.status);
    })
    .catch((err) => console.error("[deck] saving reading position", err));
}
resume.onclick = async () => {
  const pos = saved,
    doc = st.doc;
  if (!pos) return;
  const { list } = await sentences(pos.page);
  if (doc !== st.doc) return;
  const idx =
    list[pos.idx]?.text.slice(0, 120) === pos.text ? pos.idx : list.findIndex((s) => s.text.slice(0, 120) === pos.text);
  const target = idx >= 0 ? { page: pos.page, idx } : await speech.firstFrom(pos.page);
  if (target && doc === st.doc) speech.read(target);
};
async function skip(dir) {
  if (!st.doc || speech.skipNative(dir)) return;
  const doc = st.doc,
    gen = st.gen;
  let { page, idx } = st.cur || { page: app.page, idx: 0 };
  const { list } = await sentences(page);
  if (dir > 0) {
    while (idx < list.length && !list[idx].pause) idx++;
    idx++;
    if (idx >= list.length) {
      const next = await speech.firstFrom(page + 1);
      if (!next) return;
      ({ page, idx } = next);
    }
  } else {
    while (!idx && page > 1 && doc === st.doc) {
      page--;
      idx = (await sentences(page)).list.length;
    }
    if (idx) idx--;
    const previous = (await sentences(page)).list;
    if (!previous.length) return;
    while (idx && !previous[idx - 1].pause) idx--;
  }
  if (doc !== st.doc || gen !== st.gen) return;
  if (st.playing) return speech.read({ page, idx });
  speech.stop();
  st.cur = { page, idx };
  if (page !== app.page) app.page = page;
  draw();
  save();
}
document.getElementById("readerPrev").onclick = () => skip(-1);
document.getElementById("readerNext").onclick = () => skip(1);

let generation = 0;
function ready() {
  st.doc = `deck-${performance.timeOrigin}-${++generation}`;
  read.disabled = false;
  const path = deckPath(),
    doc = st.doc;
  if (!path) return;
  fetch(bookmark(path))
    .then((r) => r.json())
    .then((pos) => {
      if (
        doc === st.doc &&
        !saved &&
        Number.isInteger(pos.page) &&
        pos.page > 0 &&
        pos.page <= view.count &&
        Number.isInteger(pos.idx) &&
        pos.idx >= 0 &&
        typeof pos.text === "string"
      )
        showSaved(pos);
    })
    .catch((err) => console.error("[deck] loading reading position", err));
}
function reset() {
  selected = null;
  speech.stop();
  speech.resetLanguage();
  showSaved(null);
  st.doc = null;
  read.disabled = true;
  for (const resolve of pending.values()) resolve({ list: [] });
  pending.clear();
  st.ready.clear();
  st.pages.clear();
}
view.on("reset", reset);
view.on("error", () => {
  if (pending.size) {
    reset();
    ready();
  }
});
view.on("hello", ready);
read.disabled = !view.count;
if (view.count) ready();
