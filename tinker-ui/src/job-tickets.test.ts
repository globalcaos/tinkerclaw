import { describe, expect, it } from "vitest";
import {
  emptyJobMemory,
  ENDED_KEEP_MS,
  ENDED_PER_CHAT,
  type JobMemory,
  noteJobCensus,
  parseJobMemory,
  pendingVerdicts,
  removeEndedJobs,
  serializeJobMemory,
  setJobVerdict,
  verdictOfState,
} from "./job-tickets.js";
import type { LongjobJob } from "./longjob-rows.js";

const T0 = 1_800_000_000_000;
const MIN = 60_000;

function child(id: string, over: Partial<LongjobJob> = {}): LongjobJob {
  return {
    id,
    kind: "child",
    label: `child ${id}`,
    session: "agent:main:tinker:a",
    status: "running",
    startedAt: T0,
    model: "claude-opus-4-5",
    childSessionKey: `agent:main:subagent:${id}`,
    ...over,
  };
}

function longjob(id: string, over: Partial<LongjobJob> = {}): LongjobJob {
  return {
    id,
    kind: "process",
    label: `job ${id}`,
    session: "agent:main:tinker:a",
    status: "running",
    startedAt: T0,
    ...over,
  };
}

const ids = (m: JobMemory) => m.ended.map((j) => j.id);

describe("noteJobCensus", () => {
  it("remembers a child seen done, with its verdict, end time and own session", () => {
    const m = noteJobCensus(
      emptyJobMemory(),
      { longjobs: [], children: [child("c1", { status: "done", endedAt: T0 + 5 * MIN })] },
      T0 + 6 * MIN,
    );
    expect(m.ended).toEqual([
      {
        id: "c1",
        kind: "child",
        label: "child c1",
        model: "claude-opus-4-5",
        session: "agent:main:tinker:a",
        childSessionKey: "agent:main:subagent:c1",
        startedAt: T0,
        endedAt: T0 + 5 * MIN,
        verdict: "done",
      },
    ]);
  });

  it("remembers a failed child as failed, and does not remember a running one", () => {
    const m = noteJobCensus(
      emptyJobMemory(),
      { longjobs: [], children: [child("c1", { status: "failed" }), child("c2")] },
      T0 + MIN,
    );
    expect(m.ended.map((j) => [j.id, j.verdict, j.endedAt])).toEqual([["c1", "failed", T0 + MIN]]);
  });

  it("a child the 90 s list keeps naming is remembered once", () => {
    const list = { longjobs: [], children: [child("c1", { status: "done", endedAt: T0 })] };
    const a = noteJobCensus(emptyJobMemory(), list, T0 + 1000);
    const b = noteJobCensus(a, list, T0 + 5000);
    expect(ids(b)).toEqual(["c1"]);
    expect(b.ended).toBe(a.ended);
  });

  it("a long job that leaves an answered list has ended, pending its verdict", () => {
    const a = noteJobCensus(
      emptyJobMemory(),
      { longjobs: [longjob("j1"), longjob("j2")], children: [] },
      T0 + MIN,
    );
    expect(a.ended).toEqual([]);
    const b = noteJobCensus(a, { longjobs: [longjob("j2")], children: [] }, T0 + 2 * MIN);
    expect(b.ended.map((j) => [j.id, j.kind, j.verdict, j.endedAt])).toEqual([
      ["j1", "process", "pending", T0 + 2 * MIN],
    ]);
    expect(pendingVerdicts(b).map((j) => j.id)).toEqual(["j1"]);
  });

  it("a list that did not answer changes nothing: no job ends on a server hiccup", () => {
    const a = noteJobCensus(emptyJobMemory(), { longjobs: [longjob("j1")], children: [] }, T0);
    const b = noteJobCensus(a, { longjobs: null, children: null }, T0 + MIN);
    expect(b).toBe(a);
    // The next answer that still lists it: still running, nothing ended.
    const c = noteJobCensus(b, { longjobs: [longjob("j1")], children: null }, T0 + 2 * MIN);
    expect(c.ended).toEqual([]);
    expect(c.running.map((j) => j.id)).toEqual(["j1"]);
  });

  it("an agents job keeps its distinct models", () => {
    const a = noteJobCensus(
      emptyJobMemory(),
      {
        longjobs: [
          longjob("j1", {
            kind: "agents",
            agents: [
              { model: "claude-opus-4-5", status: "done" },
              { model: "gpt-5.4", status: "running" },
              { model: "claude-opus-4-5", status: "running" },
            ],
          }),
        ],
        children: [],
      },
      T0,
    );
    const b = noteJobCensus(a, { longjobs: [], children: [] }, T0 + MIN);
    expect(b.ended[0]).toMatchObject({ kind: "agents", model: "claude-opus-4-5,gpt-5.4" });
  });
});

describe("the verdict", () => {
  it("is read later and may correct the end time", () => {
    const a = noteJobCensus(emptyJobMemory(), { longjobs: [longjob("j1")], children: [] }, T0);
    const b = noteJobCensus(a, { longjobs: [], children: [] }, T0 + 10 * MIN);
    const c = setJobVerdict(b, "j1", "failed", T0 + 8 * MIN);
    expect(c.ended[0]).toMatchObject({ verdict: "failed", endedAt: T0 + 8 * MIN });
    expect(pendingVerdicts(c)).toEqual([]);
    expect(setJobVerdict(c, "nope", "done")).toBe(c);
  });

  it("comes from the state file's last word: done succeeds, a final word that is not one fails", () => {
    expect(verdictOfState("done")).toBe("done");
    expect(verdictOfState("ok")).toBe("done");
    expect(verdictOfState("failed")).toBe("failed");
    expect(verdictOfState("stopped")).toBe("failed");
    expect(verdictOfState("running")).toBe("unknown");
    expect(verdictOfState(undefined)).toBe("unknown");
  });
});

describe("what is kept", () => {
  it("keeps the newest 12 ended jobs per chat; another chat keeps its own 12", () => {
    const kids = Array.from({ length: ENDED_PER_CHAT + 3 }, (_, i) =>
      child(`c${i}`, { status: "done", endedAt: T0 + i * MIN }),
    );
    const other = child("o1", { status: "done", endedAt: T0, session: "agent:main:tinker:b" });
    const m = noteJobCensus(
      emptyJobMemory(),
      { longjobs: [], children: [...kids, other] },
      T0 + 20 * MIN,
    );
    const ofA = m.ended.filter((j) => j.session.endsWith(":a"));
    expect(ofA).toHaveLength(ENDED_PER_CHAT);
    expect(ofA[0].id).toBe(`c${ENDED_PER_CHAT + 2}`);
    expect(ofA.at(-1)?.id).toBe("c3");
    expect(ids(m)).toContain("o1");
  });

  it("counts one chat's two key forms as one chat", () => {
    const kids = Array.from({ length: ENDED_PER_CHAT + 2 }, (_, i) =>
      child(`c${i}`, {
        status: "done",
        endedAt: T0 + i * MIN,
        session: i % 2 ? "tinker:a" : "agent:main:tinker:a",
      }),
    );
    const canon = (s: string) => (s.startsWith("agent:") ? s : `agent:main:${s}`);
    const m = noteJobCensus(
      emptyJobMemory(),
      { longjobs: [], children: kids },
      T0 + 20 * MIN,
      canon,
    );
    expect(m.ended).toHaveLength(ENDED_PER_CHAT);
  });

  it("forgets an ended job 24 h after its end", () => {
    const a = noteJobCensus(
      emptyJobMemory(),
      { longjobs: [], children: [child("c1", { status: "done", endedAt: T0 })] },
      T0 + MIN,
    );
    const b = noteJobCensus(a, { longjobs: [], children: [] }, T0 + ENDED_KEEP_MS - 1);
    expect(ids(b)).toEqual(["c1"]);
    const c = noteJobCensus(b, { longjobs: [], children: [] }, T0 + ENDED_KEEP_MS + 1);
    expect(ids(c)).toEqual([]);
  });

  it("a removed card stays gone while the gateway's 90 s list still names its child, and its id is kept 24 h", () => {
    const list = { longjobs: [], children: [child("c1", { status: "done", endedAt: T0 })] };
    const a = noteJobCensus(emptyJobMemory(), list, T0 + 1000);
    const b = removeEndedJobs(a, ["c1"], T0 + 2000);
    expect(ids(b)).toEqual([]);
    expect(b.removed).toEqual({ c1: T0 + ENDED_KEEP_MS });
    const c = noteJobCensus(b, list, T0 + 6000);
    expect(ids(c)).toEqual([]);
    const d = noteJobCensus(c, { longjobs: [], children: [] }, T0 + ENDED_KEEP_MS + 1);
    expect(d.removed).toEqual({});
  });

  it("clear removes several at once", () => {
    const a = noteJobCensus(
      emptyJobMemory(),
      {
        longjobs: [],
        children: [
          child("c1", { status: "done", endedAt: T0 }),
          child("c2", { status: "done", endedAt: T0 + MIN }),
          child("c3", { status: "failed", endedAt: T0 + MIN }),
        ],
      },
      T0 + 2 * MIN,
    );
    expect(ids(removeEndedJobs(a, ["c1", "c2"], T0 + 3 * MIN))).toEqual(["c3"]);
    expect(removeEndedJobs(a, [], T0)).toBe(a);
  });
});

describe("the stored form", () => {
  it("survives a round trip: ended jobs and removed ids, no running list", () => {
    let m = noteJobCensus(
      emptyJobMemory(),
      {
        longjobs: [longjob("j1")],
        children: [
          child("c1", { status: "done", endedAt: T0 }),
          child("c2", { status: "failed", endedAt: T0 + MIN }),
        ],
      },
      T0 + 2 * MIN,
    );
    m = removeEndedJobs(m, ["c1"], T0 + 3 * MIN);
    const raw = serializeJobMemory(m);
    expect(raw).not.toContain("running");
    const back = parseJobMemory(raw, T0 + 4 * MIN);
    expect(back.ended).toEqual(m.ended);
    expect(back.removed).toEqual(m.removed);
    expect(back.running).toEqual([]);
  });

  it("keeps no task text", () => {
    const m = noteJobCensus(
      emptyJobMemory(),
      { longjobs: [], children: [child("c1", { status: "done", endedAt: T0 })] },
      T0,
    );
    expect(Object.keys(JSON.parse(serializeJobMemory(m)).ended[0]).toSorted()).toEqual([
      "childSessionKey",
      "endedAt",
      "id",
      "kind",
      "label",
      "model",
      "session",
      "startedAt",
      "verdict",
    ]);
  });

  it("reads a broken value as an empty memory, and drops only the entries that are broken", () => {
    expect(parseJobMemory("{not json", T0)).toEqual(emptyJobMemory());
    expect(parseJobMemory(null, T0)).toEqual(emptyJobMemory());
    expect(parseJobMemory('"a string"', T0)).toEqual(emptyJobMemory());
    expect(parseJobMemory("[1,2]", T0).ended).toEqual([]);
    const raw = JSON.stringify({
      v: 1,
      ended: [
        { id: "ok", kind: "child", session: "s", endedAt: T0, verdict: "done", label: "fine" },
        { id: "no-end", kind: "child", session: "s", verdict: "done" },
        { id: "bad-kind", kind: "background", session: "s", endedAt: T0 },
        null,
        { id: "odd-verdict", kind: "process", session: "s", endedAt: T0, verdict: "weird" },
        { id: "ok", kind: "child", session: "s", endedAt: T0 - 1, verdict: "failed" },
      ],
      removed: { gone: T0 + MIN, junk: "x" },
    });
    const m = parseJobMemory(raw, T0 + 1);
    expect(m.ended.map((j) => [j.id, j.verdict])).toEqual([
      ["ok", "done"],
      ["odd-verdict", "unknown"],
    ]);
    expect(m.removed).toEqual({ gone: T0 + MIN });
  });
});
