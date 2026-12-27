// Types for lib/task-cards.mjs (the Tasks panel's store; plain JS so the ticket tool and the page server load it
// without a build). Shapes: Documents/AI_reports/megachat-tasks-panel-2026-12-11/DESIGN.md sections 1 to 4.
export type LinkKind = "doc" | "page" | "app" | "picture" | "draft" | "answer";
export type StepState = "todo" | "going" | "claimed" | "needs-you" | "parked" | "done";
export type CardState = "needs-you" | "dropped" | "going" | "parked" | "done";
/** Derived on read, never stored. Worst first: decision, blocked, review, running, verified. */
export type Outcome = "verified" | "running" | "blocked" | "decision" | "review";
export interface OutcomeOf {
  outcome: Outcome;
  /** Plain sentence: the proof, what it waits for, or why it is stopped. */
  reason: string;
}
export interface Link {
  kind: LinkKind;
  label: string;
  href: string;
}
export interface Step {
  filedBy?: "root" | "ticket";
  id: string;
  label: string;
  ask: string;
  askedAt: number;
  asked: number;
  state: StepState;
  waitsFor: string | null;
  until: number | null;
  need: string | null;
  ticket: { key: string; title: string } | null;
  proof: string | null;
  changedAt: number;
}
export interface Card {
  id: string;
  area: string;
  title: string;
  line: string;
  lineAt: number | null;
  link: Link | null;
  steps: Step[];
  createdAt: number;
  changedAt: number;
  doneAt: number | null;
  dismissedAt: number | null;
  /** FORK 2026-12-11 (tasks panel, addendum 1): who dismissed it; only he does. */
  dismissedBy: "owner" | null;
  unchecked: boolean;
  dropped: { why: string; at: number } | null;
  by: string;
  /** FORK 2026-12-17 (mega-chat subjects): one emoji the butler picked, or "". */
  icon: string;
  /** Each time the butler put a dismissed card back, with its reason. */
  reopened: { at: number; why: string }[];
  /** His Discuss sends of the card (step null) or of one step; the last 20. */
  discussed: { at: number; step: string | null }[];
}
export interface Live {
  busy: boolean | null;
  lastAt: number | null;
  job: boolean;
  /** FORK 2026-12-13 (standing jobs): the chat's model pin "provider/model", "" or absent = it follows Auto. */
  pin?: string;
}
export type LiveOf = (ticketKey: string) => Live;
export type Result =
  | { ok: true; card: Card; step?: Step; reused?: boolean }
  | { ok: false; why: string };
export interface FeedStep extends Step, OutcomeOf {
  dropped: { quietMs: number; level: "amber" | "red" } | null;
}
export interface FeedCard extends Omit<Card, "steps" | "dropped" | "by">, OutcomeOf {
  state: CardState;
  family: string | null;
  /** The subject colour: the family colour, else subjectColor(id). */
  color: string;
  new: boolean;
  steps: FeedStep[];
}
export interface Family {
  id: string;
  name: string;
  color: string;
}
export interface Feed {
  v: 1;
  now: number;
  seenAt: number;
  areas: { id: string; name: string }[];
  families: Family[];
  cards: FeedCard[];
}
export declare const LIMITS: Readonly<{
  title: number;
  line: number;
  label: number;
  ask: number;
  proof: number;
  waitsFor: number;
  href: number;
  steps: number;
  cards: number;
}>;
export declare const LINK_KINDS: readonly LinkKind[];
export declare const STEP_STATES: readonly StepState[];
export declare const DROP_AMBER_MS: number;
export declare const DROP_RED_MS: number;
export declare const DONE_KEEP_MS: number;
export declare function taskCardsDirFor(deskFile: string): string;
export declare function parseLink(spec: string): Link | null;
export declare function areasOf(dir: string): string[];
export declare function readBoard(dir: string, area: string): { v: 1; area: string; cards: Card[] };
export declare function findCard(dir: string, cardId: string): { area: string; card: Card } | null;
export declare function addCard(
  dir: string,
  area: string,
  input: { title: string; link?: Link | null; by: string; unchecked?: boolean; icon?: string },
  now: number,
): Result;
export declare function addStep(
  dir: string,
  area: string,
  cardId: string,
  input: {
    label: string;
    ask: string;
    ticket?: { key: string; title: string } | null;
    state?: StepState;
    filedBy?: Step["filedBy"];
    askedAt?: number;
    asked?: number;
  },
  now: number,
): Result;
export type StepChange =
  | { state: "going" | "todo" }
  | { state: "claimed"; proof?: string }
  | { state: "done"; proof: string }
  | { state: "parked"; waitsFor: string; until?: number | null }
  | { state: "needs-you"; need: string }
  | { again: true; ask?: string };
export declare function setStep(
  dir: string,
  area: string,
  cardId: string,
  stepId: string,
  change: StepChange,
  now: number,
): Result;
export declare function setLink(
  dir: string,
  area: string,
  cardId: string,
  link: Link | null,
  now: number,
): Result;
export declare function sayCard(
  dir: string,
  area: string,
  cardId: string,
  input: { line: string; link?: Link | null },
  now: number,
): Result;
export declare function dropCard(
  dir: string,
  area: string,
  cardId: string,
  why: string,
  now: number,
): Result;
export declare function dismissCard(dir: string, area: string, cardId: string, now: number): Result;
export declare function restoreCard(dir: string, area: string, cardId: string, now: number): Result;
/** FORK 2026-12-14: one reopen for dismissed, dropped by mistake and quiet open steps; `was` says which. */
export declare function reopenCard(
  dir: string,
  area: string,
  cardId: string,
  why: string,
  now: number,
): Result & { was?: { dismissed: boolean; dropped: boolean; restarted: string[] } };
export declare function noteDiscussed(
  dir: string,
  area: string,
  cardId: string,
  stepId: string | null,
  now: number,
): Result;
export declare function dismissedSimilar(
  dir: string,
  area: string,
  ask: string,
): { card: Card; step: Step } | null;
export declare function clearUnchecked(
  dir: string,
  area: string,
  cardId: string,
  now: number,
): Result;
export declare function openCardForTicket(
  dir: string,
  area: string,
  ticketKey: string,
): Card | null;
/** FORK 2026-12-14 (Daa live): the ticket's newest todo or going step waits for the decision. */
export declare function linkNeed(
  dir: string,
  area: string,
  ticketKey: string,
  needId: string,
  now: number,
): { card: string; step: string; already?: true } | null;
export declare function similarStep(card: Card, ask: string): Step | null;
export declare function readSeen(dir: string): number;
export declare function markSeen(
  dir: string,
  now: number,
): { ok: true; at: number } | { ok: false; why: string };
export declare function quietMs(input: {
  busy: boolean | null;
  lastAt: number | null;
  job: boolean;
  now: number;
}): number | null;
export declare function runningJobChats(root: string, now: number): Set<string>;
export declare function minionHubOf(
  env?: Record<string, string | undefined>,
  home?: string,
): { url: string; tokenFile: string };
export declare function minionJobChats(opts?: {
  url?: string;
  tokenFile?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<Set<string>>;
export declare const CHILD_FRESH_MS: number;
/** FORK 2026-12-14: the chats whose sub-agents run (up the spawnedBy chain), from [key, row] pairs. */
export declare function busyParents(
  rows: Iterable<[string, unknown]> | null | undefined,
  now: number,
): Set<string>;
/** FORK 2026-12-14: the ids of the decisions still open on the panel, or null when unreadable. */
export declare function openNeedSet(pendingDir: string): Set<string> | null;
/** FORK 2026-12-14: a needs-you step whose decision left the panel reads as going. */
export declare function readStep(step: Step, openNeeds: Set<string> | null | undefined): Step;
export declare function stepDropped(
  step: Step,
  now: number,
  live: LiveOf,
): { quietMs: number; level: "amber" | "red" } | null;
export declare function cardState(card: Card, now: number, live: LiveOf): CardState;
export declare function boardFeed(input: {
  dir: string;
  areas: { id: string; name: string }[];
  area: string;
  now: number;
  live: LiveOf;
  /** The area's megachat-gantt-domains file, read: `domains` and `lanes` (ticket key -> family id), or null. */
  familiesOf: (area: string) => { domains: Family[]; lanes: Record<string, string> } | null;
  /** openNeedSet's ids: a needs-you step whose decision left the panel reads as going (readStep). */
  openNeeds?: Set<string> | null;
}): Feed;
export declare const OUTCOME_ORDER: readonly Outcome[];
export declare function stepOutcome(
  step: Step,
  card: Card | null,
  now: number,
  live: LiveOf,
): OutcomeOf;
export declare function cardOutcome(card: Card, now: number, live: LiveOf): OutcomeOf;
export declare const SUBJECT_PALETTE: readonly string[];
export declare function isIcon(s: unknown): boolean;
export declare function subjectColor(id: string): string;
export declare function setIcon(
  dir: string,
  area: string,
  cardId: string,
  icon: string,
  now: number,
): Result;
