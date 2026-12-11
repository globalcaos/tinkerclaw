// Deterministic advisory planner. Estimates are caller inputs, not measured promises.
const list = (v) => (Array.isArray(v) ? v : []);
const words = (s) =>
  new Set(
    String(s ?? "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [],
  );
const minutes = (n, fallback) => (Number.isFinite(n) && n >= 0 ? n : fallback);
const overlap = (a, b) =>
  a.some((x) => b.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));
const conflicts = (a, b) =>
  overlap(a.writes, [...b.reads, ...b.writes]) || overlap(b.writes, a.reads);
const day = 86_400_000;

function route(unit, tickets, now) {
  const subject = words(unit.subject);
  const ranked = tickets
    .map((ticket) => {
      const title = words(ticket.title);
      const evidence = [...subject].filter((word) => title.has(word)).length / subject.size;
      const owner = unit.owner === ticket.key;
      const fresh =
        typeof ticket.updatedAt === "number" &&
        ticket.updatedAt <= now &&
        now - ticket.updatedAt <= 7 * day;
      return {
        ticket,
        evidence,
        owner,
        fresh,
        score: (owner ? 2 : 0) + evidence + (fresh ? 0.1 : 0),
      };
    })
    .filter((r) => r.owner || (r.fresh && r.evidence === 1))
    .toSorted(
      (a, b) => b.score - a.score || String(a.ticket.key).localeCompare(String(b.ticket.key)),
    );
  const best = ranked[0];
  const freshSetup = minutes(unit.setup, 4);
  if (!best) {
    return {
      action: "open",
      title: unit.subject,
      setup: freshSetup,
      queue: 0,
      reason: "no current subject match or named owner",
    };
  }
  const { ticket, owner, fresh } = best;
  if (ticket.busy !== false && (!owner || !Number.isFinite(ticket.queueMinutes))) {
    return {
      action: "wait",
      ticket: ticket.key,
      queue: null,
      reason: "matching context is busy or its availability is unknown",
    };
  }
  const setup = fresh ? minutes(unit.reuseSetup, 1) : freshSetup;
  return {
    action: "reuse",
    ticket: ticket.key,
    setup,
    queue: ticket.busy ? minutes(ticket.queueMinutes, 0) : 0,
    reason: `${owner ? "named owner" : "full subject match"}; ${fresh ? "recent" : "verify stale"} context`,
  };
}

function schedule(units, width) {
  const pending = new Map(units.map((u) => [u.id, u]));
  const done = new Map();
  const rows = [];
  const lanes = Array(width).fill(0);
  while (pending.size) {
    const ready = [...pending.values()].filter((u) => u.after.every((id) => done.has(id)));
    if (!ready.length) {
      throw new Error("dependencies contain a cycle");
    }
    const placements = ready
      .map((unit) => {
        const depEnd = Math.max(0, ...unit.after.map((id) => done.get(id)));
        const conflictEnd = Math.max(
          0,
          ...rows
            .filter(
              (row) =>
                conflicts(unit, row.unit) ||
                (unit.route.action === "open" &&
                  row.unit.route.action === "open" &&
                  unit.subject.trim().toLowerCase() === row.unit.subject.trim().toLowerCase()) ||
                (unit.route.ticket && unit.route.ticket === row.unit.route.ticket),
            )
            .map((row) => row.end),
        );
        const lane = lanes.indexOf(Math.min(...lanes));
        const start = Math.max(depEnd, conflictEnd, lanes[lane], unit.route.queue);
        return { unit, lane, start, end: start + unit.work + unit.route.setup };
      })
      .toSorted(
        (a, b) =>
          a.start - b.start ||
          b.unit.critical - a.unit.critical ||
          a.unit.id.localeCompare(b.unit.id),
      );
    const next = placements[0];
    pending.delete(next.unit.id);
    done.set(next.unit.id, next.end);
    lanes[next.lane] = next.end;
    rows.push(next);
  }
  return { rows, end: Math.max(...lanes) };
}

export function planCoordination(input, tickets = [], now = Date.now()) {
  if (!input || typeof input.intent !== "string" || !input.intent.trim()) {
    throw new Error("intent must contain the owner's ask");
  }
  if (!Array.isArray(input.units) || input.units.length < 1 || input.units.length > 12) {
    throw new Error("provide 1–12 units");
  }
  const textList = (value) =>
    list(value).filter((entry) => typeof entry === "string" && entry.trim());
  const units = input.units.map((unit) => {
    for (const field of ["id", "subject", "scope", "output", "verify"]) {
      if (typeof unit?.[field] !== "string" || !unit[field].trim()) {
        throw new Error(`unit needs ${field}`);
      }
    }
    if (!Number.isFinite(unit.work) || unit.work <= 0) {
      throw new Error(`${unit.id}: work must be a positive estimate in minutes`);
    }
    if (unit.owner && !tickets.some((t) => t.key === unit.owner)) {
      throw new Error(`${unit.id}: named owner is not an area ticket`);
    }
    if (
      unit.partial &&
      (!unit.owner || !textList(unit.inputs).length || typeof unit.partial !== "string")
    ) {
      throw new Error(
        `${unit.id}: continuation needs a named owner, remaining work and artifact inputs`,
      );
    }
    return {
      ...unit,
      critical: 0,
      after: textList(unit.after),
      reads: textList(unit.reads),
      writes: textList(unit.writes),
      route: route(unit, tickets, now),
    };
  });
  const byId = new Map(units.map((u) => [u.id, u]));
  if (byId.size !== units.length || units.some((u) => u.after.some((id) => !byId.has(id)))) {
    throw new Error("duplicate unit id or unknown dependency");
  }
  const children = new Map(units.map((u) => [u.id, units.filter((v) => v.after.includes(u.id))]));
  const visiting = new Set();
  function critical(unit) {
    if (visiting.has(unit.id)) {
      throw new Error("dependencies contain a cycle");
    }
    if (unit.critical) {
      return unit.critical;
    }
    visiting.add(unit.id);
    unit.critical = unit.work + Math.max(0, ...children.get(unit.id).map(critical));
    visiting.delete(unit.id);
    return unit.critical;
  }
  const criticalMinutes = Math.max(...units.map(critical));
  const blocked = new Set(units.filter((u) => u.route.action === "wait").map((u) => u.id));
  for (const u of [...units].toSorted((a, b) => b.critical - a.critical)) {
    if (u.after.some((id) => blocked.has(id))) {
      blocked.add(u.id);
    }
  }
  const runnable = units.filter((u) => !blocked.has(u.id));
  const width = Math.min(3, Math.floor(minutes(input.maxWorkers, 2)));
  const serial = schedule(runnable, 1);
  const parallel = width > 1 ? schedule(runnable, width) : serial;
  const integration =
    new Set(parallel.rows.map((r) => r.lane)).size > 1 ? minutes(input.integration, 3) : 0;
  const savings = serial.end - parallel.end - integration;
  const picked = width === 0 ? { rows: [], end: 0 } : savings > 0 ? parallel : serial;
  const decisions = list(input.context).filter(
    (item) =>
      item &&
      ["decision", "open", "checkpoint"].includes(item.kind) &&
      typeof item.text === "string" &&
      typeof item.source === "string" &&
      item.source.trim() &&
      typeof item.subject === "string" &&
      typeof item.at === "number" &&
      item.at <= now,
  );
  const rows = picked.rows.map(({ unit, start, end, lane }) => {
    const related = decisions.filter(
      (item) =>
        item.subject === unit.subject &&
        (!item.owner || item.owner === unit.route.ticket) &&
        (item.kind === "open" || now - item.at <= 7 * day),
    );
    const lines = (kind) =>
      related
        .filter((item) => item.kind === kind)
        .map((item) => `${item.text} [source: ${item.source}]`);
    const brief = {
      intent: input.intent,
      scope: unit.scope,
      inputs: textList(unit.inputs),
      decisions: lines("decision"),
      unresolved: lines("open"),
      checkpoints: lines("checkpoint"),
      resume: unit.partial ?? null,
      dependencies: unit.after.map((id) => ({ id, requiredOutput: byId.get(id).output })),
      output: unit.output,
      verification: unit.verify,
    };
    return { id: unit.id, start, end, lane, route: unit.route, brief };
  });
  const recommendations = units.flatMap((u) => {
    const matches = tickets.filter((t) =>
      [...words(u.subject)].every((word) => words(t.title).has(word)),
    );
    return matches.length > 1
      ? [
          {
            subject: u.subject,
            candidates: matches.map((t) => t.key),
            recommendation:
              "Confirm a primary for future work; leave original chats and transcripts intact.",
          },
        ]
      : [];
  });
  return {
    criticalMinutes,
    serialMinutes: serial.end,
    proposedMinutes: picked.end + (savings > 0 ? integration : 0),
    netGainMinutes: width === 0 ? 0 : Math.max(0, savings),
    capacity: width,
    mode: width === 0 ? "hold" : savings > 0 ? "parallel" : "serial",
    rows,
    dispatchNow:
      width === 0
        ? []
        : rows.filter((r) => r.start === 0 && byId.get(r.id).after.length === 0).map((r) => r.id),
    blocked: units
      .filter((u) => blocked.has(u.id))
      .map((u) => ({
        id: u.id,
        reason: u.route.action === "wait" ? u.route.reason : "dependency blocked",
      })),
    recommendations,
  };
}
