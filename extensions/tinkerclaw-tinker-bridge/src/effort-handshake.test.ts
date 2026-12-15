import { afterEach, describe, expect, it, vi } from "vitest";
import {
  controlIdSentAt,
  type EffortRecord,
  effortJournalLine,
  LateEffortWatch,
  readBackFromSettings,
  TurnEffortHandshake,
  unchangedEffortRecord,
} from "./effort-handshake.js";

// FORK 2026-12-13 (Thalamus role review L2): the per-turn effort record, telemetry only. The get_settings fixture is
// the shape the Pi's live claude workers printed on 2026-12-13 (CLI 2.1.295), trimmed to the keys the record reads.

const GET_SETTINGS_RESPONSE = {
  effective: { effortLevel: "medium" },
  sources: {},
  served_settings_state: {},
  applied: {
    model: "claude-opus-5-5",
    effort: "medium",
    advisor: null,
    ultracode: false,
    ultracodeRequested: false,
  },
};

const SELECTED = { level: "medium", ultracode: false, source: "thalamus" };

function handshake(now: { t: number }): { hs: TurnEffortHandshake; records: EffortRecord[] } {
  const records: EffortRecord[] = [];
  const hs = new TurnEffortHandshake({
    turnRunId: "run-1",
    selected: SELECTED,
    report: (rec) => records.push(rec),
    now: () => now.t,
  });
  now.t = 1_000;
  hs.written("tc-abc-1");
  return { hs, records };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("readBackFromSettings", () => {
  it("reads applied.effort and applied.ultracode from a live get_settings answer", () => {
    expect(readBackFromSettings(GET_SETTINGS_RESPONSE)).toEqual({
      effort: "medium",
      ultracode: false,
    });
  });

  it("is null when the answer does not carry both, never a guess", () => {
    expect(readBackFromSettings(null)).toBeNull();
    expect(readBackFromSettings({ effective: { effortLevel: "high" } })).toBeNull();
    expect(readBackFromSettings({ applied: { effort: "high" } })).toBeNull();
    expect(readBackFromSettings({ applied: { effort: 3, ultracode: false } })).toBeNull();
  });
});

describe("controlIdSentAt", () => {
  it("reads the send time a bridge request id carries, null for any other id", () => {
    expect(controlIdSentAt(`tc-${(1_765_000_000_000).toString(36)}-7`)).toBe(1_765_000_000_000);
    expect(controlIdSentAt("req-1")).toBeNull();
    expect(controlIdSentAt("tc-abc")).toBeNull();
  });
});

describe("effortJournalLine", () => {
  it("is one line with the turn, the choice, what was sent, the read-back, the outcome and the latency", () => {
    const rec: EffortRecord = {
      phase: "effort",
      turnRunId: "run-1",
      requestId: "tc-abc-1",
      selected: { level: "high", ultracode: true, source: "pin" },
      sent: true,
      applied: { effort: "high", ultracode: true },
      outcome: "applied",
      latencyMs: 42,
    };
    expect(effortJournalLine(rec, "tinker-sp-x")).toBe(
      "[effort] turn=run-1 selected=high+ultracode/pin sent=yes applied=high+ultracode outcome=applied latency=42 request=tc-abc-1 [tinker-sp-x]",
    );
    expect(
      effortJournalLine(
        unchangedEffortRecord(null, { level: null, ultracode: false, source: null }, null),
        "w",
      ),
    ).toBe(
      "[effort] turn=unknown selected=none/unknown sent=no applied=unknown outcome=unchanged latency=- [w]",
    );
  });
});

describe("TurnEffortHandshake", () => {
  it("an accepted apply waits for develop's read-back and books it once, with the ACK's latency", () => {
    const now = { t: 0 };
    const { hs, records } = handshake(now);
    now.t = 1_250;
    hs.answered("success");
    expect(records).toEqual([]);
    now.t = 1_300;
    hs.readBack(readBackFromSettings(GET_SETTINGS_RESPONSE));
    hs.readBack({ effort: "high", ultracode: false });
    expect(records).toEqual([
      {
        phase: "effort",
        turnRunId: "run-1",
        requestId: "tc-abc-1",
        selected: SELECTED,
        sent: true,
        applied: { effort: "medium", ultracode: false },
        outcome: "applied",
        latencyMs: 250,
      },
    ]);
  });

  it("an accepted apply whose read-back is unanswered is applied with applied=null (unknown)", () => {
    const now = { t: 0 };
    const { hs, records } = handshake(now);
    now.t = 1_100;
    hs.answered("success");
    hs.readBack(null);
    expect(records.map((r) => [r.outcome, r.applied, r.latencyMs])).toEqual([
      ["applied", null, 100],
    ]);
  });

  it("a refusal is booked at once; nothing follows", () => {
    const now = { t: 0 };
    const { hs, records } = handshake(now);
    now.t = 1_040;
    hs.answered("error");
    hs.readBack({ effort: "high", ultracode: false });
    hs.timedOut();
    expect(records.map((r) => [r.outcome, r.applied, r.latencyMs])).toEqual([
      ["refused", null, 40],
    ]);
  });

  it("a timeout, then one late record on the same turn, applied unknown; a second late answer adds nothing", () => {
    const now = { t: 0 };
    const { hs, records } = handshake(now);
    now.t = 6_000;
    hs.timedOut();
    now.t = 12_000;
    hs.late();
    hs.late();
    expect(records.map((r) => [r.turnRunId, r.outcome, r.applied, r.latencyMs])).toEqual([
      ["run-1", "timeout", null, null],
      ["run-1", "late", null, 11_000],
    ]);
  });

  it("gone: child-died after a real exit, unknown after a detach, applied when the ACK already came", () => {
    const a = handshake({ t: 0 });
    a.hs.gone("child-died");
    const b = handshake({ t: 0 });
    b.hs.gone("unknown");
    const now = { t: 0 };
    const c = handshake(now);
    now.t = 1_010;
    c.hs.answered("success");
    c.hs.gone("unknown");
    expect([a, b, c].map((x) => x.records.map((r) => [r.outcome, r.applied, r.latencyMs]))).toEqual(
      [[["child-died", null, null]], [["unknown", null, null]], [["applied", null, 10]]],
    );
  });

  it("a timed-out turn whose child then goes away gets no further record", () => {
    const { hs, records } = handshake({ t: 0 });
    hs.timedOut();
    hs.gone("child-died");
    expect(records.map((r) => r.outcome)).toEqual(["timeout"]);
    expect(hs.settled).toBe(true);
  });
});

describe("LateEffortWatch", () => {
  const entry = (turnRunId: string, onLate = () => undefined) => ({
    kind: "apply" as const,
    turnRunId,
    sentAt: Date.now(),
    onLate,
  });

  it("returns an entry once, then forgets it", () => {
    const w = new LateEffortWatch({ cap: 4, ttlMs: 1_000, log: () => undefined });
    w.add("a", entry("run-a"));
    expect(w.take("a")?.turnRunId).toBe("run-a");
    expect(w.take("a")).toBeUndefined();
  });

  it("evicts the oldest past its cap with one journal line each", () => {
    const lines: string[] = [];
    const w = new LateEffortWatch({ cap: 2, ttlMs: 1_000, log: (l) => lines.push(l) });
    w.add("a", entry("run-a"));
    w.add("b", entry("run-b"));
    w.add("c", entry("run-c"));
    expect(w.snapshot().map((e) => e.requestId)).toEqual(["b", "c"]);
    expect(lines).toEqual([
      expect.stringMatching(/apply request a turn=run-a .*expired \(cap 2\)/),
    ]);
  });

  it("expires an entry after its ttl with one journal line, and never calls its late callback", () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const late = vi.fn();
    const w = new LateEffortWatch({ cap: 4, ttlMs: 1_000, log: (l) => lines.push(l) });
    w.add("a", entry("run-a", late));
    vi.advanceTimersByTime(999);
    expect(w.size).toBe(1);
    vi.advanceTimersByTime(1);
    expect(w.size).toBe(0);
    expect(late).not.toHaveBeenCalled();
    expect(lines).toEqual([expect.stringContaining("unanswered after 1000 ms; expired (1000 ms)")]);
  });

  it("clear forgets everything silently", () => {
    const lines: string[] = [];
    const w = new LateEffortWatch({ cap: 4, ttlMs: 1_000, log: (l) => lines.push(l) });
    w.add("a", entry("run-a"));
    w.clear();
    expect(w.size).toBe(0);
    expect(lines).toEqual([]);
  });
});
