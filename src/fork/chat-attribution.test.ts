import { describe, expect, it } from "vitest";
import {
  CHILD_ENDED_VISIBLE_MS,
  CHILD_MAX_RUNNING_MS,
  type ChildRunLike,
  childJobsFromRuns,
  resolveChatSessionKey,
} from "./chat-attribution.js";
import { resolveSpawnChatSessionKey } from "./subagents-rpc.js";

const CHAT = "agent:main:tinker:t1";
const SINK = "agent:main:orchestrator";
const SUB_A = "agent:main:subagent:aaa";
const SUB_B = "agent:main:subagent:bbb";
const NOW = 1_800_000_000_000;

/** A registry of runs, looked up by child session key, as the gateway's lookup is. */
function lookupOf(
  runs: Array<{ childSessionKey: string; requesterSessionKey: string; chatSessionKey?: string }>,
) {
  const byChild = new Map(runs.map((r) => [r.childSessionKey, r]));
  return (key: string) => byChild.get(key) ?? null;
}

describe("resolveChatSessionKey (the human chat at the top of a subagent chain)", () => {
  it("answers a chat's own key with itself", () => {
    expect(resolveChatSessionKey(CHAT, () => null)).toBe(CHAT);
  });

  it("has no chat for the headless sink or an empty key", () => {
    expect(resolveChatSessionKey(SINK, () => null)).toBeUndefined();
    expect(resolveChatSessionKey("", () => null)).toBeUndefined();
    expect(resolveChatSessionKey(undefined, () => null)).toBeUndefined();
  });

  it("walks a subagent up its requesters to the chat", () => {
    const lookup = lookupOf([
      { childSessionKey: SUB_A, requesterSessionKey: CHAT },
      { childSessionKey: SUB_B, requesterSessionKey: SUB_A },
    ]);
    expect(resolveChatSessionKey(SUB_B, lookup)).toBe(CHAT);
  });

  it("takes the chat a headless run stored at spawn, though its requester is the sink", () => {
    const lookup = lookupOf([
      { childSessionKey: SUB_A, requesterSessionKey: SINK, chatSessionKey: CHAT },
      { childSessionKey: SUB_B, requesterSessionKey: SINK, chatSessionKey: CHAT },
    ]);
    expect(resolveChatSessionKey(SUB_B, lookup)).toBe(CHAT);
  });

  it("has no chat for a headless run that stored none, an unknown subagent, or a cycle", () => {
    expect(
      resolveChatSessionKey(
        SUB_A,
        lookupOf([{ childSessionKey: SUB_A, requesterSessionKey: SINK }]),
      ),
    ).toBeUndefined();
    expect(resolveChatSessionKey(SUB_A, () => null)).toBeUndefined();
    const cycle = lookupOf([
      { childSessionKey: SUB_A, requesterSessionKey: SUB_B },
      { childSessionKey: SUB_B, requesterSessionKey: SUB_A },
    ]);
    expect(resolveChatSessionKey(SUB_A, cycle)).toBeUndefined();
  });
});

describe("resolveSpawnChatSessionKey (which chat a new spawn shows under)", () => {
  it("shows a headless spawn under the chat that launched it, its requester staying the sink", () => {
    expect(resolveSpawnChatSessionKey({ chatSessionKey: CHAT }, SINK, () => null)).toBe(CHAT);
  });

  it("walks a launching subagent's key up to its human chat (a builder that spawns its own helper)", () => {
    const lookup = lookupOf([
      { childSessionKey: SUB_A, requesterSessionKey: SINK, chatSessionKey: CHAT },
    ]);
    expect(resolveSpawnChatSessionKey({ chatSessionKey: SUB_A }, SINK, lookup)).toBe(CHAT);
  });

  it("falls back to the requester's chain when no chat was sent, and has none for a pure headless spawn", () => {
    expect(resolveSpawnChatSessionKey({}, CHAT, () => null)).toBe(CHAT);
    expect(resolveSpawnChatSessionKey({}, SINK, () => null)).toBeUndefined();
  });
});

describe("childJobsFromRuns (the rows the Tinker page draws)", () => {
  const run = (over: Partial<ChildRunLike>): ChildRunLike => ({
    runId: "r1",
    childSessionKey: SUB_A,
    requesterSessionKey: SINK,
    chatSessionKey: CHAT,
    label: "builder",
    model: "claude-code/claude-opus-5-5",
    createdAt: NOW - 60_000,
    startedAt: NOW - 60_000,
    ...over,
  });

  it("lists a running child under its chat, in the longjob row shape", () => {
    expect(childJobsFromRuns([run({})], NOW, () => null)).toEqual([
      {
        id: "sa-r1",
        kind: "child",
        label: "builder",
        session: CHAT,
        childSessionKey: SUB_A,
        status: "running",
        model: "claude-code/claude-opus-5-5",
        startedAt: NOW - 60_000,
      },
    ]);
  });

  it("shows a just-ended child as done or failed, then drops it", () => {
    const [ok, bad] = childJobsFromRuns(
      [
        run({ runId: "a", endedAt: NOW - 5_000, outcome: { status: "ok" } }),
        run({
          runId: "b",
          endedAt: NOW - 5_000,
          outcome: { status: "error" },
          startedAt: NOW - 30_000,
        }),
      ],
      NOW,
      () => null,
    );
    expect(ok).toMatchObject({ id: "sa-a", status: "done", endedAt: NOW - 5_000 });
    expect(bad).toMatchObject({ id: "sa-b", status: "failed" });
    expect(
      childJobsFromRuns(
        [run({ endedAt: NOW - CHILD_ENDED_VISIBLE_MS - 1, outcome: { status: "ok" } })],
        NOW,
        () => null,
      ),
    ).toEqual([]);
  });

  it("attributes a run spawned before chatSessionKey existed through its requester chain", () => {
    const lookup = lookupOf([{ childSessionKey: SUB_A, requesterSessionKey: CHAT }]);
    const jobs = childJobsFromRuns(
      [
        run({
          runId: "old",
          childSessionKey: SUB_B,
          requesterSessionKey: SUB_A,
          chatSessionKey: undefined,
        }),
      ],
      NOW,
      lookup,
    );
    expect(jobs.map((j) => j.session)).toEqual([CHAT]);
  });

  it("leaves out a headless run with no chat and a ghost that never recorded its end", () => {
    expect(
      childJobsFromRuns(
        [
          run({ runId: "h", chatSessionKey: undefined }),
          run({ runId: "g", startedAt: NOW - CHILD_MAX_RUNNING_MS - 1 }),
        ],
        NOW,
        () => null,
      ),
    ).toEqual([]);
  });

  it("names an unlabelled run by the first line of its task, oldest run first", () => {
    const jobs = childJobsFromRuns(
      [
        run({
          runId: "late",
          label: undefined,
          task: "Fix the build\nthen test",
          startedAt: NOW - 1_000,
        }),
        run({ runId: "early", startedAt: NOW - 9_000 }),
      ],
      NOW,
      () => null,
    );
    expect(jobs.map((j) => [j.id, j.label])).toEqual([
      ["sa-early", "builder"],
      ["sa-late", "Fix the build"],
    ]);
  });
});
