// THALAMUS v4 — the nightly card loop, its runtime half (design doc 13A.6; paper J19 v4.1 section 7.4).
//
// WHAT THIS IS FOR. Reads the use ledger, measures how much the agent follows position, finds the misses, asks a writer for
// one small edit per group of similar misses, replays each edit on held-out tasks, and keeps only what the pure rules allow:
// the weighted mean reciprocal rank must rise and every pinned case must keep its rank or improve. It refits the
// calibration map and writes proposals for people. The arithmetic is in `src/shared/thalamus-card-loop.ts`; this file is
// the plumbing around it.
//
// A DRY RUN WRITES NOTHING. It returns the same report a real run would, so the owner can read what a night would do.
//
// PRIVACY (paper 7.4, last paragraph). Replay sends task text to a model, so only tasks from sources approved for Jev enter
// the replay set, redacted, and private tasks never do; the writer sees those redacted texts and nothing else. A task with
// no replay text cannot be replayed: a pin on such a task is counted in the report, not silently dropped.
//
// THE WRITER IS INJECTED and its proposal is a routed call in production; tests use a mock. NO WRITER, NO EDITS: the rest of
// the run (rates, calibration, proposals) still happens.
//
// WHAT THIS DOES NOT DO. It never creates, merges or retires an enhancement: merge and new-enhancement ideas are rows in
// `enh_proposals` for a person. Jev is not called here; the default ranker is local word matching, and a Jev-backed ranker
// is an argument.

import { setImmediate as nextTurn } from "node:timers/promises";
import {
  applyEdit,
  createRecall,
  docsFromCards,
  estimateRates,
  evaluateEdit,
  evaluateEditSteps,
  fitCalibrationFrom,
  groupMisses,
  isHouseRule,
  learnTriggerSteps,
  localRank,
  missesFrom,
  proposalsFrom,
  weightOf,
  type CardEdit,
  type EnhancementCard,
  type MissGroup,
  type Ranker,
  type ReplayTask,
  type TriggerAttempt,
  type TriggerCase,
  type UseLike,
} from "openclaw/plugin-sdk/fork-thalamus";
import { createStageTimer, type StageTimer } from "./learning-timing.js";
import type { ThalamusStore, UseRow } from "./store.js";
import { readCardFile } from "./task-ranker.js";

/** The groups worth an edit in one night: the heaviest few. */
export const MAX_GROUPS_PER_NIGHT = 5;
/** How far back the ledger is read. */
export const LOOKBACK_DAYS = 90;

export type CardWriter = {
  /** One small edit for a group of similar misses, or none. `examples` are redacted texts from approved sources. */
  propose(input: {
    card: EnhancementCard;
    group: MissGroup;
    examples: string[];
  }): Promise<CardEdit[]>;
};

export type Attempt = {
  cardId: string;
  groupKind: MissGroup["kind"];
  edit: CardEdit["kind"];
  kept: boolean;
  why: string;
  before: number;
  after: number;
  n: number;
  newVersion?: number;
};

export type CardLoopReport = {
  dry: boolean;
  uses: number;
  rates: { source: "prior" | "measured"; tasks: number; pi: number[] };
  misses: number;
  groups: number;
  replaySet: number;
  pinnedReplayable: number;
  /** Pins that cannot be replayed: no text on file, or a private task. */
  pinsWithoutText: number;
  attempts: Attempt[];
  kept: number;
  calibration: { points: number; n: number; fromShuffled: boolean };
  proposals: { found: number; added: number };
  writer: "used" | "none";
  /**
   * Broca retrieval v2, phase F: key phrases learned from the tasks cards served off their list. The earlier tasks give the
   * phrases, the later ones keep or drop each edit; `hit3` is the retriever's first-3 hits on those later tasks with the cards
   * as they were and as they end. Absent when the step is switched off.
   */
  triggers?: {
    cases: number;
    train: number;
    validation: number;
    kept: number;
    attempts: TriggerAttempt[];
    hit3: { before: number; after: number; n: number };
  };
};

export type CardLoopDeps = {
  store: () => ThalamusStore | undefined;
  now: () => number;
  writer?: CardWriter;
  /** The ranker replay uses. Default: local word matching (what private tasks get), so a run needs no outside call. */
  rank?: Ranker;
  /**
   * Phase F: the retriever the trigger step scores edits with, over a set of cards. Default: the recall stage (text and surface
   * map, which need no chat history) over the catalogue built from the cards, as a prompt is ranked. `false` switches the step off.
   */
  triggers?: false | { rank?: Ranker; readCard?: (path: string) => string | undefined };
  onError?: (err: unknown) => void;
};

const defaultRank: Ranker = (text, cards) => localRank(text, cards).map((r) => r.cardId);

const asLike = (u: UseRow): UseLike => ({
  taskId: u.taskId,
  shuffled: u.shuffled,
  shown: u.shown.map((s) => ({ cardId: s.cardId, rank: s.rank, prob: s.prob })),
  noneFits: u.noneFits,
  used: u.used.map((x) => ({
    cardId: x.cardId,
    onList: x.onList,
    ...(x.rank !== undefined ? { rank: x.rank } : {}),
  })),
  outcome: u.outcome,
  ...(u.taskKind ? { taskKind: u.taskKind } : {}),
  private: u.private,
});

/** Recall over the cards as given, rebuilt once per card set: what a prompt is ranked by, without a chat's history. */
function recallRanker(read: (path: string) => string | undefined, timer?: StageTimer): Ranker {
  const built = new WeakMap<readonly EnhancementCard[], ReturnType<typeof createRecall>>();
  const build = (cards: readonly EnhancementCard[]) => createRecall(docsFromCards(cards, read));
  const timedBuild = timer ? timer.wrap("triggerCatalogueBuild", build) : build;
  return (text, cards) => {
    let r = built.get(cards);
    if (!r) {
      r = timedBuild(cards);
      built.set(cards, r);
    }
    return r.recall({ text, sources: ["text", "surface"] }).map((x) => x.cardId);
  };
}

// Give socket and heartbeat callbacks a turn between ranks. A single rank is indivisible.
// Keep the original order, including both passes over pinned cases.
async function runSliced<T>(steps: Generator<void, T>): Promise<T> {
  const budgetMs = 25;
  let deadline = performance.now() + budgetMs;
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) {
      return step.value;
    }
    if (performance.now() >= deadline) {
      await nextTurn();
      deadline = performance.now() + budgetMs;
    }
  }
}

export function createCardLoop(d: CardLoopDeps) {
  const rank = d.rank ?? defaultRank;

  /** `timer`: the learning run's stage timer (s23); a run without one keeps its own, unread. */
  async function run(o: { dry: boolean; timer?: StageTimer }): Promise<CardLoopReport | undefined> {
    const store = d.store();
    if (!store) return undefined;
    const st = o.timer ?? createStageTimer({ dry: o.dry });
    st.mark();
    const now = d.now();
    const since = now - LOOKBACK_DAYS * 86_400_000;
    const rows = store.listUses({ sinceTs: since });
    const uses = rows.map(asLike);
    st.lap("cards.read");
    st.count("uses", uses.length);
    const rates = estimateRates(uses);
    const misses = missesFrom(uses, rates);
    const groups = groupMisses(misses);
    st.lap("cards.rates");

    // The held-out set: tasks whose redacted text is on file (approved sources only), with the card the agent used.
    const useById = new Map(rows.map((u) => [u.taskId, u]));
    const pins = store.listPins();
    const pinnedTasks = new Set(pins.map((p) => `${p.taskId}\u0000${p.cardId}`));
    const replay: ReplayTask[] = [];
    for (const t of store.listReplayTexts({ sinceTs: since, limit: 500 })) {
      const u = useById.get(t.taskId);
      if (!u || u.private || u.outcome === "retried") continue;
      for (const x of u.used) {
        replay.push({
          taskId: t.taskId,
          text: t.text,
          usedCardId: x.cardId,
          weight: weightOf(x.onList ? x.rank : undefined, rates.pi),
          pinned: pinnedTasks.has(`${t.taskId}\u0000${x.cardId}`),
        });
      }
    }
    // An owner's pin names its card outright, even when the use row does not list it. Its text is read by task, however old;
    // a private task's text stays out here too, and its pin is counted.
    let pinsWithoutText = 0;
    for (const p of pins) {
      // FORK 2026-12-22: a pin does not lift the privacy rule; a private task's text may be on file for Jev alone. A task
      // that ended in a retry stays: the label is the owner's, not the run's.
      const isPrivate = (useById.get(p.taskId) ?? store.getUse(p.taskId))?.private === true;
      const text = isPrivate ? undefined : store.getReplayText(p.taskId);
      if (text === undefined) {
        pinsWithoutText += 1;
        continue;
      }
      if (!replay.some((r) => r.taskId === p.taskId && r.usedCardId === p.cardId)) {
        replay.push({
          taskId: p.taskId,
          text,
          usedCardId: p.cardId,
          weight: weightOf(undefined, rates.pi),
          pinned: true,
        });
      }
    }

    let cards = store.activeCards();
    st.lap("cards.replay");
    st.count("replay", replay.length);
    const attempts: Attempt[] = [];
    let kept = 0;
    if (d.writer) {
      // Only the first preparation and synchronous call setup precede the first writer wait.
      let firstStart: number | undefined = performance.now();
      for (const group of groups.slice(0, MAX_GROUPS_PER_NIGHT)) {
        const card = cards.find((c) => c.id === group.cardId);
        if (!card) continue;
        // The writer sees at most half of the group, and its edit has to gain on the others. A pin it saw can still refuse it.
        const withText = group.taskIds.flatMap((id) => {
          const text = store.getReplayText(id);
          return text === undefined ? [] : [{ id, text }];
        });
        const examples = withText.slice(0, Math.min(5, Math.ceil(withText.length / 2)));
        const seen = new Set(examples.map((x) => x.id));
        const heldOut = replay.filter((t) => !seen.has(t.taskId));
        const seenPins = replay.filter((t) => t.pinned && seen.has(t.taskId));
        let edits: CardEdit[] = [];
        st.lap("cards.writer.prepare");
        try {
          const pending = d.writer.propose({ card, group, examples: examples.map((x) => x.text) });
          if (firstStart !== undefined) {
            st.count("writerFirstSyncMs", performance.now() - firstStart);
            firstStart = undefined;
          }
          edits = (await pending).slice(0, 1);
        } catch (err) {
          d.onError?.(err);
        }
        st.lap("cards.writer.wait", { wait: true });
        for (const edit of edits) {
          const next = applyEdit(card, edit);
          if (!next) {
            attempts.push({
              cardId: card.id,
              groupKind: group.kind,
              edit: edit.kind,
              kept: false,
              why: "invalid-edit",
              before: 0,
              after: 0,
              n: 0,
            });
            continue;
          }
          const after = cards.map((c) => (c.id === card.id ? next : c));
          const judge = (tasks: readonly ReplayTask[]) =>
            evaluateEdit({ tasks, before: cards, after, rank });
          let v = judge(heldOut);
          if (v.keep && judge(seenPins).pinnedLost.length > 0)
            v = { ...v, keep: false, why: "pinned-case-lost" };
          const attempt: Attempt = {
            cardId: card.id,
            groupKind: group.kind,
            edit: edit.kind,
            kept: v.keep,
            why: v.why,
            before: v.before,
            after: v.after,
            n: v.n,
          };
          if (v.keep) {
            attempt.newVersion = next.version;
            kept += 1;
            if (!o.dry)
              store.addCardVersion(next, {
                createdAt: now,
                parent: card.version,
                replay: { before: v.before, after: v.after, n: v.n },
              });
            cards = after;
          }
          attempts.push(attempt);
        }
        st.lap("cards.writer.judge");
      }
    }

    // Phase F: trigger phrases from the tasks cards served off their list. No writer needed, no second loop: the same replay
    // set, the same keep rule and the same versioning, with the retriever a prompt is really ranked by.
    let triggers: CardLoopReport["triggers"];
    if (d.triggers !== false) {
      st.mark();
      const cases: TriggerCase[] = [];
      for (const t of store.listReplayTexts({ sinceTs: since, limit: 500 })) {
        const u = useById.get(t.taskId);
        if (!u || u.private || u.outcome === "retried") continue;
        const used = u.used
          .filter((x) => !isHouseRule(x.cardId))
          .map((x) => ({ cardId: x.cardId, onList: x.onList }));
        if (used.length === 0) continue;
        cases.push({
          taskId: t.taskId,
          ts: t.ts,
          text: t.text,
          used,
          pinned: pins.filter((p) => p.taskId === t.taskId).map((p) => p.cardId),
        });
      }
      st.lap("cards.triggers.cases");
      st.count("triggerCases", cases.length);
      const triggerRank = st.wrap(
        "triggerRank",
        d.triggers?.rank ?? recallRanker(d.triggers?.readCard ?? readCardFile, st),
      );
      const result = await runSliced(
        learnTriggerSteps({
          cases,
          cards,
          rank: triggerRank,
          weight: (taskId, cardId, onList) =>
            weightOf(
              onList ? useById.get(taskId)?.used.find((x) => x.cardId === cardId)?.rank : undefined,
              rates.pi,
            ),
        }),
      );
      // The pass above only knows the pins of its own cases: one on an older task, or on a task that used no card, has its
      // say here, before the edit is stored.
      st.lap("cards.triggers.learn");
      st.count("triggerAttempts", result.attempts.length);
      // The ranker serves the pin recheck below too: snapshot what learnTriggers alone used.
      st.count("triggerRankCallsLearn", st.get("triggerRankCalls"));
      st.count("triggerCatalogueBuildCallsLearn", st.get("triggerCatalogueBuildCalls"));
      const pinned = replay.filter((r) => r.pinned);
      let keptHere = 0;
      let undone = 0;
      const checked: TriggerAttempt[] = [];
      for (const a of result.attempts) {
        const prev = cards.find((c) => c.id === a.cardId);
        const next = result.cards.find((c) => c.id === a.cardId);
        if (!a.kept || !prev || !next) {
          checked.push(a);
          continue;
        }
        const after = cards.map((c) => (c.id === a.cardId ? next : c));
        const v = await runSliced(
          evaluateEditSteps({ tasks: pinned, before: cards, after, rank: triggerRank }),
        );
        if (v.pinnedLost.length > 0) {
          undone += a.hit3After - a.hit3Before;
          checked.push({ ...a, kept: false, why: "pinned-case-lost" });
          continue;
        }
        if (!o.dry)
          store.addCardVersion(next, {
            createdAt: now,
            parent: prev.version,
            replay: { before: a.before, after: a.after, n: a.n },
          });
        keptHere += 1;
        cards = after;
        checked.push(a);
      }
      st.lap("cards.triggers.pins");
      kept += keptHere;
      triggers = {
        cases: cases.length,
        train: result.train,
        validation: result.validation,
        kept: keptHere,
        attempts: checked,
        hit3: { ...result.hit3, after: result.hit3.after - undone },
      };
    }

    st.mark();
    const cal = fitCalibrationFrom(uses);
    const found = proposalsFrom(uses);
    st.lap("cards.calibration");
    let added = 0;
    if (!o.dry) {
      store.putRates(
        { pi: rates.pi, picked: rates.picked, tasks: rates.tasks, source: rates.source },
        now,
      );
      if (cal.map.length > 0)
        store.putCalibration(cal.map, { n: cal.n, fromShuffled: cal.fromShuffled }, now);
      for (const p of found)
        if (store.addProposal({ id: p.key, kind: p.kind, payload: p.payload, createdAt: now }))
          added += 1;
    } else {
      const have = new Set(store.listProposals().map((p) => p.id));
      added = found.filter((p) => !have.has(p.key)).length;
    }
    st.lap("cards.persist");

    return {
      dry: o.dry,
      uses: uses.length,
      rates: { source: rates.source, tasks: rates.tasks, pi: rates.pi },
      misses: misses.length,
      groups: groups.length,
      replaySet: replay.length,
      pinnedReplayable: replay.filter((r) => r.pinned).length,
      pinsWithoutText,
      attempts,
      kept,
      calibration: { points: cal.map.length, n: cal.n, fromShuffled: cal.fromShuffled },
      proposals: { found: found.length, added },
      writer: d.writer ? "used" : "none",
      ...(triggers ? { triggers } : {}),
    };
  }

  return { run };
}

export type CardLoop = ReturnType<typeof createCardLoop>;
