/**
 * FORK 2026-11-28: read a byte range of a JSONL file as lines, in slices, giving the event loop
 * back between slices.
 *
 * Lines are split exactly as `readline` splits them (`\r\n`, `\n`, or a lone `\r`), so a fold over
 * these lines sees what a `readline` scan of the same bytes sees. Only bytes up to the last `\n` in
 * the range are consumed; what follows it (a line still being written, or the file's last line
 * without a newline) is returned as `partial`, for the caller to treat as `readline` would at EOF
 * without committing to it.
 */
import fs from "node:fs";

/** The same line breaks as node:readline (`/\r?\n|\r(?!\n)/`). */
export const READLINE_LINE_BREAK = /\r\n|\n|\r/;

export const JSONL_SLICE_BYTES = 1024 * 1024;
const PROBE_BYTES = 4096;

export type JsonlRangeResult = {
  /** Offset after the last `\n` consumed: where the next read starts. */
  offset: number;
  /** Start of the last complete line consumed (its first byte), or -1 when none was. */
  lastLineStart: number;
  /** Text after the last `\n` (possibly empty). Not consumed. */
  partial: string;
};

export type JsonlSliceOptions = {
  sliceBytes?: number;
  pause?: () => Promise<void>;
  /** Wraps each slice's synchronous work (used to time it for the stall watchdog). */
  runSlice?: <T>(fn: () => T) => T;
};

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function readJsonlRangeInSlices(params: {
  filePath: string;
  start: number;
  end: number;
  onLine: (line: string) => void;
  opts?: JsonlSliceOptions;
}): Promise<JsonlRangeResult> {
  const slice = Math.max(1, params.opts?.sliceBytes ?? JSONL_SLICE_BYTES);
  const pause = params.opts?.pause ?? yieldToEventLoop;
  const runSlice = params.opts?.runSlice ?? (<T>(fn: () => T): T => fn());
  const handle = await fs.promises.open(params.filePath, "r");
  try {
    let offset = params.start;
    let lastLineStart = -1;
    let want = slice;
    for (;;) {
      const end = Math.min(params.end, offset + want);
      const buf = Buffer.allocUnsafe(Math.max(0, end - offset));
      let read = 0;
      while (read < buf.length) {
        const { bytesRead } = await handle.read(buf, read, buf.length - read, offset + read);
        if (bytesRead <= 0) {
          break;
        }
        read += bytesRead;
      }
      const chunk = buf.subarray(0, read);
      const cut = chunk.lastIndexOf(0x0a);
      const atEnd = end >= params.end || read < buf.length;
      if (cut < 0 && !atEnd) {
        want *= 2; // one line longer than the slice: read it whole
        continue;
      }
      if (cut >= 0) {
        const sliceStart = offset;
        runSlice(() => {
          const text = chunk.subarray(0, cut + 1).toString("utf8");
          const lines = text.split(READLINE_LINE_BREAK);
          // The text ends with a break, so the last element is "" and not a line.
          for (let i = 0; i < lines.length - 1; i++) {
            params.onLine(lines[i] ?? "");
          }
        });
        const previousBreak = cut > 0 ? chunk.lastIndexOf(0x0a, cut - 1) : -1;
        lastLineStart = sliceStart + previousBreak + 1;
        offset += cut + 1;
      }
      if (atEnd) {
        return {
          offset,
          lastLineStart,
          partial: chunk.subarray(cut + 1).toString("utf8"),
        };
      }
      want = slice;
      await pause();
    }
  } finally {
    await handle.close();
  }
}

/** The first bytes at `start` (at most 4 KiB, never past `end`): a rewrite detector. */
export function readProbe(filePath: string, start: number, end: number): Buffer {
  const len = Math.max(0, Math.min(PROBE_BYTES, end - start));
  const buf = Buffer.alloc(len);
  if (len === 0) {
    return buf;
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}
