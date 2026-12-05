/* oxlint-disable typescript/no-explicit-any -- forensic dumps are dynamic JSON structures */
/**
 * How one chat's forensic run is kept: every call whole, every piece of it once.
 *
 * WHY (2026-12-03, bug id `forensic-run-rewrite`). Each call of a chat repeats the whole conversation before it, the
 * system prompt twice (whole and in sections) and every tool schema. The run kept all of that per call and was written
 * whole from memory twice per turn. Measured on a live chat: 129 calls, 36,359 stored messages of which 769 differ,
 * 5 MB of content in a 268 MB file; reading it took 2.4 GB in one process. The gateway reached 5-7 GB that way and the
 * kernel killed it.
 *
 * WHAT IT DOES. A pool holds each message, each prompt section and each tool list once. A stored call points into the
 * pool (`{"$pool": …}`), and its full system prompt is the pool's sections with the text between them (`{"$join": …}`).
 * Callers get the call back in the shape it went in. Nothing is dropped: the retention rule (FOUNDATION.md, all call
 * traffic is retained) is why the bounded version of 2026-11-04 was reverted.
 *
 * Files written before this (every call spelled out) are read as they are, one call at a time, and written in this form
 * at the chat's next call.
 */
import fs from "node:fs";
import { safeJsonStringify } from "../utils/safe-json.js";

const READ_CHUNK = 4 * 1024 * 1024;
const LISTS = new Set(["pool", "dumps"]);
/** A shorter section costs as much to point at as to spell out. */
const MIN_JOIN_CHARS = 64;

type Parts = Array<number | string>;

function poolRef(value: any): any {
  return value && typeof value === "object" && !Array.isArray(value) ? value.$pool : undefined;
}

export class RunStore {
  /** Pool entry i as JSON, and the same entry as the one object every call shares. */
  private readonly texts: string[] = [];
  private readonly values: any[] = [];
  private readonly ids = new Map<string, number>();
  /** Call i as JSON, pointing into the pool. */
  private readonly calls: string[] = [];

  private intern(value: unknown): number {
    const text = safeJsonStringify(value) ?? "null";
    const known = this.ids.get(text);
    if (known !== undefined) {
      return known;
    }
    // Parsed back, not kept: a message of the live context can change after this call was made.
    return this.addPoolText(text);
  }

  addPoolText(text: string): number {
    const id = this.texts.length;
    this.texts.push(text);
    this.values.push(JSON.parse(text));
    if (!this.ids.has(text)) {
      this.ids.set(text, id);
    }
    return id;
  }

  private at(id: number): any {
    if (!Number.isInteger(id) || id < 0 || id >= this.values.length) {
      throw new Error(`forensic run points at pool entry ${String(id)} of ${this.values.length}`);
    }
    return this.values[id];
  }

  private split(full: string, sections: number[]): Parts {
    const parts: Parts = [];
    let from = 0;
    for (const id of sections) {
      const text = this.at(id)?.text;
      if (typeof text !== "string" || text.length < MIN_JOIN_CHARS) {
        continue;
      }
      const i = full.indexOf(text, from);
      if (i < 0) {
        continue;
      }
      if (i > from) {
        parts.push(full.slice(from, i));
      }
      parts.push(id);
      from = i + text.length;
    }
    if (from < full.length) {
      parts.push(full.slice(from));
    }
    return parts;
  }

  /** The call as callers see it: shared pool objects, and a full prompt that is joined when it is read. */
  private view(stored: any): any {
    const out = { ...stored };
    const tools = poolRef(stored.tools);
    if (tools !== undefined) {
      out.tools = this.at(tools);
    }
    const messages = poolRef(stored.conversation_history?.messages);
    if (messages !== undefined) {
      out.conversation_history = {
        ...stored.conversation_history,
        messages: messages.map((id: number) => this.at(id)),
      };
    }
    const sections = poolRef(stored.system_prompt?.sections);
    if (sections !== undefined) {
      const prompt = {
        ...stored.system_prompt,
        sections: sections.map((id: number) => this.at(id)),
      };
      const parts: Parts | undefined = stored.system_prompt.full_text?.$join;
      if (parts) {
        Object.defineProperty(prompt, "full_text", {
          enumerable: true,
          configurable: true,
          get: () => parts.map((p) => (typeof p === "number" ? this.at(p).text : p)).join(""),
        });
      }
      out.system_prompt = prompt;
    }
    return out;
  }

  /** Keep a call; returns it in the shape it went in. */
  add(dump: any): any {
    const stored = { ...dump };
    if (dump?.tools && typeof dump.tools === "object") {
      stored.tools = { $pool: this.intern(dump.tools) };
    }
    const messages = dump?.conversation_history?.messages;
    if (Array.isArray(messages)) {
      stored.conversation_history = {
        ...dump.conversation_history,
        messages: { $pool: messages.map((m) => this.intern(m)) },
      };
    }
    const prompt = dump?.system_prompt;
    if (Array.isArray(prompt?.sections)) {
      const ids: number[] = prompt.sections.map((s: unknown) => this.intern(s));
      stored.system_prompt = { ...prompt, sections: { $pool: ids } };
      if (typeof prompt.full_text === "string") {
        stored.system_prompt.full_text = { $join: this.split(prompt.full_text, ids) };
      }
    }
    return this.keep(safeJsonStringify(stored) ?? "null");
  }

  /** Keep a call read from a file: one that points into the pool as it is, an older one through `add`. */
  addFromFile(text: string): any {
    const stored = JSON.parse(text);
    const spelledOut =
      Array.isArray(stored?.conversation_history?.messages) ||
      Array.isArray(stored?.system_prompt?.sections);
    return spelledOut ? this.add(stored) : this.keep(text);
  }

  private keep(text: string): any {
    // Parsed from the text also for a new call: the words between two sections are then strings of their own, and do not
    // hold on to the whole prompt they were cut from.
    const stored = JSON.parse(text);
    const view = stored && typeof stored === "object" ? this.view(stored) : stored;
    this.calls.push(text);
    return view;
  }

  /** The run as one JSON document: its own fields, the pool, the calls. */
  toJson(run: { dumps: unknown[] }): string {
    const { dumps: _dumps, ...own } = run;
    const head = safeJsonStringify({ v: 2, ...own }) ?? '{"v":2}';
    return `${head.slice(0, -1)},"pool":[${this.texts.join(",")}],"dumps":[${this.calls.join(",")}]}`;
  }
}

/**
 * Read a run's file piece by piece: each item of `pool` and `dumps` by itself, every other field whole. One call is in
 * memory at a time, so a file of 500 MB costs the heap of one call (and passes V8's limit for one string, which the
 * whole text does not). Throws when the file is not one complete JSON object.
 */
export function scanRunFile(
  file: string,
  onPiece: (key: string, text: string, item: boolean) => void,
  chunkBytes = READ_CHUNK,
): void {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    let carried: Buffer[] = []; // the start of the current piece, from earlier chunks
    let from = -1; // where the current piece starts in this chunk; -1 = none
    let depth = 0;
    let key = "";
    let list = false;
    let inString = false;
    let escaped = false;
    let closed = false;

    const take = (end: number): string => {
      const last = chunk.subarray(from, end);
      const text = (carried.length ? Buffer.concat([...carried, last]) : last).toString("utf8");
      carried = [];
      from = -1;
      return text;
    };
    const piece = (end: number): void => {
      if (from >= 0) {
        onPiece(key, take(end), list);
      }
      if (!list) {
        key = "";
      }
    };

    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunkBytes, null);
      if (n === 0) {
        break;
      }
      for (let i = 0; i < n; i++) {
        const c = chunk[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (c === 0x5c) {
            escaped = true;
          } else if (c === 0x22) {
            inString = false;
          }
          continue;
        }
        switch (c) {
          case 0x20:
          case 0x09:
          case 0x0a:
          case 0x0d:
            break;
          case 0x7b: // {
          case 0x5b: // [
            depth++;
            if (depth === 1) {
              break;
            }
            if (depth === 2 && c === 0x5b && LISTS.has(key)) {
              list = true;
            } else if (from < 0) {
              from = i;
            }
            break;
          case 0x7d: // }
          case 0x5d: // ]
            if (list && depth === 2) {
              piece(i);
              list = false;
              key = "";
            } else if (depth === 1) {
              piece(i);
              closed = true;
            }
            depth--;
            break;
          case 0x3a: // :
            if (depth === 1 && key === "") {
              key = JSON.parse(take(i)) as string;
            }
            break;
          case 0x2c: // ,
            if (depth === (list ? 2 : 1)) {
              piece(i);
            }
            break;
          default:
            if (c === 0x22) {
              inString = true;
            }
            if (from < 0) {
              from = i;
            }
        }
      }
      if (from >= 0) {
        carried.push(Buffer.from(chunk.subarray(from, n)));
        from = 0;
      }
    }
    if (!closed || depth !== 0) {
      throw new Error("the file ends inside the run");
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** What shows that a file was written to: the scrubber keeps its inode and length, so the times tell. */
function fileStamp(file: string): string {
  const s = fs.statSync(file, { bigint: true });
  return `${s.ino} ${s.size} ${s.mtimeNs} ${s.ctimeNs}`;
}

const READ_TRIES = 3;

/**
 * A run from its file, with the store that holds its calls. Throws on a file that is not a run.
 *
 * The secret keeper's scrubber rewrites a quiet record in place: the same inode and length, with all that follows a
 * replaced key moved left. A piece read before that write and the next one read after it make a text that misses as
 * many characters from the middle of a call, and it still parses (bug id `forensic-run-torn-read`). So a read during
 * which the file changed is not taken. Not covered: a read that starts while the scrubber's one write is under way.
 */
export function readRunFile(file: string): { run: any; store: RunStore } {
  for (let attempt = 1; attempt <= READ_TRIES; attempt++) {
    const before = fileStamp(file);
    try {
      const read = readRunOnce(file);
      if (fileStamp(file) === before) {
        return read;
      }
    } catch (err) {
      if (fileStamp(file) === before) {
        throw err; // nothing changed under us: the file itself is not a run
      }
    }
  }
  throw new Error("the run file changed during every read of it");
}

function readRunOnce(file: string): { run: any; store: RunStore } {
  const store = new RunStore();
  const run: any = { dumps: [] };
  let hasDumps = false;
  scanRunFile(file, (key, text, item) => {
    if (item && key === "pool") {
      store.addPoolText(text);
    } else if (item && key === "dumps") {
      hasDumps = true;
      run.dumps.push(store.addFromFile(text));
    } else if (key === "dumps") {
      throw new Error("`dumps` is not a list");
    } else if (key !== "v") {
      run[key] = JSON.parse(text);
    }
  });
  if (!run.runId || !hasDumps) {
    throw new Error("no run in the file");
  }
  return { run, store };
}
