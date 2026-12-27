/**
 * FORK 2026-11-28: read a byte range of a JSONL file as lines, in slices, giving the event loop
 * back between slices.
 *
 * Lines are split exactly as `readline` splits them (`\r\n`, `\n`, or a lone `\r`), so a fold over
 * these lines sees what a `readline` scan of the same bytes sees. Only bytes up to the last `\n` in
 * the range are consumed; what follows it (a line still being written, or the file's last line
 * without a newline) is returned as `partial`, for the caller to treat as `readline` would at EOF
 * without committing to it.
 *
 * FORK 2026-12-23 (bug-log `sessions-usage-window-reread`): the bytes read at once and the time the
 * loop is held are two settings. They were one, `sliceBytes`, and every slice cost two loop turns
 * (its read, then its pause): on a gateway whose turns take 58 ms, 256 KiB slices read 4 GB in
 * half an hour however little of that was work. `sliceMs` bounds the work between two pauses, a
 * range of at most `syncBytes` is read without waiting for a turn at all, and `skipLine` drops a
 * line before it is decoded.
 */
import fs from "node:fs";

/** The same line breaks as node:readline (`/\r?\n|\r(?!\n)/`). */
export const READLINE_LINE_BREAK = /\r\n|\n|\r/;

export const JSONL_SLICE_BYTES = 1024 * 1024;
const PROBE_BYTES = 4096;
const LF = 0x0a;
const CR = 0x0d;

export type JsonlRangeResult = {
  /** Offset after the last `\n` consumed: where the next read starts. */
  offset: number;
  /** Start of the last complete line consumed (its first byte), or -1 when none was. */
  lastLineStart: number;
  /** The first bytes of that line as they were read (readProbe of it, but of what `onLine` got). */
  lastLineProbe: Buffer | undefined;
  /** Text after the last `\n` (possibly empty). Not consumed. */
  partial: string;
};

export type JsonlSliceOptions = {
  /** Bytes read at once. */
  sliceBytes?: number;
  /** Longest run of lines, in ms, between two pauses (default: all the lines of one read). */
  sliceMs?: number;
  /** A range of at most this many bytes is read synchronously, on the caller's turn (default 0: never). */
  syncBytes?: number;
  pause?: () => Promise<void>;
  /** Wraps each slice's synchronous work (used to time it for the stall watchdog). */
  runSlice?: <T>(fn: () => T) => T;
};

export const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

type RangeSource = {
  read: (buf: Buffer, at: number, length: number, position: number) => number | Promise<number>;
  close: () => void | Promise<void>;
};

async function openRange(filePath: string, sync: boolean): Promise<RangeSource> {
  if (sync) {
    const fd = fs.openSync(filePath, "r");
    return {
      read: (buf, at, length, position) => fs.readSync(fd, buf, at, length, position),
      close: () => fs.closeSync(fd),
    };
  }
  const handle = await fs.promises.open(filePath, "r");
  return {
    read: async (buf, at, length, position) =>
      (await handle.read(buf, at, length, position)).bytesRead,
    close: () => handle.close(),
  };
}

/** `text` holds one `\n`-ended line without its `\n`: hand on the lines `readline` would. */
function emitLines(text: string, hasCarriageReturn: boolean, onLine: (line: string) => void): void {
  if (!hasCarriageReturn) {
    onLine(text);
    return;
  }
  const line = text.endsWith("\r") ? text.slice(0, -1) : text;
  for (const piece of line.split("\r")) {
    onLine(piece);
  }
}

export async function readJsonlRangeInSlices(params: {
  filePath: string;
  start: number;
  end: number;
  onLine: (line: string) => void;
  /** True for a line `onLine` would do nothing with, told from its bytes `chunk[start, end)`. */
  skipLine?: (chunk: Buffer, start: number, end: number) => boolean;
  opts?: JsonlSliceOptions;
}): Promise<JsonlRangeResult> {
  const { onLine, skipLine, opts } = params;
  const slice = Math.max(1, opts?.sliceBytes ?? JSONL_SLICE_BYTES);
  const sliceMs = opts?.sliceMs ?? Number.POSITIVE_INFINITY;
  const pause = opts?.pause ?? yieldToEventLoop;
  const runSlice = opts?.runSlice ?? (<T>(fn: () => T): T => fn());
  const syncBytes = opts?.syncBytes ?? 0;
  const source = await openRange(
    params.filePath,
    syncBytes > 0 && params.end - params.start <= syncBytes,
  );
  try {
    let offset = params.start;
    let lastLineStart = -1;
    let lastLineProbe: Buffer | undefined;
    let want = slice;
    for (;;) {
      const end = Math.min(params.end, offset + want);
      const buf = Buffer.allocUnsafe(Math.max(0, end - offset));
      let read = 0;
      while (read < buf.length) {
        const bytesRead = await source.read(buf, read, buf.length - read, offset + read);
        if (bytesRead <= 0) {
          break;
        }
        read += bytesRead;
      }
      const chunk = buf.subarray(0, read);
      const cut = chunk.lastIndexOf(LF);
      const atEnd = end >= params.end || read < buf.length;
      if (cut < 0 && !atEnd) {
        want *= 2; // one line longer than the slice: read it whole
        continue;
      }
      let pos = 0;
      let nextCr = chunk.indexOf(CR);
      // Hands on lines until the slice's time is up; true when some of this chunk are left.
      const lines = (): boolean => {
        const until = performance.now() + sliceMs;
        while (pos <= cut) {
          const eol = chunk.indexOf(LF, pos);
          if (nextCr >= 0 && nextCr < pos) {
            nextCr = chunk.indexOf(CR, pos);
          }
          const hasCr = nextCr >= 0 && nextCr < eol;
          if (hasCr || !skipLine?.(chunk, pos, eol)) {
            emitLines(chunk.toString("utf8", pos, eol), hasCr, onLine);
          }
          lastLineStart = offset + pos;
          pos = eol + 1;
          if (performance.now() >= until) {
            return pos <= cut;
          }
        }
        return false;
      };
      let more = cut >= 0;
      while (more) {
        more = runSlice(lines);
        if (more) {
          await pause();
        }
      }
      if (cut >= 0) {
        const at = lastLineStart - offset;
        lastLineProbe = Buffer.from(chunk.subarray(at, Math.min(at + PROBE_BYTES, cut + 1)));
      }
      offset += cut + 1;
      if (atEnd) {
        return {
          offset,
          lastLineStart,
          lastLineProbe,
          partial: chunk.toString("utf8", cut + 1),
        };
      }
      want = slice;
      await pause();
    }
  } finally {
    await source.close();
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
