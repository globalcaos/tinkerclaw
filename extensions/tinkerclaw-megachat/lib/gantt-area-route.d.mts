// Types for gantt-area-route.mjs (plain JS so the page server, a node script, loads it without a build;
// declared here so the TS plugin entry can import it typed).
import type { IncomingMessage, ServerResponse } from "node:http";
export declare const GANTT_AREA_RANGES: ReadonlySet<string>;
export declare const GANTT_AREA_ACTION: string;
export declare function ganttAreaDir(home?: string): string;
export interface GanttAreaGate {
  root: string;
  open: (req: IncomingMessage) => boolean;
  pageCaller: (req: IncomingMessage) => boolean;
  owner: (req: IncomingMessage) => boolean | Promise<boolean>;
  log?: (line: string, err?: unknown) => void;
}
export declare function handleGanttArea(
  area: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  opts: GanttAreaGate,
): Promise<void>;
