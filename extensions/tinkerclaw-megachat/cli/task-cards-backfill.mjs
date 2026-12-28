#!/usr/bin/env node
/**
 * FORK 2026-12-11 (tasks panel): the one-time backfill, so the Tasks panel does not open empty at go-live.
 *
 *   node extensions/tinkerclaw-megachat/cli/task-cards-backfill.mjs [--area <id>|--all] [--dry-run] [--days 7]
 *      [--desk <file>] [--home <dir>] [--now <ms>] [--force]
 *
 * Deterministic: no model, no gateway, no network. It reads the files a real install keeps (the desk file and its
 * area book, each agent's sessions.json, the root chat's transcript, the report marks, the sweep's open work, the
 * long jobs) in its own process and writes the board with the store's functions (lib/task-cards.mjs).
 *
 * For each area: one card per ticket active in the window that still has open work or ended in the last 2 days.
 * Steps are the distinct `⟦TASK⟧` lines of the ticket's reports in the root chat, oldest first; a report the owner
 * or the butler marked -> done, an answered report of an idle ticket with no open work -> claimed, else going.
 * Every card is `unchecked` and `by: "backfill"`; a butler clears the tag once it has confirmed the card.
 *
 * `<task-cards dir>/_backfill.json` records each area filled; a second run for it writes nothing (`--force` refills
 * an area whose board is still empty). Outside `--dry-run` the output counts, it never quotes an ask.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isAreaId,
  oneLine,
  pendingDirFor,
  readMarkInfo,
  reportsOf,
} from "../lib/pending-decisions.mjs";
import {
  addCard,
  addStep,
  LIMITS,
  openCardForTicket,
  readBoard,
  runningJobChats,
  setStep,
  taskCardsDirFor,
} from "../lib/task-cards.mjs";
import { canon, loadContext, readBook, rootsOf, ticketsOf } from "./openclaw-ticket.mjs";

const DAY = 86_400_000;
const ENDED_KEEP_MS = 2 * DAY;
const BROADCAST_MIN = 3;
const askKey = (task) => task.trim().replace(/\s+/g, " ").toLowerCase();
const TITLE_MAX = 60;
const LABEL_MAX = 60;
const ASK_MAX = 4000;
const BACKFILL = "_backfill.json";
const BY = "backfill";
const USAGE =
  "usage: task-cards-backfill.mjs [--area <id>|--all] [--dry-run] [--days 7] [--desk <file>] [--home <dir>] [--now <ms>] [--force]";

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const iso = (ms) => new Date(ms).toISOString();

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** One line cut to `max` at a word end, "…" when cut. A label, never a command (oneLine's guard). */
export function cutLabel(text, max) {
  const t = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (t.length <= max) {
    return oneLine(t, max);
  }
  const cut = oneLine(t, max - 1, { wordEnd: true });
  return cut ? `${cut}…` : "";
}

// ─── arguments ───

export function parseArgs(argv) {
  const o = { area: null, all: false, dryRun: false, force: false, days: 7 };
  const value = (i) => (i + 1 < argv.length ? argv[i + 1] : null);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") {
      o.all = true;
    } else if (a === "--dry-run") {
      o.dryRun = true;
    } else if (a === "--force") {
      o.force = true;
    } else if (["--area", "--days", "--desk", "--home", "--now"].includes(a)) {
      const v = value(i);
      if (v === null) {
        return null;
      }
      i++;
      if (a === "--area") {
        o.area = v;
      } else if (a === "--desk") {
        o.desk = v;
      } else if (a === "--home") {
        o.home = v;
      } else {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) {
          return null;
        }
        o[a.slice(2)] = n;
      }
    } else {
      return null;
    }
  }
  if (o.area !== null && (o.all || !isAreaId(o.area))) {
    return null;
  }
  return o;
}

// ─── the records ───

/** The sessions.json of each agent, read once: canon(key) -> entry. */
function sessionsReader(home) {
  const byAgent = new Map();
  return (key) => {
    const agent = /^agent:([^:]+):/.exec(key)?.[1];
    if (!agent) {
      return null;
    }
    if (!byAgent.has(agent)) {
      const dir = path.join(home, ".openclaw", "agents", agent, "sessions");
      const raw = readJson(path.join(dir, "sessions.json"));
      const map = new Map();
      for (const [k, v] of Object.entries(isObj(raw) ? raw : {})) {
        if (isObj(v)) {
          map.set(canon(k), v);
        }
      }
      byAgent.set(agent, { dir, map });
    }
    const { dir, map } = byAgent.get(agent);
    const entry = map.get(canon(key));
    return entry ? { entry, dir } : null;
  };
}

/** In a turn right now, as the ticket tool reads a session row. */
const isBusy = (e) => (isObj(e.run) ? e.run.live === true : e.status === "running");

/** The transcript file of a sessions.json entry (an absolute sessionFile, one relative to its dir, or the id's). */
function transcriptOf(found) {
  const { entry, dir } = found;
  const f = typeof entry.sessionFile === "string" ? entry.sessionFile.trim() : "";
  if (f) {
    return path.isAbsolute(f) ? f : path.join(dir, f);
  }
  return typeof entry.sessionId === "string" && /^[A-Za-z0-9._-]+$/.test(entry.sessionId)
    ? path.join(dir, `${entry.sessionId}.jsonl`)
    : null;
}

/**
 * The chat.history rows of a transcript JSONL, in file order: each line's `message` (what the gateway serves,
 * session-utils.fs.ts projectTreeTranscript), its time taken from the line when the message has none. Only rows
 * from `since` to `now`; a row with no time stays with its neighbours.
 */
export function historyRows(file, since, now) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const m = parsed?.message;
    if (!isObj(m) || typeof m.role !== "string") {
      continue;
    }
    const lineAt = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : NaN;
    const row =
      Number.isFinite(m.timestamp) || !Number.isFinite(lineAt) ? m : { ...m, timestamp: lineAt };
    const at = Number.isFinite(row.timestamp) ? row.timestamp : null;
    if (at !== null && (at < since || at > now)) {
      continue;
    }
    rows.push(row);
  }
  return rows;
}

/** The marks of the root chat, whichever form of its key the page wrote: report key -> newest mark. */
function marksOfRoot(pendingDir, rootKey) {
  const out = new Map();
  for (const [session, marks] of Object.entries(readMarkInfo(pendingDir))) {
    if (canon(session) !== canon(rootKey)) {
      continue;
    }
    for (const [key, mark] of Object.entries(marks)) {
      if (!out.has(key) || mark.at > out.get(key).at) {
        out.set(key, mark);
      }
    }
  }
  return out;
}

const markWord = (mark) =>
  mark.by === "butler" && mark.why === "answered" ? "answered" : "dismissed";

// ─── the plan (pure over what was read) ───

/**
 * The cards one area would get: [{ ticket: {key, title}, title, steps: [{ label, ask, askedAt, asked, state,
 * proof, changedAt }] }]. `tickets` = [{ key, title, lastAt, busy, job, open, openAt }], `reports` = reportsOf
 * rows, `marks` = report key -> mark.
 */
export function planArea({ tickets, reports: rows, marks, now, days }) {
  const since = now - days * DAY;
  // FORK 2026-12-28 (joined wakes): a report of a joined row stands for each of its tickets, with that ticket's own
  // task. `sole` is false on those copies: one Dismiss of the joined answer does not close another ticket's ask.
  const reports = rows.flatMap((r) =>
    (r.wakes?.length ?? 0) > 1
      ? r.wakes.map((w) => ({ ...r, from: w.from, task: w.task, sole: false }))
      : [{ ...r, sole: true }],
  );
  const inWindow = (r) => r.task && typeof r.at === "number" && r.at >= since && r.at <= now;
  // A broadcast (the same ask sent to BROADCAST_MIN or more tickets of the area, e.g. a general nudge the butler
  // forwarded to every ticket) is not a task of any one card: it gets no step. Seen on real data 2026-12-11.
  const reach = new Map();
  for (const r of reports) {
    if (inWindow(r)) {
      const k = askKey(r.task);
      reach.set(k, (reach.get(k) ?? new Set()).add(r.from));
    }
  }
  const broadcast = (task) => (reach.get(askKey(task))?.size ?? 0) >= BROADCAST_MIN;
  const cards = [];
  for (const t of tickets) {
    const mine = reports.filter((r) => r.from === t.key && inWindow(r) && !broadcast(r.task));
    const lastAt = Math.max(t.lastAt ?? -Infinity, ...mine.map((r) => r.at));
    if (!(lastAt >= since)) {
      continue;
    }
    const idle = t.busy !== true && !t.job;
    const groups = new Map();
    for (const r of mine.toSorted((a, b) => a.at - b.at)) {
      const g = groups.get(r.task) ?? [];
      g.push(r);
      groups.set(r.task, g);
    }
    const steps = [];
    for (const [task, g] of groups) {
      const last = g.at(-1);
      const mark = last.key && last.sole ? marks.get(last.key) : undefined;
      const state = mark ? "done" : last.answered && idle && !t.open ? "claimed" : "going";
      steps.push({
        label: cutLabel(task, LABEL_MAX) || "(ask)",
        ask: task.slice(0, ASK_MAX),
        askedAt: g[0].at,
        asked: g.length,
        state,
        proof: mark ? `backfill: report marked ${markWord(mark)} ${iso(mark.at)}` : null,
        changedAt: mark ? Math.max(mark.at, last.at) : last.at,
      });
    }
    if (steps.length === 0 && t.open) {
      const at = t.openAt ?? lastAt;
      steps.push({
        label: cutLabel(t.open, LABEL_MAX) || "(open work)",
        ask: t.open.slice(0, ASK_MAX),
        askedAt: at,
        asked: 1,
        state: "going",
        proof: null,
        changedAt: at,
      });
    }
    if (steps.length === 0) {
      continue;
    }
    // The store holds at most LIMITS.steps per card; a longer history keeps its newest asks (2026-12-11: one
    // ticket with more than 40 asks stopped the whole area's backfill).
    if (steps.length > LIMITS.steps) {
      steps.splice(0, steps.length - LIMITS.steps);
    }
    // The sweep saw open work in the ticket's last answer: its last step is not finished.
    if (t.open && steps.at(-1).state !== "done") {
      steps.at(-1).state = "going";
    }
    const openWork = steps.some((s) => s.state === "going");
    if (!openWork && now - lastAt > ENDED_KEEP_MS) {
      continue;
    }
    cards.push({
      ticket: { key: t.key, title: t.title },
      title: cutLabel(t.title, TITLE_MAX) || "(untitled ticket)",
      createdAt: steps[0].askedAt,
      steps,
    });
  }
  return cards;
}

// ─── reading one area ───

function readArea({ ctx, area, rootKey, home, pendingDir, now, days }) {
  const session = sessionsReader(home);
  const since = now - days * DAY;
  const jobs = runningJobChats(path.join(home, ".openclaw", "canvas", "documents"), now);
  const sweepOpen = readJson(path.join(pendingDir, "sweep-open.json"));
  const tickets = ticketsOf(ctx, rootKey).map((t) => {
    const found = session(t.key);
    const e = found?.entry ?? {};
    // activity after `now` is unknown to a run fixed at `now`
    const lastAt = Number.isFinite(e.updatedAt) && e.updatedAt <= now ? e.updatedAt : null;
    const seen = isObj(sweepOpen) ? sweepOpen[t.key] : null;
    const open =
      isObj(seen) && typeof seen.open === "string" && seen.open.trim() && seen.at === lastAt
        ? seen.open.trim()
        : "";
    const label = typeof e.label === "string" ? e.label.trim() : "";
    // a chat whose tab is closed keeps its visible name in the session's cookie phrase
    const phrase = typeof e.cookiePhrase === "string" ? e.cookiePhrase.trim() : "";
    return {
      key: t.key,
      title: t.title || label || phrase || t.key.split(":").at(-1),
      lastAt,
      busy: found ? isBusy(e) : null,
      job: jobs.has(t.key),
      open,
      openAt: open ? seen.at : null,
    };
  });
  const root = session(rootKey);
  const file = root ? transcriptOf(root) : null;
  const rows = file ? historyRows(file, since, now) : [];
  const reports = reportsOf(rows, { tailInFlight: root ? isBusy(root.entry) : false });
  return { tickets, reports, marks: marksOfRoot(pendingDir, rootKey) };
}

// ─── writing ───

function readFilled(dir) {
  const raw = readJson(path.join(dir, BACKFILL));
  const areas = {};
  if (isObj(raw) && isObj(raw.areas)) {
    for (const [id, at] of Object.entries(raw.areas)) {
      if (isAreaId(id) && Number.isFinite(at)) {
        areas[id] = at;
      }
    }
  }
  return areas;
}

function writeFilled(dir, areas) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, BACKFILL);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ v: 1, areas }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Writes one card and its steps; -> { ok, why? }. Times are the records' own, so the board reads them as they were. */
function writeCard(dir, area, plan) {
  const made = addCard(dir, area, { title: plan.title, by: BY, unchecked: true }, plan.createdAt);
  if (!made.ok) {
    return made;
  }
  const id = made.card.id;
  for (const s of plan.steps) {
    const added = addStep(
      dir,
      area,
      id,
      {
        label: s.label,
        ask: s.ask,
        ticket: plan.ticket,
        state: "going",
        askedAt: s.askedAt,
        asked: s.asked,
      },
      s.askedAt,
    );
    if (!added.ok) {
      return added;
    }
    if (s.state === "going") {
      continue;
    }
    const change = s.state === "done" ? { state: "done", proof: s.proof } : { state: s.state };
    const set = setStep(dir, area, id, added.step.id, change, s.changedAt);
    if (!set.ok) {
      return set;
    }
  }
  return { ok: true };
}

const counts = (cards) => {
  const c = { cards: cards.length, steps: 0, done: 0, claimed: 0, going: 0 };
  for (const card of cards) {
    for (const s of card.steps) {
      c.steps += 1;
      c[s.state] += 1;
    }
  }
  return c;
};
const summary = (id, c, tail = "") =>
  `area ${id}: ${c.cards} cards, ${c.steps} steps (${c.done} done, ${c.claimed} claimed, ${c.going} going)${tail}`;

// ─── main ───

export function main(argv, { out, err, env = process.env }) {
  const o = parseArgs(argv);
  if (!o) {
    err(USAGE);
    return 1;
  }
  const home = o.home ?? env.HOME ?? os.homedir();
  const deskFile = o.desk ?? path.join(home, ".openclaw", "data", "tinker-ui-state.json");
  const now = o.now ?? Date.now();
  const ctx = loadContext({
    desk: deskFile,
    requests: path.join(path.dirname(deskFile), "chain-requests.json"),
  });
  const book = ctx.book ?? readBook(ctx.desk);
  if (!book) {
    err(`no area book in ${deskFile}; nothing to fill`);
    return 2;
  }
  const roots = [...rootsOf(book)].filter(([id]) => isAreaId(id));
  const chosen = o.area === null ? roots : roots.filter(([id]) => id === o.area);
  if (o.area !== null && chosen.length === 0) {
    err(`no area ${o.area} with a root chat in the area book`);
    return 1;
  }
  const dir = taskCardsDirFor(deskFile);
  const pendingDir = pendingDirFor(deskFile);
  const filled = readFilled(dir);
  let code = 0;
  for (const [area, rootKey] of chosen) {
    const had = readBoard(dir, area).cards.length;
    if (filled[area] !== undefined && !(o.force && had === 0)) {
      out(`area ${area}: already filled ${iso(filled[area])}`);
      continue;
    }
    const plans = planArea({
      ...readArea({ ctx, area, rootKey, home, pendingDir, now, days: o.days }),
      now,
      days: o.days,
    }).filter((p) => o.dryRun || !openCardForTicket(dir, area, p.ticket.key));
    if (o.dryRun) {
      for (const p of plans) {
        out(`card "${p.title}" | ${p.ticket.key} | unchecked`);
        for (const s of p.steps) {
          out(
            `    ${s.state}${s.asked > 1 ? ` ×${s.asked}` : ""} | ${s.label} | ask: ${s.ask}${s.proof ? ` | ${s.proof}` : ""}`,
          );
        }
      }
      out(summary(area, counts(plans), " (dry run, nothing written)"));
      continue;
    }
    const written = [];
    for (const p of plans) {
      const r = writeCard(dir, area, p);
      if (!r.ok) {
        err(`area ${area}: a card was not written (${r.why})`);
        code = 3;
        break;
      }
      written.push(p);
    }
    out(summary(area, counts(written)));
    if (written.length === plans.length) {
      filled[area] = now;
      writeFilled(dir, filled);
    }
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
