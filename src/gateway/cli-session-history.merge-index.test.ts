import { afterEach, describe, expect, it } from "vitest";
import {
  __setMergeDedupByScanForTest,
  mergeImportedChatHistoryMessages,
} from "./cli-session-history.merge.js";

// FORK 2026-11-28 — the merge's dedup answers "does any merged row equal this import?" from
// indexes instead of a scan. Differential test: random local and imported rows built to reach every
// branch of isEquivalentImportedMessage (externalIds, child envelopes and provenance, short and
// long texts, assistant prefixes, untimed rows, the 5-minute window, the prehistory floor and slot
// coverage), merged both ways, must give the same rows in the same order.

afterEach(() => __setMergeDedupByScanForTest(false));

function rng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

const T0 = Date.UTC(2026, 10, 28, 9, 0, 0);
const LONG = "a fairly long answer text that easily passes the fifty character floor";
const TEXTS = [
  "ok",
  "yes",
  "done",
  LONG,
  `${LONG} and more`,
  `${LONG} and more, even more`,
  "x".repeat(60),
  "short q",
];
const CHILDREN = ["agent:main:sub:1", "agent:main:sub:2"];

function envelope(child: string, body: string): string {
  return [
    "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
    "OpenClaw runtime context (internal):",
    `session_key: ${child}`,
    "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
    body,
  ].join("\n");
}

function row(rand: () => number, imported: boolean): Record<string, unknown> {
  const role = rand() < 0.5 ? "user" : rand() < 0.9 ? "assistant" : "toolResult";
  const text = TEXTS[Math.floor(rand() * TEXTS.length)] ?? "ok";
  const r = rand();
  const timestamp = r < 0.1 ? undefined : T0 + Math.floor(rand() * 40) * 120_000;
  const out: Record<string, unknown> = { role, timestamp };
  if (imported && role === "user" && rand() < 0.2) {
    out.content = envelope(CHILDREN[Math.floor(rand() * 2)] ?? "x", text);
  } else if (rand() < 0.5) {
    out.content = text;
  } else {
    out.content = [{ type: "text", text }];
  }
  if (!imported && rand() < 0.15) {
    out.provenance = { sourceSessionKey: CHILDREN[Math.floor(rand() * 2)] };
  }
  if (!imported && role === "assistant" && rand() < 0.6) {
    out.provider = rand() < 0.5 ? "claude-code" : "openai-codex";
  }
  if (rand() < 0.15) {
    out.__openclaw = {
      externalId: `ext-${Math.floor(rand() * 6)}`,
      ...(imported ? { importedFrom: "claude-cli" } : {}),
    };
  } else if (imported) {
    out.__openclaw = { importedFrom: "claude-cli" };
  }
  return out;
}

describe("merge dedup by index = merge dedup by scan", () => {
  it("gives the same rows in the same order on 400 random merges", () => {
    const rand = rng(42);
    for (let round = 0; round < 400; round++) {
      const local = Array.from({ length: Math.floor(rand() * 30) }, () => row(rand, false));
      const imports = Array.from({ length: Math.floor(rand() * 60) }, () => row(rand, true));
      const earliestLocalTs = rand() < 0.2 ? T0 + 10 * 120_000 : undefined;
      __setMergeDedupByScanForTest(true);
      const byScan = mergeImportedChatHistoryMessages({
        localMessages: local,
        importedMessages: imports,
        earliestLocalTs,
      });
      __setMergeDedupByScanForTest(false);
      const byIndex = mergeImportedChatHistoryMessages({
        localMessages: local,
        importedMessages: imports,
        earliestLocalTs,
      });
      expect(byIndex.length, `round ${round}`).toBe(byScan.length);
      byIndex.forEach((m, i) => expect(m, `round ${round} row ${i}`).toBe(byScan[i]));
    }
  });
});
