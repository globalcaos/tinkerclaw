// The ingest filter (plan 4.6, unit 2.5): a secret that arrives in an inbound message becomes a handle before the
// model, the transcript or any database sees it, and its value is encrypted to the keeper's recipients.
//
// FOR: the earliest point of the chain. A pasted key that never reaches the transcript needs no scrubbing and, once
//      it has not reached the provider either, no rotation.
// DERIVED: 2026-11-27, turn 04 of the Secret Keeper build. The encryption, the spool and the record follow
//      scrubber/adopt.py (the same recipients file, the same `age` program, the same Appendix C record fields).
// CHANGE: this module is DORMANT. It does nothing, reads nothing and logs nothing unless BOTH hold:
//        1. the switch TINKERCLAW_KEEPER_INGEST is "1" in the process environment, and
//        2. the recipients file exists (default /etc/keeper/recipients.txt, written by unit 1.4; the path and the
//           spool come from ~/.config/keeper/scrubber.json when it names them, see keeperPaths()).
//      The switch name is a proposal; the master decides whether it becomes a plugin config key.
//
// What it changes: D2 findings only (provider formats with a known shape). D3 ("looks like a password") stays out:
// the false-alarm rate of D3 on real stores is not measured yet (master decision 4, turn 03). The value never
// touches disk unencrypted: it goes to `age` on its standard input and the cipher text comes back on its standard
// output. A failure to adopt leaves the marker `<redacted:RULE>` in the text, never the raw value, and logs a line
// that holds no value.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detect } from "./detect.js";
import { redactionMarker } from "./redact.js";

export const INGEST_SWITCH_ENV = "TINKERCLAW_KEEPER_INGEST";
export const KEEPER_RECIPIENTS_PATH = "/etc/keeper/recipients.txt";
export const KEEPER_SPOOL_PATH = "/var/lib/keeper/spool";
export const KEEPER_CONFIG_ENV = "KEEPER_CONFIG";

/**
 * The recipients file and the spool, from the ONE config the scrubber also reads (scrubber/keeperconf.py:
 * ~/.config/keeper/scrubber.json, or the path in $KEEPER_CONFIG). Read only while the filter is on. A missing file
 * means the defaults; an unreadable one is logged once (no value) and also means the defaults.
 */
export function keeperPaths(): { recipients: string; spool: string } {
  const file =
    process.env[KEEPER_CONFIG_ENV] || path.join(os.homedir(), ".config", "keeper", "scrubber.json");
  let cfg: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") {
        cfg = parsed as Record<string, unknown>;
      }
    } catch {
      logFailure("the keeper config is not valid JSON; using the default recipients and spool");
    }
  }
  const pick = (v: unknown, fallback: string): string =>
    typeof v === "string" && v.trim()
      ? path.resolve(v.startsWith("~/") ? path.join(os.homedir(), v.slice(2)) : v)
      : fallback;
  return {
    recipients: pick(cfg.recipients, KEEPER_RECIPIENTS_PATH),
    spool: pick(cfg.spool, KEEPER_SPOOL_PATH),
  };
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const RECIPIENT_RE = /^age1[0-9a-z]{58}$/u;
const D2_ONLY: ReadonlySet<string> = new Set(["D2"]);
const MIN_DIGEST_LENGTH = 20; // plan 4.9 rule 5: no fingerprint of a value shorter than 20 characters

export type IngestOptions = {
  /** Overrides the environment switch (tests). */
  enabled?: boolean;
  recipientsPath?: string;
  spoolDir?: string;
  recordsPath?: string;
  ageBinary?: string;
};

let failures = 0;
function logFailure(reason: string): void {
  if (failures++ % 100 === 0) {
    console.error(`secret-keeper ingest: ${reason}`); // never carries a value
  }
}

function isOn(options: IngestOptions | undefined): boolean {
  return options?.enabled ?? process.env[INGEST_SWITCH_ENV] === "1";
}

function readRecipients(file: string): string[] | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null; // a missing file means the keeper is not installed: stay silent
  }
  const keys = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (keys.length < 2 || new Set(keys).size < 2 || !keys.every((k) => RECIPIENT_RE.test(k))) {
    logFailure("the recipients file does not hold two different age public keys");
    return [];
  }
  return keys;
}

function resolveAge(options: IngestOptions | undefined): string | null {
  const onPath = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.join(d, "age"));
  const candidates = [
    options?.ageBinary,
    process.env.AGE_BIN,
    ...onPath,
    path.join(os.homedir(), ".local/bin/age"),
    "/usr/bin/age",
    "/usr/local/bin/age",
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

function newHandleId(spool: string): string {
  for (let i = 0; i < 100; i += 1) {
    const bytes = crypto.randomBytes(8);
    const id = Array.from(bytes, (b) => ALPHABET[b & 31]).join("");
    if (!fs.existsSync(path.join(spool, `${id}.age`))) {
      return id;
    }
  }
  throw new Error("could not draw a fresh handle");
}

function writeAtomic(dir: string, name: string, data: Buffer): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const final = path.join(dir, name);
  const tmp = `${final}.tmp`;
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o600,
  );
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, final);
}

function serviceGuess(rule: string): string {
  return rule.replace(/^d[23]-/u, "");
}

/** Encrypts one value to every recipient, spools it, writes the record, returns the handle text. Throws without a value. */
function adopt(
  value: string,
  rule: string,
  recipients: string[],
  options: IngestOptions | undefined,
): string {
  const age = resolveAge(options);
  if (!age) {
    throw new Error("age is not installed");
  }
  const spool = options?.spoolDir ?? keeperPaths().spool;
  const args = recipients.flatMap((r) => ["-r", r]);
  const run = spawnSync(age, args, { input: Buffer.from(value, "utf8") });
  if (
    run.status !== 0 ||
    !run.stdout?.subarray(0, 21).equals(Buffer.from("age-encryption.org/v1"))
  ) {
    throw new Error("age could not encrypt");
  }
  const id = newHandleId(spool);
  writeAtomic(spool, `${id}.age`, run.stdout);
  const crown = new Set([
    "d2-stripe-live",
    "d2-pem-private-key",
    "d2-github-token",
    "d2-github-fine-grained",
    "d2-gitlab",
    "d2-tailscale",
    "d2-npm",
  ]);
  const record = {
    kind: "adoption",
    handle: id,
    tier_guess: crown.has(rule) ? "B" : "A",
    service_guess: serviceGuess(rule),
    detector: rule,
    first_seen: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
    sightings: 1,
    // Caught at the gateway's entry, before the model: it has not reached the provider or git. Whether it reached the
    // channel it came through (WhatsApp, Teams) is not known here.
    reached_provider: "no",
    reached_git: "no",
    reached_whatsapp: "unknown",
    exposed_to_jarvis: "no",
    status: "new",
    needs_rotation: "unknown",
    digest:
      value.length >= MIN_DIGEST_LENGTH
        ? crypto.createHash("sha256").update(value).digest("hex").slice(0, 12)
        : null,
    length_class: "handle",
    store: "ingest",
  };
  const recordsPath = options?.recordsPath ?? path.join(spool, "records.jsonl");
  const fd = fs.openSync(
    recordsPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
    0o600,
  );
  try {
    fs.writeSync(fd, `${JSON.stringify(record)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return `[[SECRET:${id}]]`;
}

type Group = { rule: string; start: number; end: number };

/**
 * Replaces every D2 finding of `text` by a handle. `memo` maps a value to its handle so the same secret found in
 * several fields of one message is adopted once. Returns `text` itself when nothing is found or the filter is off.
 */
export function filterInboundText(
  text: string,
  options?: IngestOptions,
  memo?: Map<string, string>,
): string {
  if (!isOn(options) || typeof text !== "string" || text.length < 8) {
    return text;
  }
  const recipientsPath = options?.recipientsPath ?? keeperPaths().recipients;
  const recipients = readRecipients(recipientsPath);
  if (recipients === null) {
    return text;
  }
  const spans = detect(text, undefined, D2_ONLY);
  if (spans.length === 0) {
    return text;
  }
  const groups: Group[] = [];
  for (const s of spans) {
    const last = groups[groups.length - 1];
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
    } else {
      groups.push({ ...s });
    }
  }
  const points = Array.from(text); // spans are in code points
  let out = "";
  let pos = 0;
  for (const g of groups) {
    const value = points.slice(g.start, g.end).join("");
    let fill = memo?.get(value);
    if (fill === undefined) {
      try {
        if (recipients.length === 0) {
          throw new Error("no usable recipients");
        }
        fill = adopt(value, g.rule, recipients, options);
      } catch (err) {
        logFailure(`adoption failed (${err instanceof Error ? err.message : "error"})`);
        fill = redactionMarker(g.rule);
      }
      memo?.set(value, fill);
    }
    out += points.slice(pos, g.start).join("") + fill;
    pos = g.end;
  }
  return out + points.slice(pos).join("");
}

const CONTEXT_TEXT_FIELDS = [
  "Body",
  "BodyForAgent",
  "BodyForCommands",
  "RawBody",
  "CommandBody",
  "Transcript",
  "ThreadStarterBody",
  "ThreadHistoryBody",
  "ReplyToBody",
] as const;

/**
 * The same filter over the text fields of an inbound message context (the object every channel hands to the
 * dispatcher), the untrusted-context list and the group history bodies. Changes the fields in place and returns the context. Off: returns it untouched, reads nothing.
 */
export function filterInboundContext<T extends Record<string, unknown>>(
  ctx: T,
  options?: IngestOptions,
): T {
  if (!isOn(options)) {
    return ctx;
  }
  const memo = new Map<string, string>();
  const bag = ctx as Record<string, unknown>;
  for (const field of CONTEXT_TEXT_FIELDS) {
    const v = bag[field];
    if (typeof v === "string") {
      bag[field] = filterInboundText(v, options, memo);
    }
  }
  const untrusted = bag.UntrustedContext;
  if (Array.isArray(untrusted)) {
    bag.UntrustedContext = untrusted.map((entry) =>
      typeof entry === "string" ? filterInboundText(entry, options, memo) : entry,
    );
  }
  // Earlier messages of a group, carried beside the new one (WhatsApp builds it from its in-memory buffer, raw).
  const history = bag.InboundHistory;
  if (Array.isArray(history)) {
    // a copy per entry: the buffer the entries come from is shared with the channel, and must keep its own objects
    bag.InboundHistory = history.map((entry) => {
      const body =
        entry && typeof entry === "object" ? (entry as { body?: unknown }).body : undefined;
      return typeof body === "string"
        ? Object.assign({}, entry, { body: filterInboundText(body, options, memo) })
        : entry;
    });
  }
  return ctx;
}
