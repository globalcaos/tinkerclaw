// FORK 2026-12-05 — u9-tab-naming: no two open chats share a name, and no two share an icon (owner request,
// 2026-12-05). Before this only the model titler's icon
// was walked for uniqueness; an area's root, a ticket, a chain slave and an old root kept whatever name they were
// given, so the tab bar showed "👻 Garden" three times and "slave" five times.
//
// The rule, decided here and applied by app.ts:
//   - a root chat wears its area's icon and name; that pair belongs to the root, nobody else may wear it;
//   - among the other named chats, the leftmost keeps a contested name or icon; each later one gets a different one;
//   - a new icon comes from the words (the caller's preferred emoji, then the catalog), never one in use;
//   - a new name comes from what the chat IS (a slave names its master, an old root says so), and only when that is
//     taken too does a counter word follow;
//   - a placeholder that is not named yet (fortune kind, "New chat") is left alone: its first prompt names it.
//
// Pure helpers only (no DOM, no app state) so they run under the tinker-ui vitest project.

import { titleWords, type TitleKind } from "./tab-title-policy.js";

const LEADING_EMOJI_RE = /^(\p{Extended_Pictographic}️?(?:‍\p{Extended_Pictographic}️?)*)/u;

/** The leading emoji of a name, with the variation selector dropped so "⚙️" and "⚙" count as one icon. */
export function iconKey(icon: string | null | undefined): string {
  return (icon ?? "").replace(/️/g, "");
}

export function splitName(title: string): { icon: string | null; words: string } {
  const t = (title ?? "").trim();
  const m = t.match(LEADING_EMOJI_RE);
  return m ? { icon: m[1], words: t.slice(m[1].length).trim() } : { icon: null, words: t };
}

/** The comparison key of a name's words: emoji, case, spacing and end punctuation ignored. */
export const nameKey = (title: string): string => titleWords(title);

export type NamedTab = {
  id: string;
  title: string;
  kind: TitleKind;
  /** The tab is an area's root (or the home chat): it keeps its name and icon whatever else holds them. */
  isRoot?: boolean;
  /** The words of this chat's chain master, when it is a slave. */
  masterWords?: string;
  /** The area name this chat used to be the root of (it still wears that name). */
  formerRootOf?: string;
};

export type UniqueRename = {
  id: string;
  title: string;
  /** The words changed (not only the icon): a model rename from the chat's own prompts may improve on this one. */
  wordsChanged: boolean;
};

const MAX_TITLE = 48;
const COUNTERS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/**
 * Words for a chat that may not use `words`: the first of the chat's own hints that is free, then the words with a
 * counter ("slave two"). Always within MAX_TITLE characters with the icon; never one of `taken`.
 */
export function distinctWords(
  words: string,
  taken: ReadonlySet<string>,
  hints: readonly string[] = [],
): string {
  const fits = (w: string) => w.length > 0 && w.length <= MAX_TITLE - 3;
  if (fits(words) && !taken.has(nameKey(words))) {
    return words;
  }
  for (const h of hints) {
    if (fits(h) && !taken.has(nameKey(h))) {
      return h;
    }
  }
  const base = (hints.find(fits) ?? words).slice(0, MAX_TITLE - 10).trim();
  for (const c of COUNTERS) {
    const w = `${base} ${c}`;
    if (!taken.has(nameKey(w))) {
      return w;
    }
  }
  for (let n = 11; ; n++) {
    const w = `${base} ${n}`;
    if (!taken.has(nameKey(w))) {
      return w;
    }
  }
}

/** A free icon: the preferred one, then each candidate, then the catalog in order. Null only if all are taken. */
export function distinctIcon(
  preferred: readonly (string | null | undefined)[],
  taken: ReadonlySet<string>,
  catalog: readonly string[],
): string | null {
  for (const c of [...preferred, ...catalog]) {
    if (c && !taken.has(iconKey(c))) {
      return c;
    }
  }
  return null;
}

/** The hints a chat's own nature gives for a new name, best first. */
export function nameHints(tab: NamedTab, words: string): string[] {
  const hints: string[] = [];
  if (tab.masterWords) {
    hints.push(`${words || "slave"} of ${tab.masterWords}`);
  }
  if (tab.formerRootOf) {
    hints.push(`${tab.formerRootOf} old mega-chat`);
  }
  return hints;
}

/**
 * The renames that leave every named open chat with its own name and its own icon. Roots go first and keep theirs;
 * the others keep theirs in tab-bar order unless an earlier chat (or a reserved area name/icon) holds it.
 * `reservedIcons`/`reservedNames` are the areas' icons and names (a root not open still owns its pair) and the icons of
 * closed chats that keep a saved name. `iconFor(words)` is the caller's relevant-emoji guess for new words.
 */
export function planUniqueNames(
  tabs: readonly NamedTab[],
  opts: {
    catalog: readonly string[];
    reservedIcons?: Iterable<string>;
    reservedNames?: Iterable<string>;
    iconFor?: (words: string) => string | null;
  },
): UniqueRename[] {
  const usedIcons = new Set([...(opts.reservedIcons ?? [])].map(iconKey));
  const usedNames = new Set([...(opts.reservedNames ?? [])].map(nameKey));
  const roots = tabs.filter((t) => t.isRoot);
  const rest = tabs.filter((t) => !t.isRoot && t.kind !== "fortune");
  // A root's pair is its area's pair: it is reserved already, and the root itself never moves.
  for (const r of roots) {
    const { icon, words } = splitName(r.title);
    if (icon) {
      usedIcons.add(iconKey(icon));
    }
    if (words) {
      usedNames.add(nameKey(words));
    }
  }
  const out: UniqueRename[] = [];
  for (const t of rest) {
    const { icon, words } = splitName(t.title);
    const nameFree = !!words && !usedNames.has(nameKey(words));
    const newWords = nameFree ? words : distinctWords(words, usedNames, nameHints(t, words));
    const iconFree = !!icon && !usedIcons.has(iconKey(icon));
    const newIcon = iconFree
      ? icon
      : (distinctIcon(
          [nameFree ? icon : null, opts.iconFor?.(newWords)],
          usedIcons,
          opts.catalog,
        ) ?? icon);
    usedNames.add(nameKey(newWords));
    if (newIcon) {
      usedIcons.add(iconKey(newIcon));
    }
    const title = newIcon ? `${newIcon} ${newWords}` : newWords;
    if (title !== t.title.trim()) {
      out.push({ id: t.id, title, wordsChanged: !nameFree });
    }
  }
  return out;
}
