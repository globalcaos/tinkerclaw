/**
 * FORK 2026-12-21 (bug compaction-gate-counts-everything): readSessionContextMessages must cut where
 * pi's own buildSessionContext cuts, on transcripts pi wrote.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readBackgroundWakeRows,
  readSessionContextMessages,
  readSessionMessages,
} from "./session-utils.fs.js";

type Row = { role: string; content?: unknown; summary?: string };

describe("readSessionContextMessages", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-messages-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const user = (text: string) => ({ role: "user", content: text, timestamp: 1 }) as never;
  const assistant = (text: string) =>
    ({
      role: "assistant",
      content: [{ type: "text", text }],
      provider: "p",
      model: "m",
      timestamp: 1,
    }) as never;
  const shape = (rows: unknown[]) =>
    (rows as Row[]).map((m) => [m.role, m.role === "compactionSummary" ? m.summary : m.content]);

  /** What we read from the file, against what pi builds from it. */
  function expectSameAsPi(sm: SessionManager) {
    const file = sm.getSessionFile()!;
    const ours = readSessionContextMessages(sm.getSessionId(), undefined, file);
    const pi = SessionManager.open(file).buildSessionContext().messages;
    expect(shape(ours)).toEqual(shape(pi));
    return ours as Row[];
  }

  it("keeps hidden turn boundaries for background proof without changing served history", () => {
    const sm = SessionManager.create(dir, dir);
    const key = "bg-turn-bgt-test-1";
    sm.appendCustomEntry("openclaw.prompt-key", { idempotencyKey: key, sessionKey: "main", ts: 1 });
    sm.appendMessage(user("wake"));
    sm.appendMessage(
      user(
        [
          "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
          "OpenClaw runtime context (internal):",
          "This context is runtime-generated, not user-authored. Keep internal details private.",
          "",
          "[Internal task completion event]",
          "source: subagent",
          "status: completed successfully",
          "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
        ].join("\n"),
      ),
    );
    sm.appendMessage(assistant("other result"));
    const args = [sm.getSessionId(), undefined, sm.getSessionFile()!] as const;
    expect(readSessionMessages(...args)).toHaveLength(2);
    expect(readBackgroundWakeRows(...args)).toMatchObject([
      { role: "user", idempotencyKey: key },
      { role: "user" },
      { role: "assistant" },
    ]);
    expect(readSessionMessages(...args)).toHaveLength(2);
  });

  it("is the whole branch while nothing was compacted", () => {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage(user("one"));
    sm.appendMessage(assistant("two"));
    expect(expectSameAsPi(sm)).toHaveLength(2);
  });

  it("starts at the last compaction's first kept message, with several compactions", () => {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage(user("one"));
    const kept1 = sm.appendMessage(assistant("two"));
    sm.appendCompaction("first", kept1, 10);
    sm.appendMessage(user("three"));
    // a non-message entry may be the first kept one
    const kept2 = sm.appendCustomEntry("note", { a: 1 });
    sm.appendMessage(assistant("four"));
    sm.appendCompaction("second", kept2, 10);
    sm.appendMessage(user("five"));
    const rows = expectSameAsPi(sm);
    expect(shape(rows).map((r) => r[1])).toEqual([
      "second",
      [{ type: "text", text: "four" }],
      "five",
    ]);
    // the reader's scroll back still gets everything
    const served = readSessionMessages(sm.getSessionId(), undefined, sm.getSessionFile()) as Row[];
    expect(JSON.stringify(served)).toContain("one");
    expect(served.length).toBeGreaterThan(rows.length);
  });

  it("keeps nothing before a compaction whose first kept entry is not on the branch", () => {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage(user("one"));
    sm.appendMessage(assistant("two"));
    sm.appendCompaction("all of it", "gone", 10);
    sm.appendMessage(user("three"));
    expect(expectSameAsPi(sm)).toHaveLength(2);
  });

  it("leaves out a branch the chat left", () => {
    const sm = SessionManager.create(dir, dir);
    const a = sm.appendMessage(user("one"));
    sm.appendMessage(assistant("abandoned"));
    sm.branch(a);
    sm.appendMessage(assistant("served"));
    expect(JSON.stringify(expectSameAsPi(sm))).not.toContain("abandoned");
  });
});
