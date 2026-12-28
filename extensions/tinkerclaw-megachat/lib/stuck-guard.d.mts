// Types for lib/stuck-guard.mjs (FORK 2026-12-14, stuck guard).
export declare const GUARD_MARK: string;
export declare const BACKFILL_RE: RegExp;
export declare const RESUME_GAP_MS: number;
export declare const NUDGE_KEEP_MS: number;
export declare const LISTED_MAX: number;
export interface StuckEntry {
  card: string;
  step: string;
  label: string;
  ticket: string;
  /** The step's own proof; "" when the claim gave none. */
  proof: string;
  /** The card's sentence and link: context, never shown as the step's proof. */
  cardLine: string;
  waitsFor: string;
  quietMs: number;
}
export interface StuckGroups {
  check: StuckEntry[];
  stopped: StuckEntry[];
  backfill: StuckEntry[];
  overdue: StuckEntry[];
}
export interface GoingStep {
  card: string;
  step: string;
  label: string;
}
export interface GuardNote {
  at: number;
  text: string;
}
export interface GuardState {
  v: 1;
  nudged: Record<string, number>;
  resumed: Record<string, number>;
  notes: Record<string, GuardNote[]>;
  orphans: Record<string, Orphan>;
}
export type ErrorKind = "hydration" | "limit" | "final" | "other";
export interface ResumePlan {
  act: "resend" | "pin-and-resend" | "tell";
  kind: ErrorKind;
  why: string;
  pin?: string;
}
export interface WakeRecordLike {
  unit?: string;
  argv?: string[];
  ticketKey?: string;
  rootKey?: string;
  armedAt?: number;
}
export declare function stuckGroups(feed: unknown): StuckGroups;
export declare function stuckCount(g: StuckGroups): number;
export declare function stuckLine(kind: keyof StuckGroups, e: StuckEntry): string;
export declare function stuckLines(g: StuckGroups, max?: number): string[];
export declare function sweepText(o: { area: string; cli: string }): string;
export declare function wokenBy(prompt: string): string;
export declare function wokenByAll(prompt: string): string[];
export declare function claimedBlock(o: {
  check: StuckEntry[];
  fromTicket: string | readonly string[];
  notes?: GuardNote[];
  cli: string;
}): string;
export declare function goingStepsOf(feed: unknown, ticketKey: string): GoingStep[];
export declare function nudgeKey(ticket: string, card: string, step: string): string;
export declare function stepsToNudge(
  steps: GoingStep[],
  ticketKey: string,
  state: GuardState,
  now: number,
): GoingStep[];
export declare function nudgeMessage(steps: GoingStep[], cli: string): string;
export declare function errorKind(error: unknown): ErrorKind;
export declare function resumePlan(o: {
  error: unknown;
  pinned: string;
  seatRoom: boolean | null;
  lastResumedAt: number | undefined;
  now: number;
  sonnet: string;
}): ResumePlan;
export declare function resumeMessage(error: unknown): string;
export declare function isSilentReply(text: unknown): boolean;
export declare function wakesArmedInTurn(
  records: WakeRecordLike[],
  rootKey: string,
  startedAt: number,
  endedAt: number,
): WakeRecordLike[];
export declare function startedLine(records: WakeRecordLike[]): string;
export declare function guardFile(deskFile: string): string;
export declare function readGuard(deskFile: string): GuardState;
export declare function changeGuard(
  deskFile: string,
  change: (g: GuardState) => void,
  now: number,
): GuardState;
export declare function addNote(deskFile: string, rootKey: string, text: string, now: number): GuardState;
export declare function takeNotes(deskFile: string, rootKey: string, now: number): GuardNote[];
export interface Orphan {
  parent: string;
  child: string;
  endedAt: number;
  outcome?: string;
  wokenAt?: number;
}
export declare const ORPHAN_GRACE_MS: number;
export declare const ORPHAN_KEEP_MS: number;
export declare function orphanParentOk(parent: unknown): boolean;
export declare function parentRanSince(a: {
  turnAt?: number | null;
  lastAt?: number | null;
  endedAt: number;
  seenSince?: number | null;
}): boolean;
export declare function dueOrphans(g: GuardState, parent: string, now: number): Array<Orphan & { k: string }>;
export declare function orphanWakeMessage(children: Orphan[]): string;
export declare function switchFile(deskFile: string): string;
export declare function sendingOn(deskFile: string): boolean;
