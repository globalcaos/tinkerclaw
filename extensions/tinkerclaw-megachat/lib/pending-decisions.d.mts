// Types for the part of pending-decisions.mjs the TS plugin entry uses (the store stays plain JS so the ticket
// tool and the page server load it without a build).
import type { IncomingMessage, ServerResponse } from "node:http";
export interface PendingApi {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  pageOpened(page: { res: ServerResponse; seat?: string | null }): void;
  close(): void;
}
export declare function createPendingApi(opts: {
  deskFileForSeat: (seat: string | null) => string | null;
  seatOf: (req: IncomingMessage) => string | null;
  log?: (line: string) => void;
  pollMs?: number;
  debounceMs?: number;
}): PendingApi;
export declare function pendingDirFor(deskFile: string): string;
export declare function addItem(
  dir: string,
  input: unknown,
  now: number,
): { ok: boolean; why?: string };
/** FORK 2026-12-17 (clear-carry.ts): an area's items, and the open ones in panel order. */
export interface PendingItem {
  id: string;
  title: string;
  state: string;
  before?: string | null;
  at?: string;
}
export declare function readArea(dir: string, areaId: string): { v: 1; items: PendingItem[] };
export declare function sortOpen(items: PendingItem[]): PendingItem[];
