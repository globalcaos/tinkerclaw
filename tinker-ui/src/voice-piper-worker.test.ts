// 2026-12-14 (the architect: the read-aloud voice dies after a couple of minutes; stop, play, refresh do nothing). The page's
// Piper worker aborted after ~70 sentences (seen on the Spark: "Aborted()", then "null function" for every later line,
// or no answer at all) and the page kept using it. The worker here is a stand-in with those two faults; the page code
// that drives it is the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeWav16 } from "./voice-chain.js";

type Behaviour = "fails" | "silent" | "works";
const made: FakeWorker[] = [];
let plan: Behaviour[] = [];

class FakeWorker {
  behaviour: Behaviour;
  terminated = false;
  lines: string[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor() {
    this.behaviour = plan.shift() ?? "works";
    made.push(this);
  }
  postMessage(msg: { id: number; text: string }) {
    this.lines.push(msg.text);
    if (this.behaviour === "silent") return;
    const data =
      this.behaviour === "fails"
        ? { id: msg.id, error: "null function" }
        : { id: msg.id, wav: encodeWav16(new Float32Array(2205).fill(0.1), 22050) };
    queueMicrotask(() => {
      if (!this.terminated) this.onmessage?.({ data });
    });
  }
  terminate() {
    this.terminated = true;
  }
}

class FakeAudio {
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  volume = 1;
  playbackRate = 1;
  preservesPitch = true;
  play() {
    queueMicrotask(() => this.onended?.());
    return Promise.resolve();
  }
  pause() {}
}

let speakText: (text: string) => Promise<boolean>;

beforeEach(async () => {
  made.length = 0;
  plan = [];
  vi.resetModules();
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true })),
  );
  URL.createObjectURL = vi.fn(() => "blob:line");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  ({ speakText } = await import("./voice-in-browser.js"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a dead browser voice", () => {
  it("a worker that fails a line is ended, and a new worker says that line", async () => {
    plan = ["fails", "works"];
    expect(await speakText("The first paragraph.")).toBe(true);
    expect(made).toHaveLength(2);
    expect(made[0].terminated).toBe(true);
    expect(made[1].lines).toEqual(["The first paragraph."]);
  });

  it("the next lines go to the new worker, never back to the dead one", async () => {
    plan = ["fails", "works"];
    await speakText("One.");
    expect(await speakText("Two.")).toBe(true);
    expect(await speakText("Three.")).toBe(true);
    expect(made).toHaveLength(2);
    expect(made[0].lines).toEqual(["One."]);
    expect(made[1].lines).toEqual(["One.", "Two.", "Three."]);
  });

  it("a worker that never answers is dropped after 30 s, and the next Play starts a new one", async () => {
    vi.useFakeTimers();
    plan = ["silent", "works"];
    const first = speakText("Nothing comes back.");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await first).toBe(false);
    expect(made[0].terminated).toBe(true);
    vi.useRealTimers();
    expect(await speakText("Play again.")).toBe(true);
    expect(made).toHaveLength(2);
    // The stuck line is tried once on the new worker too (the same retry a failed line gets).
    expect(made[1].lines).toContain("Play again.");
  });

  it("a working worker is kept: no new worker per line", async () => {
    await speakText("One.");
    await speakText("Two.");
    expect(made).toHaveLength(1);
    expect(made[0].terminated).toBe(false);
  });
});
