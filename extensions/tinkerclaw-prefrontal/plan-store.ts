import { createHash, randomBytes } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Plan, PlanStep } from "openclaw/plugin-sdk/fork-prefrontal-schema";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import lockfile from "proper-lockfile";

export interface PlanStoreOptions {
  rootDir: string; // ~/.openclaw/workspace/state/prefrontal/plans
  archiveDir?: string; // defaults to rootDir/archive/<YYYY-MM-DD>
  onMutation?: (sessionKey: string, plan: Plan | null) => void;
}

/**
 * FORK 2026-12-22: `progress` is what the recipe runner keeps of a step that has not ended, so that a resumed run goes on
 * from there. It means nothing to anybody else.
 */
export type StoredStep = PlanStep & { progress?: unknown };
export type StoredPlan = Omit<Plan, "steps"> & { steps: StoredStep[] };

export interface NewPlan {
  sessionKey: string;
  intent: string;
  runId: string;
  recipe?: string;
  kitRef?: string;
  steps: Array<{ title: string }>;
}

/** Is somebody still at work on this plan, or waiting for the answer it needs? */
export function isActivePlan(plan: { status?: string } | null | undefined): boolean {
  return plan?.status === "in_progress" || plan?.status === "blocked-awaiting-input";
}

/** A run cannot use its plan any more: somebody closed it, a newer run replaced it, or it cannot be written. */
export class PlanLostError extends Error {
  constructor(sessionKey: string, runId: string, what: string) {
    super(`the plan of run ${runId} on session ${sessionKey} ${what}`);
    this.name = "PlanLostError";
  }
}

export const PLAN_REPLACED = "was replaced by a newer run";

/** Hand on the plan, unless the caller is a run and this is not its plan any more. */
function ofRun(
  plan: StoredPlan | null,
  sessionKey: string,
  runId: string | undefined,
): StoredPlan | null {
  if (runId !== undefined && plan?.runId !== runId) {
    throw new PlanLostError(sessionKey, runId, plan ? PLAN_REPLACED : "was closed");
  }
  return plan;
}

/** FORK 2026-12-22: a closed plan can still lie in its place, when its close stopped on the way to the archive. */
function unlessClosed(plan: StoredPlan | null): StoredPlan | null {
  return plan?.status === "done" || plan?.status === "aborted" ? null : plan;
}

const readableName = (id: string) => id.replace(/:/g, "__").replace(/[^a-zA-Z0-9_\-.]/g, "_");

/**
 * The file name for a session key or run id. An id that holds `_` or a character that is replaced can read the same as
 * another one (`s:a` and `s__a`), so it also gets a hash.
 */
function fileNameFor(id: string): string {
  const name = readableName(id);
  if (/^[a-zA-Z0-9\-.:]{1,120}$/.test(id)) {
    return name;
  }
  return `${name.slice(0, 120)}~${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

// FORK 2026-12-22: the plugin registers more than once per process and builds a store each time, so writers of one plan
// queue per file, not per store. The lock folder beside the plan does the same between processes.
const planWrites = new KeyedAsyncQueue();
const LOCK_STALE_MS = 10_000;
// Longer than the lock of a dead process lives: LOCK_STALE_MS plus up to a second of clock rounding.
const LOCK_WAIT_MS = LOCK_STALE_MS + 3_000;
const LOCK_RETRY_MS = 50;

async function lockPlanFile(file: string): Promise<() => Promise<void>> {
  const giveUpAt = Date.now() + LOCK_WAIT_MS;
  // realpath: false, because the plan need not exist yet. The default onCompromised throws from a timer, which would end
  // the process.
  const options = { realpath: false, stale: LOCK_STALE_MS, onCompromised: () => {} };
  for (;;) {
    try {
      return await lockfile.lock(file, options);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= giveUpAt) {
        throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

/** Run one whole read, change and write of a plan file while nobody else writes it. */
function withPlanLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  return planWrites.enqueue(file, async () => {
    const release = await lockPlanFile(file);
    try {
      return await work();
    } finally {
      await release().catch(() => {});
    }
  });
}

/** The text of a plan file, or null when there is no file. Any other failed read is the caller's to handle. */
async function readPlanText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export class PlanStore {
  constructor(private opts: PlanStoreOptions) {
    fsSync.mkdirSync(opts.rootDir, { recursive: true });
  }

  private filePath(sessionKey: string): string {
    return path.join(this.opts.rootDir, `${fileNameFor(sessionKey)}.md`);
  }

  /** The plan's file for a caller that reads or writes it: one saved before the hash in the name gets the new name. */
  private async fileOf(sessionKey: string): Promise<string> {
    const fp = this.filePath(sessionKey);
    const old = path.join(this.opts.rootDir, `${readableName(sessionKey)}.md`);
    if (old === fp) {
      return fp;
    }
    try {
      if (parsePlanMd(await fs.readFile(old, "utf-8")).sessionKey === sessionKey) {
        await fs.link(old, fp); // fails when the session has a newer file
        await fs.unlink(old);
      }
    } catch {
      // no old file, or none of this session's
    }
    return fp;
  }

  /** Public accessor for downstream RPCs (Task 1.5 will use this). */
  filePathPublic(sessionKey: string): string {
    return this.filePath(sessionKey);
  }

  /** Public accessor for the plans root directory. */
  rootDirPublic(): string {
    return this.opts.rootDir;
  }

  /** Write a new plan. It replaces the session's plan; with `unlessActive` an active one stays, and the answer is null. */
  set(params: NewPlan & { unlessActive: true }): Promise<Plan | null>;
  set(params: NewPlan): Promise<Plan>;
  async set(params: NewPlan & { unlessActive?: true }): Promise<Plan | null> {
    if (params.steps.length === 0) {
      throw new Error("plan-store: a plan needs at least one step");
    }
    const fp = await this.fileOf(params.sessionKey);
    return withPlanLock(fp, async () => {
      if (params.unlessActive && isActivePlan(await this.load(fp))) {
        return null;
      }
      const now = new Date().toISOString();
      const plan: Plan = {
        sessionKey: params.sessionKey,
        runId: params.runId,
        intent: params.intent,
        recipe: params.recipe,
        kitRef: params.kitRef,
        started: now,
        updated: now,
        status: "in_progress",
        currentStep: 0,
        // FORK 2026-12-22: a step is one line of the file; a line break in its title would lose the row and shift the
        // later ones.
        steps: params.steps.map((s) => ({
          title: s.title.replace(/[\r\n\u2028\u2029]+/g, " "),
          status: "pending",
        })),
      };
      await this.write(fp, plan);
      this.opts.onMutation?.(params.sessionKey, plan);
      return plan;
    });
  }

  /**
   * Advance or update a step's status/note/artifact.
   * Invariant: at most ONE step per plan is in_progress at a time.
   * Setting a new step to in_progress demotes the previous in_progress step back to pending.
   * When a step flips to done, currentStep advances to the next still-pending index.
   * With `runId` the plan must be the one of that run (PlanLostError); so too in setStatus, get and close.
   */
  async step(params: {
    sessionKey: string;
    stepIndex: number;
    status: PlanStep["status"];
    note?: string;
    artifact?: string;
    output?: unknown;
    outputKind?: "json";
    error?: { kind: string; message: string; recoverable: boolean; details?: unknown };
    /** null takes it away */
    progress?: unknown;
    runId?: string;
  }): Promise<Plan> {
    const fp = await this.fileOf(params.sessionKey);
    return withPlanLock(fp, async () => {
      const plan = ofRun(await this.load(fp), params.sessionKey, params.runId);
      if (!plan) {
        throw new Error(`plan-store: no plan for sessionKey=${params.sessionKey}`);
      }

      const step = plan.steps[params.stepIndex];
      if (!step) {
        throw new Error(`plan-store: step ${params.stepIndex} out of range`);
      }

      const now = new Date().toISOString();

      if (params.status === "in_progress") {
        // Demote previous in_progress step back to pending
        if (plan.currentStep !== params.stepIndex) {
          const prev = plan.steps[plan.currentStep];
          if (prev && prev.status === "in_progress") {
            prev.status = "pending";
          }
        }
        step.startedAt = step.startedAt ?? now;
        step.status = "in_progress";
        plan.currentStep = params.stepIndex;
      } else if (params.status === "done") {
        step.completedAt = now;
        step.status = "done";
        const next = plan.steps.findIndex((s, i) => i > params.stepIndex && s.status === "pending");
        plan.currentStep = next === -1 ? params.stepIndex : next;
      } else {
        if (params.status === "error") {
          step.completedAt = now;
        }
        step.status = params.status;
      }

      if (params.note !== undefined) {
        step.note = params.note;
      }
      if (params.artifact !== undefined) {
        step.artifact = params.artifact;
      }
      if (params.output !== undefined) {
        step.output = params.output;
      }
      if (params.outputKind !== undefined) {
        step.outputKind = params.outputKind;
      }
      step.error = params.error; // one of an earlier try says nothing about the row as it is now
      if (params.progress !== undefined) {
        step.progress = params.progress ?? undefined;
      }
      plan.updated = now;

      await this.write(fp, plan);
      this.opts.onMutation?.(params.sessionKey, plan);
      return plan;
    });
  }

  /**
   * BROCA P1.1 (ask-for-missing): set the PLAN-LEVEL status (durable pause writer).
   * Distinct from step() — this mutates plan.status (e.g. 'blocked-awaiting-input'),
   * not a step's status. Under the lock: reads the plan, sets plan.status, bumps
   * plan.updated, writes, then onMutation. The plan-level status line round-trips as a free string
   * (renderPlanMd writes `status: ${plan.status}`; parsePlanMd reads it back as-is),
   * so any PlanStatusSchema literal — including 'blocked-awaiting-input' — persists.
   */
  async setStatus(
    sessionKey: string,
    status: Plan["status"],
    expected?: { runId?: string },
  ): Promise<Plan> {
    const fp = await this.fileOf(sessionKey);
    return withPlanLock(fp, async () => {
      const plan = ofRun(await this.load(fp), sessionKey, expected?.runId);
      if (!plan) {
        throw new Error(`plan-store: no plan for sessionKey=${sessionKey}`);
      }
      plan.status = status;
      plan.updated = new Date().toISOString();
      await this.write(fp, plan);
      this.opts.onMutation?.(sessionKey, plan);
      return plan;
    });
  }

  /** The plan, or null when there is none. Rejects when the file cannot be read: a plan may well be there. */
  async get(sessionKey: string, expected?: { runId?: string }): Promise<StoredPlan | null> {
    const fp = await this.fileOf(sessionKey);
    const text = await readPlanText(fp);
    let plan: StoredPlan | null;
    try {
      plan = text === null ? null : parsePlanMd(text);
    } catch {
      // FORK 2026-12-22: look again under the lock; a plan written since this read must not be moved aside.
      plan = await withPlanLock(fp, () => this.load(fp));
    }
    return ofRun(unlessClosed(plan), sessionKey, expected?.runId);
  }

  /** get() for a caller that holds the lock. */
  private async load(fp: string): Promise<StoredPlan | null> {
    return unlessClosed(await this.read(fp));
  }

  /** The plan in the file, closed or not; for a caller that holds the lock. A malformed file is moved aside. */
  private async read(fp: string): Promise<StoredPlan | null> {
    const text = await readPlanText(fp);
    if (text === null) {
      return null;
    }
    try {
      return parsePlanMd(text);
    } catch {
      await fs.rename(fp, `${fp}.broken-${Date.now()}.md`).catch(() => {});
      return null;
    }
  }

  /**
   * Close a plan (done | aborted), archive it under archive/<YYYY-MM-DD>/, and remove the live file.
   * FORK 2026-12-22: the live file is closed first. When the rest fails or the process stops there, the plan counts as
   * closed all the same, and a second close can still bring it to the archive.
   */
  async close(params: {
    sessionKey: string;
    status: "done" | "aborted";
    runId?: string;
  }): Promise<{ ok: true; archivedTo: string }> {
    const fp = await this.fileOf(params.sessionKey);
    return withPlanLock(fp, async () => {
      const plan = ofRun(await this.read(fp), params.sessionKey, params.runId);
      if (!plan) {
        throw new Error(`no plan for sessionKey ${params.sessionKey}`);
      }
      plan.status = params.status;
      plan.updated = new Date().toISOString();
      await this.write(fp, plan);
      const archivedTo = await this.archive(fp, plan);
      await fs.unlink(fp).catch(() => {});
      this.opts.onMutation?.(params.sessionKey, null);
      return { ok: true, archivedTo };
    });
  }

  /** Copy a closed plan into the archive, never over another: a turn that is tried again keeps its run id. */
  private async archive(fp: string, plan: Plan): Promise<string> {
    const root = this.opts.archiveDir ?? path.join(this.opts.rootDir, "archive");
    const dir = path.join(root, plan.updated.slice(0, 10));
    await fs.mkdir(dir, { recursive: true });
    const name = `${path.basename(fp, ".md")}-${fileNameFor(plan.runId)}`;
    for (let n = 1; ; n++) {
      const file = path.join(dir, n === 1 ? `${name}.md` : `${name}-${n}.md`);
      try {
        await fs.copyFile(fp, file, fsSync.constants.COPYFILE_EXCL);
        return file;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
      }
    }
  }

  /** The caller holds the plan's lock. The rename makes readers, who take no lock, see the old plan or the new one. */
  private async write(fp: string, plan: Plan): Promise<void> {
    const tmp = `${fp}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      await fs.writeFile(tmp, renderPlanMd(plan), "utf-8");
      await fs.rename(tmp, fp);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}

function renderPlanMd(plan: Plan): string {
  const lines: string[] = [
    "---",
    `schema: prefrontal-plan/1.0`,
    `sessionKey: ${encodeValue(plan.sessionKey)}`,
    `runId: ${encodeValue(plan.runId)}`,
    `intent: ${JSON.stringify(plan.intent)}`,
  ];
  if (plan.recipe) {
    lines.push(`recipe: ${encodeValue(plan.recipe)}`);
  }
  if (plan.kitRef) {
    lines.push(`kitRef: ${encodeValue(plan.kitRef)}`);
  }
  lines.push(
    `started: ${plan.started}`,
    `updated: ${plan.updated}`,
    `status: ${plan.status}`,
    `currentStep: ${plan.currentStep}`,
    "---",
    "",
    "## Plan",
    "",
  );
  const body = plan.steps.map((s, i) => renderStep(s, i)).join("\n\n");
  return `${lines.join("\n")}${body}\n`;
}

function renderStep(s: StoredStep, i: number): string {
  const marker =
    s.status === "done"
      ? "[x]"
      : s.status === "in_progress"
        ? "[▶]"
        : s.status === "error"
          ? "[!]"
          : "[ ]";
  // Timestamps are token-shaped (no spaces) so they round-trip on one comment
  // line split by spaces. The artifact digest CAN contain spaces, so it gets its
  // OWN comment line, base64-encoded, to survive the space-split parser
  // (FORK 2026-05-30, Upgrade 5: durable per-step artifact persistence).
  const meta: string[] = [];
  if (s.startedAt) meta.push(`startedAt:${s.startedAt}`);
  if (s.completedAt) meta.push(`completedAt:${s.completedAt}`);
  const metaLine = meta.length ? `\n  <!-- ${meta.join(" ")} -->` : "";
  const artifactLine = s.artifact
    ? `\n  <!-- artifact64:${Buffer.from(s.artifact, "utf-8").toString("base64")} -->`
    : "";
  // SS1: the full validated typed output, JSON-stringified then base64-encoded
  // (its own comment line, like the artifact digest, so it survives the parser).
  const outputLine =
    s.output !== undefined
      ? `\n  <!-- output64:${Buffer.from(JSON.stringify(s.output), "utf-8").toString("base64")} -->`
      : "";
  // SS5a: the step's ClassifiedError, JSON-stringified then base64-encoded
  // (its own comment line, exactly like output64, so it survives the parser).
  const errorLine =
    s.error !== undefined
      ? `\n  <!-- error64:${Buffer.from(JSON.stringify(s.error), "utf-8").toString("base64")} -->`
      : "";
  const progressLine =
    s.progress !== undefined
      ? `\n  <!-- progress64:${Buffer.from(JSON.stringify(s.progress), "utf-8").toString("base64")} -->`
      : "";
  const note = s.note ? s.note.split("\n").map(encodeNoteLine).join("") : "";
  return `- ${marker} **${i}. ${s.title}**${metaLine}${artifactLine}${outputLine}${errorLine}${progressLine}${note}`;
}

export function parsePlanMd(text: string): StoredPlan {
  const m = /^---\n([\s\S]+?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error("plan: missing frontmatter");
  const fm: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z][\w]*):\s*(.+)$/s.exec(line);
    if (kv) {
      fm[kv[1]] = decodeValue(kv[2].trim());
    }
  }
  const steps: StoredStep[] = [];
  let lastStep: StoredStep | null = null;
  const noteBuf: string[] = [];
  const flushNote = () => {
    if (lastStep && noteBuf.length) {
      lastStep.note = noteBuf.join("\n").trimEnd() || undefined;
      noteBuf.length = 0;
    }
  };
  for (const line of m[2].split("\n")) {
    const sm = /^- \[([ x▶!])\] \*\*(\d+)\. (.*)\*\*(.*)$/.exec(line);
    if (sm) {
      flushNote();
      const status: PlanStep["status"] =
        sm[1] === "x"
          ? "done"
          : sm[1] === "▶"
            ? "in_progress"
            : sm[1] === "!"
              ? "error"
              : "pending";
      lastStep = { title: sm[3], status };
      steps.push(lastStep);
      continue;
    }
    // Artifact comment line (Upgrade 5): <!-- artifact64:<base64> --> — its own
    // line because the digest may contain spaces (the space-split metadata parser
    // below would mangle them).
    const am = /^\s+<!--\s+artifact64:(\S+)\s+-->$/.exec(line);
    if (am && lastStep) {
      try {
        lastStep.artifact = Buffer.from(am[1], "base64").toString("utf-8");
      } catch {
        // ignore an undecodable artifact line
      }
      continue;
    }
    // SS1: structured output line: <!-- output64:<base64-of-json> -->
    const om = /^\s+<!--\s+output64:(\S+)\s+-->$/.exec(line);
    if (om && lastStep) {
      try {
        lastStep.output = JSON.parse(Buffer.from(om[1], "base64").toString("utf-8"));
        lastStep.outputKind = "json";
      } catch {
        // ignore an undecodable output line
      }
      continue;
    }
    // SS5a: structured error line: <!-- error64:<base64-of-json> -->
    const em = /^\s+<!--\s+error64:(\S+)\s+-->$/.exec(line);
    if (em && lastStep) {
      try {
        lastStep.error = JSON.parse(Buffer.from(em[1], "base64").toString("utf-8"));
      } catch {
        // ignore an undecodable error line
      }
      continue;
    }
    const pm = /^\s+<!--\s+progress64:(\S+)\s+-->$/.exec(line);
    if (pm && lastStep) {
      try {
        lastStep.progress = JSON.parse(Buffer.from(pm[1], "base64").toString("utf-8"));
      } catch {
        // ignore an undecodable progress line
      }
      continue;
    }
    // HTML-comment metadata line: <!-- startedAt:... completedAt:... artifact:... -->
    // (`artifact:` token kept for back-compat with plans written before Upgrade 5;
    // single-token values only — multi-word digests now use the artifact64 line.)
    const mm = /^\s+<!--\s+(.+?)\s+-->$/.exec(line);
    if (mm && lastStep) {
      for (const kv of mm[1].split(" ")) {
        const idx = kv.indexOf(":");
        if (idx < 0) continue;
        const k = kv.slice(0, idx);
        const v = kv.slice(idx + 1);
        if (k === "startedAt") lastStep.startedAt = v;
        else if (k === "completedAt") lastStep.completedAt = v;
        else if (k === "artifact") lastStep.artifact = v;
      }
      continue;
    }
    // Note line: indented by two spaces, a blank one too
    if (lastStep && /^\s{2}/.test(line)) {
      noteBuf.push(decodeNoteLine(line));
    }
  }
  flushNote();
  if (!steps.length) throw new Error("plan: no steps parsed");
  return {
    sessionKey: fm.sessionKey,
    runId: fm.runId,
    intent: fm.intent,
    recipe: fm.recipe,
    kitRef: fm.kitRef,
    started: fm.started,
    updated: fm.updated,
    status: fm.status as Plan["status"],
    currentStep: parseInt(fm.currentStep, 10),
    steps,
  };
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

// FORK 2026-12-22: a note holds what a worker wrote, comments too. The backslash, which Markdown reads as "this is text",
// keeps such a line from being read as the step's own artifact, output, error or progress.
function encodeNoteLine(line: string): string {
  return `\n  ${line.replace(/^(\s*)(\\*<!--)/, "$1\\$2")}`;
}

function decodeNoteLine(line: string): string {
  return line.slice(2).replace(/^(\s*)\\(\\*<!--)/, "$1$2");
}

/** A header value the way decodeValue gives it back: plain where that works, else as a JSON string. */
function encodeValue(s: string): string {
  return /^\S(.*\S)?$/.test(s) && decodeValue(s) === s ? s : JSON.stringify(s);
}

/**
 * renderPlanMd writes the intent, and any value that needs it, with JSON.stringify; undo exactly that. Without it
 * every re-render escaped the already-escaped text again, doubling the backslashes per write.
 * A legacy bare or single-quoted value (not valid JSON) keeps the old quote strip.
 */
function decodeValue(s: string): string {
  if (s.startsWith('"')) {
    try {
      const v: unknown = JSON.parse(s);
      if (typeof v === "string") return v;
    } catch {
      // not JSON: fall back to the legacy quote strip
    }
  }
  return stripQuotes(s);
}
