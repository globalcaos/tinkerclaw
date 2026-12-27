// Types for lib/megachat-reminder.mjs (the mega-chat reminder; plain JS so the page server loads its state half).
import type { LiveOf } from "./task-cards.mjs";
export declare const DEFAULT_TEXT: string;
export declare const DEFAULT_ON: readonly string[];
export declare const REMINDER_GAP_MS: number;
export declare const REMINDER_MARK: string;
export interface ReminderState {
  v: 1;
  areas: Record<string, { on: boolean }>;
  fired: Record<string, number>;
}
export interface DueStep {
  card: string;
  step: string;
  level: "amber" | "red";
  quietMs: number;
  label: string;
}
export type ReminderWhy = "off" | "nothing-due" | "busy" | "too-soon" | "night";
export type ReminderVerdict = { fire: true } | { fire: false; why: ReminderWhy };
export declare function reminderPaths(deskFile: string): { md: string; state: string };
export declare function readReminderText(deskFile: string): string;
export declare function readReminderState(deskFile: string): ReminderState;
export declare function isReminderOn(state: ReminderState, area: string): boolean;
export declare function setReminderOn(deskFile: string, area: string, on: boolean): ReminderState;
export declare function markFired(deskFile: string, area: string, now: number): ReminderState;
export declare function dueSteps(feed: unknown): DueStep[];
export declare function decideReminder(input: {
  now: number;
  on: boolean;
  rootBusy: boolean | null;
  lastFiredAt: number | null | undefined;
  due: DueStep[] | number;
  timeZone: string;
  everyMin?: number;
  /** FORK 2026-12-13: the area has a standing job, which fires on its interval with no step due. */
  standing?: boolean;
}): ReminderVerdict;
export interface StandingJob {
  text: string;
  path: string;
}
export declare function standingJobFile(deskFile: string, area: string): string;
export declare function readStandingJob(deskFile: string, area: string): StandingJob | null;
export declare function isPayPerTokenId(id: string): boolean;
export declare function reminderMessage(input: {
  due: DueStep[];
  text: string;
  mdPath: string;
  job?: StandingJob | null;
  metered?: string;
  sweep?: { area: string; groups: import("./stuck-guard.mjs").StuckGroups; cli: string } | null;
}): string;
export declare function rootedAreas(desk: unknown): { id: string; name: string; rootKey: string }[];
export type ReminderPass = {
  area: string;
  fire: boolean;
  why?: ReminderWhy | "send-failed";
  steps?: number;
  /** true when the fire carried the area's standing job. */
  job?: boolean;
};
export declare function startReminderLoop(opts: {
  log?: (line: string) => void;
  callGateway: (req: {
    method: string;
    params: Record<string, unknown>;
    timeoutMs?: number;
  }) => Promise<unknown>;
  liveness: { at(now: number): LiveOf; refresh?(now?: number): Promise<void> };
  deskFile?: string;
  timeZone?: string;
  everyMs?: number;
  firstMs?: number;
  now?: () => number;
  /** "provider/model" → billed per token? Default isPayPerTokenId; the plugin passes the gateway's rule. */
  isMetered?: (id: string) => boolean;
  /** FORK 2026-12-14 (stuck guard): the ticket tool's path, named in the sweep's instructions. */
  ticketCli?: string;
}): { tick(): Promise<ReminderPass[]>; stop(): void };
export declare const TICKET_CLI: string;
/** FORK 2026-12-14 (stuck guard): the blue sweep into an area's root, at once, on his order. */
export declare function sweepNow(opts: {
  area: string;
  callGateway: (req: {
    method: string;
    params: Record<string, unknown>;
    timeoutMs?: number;
  }) => Promise<unknown>;
  liveness: { at(now: number): LiveOf; refresh?(now?: number): Promise<void> };
  deskFile?: string;
  now?: number;
  ticketCli?: string;
}): Promise<{
  ok: boolean;
  area: string;
  stuck?: number;
  sent?: boolean;
  rootKey?: string;
  why?: string;
}>;
