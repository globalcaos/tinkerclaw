/**
 * FORK 2026-11-28: tinkerclaw-diag — what does the gateway's main thread spend its time on?
 *
 * Its own plugin so it can be switched on and off alone. Nothing runs until a
 * method is called, except one event-loop delay histogram (a 10 ms timer).
 *
 * RPCs:
 *   diag.eventLoop  {reset?}         delay percentiles + utilization since the last reset
 *   diag.cpuProfile {seconds?, top?} in-process CPU profile, summarized; file in /tmp/openclaw-diag
 *   diag.heap       {}               v8 / process memory numbers, no snapshot; every worker's heap
 *                                    and the last memory breakdown (FORK 2026-12-09)
 *   diag.heapSample {seconds?, intervalBytes?, includeCollected?, top?}
 *                                    sampling heap profile (no snapshot), summarized; file in /tmp/openclaw-diag
 *   diag.stalls     {}               the last stalls the watchdog logged (FORK 2026-11-28)
 *   diag.caches     {}               every registered long-lived cache: entries, bytes, limit, and the
 *                                    live fs.watch handles by owner (FORK 2026-11-29)
 *   diag.sideRuns   {}               the side-run governor's counts per kind, waits, holds (FORK 2026-11-29)
 *
 * The stall watchdog (src/stall-watchdog.ts) runs from start: one log line per event-loop stall of
 * `stallThresholdMs` (default 500; 0 turns it off), naming the RPC or plugin hook that held it.
 *
 * CLI: openclaw gateway call diag.<method> (in this repo also node scripts/gateway-diag.mjs)
 */
import { definePluginEntry, type OpenClawPluginApi } from "./api.js";
import { cachesReport } from "./src/caches.js";
import {
  DEFAULT_SECONDS,
  DEFAULT_TOP,
  MAX_SECONDS,
  ProfileBusyError,
  takeCpuProfile,
} from "./src/cpu-profiler.js";
import { createEventLoopMonitor } from "./src/event-loop.js";
import { fsWatchersReport, installFsWatcherAccounting } from "./src/fs-watchers.js";
import {
  DEFAULT_HEAP_SECONDS,
  DEFAULT_HEAP_TOP,
  DEFAULT_INTERVAL_BYTES,
  HeapSampleBusyError,
  MAX_HEAP_SECONDS,
  takeHeapSample,
} from "./src/heap-sample.js";
import { heapReport } from "./src/heap.js";
import { registerSideRunsMethod } from "./src/side-runs.js";
import { createStallWatchdog, DEFAULT_STALL_THRESHOLD_MS } from "./src/stall-watchdog.js";

const READ_SCOPE = "operator.read" as const;
const ADMIN_SCOPE = "operator.admin" as const;
const MAX_TOP = 500;

type Respond = Parameters<Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]>[0]["respond"];

function invalid(respond: Respond, message: string) {
  respond(false, undefined, { code: "INVALID_REQUEST", message });
}

function failed(respond: Respond, err: unknown) {
  respond(false, undefined, {
    code: "UNAVAILABLE",
    message: err instanceof Error ? err.message : String(err),
  });
}

/** Integer in [min, max], the fallback when absent, or an error message. */
function intParam(
  value: unknown,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number | string {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return `${name} must be an integer from ${min} to ${max}`;
  }
  return value;
}

export default definePluginEntry({
  id: "tinkerclaw-diag",
  name: "Diagnostics",
  description:
    "Event-loop delay, an in-process CPU profile by function, file and plugin, and memory numbers, as diag.* gateway methods.",
  register(api: OpenClawPluginApi) {
    const eventLoop = createEventLoopMonitor();
    const pluginConfig = api.pluginConfig as
      | { stallThresholdMs?: unknown; watchAccounting?: unknown }
      | undefined;
    const configured = pluginConfig?.stallThresholdMs;
    // FORK 2026-11-29: count live fs.watch handles by owner from as early as the plugin loads.
    if (pluginConfig?.watchAccounting !== false) {
      installFsWatcherAccounting();
    }
    const stalls = createStallWatchdog({
      thresholdMs:
        typeof configured === "number" && Number.isFinite(configured) && configured >= 0
          ? configured
          : DEFAULT_STALL_THRESHOLD_MS,
      log: (line) => api.logger.warn(line),
      observeGc: true,
      observeWaits: true,
    });

    api.registerService({
      id: "diag-event-loop",
      start: () => {
        eventLoop.start();
        stalls.start();
      },
      stop: () => {
        eventLoop.stop();
        stalls.stop();
      },
    });

    registerSideRunsMethod(api);

    api.registerGatewayMethod(
      "diag.stalls",
      async ({ respond }) => {
        respond(true, { threshold_ms: stalls.thresholdMs, stalls: stalls.recent() });
      },
      { scope: READ_SCOPE },
    );

    api.registerGatewayMethod(
      "diag.caches",
      async ({ respond }) => {
        try {
          respond(true, { ...cachesReport(), fs_watchers: fsWatchersReport() });
        } catch (err) {
          failed(respond, err);
        }
      },
      { scope: READ_SCOPE },
    );

    api.registerGatewayMethod(
      "diag.heapSample",
      async ({ params, respond }) => {
        const seconds = intParam(
          params?.seconds,
          "seconds",
          1,
          MAX_HEAP_SECONDS,
          DEFAULT_HEAP_SECONDS,
        );
        if (typeof seconds === "string") {
          invalid(respond, seconds);
          return;
        }
        const intervalBytes = intParam(
          params?.intervalBytes,
          "intervalBytes",
          1024,
          16 * 1024 * 1024,
          DEFAULT_INTERVAL_BYTES,
        );
        if (typeof intervalBytes === "string") {
          invalid(respond, intervalBytes);
          return;
        }
        const top = intParam(params?.top, "top", 1, MAX_TOP, DEFAULT_HEAP_TOP);
        if (typeof top === "string") {
          invalid(respond, top);
          return;
        }
        try {
          const result = await takeHeapSample({
            seconds,
            intervalBytes,
            includeCollected: params?.includeCollected === true,
            top,
          });
          api.logger.info(
            `[diag] heap sample written: ${result.file} (${result.sampled_mb} MB sampled)`,
          );
          respond(true, result);
        } catch (err) {
          if (!(err instanceof HeapSampleBusyError)) {
            api.logger.warn(`[diag] heap sample failed: ${String(err)}`);
          }
          failed(respond, err);
        }
      },
      // Writes a file; sampling slows allocation a little while it runs.
      { scope: ADMIN_SCOPE },
    );

    api.registerGatewayMethod(
      "diag.eventLoop",
      async ({ params, respond }) => {
        try {
          respond(true, eventLoop.read({ reset: params?.reset === true }));
        } catch (err) {
          failed(respond, err);
        }
      },
      { scope: READ_SCOPE },
    );

    api.registerGatewayMethod(
      "diag.cpuProfile",
      async ({ params, respond }) => {
        const seconds = intParam(params?.seconds, "seconds", 1, MAX_SECONDS, DEFAULT_SECONDS);
        if (typeof seconds === "string") {
          invalid(respond, seconds);
          return;
        }
        const top = intParam(params?.top, "top", 1, MAX_TOP, DEFAULT_TOP);
        if (typeof top === "string") {
          invalid(respond, top);
          return;
        }
        try {
          const result = await eventLoop.exclude(() => takeCpuProfile({ seconds, top }));
          api.logger.info(
            `[diag] cpu profile written: ${result.file} (${result.samples} samples, idle ${result.idle_pct}%)`,
          );
          respond(true, result);
        } catch (err) {
          if (!(err instanceof ProfileBusyError)) {
            api.logger.warn(`[diag] cpu profile failed: ${String(err)}`);
          }
          failed(respond, err);
        }
      },
      // Writes a file and perturbs the process it measures.
      { scope: ADMIN_SCOPE },
    );

    api.registerGatewayMethod(
      "diag.heap",
      async ({ respond }) => {
        try {
          respond(true, await heapReport());
        } catch (err) {
          failed(respond, err);
        }
      },
      { scope: READ_SCOPE },
    );
  },
});
