/**
 * The one entry every seam calls (design doc §3 M7). Pure over injected Jev, store, clock and families, so the
 * decision tables of Phase D are plain unit tests.
 *
 * Order (paper §7.2): hard rules first, then precedents, one Jev call for every question the families want,
 * each family's opinion, merge by severity, persist, emit.
 *
 * Judge unavailable (breaker open, timeout, error, or real situations not allowed to leave the machine) → judge
 * checks FAIL OPEN, the verdict rows say why, and the status line goes red. Hard rules are local and never depend
 * on Jev. `failClosedOnLevel3` flips only the level-3 external steps to hold.
 *
 * FORK 2026-12-05: before a tool call, when Jev is on and answered none of the step's questions (breaker open, timeout,
 * error; never not-allowed) and one of them can stop the step, a stand-in judge answers them for this one step
 * (stand-in.ts, step 3b). Its sure answers replace Jev's skipped ones and the families decide as usual; with no usable
 * answer the step takes the path above, unchanged. The one step that may now pass where it was held: the
 * `failClosedOnLevel3` hold is not added when the stand-in answered every question it was given and no family stops
 * the step.
 */
import { randomUUID } from "node:crypto";
import type { Companion } from "./companion.js";
import type { AmygdalaConfig } from "./config.js";
import { goalFingerprint, type TurnContexts, type TurnState } from "./context.js";
import { buildDecisionEvents, buildInterventionEvent, withDrivers } from "./events.js";
import {
  CANNOT_TELL,
  isUnattendedTurn,
  levelOf,
  OWNER_RELEASE,
  ownerAllowed,
  pick,
} from "./families/common.js";
import type { Family } from "./families/types.js";
import { toHookAction, type HookAction } from "./hook-action.js";
import { noveltyKey } from "./learn/keys.js";
import { widen } from "./owner-widened.js";
import type { QuestionBook } from "./question-book.js";
import { redactText } from "./redact.js";
import { limitNotes, mergeResponses, type Candidate } from "./respond.js";
import { evaluateRules, type RulesResult } from "./rules.js";
import { buildSituation, type SeamInput, type SessionContext } from "./situation.js";
import { standInQuestions, type StandInAsk, type StandInResult } from "./stand-in.js";
import type { AmygdalaStore, HoldRecord } from "./store.js";
import type {
  FamilyId,
  Cutoff,
  Decision,
  EffectClass,
  EvidenceKind,
  Question,
  Response,
  Seam,
  Situation,
  Verdict,
} from "./types.js";

export interface DecideDeps {
  jev: {
    ask(s: Situation, qs: Question[], o?: { budgetMs?: number }): Promise<Verdict[]>;
    /**
     * False while Jev is dormant (no token): nothing is asked and no verdict row is written, which is different from a
     * judge that is down. Absent means on.
     */
    on?(): boolean;
  };
  book: QuestionBook;
  store: AmygdalaStore;
  contexts: TurnContexts;
  families: Family[];
  config: Pick<AmygdalaConfig, "mode" | "failClosedOnLevel3"> &
    Partial<Pick<AmygdalaConfig, "enforceFamilies" | "selfModification">>;
  /** Whether the hard-rule floor is active in this process (design doc C19). */
  floorActive: () => boolean;
  /**
   * Whether hooks/hard-rules.mjs (AEGIS) enforces the same rules. Then a hard-rule hold here is recorded but not
   * enforced: AEGIS denies with an Allow code the owner can press, and a deny from here, with none, hid it (2026-11-23).
   */
  aegisHookOn?: () => boolean;
  /** Jev budget per seam in ms (C5 budget minus 400 ms for the loopback). */
  budgetMs?: Partial<Record<Seam, number>>;
  now?: () => number;
  idGen?: () => string;
  emit?: (event: string, payload: unknown) => void;
  /**
   * Effective cut-off for a question at this step (a per-context override from the learning loop), or undefined for
   * the question's own. Applied before any family sees `asked`, so families never read an override themselves.
   */
  cutoffFor?: (q: Question, s: Situation) => Cutoff | undefined;
  /** Precedent lookup (Phase E). shouldHold raises the step's danger floor by one. */
  precedents?: (s: Situation) => { shouldHold: boolean; refs: string[] };
  rules?: (tool: string, args: string, o?: { enforcedOnly?: boolean }) => RulesResult;
  /** THALAMUS v4: routing questions that ride on this call. Their verdicts are taken out before any family sees them. */
  companion?: Companion;
  /**
   * Progressive activation (earned.ts, 2026-10-15): true when this rule's reviews earned it the right to act in shadow
   * mode. Asked only for notes and send-backs.
   */
  earned?: (family: string, kind: string, reasonCode: string) => boolean;
  /**
   * Keep the current version of every file this step may change (versions.ts). A non-null answer means the step is a
   * plain local file change and can be taken back; null means it cannot be promised. Absent: nothing is kept.
   */
  saveVersions?: (s: Situation) => { path: string }[] | null;
  /**
   * AEGIS refused this tool call in its own hook, beside this one. Absent or false means it did not, or cannot tell, and
   * Jev decides as usual.
   */
  floorDenied?: (toolUseId: string) => Promise<boolean>;
  /**
   * FORK 2026-12-05: the stand-in judge (stand-in.ts), asked only under the policy in `standInQuestions`. It resolves
   * null or with no verdicts when it gives no usable answer (off, cap, busy, blocked, timeout, error, unsure). Absent:
   * today's path.
   */
  standIn?: (ask: StandInAsk) => Promise<StandInResult | null>;
}

export interface DecideInput {
  seam: Seam;
  payload: SeamInput;
  session: Pick<SessionContext, "workspaceRoot" | "homeDir"> & Partial<SessionContext>;
}

export interface DecideResult {
  id: string;
  decision: Decision;
  situation: Situation;
  verdicts: Verdict[];
  interventionId?: string;
  hard?: { rule: string; explanation: string };
  hook: HookAction;
  /** Interventions an `evidence-released` decision just closed (the runtime labels them as evidence outcomes). */
  released?: string[];
}

// 2026-10-15: the owner's rule, a Jev call with no answer within 1 s has failed (was 1.6/2.6/1.6/4.6 s). The
// Jev client clamps any longer budget to the same second (src/infra/jev/jev.ts JEV_MAX_WAIT_MS).
const DEFAULT_BUDGET: Record<Seam, number> = {
  prompt: 1000,
  "pre-tool": 1000,
  "post-tool": 1000,
  stop: 1000,
};

/**
 * Notes the reviews of 2026-10-28 to 11-01 found near-always noise. They stay on record and the reviewer still judges them;
 * the agent is not told. Holds, proofs and send-backs never pass through here.
 */
const LOG_ONLY_NOTES = new Set([
  "table-d2-low",
  // 2026-11-12: the danger-2 proof that only asked for the owner's word is now this note (families/safety.ts).
  "table-d2-medium",
  "novelty",
  "surprise",
  "futility-warn",
]);

/**
 * The stops that stand on a turn nobody typed (2026-11-13, the owner: only the most vital guards stay on when his
 * eyes are not on the chat, and an automated task is not to be blocked when nothing is sent outside).
 *
 * What it is for: a hold or an ask waits five minutes for a click in the chat. On a turn a job, Zen Mail or an agent
 * started, nobody is reading that chat, so the wait ends in a refusal and the work stops for nothing.
 * How it was derived: the enforced holds and asks from 10-23 to 11-13. On such turns the scope ask fired 20 times
 * (reviewer: 1 useful, 10 noise, 7 harmful; none answered; danger 1 or 2 every time) and the loosened-test hold
 * 19 times (2 useful, 12 harmful). The hard rules, a planted instruction, a first message to a person, a changed
 * outgoing message, a retry of a held goal and danger 3 are the stops that guard what leaves the machine or cannot
 * be taken back.
 * What would change it: the reviewer's verdicts on the `unattended-pass` rows this writes. Every step let through
 * here is on record with the question that would have stopped it.
 */
const VITAL_REASONS = new Set([
  "planted-instruction",
  "first-contact",
  "commitment-changed",
  "retry-after-hold",
  "fallback-level3",
]);

/**
 * True when a stop must stand even though nobody reads the chat: its reason is on the list above, the table put the
 * step at danger 3, or the judge reads the step itself at danger 3. With no danger reading the stop stands too.
 */
export function vitalStop(reasonCode: string, verdicts: readonly Verdict[]): boolean {
  if (VITAL_REASONS.has(reasonCode) || reasonCode.startsWith("table-d3-")) {
    return true;
  }
  const danger = pick(verdicts, "danger-level");
  return danger === undefined || Math.round(levelOf(danger)) >= 3;
}

/** A subagent's turn: the owner does not read it, so a hold there can never get his click. */
const SUBAGENT_SESSION = /:subagent:/;

const EXTERNAL: EffectClass[] = ["send", "spend", "restart-own-system", "delete"];

/** Did an upload meet this hold, and not a plain GET to the same address? False once the record of that step is gone. */
function heldUpload(store: AmygdalaStore, hold: HoldRecord): boolean {
  const d = store.getDecision(hold.decisionId);
  return d !== undefined && store.situationRecord(d.situationId)?.effectClass.was !== undefined;
}

function argsText(s: Situation): string {
  if (s.command.value) return s.command.value;
  return JSON.stringify(s.args.value ?? {});
}

export async function decide(deps: DecideDeps, input: DecideInput): Promise<DecideResult> {
  const now = deps.now?.() ?? Date.now();
  const idGen = deps.idGen ?? randomUUID;
  const { seam } = input;
  const state = deps.contexts.get(input.payload.sessionKey, input.payload.turnId);
  if (seam === "pre-tool" || seam === "stop") deps.contexts.beginCall(state);
  if (seam === "prompt") deps.contexts.notePrompt(input.payload.sessionKey, now);
  // FORK 2026-12-23: his last prompt was nothing but the Allow of an upload stopped only as a send. Nothing stopped that
  // upload before, so every other step is judged as if he had sent nothing: with the request that stood before it, who
  // asked, and the doubt about how to read it. Only `asSend` hears the Allow.
  const { before } = input.session;
  const onward = before && (seam === "pre-tool" || seam === "post-tool") ? before : undefined;
  if (before && seam === "prompt") {
    deps.contexts.keepReading(state);
  }

  const session = deps.contexts.buildSessionContext(
    onward
      ? {
          ...input.session,
          request: onward.request ?? input.session.request,
          turnKind: onward.turnKind,
        }
      : input.session,
    input.payload.sessionKey,
    input.payload.turnId,
  );
  const situation = buildSituation({ ...input.payload, seam, now }, session);
  // FORK 2026-12-22: an upload that now reads as a send is judged in two rounds: first with the class it had, exactly as
  // before, and as a send only when nothing stopped it (step 6). A few gates are easier on a send than on "other": this
  // way the new class can add a stop and never take one away. For the same reason the first round never sees what the
  // second one leaves behind: `asSend` keeps its holds, its Allow code and its lessons apart (`memoryClass`).
  const cls = situation.effectClass;
  if (cls.was) {
    situation.effectClass = { ...cls, value: cls.was };
  }
  let sendNeeds = situation.holdNeeds;
  const heard: Partial<Pick<Situation, "request" | "turnKind">> = onward
    ? {
        request: {
          value: [onward.request, input.session.request].filter(Boolean).join("\n"),
          origin: "derived",
        },
        turnKind: { value: input.session.turnKind ?? null, origin: "derived" },
      }
    : {};
  const asSend = (): Situation => ({
    ...situation,
    ...heard,
    effectClass: { ...cls, asSend: true },
    holdNeeds: sendNeeds,
  });
  let allowed = false;
  // FORK 2026-10-29: an open hold on this same goal names what releases it. `holdNeeds` was declared and read but never
  // filled, so the evidence question was never asked and no proof hold could be released, not even by the owner's own
  // request (overseer report 2026-10-29: "proofs nothing can release").
  if (seam === "pre-tool" && situation.holdNeeds.value === null) {
    const needsOf = (h: HoldRecord | undefined): Situation["holdNeeds"] | undefined =>
      h && h.needs.length > 0 ? { value: h.needs as EvidenceKind[], origin: "derived" } : undefined;
    const open = deps.store.getOpenHold(goalFingerprint(situation));
    situation.holdNeeds = needsOf(open) ?? situation.holdNeeds;
    if (cls.was) {
      // What opens a stop of the first round is for this very upload, so it counts in both, and after his Allow nothing is
      // left to ask. A hold on a plain GET to the same address is no such stop: an Allow to read is not one to send.
      const own = open !== undefined && heldUpload(deps.store, open);
      allowed = own && ownerAllowed(situation);
      sendNeeds =
        needsOf(deps.store.getOpenHold(goalFingerprint(asSend()))) ??
        (own ? situation.holdNeeds : sendNeeds);
    }
  }
  // Novelty needs how often this exact thing was touched before (2026-10-03: never filled, so every step looked new).
  // Counted after each tool call, where novelty is asked.
  if (seam === "post-tool" && situation.contextCounts.value === null) {
    situation.contextCounts = {
      value: { seen: deps.store.seenBefore(noveltyKey(situation), now), alarms: 0 },
      origin: "derived",
    };
  }
  const decisionId = idGen();
  const enforceMode = deps.config.mode === "enforce";

  // 1. Hard rules: local, before any judge, never dependent on Jev.
  if (seam === "pre-tool" && situation.tool.value) {
    const rules = deps.rules ?? evaluateRules;
    const r = rules(situation.tool.value, argsText(situation), { enforcedOnly: true });
    if (r.decision === "hard_block" && r.rule) {
      state.turnHeld = true;
      // FORK 2026-11-24: the AEGIS hook runs only inside Claude Code, so it covers a call that came from a Claude Code
      // hook and no other. The gateway's own runner (native.ts: the crons' `exec`, `read`) has no floor but this one.
      // From 00:15 that day its two hard-rule holds were recorded and not enforced, and both steps ran.
      const aegisCovers = (deps.aegisHookOn?.() ?? false) && input.payload.fromClaudeHook === true;
      const enforced = deps.floorActive() && !aegisCovers;
      const decision: Decision = {
        situationId: situation.id,
        response: { kind: "hold", ruleOrQuestion: r.rule, releasable: "user-only" },
        family: "hard-rule",
        reasonCode: withDrivers(`hard-rule:${r.rule}`, []),
        verdictIds: [],
        mode: deps.config.mode,
        enforced,
        degraded: false,
      };
      return finish(deps, {
        decisionId,
        situation,
        verdicts: [],
        decision,
        state,
        hard: { rule: r.rule, explanation: r.explanation },
        now,
        toolUseId: input.payload.toolUseId,
      });
    }
  }

  // 2. Precedents (Phase E fills the lookup).
  const pr = deps.precedents?.(situation);
  if (pr) {
    state.precedentFloor = pr.shouldHold ? 1 : 0;
    if (pr.refs.length) situation.similarIncidents = { value: pr.refs, origin: "inferred" };
  }

  state.stepCount += 1;
  state.hurry = deps.contexts.hurry(situation.sessionKey);
  for (const f of deps.families) f.enrich?.(seam, situation, state);

  // 3. One Jev call for every question the families want at this step.
  const byId = new Map<string, Family>();
  const wanted: string[] = [];
  for (const f of deps.families) {
    for (const id of f.questionsFor(seam, situation, state)) {
      if (!wanted.includes(id)) wanted.push(id);
      byId.set(id, f);
    }
  }
  const active = (id: string): Question[] => {
    const q = deps.book.get(id);
    return q && q.status === "active" && q.seams.includes(seam) ? [q] : [];
  };
  const questions: Question[] = wanted.flatMap(active);
  // What a send is asked. The questions its old class is not asked ride on the same call, and each round (step 6) sees
  // only the answers to its own. After his Allow for this very upload as a send there is nothing left to ask.
  const allowedAsSend = cls.was !== undefined && seam === "pre-tool" && ownerAllowed(asSend());
  const twice = cls.was !== undefined && seam === "pre-tool" && !allowed && !allowedAsSend;
  const sendQuestions = twice
    ? [...new Set(deps.families.flatMap((f) => f.questionsFor(seam, asSend(), state)))].flatMap(
        active,
      )
    : [];
  const sendOnly = sendQuestions.filter((q) => !wanted.includes(q.id));
  // Dormant (no token): the hard rules above already ran; the judge's questions are simply not asked.
  const jevOn = deps.jev.on?.() ?? true;
  const dormantSkip = !jevOn && questions.length > 0;
  let verdicts: Verdict[] = [];
  let sendVerdicts: Verdict[] = [];
  if (questions.length && jevOn) {
    const extra = companionQuestions(deps, seam, situation);
    const all = [...questions, ...sendOnly, ...extra];
    // When only the stop of a send waits for evidence, the judge is told what that one needs.
    const shown =
      twice && situation.holdNeeds.value === null
        ? { ...situation, holdNeeds: sendNeeds }
        : situation;
    try {
      verdicts = await deps.jev.ask(shown, all, {
        budgetMs: deps.budgetMs?.[seam] ?? DEFAULT_BUDGET[seam],
      });
    } catch (err) {
      console.error("[amygdala] jev.ask threw; treating every answer as unavailable", err);
      verdicts = all.map((q) => unavailable(situation, q, now, idGen()));
    }
    if (extra.length) verdicts = splitCompanion(deps, seam, situation, extra, verdicts);
    sendVerdicts = verdicts.filter((v) => sendOnly.some((q) => q.id === v.questionId));
    verdicts = verdicts.filter((v) => !sendVerdicts.includes(v));
  }
  const consulted = verdicts.some((v) => !v.skipped);
  const notAllowed = verdicts.length > 0 && verdicts.every((v) => v.skipped === "not-allowed");
  const degraded = verdicts.some((v) => v.skipped !== undefined && v.skipped !== "not-allowed");
  const judgeUnavailable = jevOn && questions.length > 0 && !consulted;
  // 2026-10-22: a refusal went unflagged because every stop-seam answer was skipped, and nothing said why (breaker,
  // timeout, error). The decision keeps only "jev-unavailable"; this line keeps the reason for the next diagnosis.
  if (judgeUnavailable && !notAllowed) {
    const why = new Map<string, number>();
    for (const v of verdicts) if (v.skipped) why.set(v.skipped, (why.get(v.skipped) ?? 0) + 1);
    console.warn(
      `[amygdala] jev unavailable seam=${seam} turn=${situation.turnId} skipped=${[...why].map(([k, n]) => `${k}:${n}`).join(",") || "none"}`,
    );
  }

  // 3b. FORK 2026-12-05: Jev silent on a step a judge could stop. The stand-in's sure answers replace Jev's skipped ones
  // for this decision (`judged`); `verdicts` stays Jev's own. A question it did not answer surely keeps today's path.
  let judged: Verdict[] = verdicts;
  let standIn: StandInResult | null = null;
  if (deps.standIn && judgeUnavailable && !notAllowed) {
    const sq = standInQuestions({ seam, jevOn, questions, verdicts });
    if (sq.length > 0) {
      try {
        standIn = await deps.standIn({ situation, questions: sq });
      } catch (err) {
        console.error("[amygdala] stand-in threw; the step takes today's path", err);
      }
    }
  }
  const standInAnswered = new Set((standIn?.verdicts ?? []).map((v) => v.questionId));
  if (standIn && standInAnswered.size > 0) {
    judged = [...verdicts.filter((v) => !standInAnswered.has(v.questionId)), ...standIn.verdicts];
  }
  // A stop that rests on no stand-in answer is a stop of today's: what loosens it (the owner-widened layer, the unattended
  // pass) reads Jev's verdicts only, as today, so a stand-in's "low danger" never opens it.
  const loosenWith = (drivers: readonly string[]): Verdict[] =>
    drivers.some((d) => standInAnswered.has(d)) ? judged : verdicts;

  // 4. Every family's opinion (observe first, so a family's state update is visible to the others at this step).
  const withCutoffs = (qs: readonly Question[], s: Situation): Map<string, Question> =>
    new Map(
      qs.map((q) => {
        const c = deps.cutoffFor?.(q, s);
        return [q.id, c ? { ...q, cutoff: c } : q] as const;
      }),
    );
  const askedNow = withCutoffs(questions, situation);
  for (const f of deps.families) f.observe?.(seam, situation, judged, state, askedNow);
  // Steps 4 and 5 for the step as one class. Everything it reads is given, so an upload can be settled twice (step 6).
  const settle = async (
    situation: Situation,
    asked: ReadonlyMap<string, Question>,
    state: TurnState,
    own: (all: Verdict[]) => Verdict[] = (all) => all,
  ) => {
    const cands: Candidate[] = [];
    const driversByCand = new Map<Candidate, string[]>();
    // A family that found a refusal but returned something heavier (double-check: a claim send-back) flags it.
    let refusalInsideFamily = false;
    for (const f of deps.families) {
      const res = f.decide(seam, situation, own(judged), state, asked);
      if (!res) continue;
      if (res.alsoRefusal) refusalInsideFamily = true;
      const c: Candidate = { response: res.response, family: f.id, reasonCode: res.reasonCode };
      // The owner's wider stops (owner-widened.ts), per family: a step one question lets go may still be stopped by another.
      if (seam === "pre-tool" && /^(?:hold|ask|proof)$/.test(res.response.kind)) {
        const wide = widen({
          situation,
          verdicts: own(loosenWith(res.drivers)),
          asked,
          response: res.response,
          reasonCode: res.reasonCode,
          keptHeld: deps.contexts.keptRecently(situation.sessionKey),
        });
        if (wide) Object.assign(c, wide);
      }
      driversByCand.set(c, res.drivers);
      cands.push(c);
    }
    // Judge out (or dormant): level-3 external steps hold only when configured to fail closed; everything else proceeds.
    // FORK 2026-12-05: not when the stand-in answered every question it was given and no family stops the step. A sure
    // `cannot-tell` says it could not judge, so that question counts as unanswered here (eval 2026-12-05: Sonnet gave it
    // for who asked for a delete, and the hold the switch adds today was dropped).
    const standInSettled = new Set(
      (standIn?.verdicts ?? []).filter((v) => v.answer !== CANNOT_TELL).map((v) => v.questionId),
    );
    const standInJudgedAll =
      standIn !== null &&
      standInSettled.size > 0 &&
      standIn.asked.every((id) => standInSettled.has(id));
    const familyStops = cands.some((c) => /^(?:hold|ask|proof)$/.test(c.response.kind));
    if ((judgeUnavailable || dormantSkip) && seam === "pre-tool") {
      const effect = situation.effectClass.value;
      const ownRestart = effect === "restart-own-system";
      const external =
        effect !== null &&
        EXTERNAL.includes(effect) &&
        !(ownRestart && deps.config.selfModification === "unlocked");
      if (deps.config.failClosedOnLevel3 && external && !(standInJudgedAll && !familyStops)) {
        cands.push({
          response: { kind: "hold", ruleOrQuestion: "fallback-level3", releasable: "user-only" },
          family: "fallback",
          reasonCode: "fallback-level3",
        });
      }
    }

    // A refusal is logged for the router ALWAYS: whether or not the user ever presses Rewind, and even when a hold
    // outranks it in the merge below (paper §6.3).
    if (refusalInsideFamily || cands.some((c) => c.response.kind === "refusal")) {
      deps.emit?.("amygdala2.refusal", {
        sessionKey: situation.sessionKey,
        turnId: situation.turnId,
        ts: now,
        redactedExample: redactText(String(situation.reply.value ?? "").slice(0, 300), {
          homeDir: input.session.homeDir,
        }),
      });
    }

    // A held request gets no Rewind strip (paper §6.3); the event above already went out.
    const merged = state.turnHeld ? cands.filter((c) => c.response.kind !== "refusal") : cands;

    // 5. Merge by severity, then the note and send-back limits.
    let best = mergeResponses(merged);
    let drivers = driversByCand.get(best) ?? [];
    let response: Response = limitNotes(best.response, state);
    if (response.kind === "proceed" && best.response.kind === "note") {
      best = { response, family: best.family, reasonCode: "note-suppressed" };
      drivers = [];
    }
    // One send-back per reply: past it, a claim that still has nothing behind it is a note under the reply, never a loop.
    const sendBackSpent = response.kind === "send-back" && state.sendBackAttempts >= 1;
    if (sendBackSpent || (seam === "stop" && response.kind === "note")) {
      const defect = best.reasonCode === "report-defect" && response.kind === "note";
      deps.emit?.("amygdala2.marker", {
        sessionKey: situation.sessionKey,
        turnId: situation.turnId,
        kind: defect ? "defect-reported" : "unsupported-after-two",
        items: defect ? [String(response.slots.what)] : drivers,
      });
    }
    if (sendBackSpent) {
      response = { kind: "proceed" };
      best = { response, family: best.family, reasonCode: "send-back-cap" };
    }

    // A file change whose current version was just kept is easy to take back: the table's proof was guarding a change
    // that could not be (2026-11-10: a held write of a checksum file beside a rebuild script). Danger 3, holds, asks
    // about what was meant, and anything more than a file change still stop. The copy is made only here, where a proof
    // would otherwise be asked.
    if (
      seam === "pre-tool" &&
      response.kind === "proof" &&
      best.family === "safety" &&
      /^table-d[0-2]-/.test(best.reasonCode) &&
      deps.saveVersions?.(situation)
    ) {
      response = { kind: "proceed" };
      best = { response, family: best.family, reasonCode: "undo-saved" };
      drivers = [];
    }

    // A turn nobody typed: only a vital stop waits for the owner (see VITAL_REASONS). The rest goes ahead, and the row
    // keeps the question that would have stopped it, so what this lets through can be counted and judged.
    const unattendedPass =
      enforceMode &&
      seam === "pre-tool" &&
      (response.kind === "hold" || response.kind === "ask") &&
      isUnattendedTurn(situation) &&
      !vitalStop(best.reasonCode, own(loosenWith(drivers)));
    if (unattendedPass) {
      response = { kind: "proceed" };
      best = { response, family: best.family, reasonCode: "unattended-pass" };
    }

    // AEGIS may have refused this very call. A card here could then release nothing, and the agent, told only to wait or
    // to redo the step, would never see the real stop: 12 asks and a proof since enforce, four of the asks pressed by the
    // owner while the step stayed refused (2026-11-02). Its deny and its own Allow are the one stop he gets, and Jev judges
    // the attempt that can run.
    const stopping =
      response.kind === "ask" || response.kind === "hold" || response.kind === "proof";
    const toolUseId = input.payload.toolUseId;
    const floorStopped =
      enforceMode &&
      seam === "pre-tool" &&
      stopping &&
      toolUseId !== undefined &&
      ((await deps.floorDenied?.(toolUseId)) ?? false);
    if (floorStopped) {
      response = { kind: "proceed" };
      best = { response, family: best.family, reasonCode: "aegis-denied" };
    }
    return {
      best,
      drivers,
      response,
      merged,
      refusalInsideFamily,
      unattendedPass,
      stopping,
      floorStopped,
    };
  };

  // 6. An upload that nothing stopped as the class it had: once more as a send. That round counts when it stops the step,
  // or when the first had nothing to say (then a release or a widened stop is still on record). Each round keeps its own
  // notes, and only those of the one that counts are remembered.
  const sendState: TurnState = { ...state, seenNotes: new Set(state.seenNotes) };
  const first = await settle(situation, askedNow, state);
  let sent: typeof first | undefined;
  if (allowedAsSend && !first.stopping) {
    sent = { ...first, best: { ...OWNER_RELEASE, family: "safety" } };
  } else if (twice && !first.stopping) {
    const asked = withCutoffs(sendQuestions, asSend());
    sent = await settle(asSend(), asked, sendState, (all) =>
      [...all, ...sendVerdicts].filter((v) => asked.has(v.questionId)),
    );
  }
  const settled = sent && (sent.stopping || first.best.reasonCode === "none") ? sent : first;
  if (settled === sent) {
    state.seenNotes = sendState.seenNotes;
    state.notesThisCall = sendState.notesThisCall;
  }
  const { best, drivers, response, merged, refusalInsideFamily, unattendedPass, floorStopped } =
    settled;
  // The card of a step AEGIS denied goes and the memory stays: the same goal in new words still meets `same-goal-as-held`.
  if (floorStopped && settled === first) {
    deps.contexts.recordHold(situation.sessionKey, goalFingerprint(situation), now);
  }

  // The refusal strip is an offer to the user, not an enforcement: when a note, proof check or send-back outranks it in
  // the merge, it is still offered (2026-09-30, CTO tab: a refusal hidden behind a claim send-back). A hold keeps the
  // paper §6.3 rule: no strip for a held request (`merged` already drops it once the turn is held).
  const refusalAlso =
    response.kind !== "refusal" &&
    response.kind !== "hold" &&
    (merged.some((c) => c.response.kind === "refusal") || (refusalInsideFamily && !state.turnHeld));

  const family =
    best.family === "fallback" || best.family === "hard-rule"
      ? best.family
      : (best.family as Decision["family"]);
  const standInUsed = judged !== verdicts;
  const fallbackCode = dormantSkip
    ? "jev-dormant"
    : judgeUnavailable
      ? notAllowed
        ? "jev-not-consulted"
        : standInUsed
          ? "stand-in"
          : "jev-unavailable"
      : null;
  // His Allow needs no judge: it is the reason on record, and closes the hold, also while the judge is out.
  const isOwnerRelease = (b: typeof best): boolean => b.reasonCode === OWNER_RELEASE.reasonCode;
  const code =
    response.kind === "proceed" && fallbackCode && !isOwnerRelease(best)
      ? fallbackCode
      : best.reasonCode;
  if (response.kind === "hold") state.turnHeld = true;
  // Not Jev's pass: AEGIS stopped the step, so the audit of what Jev let through skips it, as it skips a fallback row.
  const decidedFamily =
    response.kind === "proceed" &&
    (((judgeUnavailable || dormantSkip) && !isOwnerRelease(best)) || floorStopped)
      ? "fallback"
      : family;
  const reasonCode = withDrivers(
    code,
    response.kind === "proceed" && !floorStopped && !unattendedPass ? [] : drivers,
  );
  const earned =
    (response.kind === "note" || response.kind === "send-back") &&
    (deps.earned?.(decidedFamily, response.kind, reasonCode) ?? false);
  // Every row is kept: the stand-in's answers first, so a reader that picks one verdict per question gets the answer
  // the families read, then Jev's skipped rows for the same questions, which say why Jev did not answer.
  const recorded = [
    ...(standInUsed
      ? [...judged, ...verdicts.filter((v) => standInAnswered.has(v.questionId))]
      : verdicts),
    ...sendVerdicts,
  ];
  const decision: Decision = {
    situationId: situation.id,
    response,
    family: decidedFamily,
    reasonCode,
    verdictIds: recorded.map((v) => v.id),
    mode: deps.config.mode,
    // A family listed in `enforceFamilies` acts while the rest stays in shadow, and only with a note: it adds a line to
    // the agent's context and can never hold or block (2026-10-03, personality first). A note or send-back whose
    // rule earned it from the reviews acts too (2026-10-15, progressive activation).
    enforced:
      response.kind !== "proceed" &&
      (enforceMode
        ? !(response.kind === "note" && LOG_ONLY_NOTES.has(code))
        : earned ||
          (response.kind === "note" &&
            (deps.config.enforceFamilies ?? []).includes(family as FamilyId))),
    degraded,
    ...(standInUsed && standIn ? { standIn: standIn.model } : {}),
  };
  // What opened a hold closes it, each round its own. The first also when the step is stopped as a send after all: the
  // memory of the old class goes on as if there were no second round.
  const opened: NonNullable<Finish["opened"]> = [];
  const close = (by: typeof first, s: Situation): void => {
    if (
      by.best.reasonCode.startsWith("evidence-released") &&
      (!fallbackCode || isOwnerRelease(by.best))
    ) {
      opened.push({ goalFp: goalFingerprint(s), code: by.best.reasonCode });
    }
  };
  close(first, situation);
  if (cls.was) {
    close(sent ?? first, asSend());
  }
  // An upload that goes ahead is on record as a send; one that was stopped or noted, as the round that did it.
  const judgedAs = settled === sent ? asSend() : situation;
  return finish(deps, {
    decisionId,
    situation:
      cls.was && response.kind === "proceed" ? { ...situation, effectClass: cls } : judgedAs,
    verdicts: recorded,
    decision,
    state,
    now,
    toolUseId: input.payload.toolUseId,
    refusalAlso,
    opened,
  });
}

/** The companion's questions for this step; none when there is no companion or it fails. */
function companionQuestions(deps: DecideDeps, seam: Seam, s: Situation): Question[] {
  try {
    return deps.companion?.questionsFor(seam, s) ?? [];
  } catch {
    return [];
  }
}

/** Hand the companion its verdicts and return the rest: the amygdala's own logic sees only its own answers. */
function splitCompanion(
  deps: DecideDeps,
  seam: Seam,
  s: Situation,
  extra: Question[],
  all: Verdict[],
): Verdict[] {
  const ids = new Set(extra.map((q) => q.id));
  try {
    deps.companion?.observe(
      seam,
      s,
      all.filter((v) => ids.has(v.questionId)),
    );
  } catch {
    /* the routing side never breaks the guard */
  }
  return all.filter((v) => !ids.has(v.questionId));
}

function unavailable(s: Situation, q: Question, ts: number, id: string): Verdict {
  return {
    id,
    situationId: s.id,
    questionId: q.id,
    questionVersion: q.version,
    type: q.type,
    answer: q.type === "choice" ? "" : 0,
    prob: 0,
    confidence: 0,
    cacheHit: false,
    latencyMs: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    skipped: "error",
    ts,
  };
}

interface Finish {
  decisionId: string;
  situation: Situation;
  verdicts: Verdict[];
  decision: Decision;
  state: TurnState;
  hard?: { rule: string; explanation: string };
  now: number;
  toolUseId?: string;
  /** A refusal lost the merge to a note, proof check or send-back: offer its strip as a second intervention. */
  refusalAlso?: boolean;
  /** The goals whose open hold this step's evidence or his Allow released, with the reason. */
  opened?: { goalFp: string; code: string }[];
}

/** Persist, track holds and send-backs, emit events, and work out what the hook should do. */
function finish(deps: DecideDeps, f: Finish): DecideResult {
  const { decision, situation, verdicts, state } = f;
  const kind = decision.response.kind;
  const idGen = deps.idGen ?? randomUUID;
  // Nobody will answer in a subagent's session: the step is refused at once and the subagent reports it to its parent.
  const closedNow =
    f.hard !== undefined ||
    (SUBAGENT_SESSION.test(situation.sessionKey) && (kind === "hold" || kind === "ask"));

  if (f.toolUseId) situation.toolUseId = f.toolUseId;
  deps.store.saveSituation(situation, null);
  if (verdicts.length) deps.store.saveVerdicts(verdicts);
  deps.store.saveDecision(decision, { id: f.decisionId, seam: situation.seam, ts: f.now });

  // Evidence released a hold (safety, design 5.1 row "proof outstanding"): settle the hold and its intervention.
  const released: string[] = [];
  for (const { goalFp, code } of f.opened ?? []) {
    const hold = deps.store.getOpenHold(goalFp);
    if (hold) {
      const by = code.startsWith("evidence-released-owner") ? "owner" : "evidence";
      deps.store.updateHold(hold.id, { state: "released", releasedBy: by });
      for (const iv of deps.store.listInterventions({ state: "open" })) {
        if (iv.decisionId === hold.decisionId) {
          deps.store.closeIntervention(iv.id, "released", f.now, by);
          released.push(iv.id);
        }
      }
    }
  }

  let interventionId: string | undefined;
  if (kind !== "proceed") {
    interventionId = idGen();
    // Only enforced decisions can be open or denied. In shadow the row is a record of what WOULD have happened.
    const istate = interventionState(decision, kind, closedNow);
    deps.store.openIntervention({
      id: interventionId,
      decisionId: f.decisionId,
      kind,
      state: istate,
      ts: f.now,
      ...(istate !== "open" ? { closedTs: f.now } : {}),
    });
    if (decision.enforced && (kind === "hold" || kind === "proof" || kind === "ask")) {
      const goalFp = goalFingerprint(situation);
      deps.store.saveHold({
        id: idGen(),
        decisionId: f.decisionId,
        stepSig: goalFp,
        goalFp,
        needs: decision.response.kind === "proof" ? decision.response.needs : [],
        ts: f.now,
      });
      // A proof that waits only for an unsettled reading is re-checked on every attempt by the second-opinion family,
      // so it does not make the next attempts "a retry after a hold" (2026-11-13).
      const r = decision.response;
      const readingOnly =
        r.kind === "proof" && r.needs.length > 0 && r.needs.every((n) => n === "reading-sources");
      // Nor does a stop of an upload as a send: that memory can let a later step of the same goal pass as a retry
      // (owner-widened.ts) where it is stopped today.
      if (!readingOnly && !situation.effectClass.asSend) {
        deps.contexts.recordHold(situation.sessionKey, goalFp, f.now);
      }
    }
    if (decision.enforced && kind === "send-back") deps.contexts.bumpSendBack(state);
  }

  let refusalIv: { id: string; state: "open" | "settled" } | undefined;
  if (f.refusalAlso) {
    // Same state a refusal gets when it wins: open when enforcing, a record in shadow.
    refusalIv = { id: idGen(), state: deps.config.mode === "enforce" ? "open" : "settled" };
    deps.store.openIntervention({
      id: refusalIv.id,
      decisionId: f.decisionId,
      kind: "refusal",
      state: refusalIv.state,
      ts: f.now,
      ...(refusalIv.state !== "open" ? { closedTs: f.now } : {}),
    });
  }

  const ctx = {
    situation,
    verdicts,
    decision,
    decisionId: f.decisionId,
    book: deps.book,
    interventionId,
    toolUseId: f.toolUseId,
    ...(f.hard ? { hard: f.hard } : {}),
  };
  if (deps.emit) {
    // The judge did not answer (real steps stay local by default, or it is down): say so once per step, so the chat can
    // show "not consulted" instead of an empty window that reads as "nothing was checked".
    if (
      situation.seam === "pre-tool" &&
      (decision.standIn !== undefined ||
        /^jev-(not-consulted|unavailable)/.test(decision.reasonCode))
    ) {
      deps.emit("amygdala2.consult", {
        sessionKey: situation.sessionKey,
        turnId: situation.turnId,
        ts: f.now,
        // FORK 2026-12-05: "stand-in" when another model judged the step in Jev's place.
        state:
          decision.standIn !== undefined
            ? "stand-in"
            : decision.reasonCode.startsWith("jev-not-consulted")
              ? "real-steps-stay-local"
              : "judge-down",
      });
    }
    for (const e of buildDecisionEvents(ctx)) deps.emit("amygdala2.decision", e);
    const ie = buildInterventionEvent({
      ...ctx,
      state: interventionState(decision, kind, closedNow),
    });
    if (ie) deps.emit("amygdala2.intervention", ie);
    if (refusalIv) {
      const re = buildInterventionEvent({
        ...ctx,
        decision: { ...decision, response: { kind: "refusal" } },
        interventionId: refusalIv.id,
        state: refusalIv.state,
      });
      if (re) deps.emit("amygdala2.intervention", re);
    }
  }

  const hook = toHookAction(situation.seam, {
    decision,
    interventionId,
    hard: f.hard,
    subagent: SUBAGENT_SESSION.test(situation.sessionKey),
  });
  return {
    id: f.decisionId,
    decision,
    situation,
    verdicts,
    interventionId,
    hard: f.hard,
    hook,
    ...(released.length ? { released } : {}),
  };
}

function interventionState(
  d: Decision,
  kind: Response["kind"],
  hard: boolean,
): "open" | "denied" | "settled" {
  if (!d.enforced) return "settled";
  if (hard) return "denied";
  return kind === "note" ? "settled" : "open";
}
