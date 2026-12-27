// Translate English documents on demand. A language and a content hash identify one saved copy.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { PAGE_LANGUAGES, type ChatSendUiLang } from "./chat-ui-lang.js";

/** Bump when the translation brief changes, so old copies are made again. */
export const TRANSLATOR_VERSION = 1;
/** A longer document is left in English: one worker answer could not carry it whole. */
export const MAX_TRANSLATE_CHARS = 120_000;
const RUN_TIMEOUT_S = 900;
/** A failed copy is not tried again before this. */
const RETRY_AFTER_MS = 10 * 60_000;

export type DocTranslationStatus = "ready" | "pending" | "original" | "failed";

export function translationDir(
  env: NodeJS.ProcessEnv = process.env,
  lang: ChatSendUiLang = "es",
): string {
  return path.join(resolveStateDir(env), "i18n", lang);
}

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function translatedPathFor(sha: string, dir = translationDir()): string {
  return path.join(dir, `${sha}-v${TRANSLATOR_VERSION}.md`);
}

/** Existing callers use this for the original Spanish cache. */
export const spanishPathFor = translatedPathFor;

const EN_WORDS = new Set(
  "the and of to is in that it for you with this are be on as not or by can your from have when an will".split(
    " ",
  ),
);
const ES_WORDS = new Set(
  "el la los las de que y en un una es por para con no del se lo al su como más pero sus le ya o este".split(
    " ",
  ),
);

/** Whether a document reads as English: its prose, without code, has many more English small words than Spanish. */
export function looksEnglish(text: string): boolean {
  const prose = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .slice(0, 20_000)
    .toLowerCase();
  let en = 0;
  let es = 0;
  for (const word of prose.match(/[a-záéíóúñü]+/g) ?? []) {
    if (EN_WORDS.has(word)) en++;
    if (ES_WORDS.has(word)) es++;
  }
  return en >= 8 && en > es * 2;
}

/** The brief for the worker: the document travels inside it, so the worker needs no tool at all. */
export function translationTask(name: string, text: string, lang: ChatSendUiLang = "es"): string {
  const target = lang === "es" ? "Spanish of Spain" : PAGE_LANGUAGES[lang];
  return [
    `Translate the document below, "${name}", from English into ${target}.`,
    "Answer with the translated document ONLY: no preface, no comment, no closing note, not wrapped in a code block.",
    "Rules:",
    `- Use natural, plain ${target} as a technical writer would.${lang === "es" ? " Use the tú form." : ""}`,
    "- Keep the Markdown structure exactly: headings, lists, tables, links, front matter keys, blank lines.",
    "- Leave unchanged: code blocks and inline code, commands, file paths, URLs, keys, flags, identifiers, product and",
    "  model names (Tinker, TinkerClaw, OpenClaw, Claude, GPT…). Translate front matter VALUES that are prose only.",
    "- Translate everything else, including comments that are prose. Do not summarise, shorten or add anything.",
    "",
    "----- DOCUMENT -----",
    text,
  ].join("\n");
}

/** The worker's answer as the translated document, or why it is not one. */
export function checkTranslation(
  original: string,
  answer: string,
  lang: ChatSendUiLang = "es",
): { text: string } | { error: string } {
  let text = answer.trim();
  // A whole answer fenced as one block: take what is inside.
  const fenced = /^```(?:markdown|md)?\n([\s\S]*)\n```$/.exec(text);
  if (fenced && !/^```(?:markdown|md)?\s*$/m.test(original.split("\n")[0] ?? "")) {
    text = fenced[1].trim();
  }
  if (!text) return { error: "empty answer" };
  const ratio = text.length / Math.max(1, original.trim().length);
  if (ratio < (lang === "zh-CN" ? 0.18 : 0.6) || ratio > 2.2)
    return { error: `length ${ratio.toFixed(2)}× the original` };
  const fences = (s: string) => (s.match(/^\s*```/gm) ?? []).length;
  if (fences(text) !== fences(original)) {
    return { error: `code fences ${fences(text)} vs ${fences(original)} in the original` };
  }
  return { text: `${text}\n` };
}

/** How a copy gets made: hands the brief to a worker, answers with its final text. */
export type RunTranslator = (task: string, label: string) => Promise<string>;

/** The real worker: one headless subagent (as the overseer starts its own), its final answer read from its history. */
export const runTranslatorWorker: RunTranslator = async (task, label) => {
  const { callGateway } = await import("./call.js");
  const spawn = await callGateway<{
    ok?: boolean;
    childSessionKey?: string;
    runId?: string;
    note?: string;
  }>({
    method: "fork.subagents.spawn",
    params: {
      task,
      label,
      thinking: "low",
      runTimeoutSeconds: RUN_TIMEOUT_S,
      expectsCompletionMessage: false,
      // The agent call this spawn forwards to refuses `maxToolCalls` ("unexpected property", 2026-12-23), and every
      // copy failed on it; read-only tools are the limit that matters here.
      allowTools: ["read"],
    },
    timeoutMs: 60_000,
  });
  if (!spawn?.ok || !spawn.childSessionKey || !spawn.runId) {
    throw new Error(`translator did not start: ${spawn?.note ?? "no run"}`);
  }
  const wait = await callGateway<{ status?: string; error?: string }>({
    method: "agent.wait",
    params: { runId: spawn.runId, timeoutMs: RUN_TIMEOUT_S * 1000 },
    timeoutMs: RUN_TIMEOUT_S * 1000 + 10_000,
  });
  if (wait?.status !== "ok")
    throw new Error(`translator ${wait?.status ?? "?"}: ${wait?.error ?? ""}`);
  const deadline = Date.now() + 15_000;
  for (;;) {
    const hist = await callGateway<{ messages?: Array<{ role?: string; content?: unknown }> }>({
      method: "chat.history",
      params: { sessionKey: spawn.childSessionKey, limit: 20 },
      timeoutMs: 15_000,
    });
    const last = (hist?.messages ?? []).findLast((m) => m.role === "assistant");
    const c = last?.content;
    const text =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c
              .map((b) =>
                typeof (b as { text?: unknown })?.text === "string"
                  ? (b as { text: string }).text
                  : "",
              )
              .join("")
          : "";
    if (text.trim()) return text;
    if (Date.now() >= deadline) throw new Error("translator gave no answer");
    await new Promise((r) => setTimeout(r, 500));
  }
};

const running = new Map<string, Promise<void>>();
const failures = new Map<string, { error: string; at: number }>();

export type DocTranslation = {
  status: DocTranslationStatus;
  sha?: string;
  translatedPath?: string;
  /** Compatibility with earlier Spanish clients. */
  spanishPath?: string;
  error?: string;
};

/**
 * The translated copy of one readable file: ready (its path), pending (being made, started here if it was not), original
 * (nothing to translate) or failed (left English; tried again after a while). Never writes the original.
 */
export function docTranslation(
  absPath: string,
  opts: {
    lang?: ChatSendUiLang;
    start?: boolean;
    dir?: string;
    run?: RunTranslator;
    now?: () => number;
  } = {},
): DocTranslation {
  const lang = opts.lang ?? "es";
  const dir = opts.dir
    ? lang === "es"
      ? opts.dir
      : path.join(opts.dir, lang)
    : translationDir(process.env, lang);
  const now = opts.now ?? Date.now;
  if (!/\.(?:md|markdown|txt)$/i.test(absPath)) return { status: "original" };
  const bytes = fs.readFileSync(absPath);
  const text = bytes.toString("utf8");
  const sha = sha256(bytes);
  const translatedPath = translatedPathFor(sha, dir);
  if (fs.existsSync(translatedPath))
    return {
      status: "ready",
      sha,
      translatedPath,
      ...(lang === "es" ? { spanishPath: translatedPath } : {}),
    };
  if (!looksEnglish(text)) return { status: "original", sha };
  if (text.length > MAX_TRANSLATE_CHARS) {
    return { status: "failed", sha, error: `too long to translate (${text.length} characters)` };
  }
  if (running.has(translatedPath)) return { status: "pending", sha };
  const failed = failures.get(translatedPath);
  if (failed && now() - failed.at < RETRY_AFTER_MS)
    return { status: "failed", sha, error: failed.error };
  if (opts.start === false) return { status: "pending", sha };
  const run = opts.run ?? runTranslatorWorker;
  const job = (async () => {
    try {
      const answer = await run(
        translationTask(path.basename(absPath), text, lang),
        `doc-${lang} ${path.basename(absPath)}`,
      );
      const checked = checkTranslation(text, answer, lang);
      if ("error" in checked) throw new Error(checked.error);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${translatedPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, checked.text, "utf8");
      fs.renameSync(tmp, translatedPath);
      fs.writeFileSync(
        translatedPath.replace(/\.md$/, ".json"),
        `${JSON.stringify({ source: absPath, lang, sha256: sha, version: TRANSLATOR_VERSION, at: new Date(now()).toISOString() }, null, 1)}\n`,
      );
      failures.delete(translatedPath);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[doc-translate] ${absPath}: the ${lang} copy was not made`, err);
      failures.set(translatedPath, { error, at: now() });
    } finally {
      running.delete(translatedPath);
    }
  })();
  running.set(translatedPath, job);
  return { status: "pending", sha };
}

/** Test seam: wait for every copy being made. */
export async function __settleDocTranslationsForTest(): Promise<void> {
  await Promise.all([...running.values()]);
  failures.clear();
}
