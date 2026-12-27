import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(path.join(tmpdir(), "wa-import-export-home-"));
vi.stubEnv("HOME", home);
vi.stubEnv("OPENCLAW_HOME", home);
vi.stubEnv("OPENCLAW_WHATSAPP_HISTORY_RETENTION_DAYS", "");

const db = await import("./db.js");
const { importExportFile } = await import("./import-export.js");

afterAll(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

async function importLines(chat: string, lines: string[]) {
  const file = path.join(home, `${chat}.txt`);
  writeFileSync(file, lines.join("\n"));
  const result = await importExportFile(file);
  const rows = db
    .getDb()
    .prepare("SELECT sender_name, text_content, timestamp FROM messages WHERE chat_jid = ?")
    .all(result.chat_jid) as { sender_name: string; text_content: string; timestamp: number }[];
  return { result, rows };
}

const localTime = (...args: [number, number, number, number, number]) =>
  Math.floor(new Date(...args).getTime() / 1000);

describe("importExportFile", () => {
  it("writes inside the test home, never the real archive", () => {
    expect(db.HISTORY_DB_PATH.startsWith(home)).toBe(true);
  });

  it("starts a new message on lines that begin with an invisible mark", async () => {
    const { rows } = await importLines("marks", [
      "\uFEFF[12/03/2024, 10:11:12] Ana: first",
      "\u200E[12/03/2024, 10:12:00] Ben: \u200Eimage omitted",
      "[\u200E12/03/2024, 10:13:00] Ana: third",
    ]);
    expect(rows.map((r) => [r.sender_name, r.text_content])).toEqual([
      ["Ana", "first"],
      ["Ben", "\u200Eimage omitted"],
      ["Ana", "third"],
    ]);
  });

  it("reads a US export month first, also on days that could be either", async () => {
    const { rows } = await importLines("us", [
      "1/5/24, 3:04 PM - Ana: early",
      "1/13/24, 9:00 AM - Ana: later",
    ]);
    expect(rows.map((r) => r.timestamp)).toEqual([
      localTime(2024, 0, 5, 15, 4),
      localTime(2024, 0, 13, 9, 0),
    ]);
  });

  it("keeps reading other exports day first, 12-hour clock included", async () => {
    const { rows } = await importLines("eu", [
      "05/01/2024, 15:04 - Ana: early",
      "13/01/2024, 09:00 - Ana: later",
    ]);
    expect(rows.map((r) => r.timestamp)).toEqual([
      localTime(2024, 0, 5, 15, 4),
      localTime(2024, 0, 13, 9, 0),
    ]);
    const lowerClock = await importLines("au", ["05/01/2024, 3:04 pm - Ana: early"]);
    expect(lowerClock.rows[0].timestamp).toBe(localTime(2024, 0, 5, 15, 4));
  });

  it("keeps identical messages sent within one minute, and stays idempotent", async () => {
    const lines = [
      "12/03/2024, 10:11 - Ana: ok",
      "12/03/2024, 10:11 - Ana: ok",
      "12/03/2024, 10:11 - Ana: ok",
    ];
    const first = await importLines("repeats", lines);
    expect(first.rows).toHaveLength(3);
    const again = await importLines("repeats", lines);
    expect(again.rows).toHaveLength(3);
    expect(again.result.messages_imported).toBe(0);
  });

  it("leaves WhatsApp's own notices out instead of gluing them to a message", async () => {
    const { rows } = await importLines("notices", [
      "12/03/2024, 10:11 - Ana: hello",
      "12/03/2024, 10:12 - Ana added Ben",
      "12/03/2024, 10:13 - Ben: hi",
      "second line",
      "[12/03/2024, 10:14:00] Messages are end-to-end encrypted.",
    ]);
    expect(rows.map((r) => r.text_content)).toEqual(["hello", "hi\nsecond line"]);
  });
});
