import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cameIn, publishCameIn } from "./has-read.js";

// REGRESSION 2026-12-23 (bug id typed-in-prompt-lost-at-restart): a prompt that was typed into a turn, and that claude had not read
// when a restart ended it, counted as answered by the turn that went on.
// The forms of the lines are those of claude 2.1.355.

const PROMPT = '[Wed 2026-12-23 12:26 GMT+1] Look at "part two", too.\n\nThen stop.';
const claude = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const since = Date.parse("2026-12-23T12:26:00.500Z");
const [before, timestamp] = ["2026-12-23T12:26:00.499Z", "2026-12-23T12:26:00.500Z"];

const inQueue = (operation: string, content: string) => ({
  type: "queue-operation",
  operation,
  timestamp,
  sessionId: claude,
  content,
});
const waits = inQueue("enqueue", PROMPT);
const taken = (prompt: unknown) => ({
  attachment: { type: "queued_command", prompt, timestamp },
  type: "attachment",
  timestamp,
});
const row = (role: string, content: unknown) => ({
  type: role,
  message: { role, content },
  timestamp,
});
const own = row("user", PROMPT);

let home: string;

/** Its own file, with these lines. */
function claudeWrote(...lines: object[]): void {
  const folder = path.join(home, ".claude", "projects", "-work");
  fs.mkdirSync(folder, { recursive: true });
  const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  fs.writeFileSync(path.join(folder, `${claude}.jsonl`), `${text}{"type":"user","mess`); // a kill cut the last one
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "has-read-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(home, "session-map.json"));
  const bound = { sessionId: claude, updatedAt: 1, openclawSessionId: "conversation" };
  fs.writeFileSync(path.join(home, "session-map.json"), JSON.stringify({ "tinker-sp-a": bound }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("what came to claude since a prompt was accepted", () => {
  const [unread, read] = [false, true].map((r) => ({ text: PROMPT, read: r }));
  it.each([
    ["a prompt that waits for the end of a step", [waits], [unread]],
    [
      "one that the running turn took",
      [waits, inQueue("remove", PROMPT), taken(PROMPT)],
      [unread, read],
    ],
    ["one that began a turn of its own", [waits, own], [unread, read]],
    [
      "one with a picture",
      [
        taken([
          { type: "text", text: PROMPT },
          { type: "image", source: { data: "AA" } },
        ]),
      ],
      [{ text: `${PROMPT}\n`, read: true }],
    ],
    [
      "nothing before it",
      [
        { ...waits, timestamp: before },
        { ...own, timestamp: before },
      ],
      [],
    ],
    ["not what claude itself says", [row("assistant", [{ type: "text", text: PROMPT }])], []],
    [
      "no words of a tool",
      [row("user", [{ type: "tool_result", tool_use_id: "toolu_1", content: PROMPT }])],
      [{ text: "", read: true }],
    ],
  ])("%s", (_what, lines, came) => {
    claudeWrote(...lines);
    expect(cameIn("conversation", since)).toEqual(came);
  });

  it("is not known of a conversation that has no claude, or whose file is gone", () => {
    expect(cameIn("conversation", since)).toBeUndefined();
    claudeWrote(own);
    expect(cameIn("another", since)).toBeUndefined();
  });

  it("is told to core", () => {
    const registry = Symbol.for("openclaw.bridgeReattach");
    const global = globalThis as Record<symbol, { cameIn?: typeof cameIn } | undefined>;
    const was = global[registry];
    global[registry] = undefined;
    publishCameIn();
    expect(global[registry]).toMatchObject({ pending: new Map(), cameIn });
    global[registry] = was;
  });
});
