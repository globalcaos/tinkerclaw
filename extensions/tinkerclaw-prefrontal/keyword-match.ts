// extensions/prefrontal/keyword-match.ts
// FORK 2026-12-22: whole-word matching for this plugin's keyword lists. As raw substrings "plan" was found in "airplane",
// "fully" in "carefully" and "all the" in "install the". Only a letter continues a word: task labels look like `fix_login-2`.
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";

const patterns = new Map<string, RegExp>();

function matches(text: string, source: string): boolean {
  let pattern = patterns.get(source);
  if (!pattern) {
    pattern = new RegExp(`(?<!\\p{L})${source}(?!\\p{L})`, "iu");
    patterns.set(source, pattern);
  }
  return pattern.test(text);
}

function inflected(keyword: string): string {
  if (keyword.endsWith("*")) {
    return `${escapeRegExp(keyword.slice(0, -1))}\\p{L}*`;
  }
  const word = escapeRegExp(keyword);
  // A word of one or two letters has no endings: "his" is not a form of "hi".
  if (!/\p{L}{3}$/u.test(keyword)) {
    return word;
  }
  if (keyword.endsWith("e")) {
    return `${word.slice(0, -1)}(?:e|es|ed|ely|ing)`;
  }
  const plural = /(?:s|x|z|ch|sh)$/i.test(keyword) ? "es" : "s";
  return `${word}(?:${plural}|ly|${keyword.at(-1)}?(?:ed|ing))?`;
}

/** True when the text has these words, exactly as written. */
export function hasWords(text: string, words: string): boolean {
  return matches(text, escapeRegExp(words));
}

/**
 * Like `hasWords`, but the last word may be inflected: migrate(d), plan(ned), thorough(ly). A stem that other languages
 * share is written with a star and takes any ending: `refactor*` is in "refactoring", "refactoriza" and "refactoritza".
 */
export function hasKeyword(text: string, keyword: string): boolean {
  return matches(text, inflected(keyword));
}
