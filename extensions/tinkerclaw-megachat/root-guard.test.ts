import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import register, { isSubagentSpawn, ROOT_FRONT_DESK } from "./index.js";

// 2026-12-15: an area root may not start sub-agents (each finish wakes it and holds the owner's chat).
describe("root spawn guard", () => {
  it("knows the native spawn tool and the shell helper, nothing else", () => {
    expect(isSubagentSpawn({ toolName: "sessions_spawn", params: {} })).toBe(true);
    expect(
      isSubagentSpawn({
        toolName: "exec",
        params: { command: "node ~/src/tinkerclaw/scripts/openclaw-spawn-subagent.mjs --task x" },
      }),
    ).toBe(true);
    expect(
      isSubagentSpawn({
        toolName: "Bash",
        params: { command: "node openclaw-ticket.mjs send k f" },
      }),
    ).toBe(false);
    expect(
      isSubagentSpawn({ toolName: "read", params: { path: "openclaw-spawn-subagent.mjs" } }),
    ).toBe(false);
    expect(isSubagentSpawn({ toolName: "subagents", params: { action: "list" } })).toBe(false);
  });

  it("names the hand-over command in a form a shell can run", () => {
    // The desk file of the test's own home folder, with one area and its root.
    const desk = path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json");
    const root = "agent:main:tinker:root1";
    const areas = [{ id: "garden", name: "Garden" }];
    const book = { v: 1, on: true, areas, tabs: {}, chats: {}, roots: { garden: root } };
    const tool = path.join(path.dirname(desk), "My Tools", "openclaw-ticket.mjs");
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    fs.writeFileSync(
      desk,
      JSON.stringify({ tabs: [], choices: { "areas:book": JSON.stringify(book) } }),
    );
    fs.writeFileSync(tool, "");
    vi.stubEnv("OPENCLAW_TICKET_BIN", tool);
    try {
      const hooks: Array<(event: unknown, ctx: unknown) => { blockReason?: string } | undefined> =
        [];
      const on = (name: string, hook: (typeof hooks)[number]) => {
        if (name === "before_tool_call") {
          hooks.push(hook);
        }
      };
      // oxlint-disable-next-line typescript-eslint/no-explicit-any
      register({ on, logger: {} } as any);
      const answers = hooks.map((h) => h({ toolName: "sessions_spawn" }, { sessionKey: root }));
      const reason = answers.find((a) => a?.blockReason)?.blockReason;
      expect(reason).toContain(`\`node '${tool}' delegate "<title>"`);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(desk);
      fs.rmSync(path.dirname(tool), { recursive: true });
    }
  });

  it("puts the front-desk rule after his words in short form", () => {
    expect(ROOT_FRONT_DESK.length).toBeLessThan(500);
    expect(ROOT_FRONT_DESK).toContain(
      "on Claude Code (shell tool `Bash`) your first tool call is the hand-over, no read before it",
    );
    expect(ROOT_FRONT_DESK).toContain("on `exec`, one native read of a handoff input first");
    expect(ROOT_FRONT_DESK).toContain("On receipt, reply with the ticket and end.");
  });
});
