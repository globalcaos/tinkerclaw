// Protocol v1. The port, not a window message or the frame's opaque origin, identifies
// a connection. Validate the structured clone before serializing it or updating the UI.
const object = (v) => v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
const fields = (m, allowed) => object(m) && Object.keys(m).every((k) => allowed.includes(k));
const string = (s, max) => typeof s === "string" && s.length <= max;
const number = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const list = (a, max, check) => Array.isArray(a) && a.length <= max &&
  Object.keys(a).length === a.length && a.every(check) && Array.from(a.keys()).every((i) => Object.hasOwn(a, i));
const id = (v) => string(v, 128) || number(v, 1000000000);
const anchor = (v) => string(v.quote, 8192) && string(v.before, 512) && string(v.after, 512);
const size = (n) => Number.isFinite(n) && n > 0 && n <= 100000;
function rect(r) {
  return fields(r, ["x", "y", "width", "height", "left", "top", "right", "bottom"]) &&
    [r.x, r.y, r.width, r.height, ...Object.values(r)].every((v) => Number.isFinite(v) && Math.abs(v) <= 1e7) &&
    r.width >= 0 && r.height >= 0;
}
// Do not stringify a whole over-budget sentence list. Repeated entries in a
// structured clone may share one large string even though the JSON cannot.
function fits(m) {
  let remaining = 131072;
  for (const sentence of m.sentences || []) {
    remaining -= sentence.text.length;
    if (remaining < 0) return false;
  }
  return new TextEncoder().encode(JSON.stringify(m)).length <= 131072;
}
function incoming(m, count) {
  if (!object(m)) return false;
  const has = (...names) => fields(m, ["t", ...names]);
  if (m.t === "error") return has("message") && string(m.message, 512);
  if (!count) {
    return m.t === "hello" && m.v === 1 && has("v", "kind", "count", "index", "title", "slides", "fixed") &&
      ["friday", "reveal", "sections", "single"].includes(m.kind) && number(m.count, 4096) && m.count > 0 &&
      number(m.index, m.count - 1) && string(m.title, 256) &&
      list(m.slides, m.count, (s) => fields(s, ["title"]) && string(s.title, 160)) && m.slides.length === m.count &&
      (m.fixed === null || (fields(m.fixed, ["w", "h"]) && size(m.fixed.w) && size(m.fixed.h)));
  }
  const index = number(m.index, count - 1);
  switch (m.t) {
    case "at": return has("index", "step", "steps") && index && number(m.steps, 100000) && number(m.step, m.steps);
    case "text": return has("index", "sentences") && index &&
      list(m.sentences, 4096, (s) => fields(s, ["id", "text", "head", "end", "start"]) && (s.start === undefined || number(s.start, 1e9)) && (s.end === undefined || s.end === true) && id(s.id) &&
        string(s.text, 32768) && typeof s.head === "boolean");
    case "found": return has("hits") && list(m.hits, count, (h) => fields(h, ["index", "n"]) &&
      number(h.index, count - 1) && number(h.n, 1000000) && h.n > 0);
    case "selClear": return has();
    case "sel": return has("index", "quote", "before", "after", "rect", "tap", "offset") && (m.offset === undefined || number(m.offset, 1e9)) && index && anchor(m) && rect(m.rect) && (m.tap === undefined || m.tap === true);
    case "key": return has("key") && ["Ctrl+F", "Ctrl+P", "Escape"].includes(m.key);
    default: return false;
  }
}
function outgoing(m, count) {
  if (!object(m)) return false;
  const has = (...names) => fields(m, ["t", ...names]);
  const index = (i) => number(i, count - 1);
  switch (m.t) {
    case "tool": return has("mode") && ["select", "comment", "hand", ""].includes(m.mode);
    case "go": return has("index", "hit") && index(m.index) && (m.hit === undefined || number(m.hit, 1000000));
    case "text": return has("index") && index(m.index);
    case "next": case "prev": case "first": case "last": case "print": case "findClear": case "selClear": return has();
    case "zoom": return has("scale", "mode") && (m.mode === undefined || ["page", "scroll"].includes(m.mode)) && (m.scale === "fit" || (Number.isFinite(m.scale) && m.scale >= 0.01 && m.scale <= 10));
    case "mark": return has("id") && (m.id === null || id(m.id));
    case "pins": return has("pins", "append") && (m.append === undefined || typeof m.append === "boolean") &&
      list(m.pins, 2048, (p) =>
      fields(p, ["id", "index", "quote", "before", "after"]) && id(p.id) && index(p.index) && anchor(p));
    case "find": return has("q", "caseSensitive", "wholeWord", "matchDiacritics", "highlightAll") && string(m.q, 512) &&
      ["caseSensitive", "wholeWord", "matchDiacritics", "highlightAll"].every((k) => m[k] === undefined || typeof m[k] === "boolean");
    default: return false;
  }
}

export function connect(frame, container) {
  let port, generation = 0, count = 0, index = 0, step = 0;
  const events = new EventTarget();
  function on(type, fn) {
    const listener = (e) => fn(e.detail);
    events.addEventListener(type, listener);
    return () => events.removeEventListener(type, listener);
  }
  function send(m) {
    if (!port || !count || !outgoing(m, count) || !fits(m)) return false;
    port.postMessage(m);
    return true;
  }
  function reset() {
    generation++;
    port?.close();
    port = null;
    count = index = step = 0;
    events.dispatchEvent(new Event("reset"));
  }
  frame.addEventListener("load", () => {
    reset();
    const epoch = generation;
    const target = frame.contentWindow;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({ data: m }) => {
      if (epoch !== generation || target !== frame.contentWindow || !incoming(m, count) ||
          !fits(m)) return;
      if (m.t === "hello") count = m.count;
      if (m.t === "hello" || m.t === "at") {
        index = m.index;
        step = m.step ?? 0;
      }
      events.dispatchEvent(new CustomEvent(m.t, { detail: m }));
    };
    target.postMessage({ v: 1, t: "connect", generation: epoch }, "*", [channel.port2]);
  });
  return {
    api: Object.freeze({
      get count() { return count; }, get index() { return index; }, get step() { return step; },
      go: (index) => send({ t: "go", index }), next: () => send({ t: "next" }), prev: () => send({ t: "prev" }),
      send, on, frame, container,
    }),
    reset,
  };
}
