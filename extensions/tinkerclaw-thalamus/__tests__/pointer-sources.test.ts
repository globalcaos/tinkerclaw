import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPointerSources,
  FRESH_CHAT_MS,
  listNoteFiles,
  readChatCatalog,
  readNoteDocs,
} from "../src/pointer-sources.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "thalamus-pointers-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const writeNote = (dir: string, name: string, description: string): string => {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${name}.md`);
  writeFileSync(p, `---\nname: ${name}\ndescription: "${description}"\n---\n\nbody\n`);
  return p;
};

/** A catalogue with the ask-session skill's `cards` columns the reader uses. */
function writeCatalog(
  path: string,
  rows: Array<{ id: string; kind: string; title: string; last: string; prompts?: string }>,
): void {
  const db = new Database(path);
  db.exec(
    "CREATE TABLE cards (id TEXT PRIMARY KEY, kind TEXT, title TEXT, prompts TEXT, summary TEXT, last_ts TEXT, last_work_ts TEXT)",
  );
  const ins = db.prepare(
    "INSERT INTO cards(id,kind,title,prompts,summary,last_ts,last_work_ts) VALUES(?,?,?,?,?,?,?)",
  );
  for (const r of rows) {
    ins.run(r.id, r.kind, r.title, r.prompts ?? r.title, null, r.last, r.last);
  }
  db.close();
}

describe("the note folders", () => {
  it("lists Markdown two levels deep, never MEMORY.md, a daily log or a hidden folder, and a linked folder once", async () => {
    const mem = join(root, "memory");
    const a = writeNote(mem, "topic_a", "Topic A");
    const b = writeNote(join(mem, "knowledge"), "topic_b", "Topic B");
    writeNote(join(mem, "projects", "deeper"), "too_deep", "Too deep");
    writeNote(join(mem, ".git"), "hidden", "Hidden");
    writeFileSync(join(mem, "MEMORY.md"), "# index");
    writeFileSync(join(mem, "2026-10-25.md"), "# daily log");
    writeFileSync(join(mem, "data.json"), "{}");
    symlinkSync(join(mem, "knowledge"), join(root, "bank"));
    const files = await listNoteFiles([mem, join(root, "bank"), join(root, "missing")]);
    expect(files.toSorted()).toEqual([a, b].toSorted());
  });

  it("reads a folder two levels deep also when its parent stands before it in the list", async () => {
    const notes = join(root, "notes");
    const top = writeNote(notes, "top", "Top");
    const plan = writeNote(join(notes, "work"), "plan", "Plan");
    const topic = writeNote(join(notes, "work", "deep"), "topic", "Topic");
    const files = await listNoteFiles([notes, join(notes, "work")]);
    expect(files.toSorted()).toEqual([top, plan, topic].toSorted());
  });
});

describe("rereading the note folders", () => {
  it("reads nothing again while no file changed, and everything once one did", async () => {
    const mem = join(root, "memory");
    writeNote(mem, "topic_a", "Topic A");
    const first = await readNoteDocs([mem]);
    expect(first.docs?.map((d) => d.label)).toEqual(["Topic A"]);
    expect(await readNoteDocs([mem], first.sig)).toEqual({ sig: first.sig });
    writeNote(mem, "topic_b", "Topic B");
    const third = await readNoteDocs([mem], first.sig);
    expect(third.docs?.map((d) => d.label).toSorted()).toEqual(["Topic A", "Topic B"]);
  });
});

describe("the chat catalogue", () => {
  it("reads the owner's sessions, newest first, and is silent on a missing or foreign file", () => {
    const cat = join(root, "catalog.sqlite");
    writeCatalog(cat, [
      { id: "old", kind: "main", title: "older", last: "2026-09-01T00:00:00Z" },
      { id: "new", kind: "main", title: "newer", last: "2026-10-01T00:00:00Z" },
      { id: "sub", kind: "subagent", title: "a subagent", last: "2026-10-02T00:00:00Z" },
    ]);
    expect(readChatCatalog(cat)?.map((r) => r.id)).toEqual(["new", "old"]);
    expect(readChatCatalog(join(root, "nope.sqlite"))).toBeUndefined();
    const other = join(root, "other.sqlite");
    new Database(other).exec("CREATE TABLE x(a)");
    expect(readChatCatalog(other)).toBeUndefined();
  });
});

describe("the pointer sources", () => {
  const now = Date.parse("2026-10-25T12:00:00Z");

  it("says index-building until the first build is done, then finds notes and chats", async () => {
    const mem = join(root, "memory");
    writeNote(
      mem,
      "olive_oil_coop",
      "Olive oil cooperative signup form link and the break-even sheet",
    );
    for (let i = 0; i < 30; i++) {
      writeNote(mem, `filler_${i}`, `Weekly agenda note ${i}`);
    }
    const cat = join(root, "catalog.sqlite");
    writeCatalog(cat, [
      {
        id: "aaaaaaaa-1111",
        kind: "main",
        title: "Fill the olive oil cooperative signup form",
        prompts: "Fill the olive oil cooperative signup form with the break-even numbers",
        last: "2026-03-10T10:00:00Z",
      },
    ]);
    const src = createPointerSources({
      noteDirs: () => [mem],
      chatCatalog: () => cat,
      now: () => now,
    });
    const text = "send me the olive oil cooperative signup form link we used last time";
    expect(src.find(text, { maxNotes: 2, maxChats: 1 })).toEqual({ skip: "index-building" });
    await src.warm();
    const got = src.find(text, { maxNotes: 2, maxChats: 1 });
    expect("skip" in got).toBe(false);
    if ("skip" in got) {
      return;
    }
    expect(got.notes.map((h) => h.id)).toEqual([join(mem, "olive_oil_coop.md")]);
    expect(got.chats.map((h) => h.id)).toEqual(["aaaaaaaa-1111"]);
    expect(src.stats()).toMatchObject({ notes: 31, chats: 1 });
  });

  it("never offers a chat worked in the last hour: that is the chat the prompt is typed in", async () => {
    const cat = join(root, "catalog.sqlite");
    const title = "Fill the olive oil cooperative signup form";
    writeCatalog(cat, [
      {
        id: "fresh",
        kind: "main",
        title,
        last: new Date(now - FRESH_CHAT_MS / 2).toISOString(),
      },
    ]);
    const src = createPointerSources({
      noteDirs: () => [],
      chatCatalog: () => cat,
      now: () => now,
    });
    await src.warm();
    const got = src.find("fill the olive oil cooperative signup form", {
      maxNotes: 2,
      maxChats: 1,
    });
    expect(got).toEqual({ notes: [], chats: [] });
  });

  // FORK 2026-12-09 (gateway RAM, lane CHURN): the 10-minute refresh rebuilt the chat index every
  // time; now only when the catalogue's mtime moved.
  it("rebuilds the chat index on a refresh only when the catalogue changed", async () => {
    let clock = now;
    let mtime = 1_000;
    let reads = 0;
    const src = createPointerSources({
      noteDirs: () => [],
      chatCatalog: () => "/catalog.sqlite",
      now: () => clock,
      readCatalog: () => {
        reads += 1;
        return [
          {
            id: "c1",
            title: "olive oil cooperative signup",
            summary: null,
            prompts: "olive oil cooperative signup form",
            last_work_ts: "2026-03-10T10:00:00Z",
          },
        ];
      },
      catalogMtime: async () => mtime,
    });
    await src.warm();
    expect(reads).toBe(1);
    clock += 11 * 60_000;
    await src.warm();
    expect(reads).toBe(1);
    expect(src.stats()).toMatchObject({ chats: 1, chatBuilds: 1 });
    mtime = 2_000;
    clock += 11 * 60_000;
    await src.warm();
    expect(reads).toBe(2);
    expect(src.stats()).toMatchObject({ chats: 1, chatBuilds: 2 });
  });

  it("a catalogue that is locked for a moment is read at the next check, and the old index serves until then", async () => {
    let clock = now;
    let mtime = 1_000;
    let locked = true;
    const src = createPointerSources({
      noteDirs: () => [],
      chatCatalog: () => "/catalog.sqlite",
      now: () => clock,
      readCatalog: () =>
        locked
          ? undefined
          : [
              {
                id: "c1",
                title: "olive oil cooperative signup",
                summary: null,
                prompts: "olive oil cooperative signup form",
                last_work_ts: "2026-03-10T10:00:00Z",
              },
            ],
      catalogMtime: async () => mtime,
    });
    await src.warm();
    expect(src.stats().chats).toBe(0);
    locked = false;
    clock += 11 * 60_000;
    await src.warm(); // the file did not change, but it was never read
    expect(src.stats().chats).toBe(1);
    locked = true;
    mtime = 2_000;
    clock += 11 * 60_000;
    await src.warm();
    expect(src.stats().chats).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)(
    "a note that could not be read is tried again at the next refresh, though it did not change",
    async () => {
      const file = writeNote(root, "reference_olive_press", "How the olive press is cleaned");
      chmodSync(file, 0o000);
      const first = await readNoteDocs([root]);
      expect(first.docs).toEqual([]);
      chmodSync(file, 0o600);
      const second = await readNoteDocs([root], first.sig);
      expect(second.docs).toHaveLength(1);
      expect((await readNoteDocs([root], second.sig)).docs).toBeUndefined();
    },
  );

  it("with no folder and no catalogue there is nothing to point at", async () => {
    const src = createPointerSources({ noteDirs: () => [], chatCatalog: () => "", now: () => now });
    await src.warm();
    expect(src.find("anything at all here", { maxNotes: 2, maxChats: 1 })).toEqual({
      skip: "no-sources",
    });
  });
});
