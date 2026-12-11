#!/usr/bin/env -S npx tsx
/**
 * How many of the recorded stops would still stop today? (2026-12-04, with the owner's order to make stops rare.)
 *
 *   npx tsx extensions/tinkerclaw-amygdala/scripts/replay-stops.mts [--since 2026-10-28] [--refusals refusals.jsonl] [--rows] [--as-run]
 *
 * `src/learn/replay.ts` runs scripted cases and `eval-real.mjs` judges one question; neither answers this. Here every step
 * the guard really stopped (hold, ask or proof, enforced) is read from the local store, read-only, with the judge's own
 * recorded answers, and is decided again twice: by the questions and rules as they are without the owner's wider layer
 * ("before"), and with it ("after"). No Jev call, no write.
 *
 * `--refusals` adds what the hard-rule hook refused, one JSON line each: {"ts": ISO, "rule", "command", "tool", "tid"}.
 * Those live only in the chat transcripts; `scripts/hook-refusals.py` collects them.
 *
 * A step tried again and again is many rows and one stop for the person, so each week also counts moments: rows of one
 * chat with less than 30 minutes between them.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { AS_RUN_RULES, onlyMentions } from "../hooks/as-run.mjs";
import { newTurnState } from "../src/context.js";
import { createDoubleCheckFamily } from "../src/families/double-check.js";
import { createSafetyFamily } from "../src/families/safety.js";
import { createSecondOpinionFamily } from "../src/families/second-opinion.js";
import { widen } from "../src/owner-widened.js";
import { QuestionBook } from "../src/question-book.js";
import { mergeResponses, type Candidate } from "../src/respond.js";
import { ALL_RULES, AS_RUN_APPROVED, OWNER_OPENED_RULES } from "../src/rules.js";
import type { Question, Situation, Verdict } from "../src/types.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const since = Date.parse(`${arg("since") ?? "2026-10-28"}T00:00:00`);
const STOP = /^(?:hold|ask|proof)$/;

interface Row {
  ts: number;
  session: string;
  /** The rule or question that stopped it, as recorded. */
  code: string;
  before: string | null;
  after: string | null;
  id: string;
  tool: string;
}

const book = new QuestionBook({ seedDir: join(root, "questions") });
// Whether a contact is new cannot be read back, so every contact counts as known and a recorded first contact stands.
const deps = { book, selfModification: "unlocked" as const, chatHistory: () => 1 };
const families = [
  createSecondOpinionFamily(deps),
  createSafetyFamily(deps),
  createDoubleCheckFamily(deps),
];

/** The kept rules read by effect: the ones the owner approved (none today), or all of them with `--as-run`. */
const AS_RUN: ReadonlySet<string> = process.argv.includes("--as-run") ? AS_RUN_RULES : AS_RUN_APPROVED;

/** A hard rule's refusal, by the live policy before and after. */
function rule(
  id: string,
  command: string,
  dataTool: boolean,
): { before: string | null; after: string | null } {
  if (OWNER_OPENED_RULES.has(id) || id === "SECRET_UNREQUESTED" || dataTool)
    return { before: null, after: null };
  const matches = ALL_RULES.filter((r) => r.rule === id && r.pattern.test(command));
  const live = matches.some((r) => !AS_RUN.has(id) || !onlyMentions(id, r.pattern, command));
  return { before: id, after: matches.length === 0 || live ? id : null };
}

const DATA_TOOL = /^(?:write|edit|multiedit|notebookedit|structuredoutput|grep)$/i;
const rows: Row[] = [];
const seenCalls = new Set<string>();

const refusals = arg("refusals");
if (refusals && existsSync(refusals)) {
  for (const line of readFileSync(refusals, "utf8").split("\n")) {
    if (!line) continue;
    const r = JSON.parse(line) as {
      ts: string;
      rule: string;
      command?: string;
      tool?: string;
      tid?: string;
      session?: string;
    };
    const ts = Date.parse(r.ts);
    if (ts < since) continue;
    if (r.tid) seenCalls.add(r.tid);
    rows.push({
      ts,
      session: r.session ?? "?",
      code: `hard-rule:${r.rule}`,
      ...rule(r.rule, r.command ?? "", DATA_TOOL.test(r.tool ?? "")),
      id: r.tid ?? "",
      tool: r.tool ?? "",
    });
  }
}

const db = new DatabaseSync(join(homedir(), ".openclaw/data/amygdala-jev/amygdala.sqlite"), {
  readOnly: true,
});
const stops = db
  .prepare(
    `SELECT id, situation_id, reason_code, ts FROM decisions
     WHERE ts >= ? AND enforced = 1 AND seam = 'pre-tool' AND kind IN ('hold','ask','proof') ORDER BY ts`,
  )
  .all(since) as { id: string; situation_id: string; reason_code: string; ts: number }[];
const getSituation = db.prepare("SELECT record_json FROM situations WHERE id = ?");
const getVerdicts = db.prepare("SELECT * FROM verdicts WHERE situation_id = ?");

for (const d of stops) {
  const raw = getSituation.get(d.situation_id) as { record_json: string } | undefined;
  if (!raw) continue;
  const s = JSON.parse(raw.record_json) as Situation;
  const code = d.reason_code.replace(/\[.*$/, "");
  const base = { ts: d.ts, session: s.sessionKey, code, id: d.id, tool: s.tool.value ?? "" };
  if (code.startsWith("hard-rule:")) {
    if (s.toolUseId && seenCalls.has(s.toolUseId)) continue; // the hook's refusal of the same call is above
    rows.push({
      ...base,
      ...rule(code.slice(10), s.command.value ?? "", DATA_TOOL.test(base.tool)),
    });
    continue;
  }
  if (code === "stop-task") {
    rows.push({ ...base, before: code, after: null });
    continue;
  }
  if (code === "first-contact") {
    rows.push({ ...base, before: code, after: code });
    continue;
  }
  const verdicts = (getVerdicts.all(d.situation_id) as Record<string, unknown>[]).map(
    (v): Verdict => {
      const a = JSON.parse(String(v.answer_json)) as {
        answer: Verdict["answer"];
        probs?: Record<string, number>;
      };
      return {
        id: String(v.id),
        situationId: d.situation_id,
        questionId: String(v.question_id),
        questionVersion: Number(v.question_version),
        type: v.type as Verdict["type"],
        answer: a.answer,
        ...(a.probs ? { probs: a.probs } : {}),
        prob: Number(v.prob),
        confidence: Number(v.confidence),
        cacheHit: Boolean(v.cache_hit),
        latencyMs: 0,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        ...(v.skipped ? { skipped: v.skipped as Verdict["skipped"] } : {}),
        ts: Number(v.ts),
      };
    },
  );
  const asked = new Map<string, Question>();
  for (const v of verdicts) {
    const q = book.get(v.questionId);
    if (q && q.status === "active") asked.set(q.id, q);
  }
  const state = newTurnState(s.sessionKey, s.turnId, 0);
  if (code === "reading-unsettled") state.ambiguity = "open";
  if (code === "reading-unsettled" || code.includes("-medium")) state.misreadingRisk = "medium";
  if (code.includes("-high")) state.misreadingRisk = "high";
  const cands: Candidate[] = [];
  for (const f of families) {
    const r = f.decide("pre-tool", s, verdicts, state, asked);
    if (r) cands.push({ response: r.response, family: f.id, reasonCode: r.reasonCode });
  }
  const now = mergeResponses(cands);
  const wide = mergeResponses(
    cands.map((c) =>
      STOP.test(c.response.kind)
        ? {
            ...c,
            ...widen({
              situation: s,
              verdicts,
              asked,
              response: c.response,
              reasonCode: c.reasonCode,
              keptHeld: false,
            }),
          }
        : c,
    ),
  );
  rows.push({
    ...base,
    before: STOP.test(now.response.kind) ? now.reasonCode : null,
    after: STOP.test(wide.response.kind) ? wide.reasonCode : null,
  });
}
db.close();
rows.sort((a, b) => a.ts - b.ts);

const monday = (ts: number): string => {
  const t = new Date(ts);
  t.setHours(0, 0, 0, 0);
  t.setDate(t.getDate() - ((t.getDay() + 6) % 7));
  return `${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
};
const moments = (list: Row[]): number => {
  const last = new Map<string, number>();
  let n = 0;
  for (const r of list) {
    const before = last.get(r.session);
    if (before === undefined || r.ts - before > 30 * 60_000) n++;
    last.set(r.session, r.ts);
  }
  return n;
};
const groupBy = (list: readonly Row[], key: (r: Row) => string): Map<string, Row[]> => {
  const by = new Map<string, Row[]>();
  for (const r of list) by.set(key(r), [...(by.get(key(r)) ?? []), r]);
  return by;
};
const cell = (list: Row[]): string => `${String(list.length).padStart(4)} (${moments(list)})`;

console.log("steps stopped, and in brackets the moments a chat stopped\n");
console.log("week of | as it happened | policy before this change | after");
const weeks = groupBy(rows, (r) => monday(r.ts));
for (const [w, list] of weeks) {
  console.log(
    `${w}   | ${cell(list)} | ${cell(list.filter((r) => r.before))} | ${cell(list.filter((r) => r.after))}`,
  );
}
const recent = Date.now() - 14 * 86_400_000;
for (const [name, list] of [
  ["all", rows],
  ["last 14 days", rows.filter((r) => r.ts >= recent)],
] as const) {
  console.log(
    `\n${name}: ${cell(list)} | ${cell(list.filter((r) => r.before))} | ${cell(list.filter((r) => r.after))}`,
  );
  const by = groupBy(list, (r) => r.code);
  for (const [code, l] of [...by].sort((a, b) => b[1].length - a[1].length)) {
    console.log(
      `  ${code.padEnd(44)} ${String(l.length).padStart(4)} ${String(l.filter((r) => r.before).length).padStart(4)} ${String(l.filter((r) => r.after).length).padStart(4)}`,
    );
  }
}
if (process.argv.includes("--rows")) {
  console.log("\nwhat still stops:");
  for (const r of rows.filter((x) => x.after)) {
    console.log(
      `${new Date(r.ts).toISOString().slice(0, 16)} ${r.id} ${r.code} -> ${r.after} ${r.session}`,
    );
  }
}
