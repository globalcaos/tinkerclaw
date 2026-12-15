import type { BringUpCandidate } from "./bring-up.mjs";
import type { FeedCard } from "./task-cards.mjs";

export type BringUpSource = "task" | "decision" | "zen";
export type SourcedCandidate = BringUpCandidate & { source: BringUpSource; sourceId: string };
export type PendingDecisionItem = {
  id: string;
  area: string;
  ticket: string;
  title: string;
  before?: string | null;
  at?: string;
  state?: "open" | "answered" | "dropped" | "dismissed";
};
export declare const SOURCE_LIMITS: Readonly<{
  resultFreshMs: number;
  zenDecisionFreshMs: number;
  zenWindowMs: number;
  zenRows: number;
}>;
export declare function zenTopicOfHref(href: string | null | undefined): string;
export declare function fromTaskCard(card: FeedCard, opts: { now: number }): SourcedCandidate;
export declare function fromDecision(
  item: PendingDecisionItem,
  opts: { objective?: string; area?: string },
): SourcedCandidate;
export declare function readZenRows(zenDbPath: string, now: number): Promise<Record<string, unknown>[]>;
export declare function fromZenRow(
  row: Record<string, unknown>,
  opts: { zenArea: string; link?: { objective: string; area: string; private: boolean } | null; now: number },
): SourcedCandidate;
export declare function collectBringUps(input: {
  cards?: FeedCard[];
  decisions?: PendingDecisionItem[];
  now: number;
  /** Absolute path of a local Zen Mail SQLite ($ZEN_MAIL_DATA/zen.db, default ~/.local/share/zen-mail/zen.db). */
  zenDbPath?: string;
  zenArea?: string;
  /** Receives only codes ("bring-up-sources: zen-unavailable" | "bring-up-sources: zen-schema"). */
  log?: (line: string) => void;
}): Promise<SourcedCandidate[]>;
