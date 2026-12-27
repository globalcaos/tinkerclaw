export type UiStateTab = Record<string, unknown>;
export type ClosedTabs = Record<string, number>;
export type SeenMap = Record<string, { s: number; f?: number }>;

export type UiState = {
  closedTabs?: ClosedTabs;
  collapsed: Record<string, boolean>;
  flags: Record<string, boolean>;
  choices: Record<string, string>;
  tabs?: UiStateTab[];
};

export const MAX_TABS: number;
export const MAX_CLOSED_TABS: number;
export const TAB_SEEN_CHOICE: string;
export const AREA_BOOK_CHOICE: string;

export function isPlainObject(v: unknown): v is Record<string, unknown>;
export function pickTyped(src: Record<string, unknown>, kind: string): Record<string, unknown>;
export function pickTabs(v: unknown): UiStateTab[] | undefined;
export function unionClosedTabs(...maps: unknown[]): ClosedTabs;
export function withoutClosedTabs<T extends UiStateTab>(tabs: T[], closed: ClosedTabs): T[];
export function parseSeenMap(raw: unknown): SeenMap;
export function mergeSeenMaps(...maps: SeenMap[]): SeenMap;
export function seenRaised(before: SeenMap, after: SeenMap): string[];
export function serializeSeenMap(map: SeenMap): string;
export function parseBook(raw: unknown): Record<string, unknown> | null;
export function keepMissingBookFields(
  beforeRaw: unknown,
  afterRaw: unknown,
): { raw: string; fields: string[] } | null;
export function areaBookAt(raw: unknown): number;
export function sanitize(src: Record<string, unknown>): UiState;
export function uiStatePostError(parsed: unknown): string | null;
export function mergeUiStatePost(
  current: UiState,
  parsed: Record<string, unknown>,
): {
  snapshot: UiState;
  sentTabs: UiStateTab[] | undefined;
  seenBefore: SeenMap;
  seenAfter: SeenMap;
  bookBefore: string | undefined;
  keptBook: { raw: string; fields: string[] } | null;
};
