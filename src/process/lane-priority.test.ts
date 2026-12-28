import { describe, expect, it } from "vitest";
import { followupPriorityKey, isAgentWakeKey } from "./lane-priority.js";

describe("isAgentWakeKey", () => {
  it("names the keys agents already sent", () => {
    for (const key of [
      "wake-agent:main:tinker:abc-1",
      "reminder-1",
      "longjob-build-1",
      "bg-turn-bgt-1",
      "ticket-x",
      "announce:run-1",
    ]) {
      expect(isAgentWakeKey(key), key).toBe(true);
    }
  });

  // t-mxx0ssfqazlu s19 (s17 follow-up): these three machine wakes passed as the owner's prompts, kept the Owner
  // class and the reserved slot, and were moved ahead of agent wakes in the follow-up queue.
  it("names the limit-resume, lane-watch and Fractal wake keys", () => {
    for (const key of [
      "limit-resume-agent:main:tinker:mxaza5oq-1798367625902",
      "lane-watch-roads-1222",
      "fractal-wake-agent:main:tinker:my5jsj1k-1798367625902",
    ]) {
      expect(isAgentWakeKey(key), key).toBe(true);
    }
  });

  it("keeps a typed prompt and an unknown key as the owner's", () => {
    expect(isAgentWakeKey("5b0c9d1e-7a2f-4c1b-9d3e-0f1a2b3c4d5e")).toBe(false);
    expect(isAgentWakeKey("pending-abc")).toBe(false);
    expect(isAgentWakeKey(undefined)).toBe(false);
    expect(isAgentWakeKey("my-limit-resume-x")).toBe(false);
  });

  it("ranks a follow-up of only machine wakes by its first key", () => {
    expect(followupPriorityKey(["limit-resume-a-1", "lane-watch-b"])).toBe("limit-resume-a-1");
    expect(followupPriorityKey(["limit-resume-a-1", "5b0c9d1e-owner"])).toBeUndefined();
  });
});
