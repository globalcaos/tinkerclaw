import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openTranscriptIndex } from "openclaw/plugin-sdk/memory-engram";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FactError,
  followUpPass,
  forgetState,
  runForget,
  type ForgetConfig,
  type ForgetEnv,
} from "./forget.js";
import type { MemoryIndexManager } from "./indexes.js";
import { buildMatcher } from "./matcher.js";
import { headline, type Receipt } from "./receipt.js";

/** Holds the reader of a saved receipt between its read and what it does with it. */
const receiptRead = vi.hoisted(() => ({ hold: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = async (...args: Parameters<typeof actual.readFile>) => {
    const data = await actual.readFile(...args);
    const [file] = args;
    if (typeof file === "string" && /[\\/]receipts[\\/]/.test(file)) {
      await receiptRead.hold?.();
    }
    return data;
  };
  return { ...actual, readFile };
});

const FACT = "+34 600 11 12 22";
const SPELLED = "+34 600 11 12 22";
const NOW = new Date("2026-10-25T18:00:00Z");

let base: string;
let home: string;
let state: string;
let ws: string;

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const userLine = (text: string) =>
  `${JSON.stringify({
    type: "message",
    timestamp: "2026-10-20T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "pipe",
  });

/** A memory search index that serves the fact until it is re-synced. */
function fakeMemoryIndex() {
  const calls: Array<Record<string, unknown> | undefined> = [];
  let clean = false;
  const manager: MemoryIndexManager = {
    async search() {
      return clean ? [] : [{ path: "MEMORY.md", snippet: `Dad: ${SPELLED}` }];
    },
    async sync(params) {
      calls.push(params);
      clean = true;
    },
  };
  return { manager, calls };
}

function world() {
  put(join(ws, "MEMORY.md"), `# Memory\n- Dad's phone: ${SPELLED}\n- other line\n`);
  put(join(ws, "TOOLS.md"), "nothing to forget here\n");
  put(join(ws, "memory", "2026-10-20.md"), `Talked to dad (34600111222).\n`);
  put(join(ws, "memory", "archive", "old.md"), `old copy ${SPELLED}\n`);
  put(
    join(ws, "memory", ".dreams", "short-term-recall.json"),
    JSON.stringify({ entries: [{ snippet: `dad ${SPELLED}` }] }, null, 2),
  );
  put(
    join(state, "agents", "main", "sessions", "s1.jsonl"),
    userLine("hello") + userLine(`dad is ${SPELLED}`),
  );
  put(
    join(state, "agents", "main", "sessions", "s1.checkpoint.1.jsonl"),
    userLine(`dad is ${SPELLED}`),
  );
  put(join(state, "agents", "main", "agent", "auth-profiles.json"), `{"note":"${SPELLED}"}`);
  put(
    join(state, "engram", "events", "agent_main.jsonl"),
    `${JSON.stringify({ content: `noted ${SPELLED}` })}\n`,
  );
  put(join(state, "engram", "packs", "p.json"), JSON.stringify({ pack: `dad ${SPELLED}` }));
  put(join(state, "wiki", "main", "entities", "dad.md"), `Phone ${SPELLED}\n`);
  put(join(state, "backups", "dump.jsonl"), `${JSON.stringify({ t: SPELLED })}\n`);
  put(join(state, "backups", "nightly.tar.gz"), "not really gzip");
  put(join(home, ".claude", "projects", "p", "abc.jsonl"), userLine(`dad is ${SPELLED}`));
  put(join(home, ".claude", "projects", "p", "memory", "dad.md"), `Dad ${SPELLED}\n`);
  // The engram transcript index, built the way total-recall builds it.
  const index = openTranscriptIndex(join(state, "engram", "transcripts-main.sqlite"));
  index.syncFile(join(state, "agents", "main", "sessions", "s1.jsonl"), Date.now() + 5000);
  index.close();
  // The workspace is a git repo with a remote, and the fact is in its history.
  git(ws, "init", "-q");
  git(ws, "add", "MEMORY.md");
  git(ws, "commit", "-qm", "memory");
  git(ws, "remote", "add", "origin", join(base, "nowhere.git"));
}

function env(mode: ForgetConfig["mode"], manager: MemoryIndexManager | null): ForgetEnv {
  return {
    stateDir: state,
    home,
    workspaceDirs: [ws],
    agentIds: ["main"],
    memoryExtraPaths: [],
    autoMemoryDir: null,
    config: {
      mode,
      extraRoots: [],
      backupDirs: [join(state, "backups")],
      remoteCopies: ["encrypted nightly backup on Google Drive"],
      claudeCode: true,
      gitHistory: true,
      maxBinaryScanMB: 64,
    },
    getMemoryManager: async () => ({
      manager,
      error: manager ? undefined : "memory plugin unavailable",
    }),
    now: () => NOW,
    followUpDelaysMs: [],
  };
}

const row = (r: Receipt, place: string) => r.places.find((p) => p.place === place);
const forget = async (e: ForgetEnv) => {
  const { confirm } = await runForget({ fact: FACT }, e);
  return await runForget({ fact: FACT, confirm }, e);
};
const holds = (path: string) =>
  /600[\s().-]{0,3}11/.test(readFileSync(path, "utf8")) ||
  readFileSync(path, "utf8").includes("34600111222");

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "forget-e2e-"));
  home = join(base, "home");
  state = join(home, ".openclaw");
  ws = join(state, "workspace");
  mkdirSync(ws, { recursive: true });
  forgetState().pending.clear();
});
afterEach(() => {
  receiptRead.hold = undefined;
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe("runForget", () => {
  it("previews every place, changes nothing, and in preview mode hands out no confirm code", async () => {
    world();
    const before = readFileSync(join(ws, "MEMORY.md"), "utf8");
    const { manager } = fakeMemoryIndex();
    const r = await runForget({ fact: FACT, label: "dad's number" }, env("preview", manager));
    expect(r.mode).toBe("preview");
    expect(r.confirm).toBeUndefined();
    expect(r.note).toMatch(/preview mode/);
    expect(readFileSync(join(ws, "MEMORY.md"), "utf8")).toBe(before);
    expect(row(r, "note")?.status).toBe("found");
    expect(row(r, "old_versions")?.status).toBe("out_of_reach"); // git history + checkpoint copy
    expect(row(r, "summaries")?.status).toBe("found");
    expect(row(r, "chat_record")?.status).toBe("found");
    expect(row(r, "search_index")?.status).toBe("found");
    expect(row(r, "backups")?.status).toBe("out_of_reach");
    expect(row(r, "provider")?.status).toBe("out_of_reach");
    // The agent's credentials folder is never part of the chat record.
    expect(JSON.stringify(r)).not.toContain("auth-profiles");
  });

  it("refuses an apply in preview mode, and an unknown or mismatched confirm code", async () => {
    world();
    await expect(runForget({ fact: FACT, confirm: "abc" }, env("preview", null))).rejects.toThrow(
      FactError,
    );
    const p = await runForget({ fact: FACT }, env("apply", null));
    expect(p.confirm).toMatch(/^[0-9a-f]{8}$/);
    await expect(
      runForget({ fact: "+34 600 99 99 99", confirm: p.confirm }, env("apply", null)),
    ).rejects.toThrow(/unknown, expired or for another fact/);
    await expect(
      runForget({ fact: FACT, label: `dad ${SPELLED}` }, env("apply", null)),
    ).rejects.toThrow(/without containing it/);
  });

  it("apply redacts every reachable copy, rebuilds the indexes, and writes a receipt without the fact", async () => {
    world();
    const mem = fakeMemoryIndex();
    const e = env("apply", mem.manager);
    const preview = await runForget({ fact: FACT, label: "dad's number" }, e);
    const r = await runForget({ fact: FACT, label: "dad's number", confirm: preview.confirm }, e);
    expect(r.mode).toBe("apply");

    for (const f of [
      join(ws, "MEMORY.md"),
      join(ws, "memory", "2026-10-20.md"),
      join(ws, "memory", "archive", "old.md"),
      join(ws, "memory", ".dreams", "short-term-recall.json"),
      join(state, "agents", "main", "sessions", "s1.jsonl"),
      join(state, "agents", "main", "sessions", "s1.checkpoint.1.jsonl"),
      join(state, "engram", "events", "agent_main.jsonl"),
      join(state, "engram", "packs", "p.json"),
      join(state, "wiki", "main", "entities", "dad.md"),
      join(state, "backups", "dump.jsonl"),
      join(home, ".claude", "projects", "p", "abc.jsonl"),
      join(home, ".claude", "projects", "p", "memory", "dad.md"),
    ]) {
      expect(holds(f), f).toBe(false);
    }
    expect(readFileSync(join(ws, "MEMORY.md"), "utf8")).toBe(
      "# Memory\n- Dad's phone: [forgotten 2026-10-25]\n- other line\n",
    );
    // The credentials file is outside every swept place and keeps its bytes.
    expect(holds(join(state, "agents", "main", "agent", "auth-profiles.json"))).toBe(true);

    expect(row(r, "note")?.status).toBe("done");
    expect(row(r, "summaries")?.status).toBe("done");
    expect(row(r, "chat_record")?.status).toBe("done");
    expect(row(r, "search_index")?.items.map((i) => i.status)).toEqual(
      expect.arrayContaining(["done"]),
    );
    expect(
      row(r, "old_versions")?.items.some(
        (i) => i.path.includes("git history") && i.status === "out_of_reach",
      ),
    ).toBe(true);
    expect(
      row(r, "backups")
        ?.items.map((i) => i.status)
        .toSorted(),
    ).toEqual(["done", "out_of_reach", "out_of_reach", "out_of_reach"]); // dump.jsonl cleaned; the archive, the git remote and the Drive copy out of reach
    expect(row(r, "provider")?.status).toBe("out_of_reach");

    // The engram transcript index answers from the redacted transcript.
    const index = openTranscriptIndex(join(state, "engram", "transcripts-main.sqlite"));
    expect(index.search("34600111222")).toHaveLength(0);
    expect(index.search("600")).toHaveLength(0);
    expect(index.search("forgotten")).toHaveLength(1);
    index.close();
    // The memory search index was re-synced with the redacted gateway transcript.
    expect(mem.calls).toContainEqual({
      reason: "forget",
      sessionFiles: [join(state, "agents", "main", "sessions", "s1.jsonl")],
    });

    // The receipt names places, never the fact.
    const file = readFileSync(join(state, "data", "forget", "receipts", `${r.id}.json`), "utf8");
    expect(buildMatcher(FACT).scan.test(file)).toBe(false);
    expect(JSON.parse(file).label).toBe("dad's number");
    expect(readFileSync(join(state, "data", "forget", "receipts.md"), "utf8")).toContain(
      "dad's number",
    );
    // A confirm code works once.
    await expect(runForget({ fact: FACT, confirm: preview.confirm }, e)).rejects.toThrow(FactError);
  });

  it("a broken transcript index becomes a failed row: the other index is rebuilt and the receipt written", async () => {
    world();
    // Sorts before the good one, starts like a database and still holds the number.
    const broken = join(state, "engram", "transcripts-broken.sqlite");
    writeFileSync(broken, Buffer.from(`SQLite format 3\0${SPELLED} is all that is left of it`));
    const e = env("apply", null);
    const preview = await runForget({ fact: FACT }, e);
    const r = await runForget({ fact: FACT, confirm: preview.confirm }, e);

    expect(holds(join(ws, "MEMORY.md"))).toBe(false);
    const index = row(r, "search_index")?.items ?? [];
    expect(index.find((i) => i.path.endsWith("transcripts-broken.sqlite"))).toMatchObject({
      status: "failed",
      detail: expect.stringMatching(/could not rebuild/),
    });
    expect(index.find((i) => i.path.endsWith("transcripts-main.sqlite"))?.status).toBe("done");
    expect(
      JSON.parse(readFileSync(join(state, "data", "forget", "receipts", `${r.id}.json`), "utf8")),
    ).toMatchObject({ mode: "apply" });

    // A later pass that meets the same broken index says so too.
    appendFileSync(
      join(state, "agents", "main", "sessions", "s1.jsonl"),
      userLine(`again ${SPELLED}`),
    );
    const pass = await followUpPass(e, {
      matcher: buildMatcher(FACT),
      token: "[forgotten 2026-10-25]",
      fact: FACT,
      startedMs: Date.now() - 60_000,
    });
    expect(pass).toMatchObject({ copies: 1, failed: 1 });
  });

  it("a preview says it is held when only the git history still holds it", async () => {
    put(join(ws, "MEMORY.md"), `Dad: ${SPELLED}\n`);
    git(ws, "init", "-q");
    git(ws, "add", "MEMORY.md");
    git(ws, "commit", "-qm", "memory");
    put(join(ws, "MEMORY.md"), "Dad: moved to the phone book\n");
    const r = await runForget({ fact: FACT }, env("preview", null));
    expect(row(r, "old_versions")?.detail).toMatch(/stays in the git history/);
    expect(headline(r)).toMatch(/held in 1 of the 7 places/);
  });

  it.each([
    ["a number with other separators", "600 111 222", "call 600-111-222 today"],
    ["words with other spaces", "blue harbor lane", "she lives in Blue\nHarbor  Lane now"],
    ["a quote inside JSON", 'said "tango"', JSON.stringify({ text: 'he said "tango" twice' })],
  ])("finds %s in the git history too", async (_what, fact, old) => {
    put(join(ws, "MEMORY.md"), `${old}\n`);
    git(ws, "init", "-q");
    git(ws, "add", "MEMORY.md");
    git(ws, "commit", "-qm", "memory");
    put(join(ws, "MEMORY.md"), "moved to the phone book\n");
    const r = await runForget({ fact }, env("preview", null));
    expect(row(r, "old_versions")?.detail).toMatch(/stays in the git history .*\(1 commit/);
  });

  it("hands back a receipt, with that index as failed, when a transcript index is corrupt", async () => {
    world();
    put(join(state, "engram", "transcripts-old.sqlite"), "not a database ".repeat(400));
    const e = env("apply", null);
    const preview = await runForget({ fact: FACT }, e);
    const r = await runForget({ fact: FACT, confirm: preview.confirm }, e);

    expect(holds(join(ws, "MEMORY.md"))).toBe(false);
    const index = row(r, "search_index");
    expect(index?.status).toBe("failed");
    expect(index?.detail).toContain("transcripts-old.sqlite");
    expect(index?.items.find((i) => i.path.endsWith("transcripts-main.sqlite"))?.status).toBe(
      "done",
    );
  });

  it.each([
    ["cannot be read again", "failed", (p: string) => mkdirSync(p)],
    ["is gone", "done", () => {}],
  ] as const)("calls a store that %s %s", async (_what, status, replace) => {
    world();
    const store = join(state, "engram", "vectors.db");
    put(store, `\0\0 ${SPELLED}`);
    // The memory index syncs between the search and the last check of the binary stores.
    const manager: MemoryIndexManager = {
      search: async () => [],
      sync: async () => {
        rmSync(store, { recursive: true, force: true });
        replace(store);
      },
    };
    const e = env("apply", manager);
    const preview = await runForget({ fact: FACT }, e);
    const r = await runForget({ fact: FACT, confirm: preview.confirm }, e);

    const items = row(r, "search_index")?.items;
    expect(items?.find((i) => i.path.endsWith("vectors.db"))?.status).toBe(status);
  });

  it("moves the forget epoch only when an apply or a follow-up rewrote files", async () => {
    // total-recall reads this epoch and drops its memoised stores and packs when it moves.
    const key = Symbol.for("openclaw.memory.forget-epoch");
    const epoch = () => (globalThis as Record<symbol, number | undefined>)[key] ?? 0;
    world();
    const e = env("apply", null);
    const start = epoch();
    const preview = await runForget({ fact: FACT }, e);
    expect(epoch()).toBe(start);
    await runForget({ fact: FACT, confirm: preview.confirm }, e);
    expect(epoch()).toBe(start + 1);
    const job = {
      matcher: buildMatcher(FACT),
      token: "[forgotten 2026-10-25]",
      fact: FACT,
      startedMs: Date.now() - 60_000,
    };
    await followUpPass(e, job);
    expect(epoch()).toBe(start + 1);
    appendFileSync(
      join(state, "agents", "main", "sessions", "s1.jsonl"),
      userLine(`again ${SPELLED}`),
    );
    await followUpPass(e, job);
    expect(epoch()).toBe(start + 2);
  });

  it("the follow-up pass cleans the copies the request itself added after the apply", async () => {
    world();
    const e = env("apply", null);
    const preview = await runForget({ fact: FACT }, e);
    await runForget({ fact: FACT, confirm: preview.confirm }, e);
    const s1 = join(state, "agents", "main", "sessions", "s1.jsonl");
    appendFileSync(s1, userLine(`please forget ${SPELLED}`));
    const pass = await followUpPass(e, {
      matcher: buildMatcher(FACT),
      token: "[forgotten 2026-10-25]",
      fact: FACT,
      startedMs: Date.now() - 60_000,
    });
    expect(pass).toMatchObject({ files: 1, copies: 1, failed: 0 });
    expect(holds(s1)).toBe(false);
  });

  it("the follow-up pass reads a file whose time lies a clock tick before the apply began", async () => {
    world();
    const e = env("apply", null);
    const preview = await runForget({ fact: FACT }, e);
    await runForget({ fact: FACT, confirm: preview.confirm }, e);
    const s1 = join(state, "agents", "main", "sessions", "s1.jsonl");
    appendFileSync(s1, userLine(`please forget ${SPELLED}`));
    const pass = await followUpPass(e, {
      matcher: buildMatcher(FACT),
      token: "[forgotten 2026-10-25]",
      fact: FACT,
      startedMs: statSync(s1).mtimeMs + 7, // as far behind as Linux was seen to be
    });
    expect(pass).toMatchObject({ files: 1, copies: 1, failed: 0 });
    expect(holds(s1)).toBe(false);
  });

  it("keeps the lines of two follow-up passes that end together", async () => {
    put(join(state, "agents", "main", "sessions", "s1.jsonl"), userLine(`dad is ${SPELLED}`));
    // The first pass to read the receipt waits a while for the second one to read it too.
    let readers = 0;
    let secondReads = () => {};
    const second = new Promise<void>((done) => {
      secondReads = done;
    });
    receiptRead.hold = async () => {
      readers += 1;
      if (readers > 1) {
        secondReads();
        return;
      }
      await Promise.race([second, new Promise((done) => setTimeout(done, 400))]);
    };
    const { id } = await forget({ ...env("apply", null), followUpDelaysMs: [0, 0] });
    const receipts = join(state, "data", "forget");
    await vi.waitFor(
      () =>
        expect(readFileSync(join(receipts, "receipts.md"), "utf8")).toMatch(
          /follow-up.*\n.*follow-up/,
        ),
      { timeout: 5_000 },
    );
    const saved = readFileSync(join(receipts, "receipts", `${id}.json`), "utf8");
    expect((JSON.parse(saved) as Receipt).followUps).toHaveLength(2);
  });
});

describe("runForget when a place is a link to somewhere else", () => {
  /** Runs a preview and an apply, and hands back both receipts. */
  async function forget(e: ForgetEnv) {
    const preview = await runForget({ fact: FACT }, e);
    return { preview, applied: await runForget({ fact: FACT, confirm: preview.confirm }, e) };
  }

  it("cleans the files behind the link, keeps the link, and names them as configured", async () => {
    world();
    const notes = join(base, "notes");
    renameSync(join(ws, "memory"), notes);
    symlinkSync(notes, join(ws, "memory"));
    const prompts = join(base, "dotfiles", "prompts.jsonl");
    put(prompts, `${JSON.stringify({ display: `call ${SPELLED}` })}\n`);
    symlinkSync(prompts, join(home, ".claude", "history.jsonl"));

    const { applied } = await forget(env("apply", null));
    expect(holds(join(notes, "2026-10-20.md"))).toBe(false);
    expect(holds(prompts)).toBe(false);
    expect(lstatSync(join(home, ".claude", "history.jsonl")).isSymbolicLink()).toBe(true);
    const paths = applied.places.flatMap((p) => p.items.map((i) => i.path));
    expect(paths).toContain("~/.openclaw/workspace/memory/2026-10-20.md");
    expect(paths).toContain("~/.claude/history.jsonl");
  });

  it("rebuilds the indexes of transcripts whose folder is a link", async () => {
    world();
    renameSync(join(state, "agents"), join(base, "agents"));
    symlinkSync(join(base, "agents"), join(state, "agents"));
    const mem = fakeMemoryIndex();

    const { applied } = await forget(env("apply", mem.manager));
    const index = row(applied, "search_index")?.items;
    expect(index?.find((i) => i.path.endsWith("transcripts-main.sqlite"))?.status).toBe("done");
    expect(mem.calls).toContainEqual({
      reason: "forget",
      sessionFiles: [join(state, "agents", "main", "sessions", "s1.jsonl")],
    });
  });

  it("counts the commits of the repository the link leads to", async () => {
    world();
    const repo = realpathSync(mkdtempSync(join(base, "repo-")));
    put(join(repo, "bank", "dad.md"), `Dad ${SPELLED}\n`);
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "bank");
    symlinkSync(join(repo, "bank"), join(ws, "bank"));

    const { preview } = await forget({ ...env("apply", null), memoryExtraPaths: ["bank"] });
    const old = row(preview, "old_versions")?.items.find((i) => i.path.endsWith(repo));
    expect(old?.detail).toContain("1 commit added or removed it");
  });

  it("counts a file once when two places lead to it", async () => {
    world();
    const other = join(base, "same-notes");
    symlinkSync(join(ws, "memory"), other);
    const e = env("apply", null);
    const once = row(await runForget({ fact: FACT }, e), "note")?.items;
    const twice = { ...e, config: { ...e.config, extraRoots: [other] } };
    expect(row(await runForget({ fact: FACT }, twice), "note")?.items).toEqual(once);
  });

  it("does not reach an agent's credentials through a link to the state folder", async () => {
    world();
    const link = join(base, "a-long-name-for-a-link-to-the-state-folder");
    symlinkSync(state, link);
    const e = env("apply", null);
    await forget({ ...e, config: { ...e.config, extraRoots: [link] } });
    expect(holds(join(state, "agents", "main", "agent", "auth-profiles.json"))).toBe(true);
  });
});

describe("a folder the owner named", () => {
  it.each([
    ["the workspace, in extraRoots", () => ({ extraRoots: [ws] }), []],
    ["the folder above the workspace, in extraRoots", () => ({ extraRoots: [state] }), []],
    ["the workspace, in memorySearch.extraPaths", () => ({}), ["."]],
  ])("is searched whole: %s", async (_name, config, memoryExtraPaths) => {
    const inFolder = join(ws, "projects", "family", "phones.md");
    const noNote = join(ws, "contacts.csv");
    put(join(ws, "MEMORY.md"), `Dad: ${SPELLED}\n`);
    put(inFolder, `Dad: ${SPELLED}\n`);
    put(noNote, `Dad,${SPELLED}\n`);
    put(join(state, "agents", "main", "sessions", "s1.jsonl"), userLine(`dad is ${SPELLED}`));
    const login = join(state, "agents", "main", "agent", "auth-profiles.json");
    put(login, `{"note":"${SPELLED}"}`);
    const e = env("apply", null);
    const r = await forget({ ...e, memoryExtraPaths, config: { ...e.config, ...config() } });
    expect([join(ws, "MEMORY.md"), inFolder, noNote].filter(holds)).toEqual([]);
    expect(holds(login)).toBe(true);
    expect(r.searched.filter((p) => p === "~/.openclaw/workspace")).toHaveLength(1);
    // A folder with a place of its own keeps it, also inside the one that was named.
    expect(row(r, "note")?.items.filter((i) => i.status === "done")).toHaveLength(3);
    expect(row(r, "chat_record")?.items).toHaveLength(1);
  });

  it.each([
    ["the folder above the workspace", () => state, () => ws],
    ["a folder with a repository in it", () => join(base, "notes"), () => join(base, "notes", "a")],
    ["a link to a repository", () => join(base, "link"), () => join(base, "notes")],
  ])("has the history of every git repository in it searched: %s", async (_name, named, repo) => {
    symlinkSync(join(base, "notes"), join(base, "link"));
    const note = join(repo(), "people", "phones.md");
    put(note, `Dad: ${SPELLED}\n`);
    git(repo(), "init", "-q");
    git(repo(), "add", ".");
    git(repo(), "commit", "-qm", "notes");
    git(repo(), "remote", "add", "origin", join(base, "nowhere.git"));
    put(note, "Dad: in the phone book\n");
    const e = env("preview", null);
    const extraRoots = [named()];
    const r = await runForget({ fact: FACT }, { ...e, config: { ...e.config, extraRoots } });
    expect(row(r, "old_versions")?.items.map((i) => i.detail)).toEqual([
      expect.stringMatching(/stays in the git history of .* \(1 commit /),
    ]);
    expect(row(r, "backups")?.items.map((i) => i.path)).toContainEqual(
      expect.stringContaining("remote origin"),
    );
  });

  /** The receipt when the backup folder holds a copy of a repository that itself is not searched. */
  async function withBackup(copy: (repo: string, backups: string) => void): Promise<Receipt> {
    const notes = join(base, "notes");
    put(join(notes, "phones.md"), `Dad: ${SPELLED}\n`);
    git(notes, "init", "-q");
    git(notes, "add", ".");
    git(notes, "commit", "-qm", "notes");
    const backups = join(base, "backups");
    mkdirSync(backups);
    copy(notes, backups);
    const e = env("preview", null);
    return runForget({ fact: FACT }, { ...e, config: { ...e.config, backupDirs: [backups] } });
  }

  it("has the history of a mirror in it searched, which has no work tree", async () => {
    const r = await withBackup((repo, backups) => {
      git(base, "clone", "-q", "--mirror", repo, join(backups, "notes.git"));
    });
    expect(row(r, "old_versions")?.items.map((i) => i.detail)).toEqual([
      expect.stringMatching(/stays in the git history of .*notes\.git \(1 commit /),
    ]);
  });

  it("has a repository named that was packed into one file, which nothing here can open", async () => {
    const r = await withBackup((repo, backups) => {
      git(repo, "bundle", "create", join(backups, "notes.bundle"), "--all");
    });
    expect(row(r, "backups")?.items.map((i) => [i.status, i.detail])).toContainEqual([
      "out_of_reach",
      expect.stringMatching(/notes\.bundle is an archive .* may hold it/),
    ]);
  });

  it.each<[string, RegExp, (repo: string) => void]>([
    [
      "belongs to another user",
      /dubious ownership/,
      () => vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1"), // git's own switch for this case
    ],
    [
      "was written by a newer git",
      /git repo version/,
      (repo) => git(repo, "config", "core.repositoryformatversion", "99"),
    ],
    [
      "has lost its objects",
      /bad object/,
      (repo) => {
        rmSync(join(repo, ".git", "objects"), { recursive: true });
        mkdirSync(join(repo, ".git", "objects"));
      },
    ],
  ])("says so when git cannot search a repository that %s", async (_name, reason, spoil) => {
    const repo = join(base, "notes", "a");
    put(join(repo, "boat.md"), "The boat lies in Blue Harbor\n");
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "notes");
    put(join(repo, "boat.md"), "The boat lies in the old place\n");
    spoil(repo);
    const e = env("preview", null);
    const config = { ...e.config, extraRoots: [join(base, "notes")] };
    const r = await runForget({ fact: "Blue Harbor" }, { ...e, config });
    const [said, ...more] = row(r, "old_versions")?.items.map((i) => i.detail) ?? [];
    expect(said).toMatch(/could not be searched .* assume old commits hold it/);
    expect(said).toMatch(reason);
    expect(more).toEqual([]);
    // The search has the words in its command line: they must not come back with its error.
    expect(JSON.stringify(r)).not.toMatch(/blue harbor/i);
  });

  it.each(["..todo.md", "..todo.md.forget-4242.tmp"])(
    "is cleaned in a file whose name begins with two dots too: %s",
    async (name) => {
      const file = join(base, "notes", name);
      put(file, `Dad: ${SPELLED}\n`);
      utimesSync(file, NOW, NOW); // what a killed forget left behind is older than this one
      const e = env("apply", null);
      await forget({ ...e, config: { ...e.config, extraRoots: [join(base, "notes")] } });
      expect(holds(file)).toBe(false);
    },
  );
});

describe("the receipt", () => {
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is handed back when it cannot be saved, and the later passes still run",
    async () => {
      put(join(ws, "MEMORY.md"), `Dad: ${SPELLED}\n`);
      const data = join(state, "data");
      mkdirSync(data);
      const said: string[] = [];
      const e: ForgetEnv = {
        ...env("apply", null),
        followUpDelaysMs: [1],
        log: (m) => said.push(m),
      };
      const { confirm } = await runForget({ fact: FACT }, e);
      chmodSync(data, 0o500);
      try {
        const r = await runForget({ fact: FACT, confirm }, e);
        expect(holds(join(ws, "MEMORY.md"))).toBe(false);
        expect(r).toMatchObject({
          mode: "apply",
          note: expect.stringMatching(/could not be saved/),
        });
        expect(r.file).toBeUndefined();
        await vi.waitFor(() => expect(said.join("\n")).toContain("follow-up"), { timeout: 10_000 });
      } finally {
        chmodSync(data, 0o700);
      }
    },
  );

  // FORK 2026-12-24: such a place was left out without a word, so the receipt read as if it had been searched.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a file and a folder that this user may not read",
    async () => {
      put(join(ws, "MEMORY.md"), `Dad: ${SPELLED}\n`);
      const file = join(ws, "memory", "closed.md");
      const folder = join(ws, "memory", "shut");
      put(file, `Dad ${SPELLED}\n`);
      put(join(folder, "a.md"), `Dad ${SPELLED}\n`);
      chmodSync(file, 0o000);
      chmodSync(folder, 0o000);
      try {
        const r = await forget(env("apply", null));
        const why = "is closed to this user: it may hold it, and it was not searched";
        const closed = ["closed.md", "shut"].map((name) => `~/.openclaw/workspace/memory/${name}`);
        expect(row(r, "note")).toMatchObject({
          status: "out_of_reach",
          items: expect.arrayContaining(
            closed.map((path) =>
              expect.objectContaining({ path, status: "out_of_reach", detail: `${path} ${why}` }),
            ),
          ),
        });
        expect(row(r, "note")?.items).toHaveLength(3); // the two, and the note that was cleaned
      } finally {
        chmodSync(folder, 0o700);
        chmodSync(file, 0o600);
      }
    },
  );

  it("names a file or a folder that is named after the fact, without the fact", async () => {
    const at = "[forgotten 2026-10-25]";
    // With one chat per person the event log is named after the chat's key, which holds the number.
    const log = join(state, "engram", "events", "agent_main_whatsapp_direct_+34600111222.jsonl");
    put(log, `${JSON.stringify({ content: `noted ${SPELLED}` })}\n`);
    put(join(ws, "memory", "34600111222", "a.md"), "a note without a number\n");
    put(join(ws, "memory", "34600111222", "photo.jpg"), "no text\n");
    const r = await forget(env("apply", null));

    const file = readFileSync(join(state, "data", "forget", "receipts", `${r.id}.json`), "utf8");
    expect(buildMatcher(FACT).scan.test(JSON.stringify(r) + file)).toBe(false);
    const name = `~/.openclaw/engram/events/agent_main_whatsapp_direct_${at}.jsonl`;
    expect(row(r, "chat_record")).toMatchObject({
      status: "out_of_reach",
      items: [
        { path: `the name of ${name}`, status: "out_of_reach", holds: true },
        { path: name, status: "done", copies: 1 },
      ],
    });
    // The folder once, not once for each file in it.
    expect(row(r, "note")?.items).toMatchObject([
      { path: `the name of ~/.openclaw/workspace/memory/${at}`, status: "out_of_reach" },
    ]);
  });
});

it.each<[string, (file: string) => string]>([
  ["today", () => ".forget-0123456789abcdef.tmp"],
  ["before 2026-12-22", (file) => `.${file}.forget-${process.pid}.tmp`],
])("cleans the half-made copy that a gateway killed %s left behind", async (_when, copyOf) => {
  // redactFile writes the clean text beside the file first. Here it was forgetting another fact.
  const beside = (path: string) => join(dirname(path), copyOf(basename(path)));
  const files = [join(ws, "MEMORY.md"), join(home, ".claude", "history.jsonl")];
  for (const path of files) {
    put(path, "nothing left in it\n");
    put(beside(path), `Mum: [forgotten 2026-10-20]\nDad: ${SPELLED}\n`);
    utimesSync(beside(path), NOW, NOW);
  }
  const r = await forget(env("apply", null));
  expect(files.map(beside).filter(holds)).toEqual([]);
  expect(row(r, "note")?.items).toMatchObject([{ status: "done", copies: 1 }]);
  expect(row(r, "chat_record")?.items).toMatchObject([{ status: "done", copies: 1 }]);
});
