// Executed first, inside the untrusted document. No reader APIs or path data on the wire.
(() => {
  "use strict";
  const all = (root, selector) => Array.from(root.querySelectorAll(selector));
  const integer = Number.isSafeInteger;
  const clean = (s) => s.replace(/\s+/g, " ").trim();
  const nextFrame = () => new Promise(requestAnimationFrame);
  const css = document.createElement("style");
  css.textContent = [
    "::highlight(deck-speech) { background: #ffe579; color: #241700 }",
    "::highlight(deck-pins) { background: #ffbf7877; text-decoration: underline #ba5c13 }",
    "::highlight(deck-find) { background: #96e5ff; color: #10233d }",
    "::highlight(deck-hit) { background: #ffab5c; color: #231507 }",
  ].join("\n");
  document.head.append(css);
  const paint = (name, ranges = []) => {
    if (!CSS.highlights) return;
    if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges));
    else CSS.highlights.delete(name);
  };
  let port, adapter, previous, pending = false;
  function send(message) {
    if (new TextEncoder().encode(JSON.stringify(message)).length <= 131072) port.postMessage(message);
    else port.postMessage({ t: "error", message: "Too much slide text to send to the reader." });
  }
  function report() {
    pending = false;
    const index = adapter.current();
    if (index < 0 || index >= adapter.slides.length) return;
    const fragments = all(adapter.slides[index], ".fragment,.frag,[data-fragment],.step");
    const steps = fragments.length;
    const revealed = fragments.filter((f) => f.matches(".visible,.on,.shown,.show,.revealed,.active,.in"));
    const step = adapter.step?.() ?? (revealed.length || fragments.filter((f) =>
      !f.hidden && f.getClientRects().length && getComputedStyle(f).visibility === "visible" &&
      Number(getComputedStyle(f).opacity) > 0
    ).length);
    const state = { t: "at", index, step, steps: Math.max(step, steps) };
    if (JSON.stringify(state) === previous) return;
    previous = JSON.stringify(state);
    send(state);
  }
  function observe() {
    if (!pending) requestAnimationFrame(report);
    pending = true;
  }
  const codes = { ArrowRight: 39, ArrowLeft: 37, Home: 36, End: 35, PageDown: 34, PageUp: 33 };
  function press(key) {
    const keyCode = codes[key];
    document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true,
    }));
  }

  // A forward key may only reveal a fragment. After each press read the actual slide,
  // and stop a stalled deck rather than incrementing a private page counter.
  function keyed(slides, current) {
    return {
      slides, current,
      next: () => press("ArrowRight"),
      prev: () => press("ArrowLeft"),
      async go(index) {
        if (index === current()) return;
        if (index === 0 || index === slides.length - 1) press(index ? "End" : "Home");
        let stalled = 0;
        for (let n = 0; n < slides.length * 2 + 256 && current() !== index; n++) {
          const from = current();
          if (!slides[from]) break;
          press(index > from ? "ArrowRight" : "ArrowLeft");
          if (current() === from) {
            await nextFrame();
            if (++stalled > all(slides[from], ".fragment,.frag,[data-fragment],.step").length + 4) break;
          } else stalled = 0;
        }
      },
    };
  }
  // Print-only decks declare the canvas on @page. A responsive section deck has
  // no such canvas and keeps its screen layout. Linked sheets may be opaque.
  function pageSize(sheets) {
    for (const sheet of sheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of rules) {
        if (rule.type === CSSRule.PAGE_RULE) {
          const match = /^(\d+(?:\.\d+)?)px\s+(\d+(?:\.\d+)?)px$/.exec(rule.style.size);
          if (match && +match[1] && +match[2]) return { w: +match[1], h: +match[2] };
        } else if (rule.type === CSSRule.MEDIA_RULE) {
          const nested = pageSize([rule]);
          if (nested) return nested;
        }
      }
    }
  }
  function detect() {
    const friday = all(document, "section.s, section.slide");
    const active = friday.filter((s) => s.classList.contains("on"));
    if (active.length === 1) {
      const stage = document.getElementById("stage") || active[0].parentElement;
      stage.setAttribute("data-deck-stage", "");
      const size = stage === document.body ? active[0] : stage;
      return {
        kind: "friday",
        ...keyed(friday, () => friday.findIndex((s) => s.classList.contains("on"))),
        fixed: { w: size.offsetWidth || 1600, h: size.offsetHeight || 900 },
      };
    }
    const api = window.Reveal;
    if (api && ["getSlides", "getIndices", "slide", "next", "prev", "on"].every((k) => typeof api[k] === "function")) {
      const slides = Array.from(api.getSlides());
      if (slides.length) {
        const coords = slides.map((slide, i) => {
          const stack = slide.parentElement;
          const vertical = stack?.matches("section") && stack.parentElement?.matches(".slides");
          const row = vertical ? stack : slide;
          const h = row.parentElement?.matches(".slides") ? all(row.parentElement, ":scope > section").indexOf(row) : i;
          return { h: h < 0 ? i : h, v: vertical ? all(stack, ":scope > section").indexOf(slide) : 0 };
        });
        for (const event of ["slidechanged", "fragmentshown", "fragmenthidden"]) api.on(event, observe);
        return {
          kind: "reveal", slides,
          current() {
            const { h, v = 0 } = api.getIndices();
            return coords.findIndex((c) => c.h === h && c.v === v);
          },
          step: () => {
            const f = api.getIndices().f;
            return integer(f) ? Math.max(f + 1, 0) : undefined;
          },
          go: (i) => api.slide(coords[i].h, coords[i].v),
          next: () => api.next(), prev: () => api.prev(),
        };
      }
    }
    const slides = all(document.body, "section,.slide").filter((el) => !el.parentElement.closest("section,.slide"));
    if (slides.length > 1) {
      const shown = () => slides.findIndex((s) => s.matches(".on,.active,.current,.present,[aria-current=true]"));
      const visible = (s) => s.getClientRects().length && getComputedStyle(s).visibility !== "hidden";
      if (slides.filter(visible).length === 1 || (shown() >= 0 && slides.every((s) => getComputedStyle(s).position === "absolute"))) {
        return { kind: "sections", ...keyed(slides, () => shown() >= 0 ? shown() : slides.findIndex(visible)) };
      }
      const current = () => {
        let best = -1, index = 0;
        slides.forEach((s, i) => {
          const r = s.getBoundingClientRect();
          const area = Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top)) *
            Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left));
          if (area > best) { best = area; index = i; }
        });
        return index;
      };
      const go = (i) => slides[i]?.scrollIntoView({ behavior: "instant", block: "start", inline: "start" });
      const fixed = pageSize(document.styleSheets);
      if (fixed) for (const slide of slides) slide.setAttribute("data-deck-page", "");
      return { kind: "sections", slides, current, go, scroll: true, fixed,
        next: () => go(current() + 1), prev: () => go(current() - 1) };
    }
    return { kind: "single", slides: [document.body], current: () => 0, go() {}, next() {}, prev() {} };
  }

  // Map text back to live DOM ranges. Inline markup never breaks a word. A block boundary
  // ends a sentence even if a heading or list item has no closing punctuation.
  const indexes = new Map();
  function indexOf(i) {
    if (indexes.has(i)) return indexes.get(i);
    const slide = adapter.slides[i];
    const tree = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT);
    const runs = [], blocks = [];
    let text = "", block;
    while (tree.nextNode()) {
      const node = tree.currentNode, parent = node.parentElement;
      if (parent.closest("script,style,noscript,template,svg,textarea,button,nav,.notes,[inert]")) continue;
      const owner = parent.closest("h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,td,th,div,section,article,figcaption") || slide;
      if (owner !== block && !node.data.trim()) continue;
      if (owner !== block) {
        if (text) text += "\n";
        block = owner;
        blocks.push({ start: text.length, head: block.matches("h1,h2,h3,h4,h5,h6,[role=heading]") });
      }
      runs.push({ node, start: text.length });
      text += node.data;
    }
    function range(start, end) {
      const a = runs.findLast((r) => r.start <= start);
      const b = runs.findLast((r) => r.start < end);
      if (!a || !b || start >= end) return null;
      const r = new Range();
      r.setStart(a.node, Math.min(a.node.length, start - a.start));
      r.setEnd(b.node, Math.min(b.node.length, end - b.start));
      return r;
    }
    const record = { text, runs, range, blocks };
    indexes.set(i, record);
    return record;
  }
  const sentences = new Map();
  function read(i) {
    const { text, blocks, range } = indexOf(i);
    const result = [];
    const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
    for (const [j, { start, head }] of blocks.entries()) {
      const first = result.length;
      const paragraph = text.slice(start, blocks[j + 1]?.start);
      for (const { index, segment } of segmenter.segment(paragraph)) {
        const words = clean(segment);
        if (!words) continue;
        const id = i + "." + result.length;
        const from = start + index + segment.length - segment.trimStart().length;
        sentences.set(id, range(from, from + segment.trim().length));
        result.push({ id, text: words, head, start: from });
      }
      if (result.length > first) result.at(-1).end = true;
    }
    send({ t: "text", index: i, sentences: result });
  }
  function normalize(text, options) {
    let value = "";
    const offsets = [];
    for (let i = 0; i < text.length; i++) {
      let c = text[i];
      if (!options.matchDiacritics) c = c.normalize("NFD").replace(/\p{M}/gu, "");
      if (!options.caseSensitive) c = c.toLowerCase();
      if (/\s/.test(c)) c = value.endsWith(" ") ? "" : " ";
      value += c;
      for (let k = 0; k < c.length; k++) offsets.push(i);
    }
    offsets.push(text.length);
    return { value, offsets };
  }
  const matches = new Map();
  function clearFind() {
    matches.clear();
    paint("deck-find");
    paint("deck-hit");
  }
  function find(m) {
    clearFind();
    const q = normalize(m.q, m).value.trim();
    const word = (c) => !!c && /[\p{L}\p{N}\p{M}_]/u.test(c);
    const hits = [], highlights = [];
    if (q) adapter.slides.forEach((_, index) => {
      const record = indexOf(index);
      const { value, offsets } = normalize(record.text, m);
      const found = [];
      for (let at = value.indexOf(q); at !== -1; at = value.indexOf(q, at + q.length)) {
        if (m.wholeWord && (word(value[at - 1]) || word(value[at + q.length]))) continue;
        found.push([offsets[at], offsets[at + q.length]]);
        if (m.highlightAll && highlights.length < 5000) highlights.push(record.range(...found.at(-1)));
      }
      if (!found.length) return;
      matches.set(index, found);
      hits.push({ index, n: found.length });
    });
    paint("deck-find", highlights.filter(Boolean));
    send({ t: "found", hits });
  }
  function showHit(index, hit) {
    const span = matches.get(index)?.[hit];
    if (!span) return;
    const r = indexOf(index).range(...span);
    if (!r) return;
    paint("deck-hit", [r]);
    const box = r.getBoundingClientRect();
    if (box.top < 0 || box.bottom > innerHeight || box.left < 0 || box.right > innerWidth) {
      r.startContainer.parentElement.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    }
  }
  function pins(list, append) {
    const ranges = [];
    for (const pin of list) {
      if (!pin?.quote || typeof pin.quote !== "string" || !valid(pin.index)) continue;
      const { text, range } = indexOf(pin.index);
      const context = (pin.before || "") + pin.quote + (pin.after || "");
      const pos = text.indexOf(context);
      const start = pos < 0 ? text.indexOf(pin.quote) : pos + (pin.before || "").length;
      if (start >= 0) ranges.push(range(start, start + pin.quote.length));
    }
    const previous = append && CSS.highlights?.get("deck-pins");
    if (previous) {
      for (const range of ranges) if (range) previous.add(range);
    } else paint("deck-pins", ranges.filter(Boolean));
  }
  let tool = "", tapTimer, pan;
  const toolStyle = document.createElement("style");
  function setTool(mode) {
    clearTimeout(tapTimer);
    tool = mode;
    pan = null;
    toolStyle.textContent = tool === "hand" ?
      "html,body,body * { cursor:grab !important; touch-action:none !important; user-select:none !important }" :
      tool ? "body * { user-select:text !important; -webkit-user-select:text !important; cursor:text !important }" : "";
  }
  function panStart(e) {
    clearTimeout(tapTimer);
    if (tool !== "hand" || !e.isTrusted || !e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    pan = { id: e.pointerId, x: scrollX + e.clientX, y: scrollY + e.clientY };
    document.documentElement.setPointerCapture(e.pointerId);
  }
  function panMove(e) {
    if (pan?.id !== e.pointerId) return;
    e.stopImmediatePropagation();
    scrollTo({ left: pan.x - e.clientX, top: pan.y - e.clientY, behavior: "instant" });
  }
  function tapWord(e) {
    if (tool === "hand") {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!tool || !e.isTrusted || e.button !== 0 || e.target.closest?.("input,textarea,select,button,a,[contenteditable=true]")) return;
    clearTimeout(tapTimer);
    e.stopImmediatePropagation();
    if (e.detail > 1 || !getSelection()?.isCollapsed) return;
    const pos = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const r = pos ? null : document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const node = pos?.offsetNode ?? r?.startContainer;
    const offset = pos?.offset ?? r?.startOffset;
    if (node?.nodeType !== Node.TEXT_NODE || !adapter.slides.some(s => s.contains(node))) return;
    const words = new Intl.Segmenter(undefined, { granularity: "word" }).segment(node.data);
    let word = words.containing(offset);
    if (!word?.isWordLike && offset) word = words.containing(offset - 1);
    if (!word?.isWordLike) return;
    const range = document.createRange();
    range.setStart(node, word.index);
    range.setEnd(node, word.index + word.segment.length);
    // A caret in a blank margin may point at the nearest line of text.
    if (![...range.getClientRects()].some(b => e.clientX >= b.left - 2 && e.clientX <= b.right + 2 &&
        e.clientY >= b.top - 2 && e.clientY <= b.bottom + 2)) return;
    const index = adapter.current();
    tapTimer = setTimeout(() => {
      if (!node.isConnected || index !== adapter.current() || !getSelection()?.isCollapsed) return;
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      selection(tool === "comment");
    }, 330);
  }
  function selection(tap = false) {
    const sel = getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) return send({ t: "selClear" });
    const r = sel.getRangeAt(0);
    const index = adapter.slides.findIndex((s) => s.contains(r.commonAncestorContainer));
    if (index < 0) return send({ t: "selClear" });
    const { runs, text } = indexOf(index);
    const start = runs.find((v) => v.node === r.startContainer);
    const end = runs.find((v) => v.node === r.endContainer);
    const a = start ? start.start + r.startOffset : text.indexOf(sel.toString());
    const b = end ? end.start + r.endOffset : a + sel.toString().length;
    if (a < 0 || b <= a || b - a > 8192) return send({ t: "selClear" });
    const rect = r.getBoundingClientRect().toJSON();
    send({ t: "sel", index, offset: a + (text.slice(a, b).match(/^\s*/)[0].length), quote: text.slice(a, b), before: text.slice(Math.max(0, a - 64), a),
      after: text.slice(b, b + 64), rect, ...(tap === true ? { tap: true } : {}) });
  }

  let scale = "fit", mode = "page", touch;
  function swipe(e) {
    const start = touch;
    touch = null;
    if (!start || tool === "hand" || e.defaultPrevented || mode !== "page" || performance.now() - start.at > 700 ||
        String(getSelection()).trim() || start.index !== adapter.current() ||
        document.scrollingElement.scrollWidth > innerWidth + 2) return;
    const dx = e.changedTouches[0].clientX - start.x, dy = e.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) >= 60 && Math.abs(dx) > 1.5 * Math.abs(dy)) {
      receive({ t: dx < 0 ? "next" : "prev" });
    }
  }
  const zoomStyle = document.createElement("style");
  function zoom(value) {
    scale = value;
    const index = adapter.current();
    const size = adapter.fixed;
    if (size) {
      const k = scale === "fit" ? Math.min(innerWidth / size.w, innerHeight / size.h) : scale;
      const left = Math.max(0, (innerWidth / k - size.w) / 2);
      const top = Math.max(0, (innerHeight / k - size.h) / 2);
      if (adapter.scroll) {
        // Leave enough room after the last page to scroll it to the top, even
        // when several scaled pages would otherwise fit on a tall phone.
        const gap = mode === "page" ? top * 2 : 0;
        zoomStyle.textContent = "@media screen { html { overflow:auto !important }" +
          " body { zoom:" + k + " !important; width:" + size.w + "px !important; margin:0 auto !important;" +
          " padding-bottom:" + (top * 2 - gap) + "px !important }" +
          " [data-deck-page] { box-sizing:border-box; width:" + size.w + "px; height:" + size.h + "px;" +
          " margin:0 auto " + gap + "px !important } }";
        adapter.go(index);
        observe();
        return;
      }
      // The deck may rewrite its inline transform on every resize. Override only layout,
      // never slide classes, transitions or the deck's print stylesheet.
      zoomStyle.textContent = "@media screen { html, body { overflow:auto !important }" +
        " [data-deck-stage] { position:absolute !important; transform:none !important; margin:0 !important;" +
        " width:" + size.w + "px !important; height:" + size.h + "px !important;" +
        " inset:" + top + "px auto auto " + left + "px !important; zoom:" + k + " !important } }";
    } else {
      zoomStyle.textContent = scale === "fit" ? "" : "@media screen { body { zoom:" + scale + " !important } }";
      if (adapter.scroll) adapter.go(index);
    }
    observe();
  }
  const valid = (i) => integer(i) && i >= 0 && i < adapter.slides.length;
  async function receive(m) {
    if (!m || typeof m.t !== "string" || JSON.stringify(m).length > 131072) return;
    switch (m.t) {
      case "first": case "last": case "go": {
        const i = m.t === "first" ? 0 : m.t === "last" ? adapter.slides.length - 1 : m.index;
        if (!valid(i)) return;
        await adapter.go(i);
        if (integer(m.hit)) showHit(i, m.hit);
        break;
      }
      case "next": case "prev": adapter[m.t](); break;
      case "zoom":
        if (m.mode === "page" || m.mode === "scroll") {
          mode = m.mode;
          if (adapter.scroll) document.documentElement.style.scrollSnapType = mode === "page" ? "" : "none";
        }
        if (m.scale === "fit" || (Number.isFinite(m.scale) && m.scale >= 0.01 && m.scale <= 10)) zoom(m.scale);
        break;
      case "text": if (valid(m.index)) read(m.index); break;
      case "find": if (typeof m.q === "string" && m.q.length <= 512) find(m); break;
      case "findClear": clearFind(); break;
      case "tool": setTool(m.mode); break;
      case "selClear": clearTimeout(tapTimer); getSelection()?.removeAllRanges(); break;
      case "mark": {
        const r = sentences.get(m.id);
        paint("deck-speech", r ? [r] : []);
        break;
      }
      case "pins": if (Array.isArray(m.pins)) pins(m.pins, m.append); break;
      case "print": window.print(); break;
      default: return;
    }
    observe();
  }
  function keys(e) {
    if (!e.isTrusted || e.defaultPrevented || e.target.closest?.("input,textarea,select,[contenteditable=true]")) return;
    if ((e.ctrlKey || e.metaKey) && ["f", "p"].includes(e.key.toLowerCase())) {
      e.preventDefault();
      send({ t: "key", key: "Ctrl+" + e.key.toUpperCase() });
    } else if (adapter.scroll && e.key in codes) {
      e.preventDefault();
      const direction = { ArrowLeft: "prev", PageUp: "prev", ArrowRight: "next", PageDown: "next", Home: "first", End: "last" };
      receive({ t: direction[e.key] });
    } else if (e.key === "Escape") send({ t: "key", key: e.key });
  }
  function start() {
    adapter = detect();
    document.head.append(zoomStyle, toolStyle);
    const slides = adapter.slides.map((s, i) => ({
      title: clean(s.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]")?.textContent ||
        s.getAttribute("aria-label") || "Slide " + (i + 1)).slice(0, 160),
    }));
    send({ v: 1, t: "hello", kind: adapter.kind, count: slides.length, index: adapter.current(),
      title: clean(document.title).slice(0, 256), slides, fixed: adapter.fixed || null });
    let queue = Promise.resolve();
    port.onmessage = ({ data }) => {
      queue = queue.then(() => receive(data)).catch(() => send({ t: "error", message: "The deck could not perform this action." }));
    };
    new MutationObserver((changes) => {
      if (changes.some((m) => m.type !== "attributes")) indexes.clear();
      observe();
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ["class", "style", "hidden", "aria-current", "aria-hidden", "data-step"] });
    addEventListener("scroll", observe, true);
    addEventListener("resize", () => zoom(scale));
    addEventListener("keydown", keys);
    addEventListener("touchstart", (e) => {
      const first = e.touches[0];
      touch = e.touches.length === 1 ? { x: first.clientX, y: first.clientY, at: performance.now(), index: adapter.current() } : null;
    }, { passive: true });
    addEventListener("touchcancel", () => { touch = null; });
    addEventListener("touchend", swipe, { passive: true });
    document.addEventListener("selectionchange", () => selection());
    addEventListener("pointerdown", panStart, true);
    addEventListener("pointermove", panMove, true);
    addEventListener("lostpointercapture", (e) => { if (pan?.id === e.pointerId) pan = null; }, true);
    addEventListener("click", tapWord, true);
    zoom("fit");
    report();
  }
  function connect(event) {
    if (port || event.source !== parent || parent === window || event.data?.t !== "connect" ||
        event.data.v !== 1 || !integer(event.data.generation) || event.ports.length !== 1) return;
    event.stopImmediatePropagation();
    removeEventListener("message", connect, true);
    port = event.ports[0];
    try { start(); } catch { send({ t: "error", message: "Could not initialize the presentation." }); }
  }
  addEventListener("message", connect, true);
})();
