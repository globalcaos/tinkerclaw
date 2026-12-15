/**
 * FORK 2026-12-11 — the composer's unsent draft, kept by the gateway.
 *
 * The page kept an unsent draft only in the browser's localStorage. A machine restart ended the browser before
 * it flushed that storage, and the text of a nine-minute prompt was gone (recovered by hand from the browser's
 * session file, cut mid-word). A draft held by one browser process is also never seen by a second device.
 *
 * - One file per chat in <stateDir>/tinker-drafts/, named by a hash of the session key, written tmp + rename.
 *   Record: { sessionKey, text, updatedAt (gateway clock), clientAt (the page's clock, display only) }.
 * - Empty text, and a composer's confirmed send, leave a TOMBSTONE: the record with text "" and the time. A second
 *   device that still holds the sent text then sees a newer empty record and clears its copy; with the record
 *   simply gone it kept its copy and sent the old text back (review 2026-12-11). A chat with no record gets no
 *   tombstone. Text over DRAFT_MAX_TEXT is refused, never cut.
 * - On every write: records older than DRAFT_MAX_AGE_MS (by file mtime) go, then all but the newest
 *   DRAFT_MAX_RECORDS.
 * - A key never sits in a stored draft: the text passes the Secret Keeper's D2 rules (the rules file the page's
 *   scrubDraftHistory compiles) before it is written, and a match becomes "[key removed]", the page's marker.
 * - The text never reaches a log line or an error message: the session key and the length only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { detect } from "../secret-keeper/api.js";

export const DRAFT_MAX_TEXT = 200_000;
export const DRAFT_MAX_RECORDS = 500;
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DRAFT_KEY_REMOVED = "[key removed]";

export type DraftRecord = {
  sessionKey: string;
  text: string;
  updatedAt: number;
  clientAt: number;
};

export type DraftStoreLog = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

export type DraftStoreFs = {
  writeFileSync: (file: string, data: string) => void;
  renameSync: (from: string, to: string) => void;
};

export type DraftStoreDeps = {
  dir: () => string;
  now: () => number;
  log: DraftStoreLog;
  /** Returns the text with every key replaced; never throws on its own input. */
  redact: (text: string) => string;
  fs: DraftStoreFs;
};

/** A refusal whose message is safe to show and to log: it never holds the draft's text. */
export class DraftStoreError extends Error {
  constructor(
    message: string,
    readonly code: "too-long" | "invalid",
  ) {
    super(message);
    this.name = "DraftStoreError";
  }
}

/** The D2 class of the shared detector rules, as the page's scrubDraftHistory applies it. */
export function redactDraftKeys(text: string): string {
  const spans = detect(text, undefined, new Set(["D2"]));
  if (spans.length === 0) {
    return text;
  }
  const merged: { start: number; end: number }[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
    } else {
      merged.push({ start: s.start, end: s.end });
    }
  }
  const points = Array.from(text); // spans count code points
  let out = "";
  let pos = 0;
  for (const m of merged) {
    out += points.slice(pos, m.start).join("") + DRAFT_KEY_REMOVED;
    pos = m.end;
  }
  return out + points.slice(pos).join("");
}

export function draftFileName(sessionKey: string): string {
  return `${crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 40)}.json`;
}

function isRecord(v: unknown): v is DraftRecord {
  const o = v as DraftRecord;
  return (
    !!o &&
    typeof o.sessionKey === "string" &&
    typeof o.text === "string" &&
    typeof o.updatedAt === "number" &&
    typeof o.clientAt === "number"
  );
}

export type DraftStore = ReturnType<typeof createDraftStore>;

export function createDraftStore(deps: DraftStoreDeps) {
  const fileFor = (sessionKey: string) => path.join(deps.dir(), draftFileName(sessionKey));

  function read(file: string): DraftRecord | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeRecord(record: DraftRecord): void {
    fs.mkdirSync(deps.dir(), { recursive: true });
    const file = fileFor(record.sessionKey);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      deps.fs.writeFileSync(tmp, JSON.stringify(record));
      deps.fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  /** Empties the chat's record, keeping its time (the tombstone). False when the chat had no text stored. */
  function empty(sessionKey: string, updatedAt: number, clientAt: number): boolean {
    const rec = read(fileFor(sessionKey));
    if (!rec || rec.sessionKey !== sessionKey || rec.text === "") {
      return false;
    }
    try {
      writeRecord({ sessionKey, text: "", updatedAt, clientAt });
    } catch {
      // A tombstone that cannot be written must not leave the sent text behind.
      fs.rmSync(fileFor(sessionKey), { force: true });
    }
    return true;
  }

  /** Age first, then count. Leftover temp files of a cut write go too. */
  function prune(keep: string): void {
    const dir = deps.dir();
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    const now = deps.now();
    const live: { name: string; mtime: number }[] = [];
    let aged = 0;
    for (const name of names) {
      const full = path.join(dir, name);
      let mtime: number;
      try {
        mtime = fs.statSync(full).mtimeMs;
      } catch {
        continue;
      }
      if (name.endsWith(".tmp")) {
        // A write in flight is younger than a minute; anything older was cut by a crash.
        if (now - mtime > 60_000) {
          fs.rmSync(full, { force: true });
        }
        continue;
      }
      if (!name.endsWith(".json")) {
        continue;
      }
      if (name !== keep && now - mtime > DRAFT_MAX_AGE_MS) {
        fs.rmSync(full, { force: true });
        aged++;
        continue;
      }
      live.push({ name, mtime });
    }
    let capped = 0;
    if (live.length > DRAFT_MAX_RECORDS) {
      // Newest first; the record just written always stays.
      live.sort((a, b) => (a.name === keep ? -1 : b.name === keep ? 1 : b.mtime - a.mtime));
      for (const old of live.slice(DRAFT_MAX_RECORDS)) {
        fs.rmSync(path.join(dir, old.name), { force: true });
        capped++;
      }
    }
    if (aged || capped) {
      deps.log.info(`[tinker-draft] pruned aged=${aged} capped=${capped}`);
    }
  }

  return {
    /** Stores the text (or deletes the record when it is empty). Throws DraftStoreError on a refusal. */
    set(input: { sessionKey: string; text: string; clientAt: number }): { updatedAt: number } {
      const { sessionKey, text } = input;
      if (text.length > DRAFT_MAX_TEXT) {
        deps.log.warn(
          `[tinker-draft] refused session=${sessionKey} length=${text.length} reason=too-long`,
        );
        throw new DraftStoreError(
          `draft is ${text.length} characters; the limit is ${DRAFT_MAX_TEXT}`,
          "too-long",
        );
      }
      const updatedAt = deps.now();
      if (text === "") {
        const existed = empty(
          sessionKey,
          updatedAt,
          Number.isFinite(input.clientAt) ? input.clientAt : 0,
        );
        deps.log.info(`[tinker-draft] cleared session=${sessionKey} existed=${existed}`);
        return { updatedAt };
      }
      const record: DraftRecord = {
        sessionKey,
        text: deps.redact(text),
        updatedAt,
        clientAt: Number.isFinite(input.clientAt) ? input.clientAt : 0,
      };
      const file = fileFor(sessionKey);
      try {
        writeRecord(record);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? "unknown";
        deps.log.warn(
          `[tinker-draft] write failed session=${sessionKey} length=${text.length} code=${code}`,
        );
        // The cause is left off on purpose: an fs error may quote what it was given, and this error reaches the
        // page and the RPC log. The code above is all the reader needs.
        // oxlint-disable-next-line eslint/preserve-caught-error
        throw new Error(`draft write failed (${code})`);
      }
      deps.log.info(
        `[tinker-draft] set session=${sessionKey} length=${text.length}` +
          (record.text !== text ? " redacted=1" : ""),
      );
      prune(path.basename(file));
      return { updatedAt };
    },

    get(sessionKey: string): { text: string; updatedAt: number } {
      const rec = read(fileFor(sessionKey));
      if (!rec || rec.sessionKey !== sessionKey) {
        return { text: "", updatedAt: 0 };
      }
      return { text: rec.text, updatedAt: rec.updatedAt };
    },

    /** A confirmed send: empties the chat's record (tombstone); true when it held text. */
    delete(sessionKey: string): boolean {
      const existed = empty(sessionKey, deps.now(), 0);
      if (existed) {
        deps.log.info(`[tinker-draft] cleared session=${sessionKey} by=send`);
      }
      return existed;
    },

    /** Records changed inside the window, newest first. Never the text. */
    recent(withinMs: number): Array<{ sessionKey: string; updatedAt: number; length: number }> {
      const dir = deps.dir();
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return [];
      }
      const since = deps.now() - withinMs;
      const out: Array<{ sessionKey: string; updatedAt: number; length: number }> = [];
      for (const name of names) {
        if (!name.endsWith(".json")) {
          continue;
        }
        const rec = read(path.join(dir, name));
        if (rec && rec.text !== "" && rec.updatedAt >= since) {
          out.push({
            sessionKey: rec.sessionKey,
            updatedAt: rec.updatedAt,
            length: rec.text.length,
          });
        }
      }
      return out.toSorted((a, b) => b.updatedAt - a.updatedAt);
    },
  };
}

const subsystemLog = createSubsystemLogger("tinker-draft");

let store: DraftStore | null = null;

export function getDraftStore(): DraftStore {
  store ??= createDraftStore({
    dir: () => path.join(resolveStateDir(), "tinker-drafts"),
    now: () => Date.now(),
    log: { info: (m) => subsystemLog.info(m), warn: (m) => subsystemLog.warn(m) },
    redact: redactDraftKeys,
    fs: {
      writeFileSync: (file, data) =>
        fs.writeFileSync(file, data, { encoding: "utf8", mode: 0o600 }),
      renameSync: (from, to) => fs.renameSync(from, to),
    },
  });
  return store;
}

export function setDraftStoreForTest(next: DraftStore | null): void {
  store = next;
}
