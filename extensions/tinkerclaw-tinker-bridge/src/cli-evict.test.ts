// FORK 2026-11-03 (context-window-panel.md A11) — the evicted fork of a Claude Code transcript. What makes it safe
// to resume: the chain is unbroken from the CLI's compaction boundary to the newest entry, no tool_result lost its
// tool_use, every entry carries the fork's session id, the moral code's SessionStart delivery survives, and the
// original file is untouched. What makes it J1: a pointer to the record, the owner's words verbatim, exact strings.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forkEvictedTranscript, isPromptEntry } from "./cli-evict.js";
import { RESUME_MAX_TRANSCRIPT_BYTES } from "./defaults.js";
import { isTranscriptOversized } from "./transcript-path.js";

const FORK_ID = "fork-0000-0000";
const BIG = "x".repeat(8_000);

/** Three turns; the first is big (a long tool result), and carries the hook delivery. */
function transcript(): unknown[] {
  return [
    { type: "queue-operation", operation: "enqueue", content: "First ask" },
    {
      uuid: "u1",
      parentUuid: null,
      type: "user",
      sessionId: "orig",
      timestamp: "2026-11-03T10:00:00.000Z",
      cwd: "/work",
      message: {
        role: "user",
        content: "First ask: read /srv/app/conf/blue.yaml and check commit 1a2b3c4d",
      },
    },
    {
      uuid: "a1",
      parentUuid: "u1",
      type: "assistant",
      sessionId: "orig",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Reading /srv/app/conf/blue.yaml now." },
          {
            type: "tool_use",
            id: "t1",
            name: "Read",
            input: { file_path: "/srv/app/conf/blue.yaml" },
          },
        ],
      },
    },
    {
      uuid: "r1",
      parentUuid: "a1",
      type: "user",
      sessionId: "orig",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: BIG }],
      },
    },
    {
      uuid: "at1",
      parentUuid: "r1",
      type: "attachment",
      sessionId: "orig",
      attachment: {
        type: "hook_additional_context",
        hookEvent: "SessionStart",
        content: ["<moral_code>rules</moral_code>"],
      },
    },
    {
      uuid: "a2",
      parentUuid: "at1",
      type: "assistant",
      sessionId: "orig",
      timestamp: "2026-11-03T10:01:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    },
    {
      uuid: "u2",
      parentUuid: "a2",
      type: "user",
      sessionId: "orig",
      message: { role: "user", content: "Second ask" },
    },
    {
      uuid: "a3",
      parentUuid: "u2",
      type: "assistant",
      sessionId: "orig",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } }],
      },
    },
    {
      uuid: "r3",
      parentUuid: "a3",
      type: "user",
      sessionId: "orig",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t2", content: "a b" }],
      },
    },
    {
      uuid: "side",
      parentUuid: "r3",
      type: "assistant",
      isSidechain: true,
      sessionId: "orig",
      message: { content: [] },
    },
    {
      uuid: "u3",
      parentUuid: "r3",
      type: "user",
      sessionId: "orig",
      message: { role: "user", content: "Third ask" },
    },
    {
      uuid: "a4",
      parentUuid: "u3",
      type: "assistant",
      sessionId: "orig",
      cwd: "/work",
      version: "2.1.314",
      message: { role: "assistant", content: [{ type: "text", text: "Fine." }] },
    },
  ];
}

function write(entries: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-evict-"));
  const file = path.join(dir, "orig.jsonl");
  fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n{garbled\n`);
  return file;
}

type Out = Record<string, unknown> & {
  uuid: string;
  parentUuid: string | null;
  message?: { content?: unknown };
};

function readFork(file: string): Out[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Out);
}

describe("forkEvictedTranscript", () => {
  it("evicts the oldest turns into a fork the CLI can resume, and leaves the original alone", () => {
    const src = write(transcript());
    const before = fs.readFileSync(src, "utf8");
    const res = forkEvictedTranscript(src, { keepFraction: 0.5, newId: FORK_ID, recallHint: true });
    if (!res.ok) {
      throw new Error(res.reason);
    }
    expect(res).toMatchObject({ forkSessionId: FORK_ID, evictedPrompts: 1, keptPrompts: 2 });
    expect(res.forkPath).toBe(path.join(path.dirname(src), `${FORK_ID}.jsonl`));
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
    expect(res.evictedTokens).toBeGreaterThan(2_000);
    expect(fs.readFileSync(src, "utf8")).toBe(before);

    const fork = readFork(res.forkPath);
    // The CLI's own compaction layout: a parentless boundary, then the summary entry.
    expect(fork[0]).toMatchObject({
      parentUuid: null,
      type: "system",
      subtype: "compact_boundary",
    });
    expect(fork[1]).toMatchObject({
      parentUuid: fork[0].uuid,
      type: "user",
      isCompactSummary: true,
    });
    // The SessionStart delivery (moral code) survives, right after the marker; then the kept turns.
    expect(fork[2]).toMatchObject({
      type: "attachment",
      attachment: { hookEvent: "SessionStart" },
    });
    expect(fork.slice(3).map((e) => e.uuid)).toEqual(["u2", "a3", "r3", "u3", "a4"]);
    // One unbroken chain, every entry in the fork's session; no side chain, queue line or garbled line.
    for (let i = 1; i < fork.length; i++) {
      expect(fork[i].parentUuid).toBe(fork[i - 1].uuid);
    }
    expect(new Set(fork.map((e) => e.sessionId))).toEqual(new Set([FORK_ID]));
    // No tool_result without its tool_use.
    const uses = new Set<string>();
    for (const e of fork) {
      const c = e.message?.content;
      for (const b of Array.isArray(c) ? (c as Array<Record<string, unknown>>) : []) {
        if (b.type === "tool_use") {
          uses.add(b.id as string);
        }
        if (b.type === "tool_result") {
          expect(uses.has(b.tool_use_id as string)).toBe(true);
        }
      }
    }
  });

  it("writes a J1 marker: the record's path, the owner's words verbatim, exact strings", () => {
    const src = write(transcript());
    const res = forkEvictedTranscript(src, { keepFraction: 0.5, newId: FORK_ID, recallHint: true });
    if (!res.ok) {
      throw new Error(res.reason);
    }
    const marker = readFork(res.forkPath)[1].message?.content as string;
    expect(marker).toMatch(/^<context_eviction source="tinker-bridge">\n/);
    expect(marker).toContain("Turns 1 to 1 of this conversation");
    expect(marker).toContain(`\n${src}\n`);
    expect(marker).toContain("They were not summarised");
    expect(marker).toContain("- First ask: read /srv/app/conf/blue.yaml and check commit 1a2b3c4d");
    expect(marker).toContain("- /srv/app/conf/blue.yaml");
    expect(marker).toContain("- 1a2b3c4d");
    expect(marker).toContain("recall tool");
    expect(marker).not.toContain(BIG.slice(0, 50));
  });

  it("keeps only the last turn when no older cut fits the fraction", () => {
    const res = forkEvictedTranscript(write(transcript()), { keepFraction: 0, newId: FORK_ID });
    expect(res).toMatchObject({ ok: true, evictedPrompts: 2, keptPrompts: 1 });
  });

  it("declines a one-turn conversation as nothing to do, and writes nothing", () => {
    const src = write(transcript().slice(0, 6));
    const res = forkEvictedTranscript(src, { keepFraction: 0.5, newId: FORK_ID });
    expect(res).toMatchObject({ ok: false, nothingToDo: true });
    expect(fs.existsSync(path.join(path.dirname(src), `${FORK_ID}.jsonl`))).toBe(false);
  });

  it("declines a transcript that is not on disk", () => {
    expect(forkEvictedTranscript("/nonexistent/orig.jsonl", { keepFraction: 0.5 })).toMatchObject({
      ok: false,
    });
  });

  // FORK 2026-12-22 (bug id evict-throws): the gateway's handler reads an answer; what was thrown past it failed the request.
  it("declines a transcript it cannot read", () => {
    const folder = path.dirname(write(transcript()));
    expect(forkEvictedTranscript(folder, { keepFraction: 0.5 })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("EISDIR"),
    });
  });

  it("declines when the copy cannot be written, and leaves no half of it behind", () => {
    const src = write(transcript());
    const evictTo = (newId: string) => forkEvictedTranscript(src, { keepFraction: 0.5, newId });
    expect(evictTo("no/such/folder")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("ENOENT"),
    });
    fs.mkdirSync(path.join(path.dirname(src), "taken.jsonl"));
    expect(evictTo("taken")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("EISDIR"),
    });
    expect(fs.readdirSync(path.dirname(src)).toSorted()).toEqual(["orig.jsonl", "taken.jsonl"]);
  });

  // FORK 2026-12-22 (bug id evict-home-path)
  it("names a path under the home folder as it was written", () => {
    const entries = transcript() as Array<{ uuid?: string; message?: { content: unknown } }>;
    const answer = entries.find((e) => e.uuid === "a2");
    answer!.message!.content = [{ type: "text", text: "See ~/notes/plan.md, ~ops/etc/a.conf." }];
    const res = forkEvictedTranscript(write(entries), { keepFraction: 0.5, newId: FORK_ID });
    const marker = res.ok ? (readFork(res.forkPath)[1].message?.content as string) : "";
    expect(marker).toContain("- ~/notes/plan.md\n");
    expect(marker).toContain("- ~ops/etc/a.conf\n");
    expect(marker).not.toContain("- /notes/plan.md");
  });
});

// FORK 2026-12-22: worker.ts start() resumes no transcript over RESUME_MAX_TRANSCRIPT_BYTES. It starts a fresh session,
// so a fork over the limit loses every turn the eviction said it kept. The limit counts the bytes of the file as
// written: the boundary, the marker, the copied hook delivery and the new ids included.
describe("the fork stays within what the worker resumes", () => {
  const LIMIT = RESUME_MAX_TRANSCRIPT_BYTES;
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  type Turn = { ask?: string; result: string; delivery?: string };

  /** One turn per item: a prompt, a tool call, its result, an answer, and the SessionStart delivery if it has one. */
  function conversation(turns: Turn[]): string {
    const out: Array<Record<string, unknown>> = [];
    const add = (uuid: string, e: Record<string, unknown>) =>
      out.push({ parentUuid: out.at(-1)?.uuid ?? null, uuid, sessionId: "orig", ...e });
    turns.forEach((t, i) => {
      const n = i + 1;
      add(`u${n}`, { type: "user", message: { role: "user", content: t.ask ?? `Ask ${n}` } });
      if (t.delivery !== undefined) {
        const attachment = {
          type: "hook_additional_context",
          hookEvent: "SessionStart",
          content: [t.delivery],
        };
        add(`d${n}`, { type: "attachment", attachment });
      }
      const use = { type: "tool_use", id: `t${n}`, name: "Bash", input: { command: "ls" } };
      add(`a${n}`, { type: "assistant", message: { role: "assistant", content: [use] } });
      const result = { type: "tool_result", tool_use_id: `t${n}`, content: t.result };
      add(`r${n}`, { type: "user", message: { role: "user", content: [result] } });
      const text = { type: "text", text: "Done." };
      add(`e${n}`, { type: "assistant", message: { role: "assistant", content: [text] } });
    });
    const file = write(out);
    dirs.push(path.dirname(file));
    return file;
  }

  it("moves the cut to a later prompt when the turns that fit the fraction are too many bytes", () => {
    const mb3 = "x".repeat(3_000_000);
    const src = conversation([
      { result: mb3, delivery: "older rules" },
      { result: mb3, delivery: "newest rules" },
      { result: mb3 },
      { result: mb3 },
    ]);
    // Three turns fit 0.8 of the conversation, but they are 9 MB.
    const res = forkEvictedTranscript(src, { keepFraction: 0.8, newId: FORK_ID });
    if (!res.ok) {
      throw new Error(res.reason);
    }
    // The worker's own test on the file it would resume (worker.ts start()).
    expect(isTranscriptOversized(res.forkPath, LIMIT)).toBe(false);
    expect(res).toMatchObject({ evictedPrompts: 2, keptPrompts: 2 });
    const fork = readFork(res.forkPath);
    expect(fork[1].message?.content).toContain("Turns 1 to 2 of this conversation");
    // The delivery of turn 2 left with the second cut, so its copy is in the fork.
    expect(fork.slice(2).map((e) => e.uuid)).toEqual([
      "d2",
      "u3",
      "a3",
      "r3",
      "e3",
      "u4",
      "a4",
      "r4",
      "e4",
    ]);
    for (let i = 1; i < fork.length; i++) {
      expect(fork[i].parentUuid).toBe(fork[i - 1].uuid);
    }
    // The figures describe the cut that was made: half of the conversation, not a quarter.
    expect(res.evictedTokens / res.tokensBefore).toBeCloseTo(0.5, 2);
  });

  it("counts bytes, not characters", () => {
    const wide = "漢".repeat(1_500_000); // 4.5 MB in the file
    const src = conversation([
      { result: "x".repeat(1_000_000) },
      { result: wide },
      { result: wide },
    ]);
    const res = forkEvictedTranscript(src, { keepFraction: 0.9, newId: FORK_ID });
    if (!res.ok) {
      throw new Error(res.reason);
    }
    expect(isTranscriptOversized(res.forkPath, LIMIT)).toBe(false);
    expect(res).toMatchObject({ evictedPrompts: 2, keptPrompts: 1 });
  });

  it("keeps a fork of exactly the limit, and moves the cut for one byte more", () => {
    const evict = (pad: number) => {
      const src = conversation([
        // A long prompt with accents (cut with an ellipsis in the marker) and a big hook delivery: both are written
        // to the fork, and neither is in the size of the kept turns.
        { ask: "¿Qué opción? ".repeat(80), result: "x", delivery: "règle ".repeat(10_000) },
        { result: "y".repeat(pad) },
        { result: "z".repeat(1_000) },
      ]);
      const res = forkEvictedTranscript(src, { keepFraction: 1, newId: FORK_ID });
      if (!res.ok) {
        throw new Error(res.reason);
      }
      return { kept: res.keptPrompts, bytes: fs.statSync(res.forkPath).size };
    };
    // Close to the limit, so every number written in the fork has as many digits as at the limit.
    const near = LIMIT - 500_000;
    const probe = evict(near);
    expect(probe.kept).toBe(2);
    const exact = near + LIMIT - probe.bytes;
    expect(evict(exact)).toEqual({ kept: 2, bytes: LIMIT });
    expect(evict(exact + 1).kept).toBe(1);
  });

  it("says so and writes nothing when the last turn alone is too large", () => {
    const src = conversation([{ result: "x" }, { result: "x".repeat(LIMIT) }]);
    const res = forkEvictedTranscript(src, { keepFraction: 0, newId: FORK_ID });
    expect(res).toMatchObject({ ok: false, reason: expect.stringMatching(/last turn/) });
    // A refusal, not "nothing to do": the page shows the reason and does not remember it.
    expect(res).not.toHaveProperty("nothingToDo");
    expect(fs.readdirSync(path.dirname(src))).toEqual(["orig.jsonl"]);
  });
});

// FORK 2026-12-22 (bug id evict-loses-hook-context). As CLI 2.1.355 records it, before the prompt: each hook of a start has a
// `hook_success`, whose `content` is the plain text it printed, and the added context of all of them is one
// `hook_additional_context`. When a session is resumed, only a hook with something new to say is recorded.
describe("what the SessionStart hooks gave the model", () => {
  type Attachment = Record<string, unknown>;
  const context = (...content: string[]): Attachment => ({
    type: "hook_additional_context",
    hookName: "SessionStart",
    hookEvent: "SessionStart",
    content,
  });
  const ran = (source: string, content = ""): Attachment => ({
    type: "hook_success",
    hookName: `SessionStart:${source}`,
    hookEvent: "SessionStart",
    content,
  });

  /** The deliveries in the fork of a chat with one turn per item, each after what the hooks said before it. */
  function deliveriesAfterEviction(turns: Attachment[][], keep: number): unknown[] {
    const out: Array<Record<string, unknown>> = [];
    const add = (e: Record<string, unknown>) =>
      out.push({ parentUuid: out.at(-1)?.uuid ?? null, uuid: `e${out.length}`, ...e });
    for (const hooks of turns) {
      hooks.forEach((attachment) => add({ type: "attachment", attachment }));
      add({ type: "user", message: { role: "user", content: "x".repeat(1_000) } });
      add({ type: "assistant", message: { role: "assistant", content: "y".repeat(1_000) } });
    }
    const src = write(out);
    const res = forkEvictedTranscript(src, { keepFraction: keep / turns.length, newId: FORK_ID });
    const fork = res.ok ? readFork(res.forkPath) : [];
    fs.rmSync(path.dirname(src), { recursive: true });
    expect(res).toMatchObject({ ok: true, keptPrompts: keep });
    return fork.flatMap((e) => (e.type === "attachment" ? [e.attachment] : []));
  }

  it("goes on with the chat, whichever way each hook said it", () => {
    const plain = ran("startup", "Read CONTEXT.md first");
    const rules = context("rules", "more rules");
    expect(deliveriesAfterEviction([[plain, ran("startup"), rules], [], []], 1)).toEqual([
      plain,
      rules,
    ]);
  });

  it("does so when another hook has spoken at a resume since, in a turn that goes or that stays", () => {
    const start = [ran("startup"), context("rules", "state 1")];
    const resume = [ran("resume"), context("state 2")];
    expect(deliveriesAfterEviction([start, resume, []], 1)).toEqual([start[1]]);
    expect(deliveriesAfterEviction([start, [], resume], 2)).toEqual([start[1], ...resume]);
  });
});

describe("isPromptEntry", () => {
  it("is a user turn, never a tool result, a meta line or a compaction summary", () => {
    expect(isPromptEntry({ type: "user", message: { content: "hi" } })).toBe(true);
    expect(
      isPromptEntry({ type: "user", message: { content: [{ type: "text", text: "hi" }] } }),
    ).toBe(true);
    expect(
      isPromptEntry({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t" }] },
      }),
    ).toBe(false);
    expect(isPromptEntry({ type: "user", isMeta: true, message: { content: "x" } })).toBe(false);
    expect(isPromptEntry({ type: "user", isCompactSummary: true, message: { content: "x" } })).toBe(
      false,
    );
    expect(isPromptEntry({ type: "assistant", message: { content: "x" } })).toBe(false);
  });
});
