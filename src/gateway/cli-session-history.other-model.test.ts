import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  augmentChatHistoryWithCliSessionImports,
  dropImportCoveredLocalAssistants,
} from "./cli-session-history.js";
import { mergeImportedChatHistoryMessages } from "./cli-session-history.merge.js";

// FORK 2026-12-03 (a hosted agent's GPT answers were missing from its chat) — a claude-cli
// transcript holds Claude's turns only, and the two coverage filters asked WHEN an answer was given
// but never WHO gave it. In a chat that used Claude and GPT within five minutes:
//   A. dropImportCoveredLocalAssistants dropped the GPT answer ("the import re-provides it"; it
//      cannot), so the answer was on disk and not in chat.history.
//   B. the merge's slot coverage, once A keeps the GPT answer, would drop Claude's imported answer
//      for it ("the local store has it"), after A had already dropped Claude's local copy. The
//      merge's text dedup would do the same when both models answer with the same words.
// Measured on a private copy of that agent: three GPT answers in the local store, none served.

const T = Date.parse("2026-12-03T15:42:00.000Z");
const MINUTE = 60_000;

const prompt = (text: string, ts: number) => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp: ts,
});
const answer = (text: string, ts: number, provider?: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  timestamp: ts,
  ...(provider === undefined ? {} : { provider }),
});

describe("another model's answer next to a Claude answer", () => {
  it.each(["openai-codex", "xai", "google", "deepinfra", "openrouter"])(
    "filter A keeps an answer of %s: no claude-cli transcript holds it",
    (provider) => {
      const local = [prompt("q", T), answer("the other model's answer", T + 1000, provider)];
      expect(dropImportCoveredLocalAssistants(local, [T + 2000])).toEqual(local);
    },
  );

  it.each(["claude-code", "claude-cli", "anthropic", "openclaw", undefined])(
    "filter A still lets the import replace a local answer of %s",
    (provider) => {
      const local = [prompt("q", T), answer("coalesced Claude answer", T + 1000, provider)];
      expect(dropImportCoveredLocalAssistants(local, [T + 2000])).toEqual([local[0]]);
    },
  );

  it("filter B serves Claude's imported answer beside a GPT answer", () => {
    const gpt = answer("the GPT answer", T + 1000, "openai-codex");
    const claude = answer("the Claude answer", T + MINUTE, "claude-cli");
    const merged = mergeImportedChatHistoryMessages({
      localMessages: [prompt("q", T), gpt],
      importedMessages: [claude],
    });
    expect(merged).toEqual([prompt("q", T), gpt, claude]);
  });

  it("the dedup keeps Claude's imported answer when GPT answered with the same words", () => {
    const local = [prompt("q", T), answer("Hecho.", T + 1000, "openai-codex")];
    const claude = answer("Hecho.", T + MINUTE, "claude-cli");
    const merged = mergeImportedChatHistoryMessages({
      localMessages: local,
      importedMessages: [claude],
    });
    expect(merged).toEqual([...local, claude]);
  });

  it("filter B still drops a respawn's second wording of a local Claude answer", () => {
    const local = [prompt("q", T), answer("the Claude answer", T + 1000, "claude-code")];
    const merged = mergeImportedChatHistoryMessages({
      localMessages: local,
      importedMessages: [answer("the same, worded again", T + MINUTE, "claude-cli")],
    });
    expect(merged).toEqual(local);
  });
});

describe("chat.history of a chat that several models answered", () => {
  const CLI_SESSION_ID = "07de1a00-0000-4000-8000-000000000001";
  const line = (type: "user" | "assistant", uuid: string, ts: number, text: string) =>
    JSON.stringify({
      type,
      uuid,
      timestamp: new Date(ts).toISOString(),
      message:
        type === "user"
          ? { role: "user", content: text }
          : {
              role: "assistant",
              model: "claude-sonnet-5-5",
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
            },
    });

  async function servedTexts(lines: string[], localMessages: unknown[]): Promise<string[]> {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-history-other-model-"));
    try {
      const projectsDir = path.join(homeDir, ".claude", "projects", "demo-workspace");
      await fs.mkdir(projectsDir, { recursive: true });
      await fs.writeFile(path.join(projectsDir, `${CLI_SESSION_ID}.jsonl`), lines.join("\n"));
      const served = augmentChatHistoryWithCliSessionImports({
        entry: {
          sessionId: "openclaw-session-other-model",
          updatedAt: Date.now(),
          cliSessionBindings: { "claude-cli": { sessionId: CLI_SESSION_ID } },
        },
        localMessages,
        homeDir,
      });
      return served.map((row) => {
        const content = (row as { content: string | { text: string }[] }).content;
        return typeof content === "string" ? content : content.map((b) => b.text).join("");
      });
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  }

  it("GPT, then Claude, then GPT again within five minutes: every answer once, in order", async () => {
    const texts = await servedTexts(
      [
        line("user", "u1", T + MINUTE, "second question, for Claude"),
        line("assistant", "a1", T + MINUTE + 7000, "Claude's answer to the second question"),
      ],
      [
        prompt("first question, for GPT", T),
        answer("GPT's answer to the first question", T + 24_000, "openai-codex"),
        prompt("second question, for Claude", T + MINUTE),
        answer("Claude's answer to the second question", T + MINUTE + 8000, "claude-code"),
        prompt("third question, for GPT", T + 2 * MINUTE),
        answer("GPT's answer to the third question", T + 2 * MINUTE + 13_000, "openai-codex"),
      ],
    );
    expect(texts).toEqual([
      "first question, for GPT",
      "GPT's answer to the first question",
      "second question, for Claude",
      "Claude's answer to the second question",
      "third question, for GPT",
      "GPT's answer to the third question",
    ]);
  });

  it("Claude stops at its limit and Grok answers a minute later: Grok's answer is served", async () => {
    const texts = await servedTexts(
      [
        line("user", "u1", T, "the question Claude could not finish"),
        line("assistant", "a1", T + 2000, "You've hit your 5-hour limit · resets 1:40pm (UTC)"),
      ],
      [
        prompt("the question Claude could not finish", T),
        prompt("the same question, for Grok", T + MINUTE),
        answer("Grok's answer", T + MINUTE + 9000, "xai"),
      ],
    );
    expect(texts).toEqual([
      "the question Claude could not finish",
      "You've hit your 5-hour limit · resets 1:40pm (UTC)",
      "the same question, for Grok",
      "Grok's answer",
    ]);
  });
});
