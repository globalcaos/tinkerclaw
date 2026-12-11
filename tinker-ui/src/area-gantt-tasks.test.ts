import { describe, expect, it } from "vitest";
import { outcomeLine, taskOf, whyLine } from "./area-gantt-chart.ts";

// Made-up chats only: this repo is public.
const seg = (start: number, end: number | null, extra: Record<string, unknown> = {}) => ({
  id: `s${start}`,
  ask: "a1",
  start,
  end,
  status: "done",
  domain: "d1",
  summary: "",
  model: "model-x",
  pictures: [],
  open: { session: "chat-1", turn: null },
  ...extra,
});
const lane = (over: Record<string, unknown> = {}) =>
  ({
    id: "ticket-1",
    kind: "ticket",
    title: "Paint the shed",
    state: "idle",
    domain: "d1",
    firstAt: 100,
    lastAt: 900,
    asks: [],
    segments: [],
    pending: [],
    ...over,
  }) as never;
const link = (
  kind: string,
  fromLane: string,
  fromAt: number,
  toLane: string,
  toAt: number,
  note: string,
) => ({
  kind,
  from: { lane: fromLane, at: fromAt },
  to: { lane: toLane, at: toAt },
  note,
  evidence: "record",
  group: null,
});

describe("whyLine", () => {
  it("keeps the quoted owner words, first sentence only", () => {
    expect(
      whyLine(
        'Sent to Paint the shed: Owner, 10:00: "Paint the shed green before the rain. Then rest."',
      ),
    ).toBe("Paint the shed green before the rain.");
  });
  it("drops the owner prefix when nothing is quoted", () => {
    expect(whyLine("The owner's words (10:00): fix the gate hinge")).toBe("fix the gate hinge");
  });
  it("cuts long text", () => {
    expect(whyLine("x".repeat(300)).length).toBe(140);
  });
});

describe("taskOf", () => {
  const links = [
    link(
      "dispatch",
      "trunk",
      90,
      "ticket-1",
      95,
      'Sent to Paint the shed: "Paint the shed green before the rain."',
    ),
    link("dispatch", "trunk", 500, "ticket-1", 505, "Sent to Paint the shed: second round"),
    link("report", "ticket-1", 400, "trunk", 410, "Paint the shed reported back: first coat"),
    link("report", "ticket-1", 900, "trunk", 910, "Paint the shed reported back: done"),
  ];
  it("makes one done bar from the first to the last turn, first split, last merge", () => {
    const t = taskOf(
      lane({
        segments: [
          seg(100, 400, { cues: [{ kind: "commit", at: 300, label: "c", ref: null }] }),
          seg(600, 900, {
            cues: [{ kind: "deploy", at: 880, label: "d", ref: null }],
            pictures: [{ at: 850, url: "/x.png", title: "p" }],
          }),
        ],
      }),
      links as never,
      5000,
    );
    expect(t.status).toBe("done");
    expect([t.start, t.end]).toEqual([100, 900]);
    expect(t.split?.from.at).toBe(90);
    expect(t.merge?.to.at).toBe(910);
    expect(t.rounds).toBe(2);
    expect(t.why).toBe("Paint the shed green before the rain.");
    expect(t.outcome).toBe("deploy");
    expect(outcomeLine(t.counts)).toBe("1 deploy · 1 commit · 1 picture");
    expect(t.worked).toBe(600);
  });
  it("a running task runs to now and has no merge yet", () => {
    const t = taskOf(lane({ state: "running", segments: [seg(100, null)] }), links as never, 5000);
    expect(t.status).toBe("running");
    expect(t.end).toBe(5000);
    expect(t.merge).toBeNull();
  });
  it("a ticket asked for and never worked is to do; an empty or asleep one is not; one worked before the range has no bar", () => {
    const asked = [
      {
        id: "a1",
        text: "fix it",
        origin: "butler",
        start: 1,
        end: null,
        state: "open",
        result: "",
      },
    ];
    expect(taskOf(lane({ lastAt: null, asks: asked }), [], 5000).status).toBe("todo");
    expect(taskOf(lane({ lastAt: null }), [], 5000).status).not.toBe("todo");
    expect(taskOf(lane({ lastAt: null, asks: asked, state: "asleep" }), [], 5000).status).not.toBe(
      "todo",
    );
    const old = taskOf(lane(), [], 5000);
    expect(old.status).toBe("done");
    expect(old.start).toBeNull();
  });
});
