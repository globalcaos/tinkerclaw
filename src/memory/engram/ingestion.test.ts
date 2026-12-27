/**
 * ENGRAM Phase 1.1: Ingestion pipeline unit tests.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildErrorEnvelope, plainErrorText } from "../../fork/error-envelope.js";
import { outcomeFromEnvelope } from "../../fork/turn-outcome.js";
import { createArtifactStore } from "./artifact-store.js";
import { createEventStore, generateULID } from "./event-store.js";
import {
  createIngestionPipeline,
  DEFAULT_ARTIFACT_THRESHOLD_BYTES,
  userMessageToStore,
} from "./ingestion.js";
import type { MemoryReconciler, ReconciliationDecision } from "./reconciliation.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "engram-ingestion-test-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makePipeline(overrides?: { artifactThresholdBytes?: number }) {
  return createIngestionPipeline({
    baseDir: tmpDir,
    sessionKey: "test-session",
    ...overrides,
  });
}

// ============================================================
// FORK 2026-10-10 — idempotent by content (the duplicate-event trace)
// ============================================================
// Measured: up to 75% of a chat store and 40% of `compaction` were exact copies, written in bursts
// by fresh pipelines re-ingesting a whole snapshot. These pin the fix at the source.
describe("ingestion never stores the same event twice", () => {
  const snapshot = [
    { role: "user", content: "open the restart log" },
    { role: "assistant", content: "Here is the restart log." },
    { role: "user", content: "and the drain line?" },
  ];

  it("a fresh pipeline over the same store does not re-store a snapshot (a gateway restart)", async () => {
    await makePipeline().ingest(snapshot);
    const second = makePipeline();
    await second.ingest(snapshot);
    expect(second.eventStore.count()).toBe(3);
  });

  it("after compaction shrinks the snapshot, kept messages stay single and new ones are stored", async () => {
    const p = makePipeline();
    await p.ingest(snapshot);
    // Compaction keeps the tail and the conversation goes on; a new runtime sees the new array.
    const afterCompaction = [
      { role: "assistant", content: "Here is the restart log." },
      { role: "user", content: "and the drain line?" },
      { role: "assistant", content: "drain: held=0 in 2 ms" },
    ];
    await makePipeline().ingest(afterCompaction);
    const store = makePipeline().eventStore;
    expect(store.count()).toBe(4);
    expect(store.readAll().filter((e) => e.content === "drain: held=0 in 2 ms")).toHaveLength(1);
  });

  it("an assistant reply recorded per turn and again in the snapshot is stored once", async () => {
    const p = makePipeline();
    const first = p.ingestAssistantMessage("Here is the restart log.", 1);
    await makePipeline().ingest(snapshot);
    const store = makePipeline().eventStore;
    expect(store.readAll().filter((e) => e.kind === "agent_message")).toHaveLength(1);
    expect(store.readAll().find((e) => e.kind === "agent_message")?.id).toBe(first.id);
  });

  it("a large tool output is externalised once, even across pipelines", () => {
    const big = "x".repeat(DEFAULT_ARTIFACT_THRESHOLD_BYTES + 10);
    const a = makePipeline().ingestToolResult("Bash", big, 1);
    const b = makePipeline().ingestToolResult("Bash", big, 2);
    expect(b.id).toBe(a.id);
    expect(makePipeline().eventStore.readByKind("artifact_reference")).toHaveLength(1);
  });

  // FORK 2026-12-22 (bug id error-card-on-a-channel)
  it("a failure that a chat on a channel says in words is not stored, an answer in front of it is", async () => {
    const card = buildErrorEnvelope({ raw: "API Error: the safeguards flagged this message" });
    const failed = (content: string) => ({
      role: "assistant",
      content,
      outcome: outcomeFromEnvelope(card),
    });
    const p = makePipeline();
    await p.ingest([
      failed(plainErrorText(card)),
      failed(`Two of three are sent.\n\n${plainErrorText(card)}`),
      { role: "assistant", content: "⚠️ The second belt is hot." },
    ]);
    expect(p.eventStore.readAll().map((e) => e.content.split("\n")[0])).toEqual([
      "Two of three are sent.",
      "⚠️ The second belt is hot.",
    ]);
  });

  it("different content is still stored", () => {
    const p = makePipeline();
    p.ingestUserMessage("one", 1);
    p.ingestUserMessage("two", 2);
    expect(p.eventStore.count()).toBe(2);
  });
});

// ============================================================
// Event kind correctness
// ============================================================
describe("ingestUserMessage", () => {
  it("creates a user_message event", () => {
    const p = makePipeline();
    const ev = p.ingestUserMessage("Hello there!", 1);
    expect(ev.kind).toBe("user_message");
    expect(ev.content).toBe("Hello there!");
    expect(ev.turnId).toBe(1);
    expect(ev.sessionKey).toBe("test-session");
  });

  it("assigns importance 7", () => {
    const p = makePipeline();
    const ev = p.ingestUserMessage("hi", 1);
    expect(ev.metadata.importance).toBe(7);
  });
});

describe("ingestAssistantMessage", () => {
  it("creates an agent_message event", () => {
    const p = makePipeline();
    const ev = p.ingestAssistantMessage("Sure, here is the answer.", 2);
    expect(ev.kind).toBe("agent_message");
    expect(ev.content).toBe("Sure, here is the answer.");
  });

  it("assigns importance 5", () => {
    const p = makePipeline();
    const ev = p.ingestAssistantMessage("reply", 2);
    expect(ev.metadata.importance).toBe(5);
  });
});

describe("ingestToolCall", () => {
  it("creates a tool_call event with serialised args", () => {
    const p = makePipeline();
    const args = { path: "/tmp/file.txt", limit: 100 };
    const ev = p.ingestToolCall("read_file", args, 3);
    expect(ev.kind).toBe("tool_call");
    const parsed = JSON.parse(ev.content) as { tool: string; args: typeof args };
    expect(parsed.tool).toBe("read_file");
    expect(parsed.args).toEqual(args);
  });

  it("assigns importance 5", () => {
    const p = makePipeline();
    const ev = p.ingestToolCall("exec", {}, 3);
    expect(ev.metadata.importance).toBe(5);
  });
});

describe("ingestToolResult (small output)", () => {
  it("creates a tool_result event for output under threshold", () => {
    const p = makePipeline();
    const output = "file contents here";
    const ev = p.ingestToolResult("read_file", output, 4);
    expect(ev.kind).toBe("tool_result");
    const parsed = JSON.parse(ev.content) as { tool: string; output: string };
    expect(parsed.tool).toBe("read_file");
    expect(parsed.output).toBe(output);
  });

  it("assigns importance 3", () => {
    const p = makePipeline();
    const ev = p.ingestToolResult("list", "a\nb\nc", 4);
    expect(ev.metadata.importance).toBe(3);
  });
});

describe("ingestSystemEvent", () => {
  it("creates a system_event", () => {
    const p = makePipeline();
    const ev = p.ingestSystemEvent("Session started", 0);
    expect(ev.kind).toBe("system_event");
    expect(ev.content).toBe("Session started");
  });

  it("assigns importance 5", () => {
    const p = makePipeline();
    const ev = p.ingestSystemEvent("init", 0);
    expect(ev.metadata.importance).toBe(5);
  });
});

// ============================================================
// Artifact externalization
// ============================================================
describe("large tool result externalization", () => {
  it("creates artifact_reference for output over threshold", () => {
    const p = makePipeline({ artifactThresholdBytes: 100 });
    const largeOutput = "x".repeat(200);
    const ev = p.ingestToolResult("big_tool", largeOutput, 5);
    expect(ev.kind).toBe("artifact_reference");
    expect(ev.metadata.artifactId).toBeTruthy();
  });

  it("artifact_reference content includes tool name and artifactId", () => {
    const p = makePipeline({ artifactThresholdBytes: 50 });
    const output = "y".repeat(200);
    const ev = p.ingestToolResult("search_tool", output, 5);
    const parsed = JSON.parse(ev.content) as {
      tool: string;
      artifactId: string;
      preview: string;
      totalSize: number;
    };
    expect(parsed.tool).toBe("search_tool");
    expect(parsed.artifactId).toBe(ev.metadata.artifactId);
    expect(parsed.totalSize).toBe(200);
  });

  it("full output is retrievable from artifact store", () => {
    const p = makePipeline({ artifactThresholdBytes: 50 });
    const output = "z".repeat(300);
    const ev = p.ingestToolResult("dump_tool", output, 5);
    const artifactId = ev.metadata.artifactId;
    expect(artifactId).toBeTruthy();
    const artifactStore = createArtifactStore({ baseDir: tmpDir });
    const stored = artifactStore.read(artifactId!);
    expect(stored).toBe(output);
  });

  it("assigns importance 3 to artifact_reference", () => {
    const p = makePipeline({ artifactThresholdBytes: 10 });
    const ev = p.ingestToolResult("tool", "x".repeat(100), 5);
    expect(ev.kind).toBe("artifact_reference");
    expect(ev.metadata.importance).toBe(3);
  });

  it("does NOT externalise output exactly at threshold boundary (must exceed)", () => {
    const threshold = DEFAULT_ARTIFACT_THRESHOLD_BYTES;
    const p = makePipeline();
    // Exactly at threshold → NOT externalised
    const ev = p.ingestToolResult("tool", "a".repeat(threshold), 6);
    expect(ev.kind).toBe("tool_result");
    // One byte over → externalised
    const ev2 = p.ingestToolResult("tool", "a".repeat(threshold + 1), 7);
    expect(ev2.kind).toBe("artifact_reference");
  });
});

// ============================================================
// Token counting
// ============================================================
describe("token counting", () => {
  it("estimates tokens proportional to text length", () => {
    const p = makePipeline();
    const shortText = "hi";
    const longText = "a".repeat(400);
    const evShort = p.ingestUserMessage(shortText, 1);
    const evLong = p.ingestUserMessage(longText, 2);
    expect(evLong.tokens).toBeGreaterThan(evShort.tokens);
  });

  it("records non-zero tokens for non-empty content", () => {
    const p = makePipeline();
    const ev = p.ingestUserMessage("Some text here.", 1);
    expect(ev.tokens).toBeGreaterThan(0);
  });

  it("rough token estimate: ~1 token per 4 chars", () => {
    const p = makePipeline();
    // 100 chars → ~25 tokens
    const ev = p.ingestUserMessage("a".repeat(100), 1);
    expect(ev.tokens).toBe(25);
  });
});

// ============================================================
// ULID monotonicity
// ============================================================
describe("ULID ordering", () => {
  it("event IDs are monotonically increasing within a session", () => {
    const p = makePipeline();
    const events = [
      p.ingestUserMessage("first", 1),
      p.ingestAssistantMessage("second", 1),
      p.ingestToolCall("tool", {}, 1),
      p.ingestToolResult("tool", "result", 1),
      p.ingestSystemEvent("meta", 1),
    ];
    for (let i = 1; i < events.length; i++) {
      expect(events[i].id > events[i - 1].id).toBe(true);
    }
  });

  it("raw generateULID produces monotonic IDs across 100 calls", () => {
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      ids.push(generateULID());
    }
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i] > ids[i - 1]).toBe(true);
    }
  });
});

// ============================================================
// Bulk ingest (ingest(messages) — Phase 1.1 turn hook)
// ============================================================
describe("ingest(messages)", () => {
  it("ingests user and assistant messages from a snapshot", async () => {
    const p = makePipeline();
    const messages = [
      { role: "user", content: "Hello from user!" },
      { role: "assistant", content: [{ type: "text", text: "Hi back!" }] },
    ];
    await p.ingest(messages);

    const store = createEventStore({ baseDir: tmpDir, sessionKey: "test-session" });
    const all = store.readAll();
    expect(all).toHaveLength(2);
    expect(all[0].kind).toBe("user_message");
    expect(all[0].content).toBe("Hello from user!");
    expect(all[1].kind).toBe("agent_message");
    expect(all[1].content).toBe("Hi back!");
  });

  it("uses cursor so repeated calls don't duplicate events", async () => {
    const p = makePipeline();
    const snapshot1 = [
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: [{ type: "text", text: "Response 1" }] },
    ];
    await p.ingest(snapshot1);

    // Simulate a second turn: snapshot grows with 2 new messages.
    const snapshot2 = [
      ...snapshot1,
      { role: "user", content: "Turn 2" },
      { role: "assistant", content: [{ type: "text", text: "Response 2" }] },
    ];
    await p.ingest(snapshot2);

    const store = createEventStore({ baseDir: tmpDir, sessionKey: "test-session" });
    const all = store.readAll();
    // Exactly 4 events, not 6 (no duplicates from snapshot1).
    expect(all).toHaveLength(4);
    expect(all[2].kind).toBe("user_message");
    expect(all[2].content).toBe("Turn 2");
  });

  it("ingests tool calls from assistant messages and tool results", async () => {
    const p = makePipeline();
    const messages = [
      { role: "user", content: "Run a tool" },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc1", name: "read_file", arguments: { path: "/tmp/x" } },
        ],
      },
      { role: "toolResult", toolName: "read_file", content: [{ type: "text", text: "file text" }] },
    ];
    await p.ingest(messages);

    const store = createEventStore({ baseDir: tmpDir, sessionKey: "test-session" });
    const all = store.readAll();
    // user_message, tool_call, tool_result
    expect(all).toHaveLength(3);
    expect(all[0].kind).toBe("user_message");
    expect(all[1].kind).toBe("tool_call");
    const toolCallParsed = JSON.parse(all[1].content) as { tool: string };
    expect(toolCallParsed.tool).toBe("read_file");
    expect(all[2].kind).toBe("tool_result");
  });
});

// ============================================================
// Mem0 write-reconciliation hot path (Upgrade 8)
// ============================================================
describe("reconciler hot path", () => {
  /** A reconciler whose hot-path decision is configurable per test. */
  function makeReconciler(decision: ReconciliationDecision): MemoryReconciler {
    return {
      async decide() {
        return decision;
      },
      decideSync() {
        return decision;
      },
      async reconcileWindow(events) {
        return events.map(() => ({ action: "ADD" }));
      },
    };
  }

  it("no reconciler (default) → every event is ADDed (byte-identical back-compat)", () => {
    const p = createIngestionPipeline({ baseDir: tmpDir, sessionKey: "test-session" });
    p.ingestUserMessage("a", 1);
    p.ingestAssistantMessage("b", 1);
    const store = createEventStore({ baseDir: tmpDir, sessionKey: "test-session" });
    expect(store.readAll()).toHaveLength(2);
  });

  it("reconciler returning NONE → event is skipped (not persisted)", () => {
    const p = createIngestionPipeline({
      baseDir: tmpDir,
      sessionKey: "test-session",
      reconciler: makeReconciler({ action: "NONE", reason: "low value" }),
    });
    const ev = p.ingestAssistantMessage("droppable", 1);
    // Synthetic (un-stored) event returned, but nothing on disk.
    expect(ev.id).toBe("");
    const store = createEventStore({ baseDir: tmpDir, sessionKey: "test-session" });
    expect(store.readAll()).toHaveLength(0);
  });

  it("reconciler returning ADD → event is persisted", () => {
    const p = createIngestionPipeline({
      baseDir: tmpDir,
      sessionKey: "test-session",
      reconciler: makeReconciler({ action: "ADD" }),
    });
    p.ingestUserMessage("kept", 1);
    const store = createEventStore({ baseDir: tmpDir, sessionKey: "test-session" });
    expect(store.readAll()).toHaveLength(1);
  });

  it("reconciler importance override is applied to the persisted event", () => {
    const p = createIngestionPipeline({
      baseDir: tmpDir,
      sessionKey: "test-session",
      reconciler: makeReconciler({ action: "ADD", importance: 9 }),
    });
    // user_message default importance is 7; the override bumps it to 9.
    const ev = p.ingestUserMessage("important", 1);
    expect(ev.metadata.importance).toBe(9);
  });
});

// ============================================================
// Persistence (events survive across store re-open)
// ============================================================
describe("persistence", () => {
  it("ingested events are on disk and readable from a fresh store", () => {
    const p = makePipeline();
    p.ingestUserMessage("persist me", 1);
    p.ingestAssistantMessage("and me", 2);

    const store = createEventStore({ baseDir: tmpDir, sessionKey: "test-session" });
    const all = store.readAll();
    expect(all).toHaveLength(2);
    expect(all[0].kind).toBe("user_message");
    expect(all[1].kind).toBe("agent_message");
  });
});

// ============================================================
// FORK 2026-12-13 (recall line) — only the owner's words of a user turn are stored
// ============================================================
// Invented text, shaped like the stored turns: the pack, a plugin block, then the stamped or cron line.
describe("user turns are stored without the recall pack or wrappers", () => {
  const pack = [
    "## Retrieved Memory Context",
    "",
    "## Retrieved Context",
    "[2026-12-06T07:37:17] [agent_message] the lamp test passed on the bench",
  ].join("\n");
  const humor = "## Humor: the purple line only\nKeep it dry.";
  const stamped = "[Sat 2026-12-12 20:43 GMT+1] how warm is the shed?";
  const cron =
    "[cron:2f60a494-ee03-45e4-aa73-f9dc54ac816a garden hourly review] Continue the review.";

  it("cuts a stamped turn to its own line", () => {
    const ev = makePipeline().ingestUserMessage(`${pack}\n\n${humor}\n\n${stamped}`, 1);
    expect(ev.content).toBe(stamped);
  });

  it("cuts a cron turn to its mark line", () => {
    expect(userMessageToStore(`${pack}\n\n${humor}\n\n${cron}`)).toBe(cron);
  });

  it("drops a Queued lead with the pack", () => {
    const queued = "[Queued user message that arrived while the previous turn was still active]";
    expect(userMessageToStore(`${queued}\n${pack}\n\n${stamped}`)).toBe(stamped);
  });

  it("cuts turn_context anywhere and the appended chat-row contract", () => {
    const text = `<turn_context>\nnow: Sat\n</turn_context>\n${stamped}\n<turn_context>x</turn_context>\n\n<!-- TINKERCLAW chat-row contract -->\nBefore EVERY tool call`;
    expect(userMessageToStore(text)).toBe(stamped);
  });

  it("stores nothing for a pack with no seam, or words that still carry a pack head", () => {
    const p = makePipeline();
    const ev = p.ingestUserMessage(`${pack}\n\n${humor}`, 1);
    expect(ev.id).toBe("");
    p.ingestUserMessage(`${stamped} see ## From the Shared Memory Bank above`, 2);
    p.ingestUserMessage("<turn_context>only</turn_context>", 3);
    expect(p.eventStore.count()).toBe(0);
  });

  it("stores a plain turn unchanged", () => {
    expect(makePipeline().ingestUserMessage("open the restart log", 1).content).toBe(
      "open the restart log",
    );
  });
});
