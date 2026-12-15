/**
 * A synthetic mega-chat Gantt feed (contract 1 + the 2026-12-11 evening additions) for the chart's pictures.
 * Made-up chats only: no real feed comes to this machine and this repo is public.
 *
 *   feedFor(area, now, { old })  area: "orbis" (7 families) | "nine" (9 families, folds into Other)
 *   old: true strips every new field (asks[].domain, evidence, links reason/title, strands), as an old snapshot.
 */
const H = 3600e3,
  M = 60e3;
const PALETTE = [
  "#2ed42b",
  "#322ad3",
  "#d7bf31",
  "#3ad5a2",
  "#2bb6d6",
  "#618a2e",
  "#d22fd6",
  "#a26a20",
  "#24349a",
];

function rng(seed) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

const ORBIS = [
  ["move", "OrbisMove", 5],
  ["vision", "OrbisVision", 4],
  ["plc", "PLC and machines", 3],
  ["mail", "Mail and presentations", 3],
  ["inv", "Invoices", 3],
  ["travel", "Travel", 1],
  ["hire", "Hiring", 1],
];
const NINE = [
  ["ui", "Tinker UI", 5],
  ["gantt", "Gantt", 4],
  ["mem", "Memory", 3],
  ["burn", "Token burners", 3],
  ["voice", "Voice", 2],
  ["guard", "Guards", 2],
  ["mail", "Mail", 1],
  ["docs", "Bible", 1],
  ["phone", "Phone", 1],
];
const TITLES = {
  move: [
    "OrbisMove app release",
    "OrbisMove route planner",
    "OrbisMove driver login",
    "OrbisMove map tiles",
    "OrbisMove offline sync",
  ],
  vision: [
    "OrbisVision camera rig",
    "OrbisVision defect model",
    "OrbisVision dashboard",
    "OrbisVision labelling",
  ],
  plc: ["PLC line 3 retrofit", "Press 2 alarms", "Machine OEE report"],
  mail: ["Board deck December", "Client mail triage", "Fair presentation"],
  inv: ["Invoices November", "Supplier invoice check", "VAT quarter"],
  travel: ["Trip to Milan"],
  hire: ["Hiring a PLC tech"],
  ui: ["Rail cards", "Chat head", "Phone sheet", "Pending panel", "Tab drag"],
  gantt: ["Area feed", "Gantt families", "Gantt phone", "Burn rows"],
  mem: ["Memory search", "Recall ranking", "Centroid store"],
  burn: ["GPT lane", "Grok lane", "Claude burner"],
  voice: ["Wake word", "TTS queue"],
  guard: ["Amygdala holds", "Commit guard"],
  docs: ["Bible sweep"],
  phone: ["Phone back key"],
};

export function feedFor(area, now, { old = false } = {}) {
  const fams = area === "nine" ? NINE : ORBIS;
  const r = rng(area === "nine" ? 99 : 7);
  const domains = fams.map(([id, name], i) => ({
    id,
    name,
    what: name + " work",
    color: PALETTE[i],
    workedMs: 0,
  }));
  const from = now - 7 * 24 * H;
  const lanes = [],
    links = [];
  const trunk = {
    id: `agent:main:tinker:${area}-root`,
    kind: "trunk",
    title: area === "nine" ? "TinkerClaw" : "ORBIS",
    state: "running",
    domain: fams[0][0],
    firstAt: from,
    lastAt: now,
    asks: [],
    segments: [],
    pending: [],
  };
  lanes.push(trunk);
  let n = 0;
  const other = (fam) =>
    fams[(fams.findIndex((f) => f[0] === fam) + 1 + Math.floor(r() * 3)) % fams.length][0];
  for (const [fam, , count] of fams) {
    for (let k = 0; k < count; k++, n++) {
      const id = `agent:main:tinker:${area}-${fam}-${k}`,
        title = TITLES[fam][k] ?? `${fam} ${k}`;
      // State plan: every 6th to do, every 5th running, every 7th failed, the rest done.
      const kind = n % 6 === 5 ? "todo" : n % 5 === 1 ? "running" : n % 7 === 3 ? "failed" : "done";
      const drift = n % 4 === 2; // some tickets drift into another family
      const asksN = 2 + Math.floor(r() * 7);
      const start0 = from + (0.4 + r() * 5.8) * 24 * H;
      const lane = {
        id,
        kind: "ticket",
        title,
        state: kind === "running" ? "running" : "idle",
        domain: fam,
        firstAt: start0,
        lastAt: null,
        asks: [],
        segments: [],
        pending: [],
      };
      let t = start0;
      const driftFam = other(fam);
      for (let a = 0; a < asksN; a++) {
        const askFam = drift && a >= asksN - 2 ? driftFam : fam;
        const ask = {
          id: `${id}#a${a}`,
          text: `Ask ${a + 1} about ${title}`,
          origin: a ? "owner" : "butler",
          start: t,
          end: null,
          state: "done",
          result: "",
        };
        if (!old) ask.domain = askFam;
        lane.asks.push(ask);
        if (kind === "todo") continue;
        const pieces = 1 + (r() < 0.4 ? 1 : 0);
        for (let p = 0; p < pieces; p++) {
          const len = (25 + r() * 100) * M;
          const last = a === asksN - 1 && p === pieces - 1;
          const end = kind === "running" && last ? null : t + len;
          const seg = {
            id: `${id}#s${a}.${p}`,
            ask: ask.id,
            start: t,
            end: end == null ? null : Math.min(end, now - 2 * M),
            status: last && kind === "failed" ? "failed" : end == null ? "running" : "done",
            domain: askFam,
            summary: `Piece ${p + 1} of ask ${a + 1}`,
            summarySource: "record",
            model: "claude-opus-5-5",
            turns: 2,
            pictures: [],
            open: { session: id, turn: `t${a}` },
            cues:
              last && n % 3 === 0
                ? [
                    {
                      kind: ["commit", "deploy", "document", "merge"][n % 4],
                      at: t + len - M,
                      label: "x",
                      ref: null,
                    },
                  ]
                : [],
          };
          if (!old && (a + p + n) % 5 === 0) seg.evidence = "transcript";
          lane.segments.push(seg);
          t += len + (2 + r() * 20) * M;
        }
        // Some asks wait an hour or more (folded idle gaps).
        if (r() < 0.25) t += (1 + r() * 6) * H;
        ask.end = t;
      }
      // Keep everything in the past; a running ticket's last piece started 40 min ago and runs to now.
      const segs = lane.segments,
        lastEnd = segs.length ? Math.max(...segs.map((s) => s.end ?? s.start)) : t;
      let shift = 0;
      if (kind === "running") shift = now - 40 * M - segs[segs.length - 1].start;
      else if (lastEnd > now - 10 * M) shift = now - 10 * M - lastEnd;
      if (shift) {
        for (const x of lane.asks) {
          x.start += shift;
          if (x.end != null) x.end += shift;
        }
        for (const s of segs) {
          s.start += shift;
          if (s.end != null) s.end += shift;
          for (const c of s.cues) c.at += shift;
        }
        t += shift;
      }
      const start = segs.length ? segs[0].start : lane.asks[0].start;
      lane.firstAt = start;
      lane.lastAt = kind === "todo" ? null : Math.min(t, now);
      if (kind === "todo" || n % 4 === 1)
        lane.pending.push({
          kind: n % 8 === 1 ? "owner" : "planned",
          title: `Next: ${title.toLowerCase()} step`,
          detail: "Planned step",
          estimateMs: (1 + (n % 3)) * H,
          schedule: "unscheduled",
        });
      // The butler splits it off and (unless running or to do) the ticket reports back.
      const dispatch = {
        id: `d-${id}`,
        kind: "dispatch",
        from: { lane: trunk.id, at: start - 3 * M },
        to: { lane: id, at: start - 2 * M },
        group: null,
        note: `Sent to ${title}: "Please handle ${title.toLowerCase()} for the owner today."`,
        evidence: "record",
      };
      if (!old && n % 2 === 0)
        dispatch.reason = `Reused ${title}: it already holds the ${fam} context; the ask is ${fam} work.`;
      // An off-family split: the first ask after the dispatch belongs to another family.
      if (n % 9 === 4) {
        lane.asks[0].domain = old ? undefined : driftFam;
        if (old) delete lane.asks[0].domain;
        for (const s of lane.segments) if (s.ask === lane.asks[0].id) s.domain = driftFam;
        if (!old)
          dispatch.reason = `Sent to ${title} although the ask is ${driftFam} work: no ${driftFam} ticket was free.`;
      }
      if (kind !== "todo") links.push(dispatch);
      if (kind === "done" || kind === "failed") {
        const rep = {
          id: `r-${id}`,
          kind: "report",
          from: { lane: id, at: lane.lastAt },
          to: { lane: trunk.id, at: lane.lastAt + 2 * M },
          group: null,
          note: `${title} reported back: finished the ${title.toLowerCase()}.`,
          evidence: "record",
        };
        if (!old) rep.title = `${title}: done, ${asksN} asks answered`;
        links.push(rep);
      }
      // Parallel work: sub-agents and long jobs on a few tickets.
      if (!old && lane.segments.length && (n % 5 === 1 || n % 5 === 3)) {
        const s0 = lane.segments[0].start;
        const live = kind === "running";
        lane.strands = [
          {
            id: `${id}#k1`,
            kind: "subagent",
            label: "L-draft-tests",
            start: s0 + 5 * M,
            end: s0 + 70 * M,
            status: "done",
            domain: fam,
          },
          {
            id: `${id}#k2`,
            kind: "subagent",
            label: "L-review-diff",
            start: s0 + 20 * M,
            end: s0 + 55 * M,
            status: n % 5 === 1 ? "failed" : "done",
            domain: fam,
          },
          {
            id: `${id}#k3`,
            kind: "longjob",
            label: "Render pictures (Opus on the build machine)",
            start: s0 + 30 * M,
            end: live ? null : s0 + 95 * M,
            status: live ? "running" : "done",
            domain: fam,
          },
        ];
        if (n % 5 === 1)
          lane.strands.push({
            id: `${id}#k4`,
            kind: "subagent",
            label: "L-land-docs",
            start: s0 + 40 * M,
            end: s0 + 60 * M,
            status: "cut",
            domain: fam,
          });
      }
      lanes.push(lane);
    }
  }
  // A ticket→ticket split across families (the first two families).
  const a = lanes.find(
      (l) => l.domain === fams[0][0] && l.segments.length && l.state !== "running",
    ),
    b = lanes.find((l) => l.domain === fams[2][0] && l.segments.length && l.state !== "running");
  if (a && b) {
    const lk = links.find((k) => k.kind === "dispatch" && k.to.lane === b.id);
    if (lk) {
      lk.from = {
        lane: a.id,
        at: Math.min(a.segments[0].start + 10 * M, b.segments[0].start - M),
      };
      lk.note = `Sent to ${b.title} from ${a.title}: "Check the machine side of this."`;
    }
  }
  // An old quiet ticket (only before the range) and a burn queue.
  lanes.push({
    id: `agent:main:tinker:${area}-quiet`,
    kind: "ticket",
    title: "Old archive cleanup",
    state: "asleep",
    domain: fams[1][0],
    firstAt: from - 9 * 24 * H,
    lastAt: from - 8 * 24 * H,
    asks: [],
    segments: [],
    pending: [],
  });
  lanes.push({
    id: "burn:gpt",
    kind: "ticket",
    source: "burn-queue",
    title: "GPT burn queue",
    state: "idle",
    domain: "",
    firstAt: null,
    lastAt: null,
    asks: [],
    segments: [],
    pending: [1, 2, 3].map((i) => ({
      kind: "planned",
      title: `Code review ${i}`,
      detail: "Queued burn job",
      estimateMs: null,
      schedule: "unscheduled",
    })),
  });
  // The butler's spine: from its first dispatch to now.
  trunk.segments.push({
    id: "trunk#s",
    ask: "",
    start: Math.min(...links.map((k) => k.from.at)) - 10 * M,
    end: null,
    status: "running",
    domain: fams[0][0],
    summary: "",
    summarySource: "none",
    model: null,
    turns: 1,
    pictures: [],
    open: { session: trunk.id, turn: null },
  });
  const running = lanes.filter((l) => l.state === "running").length;
  return {
    contract: 1,
    area: { name: area === "nine" ? "TinkerClaw" : "ORBIS" },
    range: { from, to: now },
    domains,
    lanes,
    links,
    planCoverage: { registered: 1, readable: 1 },
    totals: {
      running,
      waitingOwner: 1,
      pending: lanes.reduce((x, l) => x + l.pending.length, 0),
      done: lanes.filter((l) => l.state === "idle" && l.segments.length).length,
    },
  };
}
