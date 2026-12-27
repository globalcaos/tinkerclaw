/**
 * Walk the roots, find every file that holds the fact, and (unless dry) redact the text ones.
 *
 * Every file is read once as raw bytes in 1 MB chunks with awaits between them, so the gateway's
 * event loop keeps turning (290 MB/s on a Raspberry Pi 5, measured 2026-10-25 over 1.5 GB of
 * transcripts). Text files that hold it go through redactFile; binary stores are only reported,
 * because nothing here can rewrite a SQLite page safely; their owners rebuild them (indexes.ts).
 */

import type { Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { FactMatcher } from "./matcher.js";
import {
  ARCHIVE_EXT_RE,
  ownerRoot,
  placeOf,
  realPathOf,
  SKIP_DIRS,
  SKIP_EXT_RE,
  type PlaceId,
  type Root,
} from "./places.js";
import { FORGET_TMP_RE, redactFile, scanFile, type FileKind } from "./redact.js";

export type FoundFile = {
  path: string;
  place: PlaceId;
  kind: FileKind;
  size: number;
  /** Text files: lines and copies found (dry) or redacted. */
  lines?: number;
  copies?: number;
  /** Text files: lines that held it and could not be cleaned. */
  unredacted?: number;
  /** The file was rewritten. */
  wrote?: boolean;
};

export type SkippedFile = {
  path: string;
  place: PlaceId;
  size: number;
  /** "unreadable": a file, or a folder with all that is in it, that the system does not open for this user. */
  why: "archive" | "too_large" | "unreadable";
};

export type SweepResult = {
  found: FoundFile[];
  /** Files and folders whose own name holds the fact. Nothing here renames them. */
  named: Array<{ path: string; place: PlaceId }>;
  skipped: SkippedFile[];
  /** Folders inside a root that are git repositories: their old versions can hold it too. */
  repos: string[];
  filesRead: number;
  bytesRead: number;
};

export type SweepOptions = {
  roots: readonly Root[];
  matcher: FactMatcher;
  token: string;
  dryRun: boolean;
  /** Binary stores larger than this are listed as not searched instead of read. */
  maxBinaryBytes: number;
  /** Only files modified at or after this time (epoch ms): the follow-up pass. */
  modifiedSince?: number;
  /** Folders never walked (the receipts). */
  excludeDirs?: readonly string[];
};

/** It is there and may hold the fact, so the receipt names it. What vanished meanwhile holds nothing. */
function isRefused(err: unknown): boolean {
  const { code } = err as NodeJS.ErrnoException;
  return code === "EACCES" || code === "EPERM";
}

/** Every file under the root, by its real path. */
async function* walk(
  root: Root,
  excludeDirs: ReadonlySet<string>,
  { repos, skipped }: SweepResult,
): AsyncGenerator<{ path: string; size: number; mtimeMs: number }> {
  const base = realPathOf(root);
  const top = await lstat(base).catch(() => null);
  if (!top) {
    return;
  }
  if (top.isFile()) {
    yield { path: base, size: top.size, mtimeMs: top.mtimeMs };
    return;
  }
  if (!top.isDirectory()) {
    return;
  }
  const stack = [base];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      const path = nameOf(root, dir);
      // Two roots can lead into it: the more specific one has named it already.
      if (isRefused(err) && !skipped.some((s) => s.path === path)) {
        const place = placeOf(root, relative(base, dir), "text");
        skipped.push({ path, place, size: 0, why: "unreadable" });
      }
      continue;
    }
    const has = (name: string) => entries.some((e) => e.name === name);
    // `.git` is a file in a worktree or a submodule. A mirror has none: these three lie in it.
    if (dir !== base && (has(".git") || (has("HEAD") && has("objects") && has("refs")))) {
      repos.push(dir);
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !excludeDirs.has(p) && (root.recurse ?? true)) {
          stack.push(p);
        }
        continue;
      }
      if (!e.isFile()) {
        continue; // symlinks and sockets: a symlink's target is swept where it really lives
      }
      const rel = relative(base, p);
      if (root.include && !root.include(rel)) {
        continue;
      }
      const st = await lstat(p).catch(() => null);
      if (st) {
        yield { path: p, size: st.size, mtimeMs: st.mtimeMs };
      }
    }
  }
}

/** The file as its root is configured: a link in that path stays in the name. */
function nameOf(root: Root, real: string): string {
  return join(root.path, relative(realPathOf(root), real));
}

/** The path down to the first folder or file whose name completes the fact, or null. */
function namedAfter(path: string, matcher: FactMatcher): string | null {
  if (!matcher.scan.test(path)) {
    return null;
  }
  for (let end = path.indexOf(sep, 1); end > 0; end = path.indexOf(sep, end + 1)) {
    if (matcher.scan.test(path.slice(0, end))) {
      return path.slice(0, end);
    }
  }
  return path;
}

/** Files read at once: overlaps disk reads with the regex work on the main thread. */
const CONCURRENCY = 4;

async function examine(
  opts: SweepOptions,
  root: Root,
  f: { path: string; size: number },
  result: SweepResult,
): Promise<void> {
  let scanned: Awaited<ReturnType<typeof scanFile>>;
  try {
    scanned = await scanFile(f.path, opts.matcher, opts.maxBinaryBytes);
  } catch (err) {
    if (isRefused(err)) {
      const place = placeOf(root, relative(realPathOf(root), f.path), "text");
      result.skipped.push({
        path: nameOf(root, f.path),
        place,
        size: f.size,
        why: "unreadable",
      });
    }
    return;
  }
  const { kind } = scanned;
  const place = placeOf(root, relative(realPathOf(root), f.path), kind);
  const path = nameOf(root, f.path);
  if (scanned.holds === null) {
    result.skipped.push({ path, place, size: f.size, why: "too_large" });
    return;
  }
  result.filesRead += 1;
  result.bytesRead += f.size;
  if (!scanned.holds) {
    return;
  }
  if (kind === "binary") {
    result.found.push({ path, place, kind, size: f.size });
    return;
  }
  try {
    const out = await redactFile(f.path, opts.matcher, opts.token, { dryRun: opts.dryRun });
    // Held in the raw bytes but on no single line: a match that spans a line break.
    result.found.push({
      path,
      place,
      kind,
      size: f.size,
      lines: Math.max(out.lines, 1),
      copies: Math.max(out.copies, 1),
      unredacted: out.lines === 0 ? 1 : out.unredacted,
      wrote: out.wrote,
    });
  } catch {
    result.found.push({
      path,
      place,
      kind,
      size: f.size,
      lines: 1,
      copies: 1,
      unredacted: 1,
    });
  }
}

export async function sweep(opts: SweepOptions): Promise<SweepResult> {
  const result: SweepResult = {
    found: [],
    named: [],
    skipped: [],
    repos: [],
    filesRead: 0,
    bytesRead: 0,
  };
  const begun = Date.now();
  const names = new Set<string>();
  const excludeDirs = new Set(
    await Promise.all((opts.excludeDirs ?? []).map((d) => realpath(d).catch(() => d))),
  );
  const seen = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  for (const root of opts.roots) {
    for await (const f of walk(root, excludeDirs, result)) {
      if (seen.has(f.path)) {
        continue;
      }
      seen.add(f.path);
      if (ownerRoot(opts.roots, f.path) !== root) {
        continue; // a more specific root owns it and has walked (or will walk) it
      }
      if (opts.modifiedSince !== undefined && f.mtimeMs < opts.modifiedSince) {
        continue;
      }
      for (const path of [nameOf(root, f.path), f.path]) {
        const name = namedAfter(path, opts.matcher);
        if (name && !names.has(name)) {
          names.add(name);
          result.named.push({
            path: name,
            place: placeOf(root, relative(realPathOf(root), f.path), "text"),
          });
        }
      }
      if (f.size === 0 || SKIP_EXT_RE.test(f.path)) {
        continue;
      }
      if (FORGET_TMP_RE.test(f.path) && f.mtimeMs > begun - 1000) {
        continue; // being written right now; an older one is what a killed gateway left behind
      }
      if (ARCHIVE_EXT_RE.test(f.path)) {
        // An archive is a frozen copy: a backup in a backup folder, an old version anywhere else.
        result.skipped.push({
          path: nameOf(root, f.path),
          place: root.place === "backups" ? "backups" : "old_versions",
          size: f.size,
          why: "archive",
        });
        continue;
      }
      const job: Promise<void> = examine(opts, root, f, result).finally(() => inFlight.delete(job));
      inFlight.add(job);
      if (inFlight.size >= CONCURRENCY) {
        await Promise.race(inFlight);
      }
    }
  }
  await Promise.all(inFlight);
  return result;
}
