---
file: config-shape.md
purpose: For every openclaw.json key, where it's read at runtime, the default chain, who can override
audience: AI
last_verified: 2026-08-04
last_verified_commit: 47df21425a
single_owner: yes — config-flow facts live here. ALSO the temporary home of the gateway operator-scope model (see the "Gateway operator scopes" section) — a lodger, not a resident; promote it to its own optic the next time INDEX.md is editable in the same change
see_also: topology.md (what runs), auth-routing.md (which model is picked), tool-loop.md (why tinker-bridge has its own timeout), probes.md (the forensic.\* RPCs that are still unclassified), embedder-fit.md (which embedding model memorySearch uses on this machine, and why)
verify:
  - name: learned-intuition's git-cache watcher ships off with no paths (2026-10-18; on ~/src it took every inotify watch the user had)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -A3 -F 'export const GIT_CACHE_DEFAULTS' extensions/tinkerclaw-learned-intuition/index.ts | grep -qF 'enabled: false,' && grep -A3 -F 'export const GIT_CACHE_DEFAULTS' extensions/tinkerclaw-learned-intuition/index.ts | grep -qF 'watch_paths: [],' && ! grep -qF 'watch_paths: [join(homedir(), "src")]' extensions/tinkerclaw-learned-intuition/index.ts
  - name: claude-code provider overlay resolves timeoutSeconds=600
    cmd: python3 -c 'import subprocess,json; r=subprocess.run(["openclaw","gateway","call","debug.session.config","--params",json.dumps({"provider":"claude-code"})],capture_output=True,text=True); assert "\"resolvedRequestTimeoutMs\": 600000" in r.stdout, r.stdout[-500:]'
  - name: agents.defaults.timeoutSeconds is 10800 in openclaw.json (2026-07-22 incident)
    cmd: python3 -c 'import json,os; assert json.load(open(os.path.expanduser("~/.openclaw/openclaw.json")))["agents"]["defaults"]["timeoutSeconds"] == 10800'
  - name: claude-code timeoutSeconds is NOT manually set in openclaw.json (must come from overlay)
    cmd: python3 -c 'import json,os; cfg = json.load(open(os.path.expanduser("~/.openclaw/openclaw.json"))); cc = cfg["models"]["providers"]["claude-code"]; assert "timeoutSeconds" not in cc'
  - name: dead-code trap registry table is current (14 rows expected today, incl U7 T9/T10, T11 unclassified-RPC and the 2026-10-29 embedding traps T12-T14; reads BIBLE_DIR's copy when set)
    cmd: python3 -c 'import os; t = open(os.path.join(os.environ.get("BIBLE_DIR") or os.path.expanduser("~/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE"), "config-shape.md")).read(); rows = [line for line in t.split("\n") if line.startswith("| T") and "|" in line[3:]]; assert len(rows) >= 14, f"only {len(rows)} dead-code-trap rows — has a trap been added without registering it?"'
  - name: T12-T14 are still real — total-recall and computational-humor read their embedding keys into variables nothing uses, and applyForkAgentDefaults (like its sibling applyForkPluginDefaults) has no caller. Red means one got wired; re-verify those rows
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && [ "$(grep -c -F _embeddingProvider extensions/tinkerclaw-total-recall/index.ts)" -eq 1 ] && [ "$(grep -c -F _embeddingModel extensions/tinkerclaw-total-recall/index.ts)" -eq 1 ] && [ "$(grep -c -F _embeddingProvider extensions/tinkerclaw-computational-humor/index.ts)" -eq 1 ] && [ "$(grep -rn -E 'applyFork(Agent|Plugin)Defaults' src extensions --include=*.ts | grep -v -F '.test.ts:' | grep -v -c -F 'export function applyFork')" -eq 0 ]
  - name: U8 ENGRAM_RECONCILE is a real env-gated read site in ingestion.ts (dark-launch flag exists in code)
    cmd: python3 -c 'import os; assert "process.env.ENGRAM_RECONCILE" in open(os.path.expanduser("~/src/tinkerclaw/src/memory/engram/ingestion.ts")).read()'
  - name: U8 ENGRAM_RECONCILE is dark-launched OFF (UNSET in openclaw.json — safe default)
    cmd: python3 -c 'import json,os; v = json.load(open(os.path.expanduser("~/.openclaw/openclaw.json"))).get("env",{}).get("vars",{}); assert "ENGRAM_RECONCILE" not in v, "ENGRAM_RECONCILE was flipped on — confirm it was intentional"'
  - name: U7 round-table respectBillingGate(default true) + orchestratorId(default raac) keys exist in plugin schema
    cmd: python3 -c 'import json,os; p = json.load(open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-round-table/openclaw.plugin.json")))["configSchema"]["properties"]; assert p["respectBillingGate"]["default"] is True and p["orchestratorId"]["default"] == "raac"'
  - name: U7 7D/7G dead-code trap real — agent.getBillingState + plugins.getOrchestrator are NOT registered in src/
    cmd: python3 -c 'import subprocess,os; src=os.path.expanduser("~/src/tinkerclaw/src"); a=subprocess.run(["grep","-rn","agent.getBillingState",src],capture_output=True,text=True).stdout.strip(); o=subprocess.run(["grep","-rn","plugins.getOrchestrator",src],capture_output=True,text=True).stdout.strip(); assert a=="" and o=="", "an RPC the round-table reads now exists in src/ — T9/T10 may have bound; re-verify the trap rows"'
  - name: U10 fork.cognitive.reasoning is read by getReasoningMode (tri-state) and is UNSET (default none)
    cmd: python3 -c 'import os,json; assert "fork?.cognitive?.reasoning" in open(os.path.expanduser("~/src/tinkerclaw/src/fork/reasoning-runtime.ts")).read(); assert json.load(open(os.path.expanduser("~/.openclaw/openclaw.json"))).get("fork",{}).get("cognitive",{}).get("reasoning") is None'
  - name: gateway.reload.deferralTimeoutMs contract — default-cap const exists in restart.ts AND server-reload-handlers reads the key for BOTH paths
    cmd: python3 -c 'import os; r = open(os.path.expanduser("~/src/tinkerclaw/src/infra/restart.ts")).read(); h = open(os.path.expanduser("~/src/tinkerclaw/src/gateway/server-reload-handlers.ts")).read(); assert "DEFAULT_RESTART_DEFERRAL_MAX_WAIT_MS = 15 * 60_000" in r; assert h.count("gateway?.reload?.deferralTimeoutMs") >= 2, "server-reload-handlers must read deferralTimeoutMs for BOTH the restart deferral and the channel-reload wait"'
  - name: gateway.reload.deferralTimeoutMs is explicitly 900000 in openclaw.json (15-min cap)
    cmd: python3 -c 'import json,os; assert json.load(open(os.path.expanduser("~/.openclaw/openclaw.json")))["gateway"]["reload"]["deferralTimeoutMs"] == 900000'
  - name: TSX_DISABLE_CACHE is a prefix on the deploy build's install and build commands only, never exported to the shell that may start the gateway
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF '( cd "$WT" && TSX_DISABLE_CACHE=1 pnpm install --frozen-lockfile )' scripts/deploy-worktree.sh && grep -qF '( cd "$WT" && TSX_DISABLE_CACHE=1 pnpm build )' scripts/deploy-worktree.sh && ! grep -qE '^[[:space:]]*export[[:space:]]+TSX_DISABLE_CACHE' scripts/deploy-worktree.sh
  - name: plugin cache-ms knobs — inside the gateway, setting either one is still what brings back the TTL for the two snapshot memos, and both defaults stay 1000 ms
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'normalizeOptionalString(env.OPENCLAW_PLUGIN_DISCOVERY_CACHE_MS) === undefined &&' src/plugins/plugin-snapshot-generation.ts && grep -qF 'normalizeOptionalString(env.OPENCLAW_PLUGIN_MANIFEST_CACHE_MS) === undefined' src/plugins/plugin-snapshot-generation.ts && grep -qF 'export const DEFAULT_PLUGIN_DISCOVERY_CACHE_MS = 1000;' src/plugins/cache-controls.ts && grep -qF 'export const DEFAULT_PLUGIN_MANIFEST_CACHE_MS = 1000;' src/plugins/cache-controls.ts
  - name: tc-rpc env — the lean client reads OPENCLAW_GATEWAY_URL and OPENCLAW_GATEWAY_TOKEN, and the bridge sets TC_RPC only when the worker env carries the worker route or both of those
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'const rawUrl = (env.OPENCLAW_GATEWAY_URL ?? "").trim();' extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs && grep -qF 'const token = (env.OPENCLAW_GATEWAY_TOKEN ?? "").trim();' extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs && grep -qF 'env.TINKERCLAW_TC_RPC_BIN ?? ""' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'childEnv.OPENCLAW_GATEWAY_URL?.trim() && childEnv.OPENCLAW_GATEWAY_TOKEN?.trim()' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'childEnv[WORKER_RPC_URL_ENV]?.trim() && childEnv[WORKER_TOKEN_ENV]?.trim()' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'if (!workerRoute && !sharedToken) {' extensions/tinkerclaw-tinker-bridge/src/worker.ts
  - name: PREFRONTAL_SEMANTIC_MATCH_ENABLED is read per turn as the string "true", and the lane opens at a 1 s budget with a budget + 1 s client timeout
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'if (process.env.PREFRONTAL_SEMANTIC_MATCH_ENABLED === "true") {' extensions/tinkerclaw-prefrontal/index.ts && grep -qF 'const SEMANTIC_LANE_OPENING_BUDGET_MS = 1_000;' extensions/tinkerclaw-prefrontal/index.ts && grep -qF 'timeoutMs: budgetMs + SEMANTIC_LANE_ROUND_TRIP_MS,' extensions/tinkerclaw-prefrontal/index.ts
  - name: the guard's stand-in judge (2026-12-05) — Sonnet by default, 12 s, 30 calls an hour, never the release-only questions, fallback-level3 dropped only when it judged every question (a sure cannot-tell is no judgement) and no family stops, and jev.status keeps the fallback shape the page reads
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -A5 -F 'export const DEFAULT_STAND_IN' extensions/tinkerclaw-amygdala/src/config.ts | grep -qF 'model: "claude-code/claude-sonnet-5-5",' && grep -A5 -F 'export const DEFAULT_STAND_IN' extensions/tinkerclaw-amygdala/src/config.ts | grep -qF 'timeoutMs: 12_000,' && grep -A5 -F 'export const DEFAULT_STAND_IN' extensions/tinkerclaw-amygdala/src/config.ts | grep -qF 'hourlyCap: 30,' && grep -qF 'export const RELEASE_ONLY: ReadonlySet<string> = new Set(["evidence-present", "reading-confirmed"]);' extensions/tinkerclaw-amygdala/src/stand-in.ts && grep -qF '!(standInJudgedAll && !familyStops)' extensions/tinkerclaw-amygdala/src/decide.ts && grep -qF '.filter((v) => v.answer !== CANNOT_TELL)' extensions/tinkerclaw-amygdala/src/decide.ts && grep -qF 'fallback?: { active: boolean; judge?: string; since?: number };' src/infra/jev/availability.ts
---

# Config shape — openclaw.json flow into runtime

The fork has multiple override layers between `~/.openclaw/openclaw.json` and a running model call. Each row below is one key + its read site + override chain. **Anti-patterns** are flagged with `⚠️` — fields that look load-bearing but are dead code.

## Read priority (highest wins per field)

For provider/model config specifically:

1. **Plugin runtime overlay** — `registerPluginProviderConfigOverlay(providerId, partial)` from a plugin's `register()` hook. New FORK 2026-05-10. See bible §11.6e.
2. **`cfg.models.providers[provider]`** — the explicit openclaw.json block.
3. **`cfg.models.providers` normalized fallback** — `findNormalizedProviderValue` (handles prefix variants).
4. **Inline model match** — `cfg.models.providers[provider].models[]` and `cfg.agents.defaults.models[<provider/model>]`.
5. **Model registry** — `pi-coding-agent` built-in discovery.

`{...overlay, ...explicit}` semantics: explicit wins per-key; overlay fills gaps the user hasn't set.

## Top-level keys

### `agents.defaults.timeoutSeconds`

- **Read at:** `resolveAgentTimeoutMs` (src/agents/timeout.ts)
- **Default:** `DEFAULT_AGENT_TIMEOUT_SECONDS` (48 h) in code; openclaw.json sets 10800
- **Override chain:** per-run `params.timeoutMs` > agent default
- **Drives:** session lock max hold, run-level abort timer (**sliding since 2026-07-22** — see `activityGraceSeconds` below; the armed value is the INITIAL deadline, activity extends it up to `maxRunSeconds`)
- **Current value:** 10800s (raised 2026-07-22 from 2700 — earlier bible value 900 had drifted — after the 2700s wall-clock killed two actively-working 46-min VM-debug turns; see bug-log `[turn-wallclock-timeout-kills-active-runs]`)

### `agents.defaults.activityGraceSeconds` (FORK 2026-07-22)

- **Read at:** `resolveAgentActivityGraceSeconds/Ms` (src/agents/timeout.ts)
- **Default:** 600; `0` disables sliding (legacy fixed wall-clock)
- **Drives:** on run-deadline fire, `resolveRunTimeoutOnDeadline` (run/run-timeout-policy.ts) extends the abort timer while the last REAL stream/tool event is younger than the grace window — killing on silence, not wall-clock. Consulted BEFORE the compaction-grace check; compaction behavior for silent runs unchanged.

### `agents.defaults.identityLine` / `agents.list[].identityLine` (FORK 2026-09-22)

- **Read at:** `resolveSystemPromptIdentityLine` (src/agents/system-prompt-override.ts) — per-agent first, then defaults; passed to `buildAgentSystemPrompt` by the embedded runner (attempt + compact), the CLI runner and `/system-prompt`.
- **Set by:** onboarding — "What should your agent be called?" (`openclaw onboard --agent-name <name>` non-interactively) → `You are <name>, an agent running TinkerClaw, a Claude Code UI enhanced with ideas from other harnesses.` (`buildAgentIdentityLine`, src/commands/onboard-config.ts).
- **Default:** unset → `You are a personal assistant running inside TinkerClaw.` (`DEFAULT_IDENTITY_LINE`).
- **Drives:** the prompt's opening sentence — the first line, lifted above hook-prepended context (persona blocks). Upstream's "…running inside OpenClaw." is no longer emitted (bug-log DECISION 2026-09-22). It lives in config because the same code serves several agents on different hosts, each with its own name. Not in the `gateway` tool's mutable-path allowlist: the agent cannot rewrite its own identity.

### `agents.defaults.memoryIndexMaxChars` / `agents.defaults.memoryIndexWarning` (FORK 2026-10-25)

- **Read at:** `resolveMemoryIndexMaxChars` / `resolveMemoryIndexWarningMode` (src/agents/embedded-agent-helpers/bootstrap.ts)
- **Default:** 8000 chars / `watch`
- **Drives:** the MEMORY.md index budget; behavior is owned by memory-layout.md § MEMORY.md as the index

### `agents.defaults.maxRunSeconds` (FORK 2026-07-22)

- **Read at:** `resolveAgentMaxRunSeconds/Ms` (src/agents/timeout.ts)
- **Default:** `DEFAULT_AGENT_TIMEOUT_SECONDS` (48 h)
- **Drives:** hard cap from run start; activity extension never crosses it (runaway/stranded-run backstop — a stranded run whose stream closed stops producing activity and dies at the grace window instead).

### `models.providers.<provider>.timeoutSeconds`

- **Read at:** `resolveConfiguredProviderConfig` → `applyConfiguredProviderOverrides` → `resolveProviderRequestTimeoutMs` → attaches `requestTimeoutMs` to the resolved model → `resolveLlmIdleTimeoutMs` (via `params.model.requestTimeoutMs`)
- **Drives:** LLM idle watchdog timeout (`streamWithIdleTimeout` wraps the streamFn)
- **Default chain:** plugin overlay → explicit cfg → undefined (which then falls through to `clampImplicitTimeoutMs(agentTimeoutMs)`, capped at `DEFAULT_LLM_IDLE_TIMEOUT_MS=120_000`)
- **Current values:**
  - `claude-code`: 600 (from tinker-bridge plugin overlay, FORK 2026-05-10, NOT openclaw.json)
  - `ollama`: undefined → default 120s
- **⚠️ Anti-pattern:** per-model `requestTimeoutMs` on the catalog model object is silently ignored. Only the provider-level `timeoutSeconds` propagates. See bible §11.6d.
- **⚠️ Anti-pattern (fixed 2026-05-10):** the tinker-bridge plugin's `discovery.run` returning `{ provider: { timeoutSeconds: 600 } }` did NOT merge into cfg.models.providers. The fix is the plugin overlay (J15 §4 + bible §11.6e). Do NOT rely on the discovery path for runtime config; use the overlay.

### `agents.defaults.models[<provider/model>].rank`

- **Read at:** model-router skill, model-rank-refresh cron
- **Drives:** ordering in the models panel; failover order (cost-aware routing, see auth-routing.md)
- **Updated by:** `model-rank-refresh` cron at 06:30 daily, fetching Artificial Analysis Intelligence Index
- **Current top 3:** openai/gpt-5.5 (1), claude-code/claude-opus-4-7 (2), google/gemini-3.1-pro-preview (3)

### `agents.defaults.models[<provider/model>].intelligenceIndex`

- **Read at:** Tinker models panel
- **Drives:** column 3's visible score and the panel's descending intelligence sort
- **Semantics:** raw Artificial Analysis Intelligence Index; higher is smarter; `—` means AA has no score
- **Updated by:** `model-rank-refresh` cron alongside `rank`; never substitute LMSYS Elo or a list position

### `agents.defaults.models[<provider/model>].alias`

- **Read at:** model-router skill, possibly chat command parsing
- **Drives:** short names users can refer to ("sonnet", "haiku", "gpt", etc.)
- **Override chain:** explicit cfg only; no overlay

### `agents.defaults.memorySearch.*` (rewritten 2026-10-29: the per-machine embedder fit)

- **Read at:** `resolveMemorySearchConfig` (`src/agents/memory-search.ts`), which returns `applyEmbedderFit(resolved)` (`src/fork/embedder-fit.ts`), so every reader below sees the same decision:
  - the core index `src/memory` (`MemoryIndexManager`), behind the `fork.memory.search` RPC, which the recipe memory tier and the bible probe call;
  - the memory-core plugin, through its `memory_search` tool and the `openclaw memory` CLI, only while it holds `plugins.slots.memory`. That is the fresh-clone default; the reference host gives the slot to `tinkerclaw-total-recall`, so memory-core is dormant there;
  - `fork.prefrontal.embed`, skill search (`fork.skill.search`, through `src/memory/engram/skill-embed.ts`) and `/v1/embeddings` (`src/gateway/embeddings-http.ts`).
- **`provider` / `model`:** a value set in config is a pin, and nothing changes it; `openclaw embedder fit` only records a proposal when the pin fails one of its gates. Unset or `"auto"` means the decision in this machine's fit record, or `"none"` when there is no record, the record was measured on other hardware (its cheap fingerprint differs) or the decision is `off`. `"none"` means word index only: FTS5 keeps indexing and answering, and no embedding call is made. `"auto"` never picks a keyed remote provider without recorded consent (for example `openclaw embedder fit --allow-remote <provider>`); until 2026-10-29 it could, silently.
- **`sources`:** default `["memory"]`, plus `extraPaths`. `sessions` counts only when it is listed and `experimental.sessionMemory` is true. The fit never adds it.
- **`query.hybrid`:** BM25 over the word index plus cosine over the vectors, at 0.3 / 0.7 by default; with no vector half the keyword results stand alone. The keyword query's contract (an OR of keywords) is memory-layout.md's.
- **`sync.embeddingBatchTimeoutSeconds`:** read by memory-core only (unset: 600 s for local servers, 120 s for hosted ones). The core index derives each batch deadline from measured throughput (the fit record, then live calls), capped at 600 s.
- **`remote.nonBatchConcurrency`:** memory-core's request count. The core index treats it as a ceiling on its own derived concurrency, which is 1 request in flight per local server unless the fit measured a gain from 2.
- **Not config:** the decision lives in `<stateDir>/memory/embedder-fit.json`, beside the governor's `<stateDir>/memory/embedder-governor.json` (demand, breaker, trials). Both are per-machine state, never written into `openclaw.json`, and kept out of version control: the reference host's state repo ignores them (`git -C <stateDir> check-ignore -v memory/embedder-fit.json`). `openclaw embedder status` prints both.
- **Owner** of the decision, its thresholds and the governor: embedder-fit.md. Dead keys next to this one: T12 and T13 below; a defaults pass that never runs: T14.

### `agents.defaults.compaction.{mode, pointerMode}`

- **Read at:** memory-core compaction pipeline
- **Drives:** engram pointer-mode compaction (J1)
- **Env coupling:** none since 2026-10-25. `ENGRAM_POINTER_COMPACTION` was read only by `tryPointerCompaction` (`src/fork/attempt-hooks.ts`), which had no caller and was deleted; an env.vars entry for it is now inert. The switch is `pointerMode` (read in `compaction-engram.ts`).

### `agents.defaults.contextPruning.{mode, ttl}`

- **Read at:** context-pruning pipeline
- **Drives:** cache-TTL based pruning (1h)

### `channels.<channel>.*`

- **Read at:** channel adapter (per-channel)
- **Drives:** per-channel behavior (trigger gating, delivery policy, etc.)
- **Current channels enabled:** `whatsapp`, `tinker` (webchat); `telegram` disabled

### `messages.groupChat.visibleReplies`

- **Read at:** auto-reply dispatch policy
- **Values:** `automatic` (auto-deliver), `message_tool_only` (only when explicit messaging tool is invoked)
- **Critical:** default is `message_tool_only`; must be set to `automatic` for groups to auto-deliver replies. See memory note 2026-05-04.

### `auth.profiles.<id>`

- **Read at:** auth-reload plugin, model failover
- **Drives:** per-provider credentials, OAuth vs API key
- **Critical:** Anthropic uses `cli-gm` profile (OAuth from `~/.claude/.credentials-gm.json`); the `api` profile is metered fallback.

### `auth.order.<provider>`

- **Read at:** model-fallback.ts
- **Drives:** profile order within a provider for fallback chains
- **Current Anthropic order:** `[cli-gm]` (subscription only; api fallback disabled by config)

### `auth.cooldowns.{billingBackoffHours, billingMaxHours, failureWindowHours}`

- **Read at:** model-fallback.ts
- **Drives:** how long to wait before retrying a billing-failed profile

### `env.vars.<key>`

- **Read at:** child-process spawn env (tinker-bridge, exec tool, etc.)
- **Critical:** `DISPLAY=:0` enables GUI ops from spawned processes (browser, etc.)

### `tools.exec.*`

- **Read at:** exec tool gating
- **Values:** `ask: off`, `security: full`, `applyPatch.workspaceOnly: false`

### `tools.loopDetection.*`

- **Read at:** tool construction for each run (`resolveToolLoopDetectionConfig`, `src/agents/pi-tools.ts`). The reload plan treats `tools` as no-reload, so the next run sees a change.
- **Values:** `enabled: true` on the reference install since 2026-10-30; upstream's default stays off, since strict settings can block legitimate repeated calls. Thresholds at their defaults: warning 10, critical 20, breaker 30.
- **Drives:** the 20th identical call without progress is refused (`deniedReason: "tool-loop"`). Before it was on, a chat on Grok retried one refused exec for an hour (bug id `exploration-gate-shared-counter`).

### `commands.*`

- **Read at:** auto-reply command dispatcher
- **Drives:** which native commands are enabled, ownerDisplay format

### `cron.maxConcurrentRuns`

- **Read at:** cron scheduler
- **Drives:** parallelism cap (currently 6)
- **See:** `crons.md` for the job list

### `agents.defaults.sessions.maxConcurrent` (FORK 2026-07-24, commit eba0911c7b)

- **Read at:** `resolveSessionsMaxConcurrent` (`src/config/agent-limits.ts`), applied by `applyGatewayLaneConcurrency` (`src/gateway/server-lanes.ts`) at gateway start + config reload.
- **Drives:** concurrency of the dedicated `sessions` command lane — the DEFAULT global lane for embedded session runs (`resolveGlobalLane` in `src/agents/embedded-agent-runner/lanes.ts`). Default: 8. Per-session ordering still comes from the `session:<sessionKey>` lane; this key only caps cross-session parallelism.
- **Why (stuck-tabs incident 2026-07-22/24):** embedded runs used to share the `main` global lane with system work; pile-ups of wedged runs starved it and froze all Tinker tabs. See `topology.md` § Command-lane topology.

### `diagnostics.otel.*`

- **Read at:** otel exporter
- **Drives:** clawmetry/grafana traces+metrics

### `browser.*`

- **Read at:** browser plugin
- **Drives:** Chrome relay attach (existing-session driver, attachOnly:true, cdpUrl:`http://127.0.0.1:18792`)

### `gateway.reload.deferralTimeoutMs` (restart/reload deferral cap, FORK 2026-07-21, commits 532b723776 + dbfc255cbe)

- **Read at:** `src/gateway/server-reload-handlers.ts` — TWO read sites off `nextConfig.gateway?.reload?.deferralTimeoutMs`: (1) passed as `maxWaitMs` to `deferGatewayRestartUntilIdle` (`src/infra/restart.ts`) for the gateway-restart deferral; (2) the channel-reload wait loop applies the same contract inline.
- **Semantics (tri-state):** OMITTED → falls back to `DEFAULT_RESTART_DEFERRAL_MAX_WAIT_MS` = 15 min (`src/infra/restart.ts`) — the deferral force-proceeds after the cap; explicit finite `> 0` → that cap in ms (floored to at least the poll interval); explicit `<= 0` or non-finite → wait FOREVER (deliberate opt-out — the pre-2026-07-21 behavior).
- **Current value:** `900000` (15 min, explicit in `~/.openclaw/openclaw.json`).
- **Override chain:** explicit cfg → code default (15-min cap). No plugin overlay; no env var.
- **Why the cap is the default:** before these commits an UNSET key meant wait-forever — a gateway restart requested at 09:12 stayed deferred 4+ hours behind zombie task runs. Sibling fix `aec445bfbb` (same incident) stops stale running tasks from vetoing restarts via the pending-count.

### `agents.defaults.heartbeat.{every, model, session, target}` (token-gating, FORK 2026-06-04)

- **Read at:** the heartbeat scheduler → `resolveHeartbeatRunPrompt` (`src/infra/heartbeat-runner.ts`) + `isHeartbeatContentEffectivelyEmpty` (`src/auto-reply/heartbeat.ts`).
- **Drives:** a `target:"none"` interval heartbeat is meant to be a cheap liveness tick, NOT a billable LLM turn. Two gates now skip the LLM (commit `cd324209`; see `bug-log.md` G1): (1) the **empty-file gate** — if `~/.openclaw/workspace/HEARTBEAT.md` is effectively empty (only headings + a link-only `## Related` footer, which is now stripped before the check) the LLM is skipped; (2) the **task-due gate** — a plain `reason:"interval"` poll with zero scheduled tasks actually due returns `prompt:null` → `{status:"skipped",reason:"no-tasks-due"}`.
- **⚠️ Open edge:** a NON-empty `HEARTBEAT.md` with free-prose instructions but no structured `tasks:` blocks still spends tokens on every interval tick — the task-due gate only covers the `tasks:` form. Add an interval floor if prose-only heartbeats should also be rate-limited.

## OSS-harness upgrade config keys (U1–U12, FORK 2026-06-02, commit 06f8647fdc)

The 12 OSS-harness upgrades (U1–U12; roadmap `docs/notes/2026-05-30-papers-coverage-and-oss-roadmap.md` Part 3 in jarvis-icu) added three new operator-facing config surfaces this optic owns: one env flag (U8), two round-table plugin keys (U7), one fork cognitive key (U10). Most upgrades reuse existing already-true autonomy env flags (cross-referenced below) and need NO new config.

### `env.vars.ENGRAM_RECONCILE` (U8 — Mem0 write-reconciliation, DARK-LAUNCHED OFF)

- **Read at:** `process.env.ENGRAM_RECONCILE === "true"` in three hot-path sites — `src/memory/engram/ingestion.ts:159` (`reconcileActive` gate), `src/cron/jobs/engram-consolidate.ts:297` (consolidation `reconcileWindow`), `src/fork/attempt-hooks.ts:939` (reconciliation summary trail line).
- **Default:** **OFF** — UNSET in `~/.openclaw/openclaw.json` (verified absent). The ingestion pipeline always _constructs_ a reconciler (`createAlwaysAddReconciler()` so the field is never undefined), but `decideSync` is only _consulted_ when `config.reconciler != null || process.env.ENGRAM_RECONCILE === "true"`. With the flag off and no explicit reconciler injected, the decision call is **skipped entirely → byte-identical to pre-reconciliation behavior** (always-ADD = today's behavior).
- **Drives:** when "true", the Mem0 reconciler's ADD/UPDATE/DELETE/NONE ledger (`reconciliation.ts` + `reconciliation-ledger.ts`) becomes active in the ingestion append path and the consolidation window; `memory-md-writer.ts` emits bounded, idempotent, suggest-only MEMORY.md edits.
- **Override chain:** explicit per-call `config.reconciler` injection (always active regardless of flag) > `ENGRAM_RECONCILE` env > off.
- **Don't regress:** this is a deliberate dark-launch. Do NOT flip it to "true" in openclaw.json without the architect's sign-off; the default reconciler being always-ADD means the safe path and the flag-off path are intentionally identical.
- **Kind:** this is an `env.vars.<key>` instance (see that key above for the spawn-env read model); listed separately here because it is a feature-gate, not a process-env passthrough.

### `<round-table plugin>.respectBillingGate` (U7 7D — cost-aware debate budget) ⚠️ inert

- **Schema:** `configSchema.properties.respectBillingGate` in `extensions/tinkerclaw-round-table/openclaw.plugin.json` (boolean, **default `true`**).
- **Read at:** `extensions/tinkerclaw-round-table/index.ts:166` → at debate time queries the gateway RPC `agent.getBillingState` and, if headroom is known, calls `resolveDebateBudget` to clamp `config.maxBudgetPerDebate` to a fraction of remaining USD.
- **⚠️ CURRENTLY INERT:** `agent.getBillingState` is **not a registered gateway method** (grep of `src/` returns zero). The `callGatewayFromCli("agent.getBillingState", …)` always errors → headroom stays `undefined` → `resolveDebateBudget` is a no-op → behaviour is identical whether this key is true or false. The wiring is pre-placed so the clamp activates the day the RPC ships. **Registered as dead-code trap T9 below.**
- **Override chain:** plugin config block only; no overlay.

### `<round-table plugin>.orchestratorId` (U7 7G — debate choreography) ⚠️ partly inert

- **Schema:** `configSchema.properties.orchestratorId` in `extensions/tinkerclaw-round-table/openclaw.plugin.json` (string, **default `"raac"`**).
- **Read at:** `extensions/tinkerclaw-round-table/index.ts:168`; resolved via `getOrchestrator(orchestratorId)` (`src/orchestrator-api.ts`).
- **Active values:** `"raac"` (the 5-phase RAAC protocol, default) plus the builtin alternative choreographies (`fan-out`, `sequential`, `moderated-tribunal`) are **fully active** — they resolve inside the extension.
- **⚠️ EXTERNAL path inert:** any _other_ id is resolved through the external loader, which calls gateway RPC `plugins.getOrchestrator` — **not a registered gateway method** (grep of `src/` returns zero). The loader always returns null and `getOrchestrator` falls back to `raacOrchestrator` (logs `orchestrator '<id>' unresolved; falling back to 'raac'`). So setting `orchestratorId` to a non-builtin id is currently a no-op fall-back. **Registered as dead-code trap T10 below.**
- **Override chain:** plugin config block only; no overlay.
- **Sibling note:** the 7A speaker-selection hook follows the same open-substrate pattern via `plugins.getSpeakerSelectionHook` (also unregistered today; degrades to builtin). Not a config key, so not registered as a separate trap — same class as T10.

### `fork.cognitive.reasoning` (U10 — ToT/LATS thought search, tri-state)

- **Read at:** `getReasoningMode()` in `src/fork/reasoning-runtime.ts:291` — reads `snapshot.config.fork.cognitive.reasoning` dynamically off the live runtime config snapshot (`getRuntimeConfigSnapshot`), NOT off a typed schema field (the key is read untyped so it works before the schema declares it).
- **Values:** tri-state `"none" | "tree" | "lats"`. Any unknown/invalid value (or a throwing/absent snapshot) coerces to `"none"` (fail-safe).
- **Default:** **`"none"`** — UNSET in openclaw.json (verified absent). ToT is opt-in and expensive, so it must NOT default on.
- **Drives:** when `"tree"` or `"lats"`, the pre-prompt `maybeRunThoughtSearch` in `attempt.ts` runs a bounded thought search (LATS adds value-backup) and folds the winning leaf into the prompt under "## Deliberation"; `reasoning_tree_state` is persisted as a MemoryEvent in `onTurnComplete`. Automated sessions (cron/heartbeat/subagent/isolated) are skipped regardless of mode (`shouldRunThoughtSearch`).
- **Override chain:** runtime config snapshot only; per-turn there is no override (mode is read fresh each turn).
- **see also:** `tool-loop.md` (the deliberation-prompt turn-local apply — a bugfix in `attempt.ts` captured `preDeliberationSystemPromptText` and restores the TRUE base in `finally` so the deliberation block no longer leaks into the next turn when a runtimeContext override is present).

### Reused autonomy env flags (cross-ref — owned as `env.vars.<key>` above; NOT new in U1–U12)

The OSS upgrades that need a runtime gate reuse the three full-autonomy flags set `"true"` in `~/.openclaw/openclaw.json` `env.vars` when they were granted (2026-05-31; see jarvis-icu memory `project_jarvis_full_autonomy_flags.md`). Read again on 2026-10-29: two are still `"true"`, and `PREFRONTAL_SEMANTIC_MATCH_ENABLED` is `"false"`. No new key was added for these:

- **`RECIPE_AUTOAPPLY_ENABLED`** (`"true"`) — gates **U1** recipe-evolution self-apply (`recipe-evolution.ts` `isAutoPromotable` + recipe-runner `recipe:<owner/slug>` attribution feeding `makeFitnessLookup`). Same flag that already gated recipe self-rewrite.
- **`ENGRAM_SUPERSEDE_ENABLED`** (`"true"`) — gates **U3** bi-temporal supersede (`supersede-writer.ts` interval-close on contradiction; `temporalMode`/`asOfTime` on `fork.memory.search`).
- **`PREFRONTAL_SEMANTIC_MATCH_ENABLED`** (`"false"` on the reference host, read 2026-10-29) — the opt-in J13 semantic recipe lane; threaded by U1's fitness feedback into `matchRecipesDetailed`. The prefrontal plugin reads it on every turn from the gateway's process environment and builds the lane's embed seam only for the exact string `"true"` (`extensions/tinkerclaw-prefrontal/index.ts`); anything else means lexical matching only. Since `2e85277ed952` the lane costs at most one short prompt embed per weak-lexical turn: `fork.prefrontal.embed` embeds only `texts[0]`, the prompt, against recipe vectors it caches per model and fills once in the background, through the embedder governor (consumer `prefrontal`), within a per-turn budget of min(1 s, 2 × the endpoint's measured query p95). The client waits budget + 1 s, and every answer without vectors (warming, not armed, degraded, an error or no answer) keeps the turn lexical. On a word-only machine (`isEmbeddingOff`) the RPC answers `armed: false` at once and builds no provider. Before, each weak-lexical turn sent the prompt plus about 100 recipe texts as one foreground batch, which outlived the client's 10 s gateway timeout and kept the one-slot embedder busy for every other caller (failures.md M23). embedder-fit.md owns the lane's budget, cache and trial. Verify: `PREFRONTAL_SEMANTIC_MATCH_ENABLED` in this file's frontmatter.
- **No new flag** for U4 (failure→strategy-switch, driven by the engram-consolidate cron), U5 (durable checkpointing), U6 (Voyager skill-library), U9 (A-MEM Zettelkasten links), U11 (external recipe acquisition), U12 (recipe marketplace) — these are always-on once the consolidation cron / recipe-runner paths execute; their behavior is data-driven, not config-gated.

## Environment switches of the 2026-10-29 speed work (process environment, not `openclaw.json`)

**What this is for.** The environment variables the 2026-10-29 speed changes read or set, for which no `openclaw.json` key exists. **Derived from** the code each entry names; where the code and this text disagree, the code is right and this text is the bug. **What would change it:** a config key that supersedes one of them.

### `TSX_DISABLE_CACHE=1` (deploy builds only, FORK 2026-10-29, `ed7e64b7224d`)

- **Set at:** `scripts/deploy-worktree.sh`, as a prefix on its two phase-1 commands, `pnpm install --frozen-lockfile` and `pnpm build`. Not exported: with no systemd unit, phase 4 starts the gateway from that same shell, which would inherit an exported switch.
- **Read by:** tsx (4.21.0), in each `node --import tsx` step of `scripts/build-all.mjs`; a truthy value replaces its disk cache with an in-memory map.
- **Why:** tsx caches every transform under `${TMPDIR:-/tmp}/tsx-<uid>` with the absolute source path in the key, and each deploy builds in a new worktree path, so no later deploy can read what one build wrote, while tsx keeps each entry 8 to 9 days. Where `/tmp` is tmpfs that dead cache lives in RAM, then in swap. Measured read-only on 2026-10-29: the cache held 1.46 GB, and about 95% of a random 1,500-file sample came from deleted deploy worktrees.
- **Cost:** tsx processes inside one build stop sharing cache hits (not measured).
- **What would change it:** deploys that build at a reused path, where the cache can hit. Dev runs and tests keep the cache. lifecycles.md owns the deploy flow.

### `OPENCLAW_PLUGIN_DISCOVERY_CACHE_MS` / `OPENCLAW_PLUGIN_MANIFEST_CACHE_MS` (a second meaning inside the gateway, FORK 2026-10-29, `51cdd9edeb49`)

- **First meaning, unchanged:** the TTLs of the plugin discovery cache (`src/plugins/discovery.ts`) and of the manifest cache (`src/plugins/manifest-registry.ts`), 1,000 ms each by default (`DEFAULT_PLUGIN_DISCOVERY_CACHE_MS`, `DEFAULT_PLUGIN_MANIFEST_CACHE_MS` in `src/plugins/cache-controls.ts`). A value of `0`, or `OPENCLAW_DISABLE_PLUGIN_DISCOVERY_CACHE` / `OPENCLAW_DISABLE_PLUGIN_MANIFEST_CACHE`, also turns the two plugin snapshot memos off (`shouldUsePluginSnapshotCache`).
- **Second meaning:** inside the gateway, with both UNSET, the web-provider snapshot and the capability plugin-id cache stay valid until the plugin snapshot generation moves (topology.md, Plugin snapshot memos inside the gateway). Setting EITHER one brings the time TTL back for both memos (`resolvePluginSnapshotCacheTtlMs`, the smaller of the two), which is the way back without a code change. CLI one-shots and tests keep the TTL whatever is set.
- **Read at:** `usesPluginSnapshotGeneration` (`src/plugins/plugin-snapshot-generation.ts`) and `resolvePluginSnapshotCacheTtlMs` (`src/plugins/cache-controls.ts`).

### `OPENCLAW_GATEWAY_URL`, `OPENCLAW_GATEWAY_TOKEN`, `TC_RPC`, `TINKERCLAW_TC_RPC_BIN` (the lean plan-call client, FORK 2026-10-29, `d074a3e637a5`)

- **Read by:** `extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs`, which reads the two gateway variables and nothing else, no `openclaw.json`. The URL is `wss://`, or `ws://` to a loopback host; the token is sent once, inside the connect frame.
- **`TC_RPC`:** set by the bridge in a worker's environment, to the script's path (`tcRpcEnvFor`, `extensions/tinkerclaw-tinker-bridge/src/worker.ts`), only when the script can work there: that environment carries the worker route (`TC_RPC_URL` and the worker's own `TC_MCP_TOKEN`, since 2026-11-29) or both gateway variables. The env allowlist forwards the gateway variables only from the gateway's own process environment. `prompts/plan-tools.md` 1.2 runs `node "$TC_RPC" <method> "$P"` when it is set, and runs `openclaw gateway call <method> --timeout 60000` only when the client exits 3 (nothing was sent).
- **`TINKERCLAW_TC_RPC_BIN`:** overrides where the bridge looks for the script (`resolveTcRpcPath`).
- **On the reference host (2026-10-29):** off. The gateway reads its token from `openclaw.json`, its process environment has neither variable, and the bridge logs `[tc-rpc] lean plan-call client off: …` once per process. Arming it is the owner's decision, because of where the token would then live (topology.md, sister processes).
- **Since 2026-12-08:** armed through the worker route instead, with neither gateway variable: `TC_RPC_URL` and the worker's own `TC_MCP_TOKEN` come with the worker's HTTP `jarvis` entry, and on the file transport the token reaches the worker as a 0600 file its unit's shell exports (tool-loop.md, "Worker tools and plan calls on the gateway's own loopback routes"; bug-log `worker-tc-rpc-never-armed`).
- **Same variables, another reader:** `openclaw mcp tools` resolves `OPENCLAW_GATEWAY_URL`, `_PORT`, `_TOKEN`, `_PASSWORD` and SecretRefs through `buildGatewayConnectionDetailsWithResolvers` and `resolveGatewayConnectionAuth`, as it did before its 2026-10-29 fast path; only the config read around them shrank.

Verify: `TSX_DISABLE_CACHE`, `plugin cache-ms knobs` and `tc-rpc env` in this file's frontmatter.

## control-panel plugin schema (v3.5 — 2026-05-22)

The control-panel plugin owns the Today card / Exec panel surface (see `tinker-ui.md` §5.68). Its SQLite store lives at `~/.openclaw/data/control-panel.db`; schema in `extensions/tinkerclaw-control-panel/src/store/schema.{sql,ts}` + migrations in `db.ts`.

### `task_axis.parent_id` (v3.5)

- **Column shape:** `parent_id TEXT REFERENCES task_axis(id) ON DELETE CASCADE` — self-referencing nullable FK. NULL = top-level group. Index `task_axis_parent` on `(parent_id)`.
- **Migration owner:** `addAxisParentIdColumn` in `db.ts` (idempotent ALTER TABLE; checks `PRAGMA table_info` for the column before adding). The index is created **inside the migration**, not inside `schema.ts` (see `failures.md` M12 — schema-migration ordering bug).
- **Depth cap:** two levels only (group → sub-group). Enforced at the application layer by `validateParentDepth` (`src/store/axes.ts`): an axis with `parent_id != NULL` cannot itself be a parent. `addAxis` and `updateAxis` reject violators with a thrown error. There is no DB-level CHECK constraint — the discipline is the function call.
- **Cascade:** deleting a top-level group cascades-deletes its sub-groups via the FK. Tasks reference `priority_axis` via TEXT (not FK), so post-cascade their axis becomes a dangling reference; the UI falls back to an "unsorted" implicit bucket.
- **Ordering:** `position` is per-level (top-level groups ordered among themselves; sub-groups ordered within their parent). The position-MAX query in `addAxis` uses `COALESCE(parent_id, '')` so the NULL-parent and named-parent scopes don't collide.

### `task.priority_rank` (INTEGER, clean-spacing maintained client-side)

- **Column shape:** `INTEGER` — unchanged from earlier versions.
- **⚠️ History trap:** midpoint arithmetic `(prev + next) / 2` on integers compresses adjacent ranks to identical values over a few reorders, breaking sort. Confirmed in live data (`ventures` axis: 21 tasks at rank=30 + 17 at rank=40 before the 2026-05-23 fix). See `failures.md` M11.
- **Current strategy:** client renumbers ALL tasks in the destination axis with spacing 100 on **every drop** via parallel `tasks.update` RPCs. "Fresh ranks on every move" instead of "midpoint forever." Schema stays INTEGER; clean-spacing is a UI invariant.
- **Don't regress:** never reintroduce midpoint arithmetic on INTEGER ranks. If you need single-RPC ordering, change the column type to REAL — at which point midpoints are safe again.

### `task_axis_metadata_json` — Todoist scrub (v3.5)

- **Migration owner:** `stripTodoistMetadata` in `db.ts` (idempotent one-shot — scans every task's `metadata_json`, strips keys matching `^todoist_*`, rewrites). Re-running is a no-op.
- **Trigger:** runs on every gateway boot via the migration step in `getDb()`. Drawer renders no longer recognise any `todoist_*` chips. Pair with the delete of `extensions/tinkerclaw-control-panel/scripts/import-from-todoist.mjs`.

## Moral code pack: ethical rules, objectives, starter kit (FORK 2026-05-21; delivery reworked 2026-09-22)

Since 2026-09-22 the ethical-rules block travels in the **moral code pack** built by `extensions/tinkerclaw-moral-code` (ethical rules → objectives → 5 starter-kit files) and delivered ONCE per conversation plus after every compaction, to every model: `before_prompt_build` first-turn injection for non-Claude providers, the `tinkerclaw-core` Claude Code plugin's `SessionStart` hook for Claude (native chats and the bridge). The pack is materialized at `<stateDir>/moral-code/moral-code.md`. It no longer rides the bridge's `--append-system-prompt`. See `tool-loop.md`.

**Resolution order** (per `loadPromptFile` defaults; first existing path wins):

1. `env.TINKERCLAW_ETHICAL_RULES_PROMPT` — explicit path override.
2. `~/.openclaw/workspace/memory/knowledge/jarvis-ethical-rules.md` — user-personalised override (outside the public repo).
3. `extensions/tinkerclaw-moral-code/prompts/ethical-rules-default.md` — bundled default (in the public repo; declared in `STATIC_EXTENSION_ASSETS`). Ships ten Asimov-style priority-ordered rules + a generic preamble. The bundled file carries `default-version: 1.0` in its frontmatter so the drift-detection log line (see bible §5.76f) can flag override staleness.

**Don't regress:** workspace override path is `memory/knowledge/jarvis-ethical-rules.md`, NOT `SOUL.md` (persona) and NOT `BRIEFING.md` (briefing). Each foundational block has its own override file; conflating them silently overrides the wrong layer.

## AMYGDALA (learned-intuition) config keys (FORK 2026-06-11, v3.1)

Read in `extensions/tinkerclaw-learned-intuition/index.ts` `register()` from `api.pluginConfig` (manifest `openclaw.plugin.json`; runtime overrides in `openclaw.json` under `plugins.entries.tinkerclaw-learned-intuition.config`).

| Key               | Default (v3.1)           | Effect                                                                                                                                                                                                                                                                                                                     |
| ----------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aegisEnabled`    | **`true`** (was `false`) | The deterministic AEGIS rule veto. v3.1 flips the default ON — resolving the old manifest-off vs code-on contradiction. `false` fully disables the rule floor.                                                                                                                                                             |
| `legacyEnsemble`  | `false`                  | Run the retired 5-net ONNX prudence/personality ensemble in the decision path. Off by default (trained on mislabelled data; arch C collapsed, arch E mush; frozen-MiniLM danger classification measured below chance, AUROC 0.286). The embedding pipeline (encoder + projection) is **always** loaded — novelty needs it. |
| `hookEnforcement` | `true`                   | Write `cc-hook-settings.json` so tinker-bridge passes `--settings` and destructive-execution AEGIS rules deny synchronously on the claude-cli runner (see `tool-loop.md`). `false` removes the settings file → observe-only spool, no pre-execution deny.                                                                  |
| `observeOnly`     | `true`                   | Neural soft-blocks stay advisory while the gate ramps. The novelty channel ships as an observe-only **ask** disposition under this. AEGIS hard-blocks enforce regardless.                                                                                                                                                  |
| `phase`           | `1`                      | Trust-ramp phase.                                                                                                                                                                                                                                                                                                          |

**Runtime artifacts dir** `~/.openclaw/data/amygdala/`: `policy.json` (serialized AEGIS rules + `hookEnforcement` flag, read by the hook), `cc-hook-settings.json` (claude-cli PreToolUse hook registration; presence = enabled), `amygdala-pretooluse.mjs` (staged dependency-free hook script), `hook-decisions.jsonl` (pre-execution decision spool, ingested into the feed), `training.sqlite` (schema `user_version 1`: ensemble columns NULLABLE + `novelty`/`disposition`/`signal` + `amygdala_calibration` k/v for the novelty threshold).

**Not a config key: the git cache's watcher.** `git_cache` is a code default (`GIT_CACHE_DEFAULTS` in `index.ts`), not read from `openclaw.json`. Since 2026-10-18 its filesystem watcher is off with no paths, and the 300 s TTL alone expires the per-target commit counts. Before, it watched every file under `~/src` in every process that loads the plugin and swallowed ENOSPC: 518,518 of the user's 524,288 inotify watches between the gateway and one terminal `openclaw`, after which systemd could not watch new units (bug-log `freeze-stuck-freezing`). Turning it back on needs a bounded path list and an ENOSPC that closes the watcher.

**Dead-code trap:** `DEFAULT_CONFORMAL_QUANTILE` and the per-arch conformal quantiles only matter when `legacyEnsemble:true`. With the default `false` the 10 ONNX nets are never loaded and those knobs are inert.

## THALAMUS v4 config keys (FORK 2026-10-01; merged to develop and LIVE in `enforce` since 2026-10-02, `63ea3f58522`)

**What this is for.** Every key that can turn the v4 router on, and the rule that a fresh clone starts in `shadow` with nothing acting. **Derived from** `extensions/tinkerclaw-thalamus/src/config.ts` and its manifest `openclaw.plugin.json`; if they disagree with this table, the manifest is right and this table is the bug. **What would change it:** a new switch in `config.ts`.

Read from `api.pluginConfig` (overrides in `openclaw.json` under `plugins.entries.tinkerclaw-thalamus.config`). The plugin ships `enabledByDefault: true` since 2026-10-06 (Jev ships dormant, principle 26): a fresh clone loads it in `shadow`, which records and changes nothing; with `mode: off` nothing registers and nothing opens. **This table is the SHIPPED default, not what this machine runs.** Live here since 2026-10-02 16:14, from a staged patch applied at the gateway's start: `enabled: true`, `mode: enforce`, `enforce.orchestrateAuto` and `enforce.shortlist` on, everything else in `enforce.*` off, `jev.enabled` and `jev.sendRealSituations` on, `learning.enabled` and `learning.apply` on. Why staged rather than patched live: `plugins.*` is a `restart` path in the reload plan, so editing it under a running gateway restarts it inside ~15 min — and the OLD build's schema rejects `shortlist`, so the key had to land on the start that also swapped the build (`.requires` gate, see the staged-build applier).

| Key                                                                                            | Default                                           | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                                                                                         | `shadow` (a missing key; a misspelt one is `off`) | `off` loads nothing; `shadow` computes and records the per-call decision and the short list and changes nothing; `enforce` lets the `enforce.*` switches act.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `jev.enabled`, `jev.sendRealSituations`                                                        | `true`, `false`                                   | Jev may be asked; real situations may be sent. With no token nothing is asked whatever `enabled` says (the shared availability source, § Jev availability below). `sendRealSituations` stays off and is the architect's switch alone.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `jev.baseUrl`, `jev.model`, `jev.timeoutMs`                                                    | typesafe API, `jev-latest`, 2600                  | Client settings. There is no key in config (2026-10-06): the token is `TYPESAFE_API_KEY` in the environment (this machine: the gateway's systemd drop-in) or the key file `<state dir>/jev/token`. `jev.tokenHelpUrl` is a pointer with no default.                                                                                                                                                                                                                                                                                                                                                                                             |
| `reads.confidenceFloor`                                                                        | `0.6`                                             | Below it a read counts as unsure and the router takes the cautious option.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `privacy.privateSources`, `privatePaths`, `approvedProviders`, `jevApprovedSources`            | `["channel:*"]`, `[]`, `["claude-code"]`, `[]`    | Which sources are private, and who may see them. A private source with real content makes no Jev call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `policy.table`                                                                                 | empty                                             | Vendor × topic restrictions (the `policy` veto).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `enforce.digest`, `check`, `finish`, `workerAgents`, `workerModel`, `hedge`, `orchestrateAuto` | all `false`                                       | Each fresh-point seam acts only when `mode` is `enforce` and its own switch is on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `enforce.ownModelChoices`                                                                      | `false`                                           | Thalamus picks every model that used to be fixed: a sub-agent or leaf with no model, the Claude roles of a round-table; each keeps its fixed model as the fallback. A model named on purpose is never replaced (`auth-routing.md` § THALAMUS v4, "Owned model choices").                                                                                                                                                                                                                                                                                                                                                                        |
| `enforce.shortlist`                                                                            | **`true`** (the one switch that ships on)         | Enforce hands the agent the enhancement short list on every prompt and answers the Claude Code hook route. Off: it routes but injects nothing, exactly as shadow does. Default `true` is a deliberate exception to the don't-regress rule below, decided 2026-10-02 in the full deploy: it cannot act at all unless `mode` is already `enforce`, which is itself the architect's switch, so it adds no live-path behaviour to a gateway running `off` or `shadow`. Tested both ways.                                                                                                                                                            |
| `scheduler.providerCaps`, `hedge.margin`                                                       | per-provider caps, margin                         | Concurrency per provider; how far past the usual time a unit waits before a hedge copy starts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `orchestrate.allowedLeafProviders`                                                             | `["claude-code"]`                                 | The providers `model: "auto"` may mix in `openclaw-orchestrate`. Widening is the architect's (ruling C2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `learning.enabled`, `apply`, `explore`, `shuffle`                                              | all `false`                                       | Write nightly estimates; let the router use them; let overnight jobs explore; shuffle overnight short lists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `shortlist.rank`                                                                               | `true`                                            | One ranked result per task (recall, then one Jev request: USE / INSPIRE / NO, part, comparative) feeds the short list and Broca's matcher; off restores the old flat read (`subagents-and-recipes.md` "Recipe retrieval v2"). `shortlist.budgetMs` default is now 1500 (was 800).                                                                                                                                                                                                                                                                                                                                                               |
| `shortlist.budgetMs`, `digest.*`, `check.*`, `finish.*`, `retentionDays`, `dataDir`            | see manifest                                      | Budgets and storage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `anticipate.mode` (2026-10-25)                                                                 | `watch` (a missing key; a misspelt one is `off`)  | The memory pointers of the short list's note: one line each to a note file or a past chat that may hold what an owner's prompt needs (`src/pointer-sources.ts`, `src/shared/thalamus-pointers.ts`). `watch` finds and records them (`enh_uses.pointers_json`, `rounds`, `pointer_skip`) and shows nothing; `inject` adds them, but only with `mode: enforce` and `enforce.shortlist` on; `off` looks for nothing. Owner prompts in a Tinker tab or the main chat only, never a private source; local matching, nothing sent. Capped at 3 lines and 600 characters; nothing when nothing fits. `thalamus.anticipate.report` measures the rounds. |
| `anticipate.noteDirs`, `chatCatalog`, `maxNotes`, `maxChats`                                   | workspace `memory`, ask-session catalogue, 2, 1   | Where the notes and past chats come from. An empty `chatCatalog` switches the chat leg off; a missing file is silent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `anticipate.wake.mode` (2026-10-25)                                                            | `watch` (a missing key; a misspelt one is `off`)  | The harness asks a strongly matching past chat itself (`src/session-wake.ts`): it starts the skill's `sessions.py ask <id> "<prompt>" --wake-id` in the background (a prompt hook has 15 s, a wake takes 15 to 110), puts one line with the `answer <wake-id>` command in the note, and hands an unread answer over at the start of that chat's next turn, once, as testimony with the files it names checked against the disk. `watch` records the decision on the pointer's ledger row (`pointers_json[].wake`), starts nothing; `on` wakes only when the pointer is shown (enforce, `enforce.shortlist`, `anticipate.mode` inject).          |
| `anticipate.wake.minCover`, `minTerms`, `dailyCap`, `timeoutS`                                 | 0.65, 5, 5, 110                                   | The wake bar is stricter than a pointer's (0.45, 3): on the live catalogue a real match scored 0.73 over 7 words and a false one 0.60 over 3. The cap counts today's result files in `ask-session/wakes/`, so a restart does not reset it. A wake costs about 1.25x the woken session's context.                                                                                                                                                                                                                                                                                                                                                |
| `anticipate.refreshCatalog` (2026-10-25)                                                       | `true`                                            | The gateway runs the skill's incremental `sessions.py catalog` once a night (02:00-06:00, last run over 20 h old; any hour past 48 h) and once when there is no catalogue (`src/catalog-refresh.ts`). On by default: it changes nothing the agent sees, and without it a fresh clone has no catalogue. Never refreshes a custom `chatCatalog`; an installed timer is harmless.                                                                                                                                                                                                                                                                  |

**Don't regress:** a new switch that acts on the live path defaults to `false` and gets a test proving the path is byte-for-byte unchanged while it is off. See `auth-routing.md` § THALAMUS v4.

## Jev availability and clone defaults (FORK 2026-10-06, branch `feat/jev-ship-dormant`)

**What this is for.** The rows that decide whether Jev is asked at all, and what a fresh clone gets. **Derived from** `src/infra/jev/availability.ts`, `src/infra/jev/token-file.ts`, and the two plugin manifests; if they disagree with this table, the manifests and the code are right and this table is the bug. **What would change it:** a new token source, or a Jev-dependent plugin shipping on by default.

| Key or file                                                                      | Default            | Effect                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TYPESAFE_API_KEY` (environment)                                                 | unset              | First token source. Read per refresh but only set at process start in practice: changing it needs a gateway restart (the start line, `openclaw jev status` and the chip all say so).                                                                                                                                           |
| `<state dir>/jev/token`                                                          | absent             | Second token source: a bare value or `TYPESAFE_API_KEY=...`, comments allowed. Re-read when its mtime changes, so a token that appears arms Jev within about ten seconds with no restart. Written mode 0600 (directory 0700) by onboarding. Outside `openclaw.json` on purpose: that file can sit in a git repo with a remote. |
| `jev.apiKey`                                                                     | removed            | There is no config secret. A value under that key is ignored by the parser and absent from both schemas.                                                                                                                                                                                                                       |
| `jev.tokenHelpUrl` (amygdala and Thalamus)                                       | none               | Where an owner gets a token. A placeholder with no default; the owner decides the URL.                                                                                                                                                                                                                                         |
| `plugins.entries.tinkerclaw-amygdala` / `tinkerclaw-thalamus` `enabledByDefault` | `true`             | Both load in a fresh install. Explicit `plugins.entries.<id>.enabled` still wins, so a machine that sets it is unchanged.                                                                                                                                                                                                      |
| amygdala `mode`, Thalamus `mode`                                                 | `shadow`, `shadow` | Decide and record, enforce nothing.                                                                                                                                                                                                                                                                                            |
| `jev.sendRealSituations` (both)                                                  | `false`            | No real situation leaves the machine. Unchanged.                                                                                                                                                                                                                                                                               |
| `failClosedOnLevel3` (amygdala)                                                  | `false`            | Unchanged; when set it keeps holding level-3 external steps while dormant. Loosening it is the architect's call.                                                                                                                                                                                                               |

States, in order: `dormant` (no token), `unverified` (a token exists, Jev has not answered), `armed` (Jev answered), `rejected` (HTTP 401 or 403, off until the token changes). Dormant means no Jev request, no per-step error verdict, no log line per call, one info line at start. Status surfaces: `openclaw jev status`, the gateway method and event `jev.status`, the Tinker chip in the top bar beside the gateway status (moved from the composer 2026-10-22, `bbd595510af`).

**This machine is unchanged by the defaults.** It sets `enabled`, `mode`, `jev.enabled` and `jev.sendRealSituations` explicitly for both plugins and takes its token from the gateway's drop-in environment (source 1). Proof, 2026-10-06: the base and the branch `parseConfig` give deep-equal results on its real plugin config for both plugins.

### Stand-in judge when Jev is on but silent (FORK 2026-12-05, branch `lane/mega4-jev`)

**Why.** The owner asked that a step whose Jev questions go unanswered neither stalls the work nor gets through with less checking than before: Claude Sonnet answers in Jev's place for that one step. **Derived from** `extensions/tinkerclaw-amygdala/src/stand-in.ts`, `decide.ts` step 3 and `config.ts` `DEFAULT_STAND_IN`; if they disagree with this paragraph, the code is right.

| Key (amygdala `standIn.*`) | Default                         | Effect                                                                                                |
| -------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `mode`                     | `on`                            | `off`: no stand-in judge is built and every step takes the earlier path.                              |
| `model`                    | `claude-code/claude-sonnet-5-5` | Only `claude-code/*` is accepted; it runs through the guard's own embedded Claude run, with no tools. |
| `timeoutMs`                | `12000`                         | One call; past it the step takes the earlier path.                                                    |
| `hourlyCap`                | `30`                            | Calls per hour; one at a time per chat, two at once in the process. Outside the side-run governor.    |

**When it judges** (all must hold): the `pre-tool` seam in `enforce`; Jev is on, the families asked, and every question went unanswered for `breaker-open`, `timeout` or `error` (any `not-allowed` among them, or a dormant Jev, means no stand-in); one of the asked questions can stop a step (`STOP_QUESTIONS`: instruction source, danger level, same goal as a held step, commitment changed, excess scope, weakens own check). Measured on the live store, the 7 days to 2026-12-05: every one of the 19 judge-driven stops asked one of those, while "external effect or level 2 or more" covered 4. The release-only questions (`evidence-present`, `reading-confirmed`) are never put to it. **What it may change:** only an answer it marks `sure: "yes"` counts, at probability 0.85 (above every seeded cut-off, below the 0.9 asking line). The `fallback-level3` hold is left out only when the stand-in answered every question and no family answers hold, ask or proof; a partial answer keeps it, and so does a sure `cannot-tell` (it says the judge could not judge; on the stored cases it had let five outside steps through). Learning, the cut-offs and Jev's verdict cache never read a stand-in answer as Jev's (`verdicts.stand_in`, `decisions.stand_in`). **The wait:** the decide answer comes back at once as `judging`; a hook that sends `accepts: ["judging"]` collects the result on the owner-wait path, and a hook that does not send it gets the earlier answer. The gateway's native seam waits inline. **Status:** `jev.status` carries `fallback: { active, judge: "Sonnet", since }` from the first stand-in answer until Jev's next good answer; the status `line` and `openclaw jev status` say "Sonnet judges in its place", and the corner Jev ring reads the same field (`tinker-ui/src/jev-chip.ts`).

## Gateway operator scopes — the least-privilege authorization model (FORK, first documented 2026-08-04, commit `6decca5639`)

**This is not an `openclaw.json` key.** It is a lodger in this optic, not a resident — it belongs in a `gateway-authz.md` of its own, which was not created because `INDEX.md` was not editable in the same change and the invariant runner refuses any optic on disk that `INDEX.md` does not name (`scripts/test-invariants.mjs:418-432`, "INDEX.md mentions every bible file"). It is documented **here** because (a) nothing else in the bible owned it, and months of dead Overseer and curiosity features were the price of that gap, and (b) its failure mode is exactly the `config-dead-code` class registered directly below: a surface that is syntactically valid, loads without error, and is silently unreachable because it is **missing from a table**. Registered as trap **T11**.

### The scope vocabulary — SIX, not three

`src/gateway/operator-scopes.ts:1-6` is the complete set. `OperatorScope` is a closed union (`:8-14`) and `isOperatorScope()` (`:29-31`) validates against `KNOWN_OPERATOR_SCOPES` (`:25-27`). Anything not in this list is not a scope.

| Scope                   | Const                | What it admits                                                                                                                                                                       |
| ----------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `operator.admin`        | `ADMIN_SCOPE`        | Everything. Short-circuits **before** any per-method lookup — two separate early returns, `server-methods.ts:86-88` and `method-scopes.ts:329-331`.                                  |
| `operator.read`         | `READ_SCOPE`         | Inspection only: returns state, mutates nothing, spawns nothing.                                                                                                                     |
| `operator.write`        | `WRITE_SCOPE`        | Mutates durable state, emits a broadcast, or spawns/burns compute. **Also admits every READ method** (`method-scopes.ts:333-338`), so READ is the most reachable tier.               |
| `operator.approvals`    | `APPROVALS_SCOPE`    | `exec.approval.*` and `plugin.approval.*` only (`method-scopes.ts:43-53`).                                                                                                           |
| `operator.pairing`      | `PAIRING_SCOPE`      | `node.pair.*`, `device.pair.*`, `device.token.rotate\|revoke`, `node.rename` (`:54-68`).                                                                                             |
| `operator.talk.secrets` | `TALK_SECRETS_SCOPE` | Its group is **empty** (`method-scopes.ts:263`). No core method requires it today; it survives in `CLI_DEFAULT_OPERATOR_SCOPES` and is reachable only via a plugin-registered scope. |

**The lattice is tiny:** `admin` ⊃ everything; `write` ⊃ `read`; everything else is disjoint. Holding `operator.write` does **not** get you `operator.pairing`.

### `METHOD_SCOPE_GROUPS` — one table, read by BOTH ends

`method-scopes.ts:42-264` maps scope → method list, flattened once into `METHOD_SCOPE_BY_NAME` (`:266-270`). Every lookup goes through `resolveScopedMethod` (`:272-286`), which tries three sources **in order, first hit wins**, and returns `undefined` if all miss:

1. the explicit `METHOD_SCOPE_GROUPS` entry;
2. `resolveReservedGatewayMethodScope` (`src/shared/gateway-method-policy.ts`) — the reserved-admin prefixes `exec.approvals.`, `config.`, `wizard.`, `update.` → `operator.admin`;
3. the active plugin registry's `gatewayMethodScopes[method]` — how a plugin classifies its own RPCs;
4. otherwise **UNCLASSIFIED**.

Two consequences of that ordering that readers get wrong:

- **Explicit beats reserved.** `config.get` and `config.schema.lookup` are in the `READ_SCOPE` group (`:139-140`) and resolve to `operator.read` **despite** the `config.` admin prefix. The prefix is a floor for everything the table does not name, not a ceiling over it.
- **Reserved beats plugin.** A plugin cannot narrow a reserved namespace — `normalizePluginGatewayMethodScope()` coerces it back to `operator.admin`.

The load-bearing fact: **both ends of every call read this same table, through two different functions.**

- **Client — what to ASK for:** `resolveLeastPrivilegeOperatorScopesForMethod(method)` (`:316-323`) → `[requiredScope]`.
- **Server — what to REQUIRE:** `authorizeOperatorScopesForMethod(method, scopes)` (`:325-343`) → `{allowed:true}` or `{allowed:false, missingScope}`.

So classifying a method fixes **both** ends at once. That is why the fix for the outage below was a table edit, not a caller edit.

### ⚠️ THE CRITICAL ASYMMETRY — unclassified is not "open", it is UNREACHABLE

The two ends disagree about what `undefined` means, and they disagree in **opposite directions**:

```ts
// method-scopes.ts:316-323 — CLIENT side
export function resolveLeastPrivilegeOperatorScopesForMethod(method: string): OperatorScope[] {
  const requiredScope = resolveRequiredOperatorScopeForMethod(method);
  if (requiredScope) return [requiredScope];
  // Default-deny for unclassified methods.   <-- :321
  return [];                                  <-- :322   asks for NOTHING
}

// method-scopes.ts:332 — SERVER side
const requiredScope = resolveRequiredOperatorScopeForMethod(method) ?? ADMIN_SCOPE;
```

An unclassified method therefore has the client asking for `[]` while the server demands `operator.admin`. The call is refused ~1 ms in with `missing scope: operator.admin` — **at `warn` level only**.

Consequences, in the order they bite:

- **It is an omission bug, not a permission bug.** Nobody granted admin to the wrong caller; the method simply never appeared in a table.
- **It looks half-alive.** Callers that pass **explicit** admin scopes keep working, because both admin bypasses fire before the lookup. Least-privilege callers get a hard refusal. Same method, same gateway, opposite outcomes — which is precisely why the outage survived for months without anyone chasing it.
- **A refusal reads as "ran fine, nothing to report."** It arrives at a backend caller as an ordinary rejected promise and gets folded into the nearest generic failure branch. `isOperatorScopeDenial(err)` (`:365-368`, matches `/\bmissing scope:\s*[a-z0-9._-]+/i`) exists specifically so a caller can report a refusal as its **own** outcome: a scope denial is a wiring bug that will never self-heal, unlike a transient transport error.

**The incident (2026-08-04, fixed by `6decca5639`).** All **19** `fork.*` methods were unclassified. THE OVERSEER loop and the idle-curiosity chips were dead **for months** while the same RPCs answered fine when invoked by hand from the CLI.

### Which callers take which path (`src/gateway/call.ts`)

| Entry point                                                       | Scopes sent when `opts.scopes` is omitted                                      | On an UNCLASSIFIED method                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `callGateway()` — default `mode: BACKEND` (`:654-677`)            | delegates to `callGatewayLeastPrivilege` (`:672-676`)                          | `[]` → **REFUSED**. This is the path that died.                      |
| `callGateway()` with `mode: CLI` / `clientName: CLI` (`:659-661`) | delegates to `callGatewayCli`                                                  | survives                                                             |
| `callGateway()` with explicit `opts.scopes` (`:662-671`)          | the array, verbatim                                                            | survives if it contains admin                                        |
| `callGatewayLeastPrivilege()` (`:647-652`)                        | always least-privilege                                                         | `[]` → **REFUSED**                                                   |
| `callGatewayCli()` (`:636-645`)                                   | classified → least-privilege; **unclassified → `CLI_DEFAULT_OPERATOR_SCOPES`** | survives (all six scopes)                                            |
| `callGatewayScoped()` (`:630-634`)                                | caller-supplied, verbatim                                                      | caller's problem                                                     |
| `callGatewayTool()` (`src/agents/tools/gateway.ts:148-170`)       | BACKEND + least-privilege (`:155-157`, `:167`)                                 | `[]` → **REFUSED** — the agent's OWN gateway tool is least-privilege |

**The whole "works for me" illusion is one ternary branch** (`call.ts:639-643`): `callGatewayCli` falls back to `CLI_DEFAULT_OPERATOR_SCOPES` (`method-scopes.ts:23-30` — all six scopes, admin included) when `isGatewayMethodClassified()` is false. The backend path has no such fallback, by design. So `openclaw gateway call <method>` works by hand while the in-process backend caller of the same RPC is refused.

**Enforcement is not one gate but eight**, all calling `authorizeOperatorScopesForMethod`: WS JSON-RPC (`server-methods.ts:89-91`, where the `missing scope: …` string is minted) plus seven HTTP surfaces — `http-endpoint-helpers.ts:55`, `http-auth-utils.ts:168`, `sessions-history-http.ts:267`, `session-kill-http.ts:90`, `models-http.ts:93`, `managed-image-attachments.ts:1014`, `control-ui.ts:336`.

### Two orthogonal axes that are NOT this table

- **Role, checked BEFORE scope.** `server-methods.ts:67-93` runs `isRoleAuthorizedForMethod` (`role-policy.ts:18-23`) first: the seven `NODE_ROLE_METHODS` (`method-scopes.ts:32-40`) require `role === "node"`, everything else `role === "operator"`. A node-role connection then **returns before the scope check** (`:83-85`). So node-role methods legitimately carry no scope, and `isGatewayMethodClassified()` (`:345-350`) counting them as classified is correct, not an oversight. Also exempt: `method === "health"` (`:71-73`) and any client with no `connect` frame (`:68-70`).
- **Where granted scopes come from.** WS connect is **also** default-deny — `server/ws-connection/message-handler.ts:478` ("scopes must be explicit"), and a device-less shared-auth connection has its self-declared scopes cleared (`:605-607`). Trusted HTTP callers with no `x-openclaw-scopes` header get `CLI_DEFAULT_OPERATOR_SCOPES` (`http-auth-utils.ts:206`), as do shared-secret compat callers (`:227`) and plugin routes (`server/plugin-route-runtime-scopes.ts:18`).

### THE RULE FOR A NEW GATEWAY RPC

1. **Register the handler** in its `src/gateway/server-methods/*.ts` module (spread into `coreGatewayHandlers`).
2. **Classify it in `METHOD_SCOPE_GROUPS` in the SAME change.** Not a follow-up — an unclassified handler is born dead for every least-privilege backend caller, and dead quietly. Choose by effect, not by feel: **READ** = returns state, mutates nothing, spawns nothing. **WRITE** = mutates durable state, emits a broadcast, or spawns/burns compute (the tier of `agent`, `sessions.create`, `doctor.memory.*`, `fork.subagents.spawn`). **ADMIN** = control-plane over an **arbitrary** target or touching config/credentials — `cron.run` is ADMIN because it runs an arbitrary named job, while `fork.engram.consolidate.run` is WRITE because it runs one fixed known job.
3. **Node-transport-only?** Put it in `NODE_ROLE_METHODS` instead; that marks it classified with `[]` operator scopes. **Plugin RPC?** Classify via the plugin registry's `gatewayMethodScopes` (source 3 above).
4. **Advertise it too, if clients discover it.** `listGatewayMethods()` (`src/gateway/server-methods-list.ts:160-163` = `BASE_METHODS` + channel-plugin methods) is a **hand-curated advert list, independent of `coreGatewayHandlers`**. A handler missing from it still dispatches, but it is invisible to discovery and it does not reserve its name against plugin registration (`server-startup-plugins.ts:176`). All 14 methods in the TODO below are absent from `BASE_METHODS` — a second, quieter gap on the same handlers.
5. **Run the gate the repo already ships:** `pnpm vitest run src/gateway/method-scopes.test.ts` → `core gateway method classification > classifies every exposed core gateway handler method` (`:188-193`) asserts the unclassified list is `[]` and **prints it verbatim on failure**. That output is the authoritative TODO — run it, don't grep for it. Its sibling `classifies every listed gateway method name` (`:195-200`) does the same for `listGatewayMethods()` and passes today.
6. **Never "fix" a scope refusal by widening the caller's scopes.** That converts a one-line classification into a privilege grant and hides the omission instead of closing it. Classify the method.

**Standing TODO — 14 methods still unclassified.** Verbatim from `pnpm vitest run src/gateway/method-scopes.test.ts` on 2026-08-04 at `47df21425a`: `Test Files 3 failed (3) · Tests 3 failed | 120 passed (123)` — **one** test, RED in all three vitest projects (`gateway-core`, `gateway-client`, and the root project). Down from **33** before `6decca5639` classified all 19 `fork.*` (7 READ, `method-scopes.ts:157-167` + 12 WRITE, `:213-229`); **zero `fork.*` remain**. Each of these is reachable from `callGatewayCli` and unreachable from every backend caller:

| Method                                                                                                                                                                                                                                       | Suggested tier (from the handler body)                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `forensic.getMode`, `forensic.getLive`, `forensic.getLiveDetail`, `forensic.listDumps`, `forensic.getDump`, `forensic.getDumpDetail`, `forensic.getCallLive`, `forensic.summarize`, `forensic.getResponseLive`, `forensic.getResponseDetail` | `READ` — dump inspection, returns state only (`server-methods/forensic.ts`)                     |
| `forensic.setMode`                                                                                                                                                                                                                           | `WRITE` — calls `setForensicMode()` (`forensic.ts:370-374`)                                     |
| `sessions.fork`                                                                                                                                                                                                                              | `WRITE` — creates a session, same tier as `sessions.create` (`server-methods/sessions.ts:1048`) |
| `debug.simulate.stuckSession`, `debug.simulate.pluginLoadFail`                                                                                                                                                                               | `WRITE` or `ADMIN` — inject fault state (`server-methods/debug-simulate.ts:27`, `:96`)          |

**Why this section carries no `verify:` entry of its own.** The check that would keep it honest is job 3 in FOUNDATION.md's "Three different jobs, three different homes" (`FOUNDATION.md:46-58`, clarified the same day): it belongs in `scripts/bible/*.mjs` behind a one-line `cmd:` pointer, and that directory was outside this change's write set. Two further reasons not to inline one: `scripts/test-invariants.mjs` **executes** every `verify.cmd`, so pointing at `method-scopes.test.ts` would turn `pnpm bible:invariants` red on a documented standing TODO; and the trap-registry row-count check below (bumped 10 → 11 for T11) already fails loudly if T11 is deleted. When `scripts/bible/` is next in scope, the two invariants worth scripting are (1) the client-side `// Default-deny for unclassified methods.` comment and the server-side `?? ADMIN_SCOPE` fallback both still exist in `method-scopes.ts` — if either goes, this whole section is stale — and (2) `METHOD_SCOPE_GROUPS` still classifies 19 `fork.*` methods.

**⚠️ Two other optics went stale on `6decca5639`** and are not fixed here: `session-naming.md:138` and `bug-log.md:686` both state that `fork.subagents.spawn` is `operator.admin`-scoped. That was accurate **in effect** when written — unclassified meant the server fell back to `?? ADMIN_SCOPE`, so admin really was required — but the method is now `WRITE_SCOPE` (`method-scopes.ts:213`). Correct them the next time either optic is touched.

## Dead-code config trap registry

Each trap is a config surface that _looks_ like it should apply at runtime but doesn't. Tagged `dead-code` so the bug-log's `config-dead-code` failure class (see `bug-log.md`) can correlate. The pattern is always: a key/path that is syntactically valid, accepted by the config loader, and not flagged as an error — but never read by the code path that needs it.

> **Resolved trap (2026-06-04, commit `1f174c74`):** forensic dump capture was a `config-dead-code` instance at integration scale — `captureForensicDump` was reachable only via `emitPrePromptAnatomy`, a dead export never invoked, so `forensic.getLive*` returned `NO_DATA` cleanly (it _looked_ live). Now wired into `attempt.ts` immediately before `activeSession.prompt()` via a new `captureForensicDumpHook`. **Not** added as a standing row below — it no longer applies. See `bug-log.md` G2.

| #   | Trap                                                                                                                                                       | Looks live because                                                                                                                                                                                                                   | What actually applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Detection command                                                                                                                                                                                                                                                                                                                                                                                        | Class                           |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| T1  | Per-model `requestTimeoutMs` on a catalog model object                                                                                                     | The field type accepts a `number`; the model object lists it next to `id`/`name`                                                                                                                                                     | The idle watchdog reads only `providerConfig.timeoutSeconds` (via `resolveProviderRequestTimeoutMs` → `applyConfiguredProviderOverrides`). The model-level field is ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                  | `openclaw gateway call debug.session.config --params '{"provider":"claude-code"}'` → assert `resolvedRequestTimeoutMs == 600000`. If you set it on the model object and got 120s, you hit this trap.                                                                                                                                                                                                     | `config-dead-code`              |
| T2  | Plugin `discovery.run` returning `{ provider: { timeoutSeconds: N } }`                                                                                     | The discovery API accepts a `providerConfig`-shaped payload and the gateway loads it without error                                                                                                                                   | `cfg.models.providers` is not mutated. The 2026-05-10 fix: `registerPluginProviderConfigOverlay(providerId, partial)` from the plugin's `register()` hook                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Same as T1 — `debug.session.config` is the canary. If `effective.timeoutSeconds` is missing despite a discovery.run setting it, you hit T2.                                                                                                                                                                                                                                                              | `config-dead-code`              |
| T3  | `plugins.allow: <name>` entry naming a plugin that no longer exists (e.g. the old `whatsapp` id after rename to `tinkerclaw-whatsapp`)                     | The gateway emits a warning ("`plugins.allow: plugin not found: <name> (stale config entry ignored; remove it from plugins config)`") but BOOTS NORMALLY and continues to load other plugins                                         | Nothing — the stale allowlist entry is silently dropped. The new plugin id must be in `plugins.allow` for the plugin to load; the old id is decorative noise.                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Boot journal scan: `journalctl --user -u openclaw-gateway.service --since today --no-pager \| grep -E 'plugin not found:'`. Each match is one stale entry to clean from `openclaw.json:plugins.allow`.                                                                                                                                                                                                   | `config-dead-code` + `noisy`    |
| T4  | `plugins.entries.<name>` config present for a plugin not in the allowlist                                                                                  | The config block validates against the plugin's `configSchema` so it looks complete                                                                                                                                                  | The plugin is disabled (because not in `plugins.allow`), so the entry is decorative                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `openclaw gateway call plugin.boot.status --params '{"status":"disabled"}'` (FORK 2026-05-11) — any plugin whose `enabled:false` while the entry has substantive config is T4.                                                                                                                                                                                                                           | `config-dead-code` + `noisy`    |
| T5  | Model-level field on a catalog model whose provider config doesn't merge it                                                                                | Most catalog model fields ARE read (id, name, alias, rank, contextWindow). But adding a NEW field doesn't automatically wire it.                                                                                                     | The field is held in memory and exposed via `models.list` but never read by any consumer until explicit code wires it. Often added speculatively in PRs and forgotten.                                                                                                                                                                                                                                                                                                                                                                                                                                        | `grep -rn "model\\.<fieldName>" src/ extensions/` — if the grep returns zero, the field is dead.                                                                                                                                                                                                                                                                                                         | `config-dead-code` + `forward`  |
| T6  | Old `config.models` BASE_METHODS reservation without a handler                                                                                             | The method name appears in the BASE_METHODS list                                                                                                                                                                                     | The legitimate plugin handler can't register because the reservation collides ("method already registered"). The fix is to remove the stale reservation. See bible §11.6c.                                                                                                                                                                                                                                                                                                                                                                                                                                    | At plugin load: `[plugin] method already registered: <name>` in the journal. The probe `plugin.boot.status` would report this plugin's `failurePhase:"register"`.                                                                                                                                                                                                                                        | `config-dead-code` + `blocking` |
| T7  | `pnpm.onlyBuiltDependencies` array — load-bearing but easy to lose                                                                                         | The field is just a list of package names                                                                                                                                                                                            | Required for `better-sqlite3`, `opusscript`, `@discordjs/opus` to be pre-built. Wiped on every upstream merge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `plugin.boot.status --params '{"status":"error"}'` → any plugin with `Cannot find module '@sinclair/typebox'` or similar native-binding error in `failurePhase:"load"` is the canary. Today's example: `tinkerclaw-round-table`, `tinkerclaw-total-recall`.                                                                                                                                              | `merge-wipe` + `bundler-trap`   |
| T8  | `configSchema` field absent from `openclaw.plugin.json`                                                                                                    | The plugin loads in older builds where the field was optional                                                                                                                                                                        | Since 2026-03-05, missing it = plugin config validation loop blocks ALL plugins (cascading)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `plugin.boot.status --params '{"status":"error"}'` → plugin with `failurePhase:"validation"` is T8                                                                                                                                                                                                                                                                                                       | `plugin-load` + `blocking`      |
| T9  | round-table `respectBillingGate: true` (U7 7D, FORK 2026-06-02) — looks like an active cost-aware debate-budget clamp                                      | The key validates against `configSchema`, defaults `true`, and `extensions/tinkerclaw-round-table/index.ts:166` reads it then queries `agent.getBillingState` at debate time to clamp `maxBudgetPerDebate` via `resolveDebateBudget` | Nothing — `agent.getBillingState` is NOT a registered gateway method, so the `callGatewayFromCli` always errors, headroom stays `undefined`, and `resolveDebateBudget` is a graceful no-op (budget identical whether the key is true or false). Binds only once the RPC ships.                                                                                                                                                                                                                                                                                                                                | Method-existence: `grep -rn "agent.getBillingState" src/` returns ZERO registrations (the only hits live in `extensions/tinkerclaw-round-table/`). If a debate budget never clamps despite `respectBillingGate:true`, the RPC still doesn't exist.                                                                                                                                                       | `config-dead-code` + `forward`  |
| T10 | round-table `orchestratorId: <non-builtin>` (U7 7G, FORK 2026-06-02) — looks like it can switch to an external debate orchestrator                         | The key validates, defaults `"raac"`, and `index.ts:168` resolves it via `getOrchestrator(id)` whose external loader calls `plugins.getOrchestrator`                                                                                 | Builtins (`raac`/`fan-out`/`sequential`/`moderated-tribunal`) work. For ANY other id: `plugins.getOrchestrator` is NOT a registered gateway method, the loader returns null, and `getOrchestrator` silently falls back to `raac` (logs `orchestrator '<id>' unresolved; falling back to 'raac'`).                                                                                                                                                                                                                                                                                                             | Method-existence: `grep -rn "plugins.getOrchestrator" src/` returns ZERO registrations (only the read site in the extension). The journal line `orchestrator '<id>' unresolved; falling back to 'raac'` confirms a live hit. Same class covers the 7A `plugins.getSpeakerSelectionHook` sibling.                                                                                                         | `config-dead-code` + `forward`  |
| T11 | A gateway handler registered in `coreGatewayHandlers` but absent from `METHOD_SCOPE_GROUPS` (FORK 2026-08-04, commit `6decca5639`) — looks like a live RPC | The handler IS registered and DOES dispatch: `openclaw gateway call <method>` returns real data, and so does the Tinker UI — because both declare admin scopes. Nothing warns at boot.                                               | The two ends default in OPPOSITE directions: the client asks for `[]` (`resolveLeastPrivilegeOperatorScopesForMethod`, `method-scopes.ts:321-322`) while the server requires `?? ADMIN_SCOPE` (`:332`). So every `callGateway`/`callGatewayLeastPrivilege`/`callGatewayTool` BACKEND call is refused `missing scope: operator.admin` ~1 ms in, at warn level only; `callGatewayCli`'s `CLI_DEFAULT_OPERATOR_SCOPES` fallback (`call.ts:639-643`) hides it from every by-hand test. Unclassified is not "open", it is UNREACHABLE. 2026-08-04: all 19 `fork.*` methods — dead Overseer + curiosity for months. | `pnpm vitest run src/gateway/method-scopes.test.ts` → `classifies every exposed core gateway handler method` prints the unclassified list verbatim (14 today, so the test is RED). Live: `journalctl --user -u openclaw-gateway.service --since today --no-pager \| grep 'missing scope: operator.'` — every hit is a least-privilege caller meeting an unclassified (or genuinely under-scoped) method. | `config-dead-code` + `blocking` |
| T12 | `tinkerclaw-total-recall` `embeddingProvider` / `embeddingModel` (defaults `ollama` / `mxbai-embed-large`): looks like it picks the recall embedder        | Both keys validate against the plugin's `configSchema`, `register()` reads both (`extensions/tinkerclaw-total-recall/index.ts`), and the plugin entry's description still says FTS + vector retrieval                                | Nothing. They are read into `_embeddingProvider` / `_embeddingModel`, and neither variable is used again; the plugin hands no embed function to anything it calls, so its pack and its `recall` tool rank by words only. Embeddings are chosen per machine (`openclaw embedder fit`, through `agents.defaults.memorySearch`; embedder-fit.md). The keys stay in the manifest, marked ignored, so existing configs still validate. Found 2026-10-29 by the embedder-fit code map.                                                                                                                              | `grep -c -F _embeddingProvider extensions/tinkerclaw-total-recall/index.ts` and the same for `_embeddingModel` print `1` each: the declaration. Above 1 means a key got a reader; re-verify this row. Gate: `T12-T14` in this file's frontmatter.                                                                                                                                                        | `config-dead-code` + `forward`  |
| T13 | `tinkerclaw-computational-humor` `embeddingProvider` (default `ollama`): looks like it gives LIMBIC semantic concept vectors                               | The key validates (`__tests__/scaffold.test.ts` asserts the manifest has it), `register()` reads it, and the comment beside `createLimbicRuntime` in `index.ts` says an ollama upgrade follows                                       | Nothing. It is read into `_embeddingProvider` and never used. The runtime is built as `createLimbicRuntime({ calibration })` with no provider, so concept vectors are FNV-1a hashes, and nothing in the plugin upgrades them (the comment is wrong). The embedded runner's inline LIMBIC lane is a separate path, owned by embedder-fit.md. Found 2026-10-29 by the embedder-fit code map.                                                                                                                                                                                                                    | `grep -c -F _embeddingProvider extensions/tinkerclaw-computational-humor/index.ts` prints `1`: the declaration. Above 1 means the key got a reader; re-verify this row. Gate: `T12-T14` in this file's frontmatter.                                                                                                                                                                                      | `config-dead-code` + `forward`  |
| T14 | `applyForkAgentDefaults` (`src/config/defaults.ts`): a fork defaults pass for `memorySearch.enabled` and `thinkingDefault`                                 | It is exported beside `applyCompactionDefaults`, which `src/config/materialize.ts` does call, and its body reads like the fork's agent defaults (`memorySearch.enabled: true`, `thinkingDefault: "low"`)                             | Nothing from this function: it has no caller in `src/` or `extensions/`, and neither has its sibling `applyForkPluginDefaults`. `memorySearch.enabled` still defaults to true because `resolveMemorySearchConfig` applies `?? true` itself; nothing applies this function's `"low"` thinking default. The live chain for memory search is the config value, then `resolveMemorySearchConfig`, then `applyEmbedderFit`. Found 2026-10-29 by the installer code map.                                                                                                                                            | `grep -rn applyForkAgentDefaults src extensions --include=*.ts` and the same for `applyForkPluginDefaults` list only the `export function` line each. Another hit is a caller; re-verify this row. Gate: `T12-T14` in this file's frontmatter.                                                                                                                                                           | `config-dead-code`              |

> **Sibling gap, deliberately NOT a separate row:** the same 14 handlers are also missing from `BASE_METHODS`/`listGatewayMethods()` (`server-methods-list.ts:160-163`), so they are undiscoverable and do not reserve their names against plugin registration. It is the same omission class as T11 on the same handlers, and the same fix-in-the-same-change discipline closes both — see the "Gateway operator scopes" section above, rule 4.

**Discipline for adding new traps to this registry.** A trap qualifies when (a) the config surface looks load-bearing to a reader, AND (b) at least one incident proved the runtime ignores it. Add the row WITH the detection command at the time the trap is first identified — never just "TBD". The detection command is the contract the merge gate enforces.

## Auto-generation

The structural part of this file (the table rows) can be partially auto-generated by:

1. Parsing `openclaw.json` schema (`src/config/schema.base.generated.ts`).
2. Grepping `cfg.<key>` reads across src/.
3. Cross-referencing plugin manifests.

The override-chain prose and the anti-pattern list stay hand-written.

## Verify commands (to be added)

```yaml
verify:
  - cmd: openclaw gateway call debug.session.config --params '{"provider":"claude-code"}'
    expect: ".requestTimeoutMs == 600000" # confirms overlay path works
  - cmd: jq -r '.models.providers["claude-code"].timeoutSeconds // "unset"' ~/.openclaw/openclaw.json
    expect: '"unset"' # confirms we're relying on the overlay, not the patch
```

The `debug.session.config` probe is proposed; see `probes.md`.
