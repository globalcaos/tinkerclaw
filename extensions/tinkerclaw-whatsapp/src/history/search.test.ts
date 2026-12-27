import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(path.join(tmpdir(), "wa-history-search-home-"));
vi.stubEnv("HOME", home);
vi.stubEnv("OPENCLAW_HOME", home);
vi.stubEnv("OPENCLAW_WHATSAPP_HISTORY_RETENTION_DAYS", "");

const db = await import("./db.js");

afterAll(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

function idsFor(query: string): string[] {
  return db
    .searchMessages({ query })
    .map((row) => row.id)
    .toSorted();
}

describe("searchMessages", () => {
  beforeAll(() => {
    expect(db.HISTORY_DB_PATH.startsWith(home)).toBe(true);
    const texts = {
      m1: "what time is the ferry?",
      m2: "a well-known bakery",
      m3: "I don't know, ask Rosa",
      m4: "the ferry is late",
    };
    for (const [id, text] of Object.entries(texts)) {
      db.insertMessage({
        id,
        chat_jid: "34600000000@s.whatsapp.net",
        from_me: false,
        timestamp: 1_790_000_000,
        message_type: "text",
        text_content: text,
      });
    }
  });

  it.each([
    ["ferry?", ["m1", "m4"]],
    ["well-known", ["m2"]],
    ["don't know", ["m3"]],
    ["ask: Rosa", ["m3"]],
    ['the "ferry', ["m1", "m4"]],
  ])("finds the words of %s although it is not FTS5 syntax", (query, expected) => {
    expect(idsFor(query)).toEqual(expected);
  });

  it("keeps FTS5 operators working", () => {
    expect(idsFor("bakery OR late")).toEqual(["m2", "m4"]);
    expect(idsFor("bak*")).toEqual(["m2"]);
  });
});
