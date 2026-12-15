import { describe, expect, it } from "vitest";
import {
  BURN,
  familiesOf,
  hexOr,
  inkFor,
  laneOpen,
  NEUTRAL,
  OTHER,
  packStrands,
  purity,
  purityLine,
  splitFamily,
  widestOverlap,
  widthSteps,
  type Lane,
  type Strand,
} from "./area-gantt-chart.ts";

// Made-up chats only: this repo is public.
const lane = (over: Partial<Lane> = {}): Lane => ({
  id: "t1",
  kind: "ticket",
  title: "Paint the shed",
  state: "idle",
  domain: "paint",
  firstAt: 0,
  lastAt: 0,
  asks: [],
  segments: [],
  pending: [],
  ...over,
});
const ask = (id: string, start: number, domain?: string | null) => ({
  id,
  text: id,
  origin: "owner",
  start,
  end: null,
  state: "done",
  result: "",
  ...(domain === undefined ? {} : { domain }),
});
const seg = (ask: string, start: number, domain: string | null) => ({
  id: `s-${ask}-${start}`,
  ask,
  start,
  end: start + 10,
  status: "done",
  domain,
  summary: "",
  model: null,
  pictures: [],
  open: null,
});
const pending = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    kind: "planned",
    title: `p${i}`,
    detail: "",
    estimateMs: null,
  }));
const domains = (ids: string[]) =>
  ids.map((id) => ({ id, name: id.toUpperCase(), color: "#123456" }));

describe("laneOpen", () => {
  it("counts running, pending items, or 1 for a to-do with none", () => {
    expect(laneOpen({ pending: [] }, { status: "running" })).toBe(1);
    expect(laneOpen({ pending: pending(2) }, { status: "running" })).toBe(3);
    expect(laneOpen({ pending: [] }, { status: "todo" })).toBe(1);
    expect(laneOpen({ pending: pending(3) }, { status: "todo" })).toBe(3);
    expect(laneOpen({ pending: [] }, { status: "done" })).toBe(0);
  });
});

describe("familiesOf", () => {
  const make = (counts: Record<string, number>) => {
    const lanes: Lane[] = [];
    for (const [d, n] of Object.entries(counts))
      for (let i = 0; i < n; i++) lanes.push(lane({ id: `${d}${i}`, domain: d }));
    return lanes;
  };
  const statuses = (lanes: Lane[], s = "done") =>
    new Map(lanes.map((l) => [l.id, { status: s as "done" }]));

  it("keeps every family when there are 7 or fewer, biggest first", () => {
    const lanes = make({ a: 1, b: 3, c: 2 });
    const f = familiesOf(domains(["a", "b", "c"]), lanes, statuses(lanes), () => true);
    expect(f.list.map((x) => x.key)).toEqual(["b", "c", "a"]);
    expect(f.list.map((x) => x.tasks)).toEqual([3, 2, 1]);
    expect(f.keyOf("a")).toBe("a");
  });

  it("folds the smallest of 9 into Other so 7 chips show", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const lanes = make({ a: 9, b: 8, c: 7, d: 6, e: 5, f: 4, g: 3, h: 2, i: 1 });
    const f = familiesOf(domains(ids), lanes, statuses(lanes), () => true);
    expect(f.list.map((x) => x.key)).toEqual(["a", "b", "c", "d", "e", "f", OTHER]);
    const other = f.list[6];
    expect(other.members).toEqual(["g", "h", "i"]);
    expect(other.tasks).toBe(6);
    expect(other.color).toBe(NEUTRAL);
    expect(f.keyOf("h")).toBe(OTHER);
    expect(f.hue("h")).toBe(NEUTRAL);
  });

  it("ranks by tasks in range only", () => {
    const lanes = make({ a: 3, b: 1 });
    const f = familiesOf(domains(["a", "b"]), lanes, statuses(lanes), (l) => l.domain === "b");
    expect(f.list.map((x) => [x.key, x.tasks])).toEqual([
      ["b", 1],
      ["a", 0],
    ]);
  });

  it("sends tickets with no known family to Other, and leaves Other one slot when 7 families are known", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    const lanes = [
      ...make({ a: 7, b: 6, c: 5, d: 4, e: 3, f: 2, g: 1 }),
      lane({ id: "x", domain: "" }),
    ];
    const f = familiesOf(domains(ids), lanes, statuses(lanes), () => true);
    expect(f.list).toHaveLength(7);
    expect(f.list[6]).toMatchObject({ key: OTHER, tasks: 2, members: ["g"] });
    expect(f.groupOf(lanes[lanes.length - 1])).toBe(OTHER);
  });

  it("counts open work per family and keeps burn queues out of the chips", () => {
    const lanes = [
      lane({ id: "r", domain: "a" }),
      lane({ id: "t", domain: "a", pending: pending(2) }),
      lane({ id: "d", domain: "a" }),
      lane({ id: "burn:gpt", domain: "", source: "burn-queue", pending: pending(5) }),
    ];
    const tasks = new Map([
      ["r", { status: "running" as const }],
      ["t", { status: "todo" as const }],
      ["d", { status: "done" as const }],
      ["burn:gpt", { status: "todo" as const }],
    ]);
    const f = familiesOf(domains(["a"]), lanes, tasks, () => true);
    expect(f.list.map((x) => [x.key, x.open])).toEqual([["a", 3]]);
    expect(f.groupOf(lanes[3])).toBe(BURN);
  });
});

describe("purity", () => {
  it("counts asks by their family, own family first", () => {
    const l = lane({
      domain: "home",
      asks: [
        ask("1", 1, "gantt"),
        ...Array.from({ length: 7 }, (_, i) => ask(`m${i}`, 2 + i, "home")),
        ask("2", 20, "gantt"),
      ],
    });
    const shares = purity(l);
    expect(shares).toEqual([
      { domain: "home", n: 7 },
      { domain: "gantt", n: 2 },
    ]);
    const names: Record<string, string> = { home: "Kitchen and garden", gantt: "Gantt" };
    expect(purityLine(shares, (d) => names[d!])).toBe("Kitchen and garden 7 of 9 asks · Gantt 2");
  });

  it("falls back to the pieces' families, one per ask, when asks carry no domain", () => {
    const l = lane({
      domain: "paint",
      asks: [ask("a", 1), ask("b", 2), ask("c", 3)],
      segments: [
        seg("a", 1, "roof"),
        seg("a", 5, "paint"),
        seg("b", 10, "paint"),
        seg("c", 20, "paint"),
      ],
    });
    expect(purity(l)).toEqual([
      { domain: "paint", n: 2 },
      { domain: "roof", n: 1 },
    ]);
  });

  it("puts own family first even when it is the minority", () => {
    const l = lane({
      domain: "paint",
      asks: [ask("a", 1, "roof"), ask("b", 2, "roof"), ask("c", 3, "paint")],
    });
    expect(purity(l)[0]).toEqual({ domain: "paint", n: 1 });
  });
});

describe("splitFamily", () => {
  const trunk = { kind: "trunk", domain: "paint" };
  const link = (at: number) => ({ from: { lane: "root", at }, to: { lane: "t1", at: at + 1 } });

  it("is off-family when the first ask after the dispatch belongs to another family", () => {
    const l = lane({ domain: "paint", asks: [ask("old", 1, "paint"), ask("new", 50, "roof")] });
    expect(splitFamily(link(40), l, trunk)).toEqual({ family: "roof", off: true });
    expect(splitFamily(link(0), l, trunk)).toEqual({ family: "paint", off: false });
  });

  it("reads the ask's pieces when asks carry no domain, and never flags an unknown family", () => {
    const l = lane({
      domain: "paint",
      asks: [ask("a", 10)],
      segments: [seg("a", 10, "roof")],
    });
    expect(splitFamily(link(5), l, trunk)).toEqual({ family: "roof", off: true });
    const unknown = lane({ domain: "paint", asks: [ask("a", 10, null)] });
    expect(splitFamily(link(5), unknown, trunk)).toEqual({ family: "paint", off: false });
    expect(splitFamily(link(99), unknown, trunk)).toEqual({ family: "paint", off: false });
  });

  it("compares the two rows' families for a ticket-to-ticket split", () => {
    const l = lane({ domain: "paint", asks: [ask("a", 10, "roof")] });
    expect(splitFamily(link(5), l, { kind: "ticket", domain: "garden" })).toEqual({
      family: "paint",
      off: true,
    });
    expect(splitFamily(link(5), l, { kind: "ticket", domain: "paint" })).toEqual({
      family: "paint",
      off: false,
    });
  });
});

describe("strands", () => {
  const strand = (id: string, start: number, end: number | null): Strand => ({
    id,
    kind: "subagent",
    label: id,
    start,
    end,
    status: "done",
    domain: "paint",
  });

  it("packs strands into as few tracks as they need", () => {
    const packed = packStrands(
      [strand("a", 0, 10), strand("b", 5, 15), strand("c", 10, 20), strand("d", 12, null)],
      30,
    );
    expect(packed.map((p) => [p.strand.id, p.track])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 0],
      ["d", 2],
    ]);
  });

  it("finds the widest overlap and where it happens; a touching end is not an overlap", () => {
    expect(widestOverlap([strand("a", 0, 10), strand("b", 10, 20)], 99)).toEqual({ n: 1, at: 5 });
    const w = widestOverlap([strand("a", 0, 30), strand("b", 10, 20), strand("c", 12, null)], 40);
    expect(w.n).toBe(3);
    expect(w.at).toBe(16);
    expect(widestOverlap([], 1).n).toBe(0);
  });
});

describe("widthSteps", () => {
  it("stacks workers at once by family", () => {
    const { steps, max } = widthSteps([
      { start: 0, end: 10, key: "a" },
      { start: 5, end: 15, key: "b" },
      { start: 5, end: 8, key: "a" },
    ]);
    expect(max).toBe(3);
    expect(steps.map((s) => [s.a, s.b, s.n, Object.fromEntries(s.by)])).toEqual([
      [0, 5, 1, { a: 1 }],
      [5, 8, 3, { a: 2, b: 1 }],
      [8, 10, 2, { a: 1, b: 1 }],
      [10, 15, 1, { b: 1 }],
    ]);
  });
});

describe("inkFor", () => {
  it("picks dark ink on light hues and light ink on dark ones", () => {
    expect(inkFor("#d7bf31")).toBe("#2b2118"); // yellow
    expect(inkFor("#2ed42b")).toBe("#2b2118"); // bright green
    expect(inkFor("#322ad3")).toBe("#fffaf0"); // blue
    expect(inkFor("#24349a")).toBe("#fffaf0"); // navy
  });
});

describe("hexOr", () => {
  it("takes a skin colour only when it is #rrggbb", () => {
    expect(hexOr(" #182224 ", "#fcf7ed")).toBe("#182224");
    expect(hexOr("", "#fcf7ed")).toBe("#fcf7ed");
    expect(hexOr("var(--surface)", "#fcf7ed")).toBe("#fcf7ed");
  });
});
