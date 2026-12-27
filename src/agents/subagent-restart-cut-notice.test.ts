import { describe, expect, it } from "vitest";
import { restartCutNoticeTarget } from "./subagent-restart-cut-notice.js";

// Bug-log `subagent-cut-by-restart-parent-not-told` (2026-12-25): which chat hears that a restart cut a sub-agent.
const CHAT = "agent:main:tinker:mxxo8hld";
const HEADLESS = "agent:main:orchestrator";
const PARENT_SUBAGENT = "agent:main:subagent:parent";

describe("restartCutNoticeTarget", () => {
  it.each([
    // [case, run, announced, expected]
    [
      "headless spawn, announced to the sink",
      { requesterSessionKey: HEADLESS, chatSessionKey: CHAT },
      true,
      CHAT,
    ],
    [
      "a chat's own child, announced to it",
      { requesterSessionKey: CHAT, chatSessionKey: CHAT },
      true,
      undefined,
    ],
    ["a chat's own child, no chat key, announced", { requesterSessionKey: CHAT }, true, undefined],
    [
      "depth-2 child, announced to its parent sub-agent",
      { requesterSessionKey: PARENT_SUBAGENT, chatSessionKey: CHAT },
      true,
      undefined,
    ],
    [
      "pruned headless spawn with a chat",
      { requesterSessionKey: HEADLESS, chatSessionKey: CHAT },
      false,
      CHAT,
    ],
    ["pruned child of a chat, no chat key", { requesterSessionKey: CHAT }, false, CHAT],
    // a chat.send there would start a run nobody registered in the parent's cut session
    [
      "pruned depth-2 child, no chat key",
      { requesterSessionKey: PARENT_SUBAGENT },
      false,
      undefined,
    ],
    ["pruned headless spawn, no chat key", { requesterSessionKey: HEADLESS }, false, undefined],
  ] as const)("%s", (_case, run, announced, expected) => {
    expect(restartCutNoticeTarget(run, announced)).toBe(expected);
  });
});
