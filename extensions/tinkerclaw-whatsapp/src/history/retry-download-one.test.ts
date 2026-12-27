import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "retry-download-one.mjs");

const root = mkdtempSync(path.join(tmpdir(), "wa-retry-download-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(message: unknown) {
  const home = mkdtempSync(path.join(root, "home-"));
  const dbPath = path.join(home, "history.db");
  const db = new Database(dbPath);
  db.exec(
    "CREATE TABLE messages (id TEXT, chat_jid TEXT, sender_jid TEXT, from_me INT, timestamp INT, raw_json TEXT)",
  );
  db.prepare("INSERT INTO messages VALUES ('M1', 'c@s.whatsapp.net', NULL, 0, 1, ?)").run(
    JSON.stringify({ message }),
  );
  db.close();
  return spawnSync(process.execPath, [script, "M1", path.join(home, "out.bin")], {
    encoding: "utf-8",
    timeout: 20_000,
    env: {
      ...process.env,
      OPENCLAW_HISTORY_DB: dbPath,
      // An unpaired store: the script stops before it ever connects.
      OPENCLAW_WHATSMEOW_STORE: path.join(home, "whatsmeow.db"),
    },
  });
}

describe("retry-download-one", () => {
  it("names the problem when the message is not a document", () => {
    const res = run({ imageMessage: { mediaKey: "a2V5" } });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("not a document message (only documents can be retried): M1");
  });

  it("finds the document inside a caption wrapper", () => {
    const res = run({
      documentWithCaptionMessage: {
        message: { documentMessage: { fileName: "plan.pdf", fileLength: 10, mediaKey: "a2V5" } },
      },
    });
    expect(res.stdout).toContain('[retry] M1 doc="plan.pdf" len=10');
  });
});
