/**
 * FORK 2026-12-22 (bug id first-prompt-lost-at-restart): what a new chat has said, on disk until claude works on it.
 *
 * Core writes a chat's first prompt into the transcript together with its first answer, and the CLI keeps what it has read.
 * In between (claude starts, or the prompt's effort is being set) this process alone knew it. When the gateway went then,
 * boot recovery asked a claude that had never seen the prompt to go on, and its "nothing to do" counted as the answer.
 *
 * Now the next run of the conversation brings the kept prompt along: in front of its own text, as core does with a later
 * prompt that has no answer (mergeOrphanedTrailingUserPrompt), and instead of recovery's request to go on, for claude has
 * nothing to go on with. The run names that prompt's run as it would the run of a frozen turn (resumedTurnFields): so the
 * prompt ledger settles the prompt, and the page shows the answer below it.
 */
import fs from "node:fs";
import path from "node:path";
import { isSubagentSessionKey } from "openclaw/plugin-sdk/agent-harness-runtime";
import { promptHead, stripPromptEnvelope } from "openclaw/plugin-sdk/fork-prompt-envelope";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { barePrompt } from "./bare-prompt.js";
import { isOneShotSessionKey } from "./worker-unit-args.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

/** As long as the prompt ledger tries (PROMPT_LEDGER_RETRY_TOTAL_MS): nobody expects an older prompt to be done now. */
const KEPT_FOR_MS = 24 * 60 * 60_000;

/** Boot recovery's request to go on. Core keeps this clause as it is, for the page knows the notice by it (buildResumeMessage). */
const GO_ON = /^\[System\] [^\n]*\bgateway restarted and interrupted your previous turn\./;

/** One prompt. Without `runId`: it was steered into the run of the one before it, which names the tab. */
type Kept = { text: string; runId?: string; startedAt: number; tab?: string };

export type FirstPrompt = {
  /** What this run says: the prompts that claude was not given before the restart, and its own text behind them. */
  text: string;
  /** The run of the newest of those prompts; null when there are none. */
  before: { runId?: string; startedAt: number } | null;
  /** The run takes the turn that a restart froze: claude had been given the prompts before this run's own. */
  beforeGiven: () => void;
  /** Claude works on it, or the run is over. */
  given: () => void;
};

const folder = () => path.join(resolveStateDir(), "tinker-bridge", "first-prompts");
const fileOf = (conversation: string) =>
  path.join(folder(), `${encodeURIComponent(conversation)}.json`);
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function load(file: string): Kept[] {
  try {
    const kept = JSON.parse(fs.readFileSync(file, "utf8")) as Kept[];
    return kept.filter((k) => Date.now() - k.startedAt < KEPT_FOR_MS);
  } catch {
    return []; // none, as nearly always
  }
}

/** Without the file a prompt is as safe as it was before, so a full disk costs no turn. */
function save(file: string, kept: Kept[]): void {
  try {
    fs.mkdirSync(folder(), { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(folder())) {
      const old = path.join(folder(), name);
      if (Date.now() - fs.statSync(old).mtimeMs > KEPT_FOR_MS) {
        fs.rmSync(old, { force: true });
      }
    }
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(kept), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) {
    log.warn(`[first-prompt] a restart now would lose the prompt: ${file}: ${reason(err)}`);
  }
}

function remove(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    log.warn(`[first-prompt] could not remove ${file}: ${reason(err)}`);
  }
}

/** What was said, without what the gateway, a channel and the plugins put around it. */
const wordsOf = (text: string) => stripPromptEnvelope(barePrompt(text)) || text.trim();

/** Does `text` hold this prompt already: the same prompt sent again by the ledger, or quoted in its catch-up? */
function holds(text: string, prompt: string): boolean {
  const words = wordsOf(prompt);
  return words === "" || wordsOf(text) === words || `\n${text}\n`.includes(`\n${words}\n`);
}

/**
 * Keep the prompt of this run when it is the first of its conversation. A run that nobody takes up again after a restart
 * (a sub-agent, a one-shot) keeps nothing.
 */
export function keepFirstPrompt(run: {
  conversation: string | undefined;
  sessionKey: string | undefined;
  runId: string | undefined;
  messages: ReadonlyArray<{ role: string }>;
  text: string;
}): FirstPrompt {
  const { conversation, sessionKey, runId, text } = run;
  if (
    !conversation ||
    !sessionKey ||
    isSubagentSessionKey(sessionKey) ||
    isOneShotSessionKey(sessionKey) ||
    run.messages.some((m) => m.role === "assistant")
  ) {
    return { text, before: null, beforeGiven: () => {}, given: () => {} };
  }
  const file = fileOf(conversation);
  const missed = load(file).filter((kept) => !holds(text, kept.text));
  if (missed.length > 0) {
    log.info(
      `[first-prompt] ${sessionKey}: run ${runId ?? "?"} brings ${missed.length} prompt(s) that claude was not given before the restart`,
    );
  }
  const goOn = GO_ON.test(promptHead(barePrompt(text)));
  const own: Kept = { text, runId, startedAt: Date.now(), tab: sessionKey };
  if (!goOn) {
    save(file, [...missed, own]);
  }
  const said = goOn && missed.length > 0 ? missed : [...missed, own];
  let open = true;
  return {
    text: said.map((kept) => kept.text).join("\n\n"),
    before: missed.findLast((kept) => kept.runId) ?? null,
    beforeGiven: () => (goOn ? remove(file) : save(file, [own])),
    given: () => {
      if (!open) {
        return; // asked again with every line of the turn
      }
      open = false;
      remove(file);
    },
  };
}

/** A prompt that joins a run whose first prompt claude was not given yet. */
export function keepSteeredPrompt(conversation: string, text: string): void {
  const file = fileOf(conversation);
  const kept = load(file);
  if (kept.length > 0) {
    save(file, [...kept, { text, startedAt: Date.now() }]);
  }
}

/** The user stopped this chat: what claude was not given before the restart is not brought along any more. */
export function dropFirstPrompts(tab: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(folder());
  } catch {
    return; // nothing was ever kept
  }
  for (const file of names.map((name) => path.join(folder(), name))) {
    if (load(file).some((kept) => kept.tab === tab)) {
      remove(file);
    }
  }
}
