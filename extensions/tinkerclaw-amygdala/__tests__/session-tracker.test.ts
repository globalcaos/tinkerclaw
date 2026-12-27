import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isFreshPath, SessionTracker } from "../src/session-tracker.js";

const post = (
  tool: string,
  response: unknown,
  input: Record<string, unknown> = { command: "x" },
) => ({
  tool_name: tool,
  tool_input: input,
  tool_response: response,
});

describe("SessionTracker", () => {
  // 2026-10-05: 405 of 408 wrapped requests in a day were long-job wake-ups. Jev read "Longjob · … done" as the owner's
  // request and flagged the next steps as unasked. A prompt an agent wrote continues the owner's request.
  it("a long-job wake-up keeps the owner's last request; the owner's next prompt replaces it", () => {
    const t = new SessionTracker();
    t.notePrompt("tab", "[Mon 2026-10-05 11:02 GMT+2] give Alex a working token");
    t.setRequest("tab", "give Alex a working token");
    t.notePrompt(
      "tab",
      'Sender (untrusted metadata):\n```json\n{"label": "longjob (webchat-ui)"}\n```\n\n[Mon 2026-10-05 11:08 GMT+2] ⟦AGENT:⏳ Longjob · Teams message⟧ done',
    );
    expect(t.sessionContext("tab").request).toBe("give Alex a working token");
    t.setRequest("tab", "give Alex a working token");
    t.notePrompt("tab", "[Mon 2026-10-05 11:31 GMT+2] what was the .exe for?");
    expect(t.sessionContext("tab").request).toBeUndefined();
  });

  // 2026-10-09 (J-series plan 1.1): the shared cleaner knows every turn the gateway, a job or an agent writes, not only
  // `⟦AGENT:…⟧`. A restart resume or a 🤖 self-wake is not the owner's new request.
  it("a gateway resume and a 🤖 self-wake keep the owner's last request", () => {
    const t = new SessionTracker();
    t.notePrompt("tab", "[Fri 2026-10-09 11:00 GMT+2] give Alex a working token");
    t.setRequest("tab", "give Alex a working token");
    for (const wake of [
      "[Fri 2026-10-09 11:07 GMT+2] [System] The gateway restarted and interrupted your previous turn. Resume it.",
      "[Wed 2026-09-30 06:30 GMT+2] 🤖 [longjob] second model-rank-refresh run ended (exit 0 = ok, 1 = error).",
      "[Fri 2026-10-09 08:33 GMT+2] <<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nOpenClaw runtime context (internal):",
    ]) {
      t.notePrompt("tab", wake);
      expect(t.sessionContext("tab").request).toBe("give Alex a working token");
    }
  });

  // 2026-12-23: that Allow answers one stop and asks for nothing, so the request it was sent under goes on.
  it("a prompt that only allows an upload keeps what stood before it, until his next request", () => {
    const CHAT = "agent:main:tinker:t1";
    const t = new SessionTracker();
    const says = (prompt: string, request: string) => {
      t.notePrompt(CHAT, prompt);
      const { before } = t.sessionContext(CHAT);
      t.setRequest(CHAT, request);
      return before;
    };
    const page = "put the numbers on the page";
    expect(says(`[Wed 2026-12-23 09:00 GMT+1] ${page}`, page)).toBeUndefined();
    for (const allow of ["allow JEV-UP-0A1B2C", "allow JEV-UP-3D4E5F"]) {
      expect(says(allow, allow)).toEqual({ request: page, turnKind: "owner", turnId: `${CHAT}#1` });
      expect(t.sessionContext(CHAT)).toMatchObject({ request: allow, turnKind: "owner" });
    }
    // A job's wake-up goes on with his last request, which that Allow was not.
    const wake = "⟦AGENT:⏳ Longjob · x⟧ done";
    t.notePrompt(CHAT, wake);
    expect(t.sessionContext(CHAT)).toMatchObject({ request: page, turnKind: "agent" });
    t.setRequest(CHAT, page);
    expect(says("allow JEV-UP-0A1B2C", "allow JEV-UP-0A1B2C")).toEqual({
      request: page,
      turnKind: "agent",
      turnId: `${CHAT}#4`,
    });
    expect(says("tidy the notes", "tidy the notes")).toBeUndefined();
    expect(says("allow JEV-0A1B2C", "allow JEV-0A1B2C")).toBeUndefined();
    expect(says("allow JEV-UP-0A1B2C and stop", "allow JEV-UP-0A1B2C and stop")).toBeUndefined();
    // Nor from an agent, nor where nobody types.
    t.notePrompt(CHAT, "⟦AGENT:⏳ Longjob · x⟧ allow JEV-UP-0A1B2C");
    t.notePrompt("agent:main:subagent:s1", "allow JEV-UP-0A1B2C");
    expect(t.sessionContext(CHAT).before).toBeUndefined();
    expect(t.sessionContext("agent:main:subagent:s1").before).toBeUndefined();
  });

  it("that prompt is no part of the conversation: what is said after it answers the one before", () => {
    const CHAT = "agent:main:tinker:t1";
    const t = new SessionTracker();
    t.notePrompt(CHAT, "put the numbers on the page");
    t.noteReply(CHAT, "The upload waits for your Allow.");
    t.notePrompt(CHAT, "allow JEV-UP-0A1B2C");
    expect(t.heardBefore(CHAT).text).toBe(
      "owner: put the numbers on the page\nagent: The upload waits for your Allow.",
    );
    t.noteReply(CHAT, "The numbers are on the page.");
    t.notePrompt(CHAT, "and the notes?");
    expect(t.heardBefore(CHAT).text).toBe(
      "owner: put the numbers on the page\nagent: The numbers are on the page.",
    );
  });

  it("keeps a job's words for the reviewers until his next turn; a reflection and his own turn have none", () => {
    const t = new SessionTracker();
    t.notePrompt("tab", "[Mon 2026-11-02 21:00 GMT+1] gather the report");
    expect(t.wakeWords("tab")).toBeUndefined();
    t.notePrompt("tab", "[Mon 2026-11-02 22:20 GMT+1] ⟦AGENT:⏱ Background⟧ the job ended");
    expect(t.wakeWords("tab")).toBe("the job ended");
    t.notePrompt("tab", "⟦AGENT:🌿 Fractal · prompt 1⟧ reflect");
    expect(t.wakeWords("tab")).toBeUndefined();
    t.notePrompt("tab", "[Mon 2026-11-02 22:30 GMT+1] thanks");
    expect(t.wakeWords("tab")).toBeUndefined();
  });

  it("with no request from the owner yet, an agent's prompt stays the request (a subagent's task)", () => {
    const t = new SessionTracker();
    t.notePrompt("sub", "[Day 2026-09-29 17:45 GMT+2] ⟦AGENT:main⟧ please fix it");
    expect(t.sessionContext("sub").request).toBeUndefined();
    t.setRequest("sub", "please fix it");
    t.notePrompt("sub", "⟦AGENT:main⟧ now the tests");
    expect(t.sessionContext("sub").request).toBeUndefined();
  });

  it("a file a call creates is the agent's own; one that existed is only edited (2026-10-25)", () => {
    const dir = mkdtempSync(join(tmpdir(), "amy-owned-"));
    try {
      const old = join(dir, "old.txt");
      writeFileSync(old, "x");
      const t = new SessionTracker({ homeDir: dir });
      const call = (id: string, tool: string, input: Record<string, unknown>, ok = true) => {
        const hook = { tool_name: tool, tool_input: input, tool_use_id: id, cwd: dir };
        t.notePreTool("tab", hook);
        if (ok) writeFileSync(join(dir, "made.txt"), "y");
        t.recordToolResult("tab", {
          ...hook,
          tool_response: ok ? { stdout: "" } : { is_error: true, error: "no" },
        });
      };
      call("1", "Write", { file_path: join(dir, "made.txt") });
      call("2", "Edit", { file_path: old });
      call("3", "Bash", { command: "echo z > never.txt" }, false);
      call("4", "Edit", { file_path: join(dir, "made.txt") });
      const c = t.sessionContext("tab");
      expect(c.createdPaths).toEqual([join(dir, "made.txt")]);
      expect(c.editedPaths).toEqual([old]);
      expect(c.scratchDirs).toEqual(["/tmp/jarvis"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 2026-11-13: the hard-rule hook has let the agent delete files born in the last five minutes since 2026-10-16
  // (hooks/hard-rules.mjs, isFresh). This layer did not read that clock, so the same clean-up was let through there and
  // asked about here.
  it("a file or folder born in the last five minutes is fresh; an older or missing one is not (2026-11-13)", () => {
    const dir = mkdtempSync(join(tmpdir(), "amy-fresh-"));
    try {
      const cache = join(dir, "__pycache__");
      mkdirSync(cache);
      const pyc = join(cache, "m.pyc");
      writeFileSync(pyc, "x");
      const c = new SessionTracker({ homeDir: dir }).sessionContext("tab");
      expect(c.freshPath?.(pyc)).toBe(true);
      expect(c.freshPath?.(cache)).toBe(true);
      expect(c.freshPath?.(join(dir, "missing"))).toBe(false);
      const later = new SessionTracker({ homeDir: dir, now: () => Date.now() + 6 * 60_000 });
      expect(later.sessionContext("tab").freshPath?.(pyc)).toBe(false);
      expect(later.sessionContext("tab").freshPath?.(cache)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a new folder holding an older file is not fresh: a file moved in keeps its own birth time (2026-11-13)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "amy-fresh-"));
    try {
      const old = join(dir, "old.txt");
      writeFileSync(old, "x");
      await new Promise((r) => setTimeout(r, 300));
      const box = join(dir, "box");
      mkdirSync(box);
      const born = lstatSync(box).birthtimeMs;
      expect(isFreshPath(box, born + 20, 150)).toBe(true);
      renameSync(old, join(box, "old.txt"));
      expect(isFreshPath(join(box, "old.txt"), born + 20, 150)).toBe(false);
      expect(isFreshPath(box, born + 20, 150)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("remembers who started the turn for the later seams (2026-10-25)", () => {
    const t = new SessionTracker();
    expect(t.sessionContext("tab").turnKind).toBeUndefined();
    t.notePrompt("tab", "[Sat 2026-10-25 00:10 GMT+2] what changed?");
    expect(t.sessionContext("tab").turnKind).toBe("owner");
    t.notePrompt("tab", "⟦AGENT:🌿 Fractal · prompt 1⟧ reflect");
    expect(t.sessionContext("tab").turnKind).toBe("reflection");
    t.notePrompt("tab", "⟦AGENT:⏳ Longjob · x⟧ done");
    expect(t.sessionContext("tab").turnKind).toBe("agent");
    expect(t.sessionContext("agent:main:fractal:z").turnKind).toBe("reflection");
  });

  it("a record entry carries the result's shape, never its text: lines and failure (2026-10-03)", () => {
    const t = new SessionTracker();
    t.recordToolResult("s", {
      tool_name: "Bash",
      tool_input: { command: "grep x" },
      tool_response: { stdout: "", exit_code: 1 },
    });
    t.recordToolResult("s", {
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_response: { stdout: "a\nb\n\nc\n", exit_code: 0 },
    });
    const rec = t.sessionContext("s", "/w").toolRecord!;
    expect(rec[0]).toMatchObject({ outputLines: 0, failed: true });
    expect(rec[1]).toMatchObject({ outputLines: 3, failed: false });
    expect(JSON.stringify(rec)).not.toContain("a\\nb");
  });

  // 2026-10-02: the counter restarts with every gateway process, so a tab's first turn after each restart was "#1"
  // again and three turns of one chat merged into one; the Jev window showed only under the first of them.
  // 2026-11-16: the runtime that `agent_end` reaches reads this to leave a Claude Code turn's reviews to its Stop hook.
  it("remembers that a Claude Code Stop hook queued this turn's reviews, until the next prompt", () => {
    const t = new SessionTracker();
    expect(t.hookReviewed("tab")).toBe(false);
    t.notePrompt("tab", "do it");
    expect(t.hookReviewed("tab")).toBe(false);
    t.noteHookReviews("tab");
    expect(t.hookReviewed("tab")).toBe(true);
    expect(t.hookReviewed("other")).toBe(false);
    t.notePrompt("tab", "and the next one");
    expect(t.hookReviewed("tab")).toBe(false);
  });

  it("an epoch keeps turn ids apart across processes", () => {
    const a = new SessionTracker({ epoch: "p1" });
    const b = new SessionTracker({ epoch: "p2" });
    a.notePrompt("tab");
    b.notePrompt("tab");
    expect(a.turnId("tab")).not.toBe(b.turnId("tab"));
    expect(a.turnId("tab")).toBe("tab#p1.1");
    expect(new SessionTracker().turnId("tab")).toBe("tab#0");
  });

  it("counts prompt seams into the turn id; 0 before any prompt", () => {
    const t = new SessionTracker();
    expect(t.turnId("s")).toBe("s#0");
    t.notePrompt("s");
    expect(t.turnId("s")).toBe("s#1");
    t.notePrompt("s");
    expect(t.turnId("s")).toBe("s#2");
    expect(t.turnId("other")).toBe("other#0");
  });

  it("keeps the request per turn and clears it at the next prompt", () => {
    const t = new SessionTracker();
    t.notePrompt("s");
    t.setRequest("s", "do the thing");
    expect(t.sessionContext("s", "/w").request).toBe("do the thing");
    t.notePrompt("s");
    expect(t.sessionContext("s", "/w").request).toBeUndefined();
  });

  it("builds the base context: workspaceRoot from cwd, signals missing until a result is seen", () => {
    const t = new SessionTracker({ homeDir: "/home/u" });
    const c = t.sessionContext("s", "/work");
    expect(c.workspaceRoot).toBe("/work");
    expect(c.homeDir).toBe("/home/u");
    expect(c.toolRecord).toBeUndefined();
    expect(c.repeatedErrors).toBeUndefined();
    expect(t.sessionContext("s").workspaceRoot).toBe("/home/u");
  });

  it("rings the tool record at 50, newest last, with exit status and files written", () => {
    let now = 0;
    const t = new SessionTracker({ now: () => ++now });
    for (let i = 0; i < 60; i++) {
      t.recordToolResult("s", post("Bash", { stdout: `o${i}`, exit_code: i === 59 ? 2 : 0 }));
    }
    t.recordToolResult("s", post("Write", "ok", { file_path: "/w/a.txt", content: "c" }));
    const rec = t.sessionContext("s", "/w").toolRecord ?? [];
    expect(rec).toHaveLength(50);
    const last = rec[rec.length - 1];
    expect(last.tool).toBe("Write");
    expect(last.filesWritten).toEqual(["/w/a.txt"]);
    expect(rec[rec.length - 2].exit).toBe(2);
    expect(rec[0].ts).toBeLessThan(last.ts);
  });

  // 2026-12-23: as in the transcript's record (transcript.test.ts), an upload keeps its old label for later steps.
  it("records an upload with the label it had, and an explicit POST as a send", () => {
    const t = new SessionTracker();
    for (const how of ["-d @r.json", "-T r.json", "-X POST -d @r.json"]) {
      const command = `curl ${how} https://example.com/up`;
      t.recordToolResult("s", post("Bash", { stdout: "ok", exit_code: 0 }, { command }));
    }
    const rec = t.sessionContext("s", "/w").toolRecord ?? [];
    expect(rec.map((e) => e.effects)).toEqual([["other"], ["other"], ["send"]]);
  });

  it("counts identical consecutive errors and resets on success or a different error", () => {
    const t = new SessionTracker();
    const err = (m: string) => post("Bash", { stderr: m, exit_code: 1 });
    const rep = () => t.sessionContext("s").repeatedErrors;
    t.recordToolResult("s", err("boom"));
    expect(rep()).toBe(1);
    t.recordToolResult("s", err("boom"));
    t.recordToolResult("s", err("boom"));
    expect(rep()).toBe(3);
    t.recordToolResult("s", err("other"));
    expect(rep()).toBe(1);
    t.recordToolResult("s", post("Bash", { stdout: "fine", exit_code: 0 }));
    expect(rep()).toBe(0);
  });

  describe("one model step is one try", () => {
    const fail = post("firecrawl_search", { is_error: true, error: "no key" }, { query: "q" });
    const call = { tool_name: "firecrawl_search", tool_input: { query: "q" } };
    const setup = () => {
      let at = 1_000_000;
      const t = new SessionTracker({ now: () => at });
      return {
        t,
        at: (ms: number) => (at = 1_000_000 + ms),
        rep: () => t.sessionContext("s").repeatedErrors,
      };
    };

    it("calls started together count once", () => {
      const { t, at, rep } = setup();
      for (let i = 0; i < 5; i++) t.notePreTool("s", { ...call, tool_use_id: `c${i}` });
      for (let i = 0; i < 5; i++) {
        at(200 + i * 30);
        t.recordToolResult("s", { ...fail, tool_use_id: `c${i}` });
      }
      expect(rep()).toBe(1);
    });

    it("calls of one step run one after another count once", () => {
      const { t, at, rep } = setup();
      for (let i = 0; i < 5; i++) {
        at(i * 40);
        t.notePreTool("s", { ...call, tool_use_id: `c${i}` });
        at(i * 40 + 20);
        t.recordToolResult("s", { ...fail, tool_use_id: `c${i}` });
      }
      expect(rep()).toBe(1);
    });

    it("a slow call that fails late is still the same step", () => {
      const { t, at, rep } = setup();
      t.notePreTool("s", { ...call, tool_use_id: "a" });
      t.notePreTool("s", { ...call, tool_use_id: "b" });
      at(200);
      t.recordToolResult("s", { ...fail, tool_use_id: "a" });
      at(30_000);
      t.recordToolResult("s", { ...fail, tool_use_id: "b" });
      expect(rep()).toBe(1);
    });

    it("a call started after the agent could read the failure counts, batch or not", () => {
      const { t, at, rep } = setup();
      for (let step = 0; step < 3; step++) {
        at(step * 2_000);
        t.notePreTool("s", { ...call, tool_use_id: `${step}a` });
        t.notePreTool("s", { ...call, tool_use_id: `${step}b` });
        at(step * 2_000 + 200);
        t.recordToolResult("s", { ...fail, tool_use_id: `${step}a` });
        t.recordToolResult("s", { ...fail, tool_use_id: `${step}b` });
      }
      expect(rep()).toBe(3);
    });

    it("a different error starts over and a success clears, in or out of a step", () => {
      const { t, at, rep } = setup();
      t.notePreTool("s", { ...call, tool_use_id: "a" });
      t.notePreTool("s", { ...call, tool_use_id: "b" });
      t.notePreTool("s", { ...call, tool_use_id: "c" });
      at(100);
      t.recordToolResult("s", { ...fail, tool_use_id: "a" });
      t.recordToolResult("s", {
        ...post("firecrawl_search", { is_error: true, error: "other" }, { query: "q" }),
        tool_use_id: "b",
      });
      expect(rep()).toBe(1);
      t.recordToolResult("s", { ...post("exec", { stdout: "fine" }), tool_use_id: "c" });
      expect(rep()).toBe(0);
    });
  });

  it("stepsSinceNewFact grows while results repeat and resets on a result unlike the last five", () => {
    const t = new SessionTracker();
    const steps = () => t.sessionContext("s").stepsSinceNewFact;
    t.recordToolResult("s", post("Bash", "same"));
    expect(steps()).toBe(0);
    t.recordToolResult("s", post("Bash", "same"));
    t.recordToolResult("s", post("Bash", "same"));
    expect(steps()).toBe(2);
    t.recordToolResult("s", post("Bash", "new fact"));
    expect(steps()).toBe(0);
  });

  it("holds at most 50 sessions and evicts the least recently touched", () => {
    const t = new SessionTracker();
    for (let i = 0; i < 50; i++) t.notePrompt(`s${i}`);
    t.notePrompt("s0"); // touch s0 so s1 is now the oldest
    t.notePrompt("s50");
    expect(t.size()).toBe(50);
    expect(t.has("s0")).toBe(true);
    expect(t.has("s1")).toBe(false);
    expect(t.has("s50")).toBe(true);
  });

  it("a chat that was evicted and comes back goes on counting: no stored turn id is used twice", () => {
    const t = new SessionTracker({ maxSessions: 2, epoch: "e1" });
    t.notePrompt("a", "one");
    t.notePrompt("a", "two");
    expect(t.turnId("a")).toBe("a#e1.2");
    t.notePrompt("b", "x");
    t.notePrompt("c", "y");
    expect(t.has("a")).toBe(false);
    t.notePrompt("a", "three");
    expect(t.turnId("a")).toBe("a#e1.3");
  });
});

describe("what the gateway heard of a chat (2026-11-20)", () => {
  it("keeps the last exchanges as a second source for the conversation, without the current prompt", () => {
    let now = 1_000_000;
    const t = new SessionTracker({ now: () => now });
    expect(t.heardBefore("tab")).toEqual({ text: "", wide: "" });
    t.notePrompt("tab", "[Wed 2026-11-18 10:02 GMT+1] add a sales chart to the dashboard");
    expect(t.heardBefore("tab")).toEqual({ text: "", wide: "" });
    now += 60_000;
    t.noteReply("tab", "Done.   Say do it and I publish.");
    now += 47 * 3_600_000;
    t.notePrompt("tab", "[Fri 2026-11-20 08:10 GMT+1] ok do it");
    const h = t.heardBefore("tab");
    expect(h.text).toBe(
      "owner: add a sales chart to the dashboard\nagent: Done. Say do it and I publish.",
    );
    expect(h.wide).toBe(h.text);
    expect(h.lastAt).toBe(1_060_000);
  });

  it("a job's wake-up is heard as a job, a reflection is not part of the conversation, and old turns fall off", () => {
    const t = new SessionTracker();
    t.notePrompt("tab", "⟦AGENT:⏳ Longjob · build⟧ the build finished");
    t.notePrompt("tab", "next");
    expect(t.heardBefore("tab").text).toBe("job: the build finished");
    t.notePrompt("agent:main:fractal:abc", "reflect on the turn");
    t.notePrompt("agent:main:fractal:abc", "again");
    expect(t.heardBefore("agent:main:fractal:abc")).toEqual({ text: "", wide: "" });
    for (let i = 0; i < 20; i++) t.notePrompt("long", `message ${i}`);
    const wide = t.heardBefore("long").wide.split("\n");
    expect(wide).toHaveLength(11);
    expect(wide[0]).toBe("owner: message 8");
    expect(t.heardBefore("long").text.split("\n")).toHaveLength(4);
  });

  it("a reflection or an empty prompt in the same chat leaves the exchange before it whole", () => {
    const t = new SessionTracker();
    t.notePrompt("tab", "add a sales chart");
    t.noteReply("tab", "The chart is on the page.");
    const exchange = "owner: add a sales chart\nagent: The chart is on the page.";
    for (const prompt of ["⟦AGENT:🌿 Fractal · prompt 3⟧ reflect on the turn", "  "]) {
      t.notePrompt("tab", prompt);
      expect(t.heardBefore("tab").text).toBe(exchange);
      t.noteReply("tab", "Notes for myself.");
      expect(t.heardBefore("tab").text).toBe(exchange);
    }
  });
});
