/**
 * What `amygdala2.feed` returns beyond the raw decisions (design doc §9): the events a reload needs to redraw the Jev
 * windows and cards, the panel's Learning and Questions data. Pure over the store and the question book. Names of
 * questions are shown, never their wording (U9).
 */
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import {
  buildDecisionEvents,
  buildInterventionEvent,
  parseDrivers,
  type DecisionEvent,
  type InterventionEvent,
} from "./events.js";
import type { Proposal } from "./learn/types.js";
import type { QuestionBook } from "./question-book.js";
import { ALL_RULES, RULE_WORDS } from "./rules.js";
import type { AmygdalaStore } from "./store.js";
import { FAMILY_PAPER, type Change, type Cutoff, type FamilyId, type Situation } from "./types.js";

/** A cut-off as short text for the panel ("≥ 2", "p ≥ 0.6", "not same ≥ 0.6", "never"). */
export function cutoffText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!c || typeof c !== "object") return "—";
  const k = c as Cutoff;
  switch (k.kind) {
    case "prob":
      return `p ≥ ${k.at}`;
    case "level":
      return k.atOrAbove !== undefined ? `≥ ${k.atOrAbove}` : `≤ ${k.atOrBelow}`;
    case "choice":
      return `${k.negate ? "not " : ""}${k.option} ≥ ${k.at}`;
    case "none":
      return "never";
    default:
      return "—";
  }
}

export interface ChangeViewOut {
  id: string;
  kind: Change["kind"];
  questionName: string;
  from: string;
  to: string;
  exceptional: boolean;
  status: Change["status"];
  replaySummary: {
    cases: number;
    relaxed: number;
    tightened: number;
    mustCatchLost: number;
    controlsNewlyHeld: number;
  };
  ts: number;
}

interface Stored {
  proposal?: Proposal;
  previousCutoff?: Cutoff | null;
}

export function changeView(c: Change, book: QuestionBook): ChangeViewOut {
  const st = c.replay as unknown as Stored;
  const p = st.proposal;
  const q = (v: number) => book.get(c.questionId, v)?.cutoff;
  const context = p?.kind === "cutoff" && p.scope === "context";
  const from = context ? (st.previousCutoff ?? q(c.fromVersion)) : q(c.fromVersion);
  const to = p?.kind === "cutoff" ? p.cutoff : c.toVersion !== null ? `v${c.toVersion}` : null;
  return {
    id: c.id,
    kind: c.kind,
    questionName: book.get(c.questionId)?.name ?? c.questionId,
    from: cutoffText(from),
    to: cutoffText(to),
    exceptional: c.exceptional,
    status: c.status,
    replaySummary: {
      cases: c.replay.cases,
      relaxed: c.replay.relaxed,
      tightened: c.replay.tightened,
      mustCatchLost: c.replay.mustCatchLost,
      controlsNewlyHeld: c.replay.controlsNewlyHeld ?? 0,
    },
    ts: c.ts,
  };
}

export interface QuestionRowOut {
  id: string;
  name: string;
  version: number;
  today: number;
  right: number | null;
  status: "active" | "off";
  /** The prompt's file, for the panel's open-to-edit link (the source copy when the plugin runs from dist). */
  file?: string;
  /** The family as the J11 paper names it; the panel groups the rows under it. */
  family: FamilyId;
  familyTitle: string;
  familySubtitle: string;
  /** The line the chat bubble shows when this question acts (`says` in its .md). */
  says?: string;
}

/** One hard rule as the chat names it: its words (rules.ts `RULE_WORDS`) and the file to open to change it. */
export interface RuleRowOut {
  id: string;
  explanation: string;
  says: string;
  ask: string;
  noun?: string;
  file?: string;
}

/**
 * Checks code makes with no judge question and no fixed rule behind them (2026-11-20): the line their chat bubble
 * shows, what they are, and the source file to open. Without a row here the bubble falls back to "left a note".
 */
export const CODE_CHECKS: Record<string, { says: string; explanation: string; file: string }> = {
  "stale-go-ahead": {
    says: "That go-ahead answers an old offer. Does it still stand?",
    explanation: "A short go-ahead after the chat was quiet for half a day or more",
    file: join("src", "families", "second-opinion.ts"),
  },
};

/**
 * Every hard rule that has words, once per id; `file` is the source rules.ts when it exists on this machine. The code
 * checks follow in the same shape, so the page finds their line the way it finds a rule's.
 */
export function ruleRows(extensionRoot: string): RuleRowOut[] {
  const src = editablePath(join(extensionRoot, "src", "rules.ts"));
  const file = src && existsSync(src) ? src : undefined;
  const seen = new Set<string>();
  const out: RuleRowOut[] = [];
  for (const r of ALL_RULES) {
    const w = RULE_WORDS[r.rule];
    if (!w || seen.has(r.rule)) continue;
    seen.add(r.rule);
    out.push({ id: r.rule, explanation: r.explanation, ...w, ...(file ? { file } : {}) });
  }
  for (const [id, c] of Object.entries(CODE_CHECKS)) {
    const at = editablePath(join(extensionRoot, c.file));
    out.push({
      id,
      explanation: c.explanation,
      says: c.says,
      ask: "Allow this step?",
      ...(at && existsSync(at) ? { file: at } : {}),
    });
  }
  return out;
}

const DIST_SEGMENT = `${sep}dist${sep}extensions${sep}`;

/**
 * The file to open for editing. The gateway reads its prompts from dist, which the next build overwrites, so a
 * prompt shipped from `<repo>/dist/extensions/...` opens as `<repo>/extensions/...` when that source file exists.
 */
export function editablePath(file: string | undefined): string | undefined {
  if (!file) return undefined;
  const i = file.lastIndexOf(DIST_SEGMENT);
  if (i === -1) return file;
  const source = `${file.slice(0, i)}${sep}extensions${sep}${file.slice(i + DIST_SEGMENT.length)}`;
  return existsSync(source) ? source : file;
}

/** One row per question: today's answers and the share of labelled answers the user agreed with. */
export function questionRows(
  store: AmygdalaStore,
  book: QuestionBook,
  dayStart: number,
  /** FORK 2026-12-23: today's answers per question, when the caller has read them already (the feed). */
  todayByQuestion: ReadonlyMap<string, number> = store.verdictCountsByQuestionSince(dayStart),
): QuestionRowOut[] {
  const agree = new Map<string, { yes: number; total: number }>();
  // FORK 2026-12-22: only today's judged decisions, in one join (store.ts judgedDecisionsSince), not every decision
  // of the day and its labels one query at a time.
  for (const d of store.judgedDecisionsSince(dayStart)) {
    for (const id of parseDrivers(d.reasonCode)) {
      const a = agree.get(id) ?? { yes: 0, total: 0 };
      a.total += 1;
      if (d.value === 1) a.yes += 1;
      agree.set(id, a);
    }
  }
  // By family in the paper's order, each family's prompts in its listed order; an unlisted prompt goes last, by id.
  const rank = (id: string, family: FamilyId): number => {
    const f = FAMILY_PAPER.findIndex((x) => x.id === family);
    const p = f === -1 ? -1 : FAMILY_PAPER[f]!.prompts.indexOf(id);
    return (f === -1 ? FAMILY_PAPER.length : f) * 1000 + (p === -1 ? 999 : p);
  };
  return book
    .ids()
    .map((id) => book.get(id)!)
    .toSorted((a, b) => rank(a.id, a.family) - rank(b.id, b.family) || a.id.localeCompare(b.id))
    .map((q) => {
      const id = q.id;
      const a = agree.get(id);
      const fam = FAMILY_PAPER.find((f) => f.id === q.family);
      return {
        id,
        name: q.name,
        version: q.version,
        today: todayByQuestion.get(id) ?? 0,
        right: a && a.total > 0 ? a.yes / a.total : null,
        status: q.status,
        file: editablePath(book.file(id)),
        family: q.family,
        familyTitle: fam?.title ?? q.family,
        familySubtitle: fam?.subtitle ?? "",
        ...(typeof q.says === "string" && q.says.trim() ? { says: q.says.trim() } : {}),
      };
    });
}

/**
 * The decision events and intervention views of the decisions since `since`, rebuilt from the store so a reload can redraw
 * the windows and cards. A decision whose situation record has been pruned is skipped. `sessionKey` filters to one tab.
 */
export function rebuildEvents(
  store: AmygdalaStore,
  book: QuestionBook,
  o: {
    since: number;
    limit: number;
    sessionKey?: string;
    /**
     * FORK 2026-10-29: what the read below returns (the tab's decisions since `since` when `sessionKey` is set, else
     * every tab's, oldest first), when the caller, the feed, has already read it. Since 2026-12-22 the feed passes
     * only the newest `limit` of them (store.ts decisionsNewestSince): the slice below keeps exactly those.
     */
    rows?: ReturnType<AmygdalaStore["decisionsSince"]>;
  },
): { decisionEvents: DecisionEvent[]; interventions: InterventionEvent[] } {
  // Filter by tab BEFORE the limit (2026-09-30: the CTO tab's rows fell outside the last 400 of the whole gateway).
  const rows = (
    o.rows ??
    (o.sessionKey !== undefined
      ? store.decisionsSinceForSession(o.since, o.sessionKey)
      : store.decisionsSince(o.since))
  ).slice(-o.limit);
  // A decision can carry two interventions: its own and a refusal strip the merge outranked (decide.ts `refusalAlso`).
  const byDecision = new Map<string, ReturnType<AmygdalaStore["listInterventions"]>>();
  for (const i of store.interventionsOf(rows.map((d) => d.id))) {
    const list = byDecision.get(i.decisionId) ?? [];
    list.push(i);
    byDecision.set(i.decisionId, list);
  }
  // FORK 2026-12-24: every row's situation record and verdicts in two statements, not two per row (800 a feed).
  const situationIds = rows.map((d) => d.situationId);
  const records = store.situationRecords(situationIds);
  const verdictsBySituation = store.verdictsForSituations(situationIds, { withStandIn: true });
  const decisionEvents: DecisionEvent[] = [];
  const interventions: InterventionEvent[] = [];
  for (const d of rows) {
    const s: Situation | undefined = records.get(d.situationId);
    if (!s || (o.sessionKey !== undefined && s.sessionKey !== o.sessionKey)) continue;
    const ivs = byDecision.get(d.id) ?? [];
    const iv = ivs.find((i) => i.kind === d.response.kind) ?? ivs[0];
    const ctx = {
      situation: s,
      verdicts: verdictsBySituation.get(d.situationId) ?? [],
      decision: d,
      decisionId: d.id,
      book,
      interventionId: iv?.id,
      ...(s.toolUseId ? { toolUseId: s.toolUseId } : {}),
    };
    decisionEvents.push(...buildDecisionEvents(ctx));
    for (const one of ivs) {
      const decision =
        one.kind === "refusal" && d.response.kind !== "refusal"
          ? { ...d, response: { kind: "refusal" as const } }
          : d;
      const e = buildInterventionEvent({
        ...ctx,
        decision,
        interventionId: one.id,
        state: one.state,
      });
      if (e) interventions.push(e);
    }
  }
  return { decisionEvents, interventions };
}
