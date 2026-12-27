#!/usr/bin/env node
/**
 * FORK 2026-12-22 (docket clearing): the clearing pass of the Docket, from the shell. lib/docket-clear.mjs decides,
 * lib/task-cards.mjs writes; this file reads the facts and keeps the record.
 *
 *   node docket-clear.mjs plan [--area <id> | --all] [--data <dir>] [--json] [--leads]   decide, change nothing
 *   node docket-clear.mjs run  [--area <id> | --all] [--data <dir>]    switched-on areas write, the others only report
 *   node docket-clear.mjs undo <card> [--data <dir>]                   put a cleared card back exactly as it was
 *   node docket-clear.mjs join <from> <into> --why "<why>" [--data <dir>]   join one card into another, by name
 *   node docket-clear.mjs mode [<area> on|dry] [--data <dir>]          which areas write (default: dry everywhere)
 *
 * <data> is the folder of the desk file (default ~/.openclaw/data): cards in task-cards/, decisions in
 * pending-decisions/. Records beside the cards: _clearing.json (modes), _clearing-last.json (the last pass, every
 * area, every decision) and _clearing-log.jsonl (every write, and its Undo). A pass holds _clearing.lock; a second
 * pass started meanwhile exits at once (the next ticket end or the night runs it again).
 * Facts: develop's merges (git, this checkout), ticket liveness (sessions.json, long jobs), each ticket's last
 * answer (its transcript's tail), the open decisions. --leads adds, for each card left open, the best lines of Zen
 * Mail's evidence index (apps/zen-mail/evidence.py): a lead for the report, never a reason to clear.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { planClearing } from "../lib/docket-clear.mjs";
import { isAreaId } from "../lib/pending-decisions.mjs";
import { createLiveness } from "../lib/task-cards-api.mjs";
import {
  areasOf,
  clearCard,
  findCard,
  joinCards,
  openNeedSet,
  readBoard,
  undoClear,
} from "../lib/task-cards.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const DAY = 86_400_000;
const MERGE_DAYS = 60;
const TAIL_BYTES = 400_000;

const cardsDirOf = (data) => path.join(data, "task-cards");
const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);

export function readModes(cardsDir) {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(cardsDir, "_clearing.json"), "utf8"));
    return new Set((Array.isArray(doc?.on) ? doc.on : []).filter(isAreaId));
  } catch {
    return new Set();
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function logLine(cardsDir, row) {
  fs.appendFileSync(path.join(cardsDir, "_clearing-log.jsonl"), `${JSON.stringify(row)}\n`);
}

/** develop's merges of the last MERGE_DAYS days: [{ sha, at, subject }]. */
export function developMerges(repo = REPO, now = Date.now()) {
  try {
    const out = execFileSync(
      "git",
      [
        "-C",
        repo,
        "log",
        "develop",
        "--merges",
        `--since=${new Date(now - MERGE_DAYS * DAY).toISOString()}`,
        "--format=%H%x09%ct%x09%s",
      ],
      { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    return out
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [sha, ct, ...rest] = l.split("\t");
        return { sha, at: Number(ct) * 1000, subject: rest.join("\t") };
      });
  } catch {
    return [];
  }
}

/** (ticketKey) -> { at, text } of the last assistant answer in its transcript, or null. */
export function finalReader(home = os.homedir()) {
  let rows = null;
  const cache = new Map();
  return (key) => {
    if (cache.has(key)) {
      return cache.get(key);
    }
    let out = null;
    try {
      rows ??= JSON.parse(
        fs.readFileSync(path.join(home, ".openclaw/agents/main/sessions/sessions.json"), "utf8"),
      );
      const file = rows?.[key]?.sessionFile;
      if (typeof file === "string" && file.endsWith(".jsonl")) {
        const size = fs.statSync(file).size;
        const fd = fs.openSync(file, "r");
        const len = Math.min(size, TAIL_BYTES);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        fs.closeSync(fd);
        const lines = buf.toString("utf8").split("\n");
        for (let i = lines.length - 1; i >= 0 && !out; i--) {
          let o;
          try {
            o = JSON.parse(lines[i]);
          } catch {
            continue;
          }
          const m = o?.message;
          if (o?.type !== "message" || m?.role !== "assistant") {
            continue;
          }
          const text =
            typeof m.content === "string"
              ? m.content
              : (Array.isArray(m.content) ? m.content : [])
                  .map((b) => (b?.type === "text" ? (b.text ?? "") : ""))
                  .join("");
          const at = Date.parse(o.timestamp);
          if (text.trim() && Number.isFinite(at)) {
            out = { at, text };
          }
        }
      }
    } catch {}
    cache.set(key, out);
    return out;
  };
}

/** Zen Mail's evidence index on one card: its best lines since the card's last change. Report only. */
function leadsOf(card) {
  const script = path.join(REPO, "apps/zen-mail/evidence.py");
  const since = new Date(card.changedAt || card.createdAt || 0).toISOString().slice(0, 19);
  const words = [card.title, ...card.steps.map((s) => s.label)].join(" ").slice(0, 600);
  try {
    const out = execFileSync(
      "python3",
      ["-E", "-s", script, "search", "--json", "--since", since, words],
      {
        cwd: path.dirname(script),
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return JSON.parse(out)
      .slice(0, 2)
      .map((h) => ({ at: h.at, kind: h.kind, text: String(h.text).slice(0, 200) }));
  } catch {
    return [];
  }
}

/** (sha) -> { inDevelop, at } for a commit of this checkout, null when the word is no commit. */
export function commitReader(repo = REPO) {
  const cache = new Map();
  const git = (args) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  return (sha) => {
    if (!cache.has(sha)) {
      let out = null;
      try {
        const full = git(["rev-parse", "--verify", "-q", `${sha}^{commit}`]);
        let inDevelop = true;
        try {
          git(["merge-base", "--is-ancestor", full, "develop"]);
        } catch {
          inDevelop = false;
        }
        out = { inDevelop, at: Number(git(["log", "-1", "--format=%ct", full])) * 1000 };
      } catch {}
      cache.set(sha, out);
    }
    return cache.get(sha);
  };
}

export function gatherFacts({ data, home = os.homedir(), now = Date.now(), repo = REPO } = {}) {
  const liveness = createLiveness({ home });
  return {
    commit: commitReader(repo),
    merges: developMerges(repo, now),
    live: liveness.at(now),
    final: finalReader(home),
    openNeeds: openNeedSet(path.join(data, "pending-decisions")),
  };
}

/** One pass over the areas. write: the switched-on areas change; the rest are reported. -> the pass record. */
export function runPass({ data, areas, write, facts, now = Date.now(), leads = false }) {
  const cardsDir = cardsDirOf(data);
  const on = readModes(cardsDir);
  const record = { v: 1, at: now, areas: {} };
  for (const area of areas) {
    const cards = readBoard(cardsDir, area).cards;
    const decisions = planClearing({ cards, openNeeds: facts.openNeeds, facts, now });
    const mode = write && on.has(area) ? "on" : "dry";
    for (const d of decisions) {
      if (d.outcome !== "open" && mode === "on") {
        const r =
          d.outcome === "closed"
            ? clearCard(cardsDir, area, d.id, { why: d.why, source: d.source }, now)
            : joinCards(cardsDir, area, d.id, d.into, { why: d.why, source: d.source }, now);
        d.applied = r.ok ? true : r.why;
        if (r.ok) {
          logLine(cardsDir, {
            at: now,
            area,
            act: d.outcome,
            id: d.id,
            into: d.into,
            why: d.why,
            source: d.source,
          });
        }
      }
      if (leads && d.outcome === "open" && d.why === "no proof found") {
        const c = cards.find((x) => x.id === d.id);
        d.leads = c ? leadsOf(c) : [];
      }
    }
    const count = (o) => decisions.filter((d) => d.outcome === o).length;
    record.areas[area] = {
      mode,
      open: count("open"),
      closed: count("closed"),
      joined: count("joined"),
      decisions,
    };
  }
  return record;
}

function withPassLock(cardsDir, fn) {
  const lock = path.join(cardsDir, "_clearing.lock");
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > 10 * 60_000) {
      fs.rmSync(lock, { force: true });
    }
  } catch {}
  let fd;
  try {
    fd = fs.openSync(lock, "wx");
  } catch {
    return null;
  }
  try {
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return { value: fn() };
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function parse(argv) {
  const flags = { data: path.join(os.homedir(), ".openclaw/data") };
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data" || a === "--area" || a === "--why") {
      flags[a.slice(2)] = argv[++i];
    } else if (a === "--all" || a === "--json" || a === "--leads") {
      flags[a.slice(2)] = true;
    } else {
      args.push(a);
    }
  }
  return { cmd: args[0], args: args.slice(1), flags };
}

function areasFor(cardsDir, flags) {
  if (flags.area) {
    return isAreaId(flags.area) ? [flags.area] : [];
  }
  return areasOf(cardsDir);
}

function print(record, json) {
  if (json) {
    console.log(JSON.stringify(record, null, 2));
    return;
  }
  for (const [area, r] of Object.entries(record.areas)) {
    console.log(`${area} [${r.mode}]: ${r.open} open, ${r.closed} closed, ${r.joined} joined`);
    for (const d of r.decisions) {
      if (d.outcome === "open" && !d.leads?.length) {
        continue;
      }
      const src = d.source
        ? ` [${d.source.kind} ${new Date(d.source.at).toISOString().slice(0, 16)}] ${d.source.ref}`
        : "";
      console.log(
        `  ${d.outcome.padEnd(6)} ${d.id} ${d.title}${d.into ? ` -> ${d.into}` : ""}\n         ${d.why}${src}`,
      );
      for (const l of d.leads ?? []) {
        console.log(`         lead ${l.at?.slice(0, 16)} ${l.kind}: ${l.text}`);
      }
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { cmd, args, flags } = parse(argv);
  const cardsDir = cardsDirOf(flags.data);
  const now = Date.now();
  if (cmd === "plan" || cmd === "run") {
    const areas = areasFor(cardsDir, flags);
    const facts = gatherFacts({ data: flags.data, now });
    const done = withPassLock(cardsDir, () =>
      runPass({ data: flags.data, areas, write: cmd === "run", facts, now, leads: !!flags.leads }),
    );
    if (!done) {
      console.error("docket-clear: another pass runs; nothing done");
      return 0;
    }
    const record = done.value;
    if (cmd === "run") {
      writeAtomic(
        path.join(cardsDir, "_clearing-last.json"),
        `${JSON.stringify(record, null, 2)}\n`,
      );
    }
    print(record, !!flags.json);
    return 0;
  }
  if (cmd === "undo" && args[0]) {
    const hit = findCard(cardsDir, args[0], { follow: false });
    if (!hit) {
      console.error(`no card ${args[0]}`);
      return 1;
    }
    const r = undoClear(cardsDir, hit.area, args[0], now);
    if (r.ok) {
      logLine(cardsDir, { at: now, area: hit.area, act: "undo", id: args[0], by: "cli" });
    }
    console.log(r.ok ? `put back: ${args[0]}` : `refused: ${r.why}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === "join" && args[0] && args[1]) {
    const hit = findCard(cardsDir, args[0], { follow: false });
    if (!hit || !flags.why) {
      console.error(hit ? "join needs --why" : `no card ${args[0]}`);
      return 1;
    }
    const source = { kind: "butler", ref: `joined by name: ${flags.why}`.slice(0, 300), at: now };
    const r = joinCards(cardsDir, hit.area, args[0], args[1], { why: flags.why, source }, now);
    if (r.ok) {
      logLine(cardsDir, {
        at: now,
        area: hit.area,
        act: "joined",
        id: args[0],
        into: args[1],
        why: flags.why,
        source,
      });
    }
    console.log(r.ok ? `joined ${args[0]} into ${args[1]}` : `refused: ${r.why}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === "mode") {
    const on = readModes(cardsDir);
    if (args[0]) {
      if (!isAreaId(args[0]) || !["on", "dry"].includes(args[1])) {
        console.error("mode <area> on|dry");
        return 1;
      }
      args[1] === "on" ? on.add(args[0]) : on.delete(args[0]);
      writeAtomic(
        path.join(cardsDir, "_clearing.json"),
        `${JSON.stringify({ v: 1, on: [...on].toSorted() }, null, 2)}\n`,
      );
    }
    console.log(`writes in: ${[...on].join(", ") || "(none, dry run everywhere)"}`);
    return 0;
  }
  console.error(
    "usage: docket-clear.mjs plan|run [--area <id>|--all] [--data <dir>] [--json] [--leads] | undo <card> | join <from> <into> --why <why> | mode [<area> on|dry]",
  );
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().then((code) => process.exit(code));
}
