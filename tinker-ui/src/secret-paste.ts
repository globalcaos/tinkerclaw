// FORK 2026-11-28 (Secret Keeper unit 2.6, turn 07): the composer's warning for a pasted key, and the purge of the
// page's own stored copies. Pure functions; app.ts wires them.
//
// FOR: (1) when the owner pastes text that matches a provider key format (D2), one line under the composer says what
//      will happen to it: a handle (ingest filter on) or "not captured" (off). Never blocking. (2) the draft history
//      in localStorage keeps sent prompts for recall: a key sent from this page would sit there in clear, so it is
//      scrubbed when the scrubber reports a redaction (and can be scrubbed at load).
// DERIVED: the D2 rules of the ONE rules file both the Python scrubber and the gateway's ingest filter read
//      (extensions/tinkerclaw-secret-keeper/rules/detectors.json). The browser cannot use detect.ts (node:fs), so the
//      regexes are compiled here; checksum and deny lists are not applied: a warning may be over-cautious.
// CHANGE: the rules file only. A rule this engine cannot compile is skipped, never fatal.

import spec from "../../extensions/tinkerclaw-secret-keeper/rules/detectors.json";

type Rule = { id: string; class: string; regex: string; flags?: string; multiline?: boolean };
type Spec = { rules: Rule[]; fragments?: Record<string, string> };

const COMPILED: { id: string; re: RegExp }[] = (() => {
  const s = spec as unknown as Spec;
  const frag = s.fragments ?? {};
  const out: { id: string; re: RegExp }[] = [];
  for (const r of s.rules) {
    if (r.class !== "D2" || r.id === "d2-pem-private-key") {
      continue; // the PEM rule spans lines; a pasted PEM block is caught by its BEGIN line below
    }
    try {
      const src = r.regex.replace(/\{\{([A-Z]+)\}\}/g, (_m, k: string) => frag[k] ?? "");
      const flags = (r.flags ?? "").replace(/[^imsu]/g, "");
      out.push({ id: r.id, re: new RegExp(src, flags) });
    } catch {
      // a Python-only construct: skipped in the browser
    }
  }
  out.push({ id: "d2-pem-private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ });
  return out;
})();

/** The id of the first D2 rule the text matches, or null. */
export function pastedSecretRule(text: string): string | null {
  if (!text || text.length < 12) {
    return null;
  }
  for (const { id, re } of COMPILED) {
    re.lastIndex = 0;
    if (re.test(text)) {
      return id;
    }
  }
  return null;
}

/** One line for the composer. ingest: true (on), false (off), null (not known yet). */
export function secretPasteWarning(rule: string, ingest: boolean | null): string {
  const what = rule.replace(/^d2-/, "").replace(/-/g, " ");
  if (ingest === true) {
    return `This looks like a ${what} key. When you send it, it becomes a [[SECRET:…]] handle before the model or any file sees it.`;
  }
  if (ingest === false) {
    return `This looks like a ${what} key. Not captured: the ingest filter is off, so it reaches the model and the transcript (the scrubber replaces it there within minutes).`;
  }
  return `This looks like a ${what} key. It becomes a handle only if the ingest filter is on.`;
}

/** Draft-history entries with any D2 match replaced; the second value says how many entries changed. */
export function scrubDraftHistory(entries: unknown[]): [unknown[], number] {
  let changed = 0;
  const scrub = (text: string): string => {
    let s = text;
    for (const { re } of COMPILED) {
      const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
      s = s.replace(g, "[key removed]");
    }
    return s;
  };
  const out = entries.map((e) => {
    // app.ts stores {tabId, text, ts}; a bare string is accepted too
    if (typeof e === "string") {
      const s = scrub(e);
      changed += s !== e ? 1 : 0;
      return s;
    }
    if (e && typeof e === "object" && typeof (e as { text?: unknown }).text === "string") {
      const t = (e as { text: string }).text;
      const s = scrub(t);
      if (s !== t) {
        changed += 1;
        return { ...(e as object), text: s };
      }
    }
    return e;
  });
  return [out, changed];
}
