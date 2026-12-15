export type BringUpKind = "result" | "blocker" | "decision" | "deadline" | "progress" | "routine";
export type BringUpCandidate = {
  objective: string;
  revision: number;
  kind: BringUpKind;
  area: string;
  title: string;
  consequence?: string;
  verified?: boolean;
  ownerOnly?: boolean;
  before?: number;
  expiresAt?: number;
  notBefore?: number;
  leadMs?: number;
  private?: boolean;
  answered?: boolean;
  muted?: boolean;
  phoneAuthorized?: boolean;
};
export type BringUpChat = { sessionKey: string; area: string; private: boolean; naturalBreak: boolean };
export type BringUpLedger = {
  v: 1;
  open: { objective: string; at: number } | null;
  objectives: Record<
    string,
    { latest: number; at: number; glimpsed?: number; glimpsedAt?: number; glimpsedIn?: string; reminded?: number; acked?: number; phoned?: number; decision?: number }
  >;
};
export type BringUpReason =
  | "stale"
  | "answered"
  | "expired"
  | "muted"
  | "routine"
  | "acknowledged"
  | "glimpsed"
  | "deferred"
  | "snoozed"
  | "eligible";
export type BringUpResult = {
  say: { objective: string; revision: number; sessionKey: string; line: string } | null;
  phone: { objective: string; revision: number } | null;
  persist: { objective: string; revision: number; area: string; title: string; before: number | null }[];
  resolve: string[];
  why: Record<string, BringUpReason>;
  ledger: BringUpLedger;
};
export const BRING_UP_DEFAULTS: Readonly<{ leadMs: number; quietMs: number; phoneLeadMs: number; keepMs: number; timeZone: string }>;
export function isMeaningful(c: BringUpCandidate): boolean;
export function whenWords(ms: number, timeZone?: string): string;
export function lineFor(c: BringUpCandidate, chat: BringUpChat, opts?: { timeZone?: string; areaName?: (area: string) => string }): string;
export function acknowledge(ledger: BringUpLedger | null | undefined, objective: string, revision: number, now: number): BringUpLedger;
export function selectBringUp(input: {
  candidates?: BringUpCandidate[];
  ledger?: BringUpLedger | null;
  chat: BringUpChat;
  now: number;
  opts?: Partial<typeof BRING_UP_DEFAULTS> & { areaName?: (area: string) => string };
}): BringUpResult;
export function localTimeMs(date: string, hh: number, mm: number, timeZone?: string): number | null;
export function fromZenTopic(
  row: Record<string, unknown>,
  opts: { area: string; senderMuted?: boolean; alertsAllowed?: boolean; timeZone?: string },
): BringUpCandidate;
