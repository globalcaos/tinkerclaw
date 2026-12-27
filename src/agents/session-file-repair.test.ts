import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetVerifiedSessionFile, repairSessionFileIfNeeded } from "./session-file-repair.js";

function buildSessionHeaderAndMessage() {
  const header = {
    type: "session",
    version: 7,
    id: "session-1",
    timestamp: new Date().toISOString(),
    cwd: "/tmp",
  };
  const message = {
    type: "message",
    id: "msg-1",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "hello" },
  };
  return { header, message };
}

const tempDirs: string[] = [];

async function createTempSessionPath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-repair-"));
  tempDirs.push(dir);
  return { dir, file: path.join(dir, "session.jsonl") };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("repairSessionFileIfNeeded", () => {
  it("rewrites session files that contain malformed lines", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();

    const content = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n{"type":"message"`;
    await fs.writeFile(file, content, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(result.repaired).toBe(true);
    expect(result.droppedLines).toBe(1);
    expect(result.backupPath).toBeTruthy();

    const repaired = await fs.readFile(file, "utf-8");
    expect(repaired.trim().split("\n")).toHaveLength(2);

    if (result.backupPath) {
      const backup = await fs.readFile(result.backupPath, "utf-8");
      expect(backup).toBe(content);
    }
  });

  it("does not drop CRLF-terminated JSONL lines", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const content = `${JSON.stringify(header)}\r\n${JSON.stringify(message)}\r\n`;
    await fs.writeFile(file, content, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(result.repaired).toBe(false);
    expect(result.droppedLines).toBe(0);
  });

  it("warns and skips repair when the session header is invalid", async () => {
    const { file } = await createTempSessionPath();
    const badHeader = {
      type: "message",
      id: "msg-1",
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "hello" },
    };
    const content = `${JSON.stringify(badHeader)}\n{"type":"message"`;
    await fs.writeFile(file, content, "utf-8");

    const warn = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, warn });

    expect(result.repaired).toBe(false);
    expect(result.reason).toBe("invalid session header");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("invalid session header");
  });

  it("returns a detailed reason when read errors are not ENOENT", async () => {
    const { dir } = await createTempSessionPath();
    const warn = vi.fn();

    const result = await repairSessionFileIfNeeded({ sessionFile: dir, warn });

    expect(result.repaired).toBe(false);
    expect(result.reason).toContain("failed to read session file");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("rewrites persisted assistant messages with empty content arrays", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const poisonedAssistantEntry = {
      type: "message",
      id: "msg-2",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [],
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        model: "anthropic.claude-3-haiku-20240307-v1:0",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "error",
        errorMessage: "transient stream failure",
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(poisonedAssistantEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const warn = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, warn });

    expect(result.repaired).toBe(true);
    expect(result.droppedLines).toBe(0);
    expect(result.rewrittenAssistantMessages).toBe(1);
    expect(result.backupPath).toBeTruthy();
    // Warn message must omit the "dropped 0 malformed line(s)" noise when
    // nothing was dropped; only the rewrite count is reported.
    expect(warn).toHaveBeenCalledTimes(1);
    const warnMessage = warn.mock.calls[0]?.[0] as string;
    expect(warnMessage).toContain("rewrote 1 assistant message(s)");
    expect(warnMessage).not.toContain("dropped");

    const repaired = await fs.readFile(file, "utf-8");
    const repairedLines = repaired.trim().split("\n");
    expect(repairedLines).toHaveLength(2);
    const repairedEntry: { message: { content: { type: string; text: string }[] } } = JSON.parse(
      repairedLines[1],
    );
    expect(repairedEntry.message.content).toEqual([
      { type: "text", text: "[assistant turn failed before producing content]" },
    ]);
  });

  it("drops persisted blank user text messages", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const blankUserEntry = {
      type: "message",
      id: "msg-blank",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: "" }],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(blankUserEntry)}\n${JSON.stringify(message)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const warn = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, warn });

    expect(result.repaired).toBe(true);
    expect(result.droppedBlankUserMessages).toBe(1);
    expect(warn.mock.calls[0]?.[0]).toContain("dropped 1 blank user message(s)");

    const repaired = await fs.readFile(file, "utf-8");
    const repairedLines = repaired.trim().split("\n");
    expect(repairedLines).toHaveLength(2);
    expect(JSON.parse(repairedLines[1])?.id).toBe("msg-1");
  });

  it("removes blank user text blocks while preserving media blocks", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const mediaUserEntry = {
      type: "message",
      id: "msg-media",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [
          { type: "text", text: "   " },
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(mediaUserEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(true);
    expect(result.rewrittenUserMessages).toBe(1);
    const repaired = await fs.readFile(file, "utf-8");
    const repairedEntry = JSON.parse(repaired.trim().split("\n")[1] ?? "{}");
    expect(repairedEntry.message.content).toEqual([
      { type: "image", data: "AA==", mimeType: "image/png" },
    ]);
  });

  it("reports both drops and rewrites in the warn message when both occur", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const poisonedAssistantEntry = {
      type: "message",
      id: "msg-2",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [],
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        model: "anthropic.claude-3-haiku-20240307-v1:0",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "error",
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(poisonedAssistantEntry)}\n{"type":"message"`;
    await fs.writeFile(file, original, "utf-8");

    const warn = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, warn });

    expect(result.repaired).toBe(true);
    expect(result.droppedLines).toBe(1);
    expect(result.rewrittenAssistantMessages).toBe(1);
    const warnMessage = warn.mock.calls[0]?.[0] as string;
    expect(warnMessage).toContain("dropped 1 malformed line(s)");
    expect(warnMessage).toContain("rewrote 1 assistant message(s)");
  });

  it("does not rewrite silent-reply turns (stopReason=stop, content=[]) on disk", async () => {
    // Mirror of the in-memory replay-history test: a clean stop with no
    // content is a legitimate silent reply (NO_REPLY token path). Repair
    // must NOT permanently mutate it into a synthetic "[assistant turn
    // failed before producing content]" entry — that would corrupt the
    // historical transcript and replay fabricated failure text on every
    // future provider request.
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const silentReplyEntry = {
      type: "message",
      id: "msg-2",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [],
        api: "openai-responses",
        provider: "ollama",
        model: "glm-5.1:cloud",
        usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100 },
        stopReason: "stop",
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(silentReplyEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(false);
    expect(result.rewrittenAssistantMessages ?? 0).toBe(0);
    const after = await fs.readFile(file, "utf-8");
    expect(after).toBe(original);
  });

  it("is a no-op on a session that was already repaired", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const healedEntry = {
      type: "message",
      id: "msg-2",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "[assistant turn failed before producing content]" }],
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        model: "anthropic.claude-3-haiku-20240307-v1:0",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "error",
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(healedEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(false);
    expect(result.rewrittenAssistantMessages ?? 0).toBe(0);
    const after = await fs.readFile(file, "utf-8");
    expect(after).toBe(original);
  });

  // FORK 2026-12-21: a clean file is checked once; later turns read only what was added.
  describe("a file already found clean", () => {
    const line = (id: string, content: unknown) =>
      `${JSON.stringify({ type: "message", id, message: { role: "user", content } })}\n`;
    const start = async (extra = "") => {
      const { file } = await createTempSessionPath();
      const { header, message } = buildSessionHeaderAndMessage();
      await fs.writeFile(
        file,
        `${JSON.stringify(header)}\n${JSON.stringify(message)}\n${line("pad", "x".repeat(9000))}${extra}`,
      );
      return file;
    };

    it("never reads the whole file in one piece, and reads only the added lines next time", async () => {
      const file = await start(line("big", "y".repeat(3 * 1024 * 1024)));
      const whole = vi.spyOn(fs, "readFile");
      const parse = vi.spyOn(JSON, "parse");
      try {
        expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({
          repaired: false,
          droppedLines: 0,
        });
        expect(parse.mock.calls.length).toBe(4);
        parse.mockClear();
        await fs.appendFile(file, line("next", "hi"));
        await repairSessionFileIfNeeded({ sessionFile: file });
        expect(parse.mock.calls.length).toBe(1);
        expect(whole).not.toHaveBeenCalled();
      } finally {
        whole.mockRestore();
        parse.mockRestore();
      }
    });

    it("still repairs a bad line added later", async () => {
      const file = await start();
      await repairSessionFileIfNeeded({ sessionFile: file });
      await fs.appendFile(file, `${line("blank", "  ")}{"type":"message"\n${line("ok", "fine")}`);
      const result = await repairSessionFileIfNeeded({ sessionFile: file });
      expect(result).toMatchObject({
        repaired: true,
        droppedLines: 1,
        droppedBlankUserMessages: 1,
      });
      expect((await fs.readFile(file, "utf-8")).trim().split("\n")).toHaveLength(4);
    });

    it("checks again a last line that had no newline yet", async () => {
      const file = await start(line("tail", "whole").trimEnd());
      expect((await repairSessionFileIfNeeded({ sessionFile: file })).repaired).toBe(false);
      await fs.appendFile(file, "garbage\n");
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toMatchObject({
        repaired: true,
        droppedLines: 1,
      });
    });

    it("starts over when the file was rewritten in place", async () => {
      const file = await start();
      await repairSessionFileIfNeeded({ sessionFile: file });
      const { header } = buildSessionHeaderAndMessage();
      await fs.writeFile(
        file,
        `${JSON.stringify(header)}\n${line("blank", "  ")}${line("pad", "z".repeat(12000))}`,
      );
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toMatchObject({
        repaired: true,
        droppedBlankUserMessages: 1,
      });
    });

    it("starts over after a known rewrite that kept the size and the last bytes", async () => {
      const { file } = await createTempSessionPath();
      const { header } = buildSessionHeaderAndMessage();
      const text = `${JSON.stringify(header)}\n${line("early", "x")}${line("pad", "x".repeat(9000))}`;
      await fs.writeFile(file, text);
      await repairSessionFileIfNeeded({ sessionFile: file });
      await fs.writeFile(file, text.replace('"content":"x"}', '"content":" "}'));
      forgetVerifiedSessionFile(file);
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toMatchObject({
        repaired: true,
        droppedBlankUserMessages: 1,
      });
    });

    it("does not store a check that a rewrite signal overtook", async () => {
      const file = await start();
      const pending = repairSessionFileIfNeeded({ sessionFile: file });
      forgetVerifiedSessionFile(file);
      await pending;
      const parse = vi.spyOn(JSON, "parse");
      try {
        await repairSessionFileIfNeeded({ sessionFile: file });
        expect(parse.mock.calls.length).toBe(3);
      } finally {
        parse.mockRestore();
      }
    });

    it("reads a line longer than one piece, with characters split across pieces, whole", async () => {
      const file = await start(line("wide", "é漢".repeat(700_000)));
      expect((await repairSessionFileIfNeeded({ sessionFile: file })).repaired).toBe(false);
    });
  });
});
