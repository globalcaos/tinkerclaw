#!/usr/bin/env node
import { spawnSync } from "node:child_process";
/**
 * FORK 2026-06-11: openclaw-orchestrate -- CLI wrapper around the
 * prefrontal.recipe.orchestrate RPC, the sibling of openclaw-spawn-subagent.
 *
 * Purpose: give Jarvis-inside-tinker-bridge a way to run a MULTI-agent dynamic
 * workflow (decompose -> fan out N units in parallel/pipeline -> verify) from a
 * shell, where EVERY spawned unit routes through fork.subagents.spawn ->
 * spawnSubagentDirect -> a `claude-code/*` child = a fresh tinker-sp-* ClaudeCodeWorker
 * spawned through the IDENTICAL subscription-billed harness (systemd-run --pipe +
 * closed env allowlist + harness-strip). So the whole fan-out stays on the Max
 * subscription -- never the metered API -- and every leaf is its own tinker-sp-*
 * node on the Prefrontal effort tree. This is the controlled replication of
 * Claude Code's ultracode dynamic-workflows (native workflows fork un-harnessed
 * `claude` processes that trip Anthropic's overage classifier -> metered).
 *
 * The orchestrate RPC BLOCKS until the whole script finishes (it awaits
 * runOrchestrationScript), so the WS timeout here is large (default 30 min).
 *
 * The orchestration script body may use: agent(prompt, {schema?, label?}),
 * parallel(thunks), pipeline(items, ...stages), phase(title), log(message), args.
 *
 * Usage:
 *   openclaw-orchestrate --script-file <path.js> [--args '<json>']
 *     [--session <sessionKey>] [--label name] [--timeout 1800] [--json]
 *     [--detach [--id <slug>] [--wake-session <sessionKey>]]
 *   openclaw-orchestrate --status <id>
 *
 * Exit 4: not started, host short of memory (swap over 80 % full AND under 1.5 GB RAM available;
 * scripts/lib/memory-preflight.mjs). --force skips that check.
 *
 * --detach (FORK 2026-10-01, bug-log [fanout-dies-with-its-worker]; scripts/lib/fanout-unit.mjs)
 * runs the fan-out as its own systemd user unit `tinkerclaw-fanout-<id>` and returns at once: the
 * worker that launched it can end its turn, and its process, the pool's idle sweep and the 3-hour
 * run limit no longer take the fan-out down. The result lands in ~/.openclaw/fanout/<id>/
 * (result.json, done.json, run.log) and the chat in --wake-session (default $TC_SESSION_KEY) is
 * woken with chat.send when it ends. --status <id> prints whether it is running, done, failed or
 * dead (unit gone, no done.json) and exits 0 / 0 / 1 / 3.
 *
 * The fan-out itself still runs inside the gateway (prefrontal.recipe.orchestrate): a gateway
 * restart ends it. The runner now notices the closed connection at once and reports the failure,
 * instead of waiting out its timeout.
 *
 * --session defaults to the HEADLESS SINK `agent:main:orchestrator` (2026-08-04),
 * never the human Main tab. Unlike the spawn CLI the field cannot be omitted --
 * PrefrontalKitOrchestrateParamsSchema declares `sessionKey` REQUIRED with
 * `additionalProperties: false` -- so the default is a substituted literal.
 * Pass --session explicitly only to attribute the run to a real live tab.
 *
 * Environment:
 *   OPENCLAW_GATEWAY_URL     default: http://127.0.0.1:18789 (WS derived)
 *   OPENCLAW_GATEWAY_TOKEN   required (or present in ~/.openclaw/openclaw.json)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  buildDetachedLaunch,
  buildFanoutWakeMessage,
  deliverFanoutWake,
  fanoutRoot,
  gatewayCall,
  isValidFanoutId,
  newFanoutId,
  readFanoutStatus,
  statusExitCode,
  systemctlIsActive,
  writeJsonAtomic,
} from "./lib/fanout-unit.mjs";
import { judgeMemory, readMeminfo } from "./lib/memory-preflight.mjs";

const argv = process.argv.slice(2);
function flag(name, fallback = undefined) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) {
    return fallback;
  }
  return argv[i + 1];
}
function boolFlag(name) {
  return argv.includes(`--${name}`);
}

// --status <id>: is a detached fan-out alive? Needs no gateway.
{
  const statusId = flag("status");
  if (statusId != null) {
    const status = isValidFanoutId(statusId)
      ? readFanoutStatus(statusId)
      : { id: statusId, state: "unknown" };
    console.log(JSON.stringify(status));
    process.exit(statusExitCode(status.state));
  }
}

const SCRIPT_FILE = flag("script-file") ?? flag("script");
if (!SCRIPT_FILE) {
  console.error("openclaw-orchestrate: --script-file <path> is required");
  console.error(
    '  usage: openclaw-orchestrate --script-file plan.js [--args \'{"q":"..."}\'] [--session <sessionKey>] [--label name]',
  );
  process.exit(2);
}
let SCRIPT;
try {
  SCRIPT = fs.readFileSync(SCRIPT_FILE, "utf-8");
} catch (err) {
  console.error(`openclaw-orchestrate: cannot read --script-file ${SCRIPT_FILE}: ${String(err)}`);
  process.exit(2);
}

// Memory preflight (FORK 2026-11-21, scripts/lib/memory-preflight.mjs): on a host with swap full
// and little RAM left, a fan-out gets the gateway OOM-killed and dies with it. Refuse with exit 4
// (only the launch is checked, not the inner run of a detached unit). --force overrides.
if (!flag("result-dir") && !boolFlag("force")) {
  const meminfo = readMeminfo();
  const mem = meminfo ? judgeMemory(meminfo) : { ok: true };
  if (!mem.ok) {
    console.error(
      `openclaw-orchestrate: not starting, the host is short of memory (${mem.reason}). ` +
        "A fan-out now would likely get the gateway killed. Free memory first, or pass --force.",
    );
    process.exit(4);
  }
}

// TWO RUNNERS, TWO PLAN FORMATS -- tolerate the other one instead of dying on it.
//
// Claude Code's Workflow tool REQUIRES plans to start with `export const meta =
// {...}`. This CLI evaluates the file as a plain async function BODY, where any
// `export` is a hard syntax error ("Unexpected token 'export'") that names
// neither the file nor the real problem. Authors move between the two runners
// constantly and the header is muscle memory, so strip a leading meta block and
// carry on rather than making everyone lose a round trip to rediscover this.
//
// Deliberately narrow: only an `export const meta = { ... }` at the very top,
// balanced by brace counting (string/comment-naive, which is fine for a literal
// that is required to be a pure object literal). Anything else still errors.
{
  const header = /^\s*export\s+const\s+meta\s*=\s*\{/.exec(SCRIPT);
  if (header) {
    let depth = 0;
    let end = -1;
    for (let i = header[0].length - 1; i < SCRIPT.length; i++) {
      const ch = SCRIPT[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end > 0) {
      const trailing = /^\s*;?/.exec(SCRIPT.slice(end))[0].length;
      SCRIPT = SCRIPT.slice(end + trailing);
      console.error(
        "openclaw-orchestrate: stripped a Workflow-style `export const meta = {...}` header " +
          "(this runner evaluates the plan as a function body, so `export` is not valid here)",
      );
    }
  } else if (/^\s*(export|import)\s/m.test(SCRIPT)) {
    console.error(
      "openclaw-orchestrate: this plan uses `export`/`import`, but --script-file is evaluated as " +
        "a plain async function BODY. Use top-level `const` and a final `return`; no module syntax.",
    );
  }
}

let ARGS;
const rawArgs = flag("args");
if (rawArgs != null) {
  try {
    ARGS = JSON.parse(rawArgs);
  } catch {
    // Not JSON -> pass the raw string through verbatim.
    ARGS = rawArgs;
  }
}

// The headless sink: where an UNATTENDED orchestration (ORCA, cron, CI) is
// attributed when no live tab owns it. Omitting the field is NOT an option here
// -- PrefrontalKitOrchestrateParamsSchema
// (src/gateway/protocol/schema/prefrontal-kit.ts) declares
// `sessionKey: Type.String({ minLength: 1, maxLength: 200 })` as REQUIRED, with
// `additionalProperties: false`, so this CLI must send SOMETHING. It sends the
// sink rather than the old "agent:main:main", which silently claimed the human
// Main tab.
//
// OWNER of this string: src/agents/headless-requester-session-key.ts. A .mjs
// script cannot import that TS module, so the literal below is a hand-maintained
// copy -- if the owner changes the key, change it here in the SAME commit.
const HEADLESS_REQUESTER_SESSION_KEY = "agent:main:orchestrator";
const SESSION = flag("session") ?? flag("sessionKey") ?? HEADLESS_REQUESTER_SESSION_KEY;
const LABEL = flag("label");
const TIMEOUT_S = flag("timeout") != null ? Number(flag("timeout")) : 1800;
const EMIT_JSON = boolFlag("json");
// Inner mode of a detached fan-out (set by --detach on the unit it starts).
const RESULT_DIR = flag("result-dir");
const WAKE_SESSION = flag("wake-session");
// FORK 2026-11-25: the chat every unit is shown under as a live row, with nothing announced into it.
// $TC_SESSION_KEY in a chat worker; a detached inner run has only --wake-session, the same chat.
const CHAT = flag("chat") ?? (process.env.TC_SESSION_KEY?.trim() || WAKE_SESSION);

if (boolFlag("detach")) {
  const id = flag("id") ?? newFanoutId(LABEL);
  if (!isValidFanoutId(id)) {
    console.error(`openclaw-orchestrate: --id must be lowercase letters, digits and dashes: ${id}`);
    process.exit(2);
  }
  const wakeSession = WAKE_SESSION ?? process.env.TC_SESSION_KEY;
  if (!wakeSession) {
    console.error(
      "openclaw-orchestrate: --detach needs a chat to wake: pass --wake-session <sessionKey> (TC_SESSION_KEY is not set here)",
    );
    process.exit(2);
  }
  const dir = path.join(fanoutRoot(), id);
  const { unit, argv: launch } = buildDetachedLaunch({
    id,
    dir,
    cwd: process.cwd(),
    nodeBin: process.execPath,
    scriptPath: fileURLToPath(import.meta.url),
    argsJson: rawArgs ?? null,
    attributionSession: SESSION,
    label: LABEL,
    timeoutS: TIMEOUT_S,
    wakeSession,
    env: process.env,
  });
  // One owner per fan-out, like longjob: an id whose unit still runs is refused.
  if (systemctlIsActive(unit) === "active") {
    console.error(`openclaw-orchestrate: ${unit} is already running`);
    process.exit(2);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(SCRIPT_FILE, path.join(dir, "plan.js"));
  fs.rmSync(path.join(dir, "done.json"), { force: true });
  const startedAt = Date.now();
  writeJsonAtomic(path.join(dir, "job.json"), {
    id,
    unit,
    label: LABEL ?? null,
    wakeSession,
    attributionSession: SESSION,
    planSource: path.resolve(SCRIPT_FILE),
    startedAt,
  });
  const r = spawnSync(launch[0], launch.slice(1), { encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`openclaw-orchestrate: systemd-run failed: ${(r.stderr || "").trim()}`);
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      ok: true,
      detached: true,
      id,
      unit,
      dir,
      wakeSession,
      status: `node ${fileURLToPath(import.meta.url)} --status ${id}`,
    }),
  );
  process.exit(0);
}
const WS_URL = (process.env.OPENCLAW_GATEWAY_URL ?? "http://127.0.0.1:18789")
  .replace(/^http/, "ws")
  .replace(/\/$/, "");

function resolveToken() {
  if (process.env.OPENCLAW_GATEWAY_TOKEN) {
    return process.env.OPENCLAW_GATEWAY_TOKEN;
  }
  const cfgPath = path.join(os.homedir(), ".openclaw", "openclaw.json");
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    const t = resolveConfigRef(cfg?.gateway?.auth?.token ?? cfg?.gateway?.controlUi?.auth?.token);
    if (typeof t === "string" && t) {
      return t;
    }
  } catch {}
  return "";
}
const TOKEN = resolveToken();
if (!TOKEN) {
  console.error(
    "openclaw-orchestrate: no gateway token -- set OPENCLAW_GATEWAY_TOKEN or configure gateway.auth.token.",
  );
  process.exit(2);
}

const pending = new Map();
function uuid() {
  return "cli-" + Math.random().toString(36).slice(2, 14) + "-" + Date.now();
}

const ws = new WebSocket(WS_URL, {
  headers: {
    Origin: process.env.OPENCLAW_SPAWN_ORIGIN ?? "http://127.0.0.1:18790",
    Authorization: `Bearer ${TOKEN}`,
  },
});

function req(method, params) {
  return new Promise((resolve, reject) => {
    const id = uuid();
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ type: "req", id, method, params }));
  });
}

let finished = false;
const done = (code, payload) => {
  if (finished) {
    return;
  }
  finished = true;
  if (RESULT_DIR) {
    void finishDetached(code, payload);
    return;
  }
  report(code, payload);
};

/** A detached fan-out ends: its result and done marker on disk first, then the wake. */
async function finishDetached(code, payload) {
  const finishedAt = Date.now();
  let job = {};
  try {
    job = JSON.parse(fs.readFileSync(path.join(RESULT_DIR, "job.json"), "utf-8"));
  } catch {}
  const ok = code === 0;
  const error = ok ? undefined : String(payload?.error ?? "unknown error");
  try {
    writeJsonAtomic(path.join(RESULT_DIR, "result.json"), payload ?? null);
    writeJsonAtomic(path.join(RESULT_DIR, "done.json"), {
      ok,
      exitCode: code,
      finishedAt,
      ...(error ? { error } : {}),
    });
  } catch (err) {
    console.error(`openclaw-orchestrate: could not write the result: ${String(err)}`);
  }
  try {
    ws.close();
  } catch {}
  if (WAKE_SESSION) {
    await deliverFanoutWake({
      call: (method, params) =>
        gatewayCall({
          WebSocket,
          url: WS_URL,
          token: TOKEN,
          origin: process.env.OPENCLAW_SPAWN_ORIGIN ?? "http://127.0.0.1:18790",
          method,
          params,
        }),
      sessionKey: WAKE_SESSION,
      message: buildFanoutWakeMessage({
        id: job.id ?? path.basename(RESULT_DIR),
        label: job.label ?? LABEL,
        ok,
        startedAt: job.startedAt,
        finishedAt,
        resultFile: path.join(RESULT_DIR, "result.json"),
        error,
      }),
      idempotencyKey: `fanout-${job.id ?? path.basename(RESULT_DIR)}-${finishedAt}`,
      wakeLog: path.join(RESULT_DIR, "wake.log"),
    });
  }
  report(code, payload);
}

function report(code, payload) {
  if (EMIT_JSON) {
    console.log(JSON.stringify(payload));
  } else if (payload?.ok) {
    console.log(`orchestrate ok -- result:`);
    console.log(JSON.stringify(payload.result, null, 2));
    if (Array.isArray(payload.logs) && payload.logs.length) {
      console.log(`logs (${payload.logs.length}):`);
      for (const l of payload.logs) {
        console.log("  " + l);
      }
    }
  } else {
    console.error("orchestrate failed:", payload?.error ?? payload ?? "unknown");
  }
  try {
    ws.close();
  } catch {}
  process.exit(code);
}

ws.on("message", (buf) => {
  let frame;
  try {
    frame = JSON.parse(buf.toString());
  } catch {
    return;
  }
  if (frame.type === "event" && frame.event === "connect.challenge") {
    req("connect", {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: "webchat-ui",
        displayName: "openclaw-orchestrate",
        version: "0.1",
        platform: "cli",
        mode: "webchat",
      },
      role: "operator",
      scopes: ["operator.admin"],
      caps: [],
      auth: { token: TOKEN },
    })
      .then(() => {
        const params = {
          script: SCRIPT,
          args: ARGS,
          sessionKey: SESSION,
          label: LABEL,
          // forward --timeout as the per-agent run ceiling (server default 300s
          // starves real investigation agents; 2026-07-20)
          runTimeoutSeconds: Math.min(7200, Math.max(30, TIMEOUT_S)),
        };
        if (!CHAT) {
          return req("prefrontal.recipe.orchestrate", params);
        }
        // A gateway from before 2026-11-25 validates the params strictly and refuses the new field
        // before running anything: ask again without it (the units then just draw no row).
        return req("prefrontal.recipe.orchestrate", { ...params, chatSessionKey: CHAT }).catch(
          (err) => {
            if (!/chatSessionKey|additional propert/i.test(String(err?.message ?? err))) {
              throw err;
            }
            return req("prefrontal.recipe.orchestrate", params);
          },
        );
      })
      .then((res) => done(res?.ok ? 0 : 1, res))
      .catch((err) => done(1, { ok: false, error: String(err?.message ?? err) }));
    return;
  }
  if (frame.type === "res") {
    const p = pending.get(frame.id);
    if (!p) {
      return;
    }
    pending.delete(frame.id);
    if (frame.ok) {
      p.resolve(frame.payload);
    } else {
      p.reject(frame.error);
    }
  }
});

ws.on("error", (err) => done(1, { ok: false, error: `ws-error: ${String(err)}` }));
// FORK 2026-10-01: a closed connection before the answer (a gateway restart) ended the fan-out
// inside the gateway; say so now instead of waiting out --timeout.
ws.on("close", () =>
  done(1, { ok: false, error: "gateway connection closed before the fan-out finished" }),
);

setTimeout(
  () => done(1, { ok: false, error: `timeout after ${TIMEOUT_S}s` }),
  Math.max(30, TIMEOUT_S) * 1000,
);

// Secret Keeper (2026-11-28): openclaw.json may hold "${NAME}" instead of the gateway token; resolved like the
// gateway does (process env, then ~/.openclaw/.env). Canonical copy: ~/src/tinkerclaw/scripts/lib/config-ref.mjs
// --- resolveConfigRef: begin (keep identical in every copy) ---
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
// --- resolveConfigRef: end ---
