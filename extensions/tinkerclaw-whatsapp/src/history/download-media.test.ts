// The media downloader runs as a CLI: importing the module runs it with process.argv.
import fs, { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(path.join(tmpdir(), "wa-download-media-home-"));
vi.stubEnv("HOME", home);
vi.stubEnv("OPENCLAW_HOME", home);
vi.stubEnv("OPENCLAW_WHATSAPP_HISTORY_RETENTION_DAYS", "");

vi.mock("@whiskeysockets/baileys", () => ({
  downloadContentFromMessage: async () => [Buffer.from("payload")],
}));

const { closeDb, getDb, HISTORY_DB_PATH } = await import("./db.js");

afterAll(() => {
  closeDb();
  fs.rmSync(home, { recursive: true, force: true });
});

function storeMessage(id: string, type: string, message: Record<string, unknown>) {
  getDb()
    .prepare(
      `INSERT INTO messages (id, chat_jid, from_me, timestamp, message_type, raw_json)
       VALUES (?, '34600000000@s.whatsapp.net', 0, ?, ?, ?)`,
    )
    .run(id, Math.floor(Date.now() / 1000), type, JSON.stringify({ key: { id }, message }));
}

async function runCli(finished: (log: string[]) => boolean, ...args: string[]): Promise<string[]> {
  const argv = process.argv;
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line = "") => {
    lines.push(String(line));
  });
  const error = vi.spyOn(console, "error").mockImplementation((...parts) => {
    lines.push(parts.join(" "));
  });
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  process.argv = ["node", "download-media.ts", ...args];
  vi.stubEnv("HOME", home); // the CLI resolves its paths again on every import
  vi.stubEnv("OPENCLAW_HOME", home);
  try {
    vi.resetModules();
    await import("./download-media.js");
    await vi.waitFor(() => {
      expect(finished(lines) || error.mock.calls.length > 0).toBe(true);
    });
    expect(error).not.toHaveBeenCalled();
    return lines;
  } finally {
    process.argv = argv;
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
  }
}

async function download(id: string, fileName: string, outDir: string): Promise<string> {
  storeMessage(id, "document", {
    documentMessage: { mediaKey: "a2V5", directPath: "/v/x", mimetype: "text/plain", fileName },
  });
  const lines = await runCli((l) => l.length >= 2, "--id", id, "--out", outDir);
  return lines[1];
}

describe("download-media", () => {
  const outDir = path.join(home, "out", "media");

  it("reads the archive inside the test home, never the real one", () => {
    expect(HISTORY_DB_PATH.startsWith(home)).toBe(true);
  });

  it("keeps the sender's file name for an ordinary document", async () => {
    expect(await download("DOC1", "report 2026.txt", outDir)).toBe(
      path.join(outDir, "report 2026.txt"),
    );
  });

  it.each([
    ["DOC2", "../../escaped.txt", "escaped.txt"],
    ["DOC3", "..\\..\\escaped-win.txt", "escaped-win.txt"],
    ["DOC4", "/etc/absolute.txt", "absolute.txt"],
    ["DOC5", "..", "DOC5.plain"],
  ])("never lets a sender's file name leave the output folder (%s)", async (id, name, expected) => {
    expect(await download(id, name, outDir)).toBe(path.join(outDir, expected));
    expect(fs.readFileSync(path.join(outDir, expected), "utf-8")).toBe("payload");
    expect(fs.existsSync(path.join(home, "escaped.txt"))).toBe(false);
  });

  it("lists voice notes, which the archive stores as their own type", async () => {
    storeMessage("VOICE1", "voice", { audioMessage: { mediaKey: "a2V5", ptt: true } });
    const lines = await runCli((l) => l.at(-1) === "", "--list-media");
    expect(lines.join("\n")).toContain("ID: VOICE1");
  });
});
