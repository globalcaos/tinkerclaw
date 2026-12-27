import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMatcher } from "./matcher.js";
import { fileHolds, redactFile, sniffKind } from "./redact.js";

/** Runs at the moment the clean copy gets its rights, just before it takes the original's place. */
const onChmod = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const chmod: typeof actual.chmod = async (path, mode) => {
    onChmod.run?.();
    await actual.chmod(path, mode);
  };
  return { ...actual, chmod };
});

const TOKEN = "[forgotten 2026-10-25]";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "forget-redact-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("redactFile", () => {
  it("replaces the fact in a note and keeps every other byte, CRLF and a missing last newline included", async () => {
    const p = join(dir, "note.md");
    writeFileSync(
      p,
      "# Contacts\r\nDad: +34 600 11 12 22\nnothing here\nend without newline 34600111222",
    );
    const m = buildMatcher("+34 600 11 12 22");
    const out = await redactFile(p, m, TOKEN, { dryRun: false });
    expect(out).toMatchObject({ lines: 2, copies: 2, unredacted: 0, wrote: true });
    expect(readFileSync(p, "utf8")).toBe(
      `# Contacts\r\nDad: ${TOKEN}\nnothing here\nend without newline ${TOKEN}`,
    );
  });

  it("keeps each JSONL record valid and leaves untouched lines byte-identical", async () => {
    const p = join(dir, "s.jsonl");
    const untouched = '{"type":"session","id":"x",  "spaced":true}';
    const lines = [
      untouched,
      JSON.stringify({
        message: { role: "user", content: [{ type: "text", text: "my number is 600 111 222" }] },
      }),
      JSON.stringify({ phone: 600111222 }),
    ];
    writeFileSync(p, `${lines.join("\n")}\n`);
    const out = await redactFile(p, buildMatcher("600111222"), TOKEN, { dryRun: false });
    expect(out).toMatchObject({ lines: 2, unredacted: 0, wrote: true });
    const after = readFileSync(p, "utf8").split("\n");
    expect(after[0]).toBe(untouched);
    expect(JSON.parse(after[1]).message.content[0].text).toBe(`my number is ${TOKEN}`);
    expect(JSON.parse(after[2])).toEqual({ phone: TOKEN });
    expect(after[3]).toBe("");
  });

  it("cleans a fact that starts a line of a chat message, and keeps the line breaks", async () => {
    const p = join(dir, "lines.jsonl");
    const record = (fact: string) => `${JSON.stringify({ text: `One.\n${fact}\nTwo.` })}\n`;
    writeFileSync(p, record("blue harbor"));
    const out = await redactFile(p, buildMatcher("blue harbor"), TOKEN, { dryRun: false });
    expect(out).toMatchObject({ copies: 1, unredacted: 0, wrote: true });
    expect(readFileSync(p, "utf8")).toBe(record(TOKEN));
  });

  it("a dry run counts and writes nothing; a file without the fact is never rewritten", async () => {
    const p = join(dir, "a.md");
    writeFileSync(p, "Dad: 600111222\n");
    const before = statSync(p).mtimeMs;
    const dry = await redactFile(p, buildMatcher("600111222"), TOKEN, { dryRun: true });
    expect(dry).toMatchObject({ lines: 1, copies: 1, wrote: false });
    expect(readFileSync(p, "utf8")).toBe("Dad: 600111222\n");
    const clean = join(dir, "b.md");
    writeFileSync(clean, "nothing\n");
    const none = await redactFile(clean, buildMatcher("600111222"), TOKEN, { dryRun: false });
    expect(none).toMatchObject({ lines: 0, wrote: false });
    expect(statSync(p).mtimeMs).toBe(before);
  });

  it("keeps a pretty-printed JSON file valid", async () => {
    const p = join(dir, "short-term.json");
    writeFileSync(p, JSON.stringify({ items: [{ text: "Dad +34 600 11 12 22" }] }, null, 2));
    await redactFile(p, buildMatcher("+34 600 11 12 22"), TOKEN, { dryRun: false });
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ items: [{ text: `Dad ${TOKEN}` }] });
  });
});

describe("redactFile when the disk or the folder does not help", () => {
  it.skipIf(process.platform === "win32")(
    "keeps the original when the system writes only a part of the clean copy",
    () => {
      const p = join(dir, "note.md");
      const text = `Dad: 600111222\n${"filler line of a note\n".repeat(20_000)}`;
      writeFileSync(p, text);
      // With a file size limit the system writes 200 KB of the 430 KB and reports the short count
      // without an error, as a disk that fills up does. Only the next write fails.
      const code = `
        import { buildMatcher } from ${JSON.stringify(new URL("./matcher.ts", import.meta.url).href)};
        import { redactFile } from ${JSON.stringify(new URL("./redact.ts", import.meta.url).href)};
        const m = buildMatcher("600111222");
        await redactFile(process.argv[1], m, "[forgotten]", { dryRun: false }).then(
          (out) => console.log(JSON.stringify(out)),
          (err) => console.log(err.code),
        );`;
      const out = execFileSync(
        "bash",
        [
          "-c",
          'ulimit -f 200; exec "$0" --import tsx --input-type=module -e "$1" "$2"',
          process.execPath,
          code,
          p,
        ],
        { encoding: "utf8" },
      );
      expect(readFileSync(p, "utf8") === text, "the original is untouched").toBe(true);
      expect(out.trim()).toBe("EFBIG");
      expect(readdirSync(dir)).toEqual(["note.md"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "never writes through a link that waits under the temp file's name",
    async () => {
      const p = join(dir, "note.md");
      writeFileSync(p, "Dad: 600111222\n");
      const other = join(dir, "other.txt");
      writeFileSync(other, "keep me\n");
      symlinkSync(other, join(dir, `.note.md.forget-${process.pid}.tmp`));
      await redactFile(p, buildMatcher("600111222"), TOKEN, { dryRun: false });
      expect(readFileSync(other, "utf8")).toBe("keep me\n");
      expect(lstatSync(p).isFile()).toBe(true);
      expect(readFileSync(p, "utf8")).toBe(`Dad: ${TOKEN}\n`);
    },
  );

  it.skipIf(process.platform === "win32")(
    "cleans the file a link points at and leaves the link in place",
    async () => {
      const real = join(dir, "real.jsonl");
      writeFileSync(real, "Dad: 600111222\n");
      const link = join(dir, "history.jsonl");
      symlinkSync(real, link);
      const out = await redactFile(link, buildMatcher("600111222"), TOKEN, { dryRun: false });
      expect(out.wrote).toBe(true);
      expect(readFileSync(real, "utf8")).toBe(`Dad: ${TOKEN}\n`);
      expect(readlinkSync(link)).toBe(real);
    },
  );

  it("gives up on a line over 64 MB instead of holding all of it in memory", async () => {
    const p = join(dir, "dump.json");
    const fd = openSync(p, "w");
    writeSync(fd, '{"phone":"600111222","blob":"');
    const mb = Buffer.alloc(1 << 20, "x");
    for (let i = 0; i < 65; i += 1) {
      writeSync(fd, mb);
    }
    writeSync(fd, '"}');
    closeSync(fd);
    const before = statSync(p);
    for (const dryRun of [true, false]) {
      await expect(redactFile(p, buildMatcher("600111222"), TOKEN, { dryRun })).rejects.toThrow(
        /longer than 64 MB/,
      );
    }
    expect(statSync(p)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
    expect(readdirSync(dir)).toEqual(["dump.json"]);
  });
});

// FORK 2026-12-27: an invented name. A real one is swapped by the publish sanitizer, case by case, and the
// public copy of this test then fails (rule66-1226).
describe("redactFile with non-ASCII neighbours", () => {
  it("finds and redacts a text fact inside curly quotes, before an em dash and with different accent case", async () => {
    const p = join(dir, "note.md");
    writeFileSync(
      p,
      "He signed “Òrrin Vakdal” on the form\nòrrin vakdal’s desk\nÒRRIN VAKDAL—again\n",
    );
    const m = buildMatcher("Òrrin Vakdal");
    expect(await fileHolds(p, m)).toBe(true);
    const out = await redactFile(p, m, TOKEN, { dryRun: false });
    expect(out).toMatchObject({ lines: 3, copies: 3, unredacted: 0, wrote: true });
    expect(readFileSync(p, "utf8")).toBe(
      `He signed “${TOKEN}” on the form\n${TOKEN}’s desk\n${TOKEN}—again\n`,
    );
  });

  it("finds a non-ASCII fact whose accented letter is cut by the chunk edge", async () => {
    const p = join(dir, "big.md");
    // "Ò" is two bytes; the first chunk ends between them.
    const pad = "x".repeat((1 << 20) - 2);
    writeFileSync(p, `${pad} Òrrin Vakdal tail`);
    expect(await fileHolds(p, buildMatcher("Òrrin Vakdal"))).toBe(true);
  });
});

describe("fileHolds / sniffKind", () => {
  it("finds a fact that straddles two read chunks", async () => {
    const p = join(dir, "big.txt");
    const pad = "x".repeat((1 << 20) - 5);
    writeFileSync(p, `${pad} 600111222 tail`);
    expect(await fileHolds(p, buildMatcher("600111222"))).toBe(true);
    expect(await fileHolds(p, buildMatcher("700111222"))).toBe(false);
  });

  it("tells a binary store from text by a NUL byte", async () => {
    const bin = join(dir, "x.sqlite");
    writeFileSync(bin, Buffer.from([0x53, 0x51, 0x00, 0x4c]));
    const txt = join(dir, "x.txt");
    writeFileSync(txt, "plain");
    expect(await sniffKind(bin)).toBe("binary");
    expect(await sniffKind(txt)).toBe("text");
  });
});

/** The class behind every handle `open()` returns, to watch or break its writes. */
async function fileHandleClass(): Promise<FileHandle> {
  const fh = await open(join(dir, "probe"), "w");
  await fh.close();
  return Object.getPrototypeOf(fh) as FileHandle;
}

describe("redactFile's temporary copy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is never written through a link that waits under a name it could use", async () => {
    const note = join(dir, "note.md");
    const other = join(dir, "other.txt");
    writeFileSync(note, "Dad: 600 111 222\n");
    writeFileSync(other, "another file");
    // The one name a run used to take: the file's name and the process id.
    symlinkSync(other, join(dir, `.note.md.forget-${process.pid}.tmp`));

    const out = await redactFile(note, buildMatcher("600111222"), TOKEN, { dryRun: false });
    expect(out.wrote).toBe(true);
    expect(readFileSync(other, "utf8")).toBe("another file");
    expect(lstatSync(note).isSymbolicLink()).toBe(false);
    expect(readFileSync(note, "utf8")).toBe(`Dad: ${TOKEN}\n`);
  });

  it("has a new name each time and is not left behind", async () => {
    const note = join(dir, "note.md");
    const temps = () => readdirSync(dir).filter((n) => n.includes(".forget-"));
    const handles = await fileHandleClass();
    const write = handles.write;
    const names = new Set<string>();
    vi.spyOn(handles, "write").mockImplementation(function (this: FileHandle, ...args: unknown[]) {
      temps().forEach((n) => names.add(n));
      return Reflect.apply(write, this, args);
    } as typeof handles.write);
    for (let i = 0; i < 2; i += 1) {
      writeFileSync(note, "Dad: 600 111 222\n");
      await redactFile(note, buildMatcher("600111222"), TOKEN, { dryRun: false });
    }
    expect(names.size).toBe(2);
    expect(temps()).toEqual([]);
  });
});

describe("redactFile on a chat that goes on", () => {
  afterEach(() => {
    onChmod.run = undefined;
  });

  it("keeps the turn that arrives while the clean copy takes the place of the original", async () => {
    const chat = join(dir, "s1.jsonl");
    const turn = (text: string) => `${JSON.stringify({ content: text })}\n`;
    writeFileSync(chat, turn("my number is 600 111 222"));
    onChmod.run = () => {
      onChmod.run = undefined;
      appendFileSync(chat, turn("and the garden needs water"));
    };
    const out = await redactFile(chat, buildMatcher("600111222"), TOKEN, { dryRun: false });
    expect(out).toMatchObject({ copies: 1, unredacted: 0, wrote: true });
    expect(readFileSync(chat, "utf8")).toBe(
      turn(`my number is ${TOKEN}`) + turn("and the garden needs water"),
    );
  });
});

describe("redactFile when a write does not go through", () => {
  const TEXT = `Dad: 600 111 222\n${"a line to keep\n".repeat(50)}`;
  const temps = () => readdirSync(dir).filter((n) => n.includes(".forget-"));
  let note: string;

  /** From here on the disk takes `limit(length)` bytes of each write. */
  async function diskTakes(limit: (length: number) => number) {
    const handles = await fileHandleClass();
    const write = handles.write;
    vi.spyOn(handles, "write").mockImplementation(function (
      this: FileHandle,
      data: Buffer,
      offset = 0,
      length = data.length - offset,
    ) {
      return Reflect.apply(write, this, [data, offset, limit(length)]);
    } as typeof handles.write);
  }

  beforeEach(() => {
    note = join(dir, "note.md");
    writeFileSync(note, TEXT);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes the rest when the disk takes only part of it", async () => {
    await diskTakes((length) => Math.ceil(length / 3));
    const out = await redactFile(note, buildMatcher("600111222"), TOKEN, { dryRun: false });
    expect(out.wrote).toBe(true);
    expect(readFileSync(note, "utf8")).toBe(TEXT.replace("600 111 222", TOKEN));
  });

  it.each([
    ["takes no more bytes", () => 0],
    [
      "is full",
      () => {
        throw new Error("ENOSPC: no space left on device, write");
      },
    ],
  ])("keeps the original and leaves no copy when the disk %s", async (_what, limit) => {
    await diskTakes(limit);
    await expect(
      redactFile(note, buildMatcher("600111222"), TOKEN, { dryRun: false }),
    ).rejects.toThrow(/no more bytes|ENOSPC/);
    expect(readFileSync(note, "utf8")).toBe(TEXT);
    expect(temps()).toEqual([]);
  });
});

/** How many descriptors of this process are open on `path` (Linux only). */
function openDescriptors(path: string): number {
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === path;
    } catch {
      return false; // closed meanwhile
    }
  }).length;
}

describe("redactFile when the disk refuses", () => {
  // Root may write in a read-only folder, so the refusal cannot be staged there.
  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
    "closes the file it reads when the temporary copy cannot be created",
    async () => {
      const locked = join(realpathSync(dir), "locked");
      const note = join(locked, "note.md");
      mkdirSync(locked);
      writeFileSync(note, "Dad: 600 111 222\n");
      chmodSync(locked, 0o555);
      try {
        await expect(
          redactFile(note, buildMatcher("600111222"), TOKEN, { dryRun: false }),
        ).rejects.toThrow(/EACCES/);
        expect(openDescriptors(note)).toBe(0);
      } finally {
        chmodSync(locked, 0o755);
      }
      expect(readdirSync(locked)).toEqual(["note.md"]);
    },
  );
});
