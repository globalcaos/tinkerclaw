import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUsageRegistry, type UsageRegistry } from "../fork/usage-attribution.js";
import { buildPromptKeyMarker, PROMPT_KEY_CUSTOM_TYPE } from "./prompt-key-marker.js";
import {
  __resetTranscriptReadCacheForTest,
  __setHistoryUsageRegistryForTest,
  readSessionMessagesWithCursor,
  readTranscriptFileMessages,
} from "./session-utils.fs.js";

// FORK 2026-12-23 (bug-log `chat-history-costs-whole-chat`): every open page polls the chat it shows,
// and a running turn writes a line every few seconds. The read after such a line walked the whole
// branch again and made its keyed, marked and stranded rows anew, so the import merge and the
// display projection above it started from nothing too. Here: what a read after an append looks at,
// which rows it hands back, and that they are the rows a read of the whole file gives.

type Entry = { type: string; id: string; parentId: string | null } & Record<string, unknown>;
type Row = { role?: string; timestamp?: number; __openclaw?: { id?: string; kind?: string } };

const T0 = Date.UTC(2026, 11, 23, 9, 0, 0);
const text = (value: string) => [{ type: "text", text: value }];
const HIDDEN_PROMPT = [
  "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
  "OpenClaw runtime context (internal):",
  "This context is runtime-generated, not user-authored. Keep internal details private.",
  "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
].join("\n");

let dir = "";
let pluginLookups = 0;
/** What `later` has moved the clock on by, and with it the entries written since. */
let passed = 0;

function later(ms: number): void {
  passed += ms;
  vi.setSystemTime(Date.now() + ms);
}

/** A registry that owns `memory_search`, and counts what it is asked. */
function registry(pluginId = "tinkerclaw-memory"): UsageRegistry {
  const made = createUsageRegistry({
    skillRoots: [],
    recipeRoots: [],
    pluginToolOwner: (tool) => (tool === "memory_search" ? { pluginId } : undefined),
  });
  return {
    ...made,
    pluginForTool: (tool) => {
      pluginLookups += 1;
      return made.pluginForTool(tool);
    },
  };
}

/** A transcript written entry by entry; `leaf` is the parent of the next one. */
function transcript(name: string) {
  const file = path.join(dir, `${name}.jsonl`);
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: name,
    cwd: "/tmp",
    timestamp: new Date(T0).toISOString(),
  };
  fs.writeFileSync(file, `${JSON.stringify(header)}\n`);
  let count = 0;
  const chat = {
    file,
    leaf: null as string | null,
    /** Every entry's id, in file order. */
    ids: [] as string[],
    add(entry: Record<string, unknown>): string {
      count += 1;
      const id = `e${count}`;
      const at = T0 + passed + count * 1000;
      const made: Entry = {
        ...(entry as { type: string }),
        id,
        parentId: chat.leaf,
        ...("timestamp" in entry ? {} : { timestamp: new Date(at).toISOString() }),
        ...(entry.message
          ? { message: { timestamp: at, ...(entry.message as Record<string, unknown>) } }
          : {}),
      };
      fs.appendFileSync(file, `${JSON.stringify(made)}\n`);
      chat.leaf = id;
      chat.ids.push(id);
      return id;
    },
    message: (role: string, content: unknown, rest: Record<string, unknown> = {}) =>
      chat.add({ type: "message", message: { role, content, ...rest } }),
    custom: (customType: string, data: unknown) => chat.add({ type: "custom", customType, data }),
    marker: (key: string) =>
      chat.custom(
        PROMPT_KEY_CUSTOM_TYPE,
        buildPromptKeyMarker({ idempotencyKey: key, sessionKey: "main", ts: T0 }),
      ),
    prompt(key: string, value: string): string {
      chat.marker(key);
      return chat.message("user", text(value));
    },
    say: (value: string, stopReason = "stop") =>
      chat.message("assistant", text(value), { stopReason }),
    call: (tool: string) =>
      chat.message(
        "assistant",
        [{ type: "toolCall", id: `c${count}`, name: tool, arguments: {} }],
        {
          stopReason: "toolUse",
        },
      ),
    /** A prompt sent while a turn runs, whose reply then goes on from where the turn was. */
    steer(key: string): void {
      const turnLeaf = chat.leaf;
      chat.prompt(key, `steered ${key}`);
      chat.leaf = turnLeaf;
      chat.say(`reply that passes ${key} by`);
    },
    read: () => {
      const read = readSessionMessagesWithCursor(name, path.join(dir, "sessions.json"), file);
      expect(read.epoch).toEqual(expect.any(String)); // the index served it
      return read.messages as Row[];
    },
    /** The rows of the whole file as the loader that keeps nothing reads them. */
    whole: () => readTranscriptFileMessages(file, "legacy").messages as Row[],
  };
  return chat;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "append-cost-"));
  // A compaction entry without a timestamp is stamped with the clock: hold it still.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(T0 + 86_400_000));
  pluginLookups = 0;
  passed = 0;
  __setHistoryUsageRegistryForTest(registry());
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setHistoryUsageRegistryForTest(undefined);
  __resetTranscriptReadCacheForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a transcript read again after an append", () => {
  it("walks from the last prompt on", () => {
    const chat = transcript("walk");
    for (let turn = 0; turn < 60; turn++) {
      chat.prompt(`k${turn}`, `question ${turn}`);
      for (let n = 0; n < 5; n++) {
        chat.call("some_tool");
      }
      chat.call("memory_search");
      chat.say(`answer ${turn}`);
    }
    chat.read();
    pluginLookups = 0;
    chat.call("some_tool");
    const rows = chat.read();
    // The last turn's six calls and the new one, not the chat's 361.
    expect(pluginLookups).toBeLessThan(20);
    expect(rows).toStrictEqual(chat.whole());
  });

  it("walks the whole branch again once the registry was rebuilt, and once only", () => {
    const chat = transcript("registry");
    for (let turn = 0; turn < 30; turn++) {
      chat.prompt(`k${turn}`, `question ${turn}`);
      chat.call("memory_search");
      chat.say(`answer ${turn}`);
    }
    chat.read();
    __setHistoryUsageRegistryForTest(registry("another-plugin"), {
      keepMemo: true,
      keepReads: true,
    });
    chat.say("one more line");
    expect(chat.read()).toStrictEqual(chat.whole());
    expect(JSON.stringify(chat.read())).not.toContain("tinkerclaw-memory");
    pluginLookups = 0;
    chat.say("and one more");
    chat.read();
    expect(pluginLookups).toBeLessThan(5);
  });

  it("hands back the same row for every row that did not change", () => {
    const chat = transcript("identity");
    chat.prompt("k1", "a prompt with its key");
    chat.call("memory_search");
    chat.say("answer");
    chat.marker("k2-died-before-its-row");
    chat.prompt("k3", "a prompt that also names the one before it");
    chat.steer("k4");
    chat.add({ type: "compaction", summary: "so far", firstKeptEntryId: "e1", tokensBefore: 900 });
    chat.custom("openclaw.restart-notice", { backAt: T0, how: "continued" });
    chat.custom("openclaw:prompt-error", { runId: "r", error: "no such model", timestamp: T0 });
    chat.prompt("k5", "after the failure");
    chat.call("memory_search");
    const before = chat.read();
    expect(before.map((row) => row.__openclaw?.kind ?? row.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "user",
      "user",
      "assistant",
      "compaction",
      "restart-notice",
      "prompt-error",
      "user",
      "assistant",
    ]);
    chat.say("the answer that arrives");
    const after = chat.read();
    expect(after).toHaveLength(before.length + 1);
    expect(before.map((row, i) => row === after[i])).toEqual(before.map(() => true));
  });

  it("asks each row's time about once, however many prompts were steered past", () => {
    const chat = transcript("steered");
    for (let turn = 0; turn < 100; turn++) {
      chat.prompt(`k${turn}`, `question ${turn}`);
      chat.message("assistant", text(`answer ${turn}`), {
        timestamp: new Date(T0 + turn * 1000).toISOString(),
      });
      chat.steer(`s${turn}`);
    }
    chat.read();
    chat.say("one more");
    const parse = vi.spyOn(Date, "parse");
    const rows = chat.read();
    const parsed = parse.mock.calls.length;
    parse.mockRestore();
    expect(rows.filter((row) => JSON.stringify(row).includes('"stranded":true'))).toHaveLength(100);
    expect(parsed).toBeLessThan(chat.ids.length * 2);
    expect(rows).toStrictEqual(chat.whole());
  });
});

/** A Workflow's folder: its agents write there, under `CLAUDE_CONFIG_DIR`, as Claude Code does. */
function workflow(name: string) {
  const claude = path.join(dir, "claude");
  vi.stubEnv("CLAUDE_CONFIG_DIR", claude);
  const folder = path.join(claude, "projects", "-w", "s", "subagents", "workflows", name);
  fs.mkdirSync(folder, { recursive: true });
  return {
    folder,
    /** What the bridge keeps of the call that launched it. */
    result: { phase: "result", toolCallId: name, result: `Launched.\nTranscript dir: ${folder}` },
    /** An agent calls `tool`, at the time the test's clock shows. */
    uses(tool: string): void {
      const file = path.join(folder, "agent-a1.jsonl");
      const content = [{ type: "tool_use", id: "c1", name: tool, input: {} }];
      const line = { type: "assistant", message: { role: "assistant", content } };
      fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
      fs.utimesSync(file, Date.now() / 1000, Date.now() / 1000);
    },
  };
}

describe("what a turn before the last prompt can still change", () => {
  it("asks the agents a turn launched again until they are done", () => {
    vi.setSystemTime(T0 + 60_000);
    const chat = transcript("agents");
    const flow = workflow("wf_1");
    chat.prompt("k1", "fan it out");
    chat.custom("tinker-bridge-tool", flow.result);
    chat.prompt("k2", "and meanwhile?");
    chat.say("this");
    const marks = () => (chat.read()[0].__openclaw as { usage?: unknown }).usage;
    expect(marks()).toBeUndefined();
    flow.uses("some_tool");
    chat.say("that");
    expect(marks()).toBeUndefined();
    flow.uses("memory_search");
    chat.say("and so on");
    expect(marks()).toEqual([{ kind: "plugin", name: "tinkerclaw-memory", via: "subagent" }]);
    expect(chat.read()).toStrictEqual(chat.whole());
    // Quiet for a while: one more look, and then no read asks that folder again.
    later(11 * 60_000);
    chat.say("later");
    chat.read();
    const look = vi.spyOn(fs, "readdirSync");
    chat.say("later still");
    const rows = chat.read();
    expect(look.mock.calls.filter(([asked]) => asked === flow.folder)).toEqual([]);
    look.mockRestore();
    expect(rows).toStrictEqual(chat.whole());
  });

  it("says at every read how long a passing failure still has to wait", () => {
    const chat = transcript("countdown");
    const reset = Date.now() + 3_600_000;
    chat.prompt("k1", "a question");
    chat.custom("openclaw:prompt-error", {
      runId: "r",
      error: `429 rate_limit_error: limit reached, resets ${new Date(reset).toISOString()}`,
      timestamp: T0,
    });
    chat.prompt("k2", "asked again");
    const left = () => {
      const row = chat.read().find((r) => r.__openclaw?.kind === "prompt-error");
      expect(row).toMatchObject({ outcome: { kind: "rate_limit", recoverable: true } });
      return (row as { outcome: { retryAfter?: number } }).outcome.retryAfter;
    };
    expect(left()).toBe(3600);
    vi.setSystemTime(reset - 600_000);
    chat.say("not yet");
    expect(left()).toBe(600);
    expect(chat.read()).toStrictEqual(chat.whole());
    vi.setSystemTime(reset + 1000);
    chat.say("now");
    expect(left()).toBeUndefined();
    expect(chat.read()).toStrictEqual(chat.whole());
  });
});

describe("a transcript that grows in every way it can", () => {
  /** A small generator of its own, so that a failing seed fails again. */
  function random(seed: number): (below: number) => number {
    let state = seed * 2_654_435_761;
    return (below) => {
      state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) | 0;
      return ((state ^ (state >>> 13)) >>> 0) % below;
    };
  }

  it.each(Array.from({ length: 24 }, (_, seed) => seed + 1))(
    "gives the rows of the whole file after every append (seed %i)",
    (seed) => {
      const next = random(seed);
      const chat = transcript(`grow-${seed}`);
      let key = 0;
      const grow: Array<() => void> = [
        () => chat.prompt(`k${key++}`, `question ${key}`),
        () => chat.prompt(`k${key++}`, `question ${key}`),
        () => chat.message("user", `no key ${key}`),
        () => chat.message("user", HIDDEN_PROMPT),
        () => chat.marker(`died${key++}`),
        () => chat.say("an answer"),
        () => chat.say("an answer in part", "aborted"),
        () => chat.say("", "error"),
        () => chat.call("memory_search"),
        () => chat.call("some_tool"),
        () => chat.message("toolResult", text("ok"), { toolCallId: "c1", toolName: "x" }),
        () =>
          chat.custom("tinker-bridge-tool", {
            phase: "start",
            toolCallId: `b${key++}`,
            name: "memory_search",
            args: {},
          }),
        () =>
          chat.custom("openclaw:prompt-error", {
            runId: "r",
            error: ["no such model", "This operation was aborted", "429 try again in 9 s"][next(3)],
          }),
        () => chat.custom("openclaw.restart-notice", { backAt: T0, how: "continued" }),
        () => chat.add({ type: "compaction", summary: next(2) ? "so far" : "", tokensBefore: 9 }),
        () => chat.steer(`s${key++}`),
        () => chat.steer(`s${key++}`),
        // The chat goes back to an earlier row and on from there.
        () => {
          chat.leaf = chat.ids[next(chat.ids.length)] ?? null;
          chat.say("another answer");
        },
        // The registry is rebuilt, and the next line makes the read ask it.
        () => {
          __setHistoryUsageRegistryForTest(registry(`plugin-${next(3)}`), {
            keepMemo: true,
            keepReads: true,
          });
          chat.say("after the rebuild");
        },
      ];
      if (seed % 4 === 0) {
        // Workflows, whose agents go on while the chat does, and are done after a while.
        vi.setSystemTime(T0 + 300_000);
        let made = 0;
        const launch = () => workflow(`wf_${made++}`);
        let flows = [launch()];
        grow.push(
          () => chat.custom("tinker-bridge-tool", (flows.at(-1) ?? flows[0]).result),
          () => chat.custom("tinker-bridge-tool", (flows.at(-1) ?? flows[0]).result),
          () => {
            flows[next(flows.length)].uses(next(2) ? "memory_search" : "some_tool");
            chat.say("while they work");
          },
          () => void flows.push(launch()),
          () => {
            later(11 * 60_000);
            flows = [launch()];
            chat.say("some time later");
          },
        );
      } else {
        // Without a time it is stamped with the clock, which stands still here.
        grow.push(() => chat.add({ type: "compaction", timestamp: undefined, tokensBefore: 9 }));
      }
      chat.prompt("k-first", "hello");
      let before = new Map<string, { row: Row; json: string }>();
      for (let step = 0; step < 40; step++) {
        for (let n = next(3); n >= 0; n--) {
          grow[next(grow.length)]();
        }
        const rows = chat.read();
        expect(rows, `step ${step}`).toStrictEqual(chat.whole());
        // And a row that is what it was is the row it was.
        const now = new Map<string, { row: Row; json: string }>();
        for (const row of rows) {
          const id = row.__openclaw?.id ?? "";
          const json = JSON.stringify(row);
          const held = before.get(id);
          if (held?.json === json) {
            expect(row, `step ${step}: ${json}`).toBe(held.row);
          }
          now.set(id, { row, json });
        }
        before = now;
      }
    },
  );
});
