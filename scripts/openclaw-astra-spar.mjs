#!/usr/bin/env node
/**
 * FORK 2026-12-18 — the sparring partner, in one call (owner order: Astra 6.3 at max thinking is the main reasoner's
 * designer and sparring partner; the main reasoner still drives and does the work, and code stays on Opus).
 *
 *   node openclaw-astra-spar.mjs --kind design --ask "<the question, with the context Astra needs>"
 *   node openclaw-astra-spar.mjs --kind review --ask-file /path/brief.md
 *   node openclaw-astra-spar.mjs --verdict <id> taken|partly|rejected [--why "<one line>"]
 *   node openclaw-astra-spar.mjs --stats [--days 7]
 *
 * ask: checks the ChatGPT seat's fresh headroom (budget.usage), spawns Astra (`openai-codex/gpt-6.3-astra`, thinking max,
 * READ tools only, so the Codex harness runs it read-only and the code-on-Opus rule leaves it on Astra), waits for
 * it, and prints its answer into the caller's turn. No metered fallback: when the seat is out it prints
 * `ASTRA UNAVAILABLE` and exits 3, and the caller goes on alone.
 * Every call is one line in the ledger (`<state>/data/thalamus-v4/astra-spar.jsonl`); `--verdict` adds whether the
 * advice was taken; `--stats` sets both against Thalamus's nudges (`[thalamus-spar] nudge` in the gateway journal).
 *
 * Exit: 0 answer printed · 1 error · 2 usage · 3 seat out (go on alone) · 4 Astra did not answer in time (go on alone).
 * Wait cap: 540 s by default, at most 570 s (`--timeout <s>`); the child is aborted then, and a hard stop at cap + 20 s
 * (590 s at most) ends the script even if a gateway call hangs, so it always fits one 600 s Bash call.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const ASTRA_KEY = "openai-codex/gpt-6.3-astra"; // the route that sends max (src/shared/thalamus-advisor.ts)
const THINKING = "max";
const READ_TOOLS = "read,web_search,web_fetch,memory_search";
const KINDS = ["design", "fork", "stuck", "review", "ideas", "other"];
const VERDICTS = ["taken", "partly", "rejected"];
const MIN_HEADROOM = Number(process.env.OPENCLAW_ASTRA_SPAR_MIN_HEADROOM ?? "0.05");

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? undefined : argv[i + 1];
};
const has = (name) => argv.includes(`--${name}`);

const STATE = process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw");
const LEDGER =
  process.env.OPENCLAW_ASTRA_SPAR_LEDGER ??
  path.join(STATE, "data", "thalamus-v4", "astra-spar.jsonl");
const CHAT = (flag("chat") ?? process.env.TC_SESSION_KEY ?? "").trim();

function appendLedger(row) {
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  fs.appendFileSync(LEDGER, JSON.stringify(row) + "\n");
}
function readLedger() {
  try {
    return fs
      .readFileSync(LEDGER, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

// ── verdict ─────────────────────────────────────────────────────────────────────────────────────────────
if (has("verdict")) {
  const id = flag("verdict");
  const verdict = argv[argv.indexOf("--verdict") + 2];
  if (!id || !VERDICTS.includes(verdict)) {
    console.error(`usage: --verdict <id> ${VERDICTS.join("|")} [--why "<one line>"]`);
    process.exit(2);
  }
  if (!readLedger().some((r) => r.id === id && r.type === "ask")) {
    console.error(`no Astra call with id ${id} in ${LEDGER}`);
    process.exit(1);
  }
  appendLedger({
    type: "verdict",
    id,
    verdict,
    ...(flag("why") ? { why: flag("why").slice(0, 300) } : {}),
    chat: CHAT || undefined,
    ts: new Date().toISOString(),
  });
  console.log(`recorded: ${id} ${verdict}`);
  process.exit(0);
}

// ── stats ───────────────────────────────────────────────────────────────────────────────────────────────
if (has("stats")) {
  const days = Number(flag("days") ?? "7");
  const since = Date.now() - days * 86_400_000;
  const rows = readLedger().filter((r) => Date.parse(r.ts) >= since);
  const asks = rows.filter((r) => r.type === "ask");
  const verdicts = new Map(rows.filter((r) => r.type === "verdict").map((r) => [r.id, r.verdict]));
  let nudges = [];
  try {
    const out = execFileSync(
      "journalctl",
      [
        "_SYSTEMD_USER_UNIT=openclaw-gateway.service",
        "--since",
        `-${days} days`,
        "-o",
        "short-iso",
      ],
      { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
    nudges = out
      .split("\n")
      .filter((l) => l.includes("[thalamus-spar] nudge"))
      .map((l) => ({
        ts: Date.parse(l.slice(0, 25)),
        session: /session=(\S+)/.exec(l)?.[1] ?? "",
        moments: /moments=(\S+)/.exec(l)?.[1] ?? "",
      }));
  } catch {} // no journal on this host: the ledger half still prints
  // A nudge is taken up when the same chat asks Astra within 30 minutes of it.
  const taken = nudges.filter((n) =>
    asks.some(
      (a) =>
        a.chat === n.session && Date.parse(a.ts) - n.ts >= 0 && Date.parse(a.ts) - n.ts < 1_800_000,
    ),
  ).length;
  const count = (xs, key) =>
    Object.entries(xs.reduce((m, x) => ((m[key(x)] = (m[key(x)] ?? 0) + 1), m), {}))
      .map(([k, v]) => `${k} ${v}`)
      .join(", ") || "none";
  const ok = asks.filter((a) => a.status === "answered");
  console.log(`Astra sparring, last ${days} day(s)`);
  console.log(
    `calls: ${asks.length} (answered ${ok.length}; by status: ${count(asks, (a) => a.status)})`,
  );
  console.log(`by kind: ${count(asks, (a) => a.kind)}`);
  console.log(`ran at: ${count(ok, (a) => a.thinkingLevel ?? "?")}`);
  console.log(
    `advice: ${count(ok, (a) => verdicts.get(a.id) ?? "no verdict")}` +
      (ok.length
        ? ` (taken or partly: ${ok.filter((a) => ["taken", "partly"].includes(verdicts.get(a.id))).length}/${ok.length})`
        : ""),
  );
  console.log(
    `nudges: ${nudges.length} (${count(nudges, (n) => n.moments)}); followed by a call within 30 min: ${taken}` +
      (nudges.length ? ` (${Math.round((100 * taken) / nudges.length)} %)` : ""),
  );
  console.log(`chats that asked: ${new Set(asks.map((a) => a.chat).filter(Boolean)).size}`);
  process.exit(0);
}

// ── ask ─────────────────────────────────────────────────────────────────────────────────────────────────
const askFile = flag("ask-file");
const ask = (askFile ? fs.readFileSync(askFile, "utf8") : (flag("ask") ?? "")).trim();
const kind = flag("kind") ?? "other";
if (!ask || !KINDS.includes(kind)) {
  console.error(
    `usage: openclaw-astra-spar.mjs --kind ${KINDS.join("|")} --ask "<question + context>" | --ask-file <path>\n` +
      "       openclaw-astra-spar.mjs --verdict <id> taken|partly|rejected | --stats [--days N]",
  );
  process.exit(2);
}
// The wait cap. Astra at max can think for close to an hour on an agentic task (Vals AI, 2026-12-11: 56.6 min mean),
// but the caller is one foreground Bash call inside a live turn, and Claude Code ends a Bash call at 600 s. The cap stays
// under that ceiling so the caller always gets its exit 4 and goes on alone; the same value stops the child in the
// gateway (runTimeoutSeconds), so a slow Astra never keeps thinking after the caller has moved on. Thinking stays max.
const CAP_DEFAULT_S = 540;
const CAP_MAX_S = 570;
const timeoutS = Math.min(
  CAP_MAX_S,
  Math.max(60, Number(flag("timeout") ?? CAP_DEFAULT_S) || CAP_DEFAULT_S),
);
const id = `sp-${crypto.randomBytes(4).toString("hex")}`;
const startedAt = Date.now();

const ROLE = {
  design:
    "Propose two or three designs, each with its main trade-off, then say which one you would build and why.",
  fork: "Compare the approaches named below on what decides between them; pick one and say what would make you switch.",
  stuck:
    "An attempt has failed. Name the most likely causes in order, the one check that tells them apart, and the next step.",
  review:
    "Critique the change below before it merges: what is wrong or risky, what is missing, what you would change first.",
  ideas:
    "Give fresh, concrete ideas the asker is unlikely to have considered; mark the one you find most promising.",
  other: "Give your best independent view, concretely.",
};
const task = [
  "You are the sparring partner of another AI model (Claude Opus) that drives this task and does all of the work.",
  "It asks for your independent view before it commits. You advise; you do not do the work.",
  "You can READ files and search the web, but you cannot write, edit or run anything. Do not try.",
  ROLE[kind],
  "Be direct and specific. Mark any factual claim you have not checked as (unverified): the asker will check it.",
  "Stay under 600 words. Lead with your recommendation.",
  "",
  "=== The question ===",
  ask,
].join("\n");

// ── gateway client (same handshake as openclaw-spawn-subagent.mjs) ────────────────────────────────────────
// Same as openclaw-spawn-subagent.mjs: a `${VAR}` token reads the environment, then ~/.openclaw/.env.
function resolveConfigRef(v) {
  const m = typeof v === "string" ? /^\$\{([A-Z_][A-Z0-9_]*)\}$/.exec(v) : null;
  if (!m) return v;
  if (process.env[m[1]]) return process.env[m[1]];
  try {
    const fs = process.getBuiltinModule("node:fs");
    const p = process
      .getBuiltinModule("node:path")
      .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", ".env");
    for (const line of fs.readFileSync(p, "utf8").split("\n")) {
      const k = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (k && k[1] === m[1] && k[2]) return k[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  return undefined;
}
function resolveToken() {
  if (process.env.OPENCLAW_GATEWAY_TOKEN) return process.env.OPENCLAW_GATEWAY_TOKEN;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(STATE, "openclaw.json"), "utf-8"));
    return resolveConfigRef(cfg?.gateway?.auth?.token ?? cfg?.gateway?.controlUi?.auth?.token);
  } catch {
    return "";
  }
}
const TOKEN = resolveToken();
const WS_URL = (process.env.OPENCLAW_GATEWAY_URL ?? "http://127.0.0.1:18789")
  .replace(/^http/, "ws")
  .replace(/\/$/, "");

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, {
      headers: { Origin: "http://127.0.0.1:18790", Authorization: `Bearer ${TOKEN}` },
    });
    const pending = new Map();
    let n = 0;
    const call = (method, params) =>
      new Promise((res, rej) => {
        const rid = `spar-${++n}-${Date.now()}`;
        pending.set(rid, { res, rej });
        ws.send(JSON.stringify({ type: "req", id: rid, method, params }));
      });
    ws.on("message", (buf) => {
      let f;
      try {
        f = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (f.type === "event" && f.event === "connect.challenge") {
        call("connect", {
          minProtocol: 3,
          maxProtocol: 3,
          client: {
            id: "webchat-ui",
            displayName: "openclaw-astra-spar",
            version: "0.1",
            platform: "cli",
            mode: "webchat",
          },
          role: "operator",
          scopes: ["operator.admin"],
          caps: [],
          auth: { token: TOKEN },
        }).then(() => resolve({ call, close: () => ws.close() }), reject);
        return;
      }
      if (f.type === "res" && pending.has(f.id)) {
        const p = pending.get(f.id);
        pending.delete(f.id);
        f.ok ? p.res(f.payload) : p.rej(new Error(f.error?.message ?? JSON.stringify(f.error)));
      }
    });
    ws.on("error", reject);
  });
}

function textOf(m) {
  const c = m?.content;
  if (typeof c === "string") return c;
  return Array.isArray(c)
    ? c
        .map((b) =>
          typeof b === "string" ? b : b?.type === "text" || b?.type == null ? (b?.text ?? "") : "",
        )
        .join("")
    : (m?.text ?? "");
}
// The level the child runs at after the gateway's own checks: the session store, where a clamp writes its lower level
// (2026-12-18 14:03: max asked, `high` stored). Not the transcript: agent-core has no max and labels every max run
// xhigh there even when max goes on the wire. The wire effort itself is the journal line `[openai-effort] … sent=`.
function childThinking(childKey) {
  try {
    const store = JSON.parse(
      fs.readFileSync(path.join(STATE, "agents", "main", "sessions", "sessions.json"), "utf8"),
    );
    return store[childKey]?.thinkingLevel;
  } catch {
    return undefined;
  }
}

const row = {
  type: "ask",
  id,
  ts: new Date(startedAt).toISOString(),
  chat: CHAT || undefined,
  kind,
  model: ASTRA_KEY,
  askChars: ask.length,
};
const finish = (code, extra, lines) => {
  appendLedger({ ...row, ...extra, ms: Date.now() - startedAt });
  for (const l of lines) (code === 0 ? console.log : console.error)(l);
  process.exit(code);
};
// Hard stop. No gateway call above or below has its own timeout, so the cap must not depend on them answering:
// at timeoutS + 20 s (590 s at most, under the caller's 600 s Bash limit) the script gives up whatever is pending.
const HARD_STOP_S = timeoutS + 20;
setTimeout(() => {
  finish(4, { status: "hard-stop" }, [
    `ASTRA DID NOT ANSWER (hard stop at ${HARD_STOP_S} s). Go on alone.`,
  ]);
}, HARD_STOP_S * 1000);

if (!TOKEN)
  finish(1, { status: "error", error: "no gateway token" }, ["astra-spar: no gateway token"]);

let gw;
try {
  gw = await connect();
} catch (e) {
  finish(1, { status: "error", error: `connect: ${e.message}` }, [
    `astra-spar: cannot reach the gateway: ${e.message}`,
  ]);
}

// 1. Fresh headroom on the ChatGPT seat. No metered fallback: out of room means the caller goes on alone.
try {
  const usage = await gw.call("budget.usage", {});
  const route = usage?.billingRoutes?.codex ?? usage?.billingRoutes?.["openai-codex"];
  const room = typeof route?.headroom === "number" ? route.headroom : undefined;
  if (
    route?.kind !== "subscription" ||
    route?.availability !== "available" ||
    (room !== undefined && room < MIN_HEADROOM)
  ) {
    gw.close();
    finish(3, { status: "seat-out", seat: route ?? null }, [
      `ASTRA UNAVAILABLE: the ChatGPT seat is ${route?.availability ?? "unknown"}` +
        (room !== undefined
          ? `, headroom ${Math.round(room * 100)} % (floor ${Math.round(MIN_HEADROOM * 100)} %)`
          : "") +
        ". Go on alone; do not wait for it.",
    ]);
  }
} catch (e) {
  gw.close();
  finish(3, { status: "seat-unknown", error: e.message }, [
    `ASTRA UNAVAILABLE: no billing reading (${e.message}). Go on alone.`,
  ]);
}

// 2. Spawn the advisor: read tools only (read-only in the Codex harness, exempt from code-on-Opus), thinking max.
let spawned;
try {
  spawned = await gw.call("fork.subagents.spawn", {
    task,
    model: ASTRA_KEY,
    thinking: THINKING,
    label: `astra-spar-${kind}-${id.slice(3)}`,
    ...(CHAT ? { chatSessionKey: CHAT } : {}),
    runTimeoutSeconds: timeoutS,
    allowTools: READ_TOOLS.split(","),
  });
} catch (e) {
  gw.close();
  finish(1, { status: "spawn-refused", error: e.message }, [
    `astra-spar: spawn refused: ${e.message}. Go on alone.`,
  ]);
}
if (!spawned?.ok || !spawned.runId) {
  gw.close();
  finish(1, { status: "spawn-refused", error: spawned?.error }, [
    `astra-spar: spawn refused: ${spawned?.error ?? "no runId"}. Go on alone.`,
  ]);
}
const child = spawned.childSessionKey;
row.child = child;
row.runId = spawned.runId;

// 3. Wait in this turn, then read the answer back.
let waited;
try {
  // 10 s past the child's own run timeout, so an answer finished at the cap is still being written when we read it.
  waited = await gw.call("agent.wait", {
    runId: spawned.runId,
    timeoutMs: (timeoutS + 10) * 1000,
  });
} catch (e) {
  waited = { status: "error", error: e.message };
}
// agent.wait only stops waiting; it does not stop the child. Stop it, so a slow Astra never thinks on unseen.
if (waited?.status === "timeout") {
  try {
    await gw.call("chat.abort", {
      sessionKey: child,
      runId: spawned.runId,
      requesterSessionKey: CHAT || "agent:main:orchestrator",
    });
    row.abort = "sent";
  } catch (e) {
    row.abort = `refused: ${e.message}`;
  }
}
let answer = "";
try {
  const hist = await gw.call("chat.history", { sessionKey: child, limit: 20, maxChars: 40_000 });
  answer = textOf(
    (hist?.messages ?? []).findLast((m) => m?.role === "assistant" && textOf(m).trim()),
  ).trim();
} catch {} // an empty answer is reported below
gw.close();

const thinkingLevel = childThinking(child);
const secs = Math.round((Date.now() - startedAt) / 1000);
if (!answer) {
  finish(
    4,
    {
      status: waited?.status === "timeout" ? "timeout" : "no-answer",
      thinkingLevel,
      wait: waited?.status,
    },
    [
      `ASTRA DID NOT ANSWER (${waited?.status ?? "unknown"} after ${secs} s, child ${child}). Go on alone.`,
    ],
  );
}
finish(0, { status: "answered", thinkingLevel, answerChars: answer.length }, [
  `=== ASTRA 6.3 · ${kind} · thinking ${thinkingLevel ?? "?"} · ${secs} s · id ${id} ===`,
  answer,
  "=== end of Astra's advice ===",
  `You decide. Check its facts. Then record whether you used it: node ${fileURLToPath(import.meta.url)} --verdict ${id} taken|partly|rejected`,
]);
