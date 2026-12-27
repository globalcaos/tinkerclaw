import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(path.join(tmpdir(), "wa-migrate-home-"));
vi.stubEnv("HOME", home);
vi.stubEnv("OPENCLAW_HOME", home);
vi.stubEnv("OPENCLAW_WHATSAPP_HISTORY_RETENTION_DAYS", "");

const db = await import("./db.js");
const { migrateJsonStore } = await import("./migrate-json-store.js");

afterAll(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const CHAT = "34600000000@s.whatsapp.net";

describe("migrateJsonStore", () => {
  it("reads the message inside its wrapper", async () => {
    expect(db.HISTORY_DB_PATH.startsWith(home)).toBe(true);
    const wrapped = {
      gone: { ephemeralMessage: { message: { extendedTextMessage: { text: "see you at six" } } } },
      once: { viewOnceMessageV2: { message: { imageMessage: { caption: "the view" } } } },
      file: {
        documentWithCaptionMessage: { message: { documentMessage: { caption: "signed copy" } } },
      },
      plain: { conversation: "hello" },
    };
    const store = path.join(home, "store.json");
    writeFileSync(
      store,
      JSON.stringify({
        chats: {},
        contacts: {},
        messages: {
          [CHAT]: Object.fromEntries(
            Object.entries(wrapped).map(([id, message]) => [
              id,
              { key: { remoteJid: CHAT, id }, message, messageTimestamp: 1_790_000_000 },
            ]),
          ),
        },
      }),
    );

    await expect(migrateJsonStore(store)).resolves.toMatchObject({ messages: 4, errors: 0 });

    const rows = db
      .getDb()
      .prepare("SELECT id, message_type, text_content FROM messages ORDER BY id")
      .all();
    expect(rows).toEqual([
      { id: "file", message_type: "document", text_content: "signed copy" },
      { id: "gone", message_type: "text", text_content: "see you at six" },
      { id: "once", message_type: "image", text_content: "the view" },
      { id: "plain", message_type: "text", text_content: "hello" },
    ]);
  });

  it("finds its default file when HOME is not set", async () => {
    const store = ".openclaw/credentials/whatsapp/default/baileys_store_multi.json";
    const argv = process.argv;
    vi.stubEnv("HOME", undefined);
    vi.stubEnv("OPENCLAW_HOME", home);
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    // Importing the file as the started script runs its CLI.
    process.argv = ["node", new URL("./migrate-json-store.ts", import.meta.url).pathname];
    try {
      vi.resetModules();
      await import("./migrate-json-store.js");
      expect(log).toHaveBeenCalledWith(`Migrating from: ${path.join(home, store)}`);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1)); // the test home has no such file
    } finally {
      process.argv = argv;
      homedir.mockRestore();
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
  });
});
