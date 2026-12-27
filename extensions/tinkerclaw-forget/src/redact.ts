/**
 * Find and redact one file, byte-exact everywhere else.
 *
 * The file is read in chunks and split on "\n". A line that does not match is copied as raw bytes,
 * so formatting, CRLF and a missing last newline all survive. A line that matches is decoded, the
 * fact replaced with the token, and, when the line was JSON before, parsed again: a replacement
 * that would break a JSONL record falls back to rewriting its string values one by one, and a line
 * that still cannot be cleaned is kept and counted as `unredacted` (the receipt says "failed").
 *
 * Writes go to a temp file beside the original and replace it with one rename. If the original
 * changed while it was being read (a live transcript), the pass starts over, up to three times.
 * There is no backup copy: a backup of a forgotten fact is one more copy of it.
 */

import { randomBytes } from "node:crypto";
import { constants as fsConstants, renameSync, statSync } from "node:fs";
import { chmod, open, readFile, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { FactMatcher } from "./matcher.js";

const CHUNK_BYTES = 1 << 20;
const SNIFF_BYTES = 8192;
const MAX_ATTEMPTS = 3;
const JSON_FILE_VALIDATE_MAX_BYTES = 64 << 20;
/** The longest line held in memory. A file with a longer one that holds the fact is left as it is. */
const MAX_LINE_BYTES = 64 << 20;
const NEWLINE = Buffer.from("\n");
/**
 * The temp files of redactFile, today's names and those of before 2026-12-22. A gateway that is killed
 * leaves the one it was writing beside the file, with every copy it had not cleaned yet.
 */
export const FORGET_TMP_RE = /\.forget-[0-9a-f]+\.tmp$/;

export type FileKind = "text" | "binary";

export type RedactOutcome = {
  /** Lines that held the fact. */
  lines: number;
  /** Matches replaced (or, on a dry run, that would be). */
  copies: number;
  /** Lines that held it and could not be cleaned safely. */
  unredacted: number;
  /** The file was rewritten. */
  wrote: boolean;
};

/** A NUL byte in the first 8 KB marks a binary store (SQLite, vectors); text never has one. */
export async function sniffKind(path: string): Promise<FileKind> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    return buf.subarray(0, bytesRead).includes(0) ? "binary" : "text";
  } finally {
    await fh.close();
  }
}

/**
 * One read of the file: its kind (from the first 8 KB) and whether its raw bytes hold the fact.
 * Chunks overlap by the longest possible match. A binary store over `maxBinaryBytes` is not read
 * past its first chunk (`holds: null`).
 */
export async function scanFile(
  path: string,
  matcher: FactMatcher,
  maxBinaryBytes = Number.POSITIVE_INFINITY,
): Promise<{ kind: FileKind; holds: boolean | null }> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(CHUNK_BYTES);
    let carry = "";
    let pos = 0;
    let kind: FileKind = "text";
    // Keeps a multi-byte character whole when a chunk edge cuts it.
    const decoder = new StringDecoder("utf8");
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, pos);
      if (bytesRead <= 0) {
        return { kind, holds: false };
      }
      if (pos === 0) {
        kind = buf.subarray(0, Math.min(bytesRead, SNIFF_BYTES)).includes(0) ? "binary" : "text";
        if (kind === "binary" && (await fh.stat()).size > maxBinaryBytes) {
          return { kind, holds: null };
        }
      }
      const text = carry + decoder.write(buf.subarray(0, bytesRead));
      if (matcher.scan.test(text)) {
        return { kind, holds: true };
      }
      carry = text.slice(-matcher.maxBytes);
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
}

/** True when the file's raw bytes hold the fact anywhere. */
export async function fileHolds(path: string, matcher: FactMatcher): Promise<boolean> {
  return (await scanFile(path, matcher)).holds === true;
}

function deepReplace(value: unknown, re: RegExp, token: string): unknown {
  if (typeof value === "string") {
    return value.replace(re, token);
  }
  if (Array.isArray(value)) {
    return value.map((v) => deepReplace(v, re, token));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k.replace(re, token)] = deepReplace(v, re, token);
    }
    return out;
  }
  return value;
}

function parses(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

function countMatches(text: string, re: RegExp): number {
  return [...text.matchAll(re)].length;
}

/** One matching line → its clean form, or null when it cannot be cleaned without breaking it. */
function cleanLine(line: string, matcher: FactMatcher, token: string): string | null {
  const replaced = line.replace(matcher.replace, token);
  const trimmed = line.trimStart();
  const jsonish = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (!jsonish || parses(replaced) || !parses(line)) {
    return matcher.scan.test(replaced) ? null : replaced;
  }
  // The fact was a bare JSON value ({"phone":600111222}): the token goes in as a string.
  const quoted = line.replace(matcher.replace, JSON.stringify(token));
  if (parses(quoted) && !matcher.scan.test(quoted)) {
    return quoted;
  }
  const walked = JSON.stringify(deepReplace(JSON.parse(line), matcher.replace, token));
  return matcher.scan.test(walked) ? null : walked;
}

/** One write may take fewer bytes than it was given (a disk that fills up): go on until all are in. */
async function writeAll(fh: FileHandle, data: Buffer): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await fh.write(data, done, data.length - done);
    if (bytesWritten === 0) {
      throw new Error("the disk took no more bytes");
    }
    done += bytesWritten;
  }
}

/** One read of the file; its clean copy goes to `tmp`, or nowhere when that is null. */
async function onePass(
  path: string,
  matcher: FactMatcher,
  token: string,
  tmp: string | null,
): Promise<RedactOutcome> {
  const outcome: RedactOutcome = { lines: 0, copies: 0, unredacted: 0, wrote: false };
  let dst: FileHandle | null = null;
  const queued: Buffer[] = [];
  let queuedBytes = 0;
  const flush = async () => {
    if (dst && queued.length > 0) {
      await writeAll(dst, Buffer.concat(queued));
    }
    queued.length = 0;
    queuedBytes = 0;
  };
  const src = await open(path, "r");
  try {
    if (tmp) {
      dst = await open(
        tmp,
        // A new file or none: never through a file or link that waits under this name.
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      );
    }
    const buf = Buffer.alloc(CHUNK_BYTES);
    let pending: Buffer = Buffer.alloc(0);
    let pos = 0;
    const handle = (line: Buffer, eol: boolean) => {
      let out: Buffer = line;
      const text = line.toString("utf8");
      if (matcher.scan.test(text)) {
        const copies = countMatches(text, matcher.replace);
        outcome.lines += 1;
        outcome.copies += Math.max(copies, 1);
        const clean = cleanLine(text, matcher, token);
        if (clean === null) {
          outcome.unredacted += 1;
        } else {
          out = Buffer.from(clean, "utf8");
        }
      }
      if (dst) {
        queued.push(eol ? Buffer.concat([out, NEWLINE]) : out);
        queuedBytes += out.length + 1;
      }
    };
    for (;;) {
      const { bytesRead } = await src.read(buf, 0, CHUNK_BYTES, pos);
      if (bytesRead <= 0) {
        break;
      }
      pos += bytesRead;
      let data = Buffer.concat([pending, buf.subarray(0, bytesRead)]);
      let nl = data.indexOf(0x0a);
      while (nl >= 0) {
        handle(data.subarray(0, nl), true);
        data = data.subarray(nl + 1);
        nl = data.indexOf(0x0a);
      }
      pending = Buffer.from(data);
      if (pending.length > MAX_LINE_BYTES) {
        throw new Error(`a line longer than ${MAX_LINE_BYTES >> 20} MB`);
      }
      if (queuedBytes >= CHUNK_BYTES) {
        await flush();
      }
    }
    if (pending.length > 0) {
      handle(pending, false);
    }
    await flush();
  } finally {
    await src.close();
    await dst?.close();
  }
  return outcome;
}

/**
 * Redact every copy of the fact in one text file. `dryRun` counts and writes nothing. A file that
 * does not hold it is never rewritten. A link is followed: the file behind it is cleaned, and the
 * link stays a link.
 */
export async function redactFile(
  path: string,
  matcher: FactMatcher,
  token: string,
  opts: { dryRun: boolean },
): Promise<RedactOutcome> {
  const file = await realpath(path); // a link stays a link: its target is rewritten
  for (let attempt = 1; ; attempt += 1) {
    const before = await stat(file);
    const tmp = opts.dryRun
      ? null
      : join(dirname(file), `.forget-${randomBytes(8).toString("hex")}.tmp`);
    try {
      const outcome = await onePass(file, matcher, token, tmp);
      if (!tmp || outcome.lines === 0 || outcome.lines === outcome.unredacted) {
        return outcome;
      }
      if (file.endsWith(".json") && before.size <= JSON_FILE_VALIDATE_MAX_BYTES) {
        const [was, now] = await Promise.all([readFile(file, "utf8"), readFile(tmp, "utf8")]);
        if (parses(was) && !parses(now)) {
          return { ...outcome, unredacted: outcome.lines };
        }
      }
      await chmod(tmp, before.mode & 0o7777);
      // FORK 2026-12-24: the check and the swap run in one go. With an await between them, a turn that a live chat
      // added there went away with the old file.
      const after = statSync(file);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        if (attempt >= MAX_ATTEMPTS) {
          return { ...outcome, unredacted: outcome.lines };
        }
        continue;
      }
      renameSync(tmp, file);
      return { ...outcome, wrote: true };
    } finally {
      // However this attempt ended, no copy of the file stays behind (a renamed one is gone already).
      if (tmp) {
        await rm(tmp, { force: true });
      }
    }
  }
}
