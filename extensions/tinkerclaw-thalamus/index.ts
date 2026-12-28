/**
 * THALAMUS v4 (J19) — plugin entry.
 *
 * The plugin loads by default (`enabledByDefault: true` since 2026-10-06) in mode `shadow`: it computes and records the
 * per-call decision, the short list and the memory pointers, and hands the agent nothing. Only `enforce` adds the short
 * list to the prompt, and the memory pointers also need `anticipate.mode` `inject`. Mode `off` registers nothing and
 * opens nothing. All logic lives in `src/runtime.ts`; this file is the thin wiring into the gateway plugin API. Nothing
 * here runs at import time.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  definePluginEntry,
  resolveGatewayPort,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/core";
import { configureJev } from "openclaw/plugin-sdk/fork-jev";
import {
  ASTRA_ADVISOR_BOARD_KEY,
  isPayPerTokenModel,
  previousUserTextOf,
} from "openclaw/plugin-sdk/fork-thalamus";
import { thalamusBillingForKey } from "openclaw/plugin-sdk/fork-usage-metrics";
import { callGateway } from "openclaw/plugin-sdk/testing";
import { parseConfig } from "./src/config.js";
import { sourceOfSessionKey } from "./src/context-view.js";
import {
  createDigestHandler,
  createShortlistHandler,
  DIGEST_PATH,
  SHORTLIST_PATH,
} from "./src/http.js";
import { createRefusalRerun, type RefusalRerun } from "./src/refusal-rerun.js";
import { createRuntime, type ThalamusRuntime } from "./src/runtime.js";
import { sparNote } from "./src/spar.js";
import { defaultAgentId, embeddedTutorRun } from "./src/tutor-run.js";

// FORK 2026-12-18 (src/spar.ts): the sparring helper's path, found the way the bridge finds its scripts.
function astraSparCliPath(): string {
  const name = "openclaw-astra-spar.mjs";
  const bundle = process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  const candidates = [
    process.env.OPENCLAW_ASTRA_SPAR_BIN ?? "",
    bundle ? join(bundle, "..", "scripts", name) : "",
    join(homedir(), "src", "tinkerclaw", "scripts", name),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? "";
}

/** The ChatGPT seat can run Astra now, with the helper's own headroom floor (no metered fallback). */
function astraSeatReady(cfg: Parameters<typeof thalamusBillingForKey>[0]): boolean {
  try {
    const view = thalamusBillingForKey(cfg, Date.now())(ASTRA_ADVISOR_BOARD_KEY) as {
      kind?: string;
      availability?: string;
      headroom?: number;
    };
    const floor = Number(process.env.OPENCLAW_ASTRA_SPAR_MIN_HEADROOM ?? "0.05");
    return (
      view.kind === "subscription" &&
      view.availability === "available" &&
      (typeof view.headroom !== "number" || view.headroom >= floor)
    );
  } catch {
    return false;
  }
}

const HEARTBEAT_MS = 60_000;

// One running runtime per data folder in a process. The gateway loads its plugins more than once (a run that needs a
// registry of its own loads them again, in full), and each load used to start another runtime on the same database:
// its own counters, its own bus listener, its own endpoint token, and the routing-provider slot taken by the newest.
// The gateway binds its methods once, at start, so `thalamus.status` read the first runtime while every Jev read landed
// on the last one (2026-10-01: three loads in one process, providerReads 0). A later load now shares the running one.
const LIVE = Symbol.for("openclaw.thalamus.liveRuntimes");
function liveRuntimes(): Map<string, ThalamusRuntime> {
  const g = globalThis as { [LIVE]?: Map<string, ThalamusRuntime> };
  return (g[LIVE] ??= new Map());
}

// The ⏪ rerun keeps its in-flight jobs in memory: one per data folder, shared by every load, like the runtime.
const RERUNS = Symbol.for("openclaw.thalamus.refusalReruns");
const reruns: Map<string, RefusalRerun> = ((globalThis as { [RERUNS]?: Map<string, RefusalRerun> })[
  RERUNS
] ??= new Map());

export default definePluginEntry({
  id: "tinkerclaw-thalamus",
  name: "Thalamus v4",
  description:
    "Routes each model call, ranks the assistant's skills, recipes and plugins for each task, finds the notes and past chats that may hold what it needs, and records what it would have done. Loads in shadow: only enforce hands the agent anything.",
  register(api: OpenClawPluginApi) {
    if (api.registrationMode !== "full") return;
    const cfg = parseConfig(api.pluginConfig as Record<string, unknown> | undefined);
    if (cfg.mode === "off") {
      api.logger.info("[thalamus] mode is off: nothing registered");
      return;
    }

    let port = 0;
    try {
      port = resolveGatewayPort(api.config);
    } catch {
      port = 0;
    }

    const broadcast = (name: string, payload: unknown): void => {
      try {
        (api as unknown as { broadcast?: (e: string, p: unknown) => void }).broadcast?.(
          name,
          payload,
        );
      } catch {
        /* broadcast is best-effort */
      }
    };
    const gatewayCfg = (): unknown => {
      try {
        return api.runtime.config.current();
      } catch {
        return api.config;
      }
    };

    // The shared Jev source: where it logs and the owner's pointer. Nothing here starts any asking.
    configureJev({
      owner: "thalamus",
      logger: api.logger,
      tokenHelpUrl: () => cfg.jev.tokenHelpUrl,
    });

    const live = liveRuntimes();
    const shared = live.get(cfg.dataDir);
    const runtime =
      shared ??
      createRuntime({
        config: cfg,
        // questions/ and hooks/ sit next to this file and are listed in the manifest's runtimeAssets.
        extensionRoot: dirname(fileURLToPath(import.meta.url)),
        gatewayPort: port,
        gatewayCfg,
        onAgentEvent: (l) => onAgentEvent((evt) => l(evt as never)),
        broadcast,
        logger: api.logger,
        // The note folder when `anticipate.noteDirs` is empty: the default agent's workspace `memory` folder.
        defaultNoteDirs: () => {
          try {
            const c = gatewayCfg();
            return [
              join(
                api.runtime.agent.resolveAgentWorkspaceDir(
                  c as typeof api.config,
                  defaultAgentId(c),
                ),
                "memory",
              ),
            ];
          } catch {
            return [];
          }
        },
        // The lesson pass's default files: the default agent's workspace.
        workspaceDir: () => {
          try {
            const c = gatewayCfg();
            return api.runtime.agent.resolveAgentWorkspaceDir(
              c as typeof api.config,
              defaultAgentId(c),
            );
          } catch {
            return undefined;
          }
        },
        tutorRun: embeddedTutorRun(
          {
            currentConfig: gatewayCfg,
            runEmbeddedPiAgent: (p) =>
              api.runtime.agent.runEmbeddedPiAgent(
                p as unknown as Parameters<typeof api.runtime.agent.runEmbeddedPiAgent>[0],
              ),
            resolveAgentDir: (c, id) =>
              api.runtime.agent.resolveAgentDir(c as typeof api.config, id),
            resolveAgentWorkspaceDir: (c, id) =>
              api.runtime.agent.resolveAgentWorkspaceDir(c as typeof api.config, id),
          },
          cfg.tutor.timeoutMs,
          join(cfg.dataDir, "tutor-tmp"),
        ),
      });
    if (!shared) {
      live.set(cfg.dataDir, runtime);
      runtime.start().catch((err) => {
        clearInterval(timer); // no heartbeat for a runtime that never ran
        if (live.get(cfg.dataDir) === runtime) live.delete(cfg.dataDir);
        api.logger.error(`[thalamus] runtime failed to start: ${String(err)}`);
      });
    }

    // The embedded runner: work out the short list before the prompt is built. Only `enforce` adds anything to it.
    api.on("before_prompt_build", async (event, ctx) => {
      runtime.notePrompt(ctx.sessionKey, event.prompt);
      // 2026-12-04: a chat on the reserved model designs and hands the typing to a builder (src/architect.ts).
      const architect = runtime.architectNote({
        ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
        source: sourceOfSessionKey(ctx.sessionKey),
        ...(ctx.trigger ? { trigger: ctx.trigger } : {}),
      });
      const seam = runtime.shortlist();
      // 2026-12-18: at a design, fork, stuck, review or ideas moment, point the main reasoner at its sparring partner.
      // Like the list and the architect's note it is for a running runtime in enforce: shadow hands the agent nothing.
      const spar =
        seam && cfg.mode === "enforce"
          ? sparNote(
              {
                ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
                source: sourceOfSessionKey(ctx.sessionKey),
                ...(ctx.trigger ? { trigger: ctx.trigger } : {}),
                prompt: event.prompt ?? "",
              },
              { astraReady: astraSeatReady(api.config), cliPath: astraSparCliPath() },
            )
          : undefined;
      if (spar) {
        console.log(
          `[thalamus-spar] nudge session=${ctx.sessionKey ?? "(none)"} model=${ctx.modelId ?? "(unknown)"} moments=${spar.moments.join(",")}`,
        );
      }
      const lead = [architect, spar?.note].filter(Boolean).join("\n\n") || undefined;
      const alone = lead ? { prependContext: lead } : undefined;
      if (!seam) return alone;
      try {
        const runId = ctx.runId ?? `run:${ctx.sessionKey ?? "x"}:${Date.now()}`;
        const prev = previousUserTextOf(event.messages, event.prompt ?? "");
        const out = await seam.prepare({
          id: runId,
          runId,
          ts: Date.now(),
          sessionKey: ctx.sessionKey ?? runId,
          text: event.prompt ?? "",
          source: sourceOfSessionKey(ctx.sessionKey),
          trigger: ctx.trigger,
          ...(ctx.inputProvenanceKind ? { provenanceKind: ctx.inputProvenanceKind } : {}),
          ...(prev ? { previousUserText: prev } : {}),
        });
        return out.text ? { prependContext: lead ? `${lead}\n\n${out.text}` : out.text } : alone;
      } catch {
        return alone;
      }
    });

    // The Claude Code hook script posts here; shadow answers empty.
    const handler = createShortlistHandler(
      {
        prepare: async (i) => {
          runtime.notePrompt(i.sessionKey, i.text);
          const seam = runtime.shortlist();
          if (!seam)
            return {
              list: {
                entries: [],
                noneFitsProb: 1,
                shown: false,
                reason: "not-asked",
                source: "local",
              },
              injected: false,
              usedJev: false,
            };
          return seam.prepare(i);
        },
        sourceOf: sourceOfSessionKey,
      },
      () => runtime.token(),
    );
    api.registerHttpRoute({ path: SHORTLIST_PATH, auth: "plugin", match: "exact", handler });

    // Enforce with the digest flag only: the Claude Code PostToolUse hook posts a long tool result here. Without the
    // route (shadow, or the flag off) the hook gets a 404, prints nothing and the tool's output is untouched. The hook
    // script is not installed by this branch.
    if (cfg.mode === "enforce" && cfg.enforce.digest) {
      api.registerHttpRoute({
        path: DIGEST_PATH,
        auth: "plugin",
        match: "exact",
        handler: createDigestHandler({ digest: (i) => runtime.digestForSession(i) }, () =>
          runtime.token(),
        ),
      });
    }

    // Enforce only: the other-family check before a run finishes, and the one writer for the words the user reads.
    // Each service answers "no change" unless its own flag is on.
    if (cfg.mode === "enforce") {
      api.on("before_agent_finalize", async (event, ctx) => {
        try {
          return await runtime.services()?.check.finalize({
            runId: event.runId ?? ctx.runId,
            lastAssistantMessage: event.lastAssistantMessage,
            stopHookActive: event.stopHookActive,
          });
        } catch {
          return undefined;
        }
      });
      api.on("message_sending", async (event, ctx) => {
        try {
          const content = await runtime
            .services()
            ?.finish.rewrite(event.content, { runId: ctx.runId });
          return content ? { content } : undefined;
        } catch {
          return undefined;
        }
      });
    }

    const method = (name: string, fn: (p: Record<string, unknown>) => unknown): void => {
      api.registerGatewayMethod(name, async ({ params, respond }) => {
        try {
          respond(true, await fn((params ?? {}) as Record<string, unknown>));
        } catch (err) {
          console.error(`[thalamus] ${name} failed`, err);
          respond(true, { ok: false, error: String(err) });
        }
      });
    };
    method("thalamus.status", () => runtime.status());
    method("thalamus.feed", (p) => ({
      ok: true,
      decisions: runtime.feed({
        sessionKey: typeof p.sessionKey === "string" ? p.sessionKey : undefined,
        sinceTs: typeof p.sinceTs === "number" ? p.sinceTs : undefined,
        limit: typeof p.limit === "number" ? p.limit : undefined,
      }),
    }));
    // The model the "Rewind and retry with X" button would use after a refused reply. Reads, sends nothing.
    method("thalamus.retryPick", (p) => runtime.retryPick(p));
    // ⏪ Rewind and rerun (2026-12-20): the Spark model clarifies a refused request; one worker on the model that
    // refused tries the clearer wording once. `refusalRerun` answers at once; the job runs on in the gateway.
    let rerun = reruns.get(cfg.dataDir);
    if (!rerun) {
      const agentPaths = (): { agentDir?: string; workspace?: string } => {
        try {
          const c = gatewayCfg() as typeof api.config;
          const id = defaultAgentId(c);
          return {
            agentDir: api.runtime.agent.resolveAgentDir(c, id),
            workspace: api.runtime.agent.resolveAgentWorkspaceDir(c, id),
          };
        } catch {
          return {};
        }
      };
      rerun = createRefusalRerun({
        dataDir: cfg.dataDir,
        skillDir: () => {
          const w = agentPaths().workspace;
          return w ? join(w, "skills", "minimal-context-delegation") : undefined;
        },
        registry: () => {
          const dir = agentPaths().agentDir;
          try {
            return dir ? JSON.parse(readFileSync(join(dir, "models.json"), "utf8")) : undefined;
          } catch {
            return undefined;
          }
        },
        callGateway: callGateway as never,
        fetch: (...a) => fetch(...a),
        now: () => Date.now(),
        broadcast,
        modelHint: (key) => runtime.refusalModelOf(key),
        privacy: cfg.privacy,
        isMetered: (m) => {
          const slash = m.indexOf("/");
          return slash > 0 && isPayPerTokenModel(m.slice(0, slash), m.slice(slash + 1));
        },
        onError: (err) => console.error("[thalamus] refusal rerun", err),
      });
      reruns.set(cfg.dataDir, rerun);
    }
    const rr = rerun;
    api.registerGatewayMethod("thalamus.refusalRerun", async ({ params, respond }) => {
      try {
        respond(true, await rr.start((params ?? {}) as Record<string, unknown>));
      } catch (err) {
        console.error("[thalamus] thalamus.refusalRerun failed", err);
        respond(true, { ok: false, error: String(err) });
      }
    });
    method("thalamus.refusalReruns", (p) => rr.list(p));
    method("thalamus.plan.preview", (p) => {
      const out = runtime.previewPlan(p);
      return out ?? { ok: false, error: "not-running" };
    });
    // Phase F. `learning.run` is async, so it answers through `respond` itself.
    api.registerGatewayMethod("thalamus.learning.run", async ({ params, respond }) => {
      try {
        const dry = (params as Record<string, unknown> | undefined)?.dryRun !== false;
        respond(true, await runtime.learningRun({ dry }));
      } catch (err) {
        console.error("[thalamus] thalamus.learning.run failed", err);
        respond(true, { ok: false, error: String(err) });
      }
    });
    method("thalamus.learning.report", () => runtime.learningReport());
    // The nightly lesson pass. Dry unless `dryRun: false`, like learning.run.
    api.registerGatewayMethod("thalamus.lessons.run", async ({ params, respond }) => {
      try {
        const dry = (params as Record<string, unknown> | undefined)?.dryRun !== false;
        respond(true, await runtime.lessonsRun({ dry }));
      } catch (err) {
        console.error("[thalamus] thalamus.lessons.run failed", err);
        respond(true, { ok: false, error: String(err) });
      }
    });
    // Do the memory pointers save rounds? Reads the ledger, sends nothing.
    method("thalamus.anticipate.report", (p) =>
      runtime.anticipateReport(typeof p.sinceTs === "number" ? { sinceTs: p.sinceTs } : {}),
    );
    method("thalamus.panel", () => runtime.panel());
    // FORK 2026-12-13: the role ledger, per objective, for the Gantt and the 72 h role trial. Reads only.
    method("thalamus.roleLedger", (p) => runtime.roleLedger(p));
    method("thalamus.learning.pin", (p) =>
      typeof p.taskId === "string" && typeof p.cardId === "string"
        ? runtime.pin({
            taskId: p.taskId,
            cardId: p.cardId,
            ...(typeof p.by === "string" ? { by: p.by } : {}),
          })
        : { ok: false, error: "taskId and cardId are required" },
    );
    method("thalamus.explain", (p) => {
      const d = typeof p.decisionId === "string" ? runtime.explain(p.decisionId) : undefined;
      return d ? { ok: true, decision: d } : { ok: false, error: "unknown-decision" };
    });

    // The load that started the runtime owns its heartbeat and its stop; a load that shares it adds neither.
    const timer = shared
      ? undefined
      : setInterval(async () => {
          try {
            runtime.maybeRefreshCards().catch((err: unknown) => {
              api.logger.warn(`[thalamus] card refresh failed: ${String(err)}`);
            });
            const status = await runtime.status();
            if (live.get(cfg.dataDir) !== runtime) return;
            broadcast("thalamus.status", status);
          } catch (err) {
            api.logger.warn(`[thalamus] heartbeat failed: ${String(err)}`);
          }
        }, HEARTBEAT_MS);
    timer?.unref?.();
    api.registerService({
      id: "tinkerclaw-thalamus",
      start: () => {},
      stop: () => {
        if (shared) return;
        clearInterval(timer);
        runtime.stop();
        if (live.get(cfg.dataDir) === runtime) live.delete(cfg.dataDir);
      },
    });
    api.logger.info(
      `[thalamus] registered (mode=${cfg.mode}${shared ? ", sharing the running runtime" : ""})`,
    );
  },
});
