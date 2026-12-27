import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildUnpromptedWakeMessage,
  parseUnpromptedWakeMarker,
  setUnpromptedWakeSender,
} from "./unprompted-turn.js";
import { ClaudeCodeWorker } from "./worker.js";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-12-22 (bug id quoted-wake-marker). The parser took the first `[bg-turn …]` anywhere in a
// text. Two readers ask it: the run that takes a kept turn (stream.unprompted-wake.test.ts) and the
// worker's steer(), tested here on the real worker. steer() has only the text, so the text must be the
// wake row itself.

const row = (id: string, description = "pnpm build") =>
  buildUnpromptedWakeMessage({
    id,
    notices: [{ taskId: "t1", status: "completed", description }],
    liveTasks: [],
  });

describe("which text is a wake", () => {
  it("reads the marker this file appended, never one inside the text in front of it", () => {
    expect(parseUnpromptedWakeMarker(row("bgt-real-1", "echo [bg-turn bgt-fake-1]"))).toBe(
      "bgt-real-1",
    );
  });

  it("reads every row the message builder can write", () => {
    const watch = buildUnpromptedWakeMessage({ id: "bgt-a-1", notices: [], liveTasks: ["tail"] });
    const alone = buildUnpromptedWakeMessage({ id: "bgt-a-2", notices: [], liveTasks: [] });
    const lines = buildUnpromptedWakeMessage({
      id: "bgt-a-3",
      notices: [{ taskId: "t1", description: "for f in *; do\n  echo $f\ndone" }],
      liveTasks: [],
    });
    expect([watch, alone, lines].map((text) => parseUnpromptedWakeMarker(text))).toEqual([
      "bgt-a-1",
      "bgt-a-2",
      "bgt-a-3",
    ]);
  });

  it("needs the run id AND the row of that very turn when other words stand around it", () => {
    const text = `Some header.\n\n${row("bgt-b-1")}\n\nSome footer.`;
    expect(parseUnpromptedWakeMarker(text)).toBeNull();
    expect(parseUnpromptedWakeMarker(text, "bg-turn-bgt-b-1")).toBe("bgt-b-1");
    expect(parseUnpromptedWakeMarker(text, "bg-turn-bgt-b-2")).toBeNull();
    expect(parseUnpromptedWakeMarker("carry on", "bg-turn-bgt-b-1")).toBeNull();
  });

  it("is no wake in a batch with another prompt: that prompt must reach the CLI", () => {
    const batch = `[Queued messages while agent was busy]\n\n---\nQueued #1\n${row("bgt-c-1")}\n\n---\nQueued #2\nNow the docs.`;
    expect(parseUnpromptedWakeMarker(batch)).toBeNull();
    expect(parseUnpromptedWakeMarker(`${row("bgt-c-1")}\n\nNow the docs.`)).toBeNull();
  });

  // FORK 2026-12-22 (bug id queued-wake-behind-a-block).
  it("is a wake behind a block nobody knows only while its turn is still kept", () => {
    const text = `<pace level="low">\nKeep it short.\n</pace>\n\n[Tue 2026-12-22 15:00 GMT+1] ${row("bgt-d-1")}`;
    expect(parseUnpromptedWakeMarker(text, "a-queued-run", (id) => id === "bgt-d-1")).toBe(
      "bgt-d-1",
    );
    expect(parseUnpromptedWakeMarker(text, "a-queued-run", () => false)).toBeNull();
    expect(parseUnpromptedWakeMarker(text, "a-queued-run")).toBeNull();
  });
});

describe("a prompt steered into a live turn", () => {
  beforeEach(() => {
    setUnpromptedWakeSender(async () => undefined);
  });
  afterEach(() => {
    setUnpromptedWakeSender(null);
  });

  function liveWorker(): { w: ClaudeCodeWorker; written: string[] } {
    const w = new ClaudeCodeWorker({
      sessionKey: "tinker-sp-quote",
      cwd: "/tmp",
      model: "claude-opus-5-5",
      openclawSessionKey: "agent:main:tinker:quote",
    } as WorkerSpawnParams);
    const written: string[] = [];
    Object.assign(w as unknown as Record<string, unknown>, {
      running: true,
      proc: { stdin: { write: (line: string) => written.push(line) }, kill: () => true },
      currentTurn: { resolve: () => {}, reject: () => {}, aborted: false },
    });
    return { w, written };
  }

  it("is written when it quotes a wake marker", () => {
    const { w, written } = liveWorker();
    const prompt = "What does [bg-turn bgt-old-1] mean?";
    expect(w.steer(prompt)).toBe(true);
    expect(written.map((line) => JSON.parse(line).message.content)).toEqual([prompt]);
  });

  it("is written when a wake row stands above it", () => {
    const { w, written } = liveWorker();
    expect(w.steer(`${row("bgt-old-2")}\n\nNow the docs.`)).toBe(true);
    expect(written).toHaveLength(1);
  });

  it("is not written when it is the wake alone, wrapped as the gateway queues it", () => {
    const { w, written } = liveWorker();
    const queued = `Sender (untrusted metadata):\n\`\`\`json\n{\n  "label": "gateway-client"\n}\n\`\`\`\n\n[Tue 2026-12-22 15:00 GMT+1] ${row("bgt-old-3")}`;
    expect(w.steer(queued)).toBe(true);
    expect(written).toEqual([]);
  });
});
