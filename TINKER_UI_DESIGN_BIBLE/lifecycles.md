---
file: lifecycles.md
purpose: State machines for entities that have non-trivial lifecycles
audience: AI
last_verified: 2026-07-21
last_verified_commit: 06f8647fdc
single_owner: yes — state-transition facts live here, not in bible.md or flows.md
see_also: flows.md (sequence of calls), failures.md (transitions that don't fire), prompt-queue.md (§2 is the pending-prompt state machine L-PROMPT points at, since 2026-09-25), probes.md (`debug.session.state` proposed), config-shape.md (U7 7D/7G dead-code RPC traps), subagents-and-recipes.md (recipe selection/fitness scoring)
verify:
  - name: L1 — agent:main:main session entry exists and has a recognised status
    cmd: python3 -c 'import subprocess,json; r=subprocess.run(["openclaw","gateway","call","debug.session.state","--params",json.dumps({"sessionKey":"agent:main:main"})],capture_output=True,text=True,timeout=25); j=json.loads(r.stdout.split("Gateway call:")[-1].split("\n",1)[1] if "Gateway call:" in r.stdout else r.stdout); status = (j.get("entry") or {}).get("status"); assert status in {"idle","running","done","failed","aborted","timeout","interrupted",None}, f"unrecognised status {status!r}"'
  - name: L4 — restart-recovery code path still emits the known log message
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/src/agents/main-session-restart-recovery.ts")).read(); assert "marked interrupted main session failed" in t and "main-session-restart-recovery" in t, "restart-recovery log emission missing or renamed — refactor without a verify update is the regression class to catch"'
  - name: L4b — a restart drains to the model-call boundary, continues or reattaches without a prompt, and says so in the chat
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'registerRestartDrainParticipant("embedded"' src/agents/embedded-agent-runner/runs.ts && grep -qF 'drainForRestart(resolveRestartDrainBudgetMs())' src/gateway/server-close.ts && grep -qF 'plan: planResume(entry, sessionKey, transcriptPath)' src/agents/main-session-restart-recovery.ts && grep -qF 'method: "chat.restartNotice"' src/agents/main-session-restart-recovery.ts && grep -qF 'RESTART_NOTICE_CUSTOM_TYPE' src/gateway/session-utils.fs.ts && grep -qF 'participants.set("cc-bridge"' extensions/tinkerclaw-tinker-bridge/src/restart-reattach.ts && grep -qF 'void releaseRestartDrain();' src/gateway/server.impl.ts && grep -qF 'process.on("SIGTERM", () => singleton?.killAll({ keepFileWorkers: true }));' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'withoutRunLifecycleFields(store[sessionKey] ? withoutModelPickFields(next) : next),' src/agents/command/session-store.ts && grep -qF 'registerRestartDrainParticipant(PREPARING_PARTICIPANT_ID, preparingChatSends.participant);' src/gateway/server-methods/chat.ts && grep -qF 'restart drain (preparing): UNFINISHED key=' src/infra/restart-drain.ts && grep -qF 'if (memoryDeps.isRestartDrainActive()) {' src/auto-reply/reply/agent-runner-memory.ts && grep -qF 'resumesRunId' extensions/tinkerclaw-tinker-bridge/src/restart-reattach.ts && grep -qF 'noteResumedTurn(p);' tinker-ui/src/app.ts
  - name: L4b — the restart notice reports recovery as pending and never that a held turn runs (bug restart-notice-too-early, 2026-12-21)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'recovery pending at' src/gateway/restart-notice.ts && ! grep -qF 'reattached to the running turn' src/gateway/restart-notice.ts && grep -qF 'adoption is not a running worker' src/gateway/restart-notice.test.ts
  - name: L4b hot deploy — the page reloads itself only through reloadPage, which names the cause (first call wins); the ↻ poll reloads only the page that clicked; the disruption ledger, /api/page-load and the requester flag exist (2026-10-03; develop before it had 4 bare reload calls)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && test "$(grep -c 'location.reload();' tinker-ui/src/app.ts)" -eq 1 && grep -qF 'function reloadPage(' tinker-ui/src/app.ts && grep -qF 'if (reloadInFlight) {' tinker-ui/src/app.ts && grep -qF 'const mine = startedHere;' tinker-ui/src/app.ts && grep -qF '"/api/page-load"' tinker-ui/src/app.ts && grep -qF 'function recordDisruption(event, fields)' scripts/tinker-prod-ui.mjs && grep -qF 'pathname === "/api/page-load"' scripts/tinker-prod-ui.mjs && grep -qF -- '--requester) REQUESTER=' scripts/rebuild-and-restart.sh && grep -qF '.toast {' tinker-ui/src/styles/base.css
  - name: L4b start — addEnvBackedPiCredentials builds the env-key candidate map once and hands it to every resolveEnvApiKey (2026-10-06; once per provider held a start's event loop ~17 s)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'const resolved = resolveEnvApiKey(provider, env, candidateMap);' src/agents/pi-auth-discovery-core.ts && grep -qF 'for (const provider of Object.keys(candidateMap)) {' src/agents/pi-auth-discovery-core.ts && grep -qF 'candidateMap: Record<string, readonly string[]> = resolveProviderEnvApiKeyCandidates({ env }),' src/agents/model-auth-env.ts && test "$(grep -c 'resolveProviderEnvApiKeyCandidates({ env })' src/agents/model-auth-env.ts)" -eq 1
  - name: L4b freezer — the kernel's cgroup.freeze decides whether a unit is frozen; freeze and thaw fall back to writing it; a resumed turn nothing can thaw is killed at once (2026-10-18; systemd refused a thaw in silence and the turn waited out 600 s)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'export async function thawUnit(' extensions/tinkerclaw-tinker-bridge/src/worker-transport.ts && grep -qF 'export async function freezeUnit(' extensions/tinkerclaw-tinker-bridge/src/worker-transport.ts && grep -qF 'frozen: asked ?? (props.FreezerState' extensions/tinkerclaw-tinker-bridge/src/worker-transport.ts && grep -qF 'const ok = await thawUnit(this.unit, this.run);' extensions/tinkerclaw-tinker-bridge/src/worker-transport.ts && grep -qF 'this.kill("SIGKILL", "frozen worker could not be thawed");' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'await thawUnit(meta.unit, run)' extensions/tinkerclaw-tinker-bridge/src/restart-reattach.ts
  - name: L4b sub-agent turn — the adoption scan ends a sub-agent's frozen turn (thaw, SIGKILL fallback, stop, source=adoption-scan) and lists it for core, warns once about an adopted turn left 5 minutes, and the restored announces wait for the startup gate (2026-12-05, bug-log restart-frozen-subagent-turn)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && f=extensions/tinkerclaw-tinker-bridge/src/restart-reattach.ts && grep -qF 'const cutSubagent = meta.turn !== null && isSubagentSessionKey(meta.openclawSessionKey);' "$f" && grep -qF 'await run(["kill", "--signal=SIGKILL", unit])' "$f" && grep -qF 'source=adoption-scan' "$f" && grep -qF 'source=pending-turn-watch' "$f" && grep -qF '(reattachState().endedSubagentTurns ??= new Set()).add(meta.openclawSessionKey);' "$f" && grep -qF 'export function bridgeEndedSubagentTurn(' src/infra/bridge-reattach.ts && grep -qF 'bridgeEndedSubagentTurn(entry.childSessionKey)' src/agents/subagent-registry.ts && grep -qF 'export const RESTORED_ANNOUNCE_MAX_HOLD_MS' src/agents/subagent-registry.ts && grep -qF 'initSubagentRegistry({ holdRestoredAnnounces: !params.minimalTestGateway });' src/gateway/server-startup-plugins.ts && grep -qF 'releaseRestoredSubagentAnnounces("gateway-ready")' src/gateway/server-startup-post-attach.ts
  - name: L4b deploy build — the deploy worktree, which the full ↻ rebuild runs, installs and builds with the tsx disk cache off, as a prefix on those two commands and never exported script-wide (2026-10-29)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qE 'TSX_DISABLE_CACHE=1 ("\$\{BUILD_RUN\[@\]\}" )?pnpm install --frozen-lockfile' scripts/deploy-worktree.sh && grep -qE 'TSX_DISABLE_CACHE=1 ("\$\{BUILD_RUN\[@\]\}" )?pnpm build' scripts/deploy-worktree.sh && ! grep -qE '^[[:space:]]*export[[:space:]]+TSX_DISABLE_CACHE' scripts/deploy-worktree.sh && grep -qF 'scripts/deploy-worktree.sh" --sha "$SHA" --dry-run --keep-worktree' scripts/rebuild-and-restart.sh
  - name: L4b laptop build — the full ↻ rebuild builds on the owner's laptop first (bundle, arm64+x64 addons, copy back, the same gates plus a CPU-addon gate) and falls back to the local deploy worktree on any failure (2026-11-22)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'bash "$REPO/scripts/laptop-build.sh" --sha "$SHA"' scripts/rebuild-and-restart.sh && grep -qF 'cpu: [arm64, x64]' scripts/laptop-build.sh && grep -qF 'bundle create -q' scripts/laptop-build.sh && grep -qF 'exit 27' scripts/laptop-build.sh && grep -qF 'exit 28' scripts/laptop-build.sh
  - name: L4c — every prompt chat.send accepted is on disk until answered; a refusal or failure waits and is retried; the boot replays what is owed after recovery, through the transcript check (2026-12-11, bug-log restart-prompt-debt-in-memory)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'promptLedger.accept({' src/gateway/server-methods/chat.ts && grep -qF 'const ledgerRedispatch = takeLedgerRedispatch(clientRunId);' src/gateway/server-methods/chat.ts && grep -qF 'onPromptRefused: (refusal) => {' src/gateway/server-methods/chat.ts && grep -qF 'opts?.onPromptRefused?.({ reason: "no-capacity", pair })' src/auto-reply/reply/get-reply-run.ts && grep -qF 'export function isAnsweredInTranscript(' src/gateway/prompt-ledger-replay.ts && grep -qF 'await Promise.race([deps.recoveryEnded(), deps.sleep(LEDGER_REPLAY_RECOVERY_WAIT_MS)]);' src/gateway/prompt-ledger-replay.ts && grep -qF 'schedulePromptLedgerReplay();' src/gateway/server-startup-post-attach.ts && grep -qF '"promptLedger.status"' src/gateway/method-scopes.ts && test -f src/gateway/prompt-ledger.test.ts
  - name: L4c silent end — a turn that ended silent after its tools settles `silent`, not `answered`, and the ticket sweep and the wake say so (2026-12-24, bug-log silent-tail-settled-answered)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qE 'data: finalTextData\(\w+, silentTail\),' extensions/tinkerclaw-tinker-bridge/src/stream.ts && grep -qF 'watchSilentEnds(getPromptLedger);' src/gateway/prompt-ledger-replay.ts && grep -qF 'this.settle(k, silent ? "silent" : "answered");' src/gateway/prompt-ledger.ts && grep -qF 'this.silentOps.has(watch.op) ? "silent" : "answered"' src/gateway/prompt-ledger.ts && grep -qF '| ⚠ ended silent after ' extensions/tinkerclaw-megachat/cli/openclaw-ticket.mjs && grep -qF 'const tools = await silentAfterTools();' skills/conversation-loop/scripts/wake-on-finish.mjs
  - name: L4c bounds — a failed turn is retried only when a restart touched it and at most 6 times; a reset session owes nothing; a refusal is told once (review 2026-12-11)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'export const PROMPT_LEDGER_FAILED_RETRY_MAX = 6;' src/gateway/prompt-ledger.ts && grep -qF 'this.uptimeMs() < PROMPT_LEDGER_BOOT_WINDOW_MS' src/gateway/prompt-ledger.ts && grep -qF 'getPromptLedger().sessionEnded(sessionKeys, exceptRunIds);' src/gateway/session-reset-service.ts && grep -qF 'if (kept === "again") {' src/auto-reply/reply/get-reply-run.ts
  - name: L4b drain 12-11 — preparing settles a grace after the runners, no timer fails a held run, a drain no stop follows releases itself unless the gateway is closing (bug-log drain-waits-then-kills)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'OPENCLAW_RESTART_DRAIN_PREPARING_MS' src/infra/restart-drain.ts && grep -qF 'export function setRestartAwareTimeout(' src/infra/restart-drain.ts && grep -qF 'setRestartAwareTimeout(' src/agents/embedded-agent-runner/run/llm-idle-timeout.ts && grep -qF 'OPENCLAW_RESTART_DRAIN_HOLD_MAX_MS' src/gateway/server-methods/gateway-drain.ts && grep -qF 'if (isGatewayShuttingDown()) {' src/gateway/server-methods/gateway-drain.ts
  - name: L2 — tinker-bridge worker pool stays bounded (idle reap + LRU cap)
    cmd: python3 -c 'import os; t=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts")).read(); assert "idleTtlMs" in t and "maxWorkers" in t and "private sweep(" in t and "isBusy()" in t, "tinker-bridge SessionWorkerPool eviction removed — unbounded persistent-claude-proc leak regression class (people-profiles per-profile sessionKey, 53 procs/7+ days, 2026-05-16)"'
  - name: L2 — a turn the CLI starts on its own is kept and handed to a run, and live background tasks keep its worker busy (2026-10-01)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'private keepUnpromptedLine(' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'takeUnpromptedTurn(params: { id: string; signal?: AbortSignal })' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'this.bgTasks.size > 0 ||' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'parseUnpromptedWakeMarker(rawUserText, runId, (id) => holderOf(id) !== null)' extensions/tinkerclaw-tinker-bridge/src/stream.ts && grep -qF 'method: "chat.send"' extensions/tinkerclaw-tinker-bridge/src/unprompted-turn.ts
  - name: L4c Fractal turns — Fractal prompts are stored in the ledger, the replay re-sends them as themselves, and recovery never resumes a fractal session (2026-12-13)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && ! sed -n '/function promptLedgerExemption/,/^}$/p' src/gateway/prompt-ledger.ts | grep -qF 'fractal' && grep -qF 'noteFractal?: (row: {' src/gateway/prompt-ledger-replay.ts && grep -qF 'async function settleCutFractal(params: {' src/agents/main-session-restart-recovery.ts && test -f src/agents/main-session-restart-recovery.fractal.test.ts
  - name: L2 retirement — one-shot keys go after 60 s idle, a 30 s timer sweeps, memory pressure takes at most 2 idle workers per sweep, the cap scales with RAM, and worker units run with OOMScoreAdjust=500 (2026-10-19, the JarvisPi OOM kill); since 2026-10-29 the one-shot rule is isOneShotWorker in worker-unit-args.ts, one function for the pool and the spawn
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'export const ONE_SHOT_IDLE_TTL_MS = 60_000;' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'return key.startsWith("temp:") || key.includes(":fractal:");' extensions/tinkerclaw-tinker-bridge/src/worker-unit-args.ts && grep -qF 'return isOneShotWorker({ sessionKey: key, openclawSessionKey: worker.openclawSessionKey });' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'export const SWEEP_INTERVAL_MS = 30_000;' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'export const MAX_PRESSURE_EVICTIONS_PER_SWEEP = 2;' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'export const PRESSURE_MIN_IDLE_MS = 60_000;' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'Math.max(1.5 * 2 ** 30, 0.1 * os.totalmem())' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'Math.min(32, Math.max(4, gib))' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF 'export const WORKER_OOM_SCORE_ADJUST = 500;' extensions/tinkerclaw-tinker-bridge/src/worker-unit-args.ts && grep -qF 'const wrapperBaseArgs = workerUnitBaseArgs({ unitId, workerDir, background });' extensions/tinkerclaw-tinker-bridge/src/worker.ts
  - name: L2 background CPU weight — a one-shot worker unit (isOneShotWorker at spawn) starts at CPUWeight=10 on both transports, a chat worker keeps the default 100, and no worker unit goes into a slice the governor can freeze (2026-10-29)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'export const WORKER_BACKGROUND_CPU_WEIGHT = 10;' extensions/tinkerclaw-tinker-bridge/src/worker-unit-args.ts && grep -qF -- '--property=CPUWeight=${WORKER_BACKGROUND_CPU_WEIGHT}' extensions/tinkerclaw-tinker-bridge/src/worker-unit-args.ts && grep -qF 'const background = isOneShotWorker({' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'background:true appends exactly --property=CPUWeight=10 in both transports' extensions/tinkerclaw-tinker-bridge/src/worker-unit-args.test.ts && grep -qF 'a chat (agent:main:tinker:<id>) is not, so its worker keeps the default weight' extensions/tinkerclaw-tinker-bridge/src/worker-unit-args.test.ts && ! grep -hvE '^[[:space:]]*(//|\*|/\*)' extensions/tinkerclaw-tinker-bridge/src/worker-unit-args.ts extensions/tinkerclaw-tinker-bridge/src/worker.ts | grep -qF -- '--slice'
  - name: exec children nice — every command the exec tool starts runs at nice +10 through the OOM shim, on its spawn and on its PTY fallback, so it never outranks the gateway whose cgroup it shares (2026-12-08, bug id exec-child-outranks-gateway)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'export const EXEC_CHILD_NICENESS = 10;' src/agents/bash-tools.exec-runtime.ts && [ "$(grep -cF 'EXEC_CHILD_NICENESS,' src/agents/bash-tools.exec-runtime.ts)" -ge 2 ] && grep -qF 'exec nice -n ${niceness} "$0" "$@"' src/process/linux-oom-score.ts && [ "$(grep -cF 'input.niceness' src/process/supervisor/supervisor.ts)" -ge 2 ] && grep -qF 'really runs the child 10 steps nicer than its parent' src/process/linux-oom-score.test.ts && grep -qF 'passes niceness through to the child adapter' src/process/supervisor/supervisor.test.ts
  - name: L2 no systemd — a machine without systemd-run on PATH, or without a user manager it can reach, starts claude as a direct child on pipes, adopts nothing at boot and samples no unit; with it the start is unchanged (2026-12-02, bug bridge-no-systemd)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && d=extensions/tinkerclaw-tinker-bridge/src && grep -qF 'const installed = isExecutableOnPath("systemd-run", process.env.PATH);' $d/systemd-run.ts && grep -qF 'installed && hasReachableUserManager(process.env, transport)' $d/systemd-run.ts && grep -qF 'const asUnit = canStartSystemdUnit();' $d/worker.ts && grep -qF 'asUnit && getBridgeTransport() === "file" ? prepareWorkerDir(unitId) : null' $d/worker.ts && grep -qF 'this.proc = spawn(wrapperArgs[0], wrapperArgs.slice(1), {' $d/worker.ts && grep -qF 'if (!scanPool || !canStartSystemdUnit("file")) {' $d/restart-reattach.ts && grep -qF 'if (!worker.hasUnit) {' src/infra/events/samplers/worker-resources.ts && grep -qF 'looks at PATH once per process and keeps the answer' $d/systemd-run.test.ts && grep -qF 'runs claude itself, with the arguments and the environment the unit would have had' $d/worker.no-systemd.test.ts && grep -qF 'is the systemd-run command it always was, on the minimal environment' $d/worker.no-systemd.test.ts && grep -qF 'is never sampled, asks systemd nothing, and still has its spawn and exit rows' src/infra/events/samplers/worker-resources.test.ts
  - name: L-STRATEGY — strategy-switch state machine still carries its threshold/recency/review transitions (U4)
    cmd: python3 -c 'import os; t=open(os.path.expanduser("~/src/tinkerclaw/src/memory/engram/strategy-switch.ts")).read(); ft=open(os.path.expanduser("~/src/tinkerclaw/src/memory/engram/failure-tracking.ts")).read(); assert "consecutiveErrors < cfg.threshold" in t and "recency guard" in t and "needsHumanReview" in t, "strategy-switch decision transitions renamed — L-STRATEGY diagram is now stale"; assert "export function recordFailure(" in ft and "export function recordSuccess(" in ft and "export function applySwitch(" in ft, "failure-tracking transition fns (recordFailure/recordSuccess/applySwitch) renamed — L-STRATEGY accumulate/reset/apply edges stale"'
  - name: L-STRATEGY — fork.strategy.switch.list RPC is live and returns ok (U4 review surface)
    cmd: python3 -c 'import subprocess; r=subprocess.run(["openclaw","gateway","call","fork.strategy.switch.list"],capture_output=True,text=True); assert "\"ok\"" in r.stdout, r.stdout[-400:]'
  - name: L-RECIPE-VARIANT — recipe-evolution auto-promote gate + never-delete archive still present (U1)
    cmd: python3 -c 'import os; e=open(os.path.expanduser("~/src/tinkerclaw/src/memory/engram/recipe-evolution.ts")).read(); a=open(os.path.expanduser("~/src/tinkerclaw/src/memory/engram/recipe-archive.ts")).read(); assert "export function isAutoPromotable(" in e and "export function proposeMutations(" in e and "needsHumanReview" in e, "recipe-evolution proposed/auto-promotable transitions renamed — L-RECIPE-VARIANT stale"; assert "NEVER deletes" in a and "deprecate(recipeId" in a and "putVariant(recipeId" in a, "recipe-archive never-delete (deprecate not delete) broke — L-RECIPE-VARIANT archived-edge stale"'
  - name: L-CURIOSITY-GAP — curiosity gap lifecycle producers + RPCs still present (U2)
    cmd: python3 -c 'import os; s=open(os.path.expanduser("~/src/tinkerclaw/src/fork/curiosity-store.ts")).read(); h=open(os.path.expanduser("~/src/tinkerclaw/src/fork/attempt-hooks.ts")).read(); i=open(os.path.expanduser("~/src/tinkerclaw/src/fork/idle-goals.ts")).read(); r=open(os.path.expanduser("~/src/tinkerclaw/src/fork/curiosity-rpc.ts")).read(); assert "export function appendGap(" in s and "export function topGaps(" in s and "export function markResolved(" in s, "curiosity-store gap lifecycle fns renamed — L-CURIOSITY-GAP stale"; assert "detectUncertaintySpans" in h and "appendGap" in h, "2a hedge→gap producer unwired from onTurnComplete — L-CURIOSITY-GAP logged-edge stale"; assert "proposeIdleGoals" in i and "curiosity-goal-proposal" in i, "2d idle-goal proposer changed — L-CURIOSITY-GAP surfaced→proposed edge stale"; assert "fork.curiosity.logGap" in r and "fork.curiosity.topGaps" in r and "fork.curiosity.resolveGap" in r, "curiosity RPC names changed — L-CURIOSITY-GAP RPC labels stale"'
  - name: L-PROMPT — the queue gate keeps its run-liveness term, tolerates the shape app.ts passes, and never gates delivery
    cmd: python3 -c 'import os,re; a=open(os.path.expanduser("~/src/tinkerclaw/tinker-ui/src/app.ts")).read(); r=open(os.path.expanduser("~/src/tinkerclaw/tinker-ui/src/run-state.ts")).read(); q=open(os.path.expanduser("~/src/tinkerclaw/tinker-ui/src/queued-sends.ts")).read(); assert "hasFreshActiveRunForSession:" in a, "the shouldQueue call site has drifted off the renamed field again — the gate silently degenerates to streamRunId||sending (2026-08-26, two days of falsely-queued prompts)"; assert len([l for l in a.splitlines() if "shouldQueue({" in l and not l.strip().startswith(("//", "*"))]) == 1, "shouldQueue is invoked from somewhere other than the one shared predicate — a second call site is a second opinion about deferral, which is the drift this entry exists to stop"; assert "Array.isArray(item) ? item[1] : item" in r, "sessionHasFreshClientRun stopped normalising per item — passing activeRuns.values() throws TypeError at the TOP of send(), blanking the composer without drawing or delivering the prompt (2026-08-26)"; assert "queue gate threw" in a, "the send-path fail-safe around the queue gate is gone — an exception there costs the user their prompt on screen"; assert "function sendWouldDefer(" in a and a.count("sendWouldDefer()") >= 2, "send() and updateBtn() no longer share ONE deferral predicate — the button can again promise a hold the send path will not perform (the subagent case)"; assert "hasFreshActiveRunForSession !== \"boolean\"" in q, "shouldQueue no longer rejects a drifted call site; a missing field would silently disable the run-liveness term again"'
  - name: L-PROMPT edges — the client-lane transitions the retired diagram drew as missing or wrong exist at HEAD (U3 keyed release, U4 stranded → LOST with Resend/Dismiss, U5 ladder fire through the outbox, the automatic replay under the ORIGINAL key, a stop stamped CANCELLED on the outbox, a typed /new|/reset through endSessionTurns sparing the command's own run) and the numbers the entry cites
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'scope: TerminalScope = SESSION_SCOPE,' tinker-ui/src/queued-sends.ts && grep -qF 'return scope.disposition === "steered" && promptKeyOf(entry) === scope.key;' tinker-ui/src/queued-sends.ts && grep -qF 'const stranded = strandedQueuedEntries(' tinker-ui/src/app.ts && grep -qF 'function resendLostPrompt(id: string): void {' tinker-ui/src/app.ts && grep -qF 'function dismissLostPrompt(id: string): void {' tinker-ui/src/app.ts && grep -qF 'const fired = enqueueLadderRetry(outboxStore, {' tinker-ui/src/app.ts && grep -qF 'idempotencyKey: entry.id,' tinker-ui/src/app.ts && grep -qF 'markCancelled(outboxStore, own.key, Date.now());' tinker-ui/src/app.ts && grep -qF 'await endTypedResetSessionTurns({' src/auto-reply/reply/session.ts && grep -qF 'exceptRunIds: ownController && commandRunId ? [commandRunId] : [],' src/auto-reply/reply/session.ts && grep -qF 'OUTBOX_REPLAY_GRACE_MS = 15_000' tinker-ui/src/outbox.ts && grep -qF 'OUTBOX_MAX_ATTEMPTS = 8' tinker-ui/src/outbox.ts
  - name: L-RAIL — the last run's rail never guesses while its turn is in flight (pending until named), and the pill reads the same in-flight model (2026-10-05)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'inFlight.model ? { kind: "model", model: inFlight.model } : { kind: "pending" }' tinker-ui/src/chat-rail.ts && grep -qF 'inFlight ? { model: inFlightTurnModel() } : null,' tinker-ui/src/app.ts && grep -qF 'const namedState = inFlightTurnModel();' tinker-ui/src/app.ts && grep -qF 'closePreModelWindow(typeof p.runId === "string" ? p.runId : undefined);' tinker-ui/src/app.ts && grep -qF 'deps.runRail(' tinker-ui/src/chat-units.ts && grep -qF 'i === view.length && tailIsLive,' tinker-ui/src/chat-units.ts && grep -qF 'const tailIsLive = starting.length === 0;' tinker-ui/src/chat-units.ts
  - name: L6 — restart-deferral drain partitions fresh vs stale active tasks
    cmd: python3 -c 'import os; m=open(os.path.expanduser("~/src/tinkerclaw/src/tasks/task-registry.maintenance.ts")).read(); h=open(os.path.expanduser("~/src/tinkerclaw/src/gateway/server-reload-handlers.ts")).read(); assert "export function getRestartBlockingTaskSummary(" in m and "RESTART_BLOCKING_TASK_STALE_MS" in m and "staleIgnored" in m, "getRestartBlockingTaskSummary fresh/stale partition renamed or removed — L6 diagram stale; dead workers with a live session-store entry would again defer restarts indefinitely (observed 2026-07-21)"; assert "getRestartBlockingTaskSummary" in h and "stale task run(s) ignored" in h, "server-reload-handlers no longer consumes getRestartBlockingTaskSummary — restart gate reverted to raw active counts; L6 blocking edge stale"'
  - name: L5 stop — chat.abort lets a session stop a run of a session it spawned (spawnedBy or chatSessionKey equals requesterSessionKey); every other run keeps the connection/device/admin check (2026-12-17)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'return isRunSpawnedByRequester(entry, requester);' src/gateway/server-methods/chat.ts && grep -qF 'const links = [child?.spawnedBy, child?.chatSessionKey]' src/gateway/server-methods/chat.ts && grep -qF 'requesterSessionKey: Type.Optional(NonEmptyString),' src/gateway/protocol/schema/logs-chat.ts && grep -qF '<stopping_a_child>' extensions/tinkerclaw-tinker-bridge/prompts/subagent-helper.md
  - name: L4c — a run of the agent call hosts steered prompts and carries a resumed frozen turn; its answered end settles them (2026-12-20)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'noteResumed(runId: string, resumesRunId: string): number {' src/gateway/prompt-ledger.ts && grep -qF 'watchResumedTurns(getPromptLedger, onAgentEvent, ' src/gateway/prompt-ledger-replay.ts && grep -qF 'if (agentRunAnswered(result)) {' src/gateway/server-methods/agent.ts && grep -qF 'agentHostRunId(' src/gateway/server-methods/chat.ts
---

# Lifecycles — state machines

Each diagram below is the canonical state machine for one entity. If a transition that fires in code does not appear in the diagram, the diagram is incomplete (or the transition is the bug).

---

## L1. Agent session (`agent:main:*`)

**Entity:** entry in `~/.openclaw/agents/<agentId>/sessions/sessions.json`.

```mermaid
stateDiagram-v2
  [*] --> idle: session created
  idle --> running: chat.send / agent dispatch
  running --> done: turn complete, no error
  running --> failed: surface_error (model auth, billing, fatal classification)
  running --> aborted: explicit /stop or chatAbortController.abort
  running --> timeout: run timeoutMs exceeded
  running --> interrupted: gateway boot detects status:running (markRunningMainSessionsAsInterrupted)
  interrupted --> running: recoverRestartAbortedMainSessions → resume dispatch
  interrupted --> failed: tail-check informational; still attempts resume (FORK 2026-05-10)
  done --> idle: next user message
  failed --> idle: next user message
  aborted --> idle: next user message
  timeout --> idle: next user message
```

**Invariants:**

- `running + abortedLastRun=true` at boot ALWAYS becomes `interrupted` then `running` again via recovery (FORK 2026-05-10, see bible §11.6c).
- `running` should never persist past the agent's `timeoutSeconds` without a state transition. Today this is _not_ enforced synchronously — the recovery code catches it on next boot. **Open follow-up** to mark `failed` on surface_error inside the lane, not just on next reboot.

**Probe:** `debug.session.state({sessionKey})` (proposed) — returns current status, abortedLastRun, lane state, queued replies.

---

## L2. tinker-bridge claude-cli worker

**Entity:** `ClaudeCodeWorker` instance held by `SessionWorkerPool`, one per tinker-bridge sessionKey.

```mermaid
stateDiagram-v2
  [*] --> uncreated
  uncreated --> spawning: pool.getOrCreate (no live worker)
  spawning --> streaming: first stream-json line received
  streaming --> streaming: tool_use / tool_result / text delta events
  streaming --> warm_idle: `result` line — turn RESOLVES, process STAYS ALIVE
  warm_idle --> streaming: next turn for same sessionKey (same warm process, NO respawn)
  warm_idle --> exited_signal: SIGTERM — pool sweep eviction (idle>TTL, 60 s for a one-shot key / over the RAM-scaled LRU cap / memory pressure) or shutdown
  warm_idle --> exited_signal: SIGKILL — kernel OOM killer (worker units rank above the gateway, OOMScoreAdjust=500)
  streaming --> exited_signal: SIGTERM (turn AbortSignal = idle watchdog, or shutdown), or SIGKILL from the kernel OOM killer
  streaming --> exited_crash: code != 0, signal=null
  exited_signal --> uncreated: pool retains sessionId for future --resume
  exited_crash --> uncreated: same
  uncreated --> spawning: next turn for same sessionKey, --resume <stored sessionId>
  warm_idle --> unprompted: `init` with no turn open — the CLI started a turn ON ITS OWN (a background task ended, a Monitor reported); kept line by line, wake sent
  unprompted --> unprompted_kept: its `result` — kept, worker busy (≤ 30 min)
  unprompted --> streaming: the wake run takes it (replay, then live), or a prompt arrives and joins it
  unprompted_kept --> warm_idle: the wake run takes it (replay, resolve at once), or the keep window passes
```

> NOTE (corrected 2026-05-16): the claude subprocess is **persistent**
> (`claude --input-format stream-json`). A completed turn does NOT exit the
> process — it stays warm for the next turn on the same sessionKey. The
> earlier diagram's `exited_ok: claude-cli exits code=0 (turn complete)`
> edge was wrong and is why the unbounded-sessionKey leak went unmodelled.

**Resume lookup priority** (worker-pool.ts, FORK 2026-05-10):

1. `getLatestResumeSessionIdByOpenclawSessionId(openclawSessionId)` — canonical, survives sessionKey hash drift
2. `getResumeSessionId(sessionKey)` — fallback for legacy entries

**Invariants:**

- The claude process is **persistent**: a completed turn keeps it warm; only SIGTERM (abort / pool eviction / shutdown), a crash, or the kernel's OOM killer (SIGKILL; since 2026-10-19 worker units are its first pick, below) ends it.
- A worker that has SIGTERMed retains its `sessionId` in session-map.json so the NEXT turn resumes the same claude-cli conversation.
- Worker pool is gateway-wide singleton; `killAll()` runs on `exit`/`SIGTERM`/`SIGINT`. Since 2026-09-30 it kills only PIPE workers at SIGTERM/SIGINT; file-transport workers stay attached for the restart drain and are let go (never killed) at `exit` (L4b). What it kills names the gateway's stop as the cause, so the card of that turn says that the chat goes on (2026-12-23, bug-log `pipe-turn-cut-at-the-signal`).
- **Two transports (2026-09-30, `worker-transport.ts`).** `pipe` (default): `systemd-run --pipe`: claude runs in a unit of its own, and a client in the gateway's cgroup carries its stdio. A gateway stop cuts the turn. The signal that ends claude goes to the unit, never only to the client: when the client goes, claude's input closes, and claude still does the whole turn with all its tools (2026-12-23, bug-log `stop-does-not-reach-claude`). The units of a gateway that was killed are stopped by the next one's boot scan. Units of both kinds start with `--collect`: one that failed leaves nothing behind in the user manager. `file` (plugin config `transport`, env `TINKERCLAW_BRIDGE_TRANSPORT` wins): the unit owns its stdio — a FIFO it holds open read-write, `out`/`err` files it appends to, `exit` written by its shell, and `meta.json` (session, CLI session, the current turn's start offset) — under `$XDG_RUNTIME_DIR/tinkerclaw-workers/<unit>/`. Extra states on this transport: `frozen` (cgroup freezer, at an API-call boundary), `detached` (the gateway went; the unit stays) and `adopted` (a new gateway took it in at `gateway_start`; a turn it left in flight is `pendingTurn` until a run takes it, and counts as busy). Only the load that activates the plugin sets the transport and the other settings of the workers: a load that just looks something up (a provider's hooks, the model list) brings no configuration (2026-12-23, bug-log `transport-falls-back-to-pipes`).
- **No systemd, no unit (2026-12-02, `systemd-run.ts`, bug-log `bridge-no-systemd`).** Both transports above need `systemd-run`. `canStartSystemdUnit()` looks once for each transport, and then remembers the answer. It looks for the program on PATH and, since 2026-12-22, for a user manager it can reach: with `--pipe` the session bus, with the manager's socket (`systemd/private`) beside it (`dbus-run-session` starts a bus without one); on the file transport that socket alone. Where either is missing (a Docker container, with or without the program; macOS; a gateway started with neither `XDG_RUNTIME_DIR` nor `DBUS_SESSION_BUS_ADDRESS`) the worker is claude itself, a direct child of the gateway on pipes, whatever `transport` says, with the arguments and the clean environment the unit would have had. One warning per process says what that install does without: the unit, memory accounting, the OOM score, the one-shot CPU weight, and a worker that survives a restart. The states are those of a pipe worker: a restart cuts its turn (verdict `pipe`), `frozen`, `detached` and `adopted` never occur, the boot scan adopts nothing, and `kill()` reaches claude with nothing in between. Its id keeps the `tinkerclaw-worker-…` form in logs and event rows, but no unit has that name.
- A turn's `signal: AbortSignal` parameter, when aborted, calls `worker.kill("SIGTERM")` — this is how the LLM idle watchdog terminates a stuck worker. A process that is still there ten seconds after it was told to go gets SIGKILL: the chat's next prompt waits for its exit (2026-12-22, bug-log `stop-blocks-the-chat`).
- **The pool is BOUNDED (FORK 2026-05-16, `worker-pool.ts`).** `SessionWorkerPool` sweeps on every `getOrCreate` and, since 2026-10-19, every 30 s on a timer: a non-busy worker idle past `idleTtlMs` (default 15 min; 60 s for a one-shot key since 2026-10-19) is SIGTERMed, and the pool is hard-capped at `maxWorkers` (default clamp(RAM in GiB, 4, 32) since 2026-10-19, a fixed 32 before; LRU eviction of the least-recently-used non-busy worker). Since 2026-12-22 room is made BEFORE a worker starts (`worker-admission.ts`, bug-log `pool-cap-not-held`): with every worker busy a chat's run waits up to 60 s for a place, a sub-agent or a scheduled job nine minutes (bug-log `sub-agents-give-up-on-a-small-machine`). Stop ends the wait, and after it the chat gets a card that names the cap and says the message was not sent. A turn that a restart froze takes no place until its run comes. A worker mid-turn (`isBusy()`) and the sessionKey being requested are never evicted; evicted workers keep their `sessionId` in session-map.json so a later turn `--resume`s the same thread. Without this, a caller minting a unique sessionKey per work item (people-profiles cron — one key per profile) leaks one persistent ep_poll-blocked `claude` proc per item indefinitely (observed: 53 procs, oldest 7+ days, 2026-05-16). Enforced by the L2 `verify:` invariant above.
- **Retiring idle workers by key kind and by free memory (2026-10-19, bug-log `pi-oom-crash-loop`).** **Status:** on develop since 2026-10-19 (`c788d5e9902e`). last_verified 2026-10-29.
  - **Purpose:** a small host keeps its memory for the gateway and the chats. On the 16 GB JarvisPi the kernel OOM killer took the gateway at 21:12 while 27 workers held 11.3 GB RSS and all 2 GB of swap. 22 of them were idle Jev explanations and 4 idle Fractal forks, under keys no turn would ask for again.
  - **Invariant:** no rule here evicts a busy worker (`isBusy()`) or the key being requested, and an evicted worker keeps its `sessionId` as above. A chat keeps its 15-min idle TTL. An idle one-shot worker is stopped within about 90 s (its 60 s TTL plus one 30 s timer period). When the kernel has to kill something, it takes a worker before the gateway.
  - **One-shot keys retire after 60 s idle** (`ONE_SHOT_IDLE_TTL_MS`). The rule is `isOneShotWorker({ sessionKey, openclawSessionKey })` in `worker-unit-args.ts` (since 2026-10-29; before that, a private method of the pool): a worker is a one-shot when its pool key or its canonical session key passes `isOneShotSessionKey`, which matches `temp:*` (Jev's explainer mints `temp:jev-explain:<runId>` per run in `extensions/tinkerclaw-amygdala/src/explain-run.ts`; the tab namer and the slug generator are `temp:` too) and `*:fractal:*` (`agent:<id>:fractal:<parentRunId>`, one per Fractal turn). In production the pool key is `tinker-sp-<hash>`, so the canonical key decides. The pool (this TTL, the memory relief below) and the spawn (the CPU weight, next entry) call the same function. It lives in `worker-unit-args.ts`, which imports nothing, because `worker-pool.ts` imports `worker.ts`: an import of the pool from `worker.ts` would close a cycle. `worker-pool.ts` re-exports `isOneShotSessionKey` for its old importers. These keys are never asked for again once their run ends, so the 15-min TTL only held their memory. The 60 s covers a retry on the same run in the seconds after its turn ends (the bridge's empty-response retry is one) and costs at most about 90 s of an idle worker's memory.
  - **A timer sweeps every 30 s** (`SWEEP_INTERVAL_MS`). The sweep used to run only inside `getOrCreate`: a worker past its TTL lived until the next spawn, and in a quiet house, with no new turns, nothing was reaped. The timer starts when the first worker enters the pool, is unref'd so it never keeps the process alive, passes no exempt key, and stops in `dispose()`, which `killAll()` calls. A timed sweep that throws is logged and the next tick tries again.
  - **Memory pressure evicts at most 2 idle workers per sweep** (`MAX_PRESSURE_EVICTIONS_PER_SWEEP`) when free memory is below max(1.5 GiB, 10% of RAM), 1.58 GiB on the Pi. Free memory is `os.freemem()`, which on Linux (libuv 1.45 and later) is MemAvailable, so reclaimable page cache counts as free. Victims are live, not busy and idle for at least 60 s (`PRESSURE_MIN_IDLE_MS`: a worker seen in the last minute may be between two turns of a live chat, or just handed a turn it has not started), one-shot keys first, then the least recently seen. At most 2 because free memory lags the exit: it rises only after a SIGTERMed worker has exited and its pages are freed, so a sweep that evicted until the number recovered would empty the pool on one reading. The next sweep, 30 s later, reads the result. A sweep that evicts logs one warn line: `[worker-pool] memory pressure: <free> GiB free < <floor> GiB floor; evicted <n> idle worker(s): …`.
  - **The cap scales with RAM:** `defaultMaxWorkers()` is one worker per whole GiB, at least 4 and at most 32: 15 on the Pi (15.84 GiB). 27 workers held 11.3 GB there, about 0.4 GB each. The fixed 32 was sized for a 64 GB laptop, which still gets 32.
  - **Every worker unit runs with `OOMScoreAdjust=500`** (`worker-unit-args.ts` `WORKER_OOM_SCORE_ADJUST`, used by `worker.ts` for both transports). The user manager gives every unit 200, so only size told the units apart, and the gateway, at 2.0 GB anon RSS the largest single process, went first. A worker is the cheap loss: its Claude session is on disk and the next turn resumes it. Its children (its Bash tools) inherit the 500 on purpose, so a runaway build inside a worker dies before the gateway. The setting needs no memory cgroup. The margin is 0.3 × (RAM + swap), about 5.4 GB on the Pi: a gateway more than that above the largest worker is still picked first.
  - **Rejected:** a systemd `MemoryMax` per worker: the Pi boots with `cgroup_disable=memory`, so nothing would enforce it, and where it is enforced a hard cap kills a legitimate build running inside a worker. Lowering the gateway's `oom_score_adj`: going below the default needs root, since an unprivileged user manager may raise a unit's score but not lower it. Keeping 15 min for every key: that is the setting the 21:12 OOM kill ran on.
  - **Don't regress:** a key minted per run never gets a chat's TTL; the memory rule never evicts a busy worker and never more than 2 per sweep; no worker unit starts without the OOM score.
- **One-shot workers run at background CPU weight (2026-10-29, `30a665801714`).** **Status:** in source; a gateway runs it after its next full rebuild.
  - **Purpose:** when the CPU is contended, a chat's worker keeps it and a background one-shot (a `temp:*` run such as the Jev explainer, a Fractal turn) gives way. Objective: against one background worker, a chat worker gets 10/11 of a contended CPU, about 91%, where it used to get half.
  - **Invariant:** a weight only splits contended time, so on an idle host a one-shot runs at full speed, and nothing is ever frozen. A chat worker keeps systemd's default of 100 and the exact old flag list.
  - **Choice:** `workerUnitBaseArgs({ unitId, workerDir, background })` appends `--property=CPUWeight=10` (`WORKER_BACKGROUND_CPU_WEIGHT`) right after `OOMScoreAdjust=500`, on both transports, when `isOneShotWorker` is true at spawn. `worker.ts` passes it both keys, and in production the canonical session key decides, since the pool key never names a one-shot. The spawn line in the journal says when the weight applied: `spawning claude (…, unit=<id>, one-shot CPUWeight=10)`.
  - **Derived from** (#19, #20): the 4-core reference Pi over 10.75 h to 2026-10-29 06:50 CET, read from cgroup files and systemd's per-unit `Consumed … CPU time` lines. The cpu controller reaches the user manager's `app.slice`; the gateway unit runs at weight 1000 and every worker unit at 100; CPU pressure (PSI some) read 58-63%; one-shot workers used at least 975 CPU-s (the Fractal turns, the only proven one-shots), and about 7,100 CPU-s at best, if every single-turn session was a `temp:*` run.
  - **Break-even:** against one background unit the chat's share is 100/(100+w). Going from 10 down to 1 raises it from 91% to 99%, about 8 points, and cuts the background unit's share from 9% to 1%, about 9 times less CPU under contention, so its local work runs slower and it holds its memory longer. A weight of 20 would leave the chat 83%.
  - **Rejected:** a governor slice (`--slice=pigov-*`), because the governor freezes those slices and a worker streaming a model answer must never be frozen. `--nice`, because with the cpu controller delegated each unit is its own cgroup and nice orders tasks only inside one. A weight of 1, for the break-even above.
  - **What would change it:** chat first-output latency at matched PSI that does not improve; more memory-pressure evictions of slowed one-shot workers (the relief above); chat workers moved off 100; a host whose user manager does not delegate the cpu controller, where the property does nothing and the unit still starts (bug-log `gateway-event-loop-saturated-under-fanout`, 2026-10-09, describes a 16-core host that delegated only `memory pids`).
  - **Don't regress:** no one-shot unit starts without the weight, no chat worker gets it, and no worker unit goes into a slice the governor can freeze. The `L2 background CPU weight` verify above checks the code path; `worker-unit-args.test.ts` checks the behaviour (the default list unchanged, `background:true` adds exactly `--property=CPUWeight=10` on both transports, `isOneShotWorker` true for `temp:jev-explain:<id>` and false for `agent:main:tinker:<id>`). Code, because the spawn path is the structural producer and every one-shot unit must get the same weight every time.
  - **RUN (2026-10-29):** `unknown`. On the reference Pi a throwaway unit with either transport's flags read `cpu.weight` 10 and `oom_score_adj` 500 from inside; one without the flag read 100. How much chat latency the weight buys was not measured: read chat first-output latency and the turn spans before and after the rebuild, at matched PSI.
- **Commands the exec tool starts run at nice +10 (2026-12-08; bug-log `exec-child-outranks-gateway`).** **Status:** in source; a gateway runs it after its next full rebuild.
  - **Purpose:** a chat on a non-Claude model runs in the gateway's embedded harness, and its exec tool starts every command as a plain child of the gateway, inside the gateway's own cgroup (CPUWeight 1000). A heavy command there competed with the event loop as an equal and every chat stalled. Objective: against one busy child the gateway gets about 10/11 of a contended core (nice weights 1024 vs 110), the split the one-shot worker weight above chose. On an idle host the command runs at full speed.
  - **Choice:** `prepareOomScoreAdjustedSpawn` takes `niceness` (1 to 19) and its `/bin/sh` shim runs `exec nice -n N "$0" "$@"`, or the plain `exec` when no `nice` binary exists, so a command never fails for want of it. `SpawnInput.niceness` reaches both supervisor adapters; `bash-tools.exec-runtime.ts` passes `EXEC_CHILD_NICENESS` (10) on its spawn and on its PTY fallback. MCP stdio servers and the browser keep the plain shim.
  - **Rejected:** a scope or unit per command (`systemd-run --scope`): a D-Bus round trip on every command, and no systemd on some hosts (`L2 no systemd`). A CPUWeight: weights split time between cgroups, and these children share the gateway's. Changing the shared shim script for every caller: it would also slow Chrome and the MCP servers, which nobody asked for.
  - **What would change it:** exec moved out of the gateway's cgroup; a gateway that itself runs reniced (the +10 is relative to it).
  - **Don't regress:** both exec spawn calls pass the niceness, and the shim keeps its plain-`exec` fallback. The `exec children nice` verify checks the path; `linux-oom-score.test.ts` starts a real child and reads its niceness back.

- **A turn the CLI starts on its own reaches the chat (2026-10-01, `worker.ts` + `unprompted-turn.ts`; bug-log `[monitor-notify-idle-session-lost]`).** claude CLI 2.1.286 starts a turn by itself when a background task ends or a Monitor reports while no turn is open: a fresh `init`, the answer, its own `result` (measured 2026-10-01 for a background Bash and for a Monitor event; the Monitor case prints no `task_notification` first). The worker opens an `unprompted` turn on an `init` that comes with no turn of ours open and nothing queued, keeps its lines, and asks the owning chat for a run with `chat.send` (the user lane every working wake uses), pinned to the worker's own model so Auto routing cannot send the wake outside the bridge. The message carries `[bg-turn <id>]`. A prompt that only quotes the marker is a prompt (2026-12-22, bug-log `quoted-wake-marker`). The run the wake starts (`stream.ts`) takes the kept turn (`takeUnpromptedTurn`): it replays the lines from `init` and follows the turn to its `result`, and writes nothing to the CLI. A prompt that arrives while the CLI's own turn is still running joins it (`send()` replays its lines first, then writes the prompt, as a mid-turn prompt). A wake that reaches a live turn is refused by `steer()` while its turn is still kept (it then runs as its own turn), and swallowed once a prompt has joined it. A wake run that finds nothing to take answers one fixed line and sends the CLI nothing. Activity with no `init` before it is logged once (`[unprompted-turn] … not kept`), never guessed at.
- **Busy (`isBusy()`) means the CLI still owns work (2026-10-01).** A turn in flight or queued, an adopted frozen turn (L4b), **live background tasks** (the CLI's `background_tasks_changed` list: a Workflow, a Monitor, Bash in the background) or a kept unprompted turn (until a run takes it, or for 30 min once it ended). Up to ten such turns are kept, each for its own wake, and `meta.json` holds them and the live tasks, so the gateway after a restart knows both and repeats the wakes (2026-12-22, bug-log `background-reply-lost`, `adopted-forgets-background-jobs`). The pool never evicts, respawns or LRU-drops a busy worker, so a worker that ends its turn while its Workflow runs is no longer reaped with it. Idle time counts from the later of the last turn handed over and the last stdout line (`lastActivityAt`, 2026-10-01). A Monitor that never ends keeps its worker for as long as it runs; that is the price of not killing it. Since 2026-12-21 also a worker whose cut turn waits for a renewed login (`holdForLogin`, bug `login-renewal-kills-running-turns`).
- **One claude per conversation, whatever its pool key (2026-10-15, `worker-pool.ts` `claimChatWorker`; bug-log `[twin-worker-on-prompt-change]`).** The pool key hashes the system prompt's stable prefix, and that prefix carries workspace files (TOOLS.md, AGENTS.md, the skills list), so an edit made from ANY chat gives every chat a new key on its next turn. Before spawning under a new key, the pool looks for a live worker with the same canonical session key AND the same conversation id (`openclawSessionId`) under another key. Busy: it takes the turn under the new key, still on the old prompt, and the first turn that finds it idle respawns it with `--resume` of its CLI session. A run that has shown the answer a restart left there and goes on with its own prompt stays in that process: its metadata names the answer until the chat has stored it (2026-12-23, bug-log `first-answer-lost-at-second-restart`). Idle: it is stopped and the new worker resumes its CLI session. A different conversation id (`/new`, a reset) and a fork (`forkSession`, the Fractal) never claim: neither may resume that CLI session. Rejected: stopping a busy twin (it kills the Workflow it runs); keeping the old prompt for good (an edit would never reach a busy chat); dropping the prompt from the key (a prompt change must still reach a warm worker). Before this, the busy worker kept running beside its replacement on one CLI session: Jira tab 2026-10-15, one ORCA build ran twice, load 24 on 16 cores, prompts started 4–9 min late.

**Probe:** `tinker-bridge.workerInfo({sessionKey})` (proposed) — alive?, current cli sessionId, last turn duration.

---

## L3. Inbound message (any channel)

**Entity:** one message arriving from a channel adapter.

```mermaid
stateDiagram-v2
  [*] --> received
  received --> deduplicated: idempotency key + dedupe.ts
  received --> dropped_dupe: idempotency hit
  deduplicated --> matched: trigger gate (owner+prefix / noPrefixChats / surface)
  deduplicated --> dropped_no_trigger: trigger denies
  matched --> reacting: emit start reaction (WA only)
  reacting --> dispatched: dispatchInboundMessage
  dispatched --> handle_commands: handleCommands regex match (e.g. /new, /reset, /stop, /bash)
  handle_commands --> command_handled: handler returns shouldContinue=false
  handle_commands --> agent_run: handler returns shouldContinue=true OR no match
  agent_run --> replied_final: turn complete, reply delivered via deliverWebReply
  agent_run --> replied_error: surface_error envelope delivered
  agent_run --> dropped_silent: silent reply policy (silent-reply-policy.ts)
  command_handled --> [*]
  replied_final --> [*]
  replied_error --> [*]
  dropped_dupe --> [*]
  dropped_no_trigger --> [*]
  dropped_silent --> [*]
```

**Invariants:**

- For WhatsApp: every state transition is reflected in chat reactions (🤔 thinking, 🤖 active, ✅ done, ⚠️ error).
- `dropped_dupe` and `dropped_no_trigger` are the only states with NO outbound; everything else emits something the user can see.
- `handle_commands` runs BEFORE `agent_run` and can short-circuit (e.g., `/stop`, `/bash`, `/restart`).

---

## L4. Restart-recovery flow (boot)

**Entity:** the gateway boot sequence for main-session recovery.

```mermaid
stateDiagram-v2
  [*] --> boot
  boot --> mark_phase: server-startup-post-attach
  mark_phase --> recovery_phase: markRunningMainSessionsAsInterrupted
  recovery_phase --> bridge_scan: await the cc-bridge adoption scan (≤20 s)
  bridge_scan --> per_session_loop: for each interrupted entry
  per_session_loop --> settled_idle: tail is a completed answer (isIdleCompletedTail)
  per_session_loop --> plan: planResume
  plan --> notice: chat.restartNotice (display-only row, best-effort)
  notice --> continue_dispatch: embedded, transcript can continue → agent{continueFromTranscript}
  notice --> reattach_dispatch: cc-bridge worker adopted mid-turn → agent{continueFromTranscript}
  notice --> prompt_dispatch: anything else → agent{resume message}
  notice --> no_dispatch: a run already took the held bridge turn
  continue_dispatch --> mark_recovered
  reattach_dispatch --> mark_recovered
  prompt_dispatch --> mark_recovered: agent dispatch returned ok (or ack timed out)
  prompt_dispatch --> mark_failed: agent dispatch threw
  no_dispatch --> mark_recovered
  settled_idle --> per_session_loop: next entry
  mark_recovered --> per_session_loop: next entry
  mark_failed --> per_session_loop: next entry
  per_session_loop --> done: all entries processed
  done --> [*]
```

**Invariants:**

- The restart notice fires before the dispatch, so the user sees the restart first. Since 2026-09-29 it is a transcript `custom` entry (`openclaw.restart-notice`, `gateway/restart-notice.ts`) served by `chat.history` as a `role:"system"` row and pushed live on the `chat.notice` event; the model never sees it. The old `chat.inject` `__ERR_ENV__` envelope was an assistant MESSAGE: it became the transcript tail, which `Agent.continue()` refuses.
- The notice says which way recovery chose: `continued` (embedded, `Agent.continue()` from the transcript), `reattached` (a held cc-bridge worker with this turn was found), or `prompted` (the resume message). It says "recovery pending", because it is written before the resume is sent and before a held worker is thawed (2026-12-21, bug-log `restart-notice-too-early`). Adoption, a dispatch, replayed output or a thaw request do not show that a worker runs; no text of the notice may claim it. The stored `how` values stay as they are, and the words are made on read, so older rows are corrected too.
- Resume is attempted regardless of tail-check result (FORK 2026-05-10).
- Only `agent:main:*` sessions are eligible. Subagent, cron, ACP sessions and internal `temp:*` one-shots (tab namer, title suggester, Jev's explainer; since 2026-10-07, bug id `recovery-resumes-temp-session`) are skipped (`shouldSkipMainRecovery`).
- Recovery is bounded: `DEFAULT_RECOVERY_DELAY_MS=5000`, `MAX_RECOVERY_RETRIES=3`, exponential backoff.

### L4b. Planned restart — drain, stop, start, continue (2026-09-29, 2026-09-30)

- **WANT (the architect, 2026-09-29):** an agent may restart the gateway after an upgrade without asking, as long as the restart skill works: every turn it interrupts continues, once, and nothing keeps running unseen. Then: "go primal" — resume a chat low-level, WITHOUT an extra prompt; show a "restart" message in each active session; waste no tokens, so the pause waits for the current LLM CALLS (not whole turns) to finish.
- **Fixed gaps:**
  - A graceful stop used to settle a chat that was mid-tool as `status:"done"` (observed 2026-09-29 21:58), so L4 resumed only after a crash. Since `c87064c9e42` the close handler marks the shutdown first (`gateway-shutdown-state.ts`), and since 2026-12-23 SIGTERM and SIGINT set the mark themselves (`run-loop.ts`): workers on pipes die at the signal, the close can come 20 s later, and their chats were stored as done until then (`pipe-turn-cut-at-the-signal`); a run it ends is stored `running` + `abortedLastRun`, except one whose end says that it has answered (a restart waits up to 20 s for the runs at work; the next gateway tells the parent of such a sub-agent that it is finished) and one that the user has stopped (2026-12-23, `stop-lost-at-restart`), and a failure row at the tail no longer reads as a completed turn. A Stop is stored at once, whether it names the chat or the run at work: a claude that was told to go can need seconds, and the gateway may go before it. The close ends only when the last writes of the session store are on the disk, or after five seconds. The chat's entry is about the run that began last, so the late end of a stopped run leaves it to the next one (`turn-after-a-stop-lost-at-restart`). After a restart in the same process a cut run can be over only when the next gateway has begun and the mark is gone; such an end leaves the entry to recovery (`cut-run-ends-after-the-next-start`).
  - Every resume was a PROMPT, and it failed when the model misread its own transcript ("nothing to resume", 2026-09-29). The cut itself killed a paid LLM call mid-stream.
- **The drain (`infra/restart-drain.ts`).** Participants register under a global key (`Symbol.for("openclaw.restartDrain")`); `drainForRestart(budget)` runs them in parallel. The close handler drains first (budget `OPENCLAW_RESTART_DRAIN_MS`, default 75 s, inside systemd's 120 s); the RPC `gateway.drain {budgetMs ≤30 min, reason}` drains with no systemd timeout, and `gateway.drainRelease` calls the restart off.
  - **Embedded runs** (`boundary-pause.ts`): the outermost `streamFn` wrapper holds the NEXT model call. The call streaming finishes and its tools run, so the transcript ends in tool results or the prompt. A run that starts during a drain is held before its first call. An in-process restart aborts held runs (the process stays).
  - **cc-bridge runs are NOT held by the embedded gate.** A bridge run is one pi call for a whole Claude Code turn; holding it kept its prompt from the CLI session, and the resume prompt then referred to a turn the CLI never saw. On the FILE transport (L2) the bridge's own participant waits for the top-level API call's `message_delta` stop reason, then freezes the unit (`systemctl --user freeze`); past the budget it freezes anyway (a frozen call may repeat after the thaw; a killed turn is lost whole). On the pipe transport the stop cuts the turn, as before.
  - **A restart that is asked for holds these turns too (2026-12-22, bug-log `restart-kills-held-turns`).** `openclaw gateway restart`, `/restart` and a changed config that needs one do not begin with the drain: `run-loop.ts` first waits for the runs at work. When that time is over, `endRunsBeforeRestart` (`runs.ts`) calls the drain and gives it two seconds at most. A participant says with `outlives(sessionId)` whose turn goes on in a process of its own: on the file transport that is every turn at work, also one that could not be frozen (systemd has no freezer before 246). Not so for a sub-agent or a scheduled job that is not held: both begin anew, and their work would be done twice. Those runs are left alone, and every other run is ended. Where the gateway's process stays (a container, `OPENCLAW_NO_RESPAWN`) all of them are ended, because the next server in it does not know them. **Don't regress:** never abort a held run on the way to a restart. An abort reads as the user's Stop and ends the turn for good.
  - **The kernel decides whether a unit is frozen (2026-10-18, bug-log `freeze-stuck-freezing`).** systemd's `FreezerState` and systemctl's exit status are a cache of it. systemd learns that a freeze finished only through an inotify watch on the unit's `cgroup.events`; with the user's inotify budget spent it cannot add one, keeps a unit the kernel froze at `freezing` for good, and systemd 249 refuses its thaw as still in progress. `freezeUnit` / `thawUnit` (`worker-transport.ts`) ask systemd first and fall back to writing the unit's `cgroup.freeze`; every unit-state read takes `cgroup.freeze` before `FreezerState`; `releaseHold()` returns and logs a failed thaw; a resumed turn whose unit nothing can thaw is SIGKILLed at once and ends with `reason=[frozen worker could not be thawed]`, never at the 600 s idle timeout. **Don't regress:** never read a failed `systemctl freeze` as "not frozen" without the cgroup, never let a failed thaw pass without a log line, and never send a frozen unit a signal other than SIGKILL before it is thawed (the cgroup holds it).
  - **A bridge turn that STARTS during the drain is frozen at once** (`worker.send`), its prompt waiting in the FIFO for the next gateway. The bridge's init-stall watchdog (`shouldFastFailInitStall`, 90 s) skips a worker whose unit is frozen (`worker.isHeld()`) and restarts its window while held (2026-10-09, `222fa1a6e83`; before it, every kill of that watchdog since 10-01 hit a frozen worker, bug-log `fast-fail-kills-held-turn`).
  - **No timer fails a held run (2026-12-11, bug-log `drain-waits-then-kills`).** `setRestartAwareTimeout` (`infra/restart-drain.ts`) is a timeout that does not expire while `isRestartDrainActive()`. Every `releaseRestartDrain` (the restart called off, or the in-process restart's new server) re-arms it for a full window from the release. Two timers use it: the LLM idle watchdog (`streamWithIdleTimeout`, 600 s for the bridge), which reaches a cc-bridge run (the bridge freezes the worker after a call's stop reason, so its heartbeat is silent); and the embedded run's abort timer (`scheduleAbortTimer`), the only timer a run held at the boundary gate can meet. A stop that follows the drain exits with the run still held, and boot recovery resumes it. **Don't regress:** a new timer that ends a run for silence or for time must use `setRestartAwareTimeout`, or know about the hold the way the bridge's init-stall watchdog does.
  - **A drain no stop follows releases itself (2026-12-11).** `gateway.drain` arms one timer when the drain returns (default 300 s, `OPENCLAW_RESTART_DRAIN_HOLD_MAX_MS`, any number >= 0). If it fires, the drain is released, the restart reason cleared, and one warn line logged (`restart drain released: no stop came within N s of gateway.drain; held turns go on`). `gateway.drainRelease` clears it and a new `gateway.drain` re-arms it. It does nothing when the gateway is already closing (`isGatewayShuttingDown()`): releasing then would let held turns go on only to be cut by the exit. Why it exists: on 2026-12-11 14:32 the restart script died after the boot with held chats still frozen (`journalctl` timed out inside `freeze_thaw.py` during an out-of-memory kill); a script that dies between the drain and the stop would have left every turn held with no timer to end the hold.
- **The resume (boot, L4 `planResume`).**
  - Embedded: `agent{continueFromTranscript:true}` → the runner plans the context (`continuation.ts`: trim an aborted empty stub; close a tool call the stop cut with an error `toolResult` that says so) and calls `Agent.continue()`. No prompt. The resume message rides along only as the fallback when the plan fails.
  - **A failover retry is the same move (2026-10-05).** A run makes a second attempt when its provider fails over or run.ts retries a thinking level. That attempt used to call `prompt()` again, which wrote the prompt a second time, unkeyed, after the failed attempt's rows (bug-log `failover-reprompt`). Now an attempt that finds the row its run's marker claims on the branch (`findPromptRowClaimedOnBranch`: a marker for one of the run's keys, then the first user row that does not carry the key of another prompt, no compaction after it; a prompt that was stopped before its turn began gets its row late, behind the next prompt's marker) plans the context and continues. A fallback into claude-code keeps the prompt, because its CLI session never received it. The plan reads its tail past trailing `custom` messages, since pi writes the turn's runtime context right after the prompt, and `prePromptMessageCount` restarts where the continued context ends, so a one-message answer counts as the attempt's own.
  - cc-bridge on the file transport: the bridge adopts every unit of its own that is still alive (`restart-reattach.ts`) and lists a turn left in flight, with the model it runs on, in `Symbol.for("openclaw.bridgeReattach")`. All gateways of one user share the workers' folder, so `meta.json` names the owner: a worker whose gateway still runs is left alone, and one of another state folder whose gateway is down waits a day for it (2026-12-22, bug-log `foreign-worker-adopted`). The scan runs ONCE, on first need: recovery calls it through that registry, the first bridge turn awaits it, `gateway_start` is only the backstop (live test 2026-09-30: `gateway_start` comes after the channel sidecars, over two minutes after boot, and recovery had already resumed by prompt into a second claude on the same CLI session). Recovery then dispatches `continueFromTranscript`, and the first run of the session takes the turn: the worker's output is replayed from the turn's start offset (text, thinking and tool rows are rebuilt, nothing was persisted for it) and the unit is thawed. A prompt of the architect's that arrives first takes it instead and is steered into it, or, when that turn is over or the prompt is a CLI command, goes out as the run's next turn (2026-12-22, bug-log `prompt-lost-after-replay`); recovery then dispatches nothing. A run takes only a turn of its own conversation: after `/new` or `/clear` the held turn of the old one is ended (2026-12-22, bug-log `adopted-by-tab-key`). The gateway's own daily or idle reset is no `/new`: the bridge hears of it by the hook `session_end`, and the chat's next run may still take what the workers of the old session hold (bug-log `daily-reset-counts-as-new`). A chat cut in its FIRST turn has nothing on disk (no assistant message yet), so the run takes the held turn through the prompt path; the resume text is only the visible row. A first prompt Claude had not been given yet is kept in the state folder (`tinker-bridge/first-prompts/`), and the next run of that conversation brings it along. A Stop drops it. A prompt that waits behind a held turn is kept there too, until Claude has it (2026-12-22, bug-log `first-prompt-lost-at-restart`).
  - A leftover whose conversation already has a live worker (same pool key or not: the key hashes the system prompt, and it moved across a restart; the same tab after `/new` is another conversation, 2026-12-22) is stopped, never adopted: two claudes on one CLI session is worse than a prompted resume.
  - **A held turn goes on once, where it was, and a Stop reaches it (2026-12-22).** Recovery asks for a held turn first, whatever model the session names, and its run starts on that turn's model, also when the chat was switched meanwhile (bug-log `held-turn-on-another-model`). A cut turn the bridge does not hold goes on on the model it ran on: each run's `start` stores its model (`SessionEntry.runModel`, kept when the run is cut), recovery sends `resumeOnRunModel` and the gateway reads that model from its own store; the session's pin is not sent and not changed, and the quota share does not re-pick that run (2026-12-25, bug-log `resume-on-another-model`). The ten-minute limit on resume prompts does not count for it (`held-turn-left-in-window`). A heartbeat for that chat waits until recovery's run is in the chat's lane (`heartbeat-ahead-of-recovery`). A prompt that is answered at another address than the cut run waits for the same moment (`letCutTurnGoFirst`): the run that takes the held turn sends its answer to the address of its own prompt (`answer-to-somebody-else`). Recovery counts as pending from the moment in which the start notes the cut runs, for the channels bring prompts before it is scheduled. A prompt waits one minute at most from the scheduling on, and five when a start never comes to that. A Stop of the chat ends the wait, and a prompt that is stopped while it waits does not run. A prompt with the same address goes on at once and may take the turn. A Stop in the first seconds ends the held turn and settles the session, and recovery knows of it at once, before the session store does, also while its call for the run is on its way (`wasRunStopped`, 2026-12-23). A `/stop` on a channel, which looks for a run at work, also ends recovery's run while that waits for its place or prepares itself (`onSessionStop`). A Stop just before the restart is in the worker's record; one that names the old gateway's run counts for the cut turn, and later for the run by which recovery goes on with it (`stop-lost-at-restart`); a new prompt that is at work while that run waits behind it goes on. The answer goes to the channel the question came from (`SessionEntry.runAnswerTo`; the start notes it for every cut run, before a new prompt writes its own), up to twelve hours later. When that channel is not connected yet, the answer waits in the delivery queue (`phone-answer-lost-at-restart`). An answer that is shown stays in the record until its run ends, because the chat stores it only then (`first-answer-lost-at-second-restart`). **Don't regress:** a new way to start a run at boot must wait for recovery (`doesCutTurnGoFirst`), or it takes the held turn first.
  - **A sub-agent's frozen turn is ended, never adopted (2026-12-05, bug-log `restart-frozen-subagent-turn`).** A restart ends every sub-agent run (skill `gateway-restart`: sub-agents are not resumed, their parent dispatches again) and `shouldSkipMainRecovery` skips sub-agent sessions, so no run ever takes a sub-agent's frozen turn, and a kept turn is busy (L2), never evicted: a frozen unit held 607 MiB and a file lock for 26 minutes. The adoption scan (`endCutTurn`, `restart-reattach.ts`) thaws such a unit (SIGKILL when it will not thaw: a frozen cgroup holds every other signal), stops it with `--no-block`, removes its dir like a dead worker's, logs `[reattach] ended <unit> … (session …) source=adoption-scan`, and lists the session in `endedSubagentTurns` of `Symbol.for("openclaw.bridgeReattach")`. The scan covers a crash too (no drain: the unit was still running). A chat's frozen turn is unchanged: kept, listed `pending`, taken by its run. Since 2026-12-23 the scan ends the cut turn of a scheduled job as well, because the cron service starts the job anew (L4c); the turn of a person in the chat of a job is kept (`isTurnOfJob`).
  - **Backstop, log only:** an adopted turn no run took 5 minutes after the scan (`UNCLAIMED_TURN_WARN_MS`) logs one warning per unit, `source=pending-turn-watch`, and stays frozen.
  - **The parent is told (core, `subagent-registry.ts`).** A gateway boot restores the subagent registry while plugins load, long before the startup gate lifts; an ended run's announce used to go at once, fail three times inside the boot (`gateway closed (1006)`, `chat.history unavailable during gateway startup`) and be given up. `initSubagentRegistry({ holdRestoredAnnounces })` now holds every restored run that ended without its announce; `releaseRestoredSubagentAnnounces` sends each once when the gate lifts (`server-startup-post-attach.ts`, `source=gateway-ready`), or at `RESTORED_ANNOUNCE_MAX_HOLD_MS` (5 min, `source=max-hold`). A run without an end gets one before that: `ok` when the row of its chat says that it answered while the last gateway was on its way out, else `SUBAGENT_RESTART_CUT_ERROR`. The release first waits up to 20 s for the bridge's scan; a held run whose session the scan ended is announced as failed with that error; any other, and one whose row says that it answered, keeps the outcome it has. Every restored ended run logs `[subagent-restore] run=… endedReason=… outcome=…`.
  - Anything else keeps the resume prompt.
- **The notice:** L4 invariants. `writeRestartContext` (stop time, the drain's reason) is written by the close handler and read once per boot.
- **The skill (outside this repo, workspace `freeze-thaw` / `gateway-restart`):** manifest of the live chats → `gateway.drain` with the reason → stop the gateway → stop the worker units except the file-transport ones kept for reattach → start (`ExecStartPre` applies a staged build and waits for the model API) → after 60 s, resume by prompt only the manifest chats L4 did not → report, verify the build SHA and that no orphan worker is left (adopted workers are not orphans).
- **The buttons (2026-09-30):** ↻ next to ▶ in the SESSIONS header runs the whole upgrade: tinker-prod-ui `POST /api/rebuild/be` → `scripts/rebuild-and-restart.sh` = develop built on the owner's laptop when it answers (`scripts/laptop-build.sh`, 2026-11-22: ~2.5 min end to end and the Pi's cores stay free; addons fetched for both CPUs, install-script addons of the same version taken from the live build), else `deploy-worktree.sh --dry-run --keep-worktree` here → that worktree's Tinker UI build → stage both (the start hook swaps the gateway, then the UI) → the skill's restart. The colourful ↻ right beside it (the same pill in rainbow; it replaced the topbar's 🎨) rebuilds only the Tinker page and reloads. The workspace skill `tinker-rebuild` starts the same two jobs for an agent (`by=agent`: never skips the skill's restart-loop guard; a page click does). POST needs `X-Tinker-Action: rebuild` (the `isPageCaller` guard). Pages poll every 15 s, so a run an agent starts spins the button and reloads the page when it succeeds. Without the host skill the script falls back to the classic deploy.
- **Hot deploy (2026-09-30: code changes deploy hot from now on):** a deploy is live only when open pages run it. Every production page asks tinker-prod-ui `GET /api/ui-build` which bundle it serves (every 20 s, and when the tab becomes visible) and reloads onto a new one through `requestUiReload` — the SAME path as dev HMR: never on top of a turn in flight, never while the composer is being typed in, a 10-minute ceiling after which only live streaming holds it back. tinker-prod-ui restarts itself (4 s later, `systemd-run --on-active`) after a successful rebuild when its own source changed on disk, and keeps the job's result in `~/.local/state/tinkerclaw/rebuild-<kind>.json` across that restart. Measured before: every UI deploy of the night reached the server and none reached the page, which still ran the bundle of the day before. **Push, and a census (2026-09-30: the skill pushes the refresh itself, so nobody has to reload by hand):** tinker-prod-ui watches `dist/index.html` (fs.watch + a 3 s check) and pushes `event: ui-build` to every open page over the SSE stream `GET /api/ui-events?have=<bundle>`; the page reloads through the same `requestUiReload`. The 20 s poll stays as the fallback. Each stream says which bundle its page runs, so `GET /api/ui-build` answers `pages: {open, onServed, stale}` and skill `tinker-rebuild` ends every run with "Live on screen: N/N open Tinker page(s)" or names the pages still waiting.
- **Every reload and every restart is on the record (2026-10-03: the UI refreshed constantly with no trace of who triggered it or why):** measured over the 48 h to 10-03 06:01, 29 gateway restarts asked for by 11 different chats, terminals and a cron, and 43 page reloads, 15 of which matched no trigger at all. Three changes.
  1. **One reload path that names its cause.** The page reloads itself only through `reloadPage(cause, detail, when)`, the one `location.reload()` in app.ts. It leaves `{cause, detail, when, wait, idle, busy}` in sessionStorage (`tinker.reloadCause`); the first call wins, because `location.reload()` only starts a navigation and a poll firing during the unload would overwrite the real cause. The next load posts it to tinker-prod-ui `POST /api/page-load` (header `X-Tinker-Action: page-load`; cause `new-build` | `rebuild-button` | `hmr` | `manual` | `opened`, a load with no fresh record being a hand F5 or a first open) and shows a 10 s toast naming the build and who asked for it.
  2. **The ↻ buttons no longer reload other pages.** Their status poll used to call `location.reload()` in EVERY open page the moment any run ended, an agent's run too (its 15 s check attaches to those), mid-reply, with no record. Now only the page whose own click started the run reloads, and only onto a different bundle; every other page gets the build through the push and `requestUiReload`'s rules.
  3. **One ledger, `~/.local/state/tinkerclaw/disruptions.jsonl`** (JSON lines `{at, event, …}`, rolled to `.1` at 5 MB). tinker-prod-ui writes `rebuild` start and end (kind, by, requester, origin, reason, status, tookS), `build-push` (bundle, open pages, and its cause: the rebuild running, else the one that ended in the last 10 s, else null for a build made outside the job; a 5-min window booked a hand build 33 s after a full rebuild to that rebuild on its first live day) and `page-load`. `freeze_thaw.py restart` writes `gateway-restart` (requester, reason, drain, downtime, health) and `gateway-restart-refused`. The requester is words a person reads (the Tinker tab of the chat that asked, or the terminal Claude session's name), passed `tinker_rebuild.py` → `/api/rebuild/{fe,be}?requester=` → `rebuild-and-restart.sh --requester` → `freeze_thaw.py restart --requester`; a click is always "Tinker page button". The ui-build push and `GET /api/ui-build` (`lastPush`) carry the same cause. `tinker_rebuild.py why [--hours N]` prints the timeline and a tally per requester.

  Proof, in Chromium against a sandbox prod-ui and the chat-viewport mock gateway, with an agent's frontend rebuild ending while a reply streams: develop's build reloads mid-reply, and its next load can only call that reload "manual"; this build waits for the reply (109 s), reloads once, records `new-build` / `after-turn` with the requester and reason, and the toast is on screen (the `.toast` rule in base.css is new as well: nothing styled it, so every `showToast` landed out of sight). **Not on the record yet:** a restart the gateway's own config watcher makes (no requester; its journal says `config change requires gateway restart (<keys>)`).

- **A pushed build waits for the gateway to answer (2026-10-06: after a rebuild or restart, chats took very long to reload their content).** On a `full` rebuild the staged Tinker page is swapped in by the gateway's start hook, so tinker-prod-ui pushed the new bundle the second the old gateway stopped (06:15:33) and the page reloaded onto a gateway that refused history for 47 s: everything it was showing was gone for a minute. `requestUiReload` and its drain now also wait for `gatewayAnswersHistory()` (connected, and a `chat.history` answered since that connection), so the page keeps its content through the restart and reloads onto a gateway that has just served that history; the ten-minute ceiling still applies and does not wait. Page side of the same report: tinker-ui.md §5.8AH (the moving indicator, the one-second retry during a start, the viewed tab first, the Jev store index).

- **A start's first model catalog (2026-10-06: speed up the gateway restart).** Between `http server listening` and `[gateway] ready` the start runs its sidecars on the same event loop that answers the page. The first `loadModelCatalog` (the page's `sessions.list` or `chat.history`) calls `discoverAuthStorage` → `addEnvBackedPiCredentials`, which held that loop for about 17 s: one env-key lookup per provider (83 here), each rebuilding the provider candidate map from the plugin manifest registry. The `session-locks` store write behind it (659 ms on its own) then held its lock 24–30 s, and ready came about 25 s after listening (07:10). The map is now built once per `addEnvBackedPiCredentials` call and passed to each `resolveEnvApiKey` (240–295 ms for the loop). **Don't regress:** a loop over providers never calls a helper that rebuilds a registry-derived map per item; build the map once and pass it in. Never cache it globally either: upstream rebuilds it per call with parameters on purpose (`0f887662521`), so a plugin installed at runtime is seen. bug-log `env-key-rebuild-per-provider`.

- **Always on:** an `ExecStopPost` drop-in (`freeze_thaw.py sweep-workers`) stops every worker unit when the gateway stops, crashes included, EXCEPT those with a `meta.json` in `$XDG_RUNTIME_DIR/tinkerclaw-workers/`, which the next gateway adopts.
- **Don't regress:**
  - An upgrade restart goes through the skill, never a bare `systemctl restart`; a bare restart still gets the 75 s drain, the notice and the resume, but no reason and no report.
  - A deploy build installs and builds with the tsx disk cache off: `TSX_DISABLE_CACHE=1` in front of `pnpm install` and `pnpm build` in `scripts/deploy-worktree.sh`, which the full ↻ rebuild runs (2026-10-29, `ed7e64b7224d`). Each deploy builds at a new worktree path, and tsx keys every cached transform on the absolute source path, so no later deploy could read an entry; tsx keeps an entry 8-9 days under `${TMPDIR:-/tmp}`, which is RAM on a tmpfs host. Measured read-only on 2026-10-29: the cache held 1.46 GB, and about 95% of a random sample of its files came from deleted deploy worktrees. Keep it a prefix on those two commands, never an export: with no systemd unit, phase 4 starts the gateway from that shell, and the gateway would inherit it. Cost: tsx processes inside one build no longer share cache hits (not measured). Revisit if deploys ever build at a reused path.
  - Never remove the worker sweep, and never let it stop a reattachable unit.
  - Never let the restart notice become a model-visible message again (it would block `continue()`).
  - The drain flag is cleared at server start (`void releaseRestartDrain()` in `startGatewayServer`); left on, an in-process restart holds every new run forever.
  - A writer that merges a session entry it snapshot at run start never writes the lifecycle-owned fields (`status`, `startedAt`, `endedAt`, `runtimeMs`, `lastResumeAt`, `restartResumeToolCallId`; `withoutRunLifecycleFields` in `agents/command/session-store.ts`). The end-of-run writer used to, and a chat resumed after a restart (snapshot while `running`) then stayed `running` after every later turn (live test 2026-09-30).
- see also: failures.md M17 (dangling tool call), M18 (config-reload restarts wait for idle), L6; spec jarvis-icu `docs/superpowers/specs/2026-09-29-seamless-gateway-restart-design.md`.

---

- **Prompts still preparing (2026-10-01; since 2026-12-11 the drain no longer waits for them, bug-log `drain-waits-then-kills`).** A `preparing` participant tracks every prompt chat.send acked until holder C releases it (`onAgentRunStart`, disposition, abort, settle or throw). `drainForRestart` hands every participant a second argument, `othersSettled`, a promise that resolves when every OTHER participant's drain has settled. The runners ignore it. `preparing` settles at the first of: nothing is preparing; a grace after `othersSettled` (`OPENCLAW_RESTART_DRAIN_PREPARING_MS`, default 5000 ms); the budget. It reports what left as `ended`. For each prompt still preparing it logs `restart drain (preparing): UNFINISHED key=… sessionKey=… preparingMs=… — acked, its run never started; the prompt ledger dispatches it again after the restart`, and reports it `unfinished`. The prompt is safe because the ledger stored it at the ack (L4c). Measured before: a prompt acked behind a turn the same drain had frozen can never leave preparation, so each of the three restarts of 12-11 drained its full 600 s, against about 20 s for the runners. A memory flush still does not START while a drain is active (`runMemoryFlushIfNeeded`). **Don't regress:** the line's start up to `preparingMs=<ms>` is machine-read (`restart-lost-prompts.py`, `gateway-stall-look.sh`); the grace must never wait on a run the drain itself holds.
- **A replay names the turn it resumes (2026-10-01, `b646682dc8b`).** `worker.send` records the turn's runId in meta.json; the run that takes a frozen turn carries `resumesRunId` and `resumesTurnStartedAt` on its lifecycle start, text-block breaks and effort events, and the webchat anchors that run's `_watchedFrom` to the frozen turn's prompt, so the gap-fill skips the turn's served rows instead of drawing the answer twice. The first restart after this lands replays meta from the old gateway (no runId) and uses the carried start time only.

### L4c. Prompts owed a reply (the ledger) (2026-12-11)

- **WANT:** after a gateway restart or a machine reboot, every prompt that was accepted gets its answer without anyone typing it again. Bug-log `restart-prompt-debt-in-memory` (failures a, b, c of the three restarts of 2026-12-11).
- **The idea.** A prompt `chat.send` acked is a debt. Before this the debt lived only in process memory (an abort controller, a lane queue, a steer buffer, a follow-up queue), so a stop lost it, and a refusal for capacity was a normal reply that nothing kept. Now it is written down (`src/gateway/prompt-ledger.ts`) and the boot pays what is still owed (`src/gateway/prompt-ledger-replay.ts`).
- **Store.** `<stateDir>/prompt-ledger/`, one JSON file per entry (name: a hash of the prompt key), written through a temp file and a rename, deleted when the entry settles. A file that does not parse is renamed `*.bad` and logged; the others still load. Params above 16 MB of JSON are stored without their attachments (`attachmentsDropped: true`).
- **Entry states.** `accepted` (acked, no run yet) → `started` (its own run began) | `steered` (delivered into the running turn) | `backlogged` (in the follow-up queue) → settled (file deleted), or → `waiting` (refused or failed; tried again at `nextTryAt`).
- **Invariants.**
  1. _Accepted means stored:_ the entry is on disk before the dispatch starts, beside the prompt-key marker in `chat.send`. Never stored: `dispatchAgent:false` probes, the sessions boot recovery skips (sub-agent, cron, ACP, `temp:*`), guard Allow taps (`pending-allow-*`: a grant comes from a person's tap, never from a replay), and the ledger's own catch-up messages.
  2. _Settled means answered or ended by a person:_ a run carrying the key ends with a reply and no error (`answered`, or `silent` when that turn ended silent after its tools, below); the owner presses Stop (`chat.abort`, or a typed stop, on a channel too); the queue policy drops it. A Stop that names a run settles that run's prompts; any other settles all that its chat is owed but the prompts that wait for a model, which the chat was told are kept (`kept`; 2026-12-23, bug-log `stopped-prompt-sent-again`). A compaction, a steer and the restore of a checkpoint end the run at work through `chat.abort`, too, but nobody has pressed Stop: what waits for its own next try stays. A refusal for capacity never settles: the entry becomes `waiting`. A run error (a failover, a timeout) or an abort that was not the owner's (a shutdown) becomes `waiting` only when a restart touched the prompt: the ledger had re-dispatched it, or it failed while the gateway was draining or closing, or within 15 minutes of the boot (`PROMPT_LEDGER_BOOT_WINDOW_MS`, process uptime, not wall time). Then it is retried for failures at most 6 times (`PROMPT_LEDGER_FAILED_RETRY_MAX`) and settles `failed` after that. A local model whose computer does not answer is retried with or without a restart, and is not a failure in this count: its prompt waits for that same model (2026-12-21). Any other failed turn with no restart near it settles `failed` at once: its error is in the chat, as before the ledger. Without this bound an ordinary error (a context overflow, a bad model id) was re-run about 100 times in 24 hours (review 2026-12-11). A session a person deleted or reset owes nothing: `endSessionTurns` (session-reset-service.ts) settles its entries `session-reset` before it aborts their turns, except the runs it leaves alone (a typed `/new`'s own prompt).
  3. _The transcript is the proof:_ before any re-dispatch, a key whose user row is followed by a completed assistant turn is settled, not sent. This is what makes a replay safe after a stop at any point, including a prompt recovery already resumed and finished. A row belongs to the last key marker before it, so a run whose row would fall to a prompt that waits behind it writes its own marker first (2026-12-23, bug-log `waiting-prompt-taken-for-answered`).
  4. _One re-dispatch per entry per boot,_ recorded on disk (`replayedAt`, `bootId`) before it is sent.
  5. _No clock decides:_ order is `seq`, presence is the file, proof is the transcript. Even expiry counts the retry delays actually waited, not wall time (the host has no RTC battery).
- **Who settles what.** Its own run: `chat.send`'s final / error exits. Steered: the end of the turn it was steered into (the reply operation registered at the steer; completed → settled, failed or aborted for a restart → waiting, aborted by the owner → settled). Backlogged: the follow-up run whose `promptKeys` name it; from the start of that run the entry is `started` with its id (`noteTurn`, 2026-12-23). A catch-up: its own end settles every prompt it quoted. A turn started by the `agent` call (recovery's resume, a subagent announce, a wake) registers no reply operation: `chat.send` names that run as the host (`agentHostRunId`), and its answered end settles what was steered into it (`agent.ts`, 2026-12-20). A failed `agent` run settles nothing; the next boot pays its prompts.
- **A turn that ended silent after its tools (2026-12-24, bug-log `silent-tail-settled-answered`).** A turn can narrate, run tools and then write only the silent token. Its text is not empty (the narration is in it), so until this it settled `answered` and every reader took the narration for the answer. The tinker bridge now says it on the turn's `final-text` lifecycle event (`silentAfterTools: true`, `tools: N`; `decideChannelReply` verdict `silent`, webchat runs only: a chat-channel run has its own stamp, and a run with no channel, such as a cron job that delivers nowhere, ends silent by design). `watchSilentEnds` (prompt-ledger-replay.ts) hands it to the ledger before the run ends: the run's own prompt, what was steered into it and what a catch-up quoted settle `silent`, and so does a queued prompt, through its reply operation. `silent` is as final as `answered`: the file is gone and no boot sends it again. `promptLedger.status` lists the chat in `silentEnds` until its next turn starts or a person resets it. Readers: `openclaw-ticket.mjs sweep` and `list` (`⚠ ended silent after N tools`) and `wake-on-finish.mjs` (the wake says it and never quotes the narration). **Don't regress:** a reader that waits for a prompt must take `silent` as finished, not only `answered`.
- **Boot.** After the main-session recovery pass ends (or 120 s after scheduling), per session in `seq` order: settle what the transcript proves answered; wait until the session is idle and recovery has no resume pending (poll 5 s, at most 30 minutes, then leave the entries `waiting`); then prompts whose key has a user row in the transcript are quoted, word for word and numbered with their time and sender (owner, ticket wake, long job, decisions panel, background turn, told apart by key prefix), in ONE message per session that starts `[System] The gateway restarted at HH:MM.`, key `ledger-catchup-<bootId>-<hash>`. After it, and after the session is idle again, a prompt with no such row (it never started, or it was steered and never written) is sent again as itself, same key, same params. The `[System]` start is what keeps the Tinker page from drawing it as the owner's prompt (bug-log `injected-prompt-shown-as-his`). A started prompt with attachments is sent again as itself.
- **Same key past the duplicate guards.** `chat.send` answers a known key `status:"ok"` without a run (dedupe cache, and the transcript marker since 2026-09-08). A ledger re-dispatch arms a one-use pass in process memory (`allowLedgerRedispatch`) before its loopback `chat.send`; no wire parameter reaches it, and the in-flight guard still applies.
- **Retry.** A retry's catch-up starts `[System] These prompts were accepted and got no answer` and does not claim a restart. 1, 2, 5, 10 minutes, then every 15 minutes; when the delays waited exceed 24 hours the entry settles `expired` with a warn line. For a local model's dead computer: at least every 2 minutes, for 7 days (`PROMPT_LEDGER_LOCAL_HOST_*`). Before each retry: the transcript check (since 2026-12-23 only an answer that came after the last try counts, because the one before it was for the turn that the prompt had been typed into), then the duplicate check (a LATER user row with the same text that got an answer: the owner sent it again by hand; settled `duplicate`; "later" is the position of the key's marker, never a clock).
- **Capacity refusal (failure c).** `get-reply-run.ts` calls `onPromptRefused({reason:"no-capacity", pair})`; when the caller kept the prompt, the text says "This prompt is kept and will run by itself when a model can serve." The callback answers `"again"` when every kept entry was already waiting for capacity; the refusal then says nothing, so a prompt that waits a night for a model puts that line in its chat once, not at every retry. It is a callback, not a `PromptDisposition`: that union is mirrored on the chat wire and the Tinker page reads it.
- **Recovery and the ledger on one chat (2026-12-11).** Recovery resumes a turn the stop froze; the ledger pays what recovery did not. A frozen first turn has no keyed row in the transcript, so the boot replay also settles a carried `started` / `steered` entry when this boot's recovery resumed the session and its newest turn is a completed answer (`settleResumed`, log line `resumed turn answered N entries`). bug-log `ledger-resumed-turn-paid-twice`. Since 2026-12-20 a resumed run names the frozen run it takes on its lifecycle start (`resumesRunId`, tinker bridge). `noteResumed` moves the frozen prompt and what was steered into it onto that run, on disk: its answered end settles them even after the boot replay parked them `waiting` (session busy for 30 minutes), the resume after a second restart finds them again, and the owner's Stop on it settles them (bug-log `ledger-resumed-turn-paid-twice`, second and third causes). Where nothing was frozen, recovery's run goes on with the cut prompts by a message, and a Stop that names it settles them as well (`cutPrompts`): those that had a run, and those that were steered into one. A prompt that no turn had taken yet waits behind recovery's run and stays. Since 2026-12-23 the end event that says `answered` settles those with a run of their own at once (`settleEndedResume`): a restart that waits for the turns at work goes as soon as the last one has answered, before its run is quite over, and the next gateway sent such a prompt again (`resumed-prompt-sent-again`). One that was typed into the cut turn can have waited in the memory of its worker for the end of a step, and nobody had read it: the answer of the run that goes on settles it only when the model knew it (`wasRead`, `typed-in-prompt-lost-at-restart`). Claude's own file tells that: what came to it since the prompt was last sent, and what of it the model has got (`cameIn`, `src/infra/bridge-reattach.ts`). For every other provider the chat's file tells it. The ledger looks there for the words that the turn was given (`steeredAs`), not for those that the user sent: the gateway puts a time in front of them, takes out a "/think high", and makes "(System)" of "[System]". Else it is sent behind that run, like any prompt without an answer; so is one that a killed gateway had not handed over to a worker that lives on. And a turn that this stop has cut ends as `aborted`, also when the bridge says so in the text of its answer. A restart in the same process counts as any other (`carryPromptsOver`).
- **Fractal turns (2026-12-13, bug-log `fractal-state-live-only`).** A Fractal prompt (`agent:<id>:fractal:<P>`, key `fractal-<P>`) is stored like any other since 2026-12-13; before, it was exempt, and a cut Fractal got the generic resume, which a fork cannot act on. The boot replay never quotes a `fractal:` session into a catch-up: it re-sends the Fractal's own prompt with its own key and writes a `resent` row to `data/fractal/decisions.jsonl` (`noteFractal`, set only in `defaultDeps`). Main-session recovery never resumes a `fractal:` session: `settleCutFractal` marks it failed without `abortedLastRun`, sends nothing, and writes a `lost` row when the ledger does not hold `fractal-<P>`. The page then fires that Fractal again once (Tinker page optic, Fractal state of every prompt). **Don't regress:** no generic resume and no catch-up quote into a `fractal:` session.
- **Cron runs and sub-agent runs a stop cut (2026-12-11).** Neither is in the ledger. A cut cron run is run once more by the cron service 90 s after the start (`restart-rerun.ts`, bug-log `cron-run-cut-by-restart`). The service knows a cut run by `runningAtMs` alone, so it must not store the end of a run that the stop has cut: `runCronIsolatedAgentTurn` calls every end without an answer cut while the gateway goes down (`cutByRestart`, `cron/going-down.ts`; not one that the user has stopped, nor the failure of a one-shot, which has a retry of its own, nor a job in a chat of its own choice, which recovery resumes). The service starts no job in that time, also none that waited behind the cut one: they stay due, and the next gateway catches up on them. The one more run of a cut job is claimed when its place in the cron lane has come, so a restart while it waits behind another job finds it still owed (2026-12-23, bug-log `cut-job-filed-as-done`). A run that began under the gateway before, in the same process (`gatewayNumber`), is cut too when it ends without an answer (`cut-run-ends-after-the-next-start`). A cut sub-agent run is NOT resumed: the boot ends it at once as cut by the restart, its row reads `failed`, its parent gets one announce that names the restart, and `agent.wait` on it answers at once with that error (bug-log `subagent-run-killed-by-restart-stays-running`). When that announce goes to a session that is not the run's chat and not a sub-agent (a headless spawn, requester `agent:main:orchestrator`), or the run was pruned because its row was gone, the release also sends the run's `chatSessionKey` one `⟦AGENT:⚠ Restart cut⟧` message per chat (`subagent-restart-cut-notice.ts`); a `running` row younger than 48 h is never evicted by entry maintenance (bug-log `subagent-cut-by-restart-parent-not-told`). Sub-agent survival is an owner decision.
- **Ticket wakes (2026-12-11, bug-log `ticket-wake-dies-with-its-process`).** A ticket's wake is a transient unit `ticket-wake-<id>` whose duty is recorded in `<state dir>/ticket-wakes/<unit>.json` before it starts. The record is erased only by a delivered wake (the gateway acked it) or the watcher's own timeout. `openclaw-ticket.mjs rearm` (at `gateway_start`, and once per boot through `ticket-wake-rearm.service`) starts every record whose unit is gone. A re-armed watcher reads the transcript against the original arm time (`--armed-at`). The watcher adds `queuedTold` to the record, the waiting prompt it told the root of, so the next one does not tell it twice. **Don't regress:** the record is written before `systemd-run`; a kill must never delete it; an unacked wake must not exit 0; the unit has no `Restart=` (exit codes 3, 4 and 5 are ends, and only a record that is left is armed again).
- **Instrument.** `promptLedger.status` (READ): counts by state, the open entries, counters since boot (accepted, settled by outcome, waiting, re-dispatched boot/retry, catch-ups, bad files), and the chats whose last turn ended silent after its tools (`silentEnds`: chat, run, tool count, time; in memory, at most 200). Log lines start `[prompt-ledger]`: `accepted`, `settled … outcome=`, `waiting … reason=`, `boot: N entries`, `re-dispatch key=… source=boot|retry`, `catch-up session=… prompts=N`, `boot replay complete: …`. `OPENCLAW_PROMPT_LEDGER=0` turns the replay and the retries off (entries are still written).
- **Not covered (other front doors):** prompts sent through the `agent` RPC (its runs report their end since 2026-12-20, so what they carry settles), channel inbound (WhatsApp, Telegram, …), sub-agent announces, and a draft never sent from the composer (the ledger starts at the ack). See the lane report `ledger.report.md`.
- **Don't regress:** never settle on a refusal, nor on an error a restart touched before its retries are used up; never dispatch without the transcript check; never let a client-settable parameter skip `chat.send`'s duplicate guards; never decide with a clock comparison.

## L5. chat.send run (single turn)

**Entity:** one `chat.send` RPC invocation, identified by `runId`.

```mermaid
stateDiagram-v2
  [*] --> accepted
  accepted --> dispatched: dispatchInboundMessage fire-and-forget
  dispatched --> streaming: tinker-bridge spawns / pi-agent-core streamFn
  streaming --> streaming: state="delta" broadcasts
  streaming --> finalizing_ok: lifecyclePhase=done
  streaming --> finalizing_error: lifecyclePhase=error OR surface_error
  streaming --> aborted_ext: chatAbortController.abort (user /stop, gateway shutdown)
  finalizing_ok --> broadcast_final: emitChatFinal jobState="done"
  finalizing_error --> broadcast_error: emitChatFinal jobState="error"
  aborted_ext --> broadcast_aborted: emitChatFinal jobState="error" (errorKind=aborted)
  broadcast_final --> cleanup: agentRunSeq.delete + chatAbortControllers cleanup
  broadcast_error --> cleanup
  broadcast_aborted --> cleanup
  cleanup --> [*]
  Note right of broadcast_final: BACKSTOP (FORK 2026-05-10):<br/>chat.ts .then() also fires<br/>broadcastChatFinal when<br/>agentRunStarted=true. Idempotent<br/>via agentRunSeq.delete.
```

**Invariants:**

- Every `runId` ends in a broadcast with `state ∈ {final, error, aborted}`.
- `agentRunSeq` map is the source of truth for run sequence numbers; `delete` is the cleanup signal.
- **Who may stop a run (`chat.abort`).** An admin, the run's own connection or its paired device, or, since 2026-12-17, the session that spawned the run's session: the caller passes `requesterSessionKey`, and the run's session entry has it as `spawnedBy` or `chatSessionKey`. The second field matters because a spawn made without `--parent` gets the shared headless sink as `spawnedBy`. The links compare as stored; the requester also by its canonical name, but only when its session exists. Anyone else gets `unauthorized`. Owner decision 2026-12-17, after a ticket's three stops of its own GPT worker were refused at 11:44. A run id that this gateway does not know can be from before a restart: the Stop then goes to the run by which recovery goes on with that chat's cut turn, under the same rules (`goesOn` in `chat-abort.ts`, 2026-12-22, bug-log `stop-lost-at-restart`).

**Open follow-up:** unify the lifecycle path (`server-chat.ts:emitChatFinal`) and the backstop path (`chat.ts:.then() broadcastChatFinal`) into a single emitter. Today they coexist as defense-in-depth; ultimately one should call the other.

---

## L-PROMPT — One user prompt, from keystroke to answer (client lane)

**Status:** DEPLOYED (FORK 2026-08-28). **The state diagram moved out on 2026-09-25** (this entry re-verified against the wave-0924 tree at `5dea8d5fc15`). prompt-queue.md §2 is now the ONE state machine of a pending prompt, SAVED to LOST, with one owner and one indicator per state. U2 landed on 2026-09-24, so `tinker-ui/src/prompt-state.ts` derives exactly §2's thirteen state names (`PromptStateName`) and msg-order.ts `promptBubbleMarks` paints them: §2 is the implemented machine, not a target. It is not redrawn here, because two drawings of one prompt are two opinions about it (PQ-2), and the drawing this entry carried until then had fallen behind the code on six edges (listed under "Edges" below). What stays here is what §2 does not own: the CLIENT's placement choice (deferral), the ordering guarantees around `send()`, and the five activity indicators.

L5 above is the SERVER's view of the same turn, keyed by `runId`; this is the BROWSER's view of the same act, keyed by `_clientMsgId`. They meet at `chat.send`.

**Entity:** one user prompt in `tinker-ui`, identified by the single `clientMsgId` minted in `send()` (`tinker-ui/src/app.ts`) and reused as the outbox id, the bubble id and the gateway `idempotencyKey`.

### The distinction this entry exists to make

"Queued" was one word for two orthogonal facts, and every bug in this area came out of the confusion:

|                       | question                                                                                                          | who owns the answer                                                                                                     | surface allowed to paint it                                                                                                                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DEFERRED**          | _where is the bubble stored?_ — held out of `messages[]` so the running turn's later bubbles cannot land above it | the CLIENT (`pendingQueuedSends`, gated by `shouldQueue`)                                                               | placement only: the bubble TRAILS. Since U2 the badge is never the deferral's. prompt-state.ts derives it from gateway facts: ACCEPTED (no badge, not dimmed), BEHIND (grey "waiting for the current turn", dimmed), STEERED (committed in place) |
| **transport backlog** | _is the server holding the text unprocessed?_                                                                     | the SERVER (`queueDepth` in diagnostics, process-wide; per prompt since G5, the `sessions.list` row's `pendingPrompts`) | a server-sourced surface, or nothing. Since U3 and U4 that surface exists: BEHIND "waiting for the current turn", from G2's `backlogged` disposition or a `pendingPrompts` entry in state `behind`                                                |

**`chat.send` is not gated by the deferral decision.** It fires on every send, deferred or not. Therefore a client-side "queued" bubble NEVER means "your words are still in your browser" — it means only "this bubble is parked below the fold". A surface that reads DEFERRED and says _queued_ to the user is asserting a transport fact it does not hold, which is why "it says queued while it is obviously the one being processed" was a truthful bug report and not a race.

_Nobody has this but your browser_ is a third, genuinely different fact, and it must never be styled like either of the others. Since U2 it is not a flag. It is `_promptState.transport`: `rejected` derives UNSENT (amber, dashed, `not sent · retrying`), and replays exhausted at `OUTBOX_MAX_ATTEMPTS` derive LOST (amber, solid, `not in history`). msg-order.ts `isBrowserOnlyPrompt` reads it (prompt-queue.md §3.2).

### The lifecycle lives in prompt-queue.md §2

Read §2 for the states and §6.1 for what each one shows. Until 2026-09-25 this entry drew the lifecycle under other names. The map, for anyone reading an older commit, test or comment:

| this entry's old state   | prompt-queue.md §2                                             | what changed                                                                                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `composed` → `protected` | SAVED                                                          | nothing: the outbox and journal writes still precede the first `await`                                                                                                                                       |
| `echoed` / `deferred`    | not a state: a PLACEMENT                                       | §1: "Deferral is not a seventh fact. It is a placement choice." Its release rule is edge 1 below                                                                                                             |
| `in_flight`              | SENDING                                                        | nothing                                                                                                                                                                                                      |
| `accepted_pending`       | ACCEPTED, then PREPARING, STEERED or BEHIND                    | the gateway REPORTS which (G2 `disposition`, G5 `pendingPrompts`), so the UI no longer guesses (PQ-8)                                                                                                        |
| `accepted_live`          | RUNNING                                                        | nothing                                                                                                                                                                                                      |
| `answered`               | ANSWERED                                                       | the prompt's OWN run `final` records it (app.ts `notePromptTerminal`) and, since 2026-10-01, stamps `answeredAt` on the outbox entry (`markAnswered`), so neither the live bubble nor a reload calls it LOST |
| `undelivered`            | UNSENT, then LOST once `OUTBOX_MAX_ATTEMPTS` replays are spent | the second lane is gone (U2), and the replay key was drawn wrong (edge 4)                                                                                                                                    |
| `stranded`               | LOST, derived                                                  | edge 2                                                                                                                                                                                                       |
| (not drawn)              | RETRYING, FAILED, CANCELLED                                    | edges 5 and 6                                                                                                                                                                                                |

### Edges the old drawing had missing or wrong, as implemented at HEAD

1. **The deferred release is KEYED, not session-wide (U3, `7a86de80b48`; PQ-7, contradiction C2).** The old edge `deferred → echoed: settleQueuedSession on THIS session's turn end` released every deferred prompt of the session on ANY terminal, including the early `final` that a steered or backlogged prompt gets for its own key while the host turn still runs. queued-sends.ts `chatTerminalScope` now decides ONCE which entries a terminal names, and `settleQueuedSession(…, scope)` releases only those:

   | the event                                                                                            | scope     | releases                                                                                                         |
   | ---------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------- |
   | `final` with `disposition: "steered"` (G2)                                                           | `prompt`  | only the entry whose `_clientMsgId` is its `runId`, committed in place: it IS part of the running turn now       |
   | `final` with `disposition: "backlogged"` (G2)                                                        | `prompt`  | nothing: the BEHIND prompt keeps trailing                                                                        |
   | a follow-up run's `start` on the `followup` stream (G3 `promptKeys`), and every terminal of that run | `linked`  | exactly those keys. The start commits them, so the answer streams UNDER its prompt                               |
   | any other `final`, `error` or `aborted`                                                              | `session` | every entry of the session: the old rule, kept for an old gateway and as the fallback when a link frame was lost |

   A released entry is committed on the viewed tab and dropped on a background one, where the transcript is authoritative. Known limit (queued-sends.ts): two prompts backlogged behind the SAME turn are both released by that turn's terminal, so the second is drawn above the first one's answer.

2. **`stranded → surfaced` is implemented, as a derived LOST (U4, `5c4118d6eb5`; closes C4).** `strandedQueuedEntries` had no caller. Its caller is now app.ts `strandedPromptIds`, which hands it the viewed session's OUTBOX entries, not `pendingQueuedSends`. Its verdict is one input to prompt-state.ts `gatewayHolderFacts`, and since 2026-09-25 only the FALLBACK one: a session row that carries G5's `pendingPrompts` backs LOST from the key's absence there plus this page's own idleness, with no age bound. Either way LOST also needs the prompt acked, a row read after the ack with `run.live` false, and a transcript read after the ack that did not prove it. The derivation runs on the one activity clock and is display-only (done-signals.md, R2a corollary): it clears no run, settles no queue and sends nothing.

3. **"Retry offered" is real now (U4).** The old `in_flight → undelivered: … retry offered` promised a control that no code drew (C7). A LOST prompt now carries **Resend** and **Dismiss** on its bubble (PQ-12). Resend (`resendLostPrompt`) is a NEW prompt through `send()`: a fresh key and a fresh bubble, linked by `retryOf`. The old entry is retired through the journaled Dismiss only once the new copy is on disk. Dismiss (`dismissLostPrompt` → outbox.ts `dismissOutboxEntry`) is the only retirement without a proof that the owner can ask for (the store's own limit sheds too, PQ-9), and the journal keeps the text.

4. **The automatic replay reuses the ORIGINAL key.** The old `undelivered → in_flight: retry - same bubble id, FRESH idempotencyKey` had the key wrong. UNSENT → SENDING is the outbox's replay tick: the SAME entry and bubble under `idempotencyKey: entry.id`, after a 15 s grace (`OUTBOX_REPLAY_GRACE_MS`), at most `OUTBOX_MAX_ATTEMPTS` (8) times, and only for an UNACKED entry, because the gateway's dedupe must recognise it. A FRESH key always means a NEW prompt (a ladder fire, a Resend): re-sending an ACKED key would only echo the finished run (`65ba434b5c9`). Since `c801f804a65` an entry whose own run was stopped (`cancelledAt`) is never replayed either.

5. **The retry ladder's edge creates an outbox entry (U5, `eac696e809b`; closes C8).** RETRYING → SENDING: `retryLastTurn` first writes the fire's outbox entry and journal row, synchronously (outbox.ts `enqueueLadderRetry`: a fresh key, and `retryOf` = the prompt the owner typed). It then draws the fire as its own user bubble and sends it through `resendOutboxEntry`, the one outbox send path, which also applies the preamble the raw ladder text used to skip. A transport failure no longer climbs the ladder: the fire is UNSENT, and UNSENT belongs to the outbox (PQ-3). Known limit: "stop retrying" ends the LADDER, not a fire that is already UNSENT.

6. **CANCELLED edges, one terminal each (PQ-6).**
   - **Stop.** An `aborted` whose `runId` is the prompt's own key records CANCELLED (queued-sends.ts `ownRunTerminal`). The FIRST own-run terminal stands, so a stop that lands after the `final` never rewrites ANSWERED. Since `6186bbdaf5a` the stop is also stamped on the outbox entry (`markCancelled`), so a reload re-draws CANCELLED, not LOST with a Resend of the prompt the owner just stopped.
   - **`sessions.delete` and `sessions.reset`** end every pending turn through `endSessionTurns` (G1, `3b0ef8e7b5e`; prompt-queue.md §6.2): one `aborted` per chat run and per backlogged prompt key.
   - **A `/new` or `/reset` TYPED in chat** (`ae8261ea05d`, `b5dbfc9d573`). chat.send has no command fast path, so the command dispatches at once while the old turn runs on. `initSessionState` now awaits `endTypedResetSessionTurns` (src/auto-reply/reply/session.ts) before it rotates the sessionId. That calls the same `endSessionTurns` with `reason: "session-reset"` and `exceptRunIds` set to the command's own runId, so each prompt of the old session gets its one terminal and the command's own chat.send keeps its own.
   - **Still open.** A stale-session rollover (idle or daily expiry, no command) clears the old backlog with no terminal. A reset with no chat-run state (TUI, ACP, or a typed reset that arrives on a channel) ends the run but only counts its backlog (`unannouncedBacklog`). A gateway restart loses the in-memory follow-up queue. A Tinker prompt caught in any of these is derived LOST (edge 2), with Resend and Dismiss, and no terminal announces it (failures.md M22).

**Invariants:**

- **PROTECTED precedes every yield.** The outbox write, the journal write and the one `clientMsgId` all happen before the first `await` in `send()`. Everything downstream is recoverable because of this, and it is why the 2026-08-26 crash cost seconds rather than the prompt itself.
- **ECHO IS SYNCHRONOUS AND UNCONDITIONAL.** A prompt is drawn (committed to `messages[]`, or deferred to `pendingQueuedSends`) on the same task that cleared the composer — never after a network round-trip. The composer's keydown handler does not `await send()`, so a throw inside `send()` blanks the box regardless: **any exception on this path costs the user their text on screen.** The deferral decision is therefore wrapped and fails safe to _not deferred_ — cosmetic misordering beats a prompt that vanishes.
- **DEFERRED never gates transport.** `chat.send` sits outside every deferral branch. Moving it inside would convert a rendering choice into a delivery choice, which is the bug class this whole entry documents.
- **One prompt, one bubble.** The outbox backstop re-injects from disk only for ids absent from BOTH `messages[]` and `pendingQueuedSends`; de-duplicating against `messages[]` alone paints a second, amber copy of every deferred prompt within 5 s. A retry-ladder fire (U5) and a Resend (U4) do not break this rule: each is a NEW prompt with its own key and its own bubble, linked to the original by `retryOf`.
- **Deferral is per SESSION, not per tab.** Every deferred entry carries `_queuedSession`; the render filters by it and the drain keys on the session whose turn ended, not on the tab being viewed (2026-06-08). Its RELEASE is per PROMPT wherever the gateway names one (edge 1, U3). The session-wide release survives only as the old-gateway rule and the fallback for a lost link.
- **ACK IS NOT DURABILITY.** The outbox entry is retired only when `chat.history` proves the turn, never in the `chat.send` `.then()` (2026-08-24). An entry retires by keyed transcript proof or by the owner's journaled Dismiss; only the store's cap or a full browser storage can drop one otherwise, and each loss is reported (PQ-9).

### The five activity indicators

The architect's rule (2026-08-28): **all five light from the moment the prompt is sent until the answer arrives** — i.e. across ACCEPTED / PREPARING AND RUNNING (prompt-queue.md §2), not from the first model token. They are deliberately synchronized for user simplicity, even though the models panel is strictly speaking naming a model that has not started computing yet.

| #   | surface                   | trigger membership                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | chat thinking pill        | `repaintActivitySurfaces()`                                                                                                                                                                                                                                                                                                |
| 2   | tab glow                  | `repaintActivitySurfaces()`                                                                                                                                                                                                                                                                                                |
| 3   | sessions-panel row        | `repaintActivitySurfaces()`                                                                                                                                                                                                                                                                                                |
| 4   | models panel              | `repaintActivitySurfaces()`                                                                                                                                                                                                                                                                                                |
| 5   | recipes / prefrontal tree | `repaintActivitySurfaces()` since 2026-08-28 (before that, a sibling call in `activityTick`) — but still the only one that never consults `resolveSessionRunState`: it derives from the raw `activeRuns` map (`scopedActiveRuns`), so it carries no freshness bound and no server lane. One trigger, not yet one predicate |

**The consequence the architect accepted, and the condition attached to it:** because all five light during the pre-model window, **AUTO model selection must stay fast.** The synchronization is only honest while "which model?" is a cheap decision. **If model selection becomes materially more expensive — a routing call, a scoring pass, a negotiation — the (models, recipes) pair must be dissociated from the (chat, tab, sessions) trio,** so the first three keep meaning _your turn is being worked on_ while the last two go back to meaning _this specific model is computing_. That dissociation is NOT implemented today; this note is the trigger condition for building it.

**2026-10-05 — the trigger fired for the chat, and this is what changed.** THALAMUS made Auto's choice a scoring pass, and the owner reported the result: the UI first drew the last model used, then silently recoloured the whole line when Thalamus chose a different one. The split now in force: LIVENESS still lights at send on every surface (pill, tab, row, unchanged); the MODEL NAME on the chat's surfaces (the pill's name, the answer rail's colour, logos and hover name) waits until the turn names its model (L-RAIL below, `app.ts inFlightTurnModel`). Read from the code while doing it (not observed on screen): the models-panel count has no input during an Auto pre-model window (no client run, and `run.live` is false), so the sentence above about it naming "a model that has not started computing yet" would hold only for a pinned send (the provisional run). Still open: the tab glow, the session-row glow and the models-panel count take `resolveSessionRunState`'s model, which falls back to the session row (the previous turn's model in Auto) when the client holds no evidence of the run; the gateway-side fix is named in tinker-ui.md §5.8X2.

---

## L-RAIL — the answer rail of one run (client lane, 2026-10-05)

**Status:** DEPLOYED (2026-10-05 rule live in build `7701dc3d8e3`, 2026-10-06 03:54); the 2026-10-06 amendment (TURN TIMING never railed) live after the next tinker-ui build. **Entity:** one run of the chat (the rows between two prompts, tinker-ui.md §5.8b) and the rail `chat-units.ts` draws beside the units of it a MODEL wrote. A TURN TIMING block is never one of them (2026-10-06): it is the browser's and the gateway's measurement of the turn. **Owner of the decision:** `chat-rail.ts runRailState`, fed by `app.ts chatRunRail`. **Visual language:** tinker-ui.md §5.8X2.

```mermaid
stateDiagram-v2
  [*] --> none: run holds no unit a model wrote (empty, or only its TURN TIMING block: no rail, no room)
  none --> pending: last run, turn in flight, a model-written unit exists, model not named yet (text before any start event)
  none --> painted_named: last run, turn in flight, first model-written unit, model already named (the usual path)
  pending --> painted_named: the turn names its model (lifecycle phase:start, effort event) — same repaint as the pill
  painted_named --> painted_named: failover phase:start names another model (a real change, never a guess)
  painted_named --> settled_named: turn ends; the model stays remembered per run id (railModelByRun) and on the block (_phaseRunId)
  pending --> settled_none: turn ends without naming a model and nothing a model wrote
  none --> settled_named: settled run, its rows name the model (stored row model, or a run id the table remembers)
  none --> settled_guess: settled run a model wrote into, no row names it (previous run, then session)
  none --> settled_none: settled run with no answer (gateway notice, or the TURN TIMING block alone)
  settled_named --> [*]
  settled_guess --> [*]
  settled_none --> [*]
```

**What each state draws:**

| state                            | `.turn-seg` room (20 px left, 18 px caps) | line, logos, colour, hover name | pill (same repaint)        |
| -------------------------------- | ----------------------------------------- | ------------------------------- | -------------------------- |
| `none`, `settled_none`           | no                                        | no                              | —                          |
| `pending`                        | yes (`PENDING_RAIL`, `.is-pending`)       | no                              | pending label or "working" |
| `painted_named`, `settled_named` | yes                                       | yes, the named model            | the same model's name      |
| `settled_guess`                  | yes                                       | yes, the guessed model          | —                          |

**Invariants:**

- **No guess while the turn is in flight.** The last run's rail, while `viewedTurnInFlight()`, is `inFlightTurnModel()` or pending. Never the previous run's model, never the session row's (the row keeps the previous turn's model until the gateway persists the new one at run end, `session-usage.ts`).
- **One answer for the pill and the rail.** Both read `inFlightTurnModel()`; lifecycle `phase:start` writes the run table and then calls `updateChat()`, which repaints both units in one pass.
- **The room never moves.** Pending and painted rails have the same box, so every unit of the run stays put when the colour arrives. The one remaining shift is a turn that ends with nothing a model wrote and no named model (`pending → settled_none`): the room is given back.
- **TURN TIMING is never railed (2026-10-06).** Its unit is skipped (`chat-units.ts timingKeys`), the logos bracket only the model-written units, and a block between two of them leaves a gap in the line. So the block sits flush under its prompt from its first paint to the end, and no line ever appears beside it.
- **A painted rail is not repainted with a different model** except by a later `phase:start` for the same run (a real failover). `railModelByRun` and the block's `_phaseRunId` keep the settled run on the model the live run showed.

**Code:** `tinker-ui/src/chat-rail.ts` (`runRailState`, `answeringModel`, `namedModel`, `PENDING_RAIL`), `tinker-ui/src/chat-units.ts` (`runRail(rows, prev, tail, prompt)`), `tinker-ui/src/app.ts` (`chatRunRail`, `inFlightTurnModel`, `viewedRunsForIndicator`, `viewedTurnInFlight`, `closePreModelWindow(runId)`). **Tests:** `chat-rail.test.ts` ("runRailState", "namedModel", the TURN TIMING cases), `chat-units.test.ts` (the `tail` flag, the pending rail; 2026-10-06: the rail opens below TURN TIMING, a block-only run asks no resolver, a block after the answer sits outside the rail). **Sequence:** flows.md F-TURN-MODEL.

see also: prompt-queue.md (§2 IS this prompt's state machine; §4 the gateway holders of "live"; §5 the PQ principles these invariants answer to), done-signals.md (owns which signal wins when they disagree, row 10 for a disposition `final`, and the R2a rule that a predicate clears nothing), architecture.md (the ONE PREDICATE · ONE TRIGGER · ONE CLOCK · ONE STATE SET row for UI session-activity indication), turn-latency.md (owns the measured cost of the pre-model stages), tinker-ui.md (owns the visual language of the three bubble lanes), bug-log.md (the 2026-08-26 incident this entry was written from).

---

## L6. Restart-deferral drain (task freshness gate)

**Status:** DEPLOYED (FORK 2026-07-21, `aec445bfbb` + `dbfc255cbe`). last_verified 2026-07-21.

**Entity:** one reconciled queued/running `TaskRecord`, as seen by the gateway restart/reload drain (`waitForActiveWorkBeforeChannelReload` and the restart gate in `src/gateway/server-reload-handlers.ts`).

**Code:** `getRestartBlockingTaskSummary` in `src/tasks/task-registry.maintenance.ts`; consumed by `getActiveCounts` in `src/gateway/server-reload-handlers.ts`.

```mermaid
stateDiagram-v2
  [*] --> active: reconcile pass keeps task queued/running
  active --> fresh_blocking: now - (lastEventAt ?? startedAt ?? createdAt) < RESTART_BLOCKING_TASK_STALE_MS (10 min)
  active --> stale_ignored: silent >= 10 min on the same freshness reference
  fresh_blocking --> vetoes_restart: blocking++ → getActiveCounts totalActive
  stale_ignored --> still_displayed: getInspectableTaskRegistrySummary untouched — shows as running everywhere
  vetoes_restart --> [*]: gateway restart / channel reload deferred until fresh work drains
  still_displayed --> [*]: logged as N stale task run(s) ignored — restart proceeds
```

**Invariants:**

- Freshness reference = `lastEventAt ?? startedAt ?? createdAt` — the SAME chain as `hasLostGraceExpired`, so the restart gate and lost-marking never disagree about what "silent" means. Silent ≥ 10 min (`RESTART_BLOCKING_TASK_STALE_MS`) → `staleIgnored`; otherwise → `blocking`.
- **Fresh/stale is a restart-gate VIEW, not a status transition.** A stale task still displays as running everywhere (`getInspectableTaskRegistrySummary` untouched); it only stops vetoing a gateway restart or channel reload.
- `getActiveCounts` folds ONLY `blocking` into `totalActive`; `staleIgnored` surfaces in deferral messages as `<n> stale task run(s) ignored`, so the drain's decision stays auditable in the logs.
- The same reconcile pass runs first (durable cron recovery + lost-marking still apply); the fresh/stale partition only touches tasks that SURVIVE reconciliation.
- **Why (2026-07-21):** a running task whose session-store entry still exists is never marked lost (`hasBackingSession`), so a dead worker could block restarts indefinitely — observed live: 10 zombies deferring a gateway restart 4+ hours.

- **FORK 2026-09-14 (`c6445ba0788`) — the deferral cap never forces over live work.** `deferGatewayRestartUntilIdle({canForceOnTimeout})`: once `gateway.reload.deferralTimeoutMs` (default 15 min) has elapsed, the restart fires only when `embeddedRuns + activeTasks === 0`; otherwise the poll continues (`restart deferral cap reached after <ms> but <n> live turn(s) remain … NOT forcing`, every 30 s) and the restart lands at the first idle instant. The cap still clears LEAKED bookkeeping counters (queue ops, pending replies) on its own, so a config change cannot wedge. Why: 2026-09-14 12:46:28 the unconditional cap ("restarting anyway") SIGTERMed eight live runs, one 21 minutes old — failures.md M18.

see also: config-shape.md (owns config-key semantics — the 10-min threshold is the code constant `RESTART_BLOCKING_TASK_STALE_MS` today, `staleAfterMs` is an opts override, no config key yet), failures.md (deferral that never completes), flows.md (restart drain sequence).

**Probe:** none dedicated yet — `getRestartBlockingTaskSummary()` is callable in-process; the deferral log line (`<n> stale task run(s) ignored`) is the observable surface.

---

---

## L-PLAN — Plan lifecycle (plan-store managed)

**Entity:** one plan document at `~/.openclaw/workspace/state/prefrontal/plans/<sessionKey-slug>.md`.

```mermaid
stateDiagram-v2
  [*] --> in_progress: prefrontal.plan.set (status default)
  in_progress --> done: prefrontal.plan.close(status:"done")
  in_progress --> aborted: prefrontal.plan.close(status:"aborted")
  done --> [*]: archived to plans/archive/<YYYY-MM-DD>/
  aborted --> [*]: archived to plans/archive/<YYYY-MM-DD>/
```

**Invariants:**

- `prefrontal.plan.set` always creates with `status: in_progress`; a call that passes a `status` is refused.
- `prefrontal.plan.close` transitions to `done` or `aborted` and moves the file to the archive directory.
- The archive path is `~/.openclaw/workspace/state/prefrontal/plans/archive/<YYYY-MM-DD>/<sessionKey-slug>-<runId-slug>.md`. A second plan of the same run gets `-2`, `-3` and so on behind the name.
- `prefrontal.plan.get` returns `null` for plans that have been closed/archived.
- A sessionKey can have at most one active (in_progress) plan at a time — calling `plan.set` again replaces the existing plan. A recipe run whose plan was replaced or closed, or cannot be written any more, starts nothing new and stops, together with the sub-recipes it waits for.
- A plan is kept under the full key of its chat. The four plan calls and `prefrontal.recipe.run` also take the short key a tab sends (`tinker:<id>`) and turn it into the full one, as the gateway does for a turn (2026-12-22; before, `/clear` and `/new` never closed a tab's plan).

**Probe:** `prefrontal.plan.get({ sessionKey })` — returns `{ plan }` with current frontmatter.

---

## L-STEP — Step lifecycle within a plan

**Entity:** one step entry within a plan document (indexed 0-based by `currentStep`).

```mermaid
stateDiagram-v2
  [*] --> pending: plan.set seeds all steps as pending
  pending --> in_progress: plan.step(stepIndex, status:"in_progress")
  in_progress --> done: plan.step(stepIndex, status:"done")
  in_progress --> error: plan.step(stepIndex, status:"error")
  error --> in_progress: plan.step(stepIndex, status:"in_progress") — retry
  done --> [*]
  error --> [*]: plan closes with aborted
```

**Invariants:**

- **At most one step may be `in_progress` at a time per plan.** Calling `plan.step` with `status: "in_progress"` for step N automatically demotes any previously `in_progress` step back to `pending`. Enforced by plan-store, not caller.
- Setting a step to `done` does not automatically advance `currentStep` — the caller must explicitly promote the next step.
- An `error` step can be retried by calling `plan.step` again with `status: "in_progress"`.
- Steps cannot be removed or reordered after the plan is created — only status mutations are allowed.

---

## L-KIT-INSTALL — Kit install lifecycle

**Entity:** one `prefrontal.kit.install` invocation.

```mermaid
stateDiagram-v2
  [*] --> fetched: GET /api/kits/<owner>/<slug>/install
  fetched --> risk_checked: inspect risk[] from API response
  risk_checked --> refused: risk Critical/High AND !allowRisky
  risk_checked --> sandbox_written: risk acceptable OR allowRisky:true
  sandbox_written --> verified: all files pass resolveSandboxPath + written to FS
  sandbox_written --> failed: any file fails sandbox check or write error
  verified --> [*]: return {ok:true, installedPath, preflightResults, nextSteps}
  refused --> [*]: return {ok:false, reason:"high risk"}
  failed --> [*]: return {ok:false, reason: sandbox/write error message}
```

**Invariants:**

- `fetched → risk_checked` is always synchronous — risk check happens before any file write.
- `sandbox_written` is atomic per-file: if any file fails, the whole install returns `{ok:false}`. Files already written in a partial install are NOT rolled back (future work: transactional write).
- Preflight execution is stubbed in the current implementation. `preflightResults` is returned verbatim from the API response; no actual script execution happens.
- The `verified` state does NOT mean the installed kit has been run or tested — only that all files were written without sandbox violations.

---

## L-STRATEGY — Strategy-switch state machine (U4)

**Status:** DEPLOYED (develop `06f8647fdc`, gateway restarted clean; `fork.strategy.switch.list` VERIFIED-LIVE → `{ok:true,decisions:[]}`). last_verified 2026-06-02.

**Entity:** one per-strategy `StrategyState` (keyed by `strategyId`) inside the durable `FailureStateMap` at `~/.openclaw/engram/failure-state.json`. A "strategy" is the named approach a cron/task currently uses (canonical: `fork-sync:always-merge`, the B010 cascade).

**Code:** transition fns in `src/memory/engram/failure-tracking.ts` (PURE: `recordFailure`/`recordSuccess`/`applySwitch`); decision logic in `src/memory/engram/strategy-switch.ts` (`decideSwitch`); atomic temp+rename persistence in `src/memory/engram/failure-tracking-store.ts` (`updateFailureStateMap` read-modify-write); review/apply RPCs in `src/gateway/server-methods/engram-strategy.ts`. Driven offline by the engram-consolidate cron. See also flows.md (the consolidate→decide→manifest sequence).

```mermaid
stateDiagram-v2
  [*] --> tracking: createInitialStrategyState (consecutiveErrors=0)
  tracking --> tracking: recordFailure → consecutiveErrors++
  tracking --> tracking: recordSuccess → consecutiveErrors=0 (reset, stamps recoveredAfter)
  tracking --> below_threshold: decideSwitch & consecutiveErrors < threshold (default 3)
  below_threshold --> tracking: more turns
  tracking --> stale_suppressed: consecutiveErrors >= threshold BUT lastFailureTime older than windowMs (default 24h)
  stale_suppressed --> tracking: recency guard suppresses; keep accumulating
  tracking --> switch_proposed: consecutiveErrors >= threshold AND within window (shouldSwitch=true)
  switch_proposed --> needs_human_review: toStrategy==null (no fallback) OR confidence < minConfidence (default 0.8)
  switch_proposed --> applyable: registered fallback AND confidence >= minConfidence
  applyable --> switched: fork.strategy.switch.apply → applySwitch (currentStrategy=to, counter reset, switchHistory += record)
  needs_human_review --> switched: human (or autonomy loop) calls fork.strategy.switch.apply with explicit toStrategy
  needs_human_review --> tracking: human declines; no switch
  switched --> tracking: post-switch failures counted via failuresSinceSwitch
  switched --> recovered: recordSuccess after switch → recoveredAfter stamped on the switch record
  recovered --> tracking: counter clean, new pattern can start
```

**Invariants:**

- `switch_proposed` requires BOTH conditions: `consecutiveErrors >= threshold` AND the most recent failure is within `windowMs` (`DEFAULT_STRATEGY_SWITCH_CONFIG`: threshold 3, windowMs 24h, minConfidence 0.8). A stale-but-numerous failure run is `stale_suppressed`, NOT a switch — the recency guard exists so an old burst doesn't trip a switch weeks later.
- `decideSwitch` is pure/read-only: `fork.strategy.switch.list` and `.review` recompute it on every call from the on-disk map; they never mutate state. Only `fork.strategy.switch.apply` writes (via `applySwitch` inside the atomic `updateFailureStateMap`).
- `needsHumanReview` is set when `toStrategy === null` (no entry in `DEFAULT_FALLBACKS`, which ships `fork-sync:always-merge → fork-sync:ask-before-merge` + `always-merge → ask-before-merge`) OR `confidence < minConfidence`. `apply` will still proceed if given an explicit `toStrategy` — the review flag is advisory, not a hard gate.
- Confidence is lowered by 0.25 when the last switch on this strategy did not recover (`recoveredAfter` undefined or > 0) — an anti-thrash penalty so the machine doesn't ping-pong between two strategies.
- `recordFailure`/`recordSuccess` are idempotent within a consolidation window via `countedEventIds` (bounded to 200), guarding against episode-split double counting.
- Every write goes through `updateFailureStateMap` (re-read fresh inside the atomic helper, temp+rename) so a concurrent writer's strategies are never clobbered (feedback_atomic_store_writes).

**Probe:** `fork.strategy.switch.review({strategyId?})` — full per-strategy `StrategyState` plus its current `decision`; the human audit surface. `fork.strategy.switch.list` returns only the `shouldSwitch===true` decisions (the open-proposal queue).

---

## L-RECIPE-VARIANT — Recipe variant evolution (U1)

**Status:** DEPLOYED (develop `06f8647fdc`). Gated by `RECIPE_AUTOAPPLY_ENABLED` (already `true`). last_verified 2026-06-02.

**Entity:** one recipe variant (`recipeId` @ a `version`) tracked by fitness in the never-delete archive at `<engram-baseDir>/recipe-archive/<recipeId-slug>/v<n>.json` (+ `index.json`). A `MutationProposal` is the transient object the evolution operator emits per consolidation.

**Code:** `src/memory/engram/recipe-fitness.ts` (Laplace-smoothed `successRate`, `loadRecipeFitness`/`makeFitnessLookup`); `src/memory/engram/recipe-evolution.ts` (`proposeMutations` + `isAutoPromotable`); `src/memory/engram/recipe-archive.ts` (`putVariant`/`deprecate`/`rank` — never deletes). PRODUCER of attribution: `recipe-runner.ts` stamps `recipe:<owner/slug>` tags via `onTag` (threaded by `prefrontal.recipe.run`); selection feeds `makeFitnessLookup` into `matchRecipesDetailed`. The actual recipe WRITE (turning an `autoPromotable` proposal into a kit-file edit) lives in the Prefrontal kit layer, OUT of scope of this operator — the Cerebellum only proposes + flags. See also subagents-and-recipes.md (selection/scoring precedence) and flows.md (consolidate→propose sequence).

```mermaid
stateDiagram-v2
  [*] --> running: recipe-runner runs a recipe (onTag stamps recipe:<owner/slug> attribution)
  running --> fitness_updated: outcome folded into recipe-fitness (Laplace-smoothed successRate)
  fitness_updated --> no_proposal: runs < minRuns (default 3) — low-n, stay quiet
  no_proposal --> running: more runs accumulate
  fitness_updated --> no_proposal: successRate >= floor (default 0.5) AND no latency regression
  fitness_updated --> proposed: successRate < floor AND runs >= minRuns (proposeMutations → add_step + tighten_criteria)
  fitness_updated --> proposed_efficiency: avgLatencyMs regressed > ratio (default 0.25) vs window mean (remove_step/reorder)
  proposed --> auto_promotable: isAutoPromotable (successRate <= floor*autoFloorRatio[0.5] AND runs >= autoMinRuns[8])
  proposed --> parked_for_review: needsHumanReview=true (under floor but not FAR under, or runs < autoMinRuns)
  proposed_efficiency --> parked_for_review: latency proposals are NEVER auto-promotable (always human-gated)
  auto_promotable --> applied_archived: Prefrontal kit layer writes new variant → putVariant(v+1); prior version stays readable
  parked_for_review --> applied_archived: human approves → new variant written + archived
  parked_for_review --> dropped: human declines (no mutation; archive unchanged)
  applied_archived --> deprecated: a superseding variant marks the prior deprecate() — body NEVER deleted (rollback path)
  applied_archived --> running: new variant enters rank() selection (epsilon-greedy, difficulty-aware)
  deprecated --> running: rollback re-promotes an archived variant (read() works on deprecated bodies)
```

**Invariants:**

- The evolution operator NEVER writes a recipe and NEVER applies a mutation — it only emits `MutationProposal`s and flags `autoPromotable`/`needsHumanReview`. The `applied_archived` edge is the Prefrontal kit layer's responsibility (cross-subsystem), not this module's.
- `autoPromotable` requires ALL THREE: HIGH-CONFIDENCE (`successRate <= successFloor * autoFloorRatio`, i.e. FAR below the floor, not merely under it), WELL-EVIDENCED (`runs >= autoMinRuns`, default 8, strictly greater than the `minRuns`=3 proposal threshold), and REVERSIBLE (always true — the never-delete archive). When `autoPromotable` is true, `needsHumanReview` drops to false.
- Only corrective (low-success-rate) proposals are ever `auto_promotable`. Efficiency/latency proposals (`remove_step`/`reorder`) are always `needsHumanReview:true` — they are not the high-confidence correctness win the autonomy gate targets.
- **Never-delete is the rollback safety net.** `deprecate()` only flips a flag; `read()` still returns a deprecated variant's body. There is NO delete path. This is what makes auto-promotion bounded/safe (self-reinforcing-error-spiral mitigation).
- `rank()` returns LIVE (non-deprecated) variants best-`successRate`-first with an epsilon-greedy explorer slot (default ε 0.1; deterministic when a seeded RNG is injected) and an optional `taskDifficulty` bias (Gödel: difficulty-aware selection).

**Probe:** none yet (proposed `fork.recipe.fitness({recipeId})` would return current fitness + archived versions + open proposals). Today inspect `recipe-archive/index.json` + the per-version sidecars directly. See probes.md.

---

## L-CURIOSITY-GAP — Curiosity gap lifecycle (U2)

**Status:** DEPLOYED (develop `06f8647fdc`). 2a hedge-detector + 2d idle-goal trigger live; RPCs present. 2c LoRA training is an EXTERNAL STUB ONLY (no GPU/Python training; out of scope — see config-shape.md dead-code registry). last_verified 2026-06-02.

**Entity:** one `Gap` record in the append-only JSONL buffer at `~/.openclaw/workspace/memory/curiosity-gaps/YYYY-MM-DD.jsonl` (auto-indexed by memorySearch). Resolution is itself an appended row, folded back by `dedupeKey` — history is never rewritten.

**Code:** `src/fork/curiosity-store.ts` (`makeGap`/`appendGap`/`readGaps`/`topGaps`/`markResolved`/`rescore`/`dedupeGaps`); RPCs in `src/fork/curiosity-rpc.ts` (`fork.curiosity.logGap`/`topGaps`/`resolveGap`). PRODUCERS: 2a hedging-detector wired in `attempt-hooks.ts` `onTurnComplete` (`detectUncertaintySpans` → `extractTopic` → `makeGap` source `lcm-entropy` → `appendGap`, fire-and-forget); 2d idle trigger in `src/fork/idle-goals.ts` (`proposeIdleGoals`, debounced per-session timer re-armed by `noteTurnActivity` in `onTurnComplete`). See also flows.md (NO-MATCH → gap → active-learning sequence).

```mermaid
stateDiagram-v2
  [*] --> logged: gap detected → makeGap + appendGap (frequency=1)
  note right of logged
    sources: lcm-entropy (2a hedge in onTurnComplete),
    no-match (2e prefrontal), retrieval-miss,
    user-correction, manual
  end note
  logged --> deduped: dedupeGaps collapses by dedupeKey — frequency summed, ts bumped to latest sighting
  deduped --> classified_drop: no-match classifyGap = recoverable | external-outage (trail event only, NOT learnable)
  classified_drop --> [*]
  deduped --> open: knowledge-gap / lcm-entropy / etc. — unresolved, in the active-learning pool
  open --> surfaced: topGaps re-scores (importance/learnability/adjacency/userRelevance/recency) + returns top-K
  surfaced --> idle_goal_proposed: proposeIdleGoals (session quiet > CURIOSITY_IDLE_MS[30m], rate-limited 1/2h) → curiosity-goal-proposal lifecycle event
  idle_goal_proposed --> open: proposal is NON-intrusive + dismissable — never a sessions.send, never triggers a turn
  surfaced --> nightly_goal: engram-consolidate / self-evolution cron picks next-goals from topGaps
  nightly_goal --> open: still open until externally resolved
  open --> resolved: markResolved → append resolution row (resolvedAt/resolvedBy/resolutionSource)
  resolved --> [*]
```

**Invariants:**

- **No self-output-as-truth (§9.3):** `source:"lcm-entropy"` gaps are _questions_, never facts; they may only ever be resolved from an EXTERNAL channel (the store records `resolutionSource`; "external only" enforcement lives in the active-learning cron body).
- `classifyGap` gates which NO-MATCH failures even become a learnable gap: `recoverable` (permission/auth — user can grant) and `external-outage` (network/timeout/5xx) emit a trail event but NO `Gap`; only `knowledge-gap` feeds the buffer (recon risk #2 — don't waste active-learning on a transient outage).
- The `idle_goal_proposed` edge is deliberately a dead-end back to `open`: a proposal is a NON-intrusive `curiosity-goal-proposal` lifecycle event (a dismissable chip), NOT a `sessions.send` — it must never trigger a Jarvis turn or interrupt the user. Rate-limited (≥2h/session) and skipped for automated/subagent/cron sessions.
- Resolution is append-only: `markResolved` writes a _resolution row_ (copy of the gap with resolution fields stamped) to today's file; `dedupeGaps` folds it onto the original by `dedupeKey`. History is never rewritten (atomic-append discipline; the daily file is `O_APPEND` single-write safe).
- JSONL append never blind-overwrites; a torn tail line degrades to "skip that line", never an exception that crashes the cron.

**Probe:** `fork.curiosity.topGaps({k})` — the current open active-learning queue (deduped, re-scored, top-K). `fork.curiosity.resolveGap({id,by,source})` transitions a gap to `resolved`. No state-snapshot probe for a single gap id yet.

---

## L-CODEX-APP-SERVER — the codex app-server unit and a GPT turn on it (offload v2, 2026-12-08)

**What this is for.** What happens to a GPT turn when the app-server it runs on starts, restarts or goes away. **Derived from** `scripts/codex-app-server-unit.mjs`, `extensions/codex/src/app-server/transport-websocket.ts` and `run-attempt.ts`; why the unit exists: tool-loop.md, "GPT turns run in the codex app-server unit". **Changes when** the transport, the unit's restart policy or the turn's close handling changes.

**Entity:** `codex-app-server.service` (user unit; ExecStart `codex app-server --listen ws://127.0.0.1:<port>`), and the gateway's one shared websocket client to it.

```mermaid
stateDiagram-v2
  [*] --> absent: not installed and appServer not configured (routed GPT turns run as openai-codex/<id> on the embedded runner)
  absent --> active: install (daemon-reload + enable --now; /readyz answers)
  active --> connected: first GPT turn opens the shared websocket (one client, many chats, one thread each)
  connected --> restarting: the process exits non-zero, or the OOM killer takes it (Restart=on-failure, 2 s)
  restarting --> active: back within the client's 15 s connect window
  connected --> active: the socket closes: a turn in flight ends with "codex app-server connection closed during the turn"; the shared client is dropped
  active --> connected: the next turn reconnects (retries ECONNREFUSED / ECONNRESET for up to 15 s)
  connected --> connected: gateway restart: the unit is not a gateway child and keeps running; the new gateway reconnects; threads persist in codex's rollout files under CODEX_HOME
  connected --> active: a turn's start got no answer (startup timeout, refused or closed socket): the shared client is dropped and the next turn dials again
  active --> stale: a codex bump or rebuild moved the binary path (status: binary=MISSING)
  stale --> active: install again
  active --> absent: uninstall (disable --now, unit removed)
```

**Invariants:**

- The listener is loopback only; the unit never runs with an API key (`UnsetEnvironment=OPENAI_API_KEY CODEX_API_KEY OPENAI_BASE_URL`); it signs in with the ChatGPT login under `CODEX_HOME`.
- A turn never waits for its own timeout after the app-server went away: the close handler ends it at once and the fallback chain takes over.
- A failed start of one chat's turn drops the shared websocket client only when the server did not answer (startup timeout, closed or refused socket: `shouldResetCodexWebsocketClientAfterStartupFailure` in `run-attempt.ts`), so a hung app-server is dialled again on the next turn; an RPC error (the server answered: a bad model, a refused thread) or an abort keeps it for the other chats. The stdio child keeps the old behaviour.
- A thread survives turns, gateway restarts and model changes; what it has seen of the transcript is the binding's `historyEntryId` cursor (`<session>.jsonl.codex-app-server.json`), moved only once the rows are in the thread.
- Stopping the unit kills the commands codex started (systemd's default control-group kill); none of them lives in the gateway's cgroup.

**Probe:** `node scripts/codex-app-server-unit.mjs status` (exit 0 = active, `/readyz` ok, binary present); `systemctl --user status codex-app-server.service`; in the gateway journal, `codex app-server connection closed during the turn` marks a turn the close ended.

---

## Validation strategy

Each state machine should be paired with a probe that returns the entity's current state. Today only L1 has a partial probe (`sessions.json` direct read); L2–L5 need probes (see `probes.md`).

When a state transition is added in code, the diagram must be updated in the same PR. The merge gate (J15 §5) eventually enforces this by failing when a code path leaves a state with no diagram arrow.
