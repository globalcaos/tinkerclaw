// FORK 2026-12-23 — the language selector (ui-lang.ts): translates interface text without
// touching the code that writes them. app.ts writes its texts in English in thousands of places; this watches the page
// and swaps each text that is exactly a known English string for its Spanish, on text nodes and on the attributes a
// reader sees (title, placeholder, aria-label, data-hint, alt). It keeps the English it replaced, so switching back
// gives English at once, without a reload.
//
// What it never touches: what people and the assistant wrote. Inside a chat message (.msg) only its buttons, badges
// and labels are the page's own; code, input boxes, editable text and anything marked data-no-translate are skipped.
// A text it does not know stays English and is noted once (`misses`), so the gaps can be counted and filled.

import { PATTERNS_ES } from "./ui-patterns-es.js";

export type UiDictionary = Readonly<Record<string, string>>;
/** A text the page builds with numbers or names: its English pattern and the words it becomes (ui-patterns-<code>.ts). */
export type UiPattern = { re: RegExp; to: (m: RegExpExecArray) => string };

const ATTRS = ["title", "placeholder", "aria-label", "data-hint", "alt"] as const;
// Round 4: svg is no longer skipped, so a chart's own axis words (the EEG's Min…xHi…Max) follow the switch. Only a
// whole text that is a dictionary key changes, so names and numbers drawn in a chart stay as they are.
const SKIP =
  "script, style, code, pre, textarea, input, select, [contenteditable], [data-no-translate], .tab-title, .phone-chat-title, .chat-head-area-name, .chat-head-chat, .tk-title, .tk-h-name, .tk-runs-name, .tk-nap, .tc-gone-title, .ts-worker, .subject-name, .tc-line, .ts-label, .ts-proof, .td-ask, .td-proof, .td-ticket, .td-reason";
/** The chat's own controls inside a message; everything else in a .msg is what someone wrote. */
const MESSAGE_CHROME =
  'button, summary, [class*="-badge"], [class*="-label"], [class*="-headline"], [class*="-chip"], [class*="-hint"]';

/** A dictionary entry with {n} (a number) or {x} (any words) in it: "{n} chats" ↔ "{n} conversaciones". */
type Template = { re: RegExp; slots: string[]; spanish: string };

function compileTemplates(dict: UiDictionary): Template[] {
  const out: Template[] = [];
  for (const [english, spanish] of Object.entries(dict)) {
    if (!/\{[nx]\}/.test(english)) continue;
    const slots: string[] = [];
    const body = english
      .split(/(\{[nx]\})/)
      .map((part) => {
        if (part === "{n}" || part === "{x}") {
          slots.push(part);
          return part === "{n}" ? "(\\d+(?:[.,]\\d+)?)" : "(.+?)";
        }
        return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("");
    out.push({ re: new RegExp(`^${body}$`), slots, spanish });
  }
  return out;
}

/** A leading emoji, bullet or arrow ("🧠 ", "· ", "▸ "): set aside so the words after it can be matched. */
const PREFIX = /^([^\p{L}\p{N}(<]*\s)(?=[\p{L}\p{N}])/u;

function spanishOfCore(
  core: string,
  dict: UiDictionary,
  templates: readonly Template[],
  patterns: readonly UiPattern[],
): string | undefined {
  let es: string | undefined = Object.hasOwn(dict, core) ? dict[core] : undefined;
  if (es === undefined) {
    for (const t of templates) {
      const m = t.re.exec(core);
      if (!m) continue;
      const counts: Record<string, number> = {};
      es = t.spanish.replace(/\{[nx]\}/g, (slot) => {
        // The nth {n} of the Spanish takes the nth {n} of the English, and the same for {x}.
        const seen = (counts[slot] = (counts[slot] ?? 0) + 1);
        let k = 0;
        for (let i = 0; i < t.slots.length; i++) {
          if (t.slots[i] === slot && ++k === seen) return m[i + 1];
        }
        return slot;
      });
      break;
    }
  }
  if (es === undefined) {
    for (const p of patterns) {
      const m = p.re.exec(core);
      if (m) return p.to(m);
    }
  }
  return es;
}

/** The Spanish for one text, keeping its surrounding spaces; null when the text is not a known one. */
export function spanishFor(
  text: string,
  dict: UiDictionary,
  templates: readonly Template[] = [],
  patterns: readonly UiPattern[] = PATTERNS_ES,
): string | null {
  const core = text.trim();
  if (!core) return null;
  let es = spanishOfCore(core, dict, templates, patterns);
  if (es === undefined) {
    const pre = PREFIX.exec(core);
    if (pre) {
      const rest = spanishOfCore(core.slice(pre[1].length), dict, templates, patterns);
      if (rest !== undefined) es = pre[1] + rest;
    }
  }
  if (es === undefined || es === core) return null;
  const lead = text.slice(0, text.indexOf(core));
  return lead + es + text.slice(lead.length + core.length);
}

/** Whether the page's own words live in this element (not what someone wrote, not code). */
export function isPageChrome(el: Element | null): boolean {
  if (!el || el.closest(SKIP)) return false;
  return !el.closest(".msg") || el.closest(MESSAGE_CHROME) !== null;
}

/** A text worth counting as untranslated: words in Latin letters, not a number, a path, a key or a lone symbol. */
export function looksUntranslated(text: string, spanishValues: ReadonlySet<string>): boolean {
  const core = text.trim();
  if (core.length < 2 || !/[A-Za-z]{2}/.test(core) || spanishValues.has(core)) return false;
  if (/^[\w.-]*[/\\.@:][\w./\\@:-]*$/.test(core)) return false; // a path, a file name, an address
  if (/^[A-Z0-9_-]{1,5}$/.test(core)) return false; // a short code: ES, GPU, P5
  return true;
}

export type UiTranslator = {
  /** Spanish on or off; off puts back every English text it replaced. */
  set(on: boolean): void;
  on(): boolean;
  /** Another language's words (English back first, then the new language if on). */
  use(dict: UiDictionary, patterns: readonly UiPattern[]): void;
  /** The page wrote this Spanish itself for this English: switching off puts the English back. */
  wrote(es: string, en: string): void;
  /** The source of a translated label, provided the page has not replaced it since. */
  sourceText(node: Text): string;
  /** Every text it met and did not know, once each (they stayed English). */
  misses(): string[];
  /** The texts on screen right now that are still English. */
  visibleMisses(): string[];
  stop(): void;
};

export function startUiTranslator(
  root: HTMLElement,
  firstDict: UiDictionary,
  opts: { on: boolean; log?: (miss: string) => void; patterns?: readonly UiPattern[] },
): UiTranslator {
  let dict = firstDict;
  // Round 5 (2026-12-24): the language can change (use()), so its words are held here, not fixed.
  let patterns = opts.patterns ?? PATTERNS_ES;
  let templates = compileTemplates(dict);
  let spanishValues = new Set(Object.values(dict));
  // What this replaced, to put back: the English it found and the Spanish it wrote.
  const texts = new Map<Text, { english: string; spanish: string }>();
  const attrs = new Map<Element, Map<string, { english: string; spanish: string }>>();
  const missed = new Set<string>();
  let on = opts.on;

  const noteMiss = (text: string) => {
    const core = text.trim();
    if (missed.has(core) || !looksUntranslated(core, spanishValues)) return;
    missed.add(core);
    opts.log?.(core);
  };

  function doText(node: Text): void {
    const kept = texts.get(node);
    if (kept && node.data === kept.spanish) return; // ours
    if (!isPageChrome(node.parentElement)) return;
    const el = node.parentElement;
    let es = spanishFor(node.data, dict, templates, patterns);
    // A browser using a 12-hour clock supplies AM/PM. Feed the same 24-hour time to every pack.
    if (!es && el?.classList.contains("budget-updated")) {
      const match = /^Updated (\d{1,2})(:\d{2}(?::\d{2})?)\s+([AP]M)$/i.exec(node.data);
      if (match) {
        const hour = (Number(match[1]) % 12) + (match[3].toUpperCase() === "PM" ? 12 : 0);
        es = spanishFor(
          `Updated ${String(hour).padStart(2, "0")}${match[2]}`,
          dict,
          templates,
          patterns,
        );
      }
    }
    if (!es && el?.classList.contains("thal-sug-line")) {
      const line = /^(Default|Smart|Budget): (.+)$/.exec(node.data);
      if (line) {
        // Keep the model name exactly as displayed. Only the final effort token belongs to the dial.
        const level: Record<string, string> = {
          auto: "Auto",
          min: "Min",
          low: "Low",
          med: "Medium",
          high: "High",
          xhigh: "xHigh",
          max: "Max",
          off: "off",
        };
        const tail =
          line[2] === "no suggestion yet, Thalamus picks"
            ? (dict[line[2]] ?? line[2])
            : line[2].replace(
                / · (auto|min|low|med|high|xhigh|max|off)$/,
                (_, word) => " · " + (dict[level[word]] ?? word),
              );
        es = (dict[line[1]] ?? line[1]) + ": " + tail;
      }
    }
    if (!es && el?.id === "butler-bubble") {
      const split = node.data.lastIndexOf(" · ");
      if (split >= 0) {
        const suffix = spanishFor(node.data.slice(split + 3), dict, templates, patterns);
        if (suffix) es = node.data.slice(0, split + 3) + suffix;
      }
    }
    if (!es && el?.classList.contains("cache-legend-item")) {
      const match = /^(.+?) ([0-9.,]+[kKMB]?)$/.exec(node.data);
      if (match && Object.hasOwn(dict, match[1])) es = dict[match[1]] + " " + match[2];
    }
    if (!es && el?.parentElement?.classList.contains("cache-meta")) {
      // Only the measured values have a prefix. Preserve the model and provider that follow.
      const text = node.data
        .replace(
          /^(.*? · )of ([0-9.,]+[kKMB]?)( · measured)?( · (?:pre-call|post-turn))?/,
          (_, prefix, scale, measured, when) =>
            prefix.replace(/ sent · $/, ` ${dict.sent || "sent"} · `) +
            (dict.of || "of") +
            " " +
            scale +
            (measured ? " · " + (dict.measured || "measured") : "") +
            (when ? " · " + (dict[when.slice(3)] || when.slice(3)) : ""),
        )
        .replace(/ \(window unknown\)$/, ` (${dict["window unknown"] || "window unknown"})`)
        .replace(/^([0-9.,kKMB]+|—) out$/, (_, n) =>
          document.documentElement.lang === "zh-CN"
            ? `${dict.out || "out"} ${n}`
            : `${n} ${dict.out || "out"}`,
        );
      if (text !== node.data) es = text;
    }
    // Only the docket dates use the calendar. A chat named May or Tue is still a name.
    if (el?.classList.contains("tc-time") && el.hasAttribute("data-at")) {
      const date = new Date(Number(el.dataset.at));
      const lang = document.documentElement.lang || "es";
      if (Number.isFinite(date.getTime())) {
        if (/^[A-Z][a-z]{2}$/.test(node.data))
          es = date.toLocaleDateString(lang, { weekday: "short" });
        if (/^\d{1,2} [A-Z][a-z]{2}$/.test(node.data))
          es = date.toLocaleDateString(lang, { month: "short", day: "numeric" });
      }
    }
    if (es === null) {
      texts.delete(node);
      noteMiss(node.data);
      return;
    }
    texts.set(node, { english: node.data, spanish: es });
    node.data = es;
  }

  function doAttrs(el: Element): void {
    if (el.closest(SKIP) && !el.matches("input, textarea, select")) return;
    for (const name of ATTRS) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      if (name === "title" && el.classList.contains("subject-badge")) continue;
      const kept = attrs.get(el)?.get(name);
      if (kept && value === kept.spanish) continue;
      const es = spanishFor(value, dict, templates, patterns);
      if (es === null) {
        attrs.get(el)?.delete(name);
        continue;
      }
      let byName = attrs.get(el);
      if (!byName) attrs.set(el, (byName = new Map()));
      byName.set(name, { english: value, spanish: es });
      el.setAttribute(name, es);
    }
  }

  function walk(start: Node): void {
    if (start.nodeType === Node.TEXT_NODE) {
      doText(start as Text);
      return;
    }
    if (!(start instanceof Element)) return;
    // A whole subtree that is someone's writing or code: nothing in it is ours, except a message's controls.
    if (start.closest(SKIP) && !start.matches("input, textarea")) return;
    doAttrs(start);
    const it = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n instanceof Element && n.matches(SKIP) && !n.matches("input, textarea")
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    for (let n = it.nextNode(); n; n = it.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) doText(n as Text);
      else doAttrs(n as Element);
    }
  }

  const observer = new MutationObserver((records) => {
    if (!on) return;
    for (const r of records) {
      if (r.type === "characterData") doText(r.target as Text);
      else if (r.type === "attributes") doAttrs(r.target as Element);
      else r.addedNodes.forEach(walk);
    }
  });
  const watch = () =>
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...ATTRS],
    });

  // Spanish → English for the texts the page wrote in Spanish itself (its own uiLangText while the switch was on),
  // which this never replaced and so has no English kept for. Only what the page reported writing, so a chat name or
  // an answer's button that is Spanish by itself stays as it was written. One Spanish that two English gave is left.
  const written = new Map<string, string | null>();
  const englishFor = (text: string): string | null => {
    const core = text.trim();
    const en = core ? written.get(core) : undefined;
    if (!en) return null;
    const lead = text.slice(0, text.indexOf(core));
    return lead + en + text.slice(lead.length + core.length);
  };

  /** Puts back in English the page's own Spanish texts that were not this translator's. */
  function unwriteSpanish(): void {
    const it = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n instanceof Element &&
        (n.matches(".msg") || (n.matches(SKIP) && !n.matches("input, textarea")))
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const visit = (n: Node) => {
      if (n.nodeType === Node.TEXT_NODE) {
        if (!isPageChrome(n.parentElement)) return;
        const en = englishFor((n as Text).data);
        if (en !== null) (n as Text).data = en;
        return;
      }
      for (const name of ATTRS) {
        const value = (n as Element).getAttribute(name);
        const en = value === null ? null : englishFor(value);
        if (en !== null) (n as Element).setAttribute(name, en);
      }
    };
    visit(root);
    for (let n = it.nextNode(); n; n = it.nextNode()) visit(n);
    written.clear();
  }

  function restore(): void {
    observer.takeRecords();
    for (const [node, kept] of texts) {
      if (node.data === kept.spanish) node.data = kept.english;
    }
    for (const [el, byName] of attrs) {
      for (const [name, kept] of byName) {
        if (el.getAttribute(name) === kept.spanish) el.setAttribute(name, kept.english);
      }
    }
    texts.clear();
    attrs.clear();
    unwriteSpanish();
    observer.takeRecords();
  }

  // Nodes leave the page all the time; forget the ones that left so the maps stay small.
  const prune = setInterval(() => {
    for (const node of texts.keys()) if (!node.isConnected) texts.delete(node);
    for (const el of attrs.keys()) if (!el.isConnected) attrs.delete(el);
  }, 60_000);

  watch();
  if (on) walk(root);

  return {
    set(next) {
      if (next === on) return;
      on = next;
      if (on) walk(root);
      else restore();
    },
    on: () => on,
    use(nextDict, nextPatterns) {
      const was = on;
      if (was) restore();
      dict = nextDict;
      patterns = nextPatterns;
      templates = compileTemplates(dict);
      spanishValues = new Set(Object.values(dict));
      missed.clear();
      if (was) walk(root);
    },
    wrote(es, en) {
      if (es === en) return;
      written.set(es, written.has(es) && written.get(es) !== en ? null : en);
    },
    sourceText(node) {
      const kept = texts.get(node);
      return kept && node.data === kept.spanish ? kept.english : node.data;
    },
    misses: () => [...missed],
    visibleMisses() {
      const out = new Set<string>();
      const it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = it.nextNode(); n; n = it.nextNode()) {
        const parent = n.parentElement;
        const text = (n as Text).data.trim();
        if (!parent || !text || !isPageChrome(parent) || texts.has(n as Text)) continue;
        if (parent.getClientRects().length === 0) continue; // not drawn
        if (
          looksUntranslated(text, spanishValues) &&
          spanishFor(text, dict, templates, patterns) === null
        )
          out.add(text);
      }
      return [...out];
    },
    stop() {
      observer.disconnect();
      clearInterval(prune);
      restore();
    },
  };
}
