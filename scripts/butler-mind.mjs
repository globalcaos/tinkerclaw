#!/usr/bin/env node
import { createHash } from "node:crypto";
// The butler's mind (2026-12-22). Runs every few minutes from a systemd user timer on the gateway host. It reads what
// changed in each area since the architect last saw that area's script played (the docket's cards, the panel's open
// questions, finished steps), asks the free local model (Qwen4 on the Spark) to choose what is worth showing and in
// what order, checks the answer against fixed lists, and writes ~/.openclaw/data/butler-mind/script.json for the page.
// The model never writes a target or a sentence: it picks facts by number and acts from a list; code makes the rest.
// Qwen4 is reached through the Pi's tunnel :18140 (the Spark's private Ollama). If it is off or answers badly, code writes a simpler script. Off switch (switch.json `on: false`) = no work.
//
//   node scripts/butler-mind.mjs [--dry] [--no-model]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = process.env.HOME ?? "/home/user";
const DATA = path.join(HOME, ".openclaw/data");
const DIR = path.join(DATA, "butler-mind");
const QWEN_URL = process.env.BUTLER_QWEN_URL ?? "http://127.0.0.1:18140";
const QWEN_MODEL = process.env.BUTLER_QWEN_MODEL ?? "swift-qwen4-abl:35b-a3b";
const DAY = 24 * 3600_000;

export const MOOD_ACTS = ["think", "read", "wave", "stroll"];
export const FACT_ACTS = ["ladder", "point"];

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf-8"));
  } catch {
    return null;
  }
};
const ms = (v) =>
  typeof v === "number" ? v : Number.isFinite(Date.parse(v ?? "")) ? Date.parse(v) : 0;

/** What changed in one area since `since`. Pure: the files' parsed contents in, a short list of facts out. */
export function buildFacts(cardsFile, pendingFile, since) {
  const facts = [];
  const open = (pendingFile?.items ?? []).filter(
    (i) => i && i.state === "open" && typeof i.id === "string",
  );
  if (open.length) {
    const newest = open.toSorted((a, b) => ms(b.at) - ms(a.at))[0];
    facts.push({
      kind: "waiting",
      n: open.length,
      target: { kind: "pending", id: newest.id },
      label: newest.title ?? "",
      fresh: ms(newest.at) > since,
    });
  }
  const cards = (cardsFile?.cards ?? []).filter(
    (c) => c && typeof c.id === "string" && !c.dismissedAt && !c.dropped,
  );
  const finished = cards
    .map((c) => ({
      c,
      at: Math.max(
        0,
        ...(c.steps ?? []).filter((s) => s.state === "done").map((s) => ms(s.changedAt)),
      ),
    }))
    .filter((x) => x.at > since)
    .toSorted((a, b) => b.at - a.at);
  if (finished.length)
    facts.push({
      kind: "finished",
      n: finished.length,
      target: { kind: "card", id: finished[0].c.id },
      label: finished[0].c.title ?? "",
      fresh: true,
    });
  const fresh = cards
    .filter((c) => ms(c.createdAt) > since)
    .toSorted((a, b) => ms(b.createdAt) - ms(a.createdAt));
  if (fresh.length)
    facts.push({
      kind: "new",
      n: fresh.length,
      target: { kind: "card", id: fresh[0].id },
      label: fresh[0].title ?? "",
      fresh: true,
    });
  const moved = cards
    .filter((c) => !fresh.includes(c) && !finished.some((f) => f.c === c))
    .map((c) => ({
      c,
      at: Math.max(
        0,
        ...(c.steps ?? []).filter((s) => s.state !== "done").map((s) => ms(s.changedAt)),
      ),
    }))
    .filter((x) => x.at > since)
    .toSorted((a, b) => b.at - a.at);
  if (moved.length)
    facts.push({
      kind: "moved",
      n: moved.length,
      target: { kind: "card", id: moved[0].c.id },
      label: moved[0].c.title ?? "",
      fresh: true,
    });
  // Waiting questions that are not new still count, but come after anything that is.
  return facts.toSorted((a, b) => Number(b.fresh) - Number(a.fresh));
}

/** The script code writes alone: the first two facts, each pointed at from the floor. Never the ladder: since the
 *  owner's orders of 2026-12-22 18:43 and 2026-12-23 07:53 it comes out only when he asks to be shown something. */
export function codeScript(facts) {
  if (!facts.length) return null;
  const steps = facts.slice(0, 2).map((f) => ({
    act: "point",
    target: f.target,
    say: { kind: f.kind, n: f.n },
  }));
  return { source: "code", steps };
}

/** Turns the model's choice ({steps:[{act, fact?}]}) into a script, or null if it names anything unknown. */
export function scriptFromChoice(choice, facts) {
  const raw = choice?.steps;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5) return null;
  const steps = [];
  const used = new Set();
  for (const s of raw) {
    if (!s || typeof s.act !== "string") return null;
    if (MOOD_ACTS.includes(s.act)) {
      if (s.fact !== undefined && s.fact !== null) return null;
      steps.push({ act: s.act });
      continue;
    }
    if (!FACT_ACTS.includes(s.act)) return null;
    const i =
      typeof s.fact === "number"
        ? s.fact - 1
        : Number.parseInt(String(s.fact ?? "").replace(/\D/g, ""), 10) - 1;
    const f = facts[i];
    if (!f || used.has(i)) return null;
    used.add(i);
    // A model that still answers "ladder" gets a point from the floor (no ladder by himself, 2026-12-23).
    const act = s.act === "ladder" ? "point" : s.act;
    steps.push({ act, target: f.target, say: { kind: f.kind, n: f.n } });
  }
  if (!used.size) return null;
  return { source: "qwen", steps };
}

async function askQwen(areaName, facts) {
  const list = facts
    .map((f, i) => `${i + 1}. ${f.kind} (${f.n}) — "${String(f.label).slice(0, 90)}"`)
    .join("\n");
  const prompt =
    `You direct a small butler figure who lives at the bottom of the owner's work page, area "${areaName}". ` +
    `When the owner opens the page the butler shows him what changed. Facts:\n${list}\n\n` +
    `Choose at most 3 facts worth showing, most useful first (a question waiting for the owner beats news). ` +
    `Acts: "ladder" (climb to the fact's card and point, for the most important one), "point" (point from the floor), ` +
    `and optional mood acts without a fact: "think", "read", "wave", "stroll" (at most one, at the start or end). ` +
    `Answer only JSON: {"steps":[{"act":"ladder","fact":1},{"act":"point","fact":2}]}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 90_000);
  try {
    const r = await fetch(`${QWEN_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctl.signal,
      body: JSON.stringify({
        model: QWEN_MODEL,
        stream: false,
        think: false,
        format: "json",
        // num_ctx must match the loaded model or Ollama reloads it for every chat that shares the slot.
        options: { temperature: 0.5, num_predict: 200, num_ctx: 262144 },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!r.ok) throw new Error(`qwen ${r.status}`);
    const d = await r.json();
    return JSON.parse(d?.message?.content ?? "null");
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (readJson(path.join(DIR, "switch.json"))?.on === false) {
    console.log("butler-mind: switched off, nothing to do");
    return;
  }
  const now = Date.now();
  const seen = readJson(path.join(DIR, "seen.json"))?.areas ?? {};
  const state = readJson(path.join(DIR, "state.json")) ?? { areas: {} };
  const prev = readJson(path.join(DIR, "script.json")) ?? { areas: {} };
  const areas = new Set(
    [
      ...fs.readdirSync(path.join(DATA, "task-cards")),
      ...fs.readdirSync(path.join(DATA, "pending-decisions")),
    ]
      .filter((f) => /^[a-z0-9-]{1,40}\.json$/.test(f))
      .map((f) => f.slice(0, -5)),
  );
  const out = { v: 1, made: now, areas: {} };
  const book = readJson(path.join(DATA, "tinker-ui-state.json"));
  const names = areaNames(book);
  for (const area of areas) {
    const since = Math.max(seen[area] ?? 0, now - DAY);
    const facts = buildFacts(
      readJson(path.join(DATA, "task-cards", `${area}.json`)),
      readJson(path.join(DATA, "pending-decisions", `${area}.json`)),
      since,
    );
    if (!facts.length) continue;
    const sig = createHash("sha1")
      .update(JSON.stringify(facts.map((f) => [f.kind, f.n, f.target.id])))
      .digest("hex")
      .slice(0, 12);
    if (state.areas[area]?.sig === sig && prev.areas?.[area]) {
      out.areas[area] = prev.areas[area];
      continue;
    }
    let script = null;
    if (!args.has("--no-model")) {
      try {
        script = scriptFromChoice(await askQwen(names[area] ?? area, facts), facts);
        if (!script) console.log(`butler-mind: ${area}: model answer refused, code writes it`);
      } catch (err) {
        console.log(
          `butler-mind: ${area}: model not reached (${err?.message ?? err}), code writes it`,
        );
      }
    }
    script ??= codeScript(facts);
    if (!script) continue;
    out.areas[area] = { ...script, made: now };
    state.areas[area] = { sig, at: now };
    console.log(
      `butler-mind: ${area}: ${script.source}, ${script.steps.map((s) => s.act + (s.say ? `:${s.say.kind}` : "")).join(" ")}`,
    );
  }
  if (args.has("--dry")) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  fs.mkdirSync(DIR, { recursive: true });
  for (const [f, v] of [
    ["script.json", out],
    ["state.json", state],
  ]) {
    const tmp = path.join(DIR, `.${f}.${process.pid}`);
    fs.writeFileSync(tmp, JSON.stringify(v));
    fs.renameSync(tmp, path.join(DIR, f));
  }
}

function areaNames(state) {
  const find = (o) => {
    if (!o || typeof o !== "object") return null;
    if (typeof o["areas:book"] === "string") return o["areas:book"];
    for (const v of Object.values(o)) {
      const r = find(v);
      if (r) return r;
    }
    return null;
  };
  try {
    const raw = find(state);
    const book = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Object.fromEntries((book?.areas ?? []).map((a) => [a.id, a.name]));
  } catch {
    return {};
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("butler-mind failed", err);
    process.exit(1);
  });
}
