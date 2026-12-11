/**
 * The streaming reader of a forensic run file of the earlier forms: everything spelled out per call (before
 * 2026-12-03), or the pool form (2026-12-03, bug id `forensic-run-rewrite`: a pool of messages, sections and tool
 * lists, and calls that point into it with `{"$pool": ...}` and `{"$join": ...}`).
 *
 * Since 2026-12-09 (bug id `forensic-run-whole-reads`) a run is a log appended line by line (`run-log.ts`); this
 * reader is what turns an old file into one, a piece at a time, the first time its chat is touched.
 */
import fs from "node:fs";

const READ_CHUNK = 4 * 1024 * 1024;
const LISTS = new Set(["pool", "dumps"]);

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
