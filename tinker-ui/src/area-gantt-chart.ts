import "./area-gantt-chart.css";

type Picture = { at: number; url: string; title: string };
type Cue = { kind: string; at: number; label: string; ref: string | null };
type Segment = {
  id: string;
  ask: string;
  start: number;
  end: number | null;
  status: string;
  domain: string;
  summary: string;
  model: string | null;
  pictures: Picture[];
  cues?: Cue[];
  open: { session: string; turn: string | null } | null;
};
type Ask = {
  id: string;
  text: string;
  origin: string;
  start: number;
  end: number | null;
  state: string;
  result: string;
};
type Lane = {
  id: string;
  kind: string;
  parent?: string;
  childKind?: string;
  title: string;
  state: string;
  domain: string;
  firstAt: number;
  lastAt: number;
  asks: Ask[];
  segments: Segment[];
  pending: {
    kind: string;
    title: string;
    detail: string;
    estimateMs: number | null;
    schedule?: "dated" | "unscheduled";
    startAt?: number | null;
    endAt?: number | null;
    notBeforeAt?: number | null;
  }[];
};
type Feed = {
  planCoverage?: { registered: number; readable: number };
  contract: number;
  area: { name: string };
  range: { from: number; to: number };
  domains: { id: string; name: string; color: string; what: string; workedMs: number }[];
  lanes: Lane[];
  links: {
    kind: string;
    from: { lane: string; at: number };
    to: { lane: string; at: number };
    note: string;
    evidence: string;
    group: string | null;
  }[];
  totals: { running: number; waitingOwner: number; pending: number; done: number };
};
export function planNotice(coverage: Feed["planCoverage"], count: number) {
  if (!coverage) return "Plan coverage unavailable.";
  if (coverage.readable < coverage.registered) return "Some registered plans are unavailable.";
  if (!count)
    return coverage.registered
      ? "No upcoming work in the registered plans."
      : "No registered plan for this area.";
  return "";
}
const minute = 60000;
const span = (ms: number) =>
  ms < minute
    ? " <1 min"
    : ms < 60 * minute
      ? `${Math.round(ms / minute)} min`
      : `${+(ms / (60 * minute)).toFixed(1)} h`;
const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
export function planDates(p: Lane["pending"][number]) {
  const dates = [
    p.startAt != null && `Starts ${when(p.startAt)}`,
    p.endAt != null && `Ends ${when(p.endAt)}`,
  ].filter(Boolean);
  return [
    dates.join(" · ") || "Unscheduled",
    p.notBeforeAt != null && `Not before ${when(p.notBeforeAt)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
// Like gantt.py: compress unworked gaps over forty minutes; keep an independent forecast track.
export function foldedScale(from: number, to: number, work: [number, number][]) {
  const bands: { a: number; b: number; x: number; w: number; fold: boolean }[] = [];
  let cursor = from,
    total = 0;
  function add(a: number, b: number, idle: boolean) {
    if (b <= a) return;
    const fold = idle && b - a > 40 * minute,
      w = fold ? 5 * minute : b - a;
    bands.push({ a, b, x: total, w, fold });
    total += w;
  }
  for (const [s, e] of work.sort((a, b) => a[0] - b[0])) {
    if (e <= cursor || s >= to) continue;
    const a = Math.max(cursor, s),
      b = Math.min(to, e);
    add(cursor, a, true);
    add(a, b, false);
    cursor = b;
  }
  add(cursor, to, true);
  function x(t: number) {
    let lo = 0,
      hi = bands.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (bands[m].b < t) lo = m + 1;
      else hi = m;
    }
    const b = bands[lo];
    return b ? (b.x + (Math.max(0, t - b.a) / (b.b - b.a)) * b.w) / total : 1;
  }
  return { x, bands };
}
// One bar per task (the architect 2026-12-11 12:31): what was done, what is still to do, and where the
// butler split work off and merged it back, with the reason for each split. Pictures stay out of it.
type Link = Feed["links"][number];
export type Task = {
  status: "running" | "done" | "todo" | "failed";
  start: number | null;
  end: number;
  why: string;
  split: Link | null;
  merge: Link | null;
  rounds: number;
  turns: number;
  worked: number;
  outcome: string | null;
  counts: Record<string, number>;
  models: string[];
  open: Segment["open"];
};
const OUTCOMES = ["deploy", "merge", "commit", "document"];
// The request behind a split, cut to one sentence: the quoted request when the brief quotes one, else
// the brief without its "who, when:" lead-in.
export function whyLine(text: string) {
  let t = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^Sent to [^:]{1,80}:\s*/, "");
  const quoted = t.match(/["\u201c]([^"\u201d]{8,})/);
  t = quoted ? quoted[1] : t.replace(/^[^:"]{0,60}?\d{1,2}:\d{2}[^:]*:\s*/, "");
  const sentence = t.match(/^(.{20,}?[.!?])(\s|$)/);
  if (sentence) t = sentence[1];
  return t.length > 140 ? t.slice(0, 139).trimEnd() + "\u2026" : t;
}
export function taskOf(l: Lane, links: Link[], now: number): Task {
  const segs = [...l.segments].sort((a, b) => a.start - b.start),
    last = segs[segs.length - 1],
    running = l.state === "running" || segs.some((s) => s.end == null),
    splits = links
      .filter((k) => k.kind === "dispatch" && k.to.lane === l.id)
      .sort((a, b) => a.from.at - b.from.at),
    merges = links
      .filter((k) => k.kind === "report" && k.from.lane === l.id)
      .sort((a, b) => a.to.at - b.to.at),
    counts: Record<string, number> = {};
  for (const s of segs) {
    for (const c of s.cues ?? []) counts[c.kind] = (counts[c.kind] ?? 0) + 1;
    if (s.pictures.length) counts.picture = (counts.picture ?? 0) + s.pictures.length;
  }
  const brief =
    splits[0]?.note ??
    l.asks.find((a) => ["butler", "owner"].includes(a.origin) && !a.text.startsWith(">>"))?.text ??
    "";
  return {
    status: running
      ? "running"
      : // To do = asked for and not started; a chat nobody asked anything of is not a task.
        !segs.length &&
          l.lastAt == null &&
          l.state !== "asleep" &&
          (l.asks.length || l.pending.length)
        ? "todo"
        : last && ["failed", "cut"].includes(last.status)
          ? "failed"
          : "done",
    start: segs.length ? segs[0].start : null,
    end: running ? now : Math.max(0, ...segs.map((s) => s.end ?? now)),
    why: whyLine(brief),
    split: splits[0] ?? null,
    merge: running ? null : (merges[merges.length - 1] ?? null),
    rounds: splits.length,
    turns: segs.length,
    worked: segs.reduce((n, s) => n + ((s.end ?? now) - s.start), 0),
    outcome: OUTCOMES.find((k) => counts[k]) ?? null,
    counts,
    models: [...new Set(segs.map((s) => s.model).filter((m): m is string => !!m))],
    open: last?.open ?? null,
  };
}
export function outcomeLine(counts: Record<string, number>) {
  return [...OUTCOMES, "picture"]
    .filter((k) => counts[k])
    .map((k) => `${counts[k]} ${k}${counts[k] > 1 ? "s" : ""}`)
    .join(" \u00b7 ");
}
// The icon at the end of a task bar: the strongest thing it produced, proved by a recorded result.
const CUE_ICONS: Record<string, string> = {
  commit:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 8h4M11 8h4"/><circle cx="8" cy="8" r="3"/></svg>',
  merge:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="3" r="1.6"/><circle cx="4" cy="13" r="1.6"/><circle cx="12" cy="8" r="1.6"/><path d="M4 4.6v6.8M4 5.5c0 2.5 2 2.5 6.4 2.5"/></svg>',
  deploy:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l3.5 4H9.5v4h-3V6H4.5z"/><path d="M3 13h10"/></svg>',
  document:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5l3 3v10H4z"/><path d="M9 1.5v3h3M6 8.5h4M6 11h4"/></svg>',
};
export function cueIcon(kind: string) {
  const i = document.createElement("i");
  i.className = "ag-cue-icon " + kind;
  i.innerHTML = CUE_ICONS[kind] ?? "";
  return i;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}
export function mountAreaGantt(
  host: HTMLElement,
  areaId: string,
  openSession: (session: string, turn: string | null) => void,
): () => void {
  const root = el("section", "ag-chart"),
    tip = el("aside", "ag-tip");
  tip.hidden = true;
  host.append(root);
  document.body.append(tip);
  let data: Feed | undefined,
    preset = "week",
    sort = "recent",
    quiet = false,
    zoom = 1,
    offset = 0,
    aborted = false,
    seq = 0,
    ctrl: AbortController | undefined,
    frame = 0;
  // On a touch screen a tap shows a bar's card and a second tap opens its chat; Back closes an open card first.
  let lastPointer = "mouse",
    tipFor: Element | null = null;
  root.addEventListener(
    "pointerdown",
    (e) => {
      lastPointer = e.pointerType;
      if (tipFor && !tipFor.contains(e.target as Node)) hide();
    },
    true,
  );
  root.addEventListener("keydown", () => (lastPointer = "key"), true);
  const back = (event: Event) => {
    if (tip.hidden) return;
    hide();
    event.preventDefault();
  };
  window.addEventListener("area-gantt-back", back);
  const expanded = new Set<string>();
  let drag: { x: number; offset: number; width: number; range: number } | null = null,
    suppress = false;
  const hide = () => {
    tip.hidden = true;
    tipFor = null;
  };
  function card(
    target: Element,
    title: string,
    lines: string[],
    click?: () => void,
    extra: () => HTMLElement[] = () => [],
  ) {
    const show = (x: number, y: number) => {
      tip.replaceChildren(
        el("strong", "", title),
        ...lines.filter(Boolean).map((s) => el("div", "", s)),
        ...extra(),
      );
      tip.hidden = false;
      tipFor = target;
      tip.style.left = Math.max(4, Math.min(innerWidth - tip.offsetWidth - 6, x + 12)) + "px";
      tip.style.top = Math.max(4, Math.min(innerHeight - tip.offsetHeight - 6, y + 12)) + "px";
    };
    const below = () => {
      const r = target.getBoundingClientRect();
      show(r.left, r.bottom);
    };
    target.addEventListener("pointerenter", (e) => {
      const p = e as PointerEvent;
      if (p.pointerType !== "touch") show(p.clientX, p.clientY);
    });
    target.addEventListener("pointerleave", (e) => {
      if ((e as PointerEvent).pointerType !== "touch") hide();
    });
    target.addEventListener("focus", () => {
      if (lastPointer !== "touch") below();
    });
    target.addEventListener("blur", () => {
      if (lastPointer !== "touch") hide();
    });
    target.addEventListener("click", () => {
      if (suppress) return;
      if (lastPointer === "touch" && tipFor !== target) {
        below();
        const lane = (target as HTMLElement).dataset.lane;
        root.querySelectorAll(".ag-overlay .hot").forEach((e) => e.classList.remove("hot"));
        if (lane)
          root
            .querySelectorAll(`.ag-overlay [data-lane="${CSS.escape(lane)}"]`)
            .forEach((e) => e.classList.add("hot"));
        return;
      }
      click?.();
    });
  }
  const button = (txt: string, fn: () => void, active = false) => {
    const b = el("button", active ? "selected" : "", txt);
    b.type = "button";
    b.onclick = fn;
    return b;
  };
  async function load() {
    const n = ++seq;
    ctrl?.abort();
    ctrl = new AbortController();
    try {
      const r = await fetch(`/api/gantt/area/${encodeURIComponent(areaId)}?range=${preset}`, {
        signal: ctrl.signal,
        credentials: "same-origin",
        mode: "same-origin",
        headers: { "X-Tinker-Action": "gantt-area" },
        cache: "no-store",
      });
      if (!r.ok) throw Error("Timeline unavailable");
      const d: Feed = await r.json();
      if (d.contract !== 1 || !Array.isArray(d.lanes)) throw Error("Timeline unavailable");
      if (n === seq && !aborted) {
        data = d;
        draw();
      }
    } catch (e) {
      if (n !== seq || aborted) return;
      if (!(e instanceof DOMException && e.name === "AbortError"))
        console.error("Area timeline", e);
      data = undefined;
      root.replaceChildren();
      hide();
      const err = el("p", "ag-error", "Timeline unavailable. ");
      err.append(button("Retry", load));
      root.prepend(err);
    }
  }
  function draw() {
    if (!data) return;
    const d = data,
      now = Date.now(),
      end = Math.max(d.range.from + 1, d.range.to, ...(d.totals.running ? [now] : [])),
      range = end - d.range.from,
      width = range / zoom;
    offset = Math.max(0, Math.min(range - width, offset));
    const to = end - offset,
      from = to - width;
    const old = root.querySelector(".ag-scroll")?.scrollTop || 0;
    hide();
    root.replaceChildren();
    const head = el("header", "ag-head");
    head.append(el("small", "", "WORK HISTORY"), el("h2", "", d.area.name));
    const metrics = el("div", "ag-metrics");
    for (const [v, k] of [
      [d.totals.running, "Running now"],
      [d.totals.waitingOwner, "Waiting for you"],
      [d.totals.pending, "Pending"],
      [d.totals.done, "Done"],
    ]) {
      const m = el("span");
      m.append(el("b", "", String(v)), document.createTextNode(String(k)));
      metrics.append(m);
    }
    head.append(metrics);
    root.append(head);
    const phone = document.body.classList.contains("phone");
    const domains = new Map(d.domains.map((v) => [v.id, v])),
      key = el("div", "ag-key");
    for (const [k, t] of [
      ["done", "Done"],
      ["running", "Running"],
      ["todo", "To do"],
      ["split", "Split off by the butler"],
      ["merge", "Merged back"],
    ]) {
      const item = el("span", "ag-key-" + k);
      item.append(el("i"), document.createTextNode(t));
      key.append(item);
    }
    root.append(key);
    const tools = el("nav", "ag-tools");
    for (const [k, t] of [
      ["today", "Today"],
      ["3d", "3 days"],
      ["week", "Week"],
      ["all", "All"],
    ])
      tools.append(
        button(
          t,
          () => {
            preset = k;
            offset = 0;
            zoom = 1;
            void load();
          },
          k === preset,
        ),
      );
    const sel = el("select");
    sel.ariaLabel = "Sort tasks";
    for (const [k, t] of [
      ["recent", "Recent first"],
      ["start", "By start"],
    ]) {
      const o = el("option", "", t);
      o.value = k;
      sel.append(o);
    }
    sel.value = sort;
    sel.onchange = () => {
      sort = sel.value;
      draw();
    };
    if (phone) {
      const zoomBy = (f: number) => () => {
        const z = Math.max(1, Math.min(512, zoom * f));
        offset += (width - range / z) / 2;
        zoom = z;
        draw();
      };
      const out = button("\u2212", zoomBy(1 / 1.6)),
        inn = button("+", zoomBy(1.6));
      out.ariaLabel = "Zoom out";
      inn.ariaLabel = "Zoom in";
      tools.append(sel, out, inn, el("small", "", "Drag to pan \u00b7 tap a bar"));
    } else tools.append(sel, el("small", "", "Wheel to zoom \u00b7 drag to pan"));
    root.append(tools);
    const notice = planNotice(
      d.planCoverage,
      d.lanes.reduce((n, l) => n + l.pending.filter((p) => p.kind === "planned").length, 0),
    );
    if (notice) root.append(el("p", "ag-plan-notice", notice));
    const work: [number, number][] = [];
    for (const l of d.lanes) for (const s of l.segments) work.push([s.start, s.end ?? now]);
    const scale = foldedScale(from, to, work),
      x = (t: number) => scale.x(t) * 100;
    const tasks = new Map(d.lanes.map((l) => [l.id, taskOf(l, d.links, now)]));
    const rows: Lane[] = [],
      children = new Map<string, Lane[]>(),
      shows = (t: Task) => t.start != null && t.start <= to && t.end >= from;
    for (const l of d.lanes)
      if (l.parent) {
        const a = children.get(l.parent) || [];
        a.push(l);
        children.set(l.parent, a);
      }
    const add = (l: Lane) => {
      rows.push(l);
      if (expanded.has(l.id)) children.get(l.id)?.forEach(add);
    };
    // Running first, then work not started, then what is done.
    const order = { running: 0, todo: 1, failed: 2, done: 2 };
    const tickets = d.lanes
      .filter((l) => l.kind === "ticket")
      .sort((a, b) => {
        const ta = tasks.get(a.id)!,
          tb = tasks.get(b.id)!;
        return (
          order[ta.status] - order[tb.status] ||
          (sort === "start" ? (ta.start ?? 0) - (tb.start ?? 0) : tb.end - ta.end)
        );
      });
    d.lanes.filter((l) => l.kind === "trunk").forEach(add);
    let hidden = 0;
    for (const l of tickets) {
      const t = tasks.get(l.id)!;
      if (!shows(t) && t.status !== "todo" && !l.pending.length) {
        hidden++;
        if (!quiet) continue;
      }
      add(l);
    }
    const scroll = el("div", "ag-scroll"),
      board = el("div", "ag-board");
    scroll.append(board);
    root.append(scroll);
    const row = (label: HTMLElement) => {
      const r = el("div", "ag-row"),
        track = el("div", "ag-track"),
        future = el("div", "ag-future");
      r.append(label, track, future);
      board.append(r);
      return { r, track, future };
    };
    const axis = row(el("small", "ag-label", phone ? "TASK" : "TASK \u00b7 WHY IT WAS SPLIT OFF"));
    axis.r.classList.add("ag-axis");
    const tickCount = Math.max(2, Math.floor(axis.track.clientWidth / (phone ? 80 : 125)));
    const nearNow = now >= from && Math.abs(now - to) < minute;
    for (let n = 0; n <= tickCount; n++) {
      const pos = n / tickCount;
      let low = from,
        high = to;
      for (let j = 0; j < 40; j++) {
        const mid = (low + high) / 2;
        if (scale.x(mid) < pos) low = mid;
        else high = mid;
      }
      const tick = el(
        "small",
        "ag-tick",
        n === tickCount && nearNow
          ? "NOW"
          : phone
            ? new Date(Math.round(high)).toLocaleString(
                undefined,
                width > 36 * 60 * minute
                  ? { month: "short", day: "numeric" }
                  : { hour: "2-digit", minute: "2-digit" },
              )
            : when(Math.round(high)),
      );
      tick.style.left = pos * 100 + "%";
      tick.style.transform = `translateX(${-pos * 100}%)`;
      axis.track.append(tick);
    }
    axis.future.textContent = phone ? "TO DO" : "TO DO NEXT";
    const maxPlan = Math.max(
      1,
      ...rows.map((l) => l.pending.reduce((a, p) => a + (p.estimateMs || 0), 0)),
    );
    const ns = "http://www.w3.org/2000/svg",
      svg = document.createElementNS(ns, "svg");
    const clip = (t: number) => Math.max(0, Math.min(100, x(Math.max(from, Math.min(to, t)))));
    for (const l of rows) {
      const kids = children.get(l.id),
        t = tasks.get(l.id)!,
        trunk = l.kind === "trunk",
        label = button(
          `${kids?.length ? (expanded.has(l.id) ? "\u25be " : "\u25b8 ") : ""}${l.title}`,
          () => {
            if (kids?.length) {
              expanded.has(l.id) ? expanded.delete(l.id) : expanded.add(l.id);
              draw();
            } else if (t.open) openSession(t.open.session, t.open.turn);
          },
        );
      label.className = "ag-label";
      label.append(
        el(
          "small",
          "",
          trunk ? "The butler: splits work into tasks and merges the results" : t.why || l.state,
        ),
      );
      let cell: HTMLElement = label;
      if (kids?.some((child) => child.childKind === "phase")) {
        cell = el("div", "ag-board-owner");
        const link = el("a", "ag-board-link", "Open build board");
        link.href = `/api/gantt/view?${new URLSearchParams({ session: l.id })}`;
        link.target = "_blank";
        link.rel = "noopener";
        cell.append(label, link);
      }
      const { r, track, future } = row(cell);
      r.onpointerenter = () =>
        svg
          .querySelectorAll(`[data-lane="${CSS.escape(l.id)}"]`)
          .forEach((e) => e.classList.add("hot"));
      r.onpointerleave = () =>
        svg.querySelectorAll(".hot").forEach((e) => e.classList.remove("hot"));
      r.classList.toggle("ag-child", l.kind === "child");
      r.classList.toggle("ag-trunk", trunk);
      if (trunk) {
        if (shows(t)) {
          const spine = el("i", "ag-spine");
          spine.style.left = clip(t.start!) + "%";
          spine.style.width = clip(t.end) - clip(t.start!) + "%";
          track.append(spine);
        }
      } else if (t.start != null && shows(t)) {
        const v = domains.get(l.domain),
          b = el("button", "ag-task " + t.status);
        b.type = "button";
        b.ariaLabel = `${l.title}: ${t.status}`;
        b.dataset.lane = l.id;
        b.style.left = clip(t.start) + "%";
        b.style.width = clip(t.end) - clip(t.start) + "%";
        if (t.outcome) {
          const icon = cueIcon(t.outcome);
          icon.classList.add("ag-outcome");
          b.append(icon);
        }
        track.append(b);
        card(
          b,
          l.title,
          [
            t.why,
            `${when(t.start)} \u2192 ${t.status === "running" ? "now" : when(t.end)} \u00b7 ${span(t.worked)} of work in ${t.turns} turn${t.turns === 1 ? "" : "s"}`,
            t.rounds > 1 ? `Sent back to work ${t.rounds} times by the butler` : "",
            outcomeLine(t.counts),
            t.models.join(", "),
          ],
          t.open ? () => openSession(t.open!.session, t.open!.turn) : undefined,
          () => {
            if (!v) return [];
            const chip = el("div", "ag-tip-domain", v.name);
            chip.style.setProperty("--ink", v.color);
            return [chip];
          },
        );
      }
      for (const p of l.pending) {
        const b = el("button", "ag-pending " + p.kind, p.title);
        if (p.estimateMs) b.style.width = (100 * p.estimateMs) / maxPlan + "%";
        future.append(b);
        card(b, p.title, [
          p.detail,
          p.kind === "planned" ? planDates(p) : "",
          p.estimateMs != null ? "Estimate " + span(p.estimateMs) : p.kind,
        ]);
      }
      if (t.status === "todo" && !l.pending.length)
        future.append(el("span", "ag-pending todo", "Not started"));
    }
    const overlay = el("div", "ag-overlay");
    board.append(overlay);
    for (const b of scale.bands.filter((b) => b.fold)) {
      const fold = el("i", "ag-fold");
      fold.style.left = x(b.a) + "%";
      fold.style.width = x(b.b) - x(b.a) + "%";
      overlay.append(fold);
    }
    if (now >= from && now <= to + minute) {
      const mark = el("i", "ag-now");
      mark.style.left = x(now) + "%";
      if (!nearNow) mark.append(el("b", "ag-now-label", "NOW"));
      overlay.append(mark);
    }
    // One split curve from the butler to the start of each task, one merge curve from its end back.
    overlay.append(svg);
    const indexes = new Map(rows.map((l, i) => [l.id, i]));
    const w = axis.track.clientWidth,
      px = (t: number) => (w * x(t)) / 100,
      inside = (t: number) => t >= from && t <= to;
    const curve = (lane: string, kind: string, d: string, title: string, lines: string[]) => {
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", kind);
      path.dataset.lane = lane;
      svg.append(path);
      card(path, title, lines);
    };
    const node = (kind: string, cx: number, cy: number) => {
      const c = document.createElementNS(ns, "circle");
      c.setAttribute("cx", String(cx));
      c.setAttribute("cy", String(cy));
      c.setAttribute("r", "3.5");
      c.setAttribute("class", kind);
      svg.append(c);
    };
    for (const l of rows) {
      const t = tasks.get(l.id)!,
        at = indexes.get(l.id)!,
        y = at * 46 + 23;
      if (t.start == null || !shows(t)) continue;
      const s = t.split,
        from_ = s && indexes.get(s.from.lane);
      if (s && from_ != null && inside(s.from.at)) {
        const sx = px(s.from.at),
          sy = from_ * 46 + 23,
          ex = px(Math.max(from, t.start));
        curve(
          l.id,
          "split",
          `M${sx} ${sy} C${sx} ${y},${sx} ${y},${ex} ${y}`,
          `Split off: ${l.title}`,
          [t.why, when(s.from.at)],
        );
        node("split", sx, sy);
      }
      const m = t.merge,
        to_ = m && indexes.get(m.to.lane);
      if (m && to_ != null && inside(m.to.at)) {
        const sx = px(Math.min(to, t.end)),
          ex = px(m.to.at),
          ey = to_ * 46 + 23;
        curve(
          l.id,
          "merge",
          `M${sx} ${y} C${ex} ${y},${ex} ${y},${ex} ${ey}`,
          `Merged back: ${l.title}`,
          [
            whyLine(m.note.replace(/^.*?reported back:\s*/, "").replace(/^.*?finished:\s*/, "")),
            when(m.to.at),
          ],
        );
        node("merge", ex, ey);
      }
    }
    if (hidden)
      root.append(
        button(`${quiet ? "Hide" : "Show"} ${hidden} quiet chats`, () => {
          quiet = !quiet;
          draw();
        }),
      );
    scroll.scrollTop = old;
    scroll.onwheel = (e) => {
      if (!(e.target as Element).closest(".ag-track")) return;
      e.preventDefault();
      const rect = axis.track.getBoundingClientRect(),
        at = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
        z = Math.max(1, Math.min(512, zoom * (e.deltaY < 0 ? 1.4 : 1 / 1.4)));
      offset += (width - range / z) * (1 - at);
      zoom = z;
      draw();
    };
    scroll.onpointerdown = (e) => {
      if (e.button === 0 && (e.target as Element).closest(".ag-track"))
        drag = { x: e.clientX, offset, width: axis.track.clientWidth, range: width };
    };
  }
  const move = (e: PointerEvent) => {
    if (!drag || (Math.abs(e.clientX - drag.x) < 4 && !suppress)) return;
    suppress = true;
    offset = drag.offset + ((e.clientX - drag.x) * drag.range) / drag.width;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  };
  const up = () => {
    drag = null;
    setTimeout(() => (suppress = false), 0);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  window.addEventListener("resize", draw);
  root.textContent = "Loading work history…";
  void load();
  const poll = setInterval(load, 15000);
  const tick = setInterval(() => {
    if (data?.totals.running && tip.hidden && !drag) draw();
  }, 5000);
  return () => {
    aborted = true;
    ctrl?.abort();
    clearInterval(poll);
    clearInterval(tick);
    cancelAnimationFrame(frame);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    window.removeEventListener("resize", draw);
    window.removeEventListener("area-gantt-back", back);
    tip.remove();
    root.remove();
  };
}
