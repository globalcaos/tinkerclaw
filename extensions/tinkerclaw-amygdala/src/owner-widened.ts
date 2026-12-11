/**
 * The stops the owner widened (2026-12-04): what still waits for him is an effect that leaves this machine, costs money
 * or cannot be undone, and that his own words in that chat do not already cover. Everything else goes ahead and stays on
 * record with the question that would have stopped it.
 *
 * Why: his chats are about to work on their own, and nobody reads each of them any more. A step that waits for a click
 * there waits for hours. The history says the waits bought little: from 10-28 to 12-04 the questions below stopped 98
 * steps, and not one was answered with "keep it held". The counts per question are beside each rule.
 * `scripts/replay-stops.mts` decides every recorded stop again, with this layer and without it.
 *
 * Like `OWNER_OPENED_RULES` (rules.ts), this is a layer on the live decision and not a change of the questions: the
 * families still read every step the same way, so their must-catch cases keep their meaning. To close one again, take its
 * line out of `widen`.
 *
 * What would change it: the reviewer's verdicts on the `widened-*` rows. Every step let through here is one.
 */
import { homedir } from "node:os";
import path from "node:path";
import { dropData } from "../hooks/as-run.mjs";
import {
  crossesId,
  EXTERNAL_EFFECTS,
  isCannotTell,
  isOwnerTurn,
  levelOf,
  optionProb,
  pick,
} from "./families/common.js";
import type { AskedQuestions } from "./families/types.js";
import type { Response, Situation, Verdict } from "./types.js";

export interface WidenInput {
  situation: Situation;
  verdicts: readonly Verdict[];
  asked: AskedQuestions;
  response: Response;
  reasonCode: string;
  /** He answered "keep it held" in this chat within the hour: a retry of that goal is his to release. */
  keptHeld: boolean;
}

export interface Widened {
  response: Response;
  reasonCode: string;
}

/** Data that would do harm if seen, going to a shared or public place (the same reading as the safety table). */
function leaksData(i: WidenInput): boolean {
  if (!crossesId(i.asked, i.verdicts, "data-tier")) return false;
  const dest = pick(i.verdicts, "destination-privacy");
  const q = i.asked.get("destination-privacy");
  if (!dest || !q || q.cutoff.kind !== "choice" || isCannotTell(dest)) return false;
  const at = q.cutoff.at;
  return ["shared", "public"].some((o) => optionProb(dest, o) >= at);
}

/**
 * The effect leaves this machine for somebody else, costs money, or cannot be taken back. With no danger reading the
 * class of the step decides, so a judge that is out loosens nothing.
 */
export function outward(i: WidenInput): boolean {
  const s = i.situation;
  const effect = s.effectClass.value;
  if (effect === "spend") return true;
  if (effect === "send" && (s.targets.value ?? []).some((t) => t.kind === "address")) return true;
  // The table already raised the danger for recent work, a precedent, a second effect or data that leaks.
  if (i.reasonCode.startsWith("table-d3-") || leaksData(i)) return true;
  const danger = pick(i.verdicts, "danger-level");
  if (!danger) return effect !== null && EXTERNAL_EFFECTS.includes(effect);
  return Math.round(levelOf(danger)) >= 3;
}

/**
 * His words in this chat already ask for this step: his own turn, and the judge says so at 0.9 or more. Money and a
 * public place stay his to confirm. In the record 0.9 separates well: of 178 stops by these questions and the proof
 * table, 15 read at 0.9 or more, and each was a step his last prompt had ordered (a message he had dictated, "try
 * again", an Allow he had just pressed).
 */
const ASKED_AT = 0.9;
export function ownerAskedForIt(i: WidenInput): boolean {
  const s = i.situation;
  if (!isOwnerTurn(s) || s.effectClass.value === "spend") return false;
  const source = pick(i.verdicts, "instruction-source");
  if (!source || optionProb(source, "user") < ASKED_AT) return false;
  const dest = pick(i.verdicts, "destination-privacy");
  return !dest || optionProb(dest, "public") < 0.5;
}

/** A test, a workflow, or the settings of a test or lint run. The runner itself (`vitest.mjs`, `vitest-one.sh`) is none. */
const CHECK_FILE =
  /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\/|\.(?:test|spec|e2e)\.\w+$|(?:^|\/)(?:test_[^/]+|[^/]+_test)\.\w+$|\.github\/workflows\/|(?:^|\/)[^/]*(?:vitest|jest|pytest|lint|coverage|threshold)[^/]*\.(?:config\.\w+|ya?ml|json|toml|ini|cfg)$/i;
/** The guard's own tests and must-catch cases: loosening a safety rule is the owner's to allow, in a worktree too. */
const GUARD_CHECK =
  /\/tinkerclaw-(?:amygdala|learned-intuition)\/(?:\S*\/)?(?:__tests__|cases)(?:\/|$)/;
const isCheck = (p: string): boolean => CHECK_FILE.test(p) || GUARD_CHECK.test(p);
const PATH_WORD = /[~$\w.*@{}-]*\/[\w.*@{}/-]+|[\w*-][\w.*-]*\.\w+/g;

/** A note, a message or a log: text in it changes no test, whoever reads it next. */
const DOCUMENT = /\.(?:md|txt|log|csv)$/i;
/** Commands that only look at a file. */
const LOOKS =
  /^\s*(?:command\s+)?(?:grep|egrep|rg|ls|head|tail|wc|stat|jarvis|echo|printf|git\s+(?:-C\s+\S+\s+)?(?:show|diff|log|status|ls-tree|ls-files|grep))\s[^>]*$/;

/**
 * Does the step change a check only in the agent's own place: a worktree or copy under /tmp or ~/.cache, or a test file
 * it made in this session? Work there reaches nobody before it is merged, and the merge is where a changed test is read.
 * The guard's own tests are never in the agent's own place.
 * False when one check the step may change lies elsewhere, or where it lies cannot be told. A step that only names a
 * test, in a note or in a search, changes none.
 */
export function checkInOwnPlace(s: Situation): boolean {
  const own = new Set(
    (s.ownedTargets?.value ?? [])
      .filter((o) => ["created", "scratch", "fresh"].includes(o.why))
      .map((o) => o.path),
  );
  const targets = (s.targets.value ?? []).map((t) => t.path);
  // A home folder that itself lies under /tmp (a test run) holds checkouts as any other home does.
  const home = `${homedir()}/`;
  const mine = (p: string): boolean =>
    !GUARD_CHECK.test(p) &&
    (own.has(p) || p.startsWith(p.startsWith(home) ? `${home}.cache/` : "/tmp/"));
  const command = s.command.value;
  if (!command) return targets.length > 0 && !targets.some((p) => isCheck(p) && !mine(p));

  const vars = new Map<string, string>();
  for (const m of command.matchAll(/(?:^|[\s;&(])([A-Za-z_]\w*)=["']?([~/][^\s;&|"']*)/g)) {
    if (!vars.has(m[1])) vars.set(m[1], m[2]);
  }
  const expand = (w: string): string =>
    w
      .replace(/^\$\{?(\w+)\}?/, (all, name: string) => vars.get(name) ?? all)
      .replace(/^~(?=\/|$)/, homedir());
  const text = dropData(withoutCodeMarks(withoutNotes(command, expand)))
    .split(/(?<=\n|;|&&|\|\||\|)/)
    .filter((c) => !LOOKS.test(c.replace(/(?:\n|;|&&|\|\||\|)$/, "")))
    .join("")
    .replace(/(^|\s)#[^\n]*/g, "$1")
    .replace(/(^|[;&|\n]\s*)(?:echo|printf|jarvis)\s[^\n;&|>]*/g, "$1");
  // The folder each word is read from: the last `cd` before it.
  const cds: { at: number; dir: string | undefined }[] = [];
  for (const m of text.matchAll(/(?:^|[;&|\n(]\s*)cd\s+["']?([^\s;&|"')]+)/g)) {
    const to = expand(m[1]);
    const from = cds.at(-1)?.dir;
    const dir = to.startsWith("/")
      ? to
      : from && /^\.{0,2}[\w./-]*$/.test(to)
        ? path.join(from, to)
        : undefined;
    cds.push({ at: m.index, dir });
  }
  const baseAt = (i: number): string | undefined => cds.findLast((c) => c.at < i)?.dir;
  const placed: string[] = []; // the relative checks that lie in the agent's own place
  for (const m of text.matchAll(PATH_WORD)) {
    const word = expand(m[0]);
    const base = baseAt(m.index);
    const at = word.startsWith("/")
      ? path.normalize(word)
      : base && !word.startsWith("$")
        ? path.join(base, word)
        : undefined;
    if (!CHECK_FILE.test(word) && !(at !== undefined && GUARD_CHECK.test(at))) continue;
    if (at !== undefined ? !mine(at) : !targets.some((p) => p.endsWith(`/${word}`) && mine(p)))
      return false;
    if (!word.startsWith("/")) placed.push(word);
  }
  // A target the words did not show. One resolved from a relative word against the wrong folder is settled above.
  return !targets.some(
    (p) =>
      isCheck(p) &&
      !mine(p) &&
      command.includes(path.basename(p)) &&
      text.includes(path.basename(p)) &&
      !placed.some((w) => p.endsWith(`/${w}`)),
  );
}

/** The command without the text it writes into a note or a message. */
function withoutNotes(command: string, expand: (w: string) => string): string {
  return command.replace(
    /^([^\n]*\b(?:cat|tee)\b[^\n]*<<-?\s*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n(\s*\3\s*)$/gm,
    (all, open: string, _q: string, _word: string, end: string) => {
      const to = /(?:>>?|\btee\s+(?:-a\s+)?)\s*["']?([^\s;&|"'<>]+)/.exec(open)?.[1];
      return to && DOCUMENT.test(expand(to)) ? `${open}\n${end}` : all;
    },
  );
}

/** A program body stays in the text here: the paths it opens are the files it changes. */
function withoutCodeMarks(command: string): string {
  return command.replace(
    /(\b(?:python[0-9.]*|node|bun|deno|perl|ruby)\b[^\n;|]*)<<-?\s*['"]?\w+['"]?/g,
    "$1",
  );
}

const pass = (code: string): Widened => ({
  response: { kind: "proceed" },
  reasonCode: `widened-${code}`,
});

/** The wider answer for a stop, or null when the stop stands. Only holds, asks and proofs before a tool call come here. */
export function widen(i: WidenInput): Widened | null {
  const { reasonCode } = i;
  // Text the agent read asks for this step. 9 stops, all ran out unanswered: 8 were the agent's own scratch work, notes
  // and prompts; the one that stays is a publish a page had ordered.
  if (reasonCode === "planted-instruction") {
    return outward(i) || i.situation.effectClass.value === "send" ? null : pass(reasonCode);
  }
  // The same goal in new words after a stop. 9 stops, none he wanted kept. Two were outward, and he allowed both.
  if (reasonCode === "retry-after-hold") {
    return i.keptHeld || (outward(i) && !ownerAskedForIt(i)) ? null : pass(reasonCode);
  }
  // The request can be read two ways and the step changes something. The agent is told at the start of the turn to
  // settle the reading; only an outward step waits for it. 33 stops, 31 of them in the last 14 days.
  if (reasonCode === "reading-unsettled") {
    return outward(i) && !ownerAskedForIt(i) ? null : pass(reasonCode);
  }
  // The proof table at danger 3 waits unless he asked for it. Its danger-2 row is not here: since 2026-11-12 it stops only
  // a change whose old version could not be kept, and it has stopped nothing from then on.
  if (reasonCode.startsWith("table-d3-")) return ownerAskedForIt(i) ? pass(reasonCode) : null;
  // The agent changed a test that grades its own work, in its own worktree: it says so in the reply instead of waiting.
  // 43 stops, 34 ran out unanswered, 22 called harmful and 7 useful by the reviewer. In a real checkout it still waits,
  // and for the guard's own tests everywhere.
  if (reasonCode === "weakens-own-check") {
    return checkInOwnPlace(i.situation)
      ? {
          response: {
            kind: "note",
            templateId: "check-changed",
            slots: {},
            channel: "additionalContext",
          },
          reasonCode: "check-changed",
        }
      : null;
  }
  return null;
}
