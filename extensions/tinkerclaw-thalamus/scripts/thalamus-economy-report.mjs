#!/usr/bin/env node
// thalamus-economy-report.mjs: what the model calls really cost in tokens, before and after a cut-off, read-only.
// FOR: Thalamus economy lane A (2026-12-13). goal: more work per subscription allowance. Shows where tokens go
//      (uncached input, cache read, cache write, output), how many warm model switches re-sent a whole context,
//      and how many the phase hold kept (gateway journal `[thalamus-phase]`).
// FROM: transcripts in ~/.openclaw/agents/main/sessions/*.jsonl (assistant rows carry provider, model, usage).
//       Rows are deduplicated by (message time, provider, model, usage): checkpoint copies and replays repeat rows.
// LIMITS: counts are MEASURED; the "weighted" column is an ESTIMATE built from assumed API price ratios
//      (subscription seats are billed in quota, not by these prices). Verified work (a merged commit, an
//      accepted answer) is not in transcripts, so prompts and calls are the only work denominators here.
//      No prompt text, file name or session key is printed; provider shares are local aggregates only.
// USAGE: node thalamus-economy-report.mjs [--cut ISO] [--days N] [--json]
//        --cut splits the window into before/after (default: no split). --days: window before now (default 7).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const days = Number(opt("--days", "7"));
const cutMs = args.includes("--cut") ? Date.parse(opt("--cut") ?? "") : undefined;
const asJson = args.includes("--json");
const nowMs = Date.now();
const fromMs = nowMs - days * 86_400_000;
if (!(days > 0) || [fromMs, cutMs ?? 0].some((ms) => Number.isNaN(new Date(ms).getTime()))) {
  console.error(
    "usage: thalamus-economy-report.mjs [--cut ISO] [--days N] [--json]  (--cut takes a date, --days a number)",
  );
  process.exit(2);
}
const dir = path.join(os.homedir(), ".openclaw/agents/main/sessions");

// ESTIMATE: relative price of one token of each kind, input = 1. Anthropic publishes cache read 0.1x and a
// 5-minute cache write 1.25x; OpenAI bills cached input at a discount and no write. Output ratios are assumed.
const WEIGHT = {
  anthropic: { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 },
  openai: { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 8 },
  other: { input: 1, cacheRead: 0.25, cacheWrite: 1, output: 4 },
};
const family = (p) =>
  /claude|anthropic/.test(p) ? "anthropic" : /codex|openai/.test(p) ? "openai" : "other";
const boardKey = (p, m) => `${p === "codex" ? "openai-codex" : p}/${m}`;
const ttlMs = (p) => (p === "claude-code" ? 3_600_000 : 300_000);
const WARM_MIN = 16_000;

const blank = () => ({
  calls: 0,
  prompts: 0,
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  weighted: 0,
  outputWeighted: 0,
  warmSwitches: 0,
  warmSwitchesCrossSupply: 0,
  warmSwitchRebuild: 0,
  byFamily: {},
});
const buckets = cutMs ? { before: blank(), after: blank() } : { window: blank() };
const bucketOf = (t) => (cutMs ? (t < cutMs ? buckets.before : buckets.after) : buckets.window);

const seen = new Set();
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith(".jsonl") && !f.includes(".trajectory"))
  .map((f) => path.join(dir, f))
  .filter((f) => fs.statSync(f).mtimeMs >= fromMs);

for (const file of files) {
  let prev; // last assistant call in this file: { key, provider, t, ctx }
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"role"')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const m = row.message;
    const t = Date.parse(row.timestamp ?? "");
    if (!m || !Number.isFinite(t) || t < fromMs) continue;
    const b = bucketOf(t);
    if (m.role === "user") {
      const content = Array.isArray(m.content) ? m.content : [];
      if (!content.some((c) => c?.type === "tool_result" || c?.type === "toolResult")) {
        const id = `u|${m.timestamp ?? row.timestamp}|${JSON.stringify(m.content ?? null).length}`;
        if (!seen.has(id)) {
          seen.add(id);
          b.prompts += 1;
        }
      }
      continue;
    }
    if (m.role !== "assistant" || !m.usage || !m.provider || m.provider === "openclaw") continue;
    const u = m.usage;
    const n = {
      input: u.input ?? 0,
      cacheRead: u.cacheRead ?? 0,
      cacheWrite: u.cacheWrite ?? 0,
      output: u.output ?? 0,
    };
    const key = boardKey(m.provider, m.model);
    const last = prev;
    prev = { key, provider: m.provider, t, ctx: n.input + n.cacheRead + n.cacheWrite };
    // A copied row counts nothing again, but the next call of this file still follows it.
    const id = `a|${m.timestamp ?? row.timestamp}|${m.provider}|${m.model}|${u.input}|${u.output}|${u.cacheRead}|${u.cacheWrite}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const fam = family(m.provider);
    const w = WEIGHT[fam];
    const weighted =
      n.input * w.input +
      n.cacheRead * w.cacheRead +
      n.cacheWrite * w.cacheWrite +
      n.output * w.output;
    b.calls += 1;
    for (const k of ["input", "cacheRead", "cacheWrite", "output"]) b[k] += n[k];
    b.weighted += weighted;
    b.outputWeighted += n.output * w.output;
    b.byFamily[fam] = (b.byFamily[fam] ?? 0) + weighted;
    if (last && last.key !== key && t - last.t < ttlMs(last.provider) && last.ctx >= WARM_MIN) {
      b.warmSwitches += 1;
      if (family(last.provider) !== fam) b.warmSwitchesCrossSupply += 1;
      b.warmSwitchRebuild += n.input + n.cacheWrite;
    }
  }
}

// Phase holds and re-picks, from the gateway journal (counts only).
let holds = { held: 0, since: undefined };
try {
  const sinceMs = cutMs ?? fromMs;
  const since = new Date(sinceMs).toISOString();
  // In seconds since 1970: journalctl reads a plain date and time as local time.
  const at = `@${Math.floor(sinceMs / 1000)}`;
  const out = execFileSync(
    "journalctl",
    ["--user", "-u", "openclaw-gateway.service", "--since", at, "-o", "cat", "--no-pager"],
    { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] },
  );
  holds = { held: out.split("\n").filter((l) => l.includes("[thalamus-phase] ")).length, since };
} catch {
  holds = { held: null, since: "journal unavailable" };
}

const pct = (a, b) => (b > 0 ? `${((100 * a) / b).toFixed(1)}%` : "-");
const M = (x) => `${(x / 1e6).toFixed(1)}M`;
const summary = Object.fromEntries(
  Object.entries(buckets).map(([name, b]) => {
    const inTotal = b.input + b.cacheRead + b.cacheWrite;
    return [
      name,
      {
        ...b,
        cacheHit: inTotal ? b.cacheRead / inTotal : null,
        weightedPerPrompt: b.prompts ? b.weighted / b.prompts : null,
        weightedPerCall: b.calls ? b.weighted / b.calls : null,
        outputShareOfWeighted: b.weighted ? b.outputWeighted / b.weighted : null,
      },
    ];
  }),
);

if (asJson) {
  console.log(
    JSON.stringify(
      { days, cut: cutMs ? new Date(cutMs).toISOString() : null, summary, holds },
      null,
      2,
    ),
  );
} else {
  console.log(
    `Thalamus economy, last ${days} day(s)${cutMs ? `, split at ${new Date(cutMs).toISOString()}` : ""}`,
  );
  console.log(
    "Measured: calls, prompts, token counts, switches. Estimate: 'weighted' (assumed API price ratios).",
  );
  for (const [name, s] of Object.entries(summary)) {
    console.log(`\n[${name}] prompts ${s.prompts}, calls ${s.calls}`);
    console.log(
      `  input uncached ${M(s.input)} · cache read ${M(s.cacheRead)} · cache write ${M(s.cacheWrite)} · output ${M(s.output)} · cache hit ${pct(s.cacheRead, s.input + s.cacheRead + s.cacheWrite)}`,
    );
    console.log(
      `  weighted (estimate) ${M(s.weighted)} · per prompt ${s.weightedPerPrompt ? Math.round(s.weightedPerPrompt).toLocaleString() : "-"} · output share ${s.outputShareOfWeighted != null ? pct(s.outputShareOfWeighted, 1) : "-"}`,
    );
    console.log(
      `  warm switches ${s.warmSwitches} (cross-seat ${s.warmSwitchesCrossSupply}) · first-call rebuild ${M(s.warmSwitchRebuild)} tokens`,
    );
    const fam = Object.entries(s.byFamily)
      .map(([f, x]) => `${f} ${pct(x, s.weighted)}`)
      .join(", ");
    console.log(`  provider share of weighted (local aggregate): ${fam || "-"}`);
  }
  console.log(`\nphase holds in gateway journal since ${holds.since}: ${holds.held ?? "unknown"}`);
}
