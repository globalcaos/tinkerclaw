#!/usr/bin/env node
/**
 * One person's own agent — the "Tokens per person" report with the owner's own use in it.
 *
 * WHAT IT IS FOR: the owner of an agent with no hive door sees his own model tokens as a line of
 * the same chart his shared host draws for its people, next to those people, so the two can be
 * compared (requested 2026-11-20). The page of such an agent asks its own server for /api/usage
 * (tinker-ui/src/panels/token-users.ts); the server runs this command and serves what it prints.
 * HOW IT WAS DERIVED: on an agent with one owner every call in the gateway's ledger is his, so his
 * row is the ledger summed per hour and filed under usage days exactly as the door does it
 * (scripts/hive-door/usage.mjs: 07:00 to 07:00 in a named zone, the same four token counts). The
 * other people's rows are not on this machine: each host that has a door prints them with
 * `usage.mjs report`, and a "peer" here is the command that reaches one such host (ssh, mostly).
 * Rows are joined by DAY NAME, never by position, because two hosts need not start on the same day
 * and their clocks need not agree. The owner's row comes last and is marked `self`: the other
 * people keep the line colours they have on their own host's chart, and the page puts `self` on
 * the same axis as everyone (the owner's choice, 2026-11-20), though one person's whole agent can spend a hundred times what a colleague
 * types into a shared one.
 * WHAT IT DOES NOT COUNT: calls that never pass through this gateway (a model run started straight
 * from a shell or a batch job). The ledger is the only source read here.
 * WHAT WOULD CHANGE IT: a second source for calls made outside the gateway; a peer that speaks
 * HTTP instead of a command.
 *
 * Peers file (optional; without it the report holds the owner's row alone):
 *   <state dir>/data/usage-peers.json
 *   { "selfName": "Ada",
 *     "peers": [{ "id": "office", "argv": ["ssh", "office", "node", "tinkerclaw/scripts/hive-door/usage.mjs",
 *                                           "report", "--viewer", "ada"] }] }
 * `--tz <zone>` is added to each argv, so every host files its days in the zone the page asked for.
 * `--viewer` names the owner on that host, which leaves his row there out of its answer.
 *
 * Command (prints the report as JSON; reads the ledger, writes nothing):
 *   node own-usage.mjs report [--tz <zone>] [--ledger <file>] [--peers <file>]
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RESET,
  dayMinus,
  dayRange,
  defaultLedgerFile,
  isTestPerson,
  usageDayIn,
  zoneOrLocal,
} from "./hive-door/usage.mjs";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const PEER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// A zone name reaches another host's shell as a word of an ssh command line: letters, digits and
// the four marks zone names use, nothing a shell reads as syntax.
const ZONE_WORD_RE = /^[A-Za-z0-9_+\-/]{1,64}$/;
// About a year of days, like the door's report and the other Pulse graphs.
const MAX_DAYS = 400;
const MAX_PEERS = 8;
const MAX_ARGV = 32;
const MAX_ROWS = 200;
const MAX_NAME = 80;
export const PEER_TIMEOUT_MS = 25_000;

/** The peers file, next to the rest of this agent's data. */
export function defaultPeersFile(env = process.env) {
  const state = env.OPENCLAW_STATE_DIR?.trim() || path.join(os.homedir(), ".openclaw");
  return path.join(state, "data", "usage-peers.json");
}

/**
 * This agent's model calls summed per UTC hour ("YYYY-MM-DDTHH"). Read-only; null when there is no
 * ledger. One column to group by keeps the scan short: the ledger also stores every request and
 * reply, and on a small machine the door's four-column grouping of the same table took three times
 * as long (6.3 s against 1.9 s on a 6 GB ledger, measured 2026-11-20).
 */
export async function readOwnHours(file) {
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000;");
    return db
      .prepare(
        `SELECT strftime('%Y-%m-%dT%H', started_at) AS hour, COUNT(*) AS calls,
                SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                    + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)) AS total
           FROM calls GROUP BY 1`,
      )
      .all()
      .filter((h) => typeof h.hour === "string" && HOUR_RE.test(h.hour))
      .map((h) => ({ hour: h.hour, calls: Number(h.calls) || 0, total: Number(h.total) || 0 }));
  } finally {
    db.close();
  }
}

/**
 * The peers file, checked: `{ selfName, peers: [{ id, argv }] }`. A missing file is no peers. An
 * entry that is not a short id plus a list of plain words is dropped and named in `problems`, so a
 * typing slip in the file costs one host's rows and not the whole report.
 */
export function readPeersConfig(file) {
  const out = { selfName: null, peers: [], problems: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") {
      out.problems.push(`${file}: ${String(err?.message ?? err)}`);
    }
    return out;
  }
  if (typeof raw?.selfName === "string" && raw.selfName.trim()) {
    out.selfName = raw.selfName.trim().slice(0, MAX_NAME);
  }
  for (const p of Array.isArray(raw?.peers) ? raw.peers.slice(0, MAX_PEERS) : []) {
    const argv = p?.argv;
    const words =
      Array.isArray(argv) &&
      argv.length > 0 &&
      argv.length <= MAX_ARGV &&
      argv.every((a) => typeof a === "string" && a.length > 0 && a.length <= 2000);
    if (typeof p?.id !== "string" || !PEER_ID_RE.test(p.id) || !words) {
      out.problems.push(`peer ${JSON.stringify(p?.id ?? null)}: needs an id and an argv list`);
      continue;
    }
    if (out.peers.some((q) => q.id === p.id)) {
      out.problems.push(`peer ${p.id}: listed twice, the first one is used`);
      continue;
    }
    out.peers.push({ id: p.id, argv: [...argv] });
  }
  return out;
}

/** A peer's answer cut down to what the report uses; null when it is not a usage report. */
export function cleanPeerReport(json) {
  if (!json || !Array.isArray(json.days) || !Array.isArray(json.rows)) {
    return null;
  }
  if (!json.days.every((d) => typeof d === "string" && DAY_RE.test(d))) {
    return null;
  }
  const skip = Math.max(0, json.days.length - MAX_DAYS);
  const days = json.days.slice(skip);
  const rows = [];
  for (const r of json.rows.slice(0, MAX_ROWS)) {
    if (typeof r?.id !== "string" || !r.id || !Array.isArray(r.daily)) {
      continue;
    }
    rows.push({
      id: r.id.slice(0, MAX_NAME),
      name: (typeof r.name === "string" && r.name ? r.name : r.id).slice(0, MAX_NAME),
      status: typeof r.status === "string" ? r.status.slice(0, 24) : null,
      daily: days.map((_, i) => {
        const n = Number(r.daily[i + skip]);
        return Number.isFinite(n) && n > 0 ? n : 0;
      }),
    });
  }
  return {
    days,
    rows,
    generatedAt: typeof json.generatedAt === "string" ? json.generatedAt.slice(0, 40) : null,
  };
}

/**
 * Why a peer's command failed, in one line: the line of its error output that names the cause
 * (the far host's "Cannot find module", ssh's "Connection timed out"), else its last line, else
 * what the system said. The command line itself is left out: it says nothing the peers file does not.
 */
function whyFailed(err, stderr) {
  const lines = String(stderr ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const telling = lines.find((l) =>
    /error|denied|refused|not found|no such|cannot|timed out|unreachable/i.test(l),
  );
  const exit = typeof err.code === "number" ? `exit ${err.code}` : String(err.code ?? "failed");
  const line = telling ?? lines.at(-1);
  return (line ? `${exit}: ${line}` : String(err.message ?? err).split("\n")[0]).slice(0, 200);
}

/**
 * Ask one peer for its report. Never throws: `{ id, report }` or `{ id, error }`. The command runs
 * without a shell on this machine; `--tz` is added only for a zone name made of plain zone
 * characters, because the other end of an ssh command is a shell.
 */
export function fetchPeer(peer, timeZone, opts = {}) {
  const args = peer.argv.slice(1);
  if (typeof timeZone === "string" && ZONE_WORD_RE.test(timeZone)) {
    args.push("--tz", timeZone);
  }
  return new Promise((resolve) => {
    execFile(
      peer.argv[0],
      args,
      { timeout: opts.timeoutMs ?? PEER_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            id: peer.id,
            error: err.killed ? "no answer in time" : whyFailed(err, stderr),
          });
          return;
        }
        let report = null;
        try {
          report = cleanPeerReport(JSON.parse(String(stdout)));
        } catch {
          // not JSON: reported below
        }
        resolve(report ? { id: peer.id, report } : { id: peer.id, error: "not a usage report" });
      },
    );
  });
}

/**
 * The report for an agent with one owner: the day axis, the peers' people in the order their hosts
 * list them, then the owner's own row (`self`). The axis starts on the first day anyone has and
 * ends today; a day a host does not know counts as zero for its people.
 * @param {object} o
 * @param {Array|null} o.hours      readOwnHours() (null: no ledger)
 * @param {Array} [o.peers]         fetchPeer() answers; the ones with an error add no rows
 * @param {string} [o.selfName]     the owner's name on the chart
 * @param {string} [o.timeZone]     the viewer's zone; an unknown name falls back to this machine's
 * @param {Date} [o.now]
 */
export function ownUsageReport(o) {
  const now = o.now ?? new Date();
  const timeZone = zoneOrLocal(o.timeZone);
  const toDay = usageDayIn(timeZone);
  const today = toDay(now);
  const mine = new Map();
  let calls = 0;
  let since = null;
  for (const h of o.hours ?? []) {
    if (!HOUR_RE.test(h?.hour ?? "")) {
      continue;
    }
    const day = toDay(new Date(`${h.hour}:00:00Z`));
    mine.set(day, (mine.get(day) ?? 0) + (Number(h.total) || 0));
    calls += Number(h.calls) || 0;
    if (!since || day < since) {
      since = day;
    }
  }
  let first = since;
  for (const p of o.peers ?? []) {
    const d = p?.report?.days?.[0];
    if (d && (!first || d < first)) {
      first = d;
    }
  }
  const oldest = dayMinus(today, MAX_DAYS - 1);
  first = !first || first > today ? today : first < oldest ? oldest : first;
  const days = dayRange(first, today);
  const rows = [];
  const peers = [];
  for (const p of o.peers ?? []) {
    if (!p?.report) {
      peers.push({ id: p?.id ?? null, ok: false, error: p?.error ?? "no answer" });
      continue;
    }
    const at = new Map(p.report.days.map((d, i) => [d, i]));
    for (const r of p.report.rows) {
      // a peer on an older build still sends its test people
      if (isTestPerson(r.id)) continue;
      rows.push({
        id: `${p.id}:${r.id}`,
        name: r.name,
        status: r.status,
        daily: days.map((d) => (at.has(d) ? (r.daily[at.get(d)] ?? 0) : 0)),
      });
    }
    peers.push({
      id: p.id,
      ok: true,
      people: p.report.rows.length,
      generatedAt: p.report.generatedAt,
    });
  }
  rows.push({
    id: "self",
    name: o.selfName || "Me",
    status: "active",
    self: true,
    daily: days.map((d) => mine.get(d) ?? 0),
  });
  return {
    generatedAt: now.toISOString(),
    today,
    timeZone,
    reset: { ...RESET },
    days,
    rows,
    ledger: { found: o.hours !== null && o.hours !== undefined, calls, since },
    peers,
  };
}

function argValue(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const argv = process.argv.slice(2);
  if (argv[0] !== "report") {
    console.error(
      "usage: node own-usage.mjs report [--tz <zone>] [--ledger <file>] [--peers <file>]",
    );
    process.exit(2);
  }
  const timeZone = zoneOrLocal(argValue(argv, "tz"));
  const config = readPeersConfig(argValue(argv, "peers") ?? defaultPeersFile());
  for (const problem of config.problems) {
    console.error(`[own-usage] ${problem}`);
  }
  // The peers are asked first and answer while the ledger is read.
  const asked = config.peers.map((p) => fetchPeer(p, timeZone));
  const hours = await readOwnHours(argValue(argv, "ledger") ?? defaultLedgerFile());
  const peers = await Promise.all(asked);
  for (const p of peers) {
    if (p.error) {
      console.error(`[own-usage] peer ${p.id}: ${p.error}`);
    }
  }
  const report = ownUsageReport({ hours, peers, selfName: config.selfName, timeZone });
  process.stdout.write(JSON.stringify(report) + "\n");
}
