import { BASE } from "./base.js";
import { prefsReady } from "./prefs.js";
import { installSpeech, speechState } from "./reader-speech.js";
import { writer } from "./writer.js";

// pdf-review read-aloud. Speaks the document sentence by sentence with an offline voice (server.py
// /api/tts), highlights the sentence being read, turns the pages, and saves the exact sentence after
// each one (server.py /api/bookmark) so the next session resumes there. Reading order runs down the
// main column; a margin note is read after the paragraph beside it, and a sentence or paragraph cut
// by a page break is read whole (2026-10-18).
const app = window.PDFViewerApplication;
await app.initializedPromise;
await prefsReady;
const bus = app.eventBus;

// Running headers, footers and page numbers can only sit outside this band (fraction of page height,
// PDF y points up). A line out there is still read unless it holds a page number or repeats, digits
// aside, at the edge of a nearby page: the Ink & Switch essay prints body text right to the edge.
const BODY_TOP = 0.93;
const BODY_BOTTOM = 0.07;
const edgeKey = (t) => t.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
const isPageNo = (t) =>
  /^\s*(page\s*)?(\d{1,4}|(?=[ivxlc])c{0,3}(xc|xl|l?x{0,3})(ix|iv|v?i{0,3}))(\s*(of|\/)\s*\d{1,4})?\s*$/i.test(t);
const MAX_CHUNK = 700; // longer "sentences" (tables, reference lists) are cut at a comma or space; Kokoro splits
// long text itself, so a real sentence stays whole (380 split them, 2026-10-18)
const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });

const st = {
  ...speechState(),
  raw: new Map(), // page -> Promise<analysis of that page alone>
  rawReady: new Map(), // page -> resolved analysis, for drawing synchronously
  url: "", // the file the lists above were read from: a document loaded at the same url is its rebuilt PDF
  drawn: null, // what draw() last marked: {page, boxes, typed: boxes on a Write editor's words, moved: boxes moved by an edit above}
};

const modeOf = (vals) => {
  const n = new Map();
  for (const [v, w] of vals) n.set(v, (n.get(v) || 0) + w);
  return [...n].sort((x, y) => y[1] - x[1])[0]?.[0] ?? 0;
};
const openSentence = (x) => !/[.!?…:;]["”’)\]]*$/.test(x.text);
const joinText = (a, b) => (/\p{L}-$/u.test(a) && /^\p{Ll}/u.test(b) ? a.slice(0, -1) + b : `${a} ${b}`);
// A long book: the lists of pages far from the place being read are dropped; they are rebuilt on demand.
function forget(page) {
  if (st.cur && Math.abs(st.cur.page - page) <= 3) return;
  for (const m of [st.raw, st.rawReady, st.pages, st.ready, edgeCache]) m.delete(page);
}

// Split a page into lines, then into blocks: titles (bigger, or a whole line in bold) and
// paragraphs (a blank gap, a first-line indent, or a short last line ending a sentence). Sentences
// are cut inside a block only, so a title is read and highlighted on its own. The last sentence of a
// block carries `pause`: "para" or "head", the extra silence read() leaves after it.
function layout(lines, text, { ragged = false } = {}) {
  const mode = (vals) => {
    const n = new Map();
    for (const [v, w] of vals) n.set(v, (n.get(v) || 0) + w);
    return [...n].sort((x, y) => y[1] - x[1])[0]?.[0] ?? 0;
  };
  const body = mode(lines.map((l) => [l.size, l.end - l.start]));
  const plain = lines.filter((l) => Math.abs(l.size - body) < 0.6);
  const left = mode(plain.map((l) => [Math.round(l.x0), l.end - l.start]));
  const rights = plain.map((l) => l.x1).sort((x, y) => x - y);
  const right = rights[Math.floor(rights.length * 0.9)] ?? 0;
  const dys = [];
  for (let i = 1; i < plain.length; i++) {
    const dy = plain[i - 1].y - plain[i].y;
    if (dy > 0 && dy < 3 * body) dys.push(dy);
  }
  dys.sort((x, y) => x - y);
  const pitch = dys[Math.floor(dys.length / 2)] || 1.2 * body;
  const tail = (l) => text.slice(l.start, l.end).trimEnd();
  const ends = (l) => /[.!?:;)"”’]$/.test(tail(l));
  // Geometry of one type size: on a page with a character card the card's small print is the most common size, and
  // the story's bigger type was read as a title line by line, so every line end cut a sentence and the page break
  // never joined (2026-11-21). A size with two lines or more, one of them running to the column's right edge, is
  // wrapped text; its own left edge and line pitch decide its paragraphs.
  const geo = new Map();
  const geoOf = (size) => {
    const key = Math.round(size * 2) / 2;
    if (!geo.has(key)) {
      const same = lines.filter((l) => Math.abs(l.size - size) < 0.6);
      const g = { left, right, pitch: pitch * Math.max(1, size / body), text: false };
      if (same.length >= 2 && Math.abs(size - body) >= 0.6) {
        // Flush left, not centred: a three-line title is wide too, but its lines start at different places.
        const gl = mode(same.map((l) => [Math.round(l.x0), l.end - l.start]));
        g.text = same.filter((l) => Math.abs(l.x0 - gl) < 2).length >= 2 && same.some((l) => l.x1 >= right - 0.08 * (right - left));
        if (g.text && same.length >= 3) {
          g.left = gl;
          const rs = same.map((l) => l.x1).sort((x, y) => x - y);
          g.right = rs[Math.floor(rs.length * 0.9)];
        }
      }
      geo.set(key, g);
    }
    return geo.get(key);
  };
  const lowerStart = (l) => /^[\s"“‘(]*\p{Ll}/u.test(text.slice(l.start, l.end));
  const looksHead = (l) => (l.end - l.start < 160 && l.size >= 1.08 * body && !geoOf(l.size).text) ||
    (l.bold > 0.9 * (l.end - l.start) && l.end - l.start < 100 && !/[.,;]$/.test(tail(l)));
  // A line that starts in lowercase goes on with the line above: a title only when that line is a title of its size.
  const heads = [];
  lines.forEach((l, i) => heads.push(looksHead(l) && (!lowerStart(l) || (i > 0 && heads[i - 1] && Math.abs(lines[i - 1].size - l.size) < 0.6))));
  const blocks = [];
  let cur = null;
  lines.forEach((l, i) => {
    const prev = lines[i - 1];
    const head = heads[i];
    let split = !cur || head !== cur.head;
    if (!split && head) split = Math.abs(l.size - prev.size) > 0.6 || prev.y - l.y > 2.2 * pitch;
    if (!split && !head) {
      const dy = prev.y - l.y;
      const g = geoOf(l.size);
      const indent = l.x0 - g.left;
      split = dy > 1.4 * g.pitch ||
        (indent > 0.7 * l.size && indent < 4 * l.size && ends(prev)) ||
        (!ragged && prev.x1 < g.right - 0.12 * (g.right - g.left) && ends(prev) && dy > 0);
    }
    if (split) blocks.push((cur = { start: l.start, end: l.end, head, first: l, last: l }));
    else Object.assign(cur, { end: l.end, last: l });
  });
  // The page's last block runs on overleaf unless it is a title or visibly ends its paragraph.
  const lastBlock = blocks[blocks.length - 1];
  if (lastBlock && !lastBlock.head) {
    const l = lastBlock.last;
    const g = geoOf(l.size);
    lastBlock.open = !(ends(l) && l.x1 < g.right - 0.12 * (g.right - g.left));
  }
  return blocks;
}

// The lines of a page outside the body band: {key, y, pageNo} per line, keyed by the line's baseline.
const edgeCache = new Map();
function edgeLines(page) {
  if (!edgeCache.has(page)) {
    edgeCache.set(page, (async () => {
      const pdfPage = await app.pdfDocument.getPage(page);
      const [, y0, , y1] = pdfPage.view;
      const byY = new Map();
      for (const it of (await pdfPage.getTextContent()).items) {
        if (typeof it.str !== "string" || !it.str.trim()) continue;
        const rel = (it.transform[5] - y0) / (y1 - y0);
        if (rel <= BODY_TOP && rel >= BODY_BOTTOM) continue;
        const y = Math.round(it.transform[5]);
        const l = byY.get(y) || { text: "", pageNo: false };
        l.text += ` ${it.str}`;
        l.pageNo ||= isPageNo(it.str);
        byY.set(y, l);
      }
      return byY;
    })());
  }
  return edgeCache.get(page);
}

// Is the edge line at baseline y on this page a running header/footer?
async function running(page, y) {
  const mine = (await edgeLines(page)).get(y);
  if (!mine || mine.pageNo) return true;
  const key = edgeKey(mine.text);
  for (const k of [-1, 1, -2, 2]) {
    const q = page + k;
    if (q < 1 || q > app.pagesCount) continue;
    for (const l of (await edgeLines(q)).values()) if (edgeKey(l.text) === key) return true;
  }
  return false;
}

function analyse(page) {
  if (!st.raw.has(page)) {
    st.raw.set(page, (async () => {
      const pdfPage = await app.pdfDocument.getPage(page);
      const [, y0, , y1] = pdfPage.view;
      const tc = await pdfPage.getTextContent();
      // Font names (for bold) arrive with the operator list; a rendered page already has them.
      await pdfPage.getOperatorList().catch((err) => console.error("[reader] font list failed", err));
      const boldFont = new Map();
      const isBold = (fn) => {
        if (!boldFont.has(fn)) {
          let f = null;
          try { f = pdfPage.commonObjs.has(fn) ? pdfPage.commonObjs.get(fn) : null; } catch { f = null; }
          boldFont.set(fn, Boolean(f && (f.bold || /bold|black|heavy|semibold|demi/i.test(f.name || ""))));
        }
        return boldFont.get(fn);
      };
      // Print that is not part of the text (2026-12-04: a book's grey lines for the illustrator, figure and scene
      // numbers). The book sets it in Latin Modern Sans Quotation, a typeface nothing else here uses, and the voice
      // leaves it out. Left out here, it also never joins or cuts the sentences around it.
      const silentFont = new Map();
      const isSilent = (fn) => {
        if (!silentFont.has(fn)) {
          let f = null;
          try { f = pdfPage.commonObjs.has(fn) ? pdfPage.commonObjs.get(fn) : null; } catch { f = null; }
          silentFont.set(fn, /LMSansQuot/i.test(f?.name || ""));
        }
        return silentFont.get(fn);
      };
      let text = "";
      const runs = [];
      const lines = [];
      let line = null;
      const softHyphens = new Set();
      // Letter-spaced type (the book's small-caps card label, 2026-11-21): pdf.js puts a "space" of about a seventh
      // of the letter height between every two letters ("CH A R A C T E R"), and the voice spelled them. A real word
      // space is wider than a third of the height, so only the thin ones between two single letters are dropped.
      const thinGap = (k) => {
        const it = tc.items[k], a = tc.items[k - 1], b = tc.items[k + 1];
        return /^\s+$/.test(it.str) && !it.hasEOL && /^\p{L}$/u.test(a?.str || "") && /^\p{L}$/u.test(b?.str || "") &&
          it.width < 0.35 * (Math.hypot(it.transform[2], it.transform[3]) || it.height);
      };
      for (let k = 0; k < tc.items.length; k++) {
        const it = tc.items[k];
        if (typeof it.str !== "string" || thinGap(k)) continue;
        if (isSilent(it.fontName)) continue;
        const rel = (it.transform[5] - y0) / (y1 - y0);
        if ((rel > BODY_TOP || rel < BODY_BOTTOM) && await running(page, Math.round(it.transform[5]))) continue;
        if (it.str) {
          const [, , c, d, e, f] = it.transform;
          const h = Math.hypot(c, d) || it.height;
          if (!line || line.closed || Math.abs(f - line.y) > 0.6 * Math.max(h, line.h)) {
            // A new line that pdf.js did not flag with an end-of-line still needs a word break.
            if (line && !line.closed && text && !/[\s-]$/.test(text)) text += " ";
            line = { start: text.length, end: text.length, y: f, x0: e, x1: e, h, sizes: [], bold: 0 };
            lines.push(line);
          }
          const bold = it.str.trim() !== "" && isBold(it.fontName);
          runs.push({ start: text.length, end: text.length + it.str.length, it, bold });
          text += it.str;
          line.end = text.length;
          line.x0 = Math.min(line.x0, e);
          line.x1 = Math.max(line.x1, e + it.width);
          line.h = Math.max(line.h, h);
          line.sizes.push([Math.round(h * 2) / 2, it.str.length]);
          if (bold) line.bold += it.str.length;
        }
        if (it.hasEOL) {
          if (text.endsWith("-")) softHyphens.add(text.length - 1);
          else if (!text.endsWith(" ")) text += " ";
          if (line) line.closed = true;
        }
      }
      for (const l of lines) {
        const n = new Map();
        for (const [v, w] of l.sizes) n.set(v, (n.get(v) || 0) + w);
        l.size = [...n].sort((x, y) => y[1] - x[1])[0][0];
      }
      const chars = (l) => l.end - l.start;
      const speakable = (start, end) => {
        let speak = "";
        for (let i = start; i < end; i++) {
          if (!(softHyphens.has(i) && /\p{Ll}/u.test(text[i + 1] || ""))) speak += text[i];
        }
        return speak.replace(/\s+/g, " ").trim();
      };
      const boldShare = (start, end) => {
        let all = 0, bold = 0;
        for (const r of runs) {
          const n = Math.min(end, r.end) - Math.max(start, r.start);
          if (n > 0) { all += n; if (r.bold) bold += n; }
        }
        return all ? bold / all : 0;
      };
      // Margin notes: lines wholly right of the main column's right edge (or left of its left edge).
      // When they hold a big share of the page they are a second column of text, not notes.
      const body = modeOf(lines.map((l) => [l.size, chars(l)]));
      const left = modeOf(lines.filter((l) => Math.abs(l.size - body) < 0.6).map((l) => [Math.round(l.x0), chars(l)]));
      const atLeft = lines.filter((l) => Math.abs(l.x0 - left) < 2).map((l) => l.x1).sort((x, y) => x - y);
      const right = atLeft[Math.floor(atLeft.length * 0.9)] ?? Infinity;
      // A margin note is a narrow column of its own: a short line that starts where wide lines start is main text
      // (a sentence's last word "no." under a card's small print, whose left edge set the column; 2026-11-21).
      const wideAt = (x) => lines.some((m) => Math.abs(m.x0 - x) < 2 && m.x1 - m.x0 >= 0.6 * (right - left));
      let side = lines.filter((l) => (l.x0 >= right - 0.5 * body || l.x1 <= left + 0.5 * body) && !wideAt(l.x0));
      if (side.reduce((n, l) => n + chars(l), 0) > 0.35 * lines.reduce((n, l) => n + chars(l), 0)) side = [];
      const mainLines = lines.filter((l) => !side.includes(l));

      const toSentences = (blocks) => blocks.map((b) => {
        const list = [];
        const push = (start, end) => {
          const speak = speakable(start, end);
          if (/[\p{L}\p{N}]/u.test(speak)) list.push({ page, start, end, text: speak });
        };
        const pushChunked = (start, end) => {
          while (end - start > MAX_CHUNK) {
            const window = text.slice(start, start + MAX_CHUNK);
            const cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" "));
            const stop = start + (cut > 40 ? cut + 1 : MAX_CHUNK);
            push(start, stop);
            start = stop;
          }
          if (end - start >= 2) push(start, end);
        };
        // A title block is split into sentences too (2026-11-16: always one sentence at a time): on a page
        // with a character card the card's small type is the body size, and the story paragraph after it read as one
        // "title" of 220 characters. A real title is one sentence, so splitting it changes nothing.
        {
          // A section number ("2.", "3.1.", "(4)") is not a sentence of its own (2026-12-11: "2. From HMAX to DETR"
          // was read as "2." then the title): it joins the sentence after it.
          let carry = -1;
          for (const seg of segmenter.segment(text.slice(b.start, b.end))) {
            const start = b.start + seg.index + (seg.segment.length - seg.segment.trimStart().length);
            if (/^\(?\d+(\.\d+)*[.)]$/.test(seg.segment.trim())) { if (carry < 0) carry = start; continue; }
            pushChunked(carry >= 0 ? carry : start, b.start + seg.index + seg.segment.trimEnd().length);
            carry = -1;
          }
          if (carry >= 0) pushChunked(carry, b.end);
          // A run-in title ("Persistent Agents and Memory. AutoGen …") is a bold first sentence.
          const lead = list[0];
          if (lead && !b.head && list.length > 1 && lead.text.length < 120 && boldShare(lead.start, lead.end) > 0.9) lead.pause = "head";
        }
        if (list.length && !b.open) list[list.length - 1].pause = b.head ? "head" : "para";
        return { ...b, sentences: list };
      }).filter((b) => b.sentences.length);

      const main = toSentences(layout(mainLines, text));
      // Notes are ragged right: a short line there says nothing about where a paragraph ends.
      const notes = toSentences(layout(side, text, { ragged: true }).map((b) => ({ ...b, open: false })));
      // A note is read after the main block that starts at or above the note's first line.
      for (const nb of notes) {
        nb.anchor = 0;
        main.forEach((mb, k) => { if (mb.first.y >= nb.first.y - 0.5 * body) nb.anchor = k; });
      }
      const lastMain = main.at(-1)?.sentences.at(-1);
      const lastNote = notes.at(-1)?.sentences.at(-1);
      if (lastNote && openSentence(lastNote)) delete lastNote.pause;
      const mainParaOpen = Boolean(main.at(-1)?.open);
      const data = {
        text, runs, speakable, main, notes, lastMain, lastNote, mainParaOpen,
        mainSentOpen: mainParaOpen && openSentence(lastMain),
        noteSentOpen: Boolean(lastNote && openSentence(lastNote)),
      };
      st.rawReady.set(page, data);
      return data;
    })());
  }
  return st.raw.get(page);
}

// The reading list that starts on a page. Its entries are sentences, each with the page it is
// printed on: a margin note whose paragraph ran on overleaf is read on the next page's list, after
// that paragraph ends. A sentence cut by the page break carries `cont`, its end on the next page; the
// matching fragment heads the next page's list as a `tail`, which after() skips when the joined
// sentence was just read, and which is read alone when you start on that page.
function sentences(page) {
  if (!st.pages.has(page)) {
    st.pages.set(page, (async () => {
      const cur = await analyse(page);
      const prev = page > 1 ? await analyse(page - 1) : null;
      const next = page < app.pagesCount ? await analyse(page + 1) : null;
      const prev2 = page > 2 ? await analyse(page - 2) : null;
      // A page that opens on a title starts fresh, whatever the page before looked like.
      const contMain = Boolean(prev?.mainParaOpen && cur.main.length && !cur.main[0].head);
      const contNote = Boolean(prev?.noteSentOpen && cur.notes.length);
      const prevContNote = Boolean(prev2?.noteSentOpen && prev?.notes.length);
      const deferLast = Boolean(cur.mainParaOpen && next?.main.length && !next.main[0].head);
      const list = [];
      const add = (sents, tailFirst = false) => sents.forEach((x, i) => list.push({ ...x, tail: tailFirst && i === 0 }));
      if (contMain) {
        add(cur.main[0].sentences, prev.mainSentOpen);
        prev.notes.forEach((nb, j) => nb.anchor === prev.main.length - 1 && !(prevContNote && j === 0) && add(nb.sentences));
      }
      if (contNote) add(cur.notes[0].sentences, true);
      const notesAt = (k) => cur.notes.filter((nb, j) => nb.anchor === k && !(contNote && j === 0));
      cur.main.forEach((mb, k) => {
        if (!(k === 0 && contMain)) add(mb.sentences);
        if (!(k === cur.main.length - 1 && deferLast)) for (const nb of notesAt(k)) add(nb.sentences);
      });
      if (!cur.main.length) cur.notes.forEach((nb, j) => !(contNote && j === 0) && add(nb.sentences));
      // Join a sentence cut by the page break with its end overleaf.
      for (const e of list) {
        const [raw, nxt] = e.page === page ? [cur, next] : [prev, cur];
        if (!nxt) continue;
        let t = null;
        if (raw.mainSentOpen && raw.lastMain && e.start === raw.lastMain.start && nxt.main.length && !nxt.main[0].head) {
          t = nxt.main[0].sentences[0];
        }
        else if (raw.noteSentOpen && raw.lastNote && e.start === raw.lastNote.start && nxt.notes.length) t = nxt.notes[0].sentences[0];
        // Join only a real cut: the words overleaf go on with the sentence (a lowercase start, or the cut ends on
        // , ; : or -). A card label at a page's foot ("CH A R A C T E R C A R D") was glued to page 25's first
        // sentence (2026-11-16).
        if (t && !(/^[\s"“‘(]*\p{Ll}/u.test(t.text) || /[,;:\-–—]\s*$/.test(e.text))) t = null;
        if (t) Object.assign(e, { cont: { page: t.page, start: t.start, end: t.end }, own: e.text, text: joinText(e.text, t.text), pause: t.pause });
      }
      const data = { list };
      st.ready.set(page, data);
      return data;
    })());
  }
  return st.pages.get(page);
}

function piece(e, from) {
  if (!(from > e.start)) return e;
  const own = st.rawReady.get(e.page).speakable(from, e.end);
  const rest = e.cont ? st.rawReady.get(e.cont.page)?.speakable(e.cont.start, e.cont.end) : "";
  return { ...e, start: from, own, text: rest ? joinText(own, rest) : own };
}

// 2026-11-20 (need: read-aloud is not interrupted by an edit or an approval, and reads the new words). Words typed
// with ✏️ Write are read as soon as they are saved, before the rebuilt PDF prints them: writer.js says what the page
// printed and what it says now (`pdfreview:edited`), and a sentence of that printed paragraph is read as the sentence
// in the same place of the new text (the last one takes the rest; one with no counterpart is skipped). Letters and
// digits only are compared, so line breaks and hyphens of the print do not matter. The rebuilt PDF prints them
// itself, so its swap (carryOver) clears the list.
const letters = (t) => String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const splitSentences = (t) => [...segmenter.segment(String(t || ""))].map((x) => x.segment.replace(/\s+/g, " ").trim()).filter(Boolean);
const typedEdits = []; // [{page, was: letters of the printed paragraph, starts: where each of its sentences starts there, now: [new sentences]}]
window.addEventListener("pdfreview:edited", (ev) => {
  const { page, was, now } = ev.detail || {};
  const old = splitSentences(was);
  let acc = "";
  const starts = old.map((x) => { const at = acc.length; acc += letters(x); return at; });
  if (!acc) return;
  const k = typedEdits.findIndex((x) => x.page === page && x.was === acc);
  const rec = { page, was: acc, starts, now: splitSentences(now) };
  if (k >= 0) typedEdits[k] = rec; else typedEdits.push(rec);
  invalidateSpeech();
  window.__clientLog?.("reader-edit-seen", { page, sentences: old.length, now: rec.now.length });
  draw(); // the mark goes on the new words
});
// Write moved the words on a page (a paragraph opened, typed in, closed): the mark follows them.
window.addEventListener("pdfreview:writer-layout", (ev) => {
  const e = st.cur && entry(st.cur);
  if (e && (e.page === ev.detail?.page || e.cont?.page === ev.detail?.page)) draw();
});
// What is said for a position: its words, or the words typed over them.
function spokenText(pos) {
  const e = entry(pos);
  const text = piece(e, pos.from).text;
  if (!typedEdits.length) return text;
  const own = letters(e.own ?? e.text);
  for (const ed of typedEdits) {
    if (ed.page !== e.page || !own) continue;
    const at = ed.was.indexOf(own);
    if (at < 0) continue;
    let i = 0;
    while (i + 1 < ed.starts.length && ed.starts[i + 1] <= at) i++;
    return i === ed.starts.length - 1 ? ed.now.slice(i).join(" ") : ed.now[i] ?? "";
  }
  return text;
}

// 2026-11-22 (need: while it reads, the sentence being spoken is marked on the words he sees, also in and below a
// paragraph changed with ✏️ Write). Write draws over the print (writer.js: the editor, and the page below it moved by
// the edit's growth), so the mark lies above those and its boxes go where the words show: on the editor's words
// inside an edited paragraph (the typed sentence in the same place, spokenText), moved with the lines below one.
function draw() {
  for (const n of document.querySelectorAll(".readerMark")) n.remove();
  const e = st.cur && entry(st.cur);
  st.drawn = null;
  if (!e) return;
  const segs = [{ page: e.page, start: Math.max(e.start, st.cur.from ?? 0), end: e.end }];
  if (e.cont) segs.push(e.cont);
  for (const s of segs) {
    const data = st.rawReady.get(s.page);
    const view = app.pdfViewer.getPageView(s.page - 1);
    if (!data || !view?.viewport) continue;
    const layer = document.createElement("div");
    layer.className = "readerMark";
    const put = (left, top, width, height) => {
      const box = document.createElement("div");
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
      box.style.width = `${width}px`;
      box.style.height = `${height}px`;
      layer.append(box);
    };
    const eds = new Set();
    let moved = 0;
    for (const r of data.runs) {
      if (r.end <= s.start || r.start >= s.end) continue;
      const len = r.end - r.start;
      const a = (Math.max(s.start, r.start) - r.start) / len;
      const b = (Math.min(s.end, r.end) - r.start) / len;
      const [, , c, d, x, y] = r.it.transform;
      const h = Math.hypot(c, d) || r.it.height;
      const [x1, y1] = view.viewport.convertToViewportPoint(x + r.it.width * a, y - 0.25 * h);
      const [x2, y2] = view.viewport.convertToViewportPoint(x + r.it.width * b, y + 0.9 * h);
      const at = writer.shown(s.page, (y1 + y2) / 2);
      if (at?.el) { eds.add(at.el); continue; }
      const dy = at ? at.y - (y1 + y2) / 2 : 0;
      if (dy) moved++;
      put(Math.min(x1, x2), Math.min(y1, y2) + dy, Math.abs(x2 - x1), Math.abs(y2 - y1));
    }
    const said = s === segs[0] && !e.cont ? spokenText(st.cur) : data.speakable(s.start, s.end);
    let typed = 0;
    for (const el of eds) for (const b of typedBoxes(el, said, view.div)) { put(...b); typed++; }
    view.div.append(layer);
    if (s === segs[0]) st.drawn = { page: s.page, boxes: layer.childElementCount, typed, moved, editors: eds.size };
  }
}
// The words of `text` in a Write editor, as boxes on its page. Letters and digits only are matched, so the editor's own
// line breaks do not matter; a sentence he is typing in right now is found by its first and last letters.
function typedBoxes(el, text, div) {
  const keep = (ch) => { const l = ch.toLowerCase(); return l.length === 1 && /[\p{L}\p{N}]/u.test(l) ? l : ""; };
  const want = [...String(text || "")].map(keep).join("");
  if (!want) return [];
  let s = "";
  const at = []; // per letter of s: [text node, offset, length]
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let t = walk.nextNode(); t; t = walk.nextNode()) {
    let i = 0;
    for (const ch of t.textContent) {
      const l = keep(ch);
      if (l) { s += l; at.push([t, i, ch.length]); }
      i += ch.length;
    }
  }
  let a = s.indexOf(want), b = a + want.length;
  if (a < 0) {
    const k = Math.min(12, want.length);
    a = s.indexOf(want.slice(0, k));
    const z = a < 0 ? -1 : s.indexOf(want.slice(-k), a);
    if (z < 0) return [];
    b = z + k;
  }
  // The marks at its ends go with it (a full stop, quotes), as on the print.
  const edge = /[^\s\p{L}\p{N}]/u;
  let [n0, o0] = at[a], [n1, o1, l1] = at[b - 1];
  while (o0 > 0 && edge.test(n0.textContent[o0 - 1])) o0--;
  o1 += l1;
  while (o1 < n1.textContent.length && edge.test(n1.textContent[o1])) o1++;
  // One range per text node, so a line span inside the stretch does not add its own box over the words.
  const base = div.getBoundingClientRect();
  const out = [];
  for (let i = a; i < b; ) {
    const node = at[i][0];
    let j = i;
    while (j + 1 < b && at[j + 1][0] === node) j++;
    const r = document.createRange();
    r.setStart(node, node === n0 ? Math.min(o0, at[i][1]) : at[i][1]);
    r.setEnd(node, node === n1 ? Math.max(o1, at[j][1] + at[j][2]) : at[j][1] + at[j][2]);
    for (const q of r.getClientRects()) if (q.width > 0.5) out.push([q.left - base.left - div.clientLeft, q.top - base.top - div.clientTop, q.width, q.height]);
    i = j + 1;
  }
  return out;
}

const fileName = () => decodeURIComponent((app.url || "").split("/").pop() || "");
const norm = (t) => t.toLowerCase().replace(/\s+/g, " ").trim();
const getMark = async (key) => (await fetch(BASE + `/api/bookmark?doc=${encodeURIComponent(key)}`)).json();

// A rebuilt PDF (every LaTeX run) gets a new fingerprint. Its place is found again by file name,
// then by searching for the saved sentence near the saved page, since edits move text around.
async function relocate(m) {
  const probe = norm(m.text).slice(0, 50);
  const near = [0, 1, -1, 2, -2, 3, -3, 4, 5, 6].map((k) => m.page + k);
  for (const p of near.filter((p) => p >= 1 && p <= app.pagesCount)) {
    const d = await sentences(p);
    const idx = d.list.findIndex((s) => norm(s.text).startsWith(probe));
    if (idx >= 0) return { ...m, page: p, idx, start: d.list[idx].start, entryPage: d.list[idx].page };
  }
  return { ...m, page: Math.min(m.page, app.pagesCount), start: -1 };
}

function save() {
  const s = entry(st.cur);
  st.mark = {
    page: st.cur.page, idx: st.cur.idx, start: s.start, entryPage: s.page, text: s.text.slice(0, 120),
    file: fileName(), doc: st.doc, at: new Date().toISOString(),
  };
  for (const key of [st.doc, `file:${st.mark.file}`]) {
    fetch(BASE + `/api/bookmark?doc=${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify(st.mark) })
      .catch((err) => console.error("[reader] saving the reading position failed", err));
  }
}

// 2026-11-09 (need: start from the selected word, even a word that appears twice on the page, and
// even when tapping ▶ clears the selection first). The selection is read as: its page, its text, and
// how many times that text already appears on the page before it.
const flat = (t) => t.replace(/\s+/g, " ");
function selectionInfo(sel) {
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const pageDiv = sel.anchorNode?.parentElement?.closest(".page");
  const layer = pageDiv?.querySelector(".textLayer");
  const probe = flat(sel.toString()).trim();
  // Words selected in the printed text only: a word picked in ✏️ Write's editor to type over is not a place to read
  // from, and ⏸ right after an edit jumped there instead of pausing (2026-11-20).
  if (!layer || !probe || !layer.contains(sel.anchorNode)) return null;
  const r = sel.getRangeAt(0);
  const pre = document.createRange();
  pre.setStart(layer, 0);
  pre.setEnd(r.startContainer, r.startOffset);
  const key = probe.slice(0, 40);
  const before = flat(pre.toString() + probe);
  let nth = -1;
  for (let i = before.indexOf(key); i >= 0; i = before.indexOf(key, i + 1)) nth++;
  return { page: Number(pageDiv.dataset.pageNumber), key, nth: Math.max(0, nth), at: Date.now() };
}
let lastSel = null;
document.addEventListener("selectionchange", () => {
  const info = selectionInfo(getSelection());
  if (info) lastSel = info;
});

async function fromSelection() {
  const sel = getSelection();
  const info = selectionInfo(sel) || (lastSel && Date.now() - lastSel.at < 60000 ? lastSel : null);
  lastSel = null;
  if (!info) return null;
  const { page, key, nth } = info;
  await sentences(page);
  const hay = st.rawReady.get(page).text.replace(/\s/g, " ");
  const find = (k) => {
    let at = -1;
    for (let n = 0, i = hay.indexOf(k); i >= 0; i = hay.indexOf(k, i + 1), n++) {
      at = i;
      if (n === nth) break;
    }
    return at;
  };
  let at = find(key);
  if (at < 0) at = find(key.slice(0, 12));
  sel?.removeAllRanges();
  if (at < 0) return firstFrom(page);
  // The sentence may sit on this page's list, or (a deferred note, a joined end) on a neighbour's.
  const at1 = (list, test) => list.findIndex(test);
  for (const p of [page, page + 1, page - 1].filter((q) => q >= 1 && q <= app.pagesCount)) {
    const list = (await sentences(p)).list;
    const idx = at1(list, (x) => x.page === page && x.start <= at && at < x.end);
    if (idx >= 0) return at > list[idx].start ? { page: p, idx, from: at } : { page: p, idx };
  }
  const list = (await sentences(page)).list;
  const idx = at1(list, (x) => x.page === page && x.end > at);
  return idx >= 0 ? { page, idx } : firstFrom(page);
}

async function markPos() {
  const d = await sentences(st.mark.page);
  const exact = d.list.findIndex((s) => s.start === st.mark.start && s.page === (st.mark.entryPage ?? st.mark.page));
  const idx = exact >= 0 ? exact : Math.min(st.mark.idx, d.list.length - 1);
  return idx >= 0 ? { page: st.mark.page, idx } : firstFrom(st.mark.page);
}

// ---- ⏮ ¶ and ¶ ⏭: move the reading by whole paragraphs (2026-11-14) -----------------------------
// A paragraph (or a title) ends at the entry that carries `pause`; its first sentence is the entry
// after that. A paragraph that runs over a page break has no `pause` at the end of the first page's
// list, so the walk goes on into the page before, at most this many pages.
const PARA_PAGES = 3;
const entryAt = async (p) => (await sentences(p.page)).list[p.idx];
// A tail fragment (the end of a sentence cut by a page break) stands for the entry that holds the
// whole sentence, on the page before.
async function whole(p) {
  const e = await entryAt(p);
  if (!e?.tail || p.page < 2) return p;
  const idx = (await sentences(p.page - 1)).list.findIndex((h) => h.cont && h.cont.page === e.page && h.cont.start === e.start);
  return idx >= 0 ? { page: p.page - 1, idx } : p;
}
async function before(p) {
  let q = p.idx > 0 ? { page: p.page, idx: p.idx - 1 } : null;
  for (let page = p.page - 1; !q && page >= 1; page--) {
    const n = (await sentences(page)).list.length;
    if (n) q = { page, idx: n - 1 };
  }
  return q && whole(q);
}
// The first sentence of the paragraph that holds p.
async function paraStart(p) {
  const floor = p.page - PARA_PAGES;
  for (let q = await before(p); q && q.page >= floor && !(await entryAt(q)).pause; q = await before(q)) p = q;
  return p;
}
// The first sentence of the paragraph after the one that holds p; null at the end of the document.
async function nextStart(p) {
  const from = p.page;
  for (;;) {
    const e = await entryAt(p);
    const n = await after(p);
    if (!n || e.pause || n.page > from + PARA_PAGES) return n;
    p = n;
  }
}
// Move the place without speaking (paused or not started): ▶ Read then starts at `to`, not on the old sentence's clip.
function moveTo(to) {
  st.gen++;
  st.wake?.();
  st.audio.pause();
  st.audio.removeAttribute("src");
  st.audio.load();
  st.cur = to;
  st.follow = true;
  const e = entry(to);
  if (e && app.page !== e.page) {
    st.ownFlip = true;
    app.page = e.page;
    st.ownFlip = false;
  }
  draw();
  save();
  ui();
}
// ¶⏭ goes to the next paragraph. ⏮¶ goes to the start of this one; from its first sentence it goes to
// the one before, like a player's back key (the phone app's own keys do the same). While it reads, the
// voice goes on from there; paused or not started, only the place moves and ▶ Read starts at it.
async function skip(dir) {
  // The app is doing the reading: its queue holds the paragraphs and its lock-screen keys use the same call.
  if (skipNative(dir)) return;
  const cur = st.cur || (st.mark ? await markPos() : await firstFrom(app.page));
  if (!cur) return;
  const p = await whole(cur);
  let to;
  if (dir > 0) to = await nextStart(p);
  else {
    const start = await paraStart(p);
    const inside = start.page !== p.page || start.idx !== p.idx || cur.from > 0;
    const prior = inside ? null : await before(start);
    to = prior ? await paraStart(prior) : start;
  }
  if (!to) return;
  if (st.playing) read(to);
  else moveTo(to);
}
let skipping = Promise.resolve(); // two quick presses go one after the other, the second from where the first landed
const skipTo = (dir) => (skipping = skipping.then(() => skip(dir)).catch((err) => console.error("[reader] moving by paragraph failed", err)));


// PDF selection, bookmarks, cross-page text and edits stay with the PDF adapter.
const $ = (id) => document.getElementById(id);
const { read, toggle, firstFrom, after, entry, ui, skipNative, invalidateSpeech, resetLanguage, askNative } =
  installSpeech({
    app, st, sentences, draw, save, spokenText, piece, markPos, findSaid, forget, fileName,
    fromSelection: () => {
      window.__clientLog?.("reader-mark", { on: "toggle", playing: st.playing, ...st.drawn, write: Boolean(st.drawn && writer.shown(st.drawn.page, 0)) });
      return fromSelection();
    },
    update: resumeUi,
  });

$("readerControls").insertAdjacentHTML("afterbegin", `
  <button id="readerResume" class="toolbarButton readerBtn" hidden></button>
  <button id="readerPrev" class="toolbarButton readerBtn" title="Back to the start of this paragraph; from its first sentence, to the one before" aria-label="Previous paragraph">⏮ ¶</button>
  <button id="readerNext" class="toolbarButton readerBtn" title="On to the start of the next paragraph" aria-label="Next paragraph">¶ ⏭</button>
`);
$("readerSettingsDialog").insertAdjacentHTML("beforeend", `
  <label class="setRow">Look
    <select id="readerLook"><option value="auto">Automatic (as the device)</option><option value="light">Light</option><option value="dark">Dark</option></select>
  </label>`);
function resumeUi() {
  const m = st.mark;
  const showResume = m && !st.playing && !(st.cur && st.cur.page === m.page && st.cur.idx === m.idx && st.audio.src);
  $("readerResume").hidden = !m;
  if (m) {
    $("readerResume").textContent = `↻ p.${m.page}`;
    $("readerResume").title = `Resume reading on page ${m.page}: “${m.text}…”`;
    $("readerResume").classList.toggle("dim", !showResume);
  }
}
$("readerPrev").addEventListener("click", () => skipTo(-1));
$("readerNext").addEventListener("click", () => skipTo(1));
// Space plays and pauses anywhere in the document, like ▶ Read: from the selection, the marked
// sentence on this page, or the top of the page. Typing in a field or a comment is left alone.
// The same keys as the chat's reader (2026-12-05): up and down go to the previous and next paragraph,
// left and right step the speed down and up. Left and right do that ALWAYS, never turning a page (turning
// pages stays on Page Up and Page Down, which pdf.js already handles); up and down
// act only while reading or paused in a paragraph, so they still scroll the page the rest of the time.
const stepSpeed = (dir) => {
  const sel = $("readerSpeed");
  const i = Math.min(sel.options.length - 1, Math.max(0, sel.selectedIndex + dir));
  if (i === sel.selectedIndex) return;
  sel.selectedIndex = i;
  sel.dispatchEvent(new Event("change"));
};
window.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  const t = e.target;
  if (t.closest?.("input, textarea, select, button, [contenteditable=''], [contenteditable='true'], .annotationEditorLayer .freeTextEditor")) return;
  const arrow = { ArrowUp: () => skipTo(-1), ArrowDown: () => skipTo(1), ArrowLeft: () => stepSpeed(-1), ArrowRight: () => stepSpeed(1) }[e.key];
  if (e.key === " ") {
    if (e.repeat) return;
    toggle();
  } else if (arrow && (st.playing || st.cur || e.key === "ArrowLeft" || e.key === "ArrowRight")) arrow();
  else return;
  e.preventDefault();
  e.stopPropagation();
}, true);
$("readerResume").addEventListener("click", async () => st.mark && read(await markPos()));
// Light or dark (2026-11-12): pdf.js follows the device unless told; the pick applies at once and is kept
// (defaults.js hands it to pdf.js at the next start).
$("readerLook").value = localStorage.getItem("reader.look") || "auto";
$("readerLook").addEventListener("change", (e) => {
  const v = e.target.value;
  if (v === "auto") { localStorage.removeItem("reader.look"); document.documentElement.style.removeProperty("color-scheme"); }
  else { localStorage.setItem("reader.look", v); document.documentElement.style.setProperty("color-scheme", v); }
  window.readerLookApply?.(); // the page itself, dark or light (defaults.js)
});

// ---- ▶ in the toolbar that pops up under selected text, next to Comment and Highlight -------
function addPlayHere(buttons) {
  const b = document.createElement("button");
  b.className = "basic readerHere";
  b.title = "Read aloud from here";
  b.setAttribute("aria-label", "Read aloud from here");
  b.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the selection alive
  b.addEventListener("click", async () => {
    const pos = await fromSelection();
    if (pos) read(pos);
  });
  buttons.append(b);
}
new MutationObserver(() => {
  for (const buttons of document.querySelectorAll(".editToolbar .buttons")) {
    if (buttons.querySelector(".highlightButton") && !buttons.querySelector(".readerHere")) addPlayHere(buttons);
  }
}).observe(document.getElementById("viewerContainer"), { childList: true, subtree: true });

// For test/reader.mjs: the sentence list of a page, with its pauses.
window.pdfReader = {
  sentences: async (page) => (await sentences(page)).list,
  blocks: async (page) => { const a = await analyse(page); const raw = st.rawReady.get(page); return a.main.map((b) => ({ head: b.head, open: b.open, n: b.sentences.length, raw: raw?.text?.slice(b.start, b.end) })); }, // tests
  read: (page, idx) => { read({ page, idx }); }, // fire and forget: read() resolves only when reading stops (a 10-min test hang, 2026-10-18)
  // ▶ on the reader's own selection bar (tools.js, 2026-11-12), the same as the ▶ in pdf.js's.
  readSelection: async () => { const pos = await fromSelection(); if (pos) read(pos); },
  audio: st.audio,
  cur: () => st.cur && { page: st.cur.page, idx: st.cur.idx },
};

// ---- viewer events -------------------------------------------------------------------------
// The same sentence in the document shown now, by its words: on its page, then the pages around it.
async function findSaid(words, page) {
  const want = letters(words);
  if (!want) return null;
  for (const p of [0, 1, -1, 2, -2, 3].map((k) => page + k).filter((p) => p >= 1 && p <= app.pagesCount)) {
    const list = (await sentences(p)).list;
    const idx = list.findIndex((x) => letters(x.text) === want);
    if (idx >= 0) return { page: p, idx };
  }
  return null;
}

// 2026-11-20 (need: an edit, an approval or the rebuilt PDF's swap never stops the reading or sends it back).
// A Write save or an approval rebuilds the PDF on the Pi, and autoreload.js swaps the new file in at the same url a
// few seconds later. Every load used to stop the voice, forget the place and start reading again from the saved
// sentence once the new file was read: the sentence being spoken was cut, and its start came back seconds later. Now
// the rebuilt file of the same url carries the reading over: the sentence being spoken goes on to its end, its place
// is found in the new file by its words (or kept by its number when the edit changed them), and the next sentence is
// read from the new file, with its new words. Paused stays paused there.
async function carryOver() {
  const t0 = Date.now();
  const was = st.cur, e = was && entry(was);
  const old = { text: e?.text || "", from: was?.from, start: e?.start };
  const oldDoc = st.doc;
  st.raw.clear();
  st.rawReady.clear();
  st.pages.clear();
  st.ready.clear();
  edgeCache.clear();
  invalidateSpeech({ rebuilt: true });
  typedEdits.length = 0; // the rebuilt PDF prints them
  if (oldDoc) st.alias.add(oldDoc);
  st.doc = app.pdfDocument.fingerprints[0];
  st.alias.delete(st.doc);
  if (!was) return;
  // The pages the place and the next sentences are read from, asked of pdf.js together rather than one after another.
  for (let p = was.page - 2; p <= was.page + 2; p++) if (p >= 1 && p <= app.pagesCount) analyse(p);
  let pos = null;
  if (old.text) {
    const found = await findSaid(old.text, was.page);
    if (found) {
      pos = found;
      const n = entry(found);
      if (old.from > old.start && n) pos = { ...found, from: n.start + (old.from - old.start) };
    }
  }
  // His edit changed this very sentence: the same place by number on its page, or the page's last sentence.
  if (!pos && was.page <= app.pagesCount) {
    const list = (await sentences(was.page)).list;
    if (list.length) pos = { page: was.page, idx: Math.min(was.idx, list.length - 1) };
  }
  pos ||= await firstFrom(Math.min(was.page, app.pagesCount));
  if (st.cur !== was) return; // he moved the reading meanwhile (⏮ ⏭, a selection): that wins
  st.cur = pos;
  window.__clientLog?.("reader-carried", { playing: st.playing, ms: Date.now() - t0, from: `${was.page}:${was.idx}`, to: pos ? `${pos.page}:${pos.idx}` : "", same: Boolean(pos) && letters(old.text) === letters(entry(pos)?.text) });
  if (!pos) return;
  draw();
  save(); // the place under the new file's fingerprint too
  ui();
}

async function onDocument() {
  // A rebuilt PDF of the file being read (the swap after an edit or an approval): the reading goes on (carryOver).
  if (st.doc && st.url && app.url === st.url && app.pdfDocument) {
    st.carry = carryOver().catch((err) => console.error("[reader] carrying the reading over to the rebuilt file failed", err));
    return st.carry;
  }
  st.url = app.url;
  st.alias.clear();
  typedEdits.length = 0;
  // 2026-11-09 (need: a rebuilt PDF that reloads under the voice does not stop the reading).
  const wasPlaying = st.playing;
  resetLanguage();
  st.gen++;
  st.audio.pause();
  st.wake?.();
  st.raw.clear();
  st.rawReady.clear();
  st.pages.clear();
  st.ready.clear();
  edgeCache.clear();
  st.clips.clear();
  st.cur = null;
  st.playing = false;
  st.doc = app.pdfDocument.fingerprints[0];
  try {
    let m = await getMark(st.doc);
    if (!m.page && fileName()) {
      m = await getMark(`file:${fileName()}`);
      if (m.page) m = await relocate(m);
    }
    st.mark = m.page ? m : null;
  } catch (err) {
    console.error("[reader] loading the saved reading position failed", err);
  }
  ui();
  if (wasPlaying && st.mark) return read(await markPos());
  askNative(); // the app may hold a newer place, or be reading this very document
  // Reopened: show the saved page with the next sentence to read marked, ready for ▶ Read.
  if (st.mark) {
    const gen = st.gen;
    const pos = await markPos();
    await app.pdfViewer.pagesPromise;
    await new Promise((r) => setTimeout(r, 0)); // after pdf.js applies its own remembered page
    if (!pos || st.gen !== gen || st.cur) return;
    st.cur = pos;
    st.ownFlip = true;
    app.page = entry(pos)?.page ?? pos.page;
    st.ownFlip = false;
    draw();
    ui();
  }
}
bus.on("documentloaded", onDocument);
bus.on("pagerendered", ({ pageNumber }) => {
  if (st.cur && (entry(st.cur)?.page === pageNumber || entry(st.cur)?.cont?.page === pageNumber)) draw();
});
// Dark look: a picture keeps its own colours (2026-11-12, need: a dark page never shows a picture as a
// negative). reader.css darkens a page with a veil that inverts what is under it. Inverting a picture gives
// its negative, and inverting it back again cannot restore strong colours, so the veil gets a hole over
// each picture instead: this finds where a page's pictures are drawn and hands the holes to the veil
// (--pic-holes on the page). The holes stay on the page when pdf.js redraws it, so only the first drawing waits.
const pic = { doc: null, boxes: new Map(), logged: false }; // boxes: page -> Promise<[[left, top, width, height] as fractions of the page]>
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
function pictureBoxes(pageNumber) {
  const doc = app.pdfDocument;
  if (pic.doc !== doc) { pic.doc = doc; pic.boxes.clear(); pic.logged = false; }
  if (!pic.boxes.has(pageNumber)) {
    pic.boxes.set(pageNumber, (async () => {
      const OPS = globalThis.pdfjsLib?.OPS;
      if (!OPS) return [];
      const page = await doc.getPage(pageNumber);
      const vp = page.getViewport({ scale: 1 });
      const { fnArray, argsArray } = await page.getOperatorList();
      const paints = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageXObjectRepeat].filter((x) => x != null));
      // Follow the drawing position through the page: a picture fills the unit square of the position it is drawn at.
      let ctm = [1, 0, 0, 1, 0, 0];
      const stack = [];
      const found = [];
      for (let i = 0; i < fnArray.length; i++) {
        const fn = fnArray[i], a = argsArray[i];
        if (fn === OPS.save) stack.push(ctm);
        else if (fn === OPS.restore) ctm = stack.pop() ?? ctm;
        else if (fn === OPS.transform) ctm = mul(ctm, a);
        else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (a?.[0]) ctm = mul(ctm, a[0]); }
        else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
        else if (paints.has(fn)) {
          const m = mul(vp.transform, ctm);
          const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
          const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
          const x0 = Math.max(0, Math.min(...xs)), x1 = Math.min(vp.width, Math.max(...xs));
          const y0 = Math.max(0, Math.min(...ys)), y1 = Math.min(vp.height, Math.max(...ys));
          if (x1 - x0 > 12 && y1 - y0 > 12) found.push([x0 / vp.width, y0 / vp.height, (x1 - x0) / vp.width, (y1 - y0) / vp.height].map((v) => +v.toFixed(4)));
        }
      }
      // A picture drawn twice, or one lying inside another, is one hole: two holes on the same spot would cancel out.
      const inside = (a, b) => a[0] >= b[0] && a[1] >= b[1] && a[0] + a[2] <= b[0] + b[2] && a[1] + a[3] <= b[1] + b[3];
      return found.filter((a, i) => !found.some((b, j) => j !== i && inside(a, b) && (!inside(b, a) || j < i)));
    })().catch((err) => { console.error("[reader] picture boxes failed", err); return []; }));
  }
  return pic.boxes.get(pageNumber);
}
async function keepPictures({ pageNumber, source }) {
  const div = source?.div;
  if (!div) return;
  if (pageNumber < app.pagesCount) pictureBoxes(pageNumber + 1); // the next page's holes are ready before it shows
  const boxes = await pictureBoxes(pageNumber);
  const E = 0.001; // the hole stops a hair inside the picture, so no bright paper shows round it
  const pt = (x, y) => `${(x * 100).toFixed(2)}% ${(y * 100).toFixed(2)}%`;
  const holes = boxes.map(([l, t, w, h]) => [l + E, t + E, l + w - E, t + h - E])
    .map(([a, b, c, d]) => `, ${pt(a, b)}, ${pt(c, b)}, ${pt(c, d)}, ${pt(a, d)}, ${pt(a, b)}, 0% 0%`).join("");
  div.style.setProperty("--pic-holes", boxes.length ? `polygon(evenodd, 0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%${holes})` : "none");
  div.dataset.pictures = JSON.stringify(boxes);
  if (boxes.length && !pic.logged) {
    pic.logged = true;
    window.__clientLog?.("pictures-kept", { page: pageNumber, boxes: boxes.length, dark: document.documentElement.classList.contains("pdfDark") });
  }
}
bus.on("pagerender", keepPictures);
bus.on("pagerendered", keepPictures);
bus.on("pagechanging", ({ pageNumber }) => {
  // 2026-11-09 (need: scrolling never changes what is read): your own scrolling only decides whether
  // the view keeps following the voice. Away from the sentence being read, the page stays where you
  // put it; back on that page, the view follows the voice again.
  if (!st.ownFlip && st.cur) {
    const e = entry(st.cur);
    if (e) st.follow = pageNumber === e.page || pageNumber === e.cont?.page; // none while a swap finds the place
  }
});
if (app.pdfDocument) onDocument();
