import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetVoiceLogLimit, voiceError, voiceHeap, voiceLogLine } from "./voice-log.js";

// FORK 2026-12-13: the voice's failures reach tinker-prod-ui's journal (POST /api/voice-log).
describe("voice log", () => {
  let posted: { url: string; init: RequestInit }[];
  beforeEach(() => {
    posted = [];
    resetVoiceLogLimit();
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      posted.push({ url, init });
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    Object.defineProperty(performance, "memory", {
      configurable: true,
      value: { usedJSHeapSize: 2_000_000_000, jsHeapSizeLimit: 4_000_000_000 },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (performance as { memory?: unknown }).memory;
  });

  it("an error still goes to the console, and the same line is posted with path, length and heap", () => {
    const err = new RangeError("Array buffer allocation failed");
    voiceError("piper", 1234, "[voice-in-browser] voice chain failed", err);
    expect(console.error).toHaveBeenCalledWith("[voice-in-browser] voice chain failed", err);
    expect(posted).toHaveLength(1);
    expect(posted[0].url).toBe("/api/voice-log");
    expect((posted[0].init.headers as Record<string, string>)["X-Tinker-Action"]).toBe("voice-log");
    expect(JSON.parse(posted[0].init.body as string)).toEqual({
      kind: "error",
      via: "piper",
      msg: "[voice-in-browser] voice chain failed RangeError: Array buffer allocation failed",
      textLen: 1234,
      heapUsed: 2_000_000_000,
      heapLimit: 4_000_000_000,
    });
  });

  it("a heap reading prints nothing and names the paragraph", () => {
    voiceHeap("page", 80, "start para=1/40");
    expect(console.error).not.toHaveBeenCalled();
    expect(JSON.parse(posted[0].init.body as string)).toMatchObject({
      kind: "heap",
      via: "page",
      textLen: 80,
      extra: "start para=1/40",
    });
  });

  it("a browser without performance.memory sends null heap, never 0", () => {
    delete (performance as { memory?: unknown }).memory;
    const line = voiceLogLine("error", "speech", ["x"], 3);
    expect([line.heapUsed, line.heapLimit]).toEqual([null, null]);
  });

  it("a worker's error Event is named by its type and message, not as {isTrusted:true}", () => {
    const bare = voiceLogLine("error", "piper", ["worker failed", new Event("error")]);
    expect(bare.msg).toBe("worker failed Event(error)");
    const ev = new ErrorEvent("error", { message: "out of memory", filename: "/w.js", lineno: 7 });
    expect(voiceLogLine("error", "piper", [ev]).msg).toBe("Event(error) out of memory /w.js:7");
  });

  it("a long message is cut so the post stays under the server's 4 KB cap", () => {
    const line = voiceLogLine("error", "queue", ["x".repeat(10_000)]);
    expect(JSON.stringify(line).length).toBeLessThan(4096);
  });

  it("a failure every second does not flood the server: 30 posts a minute at most", () => {
    for (let i = 0; i < 50; i++) voiceError("queue", null, "[voice-in-browser] poll failed", i);
    expect(posted).toHaveLength(30);
    expect(console.error).toHaveBeenCalledTimes(50);
  });

  it("a post that fails is not a second failure", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    expect(() => voiceError("pi", 10, "x")).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
