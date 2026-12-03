#!/usr/bin/env node
/**
 * Phone energy ledger report — what the phone's wakes cost, per day, from the lines the Jarvis
 * app sends to the door (POST /api/ledger → ledger.jsonl, older lines in ledger.jsonl.1).
 *
 * WHAT IT IS FOR (2026-11-29, battery): the battery audit could only estimate. This turns the
 * ledger into readings: wakes by reason, how they ended, the median link-up time in wall and in
 * awake ms (a gap between them means timers stalled), the app's bytes, the drain in percent per
 * hour off screen and on screen, and the phone's average current in each state.
 * HOW IT WAS DERIVED: the record shapes in apps/android/.../jarvis/JarvisLedger.kt. Drain is the
 * battery change between consecutive readings (start and end of every record, sorted by time)
 * while not charging; a pair inside an `fg` session counts as on screen, any other as off screen.
 * Current (2026-11-29) is the same pairing on the charge counter (uAh), which moves in steps of a tenth
 * of a percent where the level moves in whole percents, split four ways: on screen in the app; link up
 * with the screen off; asleep (no link, screen off); screen on in another app, which is not ours to
 * count. That day the counter showed the cost of a link held up in the pocket: about 140 mA against
 * a phone that sleeps under 37 mA.
 * Bytes: Android counts the page's bytes twice for this app, because the app relays the page through
 * 127.0.0.1 (JarvisLocalDoor.kt) and the loopback hop is counted too. "network download" takes the
 * relay's own count out when the record has one (relayBytes), else rx minus tx, marked "about".
 * Readings from app builds after 478859 also carry both clocks (el counts sleep, up does not) and the
 * app process's CPU time (cpu, with ps, the process's start). With them each state also says how much
 * of the time the phone was awake and how much CPU was this app's: a stretch with the screen off and
 * no link that is awake and not ours is another app or the owner, not Jarvis. Each invoke of a wake
 * carries when it arrived (at), so the report gives the pauses between commands inside a push wake
 * and the idle time after the last one: the two numbers the idle window (link.pushIdleDropMs) is
 * sized from.
 * WHAT WOULD CHANGE IT: new record kinds or fields in JarvisLedger.kt.
 *
 * Run: node ledger-report.mjs [--days 7] [--dir ~/.openclaw/data/phone-door]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function readLedger(dir) {
  const out = [];
  for (const name of ["ledger.jsonl.1", "ledger.jsonl"]) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      try {
        const r = JSON.parse(line);
        if (r && typeof r === "object" && Number.isFinite(r.startAt)) {
          out.push(r);
        }
      } catch {
        // a torn or foreign line
      }
    }
  }
  return out;
}

function dayOf(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function median(xs) {
  if (!xs.length) {
    return null;
  }
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Battery readings between which the drain is measured: two per record, sorted by time. */
function drainPairs(records) {
  const fg = records
    .filter((r) => r.kind === "fg" && Number.isFinite(r.endAt))
    .map((r) => [r.startAt, r.endAt]);
  const pts = [];
  for (const r of records) {
    pts.push({ t: r.startAt, pct: r.start?.pct, chg: r.start?.charging });
    pts.push({ t: r.endAt, pct: r.end?.pct, chg: r.end?.charging });
  }
  const ok = pts
    .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.pct))
    .sort((a, b) => a.t - b.t);
  const pairs = [];
  for (let i = 1; i < ok.length; i++) {
    const a = ok[i - 1];
    const b = ok[i];
    // Not charging at both ends, and no charge in between (the level did not go up).
    if (b.t <= a.t || a.chg !== false || b.chg !== false || b.pct > a.pct) {
      continue;
    }
    const onScreen = fg.some(([s, e]) => s <= a.t && b.t <= e);
    pairs.push({ day: dayOf(a.t), onScreen, pct: a.pct - b.pct, hours: (b.t - a.t) / 3_600_000 });
  }
  return pairs;
}

/**
 * Charge-counter readings between which the current is measured, each with the state the phone was in:
 * "on" = our app on screen; "link" = our link up and the screen off at both readings; "asleep" = no
 * link, screen off at both readings; "other" = the screen was on at a reading and our app was not on
 * it (the phone in use elsewhere, or an old record without the screen flag).
 */
function energyPairs(records) {
  const span = (kind) =>
    records
      .filter((r) => r.kind === kind && Number.isFinite(r.endAt))
      .map((r) => [r.startAt, r.endAt]);
  const fg = span("fg");
  const wake = span("wake");
  const pts = [];
  for (const r of records) {
    for (const [t, x] of [
      [r.startAt, r.start],
      [r.endAt, r.end],
    ]) {
      pts.push({
        t,
        uah: x?.chargeUah,
        chg: x?.charging,
        screenOn: x?.screenOn,
        el: x?.el,
        up: x?.up,
        cpu: x?.cpu,
        ps: x?.ps,
      });
    }
  }
  const ok = pts
    .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.uah))
    .sort((a, b) => a.t - b.t);
  const pairs = [];
  for (let i = 1; i < ok.length; i++) {
    const a = ok[i - 1];
    const b = ok[i];
    // Not charging at both ends, and no charge in between (the counter did not go up).
    if (b.t <= a.t || a.chg !== false || b.chg !== false || b.uah > a.uah) {
      continue;
    }
    const inside = (spans) => spans.some(([s, e]) => s <= a.t && b.t <= e);
    const screenOff = a.screenOn === false && b.screenOn === false;
    const state = inside(fg) ? "on" : !screenOff ? "other" : inside(wake) ? "link" : "asleep";
    const num = (...xs) => xs.every(Number.isFinite);
    // The clocks restart with the phone and the CPU count with the process: only compare within one.
    const clocks = num(a.el, b.el, a.up, b.up) && b.el > a.el && b.up >= a.up;
    const cpu = clocks && num(a.cpu, b.cpu, a.ps) && a.ps === b.ps && b.cpu >= a.cpu;
    pairs.push({
      day: dayOf(a.t),
      state,
      uah: a.uah - b.uah,
      hours: (b.t - a.t) / 3_600_000,
      elMs: clocks ? b.el - a.el : 0,
      upMs: clocks ? b.up - a.up : 0,
      cpuElMs: cpu ? b.el - a.el : 0,
      cpuMs: cpu ? b.cpu - a.cpu : 0,
    });
  }
  return pairs;
}

/** One row per day, newest first, for the last `days` days before `now`. */
export function summarize(records, { days = 7, now = Date.now() } = {}) {
  const first = new Date(now);
  first.setHours(0, 0, 0, 0);
  first.setDate(first.getDate() - (days - 1));
  const recent = records.filter((r) => r.startAt >= first.getTime() && r.startAt <= now);
  const byDay = new Map();
  const row = (day) => {
    if (!byDay.has(day)) {
      byDay.set(day, {
        day,
        wakes: {},
        ended: {},
        link: {},
        rx: 0,
        tx: 0,
        net: 0,
        netExact: true,
        off: { pct: 0, hours: 0 },
        on: { pct: 0, hours: 0 },
        cur: Object.fromEntries(
          ["on", "link", "asleep", "other"].map((k) => [
            k,
            { uah: 0, hours: 0, elMs: 0, upMs: 0, cpuElMs: 0, cpuMs: 0 },
          ]),
        ),
        gaps: [],
        tails: [],
      });
    }
    return byDay.get(day);
  };
  for (const r of recent) {
    if (r.kind !== "wake") {
      continue;
    }
    const d = row(dayOf(r.startAt));
    const reason = String(r.reason ?? "?");
    d.wakes[reason] = (d.wakes[reason] ?? 0) + 1;
    d.ended[r.ended ?? "?"] = (d.ended[r.ended ?? "?"] ?? 0) + 1;
    if (Number.isFinite(r.linkMs)) {
      (d.link[reason] ??= { wall: [], awake: [] }).wall.push(r.linkMs);
      if (Number.isFinite(r.linkAwakeMs)) {
        d.link[reason].awake.push(r.linkAwakeMs);
      }
    }
    d.rx += Number.isFinite(r.rxBytes) ? r.rxBytes : 0;
    d.tx += Number.isFinite(r.txBytes) ? r.txBytes : 0;
    if (reason === "push") {
      // The pauses between commands inside a push wake, and the idle time after the last one.
      const inv = (Array.isArray(r.invokes) ? r.invokes : [])
        .filter((i) => Number.isFinite(i?.at) && Number.isFinite(i?.ms))
        .sort((a, b) => a.at - b.at);
      for (let i = 1; i < inv.length; i++) {
        d.gaps.push(Math.max(0, inv[i].at - (inv[i - 1].at + inv[i - 1].ms)));
      }
      const last = inv[inv.length - 1];
      if (last && Number.isFinite(r.ms) && r.invokeCount === inv.length) {
        d.tails.push(Math.max(0, r.ms - (last.at + last.ms)));
      }
    }
    if (Number.isFinite(r.rxBytes)) {
      // The loopback hop of the app's page relay is in rx and in tx. See the header.
      const exact = Number.isFinite(r.relayBytes);
      const twice = exact ? r.relayBytes : Number.isFinite(r.txBytes) ? r.txBytes : 0;
      d.net += Math.max(0, r.rxBytes - twice);
      d.netExact &&= exact;
    }
  }
  for (const p of drainPairs(recent)) {
    const side = row(p.day)[p.onScreen ? "on" : "off"];
    side.pct += p.pct;
    side.hours += p.hours;
  }
  for (const p of energyPairs(recent)) {
    const side = row(p.day).cur[p.state];
    for (const k of ["uah", "hours", "elMs", "upMs", "cpuElMs", "cpuMs"]) {
      side[k] += p[k];
    }
  }
  return [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day));
}

const sec = (ms) => (ms == null ? "-" : `${(ms / 1000).toFixed(1)} s`);
const bytes = (n) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(0)} kB` : `${n} B`;
const rate = (s) =>
  s.hours > 0 ? `${(s.pct / s.hours).toFixed(2)} %/h over ${s.hours.toFixed(1)} h` : "-";
const STATES = [
  ["on", "on screen"],
  ["link", "link up, screen off"],
  ["asleep", "asleep"],
  ["other", "screen on in another app"],
];
const current = (cur) =>
  STATES.filter(([k]) => cur[k].hours > 0)
    .map(([k, label]) => {
      const c = cur[k];
      const ma = c.uah / 1000 / c.hours;
      const pct = (a, b) => `${((100 * a) / b).toFixed(a / b >= 0.1 ? 0 : 1)} %`;
      const more = [
        c.elMs > 0 ? `awake ${pct(c.upMs, c.elMs)}` : "",
        c.cpuElMs > 0 ? `our CPU ${pct(c.cpuMs, c.cpuElMs)}` : "",
      ].filter(Boolean);
      return `${label} ${ma.toFixed(ma >= 100 ? 0 : 1)} mA over ${c.hours.toFixed(2)} h${more.length ? ` (${more.join(", ")})` : ""}`;
    })
    .join(" · ") || "-";
const counts = (o) =>
  Object.entries(o)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(", ") || "none";

export function formatReport(rows) {
  if (!rows.length) {
    return "No ledger records in that window.\n";
  }
  const out = [];
  for (const d of rows) {
    out.push(d.day);
    out.push(`  wakes: ${counts(d.wakes)}`);
    out.push(`  ended: ${counts(d.ended)}`);
    const link = Object.entries(d.link)
      .map(([k, v]) => `${k} ${sec(median(v.wall))} wall / ${sec(median(v.awake))} awake`)
      .join(" · ");
    out.push(`  link up (median): ${link || "-"}`);
    out.push(
      `  bytes: rx ${bytes(d.rx)}, tx ${bytes(d.tx)} · network download ${d.netExact ? "" : "about "}${bytes(d.net)} (page bytes are counted twice)`,
    );
    out.push(`  drain: off screen ${rate(d.off)} · on screen ${rate(d.on)}`);
    out.push(`  current: ${current(d.cur)}`);
    if (d.gaps.length || d.tails.length) {
      const pc = (xs, q) =>
        [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))];
      const under = (ms) =>
        `${Math.round((100 * d.gaps.filter((g) => g < ms).length) / d.gaps.length)} %`;
      const gaps = d.gaps.length
        ? `${d.gaps.length} pause(s) between commands, median ${sec(median(d.gaps))}, 9 in 10 under ${sec(pc(d.gaps, 0.9))}, under 15 s: ${under(15_000)}`
        : "no wake with two commands";
      out.push(
        `  push wakes: ${gaps} · idle after the last command: median ${sec(median(d.tails))}`,
      );
    }
  }
  return `${out.join("\n")}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
  };
  const days = Math.max(1, Math.floor(Number(opt("--days", "7"))) || 7);
  const dir = opt(
    "--dir",
    process.env.PHONE_DOOR_DIR ?? path.join(os.homedir(), ".openclaw", "data", "phone-door"),
  );
  process.stdout.write(formatReport(summarize(readLedger(dir), { days })));
}
