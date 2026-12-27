/**
 * FORK 2026-12-18: the name a helper card (long job, background task, child run) shows. A Claude Code background
 * task started without a description reports its command as its description, so the Workers pane showed
 * "cd /home/user/.local/state/jarv…" as a title. A label that reads as a command line becomes, in order:
 * its `--label`, its `--id`, else the script or program it runs. Any other label is kept as it is. Applied where
 * the card is drawn, so cards the page stored before this fix are cured too.
 */

const SHELL_WORD =
  /^(cd|bash|sh|zsh|node|python3?|npx|pnpm|npm|git|ssh|scp|sudo|for|while|until|if|timeout|env|cat|grep|rg|find|rsync|curl|wget|openclaw|systemctl|journalctl|sleep|tail|head|ls|echo|docker|make|cp|mv|mkdir|tar|xargs|export|set|source|nohup|setsid|minion|jarvis)\b/;
// A semicolon alone is prose ("close the tabs; finish the listings"); only `; do`, `; then`, `; done` are shell.
const SHELL_SIGNS = /\s(&&|\|\||\|)\s|\$\(|\d?>&\d|;\s*(do|then|done|fi)\b/;
const RUNNERS = new Set([
  "node",
  "python",
  "python3",
  "bash",
  "sh",
  "zsh",
  "npx",
  "pnpm",
  "npm",
  "timeout",
  "nohup",
  "setsid",
  "sudo",
  "env",
  "exec",
]);

/** True when the text reads as a shell command rather than a name a person gave. */
export function looksLikeCommand(text: string): boolean {
  const t = text.trim();
  if (!t) {
    return false;
  }
  if (
    /^cd\s/.test(t) ||
    /^[A-Za-z_][A-Za-z0-9_]*=\S*\s/.test(t) ||
    /^(\/|~\/|\.\/|\.\.\/)/.test(t) ||
    SHELL_SIGNS.test(t)
  ) {
    return true;
  }
  // "find the dead chats" is a description; "find /x -name y" is a command.
  return SHELL_WORD.test(t) && /\/|\s--?\w|\w=|["']|\.(m?[jt]s|cjs|py|sh|json|log|txt)\b/.test(t);
}

function unquote(s: string): string {
  return s.replace(/^["']|["']$/g, "");
}

function flagValue(cmd: string, flag: string): string {
  const m = new RegExp(`--${flag}(?:=|\\s+)("[^"]+"|'[^']+'|\\S+)`).exec(cmd);
  return m ? unquote(m[1]).trim() : "";
}

function baseName(word: string): string {
  const w = unquote(word).replace(/\/+$/, "");
  const b = w.slice(w.lastIndexOf("/") + 1);
  return b.replace(/\.(m?[jt]s|cjs|py|sh)$/, "");
}

/** The script or program a command runs: skips `cd …`, variable assignments and runners such as node or bash. */
function programOf(cmd: string): string {
  for (const part of cmd.split(/&&|\|\||;|\|/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length || words[0] === "cd") {
      continue;
    }
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
      i++;
    }
    while (
      i < words.length &&
      (RUNNERS.has(baseName(words[i])) || /^-/.test(words[i]) || /^\d+[smh]?$/.test(words[i]))
    ) {
      i++;
    }
    if (i < words.length) {
      return baseName(words[i]);
    }
  }
  return "";
}

/** The readable name of a helper card: its label, unless that label is a command line. */
export function readableJobLabel(label: string | undefined | null, id: string): string {
  const l = typeof label === "string" ? label.trim() : "";
  if (l && !looksLikeCommand(l)) {
    return l;
  }
  if (!l) {
    return id;
  }
  const named = flagValue(l, "label") || flagValue(l, "id");
  if (named) {
    return named;
  }
  const prog = programOf(l);
  return prog ? `Shell job: ${prog}` : "Shell job";
}
