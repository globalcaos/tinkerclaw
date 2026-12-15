import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openSessionManagerOnce } from "./transcript-open-once.js";
import {
  PI_SESSION_VERSION,
  appendTranscriptEntriesAtTail,
  findTranscriptMessageIdByIdempotencyKey,
  readTranscriptLinesFromEnd,
  scanTranscriptLinesContaining,
} from "./transcript-tail.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-tail-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const header = (version = PI_SESSION_VERSION) =>
  JSON.stringify({ type: "session", version, id: "sess-1", timestamp: "t", cwd: "/w" });
const userMsg = (text: string) => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp: 1,
});
const assistantMsg = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-responses",
  provider: "openclaw",
  model: "m",
  stopReason: "stop",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  timestamp: 2,
});

/** A transcript written by pi itself: header, then user/assistant pairs. */
function piTranscript(name: string, pairs: number): string {
  const file = path.join(dir, name);
  // The first pair by hand: pi's first flush on a header-only file re-writes the header.
  const u0 = {
    type: "message",
    id: "u0000000",
    parentId: null,
    timestamp: "t",
    message: userMsg("u0"),
  };
  const a0 = {
    type: "message",
    id: "a0000000",
    parentId: "u0000000",
    timestamp: "t",
    message: assistantMsg("a0"),
  };
  fs.writeFileSync(file, `${header()}\n${JSON.stringify(u0)}\n${JSON.stringify(a0)}\n`);
  const sm = SessionManager.open(file);
  for (let i = 1; i < pairs; i++) {
    sm.appendMessage(userMsg(`u${i}`) as never);
    sm.appendMessage(assistantMsg(`a${i}`) as never);
  }
  return file;
}

function lastLine(file: string): Record<string, unknown> {
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  return JSON.parse(lines.at(-1) as string) as Record<string, unknown>;
}

describe("appendTranscriptEntriesAtTail", () => {
  it("pins pi's session version", () => {
    expect(PI_SESSION_VERSION).toBe(CURRENT_SESSION_VERSION);
  });

  it("hangs a message off pi's leaf, exactly where pi's own append would", () => {
    const file = piTranscript("a.jsonl", 3);
    const copy = path.join(dir, "copy.jsonl");
    fs.copyFileSync(file, copy);
    const piId = SessionManager.open(copy).appendMessage(assistantMsg("x") as never);
    const piLine = lastLine(copy);

    const res = appendTranscriptEntriesAtTail(file, [
      { kind: "message", message: assistantMsg("x") },
    ]);
    expect(res.ok).toBe(true);
    const ours = lastLine(file);
    expect(Object.keys(ours)).toEqual(Object.keys(piLine));
    expect(ours.parentId).toBe(piLine.parentId);
    expect(ours.message).toEqual(piLine.message);
    expect(typeof piId).toBe("string");

    const reopened = SessionManager.open(file);
    expect(reopened.getLeafId()).toBe(res.ok ? res.ids[0] : undefined);
    const ctx = reopened.buildSessionContext().messages;
    expect(ctx).toHaveLength(7);
    expect((ctx.at(-1) as { content: Array<{ text: string }> }).content[0]?.text).toBe("x");
  });

  it("chains several entries, reading only the ends of a long file", () => {
    const file = piTranscript("b.jsonl", 400);
    const size = fs.statSync(file).size;
    const res = appendTranscriptEntriesAtTail(file, [
      { kind: "message", message: userMsg("q") },
      { kind: "message", message: assistantMsg("r") },
      { kind: "custom", customType: "k", data: { a: 1 } },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) {
      return;
    }
    expect(res.bytesRead).toBeLessThan(size);
    const sm = SessionManager.open(file);
    const branch = sm.getBranch();
    expect(branch.slice(-3).map((e) => e.id)).toEqual(res.ids);
    expect(branch).toHaveLength(803);
    const custom = sm.getEntry(res.ids[2] as string) as unknown as Record<string, unknown>;
    expect(custom).toMatchObject({ type: "custom", customType: "k", data: { a: 1 } });
  });

  it("a header-only file takes an assistant message with a null parent, as pi does", () => {
    const file = path.join(dir, "h.jsonl");
    fs.writeFileSync(file, `${header()}\n`);
    const res = appendTranscriptEntriesAtTail(file, [
      { kind: "message", message: assistantMsg("first") },
    ]);
    expect(res.ok).toBe(true);
    expect(lastLine(file).parentId).toBeNull();
    expect(SessionManager.open(file).buildSessionContext().messages).toHaveLength(1);
  });

  it("a header-only file takes a user turn and its assistant message in one batch", () => {
    // FORK 2026-12-14 (refused-turn-keeps-prompt): pi holds a non-assistant entry back only until an
    // assistant message arrives, then writes them all (re-writing the header on a header-only file).
    const file = path.join(dir, "hu.jsonl");
    fs.writeFileSync(file, `${header()}\n`);
    const res = appendTranscriptEntriesAtTail(file, [
      { kind: "message", message: userMsg("typed") },
      { kind: "message", message: assistantMsg("refused") },
    ]);
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(file, "utf8").trim().split("\n")).toHaveLength(3);
    const messages = SessionManager.open(file).buildSessionContext().messages;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("hands the file to pi where pi would not write or would rewrite", () => {
    const noAssistant = path.join(dir, "n.jsonl");
    fs.writeFileSync(
      noAssistant,
      `${header()}\n${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "t", message: userMsg("hi") })}\n`,
    );
    expect(
      appendTranscriptEntriesAtTail(noAssistant, [{ kind: "custom", customType: "k" }]),
    ).toMatchObject({ ok: false, reason: "no-assistant-in-window" });

    const old = path.join(dir, "o.jsonl");
    fs.writeFileSync(old, `${header(2)}\n`);
    expect(
      appendTranscriptEntriesAtTail(old, [{ kind: "message", message: assistantMsg("x") }]),
    ).toMatchObject({ ok: false, reason: "header" });

    const torn = piTranscript("t.jsonl", 1);
    fs.appendFileSync(torn, '{"type":"message","id":"zz"');
    expect(
      appendTranscriptEntriesAtTail(torn, [{ kind: "message", message: assistantMsg("x") }]),
    ).toMatchObject({ ok: false, reason: "unterminated" });

    expect(
      appendTranscriptEntriesAtTail(path.join(dir, "missing.jsonl"), [
        { kind: "message", message: assistantMsg("x") },
      ]),
    ).toMatchObject({ ok: false, reason: "missing" });
  });

  it("skips a malformed last line like pi's loader", () => {
    const file = piTranscript("m.jsonl", 2);
    const leaf = SessionManager.open(file).getLeafId();
    fs.appendFileSync(file, "{not json}\n");
    const res = appendTranscriptEntriesAtTail(file, [
      { kind: "message", message: assistantMsg("x") },
    ]);
    expect(res.ok).toBe(true);
    expect(lastLine(file).parentId).toBe(leaf);
  });
});

describe("line scans", () => {
  it("finds a key that straddles a 1 MiB read, and a long line read back by range", () => {
    const file = path.join(dir, "s.jsonl");
    const key = "idem-key-0123456789";
    const filler = "x".repeat(1024 * 1024 - 20);
    const longLine = JSON.stringify({
      id: "L",
      message: { idempotencyKey: key, pad: "y".repeat(3 * 1024 * 1024) },
    });
    fs.writeFileSync(
      file,
      `${header()}\n${JSON.stringify({ id: "f", pad: filler })}\n${longLine}\n`,
    );
    expect(findTranscriptMessageIdByIdempotencyKey(file, key)).toEqual({ found: true, id: "L" });
    expect(findTranscriptMessageIdByIdempotencyKey(file, "absent")).toEqual({ found: false });
    const hits: string[] = [];
    scanTranscriptLinesContaining(file, "sess-1", (line) => {
      hits.push(line);
    });
    expect(hits).toEqual([header()]);
  });

  it("reads lines from the end, across a line longer than a step", () => {
    const file = path.join(dir, "r.jsonl");
    const big = JSON.stringify({ id: "big", pad: "z".repeat(200_000) });
    fs.writeFileSync(file, `${header()}\n${big}\n\n{"id":"last"}\n`);
    const seen: string[] = [];
    readTranscriptLinesFromEnd(file, (line) => {
      seen.push((JSON.parse(line) as { id: string }).id);
    });
    expect(seen).toEqual(["last", "big", "sess-1"]);
  });
});

describe("openSessionManagerOnce", () => {
  it("opens the same session as pi's open", () => {
    const file = piTranscript("o.jsonl", 5);
    const a = SessionManager.open(file);
    const b = openSessionManagerOnce(file);
    expect(b.getCwd()).toBe(a.getCwd());
    expect(b.getLeafId()).toBe(a.getLeafId());
    expect(b.getEntries()).toEqual(a.getEntries());
    expect(b.getSessionDir()).toBe(a.getSessionDir());
  });
});
