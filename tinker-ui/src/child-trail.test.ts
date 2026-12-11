// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  CHILD_HISTORY_FIRST_LIMIT,
  CHILD_HISTORY_TAIL_LIMIT,
  CHILD_TRAIL_AGENT_KEY,
  childRowKey,
  childTrailEntries,
  childTrailStatus,
  createChildTrailFetcher,
  mergeChildRows,
  newChildRowStore,
  type ChildRunInfo,
} from "./child-trail.js";
import { createJobTrailUi, newJobTrail, trailTid, type JobTrailDeps } from "./job-trail.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function deps(expanded: Set<string> = new Set()): JobTrailDeps {
  return {
    esc,
    md: (s) => `<p>${esc(s)}</p>`,
    toolSummary: (name, input) => `${name} ${JSON.stringify(input)}`,
    toolDetail: (name) => `<div class="detail-of">${name}</div>`,
    isExpanded: (tid) => expanded.has(tid),
    modelIcon: (m) => `<i data-icon="${m}"></i>`,
    modelLabel: (m) => (m === "claude-opus-5-5" ? "Opus 5.5" : m),
    dotColor: () => "#abc",
    clock: (ms) => `T${ms}`,
  };
}

const T = 1_800_000_000_000;
const meta = (externalId: string) => ({ importedFrom: "claude-cli", externalId });

/** A Claude Code child's history as chat.history serves it: a task, thinking, narration, a tool call. */
function history(resultLanded: boolean): unknown[] {
  return [
    { role: "user", content: "Build the parser.", timestamp: T, __openclaw: meta("u1") },
    {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "thinking", thinking: "Start from the tests.", signature: "x" }],
      timestamp: T + 1000,
      __openclaw: meta("a1"),
    },
    {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "Reading the tests first." }],
      timestamp: T + 2000,
      __openclaw: meta("a2"),
    },
    {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [
        { type: "toolcall", id: "tu1", name: "Bash", arguments: { command: "ls" } },
        ...(resultLanded
          ? [
              {
                type: "tool_result",
                tool_use_id: "tu1",
                name: "Bash",
                content: "a.ts\nb.ts",
                is_error: false,
              },
            ]
          : []),
      ],
      timestamp: T + 3000,
      __openclaw: meta("a3"),
    },
  ];
}

describe("childTrailEntries: a child's history as trail entries", () => {
  it("keeps the order: task, thinking, narration, tool call, its result", () => {
    const e = childTrailEntries(history(true));
    expect(e.map((x) => x.t)).toEqual(["prompt", "thinking", "text", "tool", "result"]);
    expect(e[0]).toMatchObject({ t: "prompt", text: "Build the parser." });
    expect(e[1]).toMatchObject({
      t: "thinking",
      text: "Start from the tests.",
      model: "claude-opus-5-5",
    });
    expect(e[3]).toMatchObject({ t: "tool", id: "tu1", name: "Bash", input: { command: "ls" } });
    expect(e[4]).toMatchObject({ t: "result", id: "tu1", content: "a.ts\nb.ts", isError: false });
  });

  // FORK 2026-12-06 (report acts, round 2)
  it("a wake's ⟦TASK⟧ line never shows raw in the trail", () => {
    const e = childTrailEntries([
      {
        role: "user",
        content: [
          { type: "text", text: "⟦AGENT:x⟧ turn finished, continue\n⟦TASK⟧ check the parser" },
        ],
      },
    ]);
    expect(e).toEqual([
      expect.objectContaining({ t: "prompt", text: "⟦AGENT:x⟧ turn finished, continue" }),
    ]);
  });

  // FORK 2026-12-06 (report open, round 3)
  it("a wake's ⟦FROM⟧ line and its session key never show in the trail", () => {
    const e = childTrailEntries([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "⟦AGENT:x⟧ turn finished, continue\n⟦FROM⟧ agent:main:tinker:abc123\n⟦TASK⟧ check the parser",
          },
        ],
      },
    ]);
    expect(e).toEqual([
      expect.objectContaining({ t: "prompt", text: "⟦AGENT:x⟧ turn finished, continue" }),
    ]);
    expect(JSON.stringify(e)).not.toContain("agent:main:tinker:abc123");
  });

  it("reads every tool-block spelling, results in rows of their own, and errors", () => {
    const e = childTrailEntries([
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Read", input: { p: 1 } }],
      },
      {
        role: "toolResult",
        toolCallId: "t1",
        content: [{ type: "text", text: "boom" }],
        isError: true,
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] },
    ]);
    expect(e).toEqual([
      expect.objectContaining({ t: "tool", id: "t1", name: "Read", input: { p: 1 } }),
      expect.objectContaining({ t: "result", id: "t1", content: "boom", isError: true }),
      expect.objectContaining({ t: "result", id: "t2", content: "ok" }),
    ]);
  });

  it("drops empty narration and rows of other roles", () => {
    const e = childTrailEntries([
      { role: "assistant", content: [{ type: "text", text: "  " }] },
      { role: "system", content: "hidden" },
      null,
    ]);
    expect(e).toEqual([]);
  });
});

describe("mergeChildRows: the rows seen so far", () => {
  it("keys a row by its transcript id, else its seq", () => {
    expect(childRowKey({ __openclaw: { externalId: "e1", seq: 4 } })).toBe("x:e1");
    expect(childRowKey({ __openclaw: { seq: 4 } })).toBe("s:4");
    expect(childRowKey({})).toBeNull();
  });

  it("replaces a row in place when its result lands, appends new rows, and reports a change", () => {
    const store = newChildRowStore();
    mergeChildRows(store, history(false), true);
    expect(mergeChildRows(store, history(false).slice(-2), false)).toBe(true);
    expect(store.changed).toBe(false);
    const next = [
      ...history(true).slice(-2),
      { role: "assistant", content: [{ type: "text", text: "Done." }], __openclaw: meta("a4") },
    ];
    expect(mergeChildRows(store, next, false)).toBe(true);
    expect(store.changed).toBe(true);
    expect(store.keys).toEqual(["x:u1", "x:a1", "x:a2", "x:a3", "x:a4"]);
    expect(childTrailEntries(store.keys.map((k) => store.rows.get(k))).map((e) => e.t)).toEqual([
      "prompt",
      "thinking",
      "text",
      "tool",
      "result",
      "text",
    ]);
  });

  it("refuses a tail that does not reach back to a known row (the caller reads it all again)", () => {
    const store = newChildRowStore();
    mergeChildRows(store, history(false), true);
    const far = [{ role: "assistant", content: "x", __openclaw: meta("z9") }];
    expect(mergeChildRows(store, far, false)).toBe(false);
  });
});

describe("createChildTrailFetcher", () => {
  const info: ChildRunInfo = {
    label: "parser",
    status: "running",
    startedAt: T,
    childSessionKey: "agent:main:subagent:c1",
  };

  it("reads the whole history first, then only the tail; unchanged reads carry no entries", async () => {
    const calls: Array<{ sessionKey: string; limit: number }> = [];
    let rows = history(false);
    const fetch = createChildTrailFetcher({
      history: async (p) => {
        calls.push(p);
        return { messages: p.limit === CHILD_HISTORY_TAIL_LIMIT ? rows.slice(-2) : rows };
      },
      childOf: () => info,
    });
    const trail = newJobTrail({ id: "sa-1", session: "agent:main:tinker:t1", source: "" });
    const first = await fetch("sa-1", "", trail);
    expect(calls[0]).toEqual({
      sessionKey: "agent:main:subagent:c1",
      limit: CHILD_HISTORY_FIRST_LIMIT,
    });
    expect(first.status).toBe("running");
    expect(first.endedAt).toBeNull();
    expect(first.agents?.[0]).toMatchObject({
      key: CHILD_TRAIL_AGENT_KEY,
      running: true,
      reset: true,
    });
    expect(first.agents?.[0].entries).toHaveLength(4);

    trail.agents.push({
      key: CHILD_TRAIL_AGENT_KEY,
      kind: "child",
      label: "",
      startedAt: T,
      running: true,
      entries: [],
      next: 0,
      openByDefault: true,
    });
    const quiet = await fetch("sa-1", "", trail);
    expect(calls[1].limit).toBe(CHILD_HISTORY_TAIL_LIMIT);
    expect(quiet.agents?.[0].entries).toBeUndefined();
    expect(quiet.agents?.[0].reset).toBeUndefined();

    rows = history(true);
    const landed = await fetch("sa-1", "", trail);
    expect(landed.agents?.[0].entries?.map((e) => e.t)).toContain("result");
  });

  it("falls back to the trail's stored session once the census dropped the child", async () => {
    const history2 = vi.fn(async () => ({ messages: history(true) }));
    const fetch = createChildTrailFetcher({ history: history2, childOf: () => undefined });
    const trail = newJobTrail({
      id: "sa-1",
      session: "agent:main:tinker:t1",
      source: "agent:main:subagent:c1",
    });
    const wire = await fetch("sa-1", "", trail);
    expect(history2).toHaveBeenCalledWith({
      sessionKey: "agent:main:subagent:c1",
      limit: CHILD_HISTORY_FIRST_LIMIT,
    });
    expect(wire.status).toBe("ended");
    expect(wire.endedAt).toBe(T + 3000); // the last row's time, not "now"
  });

  it("fails loudly when no session is known", async () => {
    const fetch = createChildTrailFetcher({ history: async () => null, childOf: () => undefined });
    await expect(fetch("sa-x", "", newJobTrail({ id: "sa-x" }))).rejects.toThrow(
      /session is not known/,
    );
  });

  it("maps the census status, and keeps an ended word once the child is gone", () => {
    const t = newJobTrail({ id: "sa-1" });
    expect(childTrailStatus({ status: "done" }, t)).toBe("done");
    expect(childTrailStatus({ status: "failed" }, t)).toBe("failed");
    expect(childTrailStatus(undefined, t)).toBe("ended");
    t.status = "failed";
    expect(childTrailStatus(undefined, t)).toBe("failed");
  });
});

describe("a child row's trail, end to end through the job-trail controller", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("opens into the child's work drawn like the feed, updates live, opens a tool row, closes", async () => {
    let rows = history(false);
    let status = "running";
    const expanded = new Set<string>();
    const repaint = vi.fn();
    const ui = createJobTrailUi({
      ...deps(expanded),
      fetchTrail: createChildTrailFetcher({
        history: async () => ({ messages: rows }),
        childOf: () => ({
          label: "parser",
          status,
          startedAt: T,
          childSessionKey: "agent:main:subagent:c1",
        }),
      }),
      repaint,
      storage: null,
    });
    expect(
      ui.toggle({
        id: "sa-1",
        label: "parser",
        session: "agent:main:tinker:t1",
        source: "agent:main:subagent:c1",
      }),
    ).toBe(true);
    await flush();
    const [trail] = ui.trailsFor((s) => s === "agent:main:tinker:t1");
    const host = document.createElement("div");
    host.innerHTML = ui.html(trail);
    expect(host.querySelector(".job-trail-head")?.textContent).toContain("parser");
    expect(host.querySelector(".job-trail-head")?.textContent).toContain("Opus 5.5");
    expect(host.querySelector(".msg-thinking")?.textContent).toContain("Start from the tests.");
    expect(host.querySelector(".msg.assistant.job-trail-text")?.textContent).toContain(
      "Reading the tests first.",
    );
    const tool = host.querySelector<HTMLElement>(".tool-row")!;
    expect(tool.querySelector(".status")?.textContent).toBe("⋯");
    expect(host.querySelector(".job-trail-live")).not.toBeNull(); // still running

    // The tool's result lands and the child ends: the next poll folds both in.
    rows = history(true);
    status = "done";
    ui.poll();
    await flush();
    expanded.add(trailTid("sa-1", CHILD_TRAIL_AGENT_KEY, "tu1"));
    host.innerHTML = ui.html(trail);
    expect(host.querySelector(".tool-row .status")?.textContent).toBe("✓");
    expect(host.querySelector(".tool-detail .code-block")?.textContent).toBe("a.ts\nb.ts");
    expect(host.querySelector(".job-trail-live")).toBeNull();
    expect(host.querySelector(".job-trail-meta")?.textContent).toContain("finished");
    // Read-only: no composer, no input of any kind.
    expect(host.querySelector("textarea, input, [contenteditable]")).toBeNull();

    expect(ui.toggle({ id: "sa-1" })).toBe(false);
    expect(ui.isOpen("sa-1")).toBe(false);
  });

  it("keeps the child's session across a reload, in its own storage key", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    const mk = () =>
      createJobTrailUi({
        ...deps(),
        fetchTrail: async () => ({}),
        repaint: () => {},
        storage,
        storageKey: "tinker.childTrails.open",
      });
    mk().toggle({ id: "sa-1", session: "agent:main:tinker:t1", source: "agent:main:subagent:c1" });
    expect(store.has("tinker.jobTrails.open")).toBe(false);
    const [restored] = mk().trailsFor(() => true);
    expect(restored).toMatchObject({ id: "sa-1", source: "agent:main:subagent:c1" });
  });
});
