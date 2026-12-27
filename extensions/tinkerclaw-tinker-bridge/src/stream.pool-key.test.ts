import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionWorkerPool } from "./worker-pool.js";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-12-22 (bug id pool-key-32-bit): the key a conversation's worker and its saved CLI session are filed under.
// It was a 32-bit hash. Two conversations with one stable prompt met on the same key whenever their ids collided, and
// the second one's prompt then went into the first one's `claude`, or resumed its transcript after a restart. Driven
// through the real stream fn, the real pool and the real session map; only the `claude` process is a fake.
const harness = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock("./worker-pool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-pool.js")>()),
  getPool: () => harness.pool,
}));

import { clearRunWorkerIndex } from "./fork-parent.js";
import {
  clearSessionMap,
  getSessionMapPath,
  rebindResumeSessionId,
  setResumeSessionId,
} from "./session-map.js";
import { createClaudeCodeStreamFn } from "./stream.js";
import { buildUnpromptedWakeMessage, unpromptedTurnLostText } from "./unprompted-turn.js";

/** Conversation ids that share a 32-bit djb2 hash behind any common prefix. */
const COLLIDING = [
  ["be4e95d0-5f55-4c99-ac28-439bd797438f", "84917f99-9213-4f89-b18a-38c24add1b1d"],
  ["2141f8f5-85e7-45d0-89ed-8eef39c96f82", "4cc71fdd-95d2-4f98-898f-9e1771f6248a"],
  ["8f0e7ac6-4a85-474d-bfef-d11bfc5eec5d", "e275550d-524e-4d87-b235-347803f5ba85"],
] as const;
const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };

type Listener = (evt: { type: string; line: unknown }) => void;

/** A `claude` that answers every prompt and, like the real one, saves its session id at the init line. */
class FakeClaude {
  readonly sessionKey: string;
  readonly openclawSessionKey?: string;
  readonly openclawSessionId?: string;
  sessionId: string | null = null;
  readonly sent: string[] = [];
  /** A turn it started on its own, kept until its run comes (unprompted-turn.ts). */
  kept: { id: string; answer: string } | null = null;
  private alive = true;
  private readonly listeners = new Set<Listener>();
  constructor(
    readonly params: WorkerSpawnParams,
    private readonly cliSession: string,
  ) {
    this.sessionKey = params.sessionKey;
    this.openclawSessionKey = params.openclawSessionKey;
    this.openclawSessionId = params.openclawSessionId;
  }
  isAlive() {
    return this.alive;
  }
  isBusy() {
    return this.kept !== null;
  }
  unpromptedTurn() {
    return this.kept && { id: this.kept.id };
  }
  async takeUnpromptedTurn({ id }: { id: string }) {
    const kept = this.kept;
    if (kept?.id !== id) {
      throw new Error(`no kept turn ${id}`);
    }
    this.kept = null;
    return this.play(kept.answer);
  }
  kill() {
    this.alive = false;
  }
  on(_event: string, listener: Listener) {
    this.listeners.add(listener);
  }
  off(_event: string, listener: Listener) {
    this.listeners.delete(listener);
  }
  async send({ userText, onOpen }: { userText: string; onOpen: () => void }) {
    onOpen();
    this.sent.push(userText.split("\n")[0]); // the bridge adds its chat-row contract below the prompt
    this.sessionId = this.cliSession;
    setResumeSessionId(this.sessionKey, this.cliSession, this.openclawSessionId);
    return this.play("ok");
  }
  private play(answer: string) {
    const session = { session_id: this.cliSession };
    const result = {
      ...session,
      type: "result",
      subtype: "success",
      is_error: false,
      result: answer,
      num_turns: 1,
      duration_ms: 1,
    };
    const said = {
      ...session,
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: answer }] },
    };
    for (const line of [said, result]) {
      for (const listener of this.listeners) {
        listener({ type: "stream_line", line });
      }
    }
    return result;
  }
}

let folder: string;
let pool: SessionWorkerPool;
let started: FakeClaude[];
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "pool-key-"));
  for (const [name, value] of [
    ["OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(folder, "session-map.json")],
    ["XDG_RUNTIME_DIR", folder],
  ] as const) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  expect(getSessionMapPath().startsWith(folder)).toBe(true); // clearSessionMap() deletes this file
  clearSessionMap();
  clearRunWorkerIndex();
  started = [];
  const { SessionWorkerPool: Pool } =
    await vi.importActual<typeof import("./worker-pool.js")>("./worker-pool.js");
  pool = new Pool({
    sweepIntervalMs: 0,
    freeMemBytes: () => 64 * 2 ** 30,
    createWorker: (params) => {
      const worker = new FakeClaude(params, `cli-session-${started.length + 1}`);
      started.push(worker);
      return worker as unknown as ReturnType<SessionWorkerPool["getOrCreate"]>;
    },
  });
  harness.pool = pool;
});

afterEach(() => {
  pool.dispose();
  harness.pool = null;
  clearSessionMap();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(folder, { recursive: true, force: true });
});

/** One run through the stream fn; resolves with the text the chat gets. */
async function prompt(p: {
  text: string;
  conversation?: string;
  tab: string;
  runId?: string;
  explicitKey?: string;
  systemPrompt?: string;
}): Promise<string> {
  const stream = await createClaudeCodeStreamFn({ sessionKey: p.explicitKey })(
    MODEL as never,
    {
      systemPrompt: p.systemPrompt ?? "One stable prompt, shared by every chat of this agent.",
      messages: [{ role: "user", content: p.text }],
    } as never,
    {
      __openclawRunId: p.runId ?? `run-${p.text}`,
      __openclawSessionKey: p.tab,
      __openclawSessionId: p.conversation,
    } as never,
  );
  const message = (await stream.result()) as { content: Array<{ type: string; text?: string }> };
  return message.content.map((block) => block.text ?? "").join("");
}

describe.each(COLLIDING)("conversations %s and %s", (first, second) => {
  it("run on two workers, and each worker reads its own prompt only", async () => {
    await prompt({ text: "from the first", conversation: first, tab: "agent:main:tinker:one" });
    await prompt({ text: "from the second", conversation: second, tab: "agent:main:tinker:two" });
    expect(started.map((w) => w.sent)).toEqual([["from the first"], ["from the second"]]);
  });

  it("do not resume each other's session once the workers are gone", async () => {
    await prompt({ text: "from the first", conversation: first, tab: "agent:main:tinker:one" });
    pool.killAll();
    await prompt({ text: "from the second", conversation: second, tab: "agent:main:tinker:two" });
    expect(started[1].params.resumeSessionId).toBeUndefined();
    // Control: the first one still resumes its own.
    pool.killAll();
    await prompt({ text: "again", conversation: first, tab: "agent:main:tinker:one" });
    expect(started[2].params.resumeSessionId).toBe("cli-session-1");
  });
});

describe("the pool key", () => {
  it("is one per conversation: the same for its next prompt, another for another conversation", async () => {
    const tab = "agent:main:tinker:one";
    await prompt({ text: "1", conversation: "oc-one", tab });
    await prompt({ text: "2", conversation: "oc-one", tab });
    await prompt({ text: "3", conversation: "oc-one-after-new", tab });
    expect(started.map((w) => w.sent)).toEqual([["1", "2"], ["3"]]);
    expect(started[0].sessionKey).toMatch(/^tinker-sp-[0-9a-f]{32}$/);
    expect(started[1].sessionKey).not.toBe(started[0].sessionKey);
  });

  it("UPGRADE: a session saved under an old 32-bit key is found by its conversation", async () => {
    setResumeSessionId("tinker-sp-1a2b3c4d", "saved-before", "oc-one");
    await prompt({ text: "1", conversation: "oc-one", tab: "agent:main:tinker:one" });
    expect(started[0].params.resumeSessionId).toBe("saved-before");
  });
});

// A key given by the caller (CreateStreamFnInput.sessionKey) is used as it is, so two conversations can meet on it.
describe("a session another conversation saved under the same key", () => {
  it("is not resumed", async () => {
    setResumeSessionId("shared-key", "session-of-another", "oc-another");
    await prompt({
      text: "1",
      conversation: "oc-one",
      tab: "agent:main:tinker:one",
      explicitKey: "shared-key",
    });
    expect(started[0].params.resumeSessionId).toBeUndefined();
  });

  it("does not count as a Fractal run's own conversation: the run still starts as a copy of its parent", async () => {
    await prompt({
      text: "ask",
      conversation: "oc-one",
      tab: "agent:main:tinker:one",
      runId: "p1",
    });
    setResumeSessionId("shared-key", "session-of-another", "oc-another");
    await prompt({
      text: "reflect",
      conversation: "oc-fractal",
      tab: "agent:main:fractal:p1",
      runId: "fractal-p1",
      explicitKey: "shared-key",
    });
    expect(started[1].params).toMatchObject({
      forkSession: true,
      resumeSessionId: "cli-session-1",
    });
  });
});

// FORK 2026-12-22 (bug id wake-into-other-conversation): a worker's background task ends, the CLI answers on its own,
// and the worker wakes its TAB for a run that takes the answer. After `/new` that run belongs to another conversation.
describe("the answer a worker kept, and the run its wake started", () => {
  const TAB = "agent:main:tinker:one";
  const wake = (id: string) =>
    buildUnpromptedWakeMessage({ id, notices: [], liveTasks: ["build"] });

  it("after /new nothing of it reaches the new conversation, and the CLI is sent nothing", async () => {
    await prompt({ text: "1", conversation: "oc-one", tab: TAB });
    started[0].kept = { id: "bgt-a-1", answer: "of the old conversation" };
    const text = await prompt({ text: wake("bgt-a-1"), conversation: "oc-after-new", tab: TAB });
    expect(text).toBe(unpromptedTurnLostText(wake("bgt-a-1")));
    expect(text).not.toContain("of the old conversation");
    expect(started.map((w) => w.sent)).toEqual([["1"], []]);
    expect(started[0].kept).not.toBeNull();
  });

  it("a run of another tab that carries the marker does not get it", async () => {
    await prompt({ text: "1", conversation: "oc-one", tab: TAB });
    started[0].kept = { id: "bgt-a-2", answer: "of the first tab" };
    const tab = "agent:main:tinker:two";
    const text = await prompt({ text: wake("bgt-a-2"), conversation: "oc-two", tab });
    expect(text).toBe(unpromptedTurnLostText(wake("bgt-a-2")));
    expect(text).not.toContain("of the first tab");
    expect(started.map((w) => w.sent)).toEqual([["1"], []]);
    expect(started[0].kept).toEqual({ id: "bgt-a-2", answer: "of the first tab" });
  });

  it("CONTROL: its own conversation gets it", async () => {
    await prompt({ text: "1", conversation: "oc-one", tab: TAB });
    started[0].kept = { id: "bgt-a-3", answer: "the build is done" };
    expect(await prompt({ text: wake("bgt-a-3"), conversation: "oc-one", tab: TAB })).toBe(
      "the build is done",
    );
    expect(started.map((w) => w.sent)).toEqual([["1"]]);
  });

  it("CONTROL: a run that names no conversation goes by its tab, whatever the pool key", async () => {
    await prompt({ text: "1", conversation: "oc-one", tab: TAB });
    started[0].kept = { id: "bgt-a-4", answer: "the build is done" };
    expect(await prompt({ text: wake("bgt-a-4"), tab: TAB })).toBe("the build is done");
    expect(started.map((w) => w.sent)).toEqual([["1"], []]);
  });
});

// FORK 2026-12-22 (bug id fork-of-a-rewound-chat): a reflection can start minutes after the run it is about, and by then
// the chat can be on another worker and in another conversation.
describe("a reflection starts as a copy of the conversation its run ended in", () => {
  const TAB = "agent:main:tinker:one";
  const chat = { conversation: "oc-one", tab: TAB };

  /** Reflect on run `about`: what the worker of the reflection was started with. */
  async function reflectOn(about: string): Promise<WorkerSpawnParams> {
    await prompt({
      text: "reflect",
      conversation: "oc-fractal",
      tab: `agent:main:fractal:${about}`,
      runId: `fractal-${about}`,
    });
    return started[started.length - 1].params;
  }

  it("also when the chat was rewound since", async () => {
    await prompt({ ...chat, text: "ask", runId: "p1" });
    expect(rebindResumeSessionId("cli-session-1", "rewound-copy")).toBe(1);
    pool.killAll(); // Rewind retires the idle worker
    expect(await reflectOn("p1")).toMatchObject({
      forkSession: true,
      resumeSessionId: "cli-session-1",
    });
  });

  it("also when a busy worker answered it under a new pool key and is gone", async () => {
    await prompt({ ...chat, text: "ask", runId: "p1" });
    started[0].kept = { id: "bgt-a-5", answer: "still at work" }; // busy, so a changed system prompt starts no other worker
    await prompt({ ...chat, text: "go on", runId: "p2", systemPrompt: "The prompt of today." });
    expect(started).toHaveLength(1);
    pool.killAll();
    expect(await reflectOn("p2")).toMatchObject({
      forkSession: true,
      resumeSessionId: "cli-session-1",
    });
  });

  it("also when another worker than its own had the answer", async () => {
    await prompt({ ...chat, text: "ask", runId: "p1" });
    started[0].kept = { id: "bgt-a-6", answer: "the build is done" };
    const wake = buildUnpromptedWakeMessage({ id: "bgt-a-6", notices: [], liveTasks: ["build"] });
    expect(await prompt({ text: wake, tab: TAB, runId: "w1" })).toBe("the build is done");
    expect(started.map((w) => w.sent)).toEqual([["ask"], []]);
    expect(await reflectOn("w1")).toMatchObject({
      forkSession: true,
      resumeSessionId: "cli-session-1",
    });
  });
});
