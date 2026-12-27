import type { IncomingMessage, ServerResponse } from "node:http";

export const BASE_CSP: string;
export const CSP_REPORT_PATH: string;
export const MAX_CSP_REPORT_BODY: number;

export function fullCsp(nonce: string): string;
export function applyPageCsp(res: Pick<ServerResponse, "setHeader">, setting: unknown): string;
export function cspReportText(body: unknown): string | null;
export function createCspReportHandler(
  log: (line: string) => void,
  opts?: { perMinute?: number; now?: () => number },
): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
