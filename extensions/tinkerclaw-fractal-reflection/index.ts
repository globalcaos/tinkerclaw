/**
 * FORK: Parallel Fractal Reflection v2/v3 — plugin entry point.
 *
 * Design of record: TINKER_UI_DESIGN_BIBLE/bible.md §5.67a (v2 architecture) as
 * amended by §5.67b (v3 — where they conflict, §5.67b wins).
 *
 * OPT-IN: `config.enabled` must be true (and defaults to FALSE) before any
 * agent_end hook is registered, because arming this costs one billed subagent
 * run per finished turn. Drop 1 is the COLD arm only — no fix lane exists yet,
 * so findings are recorded as `flagged` and nothing is edited.
 *
 * Every main-turn `agent_end` is triaged OFF-CHANNEL by a cheap reflection lane
 * spawned on its own runId (it never blocks or steers the user's lane), and every
 * main turn yields exactly ONE append-only ledger row — including all guard paths
 * (`skipped`, `suspended`, `error`). The v1 in-band sessions.steer/debounce/
 * string-match machinery (src/fractal-inject.ts) is retired per §5.67a.
 *
 * This file is THIN wiring only — logic lives in the src/ modules:
 *   - src/types.ts          contract: FractalRow/FractalConfig + isFractalSessionKey
 *   - src/ledger.ts         append-only JSONL ledger (results.jsonl) + stats/feed
 *   - src/governor.ts       derived quota pressure, token bucket, circuit breaker
 *   - src/fractal-run.ts    triage lane spawn + verdict parse (cold arm, Drop 1)
 *   - src/fractal-result.ts two-event contract (pending stub / final) + watchdog
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { withSideRunSlot } from "openclaw/plugin-sdk/fork-side-runs";
import { loadProviderUsageSummary } from "openclaw/plugin-sdk/provider-usage";
import { ACTION_MARKER, checkActionClaims, claimWarnings } from "./src/action-claims.js";
import { emitFractalEvent, StubWatchdog } from "./src/fractal-result.js";
import { runTriage, type FractalRunnerApi } from "./src/fractal-run.js";
import { FractalGovernor, type UsageSnapshot } from "./src/governor.js";
import { FractalLedger } from "./src/ledger.js";
import {
  DEFAULT_FRACTAL_CONFIG,
  isFractalLaneToolAllowed,
  isFractalSessionKey,
  readEvidenceFile,
  type FractalConfig,
  type FractalRow,
} from "./src/types.js";

// ---------------------------------------------------------------------------
// Local structural shapes for the host hook payloads (src/plugins/hook-types.ts:
// PluginHookAgentEndEvent / PluginHookAgentContext). Typed inline so this entry
// point imports nothing from ../../src — supertypes are accepted contravariantly.
// ---------------------------------------------------------------------------

type AgentEndEvent = {
  runId?: string;
  messages?: unknown[];
  success?: boolean;
  error?: string;
  durationMs?: number;
};

type AgentEndContext = {
  runId?: string;
  sessionKey?: string;
  trigger?: string;
};

/** Persisted control state — a restart must NOT re-arm a suspended fractal (§5.67b). */
interface FractalControlState {
  suspended: boolean;
  suspendReason?: string;
  updatedAt?: string;
}

/** FORK 2026-07-27: flatten a turn's assistant text so the FRACTAL block can be scanned.
 *  Shape-tolerant on purpose — `messages` is `unknown[]` here and the runner's exact content
 *  shape is not this plugin's contract, so anything unrecognised simply yields "". */
function assistantTextOf(messages: unknown[]): string {
  const out: string[] = [];
  for (const m of messages ?? []) {
    const msg = m as { role?: string; content?: unknown };
    if (msg?.role !== "assistant") continue;
    const c = msg.content;
    if (typeof c === "string") {
      out.push(c);
      continue;
    }
    if (Array.isArray(c)) {
      for (const part of c) {
        const p = part as { type?: string; text?: unknown };
        if (typeof p?.text === "string") out.push(p.text);
      }
    }
  }
  return out.join("\n");
}

type QueuedTurn = {
  parentRunId: string;
  sessionKey: string;
  messages: unknown[];
  queuedAt: number;
};

type SessionSlot = {
  activeParentRunId: string;
  /** latest-wins: at most ONE queued turn per session; replacing it emits skipped:superseded */
  queued?: QueuedTurn;
};

/**
 * Defensive UsageSnapshot extractor over loadProviderUsageSummary()'s output.
 * The exact summary shape is provider-dependent and the live tinker-bridge path has
 * no fresh quota signal anyway (§5.67b) — so this looks for a recognizable
 * 5h-window utilization + reset in a few plausible spots and otherwise returns
 * null, which the governor treats as fail-to-neutral. TODO(Drop 2): pin the
 * real summary shape once a usage source exists for the subscription path.
 */
function extractUsageSnapshot(summary: Record<string, unknown> | null): {
  utilization5h?: number;
  resetsAtMs?: number;
} | null {
  if (!summary || typeof summary !== "object") {
    return null;
  }
  const candidates: unknown[] = [
    summary,
    (summary as { fiveHour?: unknown }).fiveHour,
    (summary as { primary_window?: unknown }).primary_window,
    (summary as { anthropic?: { fiveHour?: unknown } }).anthropic?.fiveHour,
  ];
  for (const cand of candidates) {
    if (!cand || typeof cand !== "object") {
      continue;
    }
    const c = cand as Record<string, unknown>;
    const util = [c.utilization5h, c.utilization, c.used_percent, c.usedPercent].find(
      (x) => typeof x === "number",
    ) as number | undefined;
    if (util === undefined) {
      continue;
    }
    const reset = [c.resetsAtMs, c.resetsAt, c.resetAt].find((x) => typeof x === "number") as
      | number
      | undefined;
    return {
      utilization5h: util > 1 ? util / 100 : util,
      ...(reset !== undefined ? { resetsAtMs: reset } : {}),
    };
  }
  return null;
}

export default definePluginEntry({
  id: "tinkerclaw-fractal-reflection",
  name: "Fractal Reflection",
  description:
    "The Fractal doctrine the background reflection reads, plus the legacy opt-in " +
    "triage lane: a read-only lane judges every finished main turn off-channel (one " +
    "billed subagent run per turn) and flags findings, never fixes (bible §5.67a/§5.67b).",
  register(api: OpenClawPluginApi) {
    const log = api.logger;

    const cfg: FractalConfig = {
      ...DEFAULT_FRACTAL_CONFIG,
      ...((api.pluginConfig ?? {}) as Partial<FractalConfig>),
    };
    // Strict opt-in: only a literal `true` arms the hooks.
    const enabled = cfg.enabled === true;

    // -----------------------------------------------------------------------
    // State dir + persisted control state. Same resolution pattern as
    // tinkerclaw-learned-intuition's decisions path (~/.openclaw/data/<area>/…);
    // the ledger owns results.jsonl inside this dir (§5.67b result store).
    // -----------------------------------------------------------------------
    // $HOME first, homedir() as the fallback: os.homedir() resolves the passwd
    // entry and ignores a redirected HOME, so tests could not keep this
    // plugin's ledger and control-state writes out of the real ~/.openclaw.
    // Same value in production.
    const stateDir = join(process.env.HOME ?? homedir(), ".openclaw", "data", "fractal");
    try {
      mkdirSync(stateDir, { recursive: true });
    } catch (err) {
      log.warn(`[fractal-reflection] could not create state dir ${stateDir}: ${String(err)}`);
    }

    const controlPath = join(stateDir, "control.json");
    let control: FractalControlState = { suspended: false };
    try {
      if (existsSync(controlPath)) {
        control = { suspended: false, ...JSON.parse(readFileSync(controlPath, "utf-8")) };
      }
    } catch (err) {
      log.warn(`[fractal-reflection] control state unreadable (using defaults): ${String(err)}`);
    }
    const persistControl = (): void => {
      try {
        writeFileSync(controlPath, JSON.stringify(control, null, 2), "utf-8");
      } catch (err) {
        log.error(`[fractal-reflection] control state persist FAILED: ${String(err)}`);
      }
    };

    // -----------------------------------------------------------------------
    // Collaborators
    // -----------------------------------------------------------------------
    const ledger = new FractalLedger(stateDir);

    // Governor usage feed: `usage.status` is a gateway server-method
    // (src/gateway/server-methods/usage.ts) backed by loadProviderUsageSummary(),
    // published on the `openclaw/plugin-sdk/provider-usage` SDK subpath. FOUNDATION #9
    // (bounded, replicable): this extension is `publishToNpm: true`, so its tarball ships
    // only its own directory and a relative reach into the repo `src/` tree cannot
    // resolve on an installed user's disk. The declared SDK subpath is the sanctioned
    // crossing; being a TYPED static import it also retires the runtime feature-detection
    // this call used to carry (`typeof … !== "function"`), which existed only because a
    // dynamic import may resolve a module that lacks the symbol. A host that does not
    // publish it now fails at plugin LOAD, loudly, instead of degrading to a silent null.
    //
    // The try/catch and the null STAY: ANY failure (out-of-process host, fetch error, no
    // usable auth) is "no signal", and the governor then fails-to-NEUTRAL (§5.67b — the
    // throttle branch falls back to the maxFixSpawnsPerHour ceiling, the surplus-spend
    // branch disarms). Null is an expected steady state, not an error — the gateway has
    // no fresh quota signal for the tinker-bridge subscription path. The static type also
    // makes the extractor's TODO above CONCRETE: UsageSummary is
    // `{ updatedAt, providers[{ windows[{ label, usedPercent, resetAt }] }] }`, which
    // shares no key with the shapes extractUsageSnapshot() probes — so this feed is
    // structurally null today, not merely empty. Re-pointing it at providers[].windows[]
    // would ARM the derived-pressure throttle for the first time: a deliberate behaviour
    // change, not this patch.
    const readUsage = async (): Promise<UsageSnapshot | null> => {
      try {
        const summary = await loadProviderUsageSummary();
        return extractUsageSnapshot(summary);
      } catch {
        return null;
      }
    };
    const governor = new FractalGovernor({ now: Date.now, readUsage });
    const watchdog = new StubWatchdog();

    // L2 ownership Set (loop guard): runIds THIS plugin spawned. The sessionKey
    // prefix predicate is the primary guard; the Set answers "did I spawn this run".
    const ownRunIds = new Set<string>();
    // Single-flight + latest-wins bookkeeping, one slot per sessionKey (§5.67b).
    const sessionSlots = new Map<string, SessionSlot>();
    let lastGovernorMode = "unknown";
    let lastGovernorPressure: number | null = null;

    // -----------------------------------------------------------------------
    // Row helpers — EVERY guard path appends a row: the §5.67b invariant is that
    // every main-turn agent_end yields exactly one ledger row (incl. skipped/
    // suspended/error). The non-fire detector depends on it.
    // -----------------------------------------------------------------------
    const nowIso = (): string => new Date().toISOString();
    const guardRow = (params: {
      parentRunId: string;
      sessionKey: string;
      status: FractalRow["status"];
      skipReason?: "quota" | "superseded" | "budget";
      headline?: string;
    }): FractalRow =>
      // Guard rows carry only the identity/status subset of the row contract —
      // triage rows (assembled in src/) carry the full field set.
      ({
        v: 1,
        ts: nowIso(),
        parentRunId: params.parentRunId,
        sessionKey: params.sessionKey,
        status: params.status,
        ...(params.skipReason ? { skipReason: params.skipReason } : {}),
        ...(params.headline ? { headline: params.headline } : {}),
        findings: [],
      }) satisfies FractalRow;

    const appendRow = (row: FractalRow): void => {
      try {
        ledger.append(row);
      } catch (err) {
        // A lost row breaks the one-row-per-turn invariant — plumbing alarm.
        log.error(`[fractal-reflection] LEDGER APPEND FAILED: ${String(err)}`);
      }
    };

    // -----------------------------------------------------------------------
    // The cycle (everything past the guards) — runs inside the rooted chain.
    // -----------------------------------------------------------------------
    const runCycle = async (turn: QueuedTurn): Promise<void> => {
      const { parentRunId, sessionKey, messages } = turn;
      const row = await runTriage(
        { api: api as unknown as FractalRunnerApi, cfg, ledger, log },
        {
          parentRunId,
          sessionKey,
          messages,
          // Two-event contract: the stub docks a placeholder in the UI instantly.
          onPending: (stub) => {
            try {
              emitFractalEvent(api, sessionKey, stub);
            } catch (err) {
              log.warn(`[fractal-reflection] pending stub emit failed: ${String(err)}`);
            }
          },
          // Fires the moment the lane runId is known: take L2 ownership (loop
          // guard) and arm the dead-stub watchdog (verified deadness only —
          // never wall-clock-since-spawn).
          onSpawned: ({ runId }) => {
            ownRunIds.add(runId);
            watchdog.track(parentRunId, runId, (death) => {
              const deadRow = guardRow({
                parentRunId,
                sessionKey,
                status: "error",
                headline: `triage lane dead (${death.reason}, silence=${death.silenceMs}ms)`,
              });
              appendRow(deadRow);
              try {
                emitFractalEvent(api, sessionKey, deadRow);
              } catch (err) {
                log.warn(`[fractal-reflection] dead-stub event emit failed: ${String(err)}`);
              }
              governor.recordOutcome(false, "crash");
            });
          },
        },
      );
      watchdog.cancel(parentRunId);
      appendRow(row);
      try {
        emitFractalEvent(api, sessionKey, row);
      } catch (err) {
        log.warn(`[fractal-reflection] final event emit failed: ${String(err)}`);
      }
      governor.recordOutcome(row.status !== "error");
    };

    // -----------------------------------------------------------------------
    // Guard chain: suspended → single-flight/latest-wins → governor mode →
    // token bucket → cycle. Synchronous bookkeeping, then ONE rooted promise.
    // -----------------------------------------------------------------------
    const handleTurn = (turn: QueuedTurn): void => {
      const { parentRunId, sessionKey } = turn;

      // FORK 2026-07-27: verify this turn's `🌿 FRACTAL ACTION:` claims against the disk.
      // Four consecutive reflections claimed artifacts that were never written; nothing
      // noticed. WARNING-ONLY and fully guarded — a detector that can break a turn is worse
      // than the bug it reports.
      try {
        const text = assistantTextOf(turn.messages);
        if (text.includes(ACTION_MARKER)) {
          const warnings = claimWarnings(
            checkActionClaims(text, {
              home: homedir(),
              exists: (abs) => existsSync(abs),
              // Bounded: regular files up to MAX_EVIDENCE_READ_BYTES only.
              read: (abs) => readEvidenceFile(abs) ?? "",
            }),
          );
          for (const w of warnings) {
            log.warn(`[fractal-reflection] ${w} (parent=${parentRunId})`);
          }
          // FORK 2026-08-13: the detector above has worked correctly since 2026-07-27 and
          // changed NOTHING — six more fabricated claims shipped between 08-11 and 08-13
          // while it dutifully wrote 1,667 journal lines nobody reads. A guard whose only
          // output is a log sink is indistinguishable from no guard. Persist failures next
          // to the ledger so they survive the process, are greppable, and can be surfaced
          // in the dock (the in-chat reflection surface) rather than dying in journalctl.
          // Still non-fatal and still never blocks a turn.
          if (warnings.length > 0) {
            try {
              appendFileSync(
                join(stateDir, "claim-failures.log"),
                warnings
                  .map((w) => `${new Date().toISOString()}\t${parentRunId}\t${sessionKey}\t${w}\n`)
                  .join(""),
                "utf8",
              );
            } catch (err) {
              log.warn(`[fractal-reflection] claim-failure persist failed: ${String(err)}`);
            }
          }
        }
      } catch (err) {
        log.warn(`[fractal-reflection] action-claim check failed (non-fatal): ${String(err)}`);
      }

      if (control.suspended) {
        appendRow(
          guardRow({
            parentRunId,
            sessionKey,
            status: "suspended",
            headline: control.suspendReason ?? "fractal suspended",
          }),
        );
        return;
      }

      // Single-flight + latest-wins per sessionKey (§5.67b flood control): while
      // a triage is in flight at most ONE turn waits; a newer turn supersedes it
      // and the superseded parent gets its skipped:superseded row immediately.
      const slot = sessionSlots.get(sessionKey);
      if (slot) {
        if (slot.queued) {
          appendRow(
            guardRow({
              parentRunId: slot.queued.parentRunId,
              sessionKey,
              status: "skipped",
              skipReason: "superseded",
            }),
          );
        }
        slot.queued = turn;
        return;
      }

      // Reserve the slot BEFORE any async step so two near-simultaneous
      // agent_ends for the same session can never both launch.
      sessionSlots.set(sessionKey, { activeParentRunId: parentRunId });

      const releaseAndDrain = (): void => {
        const current = sessionSlots.get(sessionKey);
        sessionSlots.delete(sessionKey);
        if (current?.queued) {
          handleTurn(current.queued);
        }
      };

      // ONE rooted promise chain (§5.67b supervised detach): the agent_end
      // handler has already returned; every rejection is contained here — an
      // `error` row + console.error, never an unhandled rejection (the
      // playwright-relay crash class exits the gateway).
      void Promise.resolve()
        .then(() => governor.mode("triage"))
        .then((decision) => {
          lastGovernorMode = decision.mode;
          lastGovernorPressure = decision.pressure;
          if (decision.mode === "skip") {
            appendRow(
              guardRow({
                parentRunId,
                sessionKey,
                status: "skipped",
                skipReason: "quota",
                headline: decision.reason,
              }),
            );
            return undefined;
          }
          if (!governor.tryTakeSpawnToken()) {
            // The token bucket is a plumbing ALARM, not a quota optimizer
            // (§5.67b): if it fires, something upstream fires far too often.
            log.error(
              `[fractal-reflection] SPAWN TOKEN BUCKET EXHAUSTED — plumbing alarm (parent=${parentRunId}, session=${sessionKey})`,
            );
            appendRow(
              guardRow({ parentRunId, sessionKey, status: "skipped", skipReason: "budget" }),
            );
            return undefined;
          }
          // FORK 2026-11-29: the triage lane is a side run; it waits for the side-run governor's slot
          // (kept, never dropped: the reflection runs later rather than not at all).
          return withSideRunSlot(
            { kind: "fractal-triage", id: parentRunId },
            () => runCycle(turn),
            () => undefined,
          );
        })
        .catch((err) => {
          const row = guardRow({
            parentRunId,
            sessionKey,
            status: "error",
            headline: String((err as Error | undefined)?.message ?? err),
          });
          appendRow(row);
          try {
            governor.recordOutcome(false, "crash");
          } catch {
            // breaker accounting is best-effort on the error path
          }
          console.error(`[fractal-reflection] cycle failed (parent=${parentRunId}):`, err);
        })
        .finally(releaseAndDrain)
        .catch((err) => {
          console.error(`[fractal-reflection] supervisor failure (parent=${parentRunId}):`, err);
        });
    };

    // -----------------------------------------------------------------------
    // Hook: agent_end — fire-and-forget; returns synchronously, well inside the
    // 30s void-hook budget. RPCs below stay registered even when disabled so
    // fractal.status can report enabled:false (#11/#12 — no silent severance).
    // -----------------------------------------------------------------------
    if (enabled) {
      api.on("agent_end", (event: AgentEndEvent, ctx: AgentEndContext): void => {
        const sessionKey = ctx.sessionKey ?? "";
        const parentRunId = event.runId ?? ctx.runId ?? "";

        // FIRST LINE — the loop guard (§5.67b, fail-closed): a fractal lane
        // ending must never trigger another fractal. L2a = plugin-minted
        // sessionKey prefix via the ONE canonical predicate (src/types.ts,
        // prefix-only mode for Drop 1); L2b = the runId ownership Set. NO
        // string-matching on model output — ever (the §11.14 regression).
        if (isFractalSessionKey(sessionKey) || (parentRunId !== "" && ownRunIds.has(parentRunId))) {
          ownRunIds.delete(parentRunId); // terminal — keep the ownership Set bounded
          return;
        }

        handleTurn({
          parentRunId: parentRunId || `unknown:${Date.now()}`,
          sessionKey: sessionKey || "unknown",
          messages: Array.isArray(event.messages) ? event.messages : [],
          queuedAt: Date.now(),
        });
      });

      // Read-only ENFORCEMENT for the triage lane. subagent.run exposes no
      // tool-restriction parameter, so the plugin blocks, at the tool-call
      // boundary, every tool outside FRACTAL_LANE_TOOL_ALLOWLIST for any
      // session that is a fractal lane or any run this plugin spawned.
      // Sessions that are not fractal lanes are returned untouched.
      api.on(
        "before_tool_call",
        (
          event: { toolName: string; runId?: string },
          ctx: { sessionKey?: string; runId?: string; toolName: string },
        ) => {
          const runId = event.runId ?? ctx.runId ?? "";
          const isLane =
            isFractalSessionKey(ctx.sessionKey) || (runId !== "" && ownRunIds.has(runId));
          if (!isLane || isFractalLaneToolAllowed(event.toolName ?? ctx.toolName)) {
            return undefined;
          }
          return {
            block: true,
            blockReason: `fractal-reflection triage lane is read-only; tool "${event.toolName}" is not allowed`,
          };
        },
      );
    } else {
      log.info(
        "[fractal-reflection] disabled via config — RPC surface stays registered, no triage fires",
      );
    }

    // -----------------------------------------------------------------------
    // Gateway RPC surface (§5.67b: byRunId/stats/feed are the read half; status
    // is the live control-state read every suspend/resume transition mutates).
    // -----------------------------------------------------------------------
    const governorSnapshot = (): Record<string, unknown> => {
      try {
        return {
          breakerState: governor.breakerState(),
          governorMode: lastGovernorMode,
          derivedPressure: lastGovernorPressure,
        };
      } catch {
        return {};
      }
    };

    api.registerGatewayMethod("fractal.byRunId", async ({ params, respond }) => {
      const runId = String((params as { runId?: unknown } | undefined)?.runId ?? "").trim();
      if (!runId) {
        respond(false, undefined, { code: "INVALID_REQUEST", message: "runId is required" });
        return;
      }
      const row = await ledger.byParentRunId(runId);
      respond(true, { runId, row: row ?? null });
    });

    api.registerGatewayMethod("fractal.stats", async ({ params, respond }) => {
      const p = (params ?? {}) as { windowHours?: unknown };
      const windowHours = Number(p.windowHours ?? 24) || 24;
      const stats = await ledger.stats(windowHours);
      respond(true, {
        windowHours,
        stats,
        pressure: governorSnapshot(),
        // TODO(§5.67b non-fire detector): missedTurns = INDEPENDENT main-turn
        // count minus ledger row count over the window. The independent count
        // source (main-session jsonl reconciliation, the failures.md probe)
        // lands later; null — never 0 — until then, so "unknown" cannot read
        // as "none missed".
        missedTurns: null,
      });
    });

    api.registerGatewayMethod("fractal.feed", async ({ params, respond }) => {
      const p = (params ?? {}) as { limit?: unknown; status?: unknown };
      const limit = Math.max(1, Math.min(500, Number(p.limit ?? 50) || 50));
      const status = typeof p.status === "string" && p.status.length > 0 ? p.status : undefined;
      respond(true, {
        rows: await ledger.feed(limit, status ? (row) => row.status === status : undefined),
      });
    });

    api.registerGatewayMethod("fractal.status", async ({ respond }) => {
      const snap = governorSnapshot();
      respond(true, {
        enabled,
        suspended: control.suspended,
        suspendReason: control.suspendReason ?? null,
        breakerState: snap.breakerState ?? null,
        governorMode: lastGovernorMode,
        derivedPressure: snap.derivedPressure ?? snap.pressure ?? null,
        bucketRemaining: snap.bucketRemaining ?? null,
      });
    });

    api.registerGatewayMethod("fractal.suspend", async ({ params, respond }) => {
      const reason =
        String((params as { reason?: unknown } | undefined)?.reason ?? "").trim() ||
        "operator suspend";
      control = { suspended: true, suspendReason: reason, updatedAt: nowIso() };
      persistControl();
      const row = guardRow({
        parentRunId: `control:suspend:${Date.now()}`,
        sessionKey: "control",
        status: "suspended",
        headline: reason,
      });
      appendRow(row);
      try {
        emitFractalEvent(api, "control", row);
      } catch (err) {
        log.warn(`[fractal-reflection] suspend event emit failed: ${String(err)}`);
      }
      log.warn(`[fractal-reflection] SUSPENDED: ${reason}`);
      respond(true, { suspended: true, suspendReason: reason });
    });

    api.registerGatewayMethod("fractal.resume", async ({ respond }) => {
      control = { suspended: false, updatedAt: nowIso() };
      persistControl();
      log.info("[fractal-reflection] resumed");
      respond(true, { suspended: false });
    });

    log.info(
      `[fractal-reflection] v2 ready — enabled=${enabled}, suspended=${control.suspended}, stateDir=${stateDir}`,
    );
  },
});
