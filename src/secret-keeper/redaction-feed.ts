// Unit 2.6 (turn 07): what the Tinker page needs to know about the Secret Keeper, read-only and without any value.
//
// FOR: the `keeper.status` gateway method. (1) Is the ingest filter on (so the composer can say what happens to a
//      pasted key)? (2) Did the scrubber redact anything in this session's transcript since the page last asked (so
//      an open tab reloads its history and drops its cached copy without a manual reload)?
// DERIVED: 2026-11-28. The scrubber appends one ledger line per redacted value to `<state_dir>/ledger.tsv`
//      (scrubber/scrubberd.py write_ledger: time, store, location, handle, rule, class, writer, verb); the location
//      starts with the transcript path, whose file name is the session id. state_dir comes from the same config file
//      the scrubber reads (~/.config/keeper/scrubber.json, or $KEEPER_CONFIG), default ~/.local/state/keeper.
// CHANGE: the cursor is a byte offset into the ledger; a ledger shorter than the cursor (rotated) is read from 0.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { INGEST_SWITCH_ENV, KEEPER_CONFIG_ENV, keeperPaths } from "./ingest.js";

const MAX_READ = 4 * 1024 * 1024;

export function redactionLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  const file =
    env[KEEPER_CONFIG_ENV] || path.join(os.homedir(), ".config", "keeper", "scrubber.json");
  let stateDir = path.join(os.homedir(), ".local", "state", "keeper");
  try {
    const cfg = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof cfg.state_dir === "string" && cfg.state_dir.trim()) {
      stateDir = cfg.state_dir.startsWith("~/")
        ? path.join(os.homedir(), cfg.state_dir.slice(2))
        : cfg.state_dir;
    }
  } catch {
    // no config: the default state folder
  }
  return path.join(stateDir, "ledger.tsv");
}

/** The ingest filter acts only with the switch on AND a recipients file (the same rule as ingest.ts). */
export function ingestActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[INGEST_SWITCH_ENV] === "1" && fs.existsSync(keeperPaths().recipients);
}

/**
 * Lines appended after `cursor` that redacted something in the transcript of `sessionId`.
 * No cursor: answers the current end, so the first call never reports old history.
 */
export function redactionStatus(params: {
  sessionId?: string | null;
  cursor?: number | null;
  ledgerPath?: string;
}): { cursor: number; redacted: number } {
  const ledger = params.ledgerPath ?? redactionLedgerPath();
  let size = 0;
  try {
    size = fs.statSync(ledger).size;
  } catch {
    return { cursor: 0, redacted: 0 };
  }
  const cursor = typeof params.cursor === "number" && params.cursor >= 0 ? params.cursor : null;
  if (cursor === null || !params.sessionId) {
    return { cursor: size, redacted: 0 };
  }
  const start = cursor > size ? 0 : cursor;
  const len = Math.min(size - start, MAX_READ);
  if (len <= 0) {
    return { cursor: size, redacted: 0 };
  }
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(ledger, "r");
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = buf.toString("utf8");
  const end = text.lastIndexOf("\n") + 1; // a half-written last line is read next time
  let redacted = 0;
  for (const line of text.slice(0, end).split("\n")) {
    const f = line.split("\t");
    if (
      f.length >= 8 &&
      f[7] === "redacted" &&
      path.basename(f[2].split(/[@#!]/)[0]) === `${params.sessionId}.jsonl`
    ) {
      redacted += 1;
    }
  }
  return { cursor: start + Buffer.byteLength(text.slice(0, end), "utf8"), redacted };
}
