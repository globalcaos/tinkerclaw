#!/usr/bin/env node
/**
 * FORK 2026-11-28: gateway-diag -- what does the gateway's main thread spend its time on?
 *
 * Calls the diag.* methods of the tinkerclaw-diag plugin (it must be enabled) and
 * prints readable tables. Connects like scripts/openclaw-recipe-state.mjs: one
 * WebSocket, the connect handshake, then the request.
 *
 * Usage:
 *   node scripts/gateway-diag.mjs eventloop [--reset]          event-loop delay since the last reset
 *   node scripts/gateway-diag.mjs cpu [--seconds 30] [--top 40] in-process CPU profile (1..120 s)
 *   node scripts/gateway-diag.mjs heap                          memory numbers, no snapshot
 *   node scripts/gateway-diag.mjs heap-sample [--seconds 30] [--top 30] [--collected]
 *                                         sampling heap profile (1..300 s), no snapshot
 *   node scripts/gateway-diag.mjs stalls                        the watchdog's last stalls
 *   node scripts/gateway-diag.mjs caches                        every long-lived cache: entries, MB, limit;
 *                                                               live file watchers by owner
 *   add --json to any of them for the raw answer
 *
 * Environment:
 *   OPENCLAW_GATEWAY_URL     default: http://127.0.0.1:18789 (WS derived)
 *   OPENCLAW_GATEWAY_TOKEN   or gateway.auth.token in ~/.openclaw/openclaw.json
 *
 * Exit codes: 0 answered, 1 the call failed, 2 usage or no token.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { resolveConfigRef } from "./lib/config-ref.mjs";

const argv = process.argv.slice(2);
const COMMAND = argv[0];
function flag(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? fallback : argv[i + 1];
}
const EMIT_JSON = argv.includes("--json");

const USAGE =
  "usage: gateway-diag.mjs eventloop [--reset] | cpu [--seconds N] [--top N] | heap" +
  " | heap-sample [--seconds N] [--top N] [--collected] | stalls | caches  [--json]";
if (!["eventloop", "cpu", "heap", "heap-sample", "stalls", "caches"].includes(COMMAND)) {
  console.error(USAGE);
  process.exit(2);
}
const SECONDS = Number(flag("seconds", "30"));
const TOP = Number(flag("top", COMMAND === "heap-sample" ? "30" : "40"));
if (COMMAND === "heap-sample" && (!Number.isInteger(SECONDS) || SECONDS < 1 || SECONDS > 300)) {
  console.error("gateway-diag: --seconds must be an integer from 1 to 300");
  process.exit(2);
}
if (COMMAND === "cpu" && (!Number.isInteger(SECONDS) || SECONDS < 1 || SECONDS > 120)) {
  console.error("gateway-diag: --seconds must be an integer from 1 to 120");
  process.exit(2);
}

const WS_URL = (process.env.OPENCLAW_GATEWAY_URL ?? "http://127.0.0.1:18789")
  .replace(/^http/, "ws")
  .replace(/\/$/, "");

function resolveToken() {
  if (process.env.OPENCLAW_GATEWAY_TOKEN) {
    return process.env.OPENCLAW_GATEWAY_TOKEN;
  }
  try {
    const cfg = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), ".openclaw", "openclaw.json"), "utf-8"),
    );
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
    "gateway-diag: no gateway token -- set OPENCLAW_GATEWAY_TOKEN or configure gateway.auth.token.",
  );
  process.exit(2);
}

// ---------- formatting ----------

const fmt = (n, digits = 1) => (n === null || n === undefined ? "-" : Number(n).toFixed(digits));
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const cut = (s, width) => (s.length > width ? `${s.slice(0, width - 1)}…` : s);

function table(headers, rows, align) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cells) =>
    cells
      .map((c, i) =>
        align[i] === "r" ? String(c).padStart(widths[i]) : String(c).padEnd(widths[i]),
      )
      .join("  ")
      .trimEnd();
  return [line(headers), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

/** The part of a script url that says where it lives: node_modules/..., extensions/..., dist/..., src/... */
function shortUrl(url) {
  if (!url) {
    return "(native)";
  }
  const p = url.replace(/^file:\/\//, "");
  for (const marker of ["/node_modules/", "/extensions/"]) {
    const i = p.lastIndexOf(marker);
    if (i >= 0) {
      return p.slice(i + 1);
    }
  }
  const i = Math.max(p.lastIndexOf("/dist/"), p.lastIndexOf("/src/"));
  return i >= 0 ? p.slice(i + 1) : p;
}

function eventLoopLine(e) {
  return (
    `event loop  window ${fmt(e.window_s)} s  mean ${fmt(e.mean_ms, 2)} ms  p50 ${fmt(e.p50_ms, 2)}` +
    `  p90 ${fmt(e.p90_ms, 2)}  p99 ${fmt(e.p99_ms, 2)}  max ${fmt(e.max_ms, 1)} ms` +
    `  busy ${e.utilization === null ? "- (under 1 s measured)" : `${fmt(e.utilization * 100)}%`}` +
    `  (${e.samples} ticks of ${e.resolution_ms} ms` +
    (e.excluded_s > 0 ? `; busy leaves out ${fmt(e.excluded_s)} s of profiling)` : ")")
  );
}

function printCpu(p, loop) {
  console.log(
    `cpu profile  ${fmt(p.duration_s)} s  ${p.samples} samples  idle ${fmt(p.idle_pct)}%` +
      `  gc ${fmt(p.gc_pct)}%  program ${fmt(p.program_pct)}%`,
  );
  console.log(`file ${p.file}\n`);
  console.log("Top functions (self time)");
  console.log(
    table(
      ["self ms", "self %", "function", "where"],
      p.top_functions
        .slice(0, 25)
        .map((f) => [
          fmt(f.self_ms),
          fmt(f.self_pct),
          cut(f.function, 40),
          cut(f.line ? `${shortUrl(f.url)}:${f.line}` : shortUrl(f.url), 70),
        ]),
      ["r", "r", "l", "l"],
    ),
  );
  console.log("\nTop packages (self time)");
  console.log(
    table(
      ["self ms", "self %", "package"],
      p.by_package.slice(0, 15).map((g) => [fmt(g.self_ms), fmt(g.self_pct), g.name]),
      ["r", "r", "l"],
    ),
  );
  if (loop) {
    console.log(`\n${eventLoopLine(loop)}`);
  }
}

function printHeap(h) {
  const r = h.resource;
  const cpuS = (r.userCPUTime + r.systemCPUTime) / 1e6;
  console.log(
    `uptime ${(h.uptime_s / 3600).toFixed(1)} h  cpu ${cpuS.toFixed(0)} s` +
      ` (user ${(r.userCPUTime / 1e6).toFixed(0)} s, system ${(r.systemCPUTime / 1e6).toFixed(0)} s)` +
      `  average ${h.uptime_s > 0 ? ((cpuS / h.uptime_s) * 100).toFixed(1) : "-"}% of one core`,
  );
  console.log(
    `rss ${mb(h.memory.rss)}  heap used ${mb(h.heap.used_heap_size)} of ${mb(h.heap.total_heap_size)}` +
      ` (limit ${mb(h.heap.heap_size_limit)})  external ${mb(h.memory.external)}` +
      `  array buffers ${mb(h.memory.arrayBuffers)}`,
  );
  console.log(
    `contexts ${h.heap.number_of_native_contexts} native, ${h.heap.number_of_detached_contexts} detached` +
      `  max rss ${mb(r.maxRSS * 1024)}\n`,
  );
  console.log(
    table(
      ["space", "used", "size"],
      h.heap_spaces.map((s) => [s.space_name, mb(s.space_used_size), mb(s.space_size)]),
      ["l", "r", "r"],
    ),
  );
  console.log("\nactive handles");
  console.log(
    table(
      ["type", "count"],
      Object.entries(h.active_handles).map(([type, n]) => [type, n]),
      ["l", "r"],
    ),
  );
}

function printHeapSample(h) {
  console.log(
    `heap sample  ${h.seconds} s  every ${(h.interval_bytes / 1024).toFixed(0)} KiB` +
      `  ${h.include_collected ? "all allocations (collected included)" : "still alive at the end"}` +
      `  sampled ${fmt(h.sampled_mb)} MB`,
  );
  console.log(`file ${h.file}\n`);
  console.log(
    table(
      ["MB", "%", "function", "where"],
      h.top_functions.map((f) => [
        fmt(f.self_mb),
        fmt(f.self_pct),
        cut(f.name, 40),
        cut(f.where, 70),
      ]),
      ["r", "r", "l", "l"],
    ),
  );
  console.log("\nBy file");
  console.log(
    table(
      ["MB", "%", "file"],
      h.top_files.slice(0, 15).map((f) => [fmt(f.self_mb), fmt(f.self_pct), cut(f.file, 80)]),
      ["r", "r", "l"],
    ),
  );
}

function printStalls(r) {
  console.log(`stall watchdog  threshold ${r.threshold_ms} ms  ${r.stalls.length} kept`);
  for (const s of r.stalls) {
    const what = s.culprit ? `${s.culprit} ${s.culpritMs} ms` : "outside RPC/hook";
    const flight = s.inFlight?.length ? `  in flight: ${s.inFlight.join(", ")}` : "";
    const gc = s.gcMs ? `  gc ${s.gcMs} ms${s.gcLongest ? ` (longest ${s.gcLongest})` : ""}` : "";
    console.log(`${s.at}  ${String(s.stallMs).padStart(6)} ms  ${what}${gc}${flight}`);
  }
}

/** Table of diag.caches: largest first, as the plugin sorts it. */
function formatCaches(r) {
  const num = (n) => (typeof n === "number" ? String(n) : "-");
  const mbOrDash = (n) => (typeof n === "number" ? (n / 1024 / 1024).toFixed(1) : "-");
  const limit = (c) =>
    [
      typeof c.limitBytes === "number" ? `${mbOrDash(c.limitBytes)} MB` : "",
      typeof c.limitEntries === "number" ? `${c.limitEntries} entries` : "",
    ]
      .filter(Boolean)
      .join(", ") || "none";
  const lines = [
    table(
      ["cache", "entries", "MB", "basis", "limit", "hits", "misses", "evictions"],
      r.caches.map((c) => [
        cut(c.error ? `${c.name} (error: ${c.error})` : c.name, 60),
        num(c.entries),
        mbOrDash(c.bytes),
        c.bytesBasis ?? "-",
        limit(c),
        num(c.hits),
        num(c.misses),
        num(c.evictions),
      ]),
      ["l", "r", "r", "l", "l", "r", "r", "r"],
    ),
    "",
    `total ${mbOrDash(r.total_bytes)} MB counted  rss ${mb(r.memory.rss)}` +
      `  heap used ${mb(r.memory.heapUsed)}  external ${mb(r.memory.external)}` +
      `  array buffers ${mb(r.memory.arrayBuffers)}`,
    'basis: "file" = bytes of the files parsed into it (the parsed objects take a multiple of that);' +
      ' "utf8" = UTF-8 length of what it holds; "estimate" = a per-entry estimate',
  ];
  for (const c of r.caches) {
    if (c.note) {
      lines.push(`  ${c.name}: ${c.note}`);
    }
  }
  const w = r.fs_watchers;
  if (w) {
    lines.push(
      "",
      w.tracking
        ? `file watchers: ${w.live} live by owner (opened ${w.opened}, closed ${w.closed});` +
            ` FSEventWrap handles ${w.fs_event_handles}`
        : `file watchers: not tracked (watchAccounting off); FSEventWrap handles ${w.fs_event_handles}`,
    );
    if (w.by_owner.length > 0) {
      lines.push(
        table(
          ["owner", "via", "live", "sample path"],
          w.by_owner.map((o) => [
            cut(o.owner, 50),
            o.via ?? "-",
            String(o.live),
            cut(o.sample, 60),
          ]),
          ["l", "l", "r", "l"],
        ),
      );
    }
  }
  return lines.join("\n");
}

// ---------- the call ----------

const ws = new WebSocket(WS_URL, {
  headers: {
    Origin: process.env.OPENCLAW_SPAWN_ORIGIN ?? "http://127.0.0.1:18790",
    Authorization: `Bearer ${TOKEN}`,
  },
});

const pending = new Map();
let nextId = 0;
function req(method, params) {
  return new Promise((resolve, reject) => {
    const id = `gateway-diag-${process.pid}-${++nextId}`;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ type: "req", id, method, params }));
  });
}

function finish(code, message) {
  if (message) {
    (code === 0 ? console.log : console.error)(message);
  }
  try {
    ws.close();
  } catch {}
  process.exit(code);
}

async function run() {
  if (COMMAND === "eventloop") {
    const e = await req("diag.eventLoop", { reset: argv.includes("--reset") });
    return finish(0, EMIT_JSON ? JSON.stringify(e, null, 2) : eventLoopLine(e));
  }
  if (COMMAND === "heap") {
    const h = await req("diag.heap", {});
    if (EMIT_JSON) {
      return finish(0, JSON.stringify(h, null, 2));
    }
    printHeap(h);
    return finish(0);
  }
  if (COMMAND === "caches") {
    const r = await req("diag.caches", {});
    return finish(0, EMIT_JSON ? JSON.stringify(r, null, 2) : formatCaches(r));
  }
  if (COMMAND === "stalls") {
    const r = await req("diag.stalls", {});
    if (EMIT_JSON) {
      return finish(0, JSON.stringify(r, null, 2));
    }
    printStalls(r);
    return finish(0);
  }
  if (COMMAND === "heap-sample") {
    if (!EMIT_JSON) {
      console.error(`sampling the gateway's heap for ${SECONDS} s ...`);
    }
    const h = await req("diag.heapSample", {
      seconds: SECONDS,
      top: TOP,
      includeCollected: argv.includes("--collected"),
    });
    if (EMIT_JSON) {
      return finish(0, JSON.stringify(h, null, 2));
    }
    printHeapSample(h);
    return finish(0);
  }
  // Read before profiling: the window since the last reset shows the real load, and the
  // profile's own idle share covers the profiled seconds.
  const loop = await req("diag.eventLoop", {}).catch(() => undefined);
  if (!EMIT_JSON) {
    console.error(`profiling the gateway for ${SECONDS} s ...`);
  }
  const p = await req("diag.cpuProfile", { seconds: SECONDS, top: TOP });
  if (EMIT_JSON) {
    return finish(0, JSON.stringify({ ...p, event_loop: loop }, null, 2));
  }
  printCpu(p, loop);
  return finish(0);
}

ws.on("message", (data) => {
  let frame;
  try {
    // Text frames arrive as a Buffer (the default binaryType).
    frame = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : "");
  } catch {
    return;
  }
  if (frame.type === "event" && frame.event === "connect.challenge") {
    req("connect", {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: "webchat-ui",
        displayName: "gateway-diag",
        version: "0.1",
        platform: "cli",
        mode: "webchat",
      },
      role: "operator",
      scopes: ["operator.admin"],
      caps: [],
      auth: { token: TOKEN },
    })
      .then(run)
      .catch((err) => {
        const message = String(err?.message ?? JSON.stringify(err));
        const hint = /unknown method|not found/i.test(message)
          ? "\nIs the tinkerclaw-diag plugin enabled? (plugins.entries.tinkerclaw-diag.enabled, then a gateway restart)"
          : "";
        finish(1, `gateway-diag: ${message}${hint}`);
      });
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
      p.reject(frame.error ?? { message: "request failed" });
    }
  }
});

ws.on("error", (err) => finish(1, `gateway-diag: ws-error: ${String(err)}`));
ws.on("close", () => finish(1, "gateway-diag: the gateway closed the connection"));

// A profile answers after `seconds`; the margin covers writing and summarizing it on a busy loop.
const timeoutMs = (COMMAND === "cpu" || COMMAND === "heap-sample" ? SECONDS * 1000 : 0) + 60_000;
setTimeout(() => finish(1, `gateway-diag: no answer after ${timeoutMs / 1000} s`), timeoutMs);
