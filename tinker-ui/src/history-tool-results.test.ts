import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildChatUnits, type ChatUnitDeps, type ToolResultMap } from "./chat-units.js";
import { toolResultRowToBlock } from "./history-tool-results.js";

type Row = Record<string, unknown>;

/** The shape chat.history served for the Qwen4 turn of 2026-12-20 21:04, shortened. */
const storedTurn = (): Row[] => [
  { role: "user", _uid: "u1", content: [{ type: "text", text: "Which tickets are open?" }] },
  {
    role: "assistant",
    _uid: "a1",
    api: "ollama",
    content: [{ type: "tool_use", id: "ollama_call_610b", name: "exec", input: { command: "ls" } }],
  },
  {
    role: "toolResult",
    _uid: "r1",
    toolCallId: "ollama_call_610b",
    toolName: "exec",
    isError: false,
    content: [{ type: "text", text: "17 open" }],
  },
  { role: "assistant", _uid: "a2", content: [{ type: "text", text: "17 workers are open." }] },
];

function resultsSeenByRenderer(view: Row[]): ToolResultMap {
  let seen: ToolResultMap = new Map();
  const deps: ChatUnitDeps = {
    renderMsg: (_msg, _idx, _thinking, results) => {
      seen = results;
      return "<div></div>";
    },
    extractUserText: (msg) =>
      ((msg as Row).content as Array<{ type: string; text?: string }>).find(
        (b) => b.type === "text",
      )?.text ?? null,
    expandedTools: new Set(),
    streamRunId: null,
    streamMsgUid: null,
    esc: (s) => s,
    skillNoticesHtmlAfter: () => "",
    renderThinkingIndicator: () => "",
    queuedRows: () => [],
  };
  buildChatUnits(view, deps);
  return seen;
}

describe("toolResultRowToBlock", () => {
  it("pairs a reloaded result with its call, which it did not before", () => {
    expect(resultsSeenByRenderer(storedTurn()).size).toBe(0);
    const view = storedTurn();
    view.forEach((r) => toolResultRowToBlock(r));
    expect(resultsSeenByRenderer(view).get("ollama_call_610b")).toEqual({
      content: "17 open",
      isError: false,
    });
  });

  it("keeps a failed call failed, joins text blocks and names a picture without its bytes", () => {
    const rec: Row = {
      role: "toolResult",
      toolCallId: "c1",
      isError: true,
      content: [
        { type: "text", text: "a" },
        { type: "image", data: "AAAA" },
      ],
    };
    expect(toolResultRowToBlock(rec)).toBe(true);
    expect(rec.content).toEqual([
      { type: "tool_result", tool_use_id: "c1", content: "a\n[image]", is_error: true },
    ]);
    expect(toolResultRowToBlock(rec)).toBe(false);
  });

  it("leaves Claude Code rows, prompts and results without a call id alone", () => {
    const rows: Row[] = [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] },
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "toolResult", content: [{ type: "text", text: "injected" }] },
    ];
    const before = structuredClone(rows);
    expect(rows.map((r) => toolResultRowToBlock(r))).toEqual([false, false, false]);
    expect(rows).toEqual(before);
  });

  it("runs on every history load of the page", () => {
    const app = readFileSync(resolve(import.meta.dirname, "app.ts"), "utf8");
    const body = app.slice(app.indexOf("function normalizeHistoryRenderBlocks("));
    expect(body.slice(0, 600)).toContain("toolResultRowToBlock(rec)");
  });
});
