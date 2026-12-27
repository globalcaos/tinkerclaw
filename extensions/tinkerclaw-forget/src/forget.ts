/**
 * One forget request, end to end: find every copy, redact what can be redacted, rebuild the
 * indexes from the clean files, count what git and the backups still hold, and hand back a receipt.
 *
 * Two steps, always. A call without `confirm` is a preview: it searches everything and changes
 * nothing. In apply mode the preview carries a one-time `confirm` code (15 minutes, kept in memory
 * only, bound to the same fact); passing it back redacts. A fuzzy match over every chat can hit
 * more than the owner meant, and the preview is where he sees that first.
 *
 * The request itself is a copy: the owner typed the fact, the tool call carries it, the reply may
 * repeat it. Those land in the chat record after the redaction, so the chat record is swept again
 * 1 and 10 minutes later for files changed since, and each pass is added to the receipt.
 */

import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { reposOf, searchHistory } from "./history.js";
import {
  purgeTranscriptIndexes,
  resyncMemoryIndexes,
  type GetMemoryManager,
  type IndexItem,
} from "./indexes.js";
import {
  buildMatcher,
  FactError,
  forgottenToken,
  normalizeFact,
  type FactMatcher,
} from "./matcher.js";
import {
  displayPath,
  realPathOf,
  resolveEngramBaseDir,
  resolveRoots,
  type PlaceId,
  type Root,
} from "./places.js";
import {
  buildPlaces,
  compactReceipt,
  formatReceipt,
  writeReceipt,
  type FollowUp,
  type Receipt,
  type ReceiptItem,
} from "./receipt.js";
import { fileHolds } from "./redact.js";
import { sweep, type SweepResult } from "./sweep.js";

export type ForgetMode = "off" | "preview" | "apply";

export type ForgetConfig = {
  mode: ForgetMode;
  extraRoots: string[];
  backupDirs: string[];
  /** Copies outside this machine the owner knows of (an encrypted cloud backup): listed, never reached. */
  remoteCopies: string[];
  claudeCode: boolean;
  gitHistory: boolean;
  maxBinaryScanMB: number;
};

export type ForgetEnv = {
  stateDir: string;
  home: string;
  workspaceDirs: string[];
  agentIds: string[];
  memoryExtraPaths: string[];
  autoMemoryDir: string | null;
  config: ForgetConfig;
  getMemoryManager: GetMemoryManager;
  now?: () => Date;
  /** Follow-up passes over the chat record after an apply, in ms. Tests pass []. */
  followUpDelaysMs?: readonly number[];
  log?: (msg: string) => void;
};

export type ForgetRequest = {
  fact?: unknown;
  variants?: unknown;
  label?: unknown;
  confirm?: unknown;
};

const CONFIRM_TTL_MS = 15 * 60_000;
const MAX_VARIANTS = 5;
const MAX_LABEL_CHARS = 80;
export const FOLLOW_UP_DELAYS_MS = [60_000, 600_000] as const;

/** Process-wide: register() runs several times per gateway process, the codes and queue must not split. */
type ForgetState = {
  pending: Map<string, { key: string; expires: number }>;
  queue: Promise<unknown>;
  /** The follow-up passes still to come, and those that run. */
  followUps: Set<DuePass>;
};
type FollowUpJob = {
  matcher: FactMatcher;
  token: string;
  fact: string;
  startedMs: number;
  /** Null when the receipt could not be saved: the passes run all the same. */
  receiptPath: string | null;
  dir: string;
  id: string;
};
type DuePass = {
  timer: ReturnType<typeof setTimeout>;
  env: ForgetEnv;
  job: FollowUpJob;
  /** Once its time has come: a stop waits for this one instead of starting another. */
  running?: Promise<void>;
};
const STATE_KEY = Symbol.for("openclaw.tinkerclaw-forget.state");
/** Read by total-recall: it drops its memoised event stores and packs when this moves. */
const FORGET_EPOCH_KEY = Symbol.for("openclaw.memory.forget-epoch");

function bumpForgetEpoch(): void {
  const g = globalThis as Record<symbol, number | undefined>;
  g[FORGET_EPOCH_KEY] = (g[FORGET_EPOCH_KEY] ?? 0) + 1;
}

export function forgetState(): ForgetState {
  const g = globalThis as Record<symbol, ForgetState | undefined>;
  g[STATE_KEY] ??= { pending: new Map(), queue: Promise.resolve(), followUps: new Set() };
  return g[STATE_KEY];
}

/** Every sweep runs alone: two passes renaming the same file would undo each other's redaction. */
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const state = forgetState();
  const next = state.queue.then(fn, fn);
  state.queue = next.catch(() => undefined);
  return next;
}

function parseVariants(raw: unknown): string[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new FactError("variants must be a list of strings");
  }
  if (raw.length > MAX_VARIANTS) {
    throw new FactError(`at most ${MAX_VARIANTS} variants`);
  }
  return raw.map(normalizeFact);
}

function parseLabel(raw: unknown, matcher: FactMatcher): string | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new FactError("label must be a string");
  }
  const label = raw.trim().slice(0, MAX_LABEL_CHARS);
  matcher.replace.lastIndex = 0;
  if (matcher.replace.test(label)) {
    matcher.replace.lastIndex = 0;
    throw new FactError("the label must describe the fact without containing it");
  }
  matcher.replace.lastIndex = 0;
  return label || undefined;
}

function factKey(fact: string, variants: readonly string[]): string {
  const norm = [fact, ...variants.toSorted()].map((s) => s.toLowerCase());
  return createHash("sha256").update(JSON.stringify(norm)).digest("hex");
}

function receiptId(now: Date): string {
  return `${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
}

function roots(env: ForgetEnv): { roots: Root[]; engramBaseDir: string } {
  const engramBaseDir = resolveEngramBaseDir(env.stateDir);
  return {
    engramBaseDir,
    roots: resolveRoots({
      stateDir: env.stateDir,
      home: env.home,
      workspaceDirs: env.workspaceDirs,
      memoryExtraPaths: env.memoryExtraPaths,
      autoMemoryDir: env.autoMemoryDir,
      engramBaseDir,
      claudeCode: env.config.claudeCode,
      extraRoots: env.config.extraRoots,
      backupDirs: env.config.backupDirs,
    }),
  };
}

/**
 * Live gateway transcripts that were redacted, by agent id: memory-core can index sessions too.
 * Only `<sessionId>.jsonl`: handing it a checkpoint copy or a prompt dump would index one more copy.
 */
function sessionFilesByAgent(stateDir: string, files: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const agentsDir = join(stateDir, "agents");
  for (const f of files) {
    const parts = relative(agentsDir, f).split(sep);
    if (
      parts.length === 3 &&
      parts[0] !== ".." &&
      parts[1] === "sessions" &&
      /^[^.]+\.jsonl$/.test(parts[2])
    ) {
      out.set(parts[0], [...(out.get(parts[0]) ?? []), f]);
    }
  }
  return out;
}

type Phase = {
  items: Map<PlaceId, ReceiptItem[]>;
  redacted: string[];
};

function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

function push(items: Map<PlaceId, ReceiptItem[]>, place: PlaceId, item: ReceiptItem) {
  items.set(place, [...(items.get(place) ?? []), item]);
}

function recordSweep(
  env: ForgetEnv,
  sw: SweepResult,
  apply: boolean,
  items: Phase["items"],
): string[] {
  const redacted: string[] = [];
  const mb = env.config.maxBinaryScanMB;
  for (const n of sw.named) {
    const what = `the name of ${displayPath(n.path, env.home)}`;
    push(items, n.place, {
      path: what,
      status: "out_of_reach",
      holds: true,
      detail: `${what} holds it, and nothing here renames a file or a folder: rename or delete it by hand`,
    });
  }
  for (const f of sw.found) {
    if (f.kind === "binary") {
      continue; // judged after the indexes are rebuilt
    }
    const path = displayPath(f.path, env.home);
    const bad = (f.unredacted ?? 0) > 0;
    if (f.wrote) {
      redacted.push(f.path);
    }
    push(items, f.place, {
      path,
      status: apply ? (bad ? "failed" : "done") : "found",
      copies: f.copies,
      detail: bad
        ? `${plural(f.unredacted ?? 0, "line")} in ${path} cannot be cleaned without breaking the file`
        : undefined,
    });
  }
  for (const s of sw.skipped) {
    const path = displayPath(s.path, env.home);
    const why: Record<typeof s.why, string> = {
      archive: "is an archive or encrypted bundle: it may hold it, and nothing here can open it",
      too_large: `is a ${Math.round(s.size / 1e6)} MB binary store, over the ${mb} MB cap: not searched`,
      unreadable: "is closed to this user: it may hold it, and it was not searched",
    };
    push(items, s.place, { path, status: "out_of_reach", detail: `${path} ${why[s.why]}` });
  }
  return redacted;
}

/** A file can be named after the fact, and the receipt never holds the fact: not in a path either. */
function hideFact(items: Phase["items"], matcher: FactMatcher, token: string): void {
  for (const it of [...items.values()].flat()) {
    it.path = it.path.replace(matcher.replace, token);
    it.detail = it.detail?.replace(matcher.replace, token);
  }
}

async function judgeBinaries(
  env: ForgetEnv,
  sw: SweepResult,
  matcher: FactMatcher,
  apply: boolean,
  items: Phase["items"],
): Promise<void> {
  for (const f of sw.found) {
    if (f.kind !== "binary") {
      continue;
    }
    const path = displayPath(f.path, env.home);
    // An index step may already have reported this file (the engram transcript index): the byte
    // check then refines that row instead of adding a second one.
    const same = (items.get(f.place) ?? []).find((it) => it.path === path);
    if (!apply) {
      if (!same) {
        push(items, f.place, {
          path,
          status: "found",
          detail: `${path} is a binary store that holds it: rebuilt from the redacted files where its owner can, else out of reach`,
        });
      }
      continue;
    }
    const report = (status: ReceiptItem["status"], detail: string) => {
      if (!same) {
        push(items, f.place, { path, status, detail });
      } else if (same.status !== "failed") {
        // A rebuild that failed stays failed: its owner could do it, and its reason is in the row.
        same.status = status;
        same.detail = detail;
      }
    };
    let still: boolean;
    try {
      still = await fileHolds(f.path, matcher);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? String(err);
      if (code !== "ENOENT") {
        report(
          "failed",
          `${path} is a binary store that held it and could not be read again (${code}): assume it still does`,
        );
        continue;
      }
      still = false; // its owner dropped the store
    }
    if (!still) {
      if (!same) {
        push(items, f.place, {
          path,
          status: "done",
          detail: "the rebuilt store no longer holds it",
        });
      }
      continue;
    }
    // A rebuild that failed stays failed: its owner could do it, and its reason is in the row.
    if (same?.status !== "failed") {
      report(
        "out_of_reach",
        `${path} is a binary store that still holds it after the rebuilds; nothing here can edit it: rebuild or delete it`,
      );
    }
  }
}

async function recordHistory(
  env: ForgetEnv,
  rootList: readonly Root[],
  reposInside: readonly string[],
  matcher: FactMatcher,
  items: Phase["items"],
): Promise<void> {
  if (!env.config.gitHistory) {
    return;
  }
  const repos = await reposOf([
    ...rootList.map((r) => ({
      path: realPathOf(r),
      isFile: statSync(r.path, { throwIfNoEntry: false })?.isFile() ?? false,
      topGlob: r.topGlob,
    })),
    ...reposInside.map((path) => ({ path, isFile: false })),
  ]);
  for (const h of await searchHistory({
    repos,
    literals: matcher.literals,
    posix: matcher.posix,
  })) {
    const repo = displayPath(h.repo, env.home);
    if (h.commits === 0) {
      push(items, "old_versions", { path: `git history of ${repo}`, status: "not_present" });
      continue;
    }
    push(items, "old_versions", {
      path: `git history of ${repo}`,
      status: "out_of_reach",
      holds: h.commits !== null,
      detail:
        h.commits === null
          ? `the git history of ${repo} could not be searched (${h.error}); assume old commits hold it`
          : `it stays in the git history of ${repo} (${plural(h.commits, "commit")} added or removed it); erasing it needs a history rewrite (git filter-repo --replace-text), not done`,
    });
    for (const remote of h.remotes) {
      push(items, "backups", {
        path: `${repo} → remote ${remote}`,
        status: "out_of_reach",
        detail: `remote "${remote}" of ${repo} keeps every commit that was pushed`,
      });
    }
  }
}

/**
 * Run one forget request. Throws FactError for a request it refuses (bad fact, wrong mode,
 * unknown confirm code); everything else ends in a receipt, failures included.
 */
export async function runForget(req: ForgetRequest, env: ForgetEnv): Promise<Receipt> {
  const now = env.now?.() ?? new Date();
  const fact = normalizeFact(req.fact);
  const variants = parseVariants(req.variants);
  const matcher = buildMatcher(fact, variants);
  const label = parseLabel(req.label, matcher);
  const key = factKey(fact, variants);
  const state = forgetState();
  const confirm = typeof req.confirm === "string" && req.confirm.trim() ? req.confirm.trim() : null;
  const apply = confirm !== null;
  if (apply) {
    if (env.config.mode !== "apply") {
      throw new FactError(
        "forget is in preview mode: it searches and changes nothing. The owner turns redaction on with " +
          'plugins.entries.tinkerclaw-forget.config.mode = "apply"',
      );
    }
    const pending = state.pending.get(confirm);
    if (!pending || pending.expires < now.getTime() || pending.key !== key) {
      throw new FactError(
        "that confirm code is unknown, expired or for another fact: run a preview first",
      );
    }
    state.pending.delete(confirm);
  }

  return serialized(async () => {
    const { roots: rootList, engramBaseDir } = roots(env);
    const token = forgottenToken(now);
    const startedMs = Date.now();
    const sw = await sweep({
      roots: rootList,
      matcher,
      token,
      dryRun: !apply,
      maxBinaryBytes: env.config.maxBinaryScanMB * 1024 * 1024,
      excludeDirs: [join(env.stateDir, "data", "forget")],
    });
    const items = new Map<PlaceId, ReceiptItem[]>();
    const redacted = recordSweep(env, sw, apply, items);
    if (apply && redacted.length > 0) {
      bumpForgetEpoch();
    }
    const touched = apply ? redacted : sw.found.filter((f) => f.kind === "text").map((f) => f.path);

    for (const it of await purgeTranscriptIndexes({
      engramBaseDir,
      redacted: touched,
      dryRun: !apply,
    })) {
      push(items, "search_index", { ...it, path: displayPath(it.path, env.home) });
    }
    for (const it of await resyncMemoryIndexes({
      agentIds: env.agentIds,
      getManager: env.getMemoryManager,
      fact,
      matcher,
      sessionFilesByAgent: sessionFilesByAgent(env.stateDir, touched),
      dryRun: !apply,
    })) {
      push(items, "search_index", it);
    }
    await judgeBinaries(env, sw, matcher, apply, items);
    await recordHistory(env, rootList, sw.repos, matcher, items);
    for (const remote of env.config.remoteCopies) {
      push(items, "backups", {
        path: remote,
        status: "out_of_reach",
        detail: `${remote}: a copy outside this machine; delete or rotate it there`,
      });
    }
    push(items, "provider", {
      path: "the model provider",
      status: "out_of_reach",
      detail:
        "the model provider received every chat turn that held it, this request included; what it keeps follows its own retention, and nothing here can delete it",
    });

    hideFact(items, matcher, token);

    const receipt: Receipt = {
      id: receiptId(now),
      at: now.toISOString(),
      mode: apply ? "apply" : "preview",
      label,
      fact: { kind: matcher.kind, spellings: matcher.variants },
      places: buildPlaces(items),
      searched: [...new Set(rootList.map((r) => displayPath(r.path, env.home)))].map((p) =>
        p.replace(matcher.replace, token),
      ),
    };
    env.log?.(
      `[forget] ${receipt.mode} ${receipt.id}: read ${sw.filesRead} files (${Math.round(sw.bytesRead / 1e6)} MB) in ${Date.now() - startedMs} ms; ` +
        receipt.places.map((p) => `${p.place}=${p.status}`).join(" "),
    );
    if (apply) {
      const dir = join(env.stateDir, "data", "forget");
      try {
        receipt.file = displayPath(await writeReceipt(dir, receipt), env.home);
      } catch (err) {
        // The files are clean already: the person must hear what was done, and the later passes must run.
        console.error("[forget] the receipt could not be saved", err);
        receipt.note = `The receipt could not be saved (${String(err)}): this answer is its only copy.`;
      }
      scheduleFollowUps(env, {
        matcher,
        token,
        fact,
        startedMs,
        receiptPath: receipt.file ? join(dir, "receipts", `${receipt.id}.json`) : null,
        dir,
        id: receipt.id,
      });
    } else if (env.config.mode === "apply") {
      const code = randomBytes(4).toString("hex");
      state.pending.set(code, { key, expires: now.getTime() + CONFIRM_TTL_MS });
      receipt.confirm = code;
    } else {
      receipt.note =
        "Redaction is off: this plugin runs in preview mode. The owner turns it on with " +
        'plugins.entries.tinkerclaw-forget.config.mode = "apply".';
    }
    return receipt;
  });
}

/**
 * A file's time is that of the last clock tick, and some disks count in steps of two seconds: a write
 * can carry a time a little before the moment it came after.
 */
const FILE_TIME_LAG_MS = 2_000;

/** One later pass over everything changed since the apply began: the request's own copies. */
export async function followUpPass(
  env: ForgetEnv,
  job: { matcher: FactMatcher; token: string; fact: string; startedMs: number },
): Promise<FollowUp> {
  return serialized(async () => {
    const { roots: rootList, engramBaseDir } = roots(env);
    const sw = await sweep({
      roots: rootList,
      matcher: job.matcher,
      token: job.token,
      dryRun: false,
      maxBinaryBytes: 0,
      modifiedSince: job.startedMs - FILE_TIME_LAG_MS,
      excludeDirs: [join(env.stateDir, "data", "forget")],
    });
    const text = sw.found.filter((f) => f.kind === "text");
    const redacted = text.filter((f) => f.wrote).map((f) => f.path);
    const indexes: IndexItem[] = [];
    if (redacted.length > 0) {
      bumpForgetEpoch();
      indexes.push(...(await purgeTranscriptIndexes({ engramBaseDir, redacted, dryRun: false })));
      const memory = await resyncMemoryIndexes({
        agentIds: env.agentIds,
        getManager: env.getMemoryManager,
        fact: job.fact,
        matcher: job.matcher,
        sessionFilesByAgent: sessionFilesByAgent(env.stateDir, redacted),
        dryRun: false,
      });
      indexes.push(...memory);
    }
    return {
      at: new Date().toISOString(),
      files: text.length,
      copies: text.reduce((n, f) => n + (f.copies ?? 0), 0),
      failed:
        text.filter((f) => (f.unredacted ?? 0) > 0).length +
        indexes.filter((it) => it.status === "failed").length,
    };
  });
}

/** One pass, added to the receipt. Never throws. */
async function runFollowUp(env: ForgetEnv, job: FollowUpJob): Promise<void> {
  try {
    const pass = await followUpPass(env, job);
    env.log?.(
      `[forget] follow-up ${job.id}: ${plural(pass.copies, "copy", "copies")} in ${plural(pass.files, "file")}`,
    );
    const { receiptPath } = job;
    if (!receiptPath) {
      return;
    }
    // In the queue as well: two passes that end together would each add their line to the receipt as it was before both.
    await serialized(async () => {
      const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Receipt;
      receipt.followUps = [...(receipt.followUps ?? []), pass];
      await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
      await appendFile(
        join(job.dir, "receipts.md"),
        `  - follow-up ${pass.at.slice(0, 16).replace("T", " ")} for ${job.id}: ${plural(pass.copies, "new copy", "new copies")} in ${plural(pass.files, "file")}${pass.failed ? `, ${pass.failed} FAILED` : ""}\n`,
      );
    });
  } catch (err) {
    console.error("[forget] follow-up pass failed", err);
  }
}

function scheduleFollowUps(env: ForgetEnv, job: FollowUpJob): void {
  const { followUps } = forgetState();
  for (const delay of env.followUpDelaysMs ?? FOLLOW_UP_DELAYS_MS) {
    const timer = setTimeout(() => {
      due.running = runFollowUp(env, job).finally(() => followUps.delete(due));
    }, delay);
    const due: DuePass = { timer, env, job };
    timer.unref?.();
    followUps.add(due);
  }
}

/**
 * How long a stop waits for the last passes. The gateway gives its whole stop 25 s and ends itself
 * after that (src/cli/gateway-cli/run-loop.ts); a pass only reads the files changed since the apply.
 */
export const STOP_PASS_MAX_MS = 10_000;

/**
 * The gateway stops. A pass still to come lives only in this process (the fact is never written to
 * disk), so it runs now, once per request: dropped, the chat record would keep the request's own
 * copies. One that has begun is waited for in the same way (FORK 2026-12-24). A pass that does not
 * end in time is named in the receipts, never lost in silence.
 */
export async function finishFollowUps(): Promise<void> {
  const { followUps } = forgetState();
  const open = new Map<string, DuePass>();
  for (const due of followUps) {
    clearTimeout(due.timer);
    open.set(due.job.id, due);
  }
  followUps.clear();
  if (open.size === 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STOP_PASS_MAX_MS);
  });
  const passes = [...open.values()].map(({ env, job, running }) =>
    (running ?? runFollowUp(env, job)).then(() => {
      open.delete(job.id);
    }),
  );
  await Promise.race([Promise.all(passes), cap]);
  clearTimeout(timer);
  for (const { job } of open.values()) {
    console.error(`[forget] the gateway stopped before the follow-up of ${job.id} was finished`);
    await appendFile(
      join(job.dir, "receipts.md"),
      `  - follow-up for ${job.id} NOT finished: the gateway stopped first, so the request itself may still be in the chat record. Ask again to forget it.\n`,
    ).catch(() => {});
  }
}

export { compactReceipt, FactError, formatReceipt };
