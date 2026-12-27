// Types for lib/task-cards-api.mjs (the Tasks panel's routes; plain JS so the page server loads it without a build).
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Family, LiveOf } from "./task-cards.mjs";
export declare const TASKS_ROUTES: readonly [
  "/api/tasks",
  "/api/tasks/seen",
  "/api/tasks/dismiss",
  "/api/tasks/restore",
  "/api/tasks/discussed",
  "/api/tasks/reminder",
];
export interface TasksApi {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  pageOpened(page: { res: ServerResponse; seat?: string | null }): void;
  close(): void;
}
export declare function createTasksApi(opts: {
  deskFileForSeat: (seat: string | null) => string | null;
  seatOf: (req: IncomingMessage) => string | null;
  log?: (line: string) => void;
  home?: string;
  longjobRoot?: string;
  sessionsFile?: string;
  domainsDir?: string;
  topicsDir?: string;
  pollMs?: number;
  debounceMs?: number;
}): TasksApi;
export declare function createLiveness(opts?: {
  home?: string;
  sessionsFile?: string;
  longjobRoot?: string;
  minionJobs?: () => Promise<Set<string>>;
}): { parses: number; at(now: number): LiveOf; refresh(now?: number): Promise<void> };
export declare function bookAreas(desk: unknown): { id: string; name: string }[];
export declare function parseTopics(doc: unknown): Record<string, string> | null;
export declare function parseDomains(
  doc: unknown,
): { domains: Family[]; lanes: Record<string, string> } | null;
