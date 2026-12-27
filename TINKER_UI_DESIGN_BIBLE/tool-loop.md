---
file: tool-loop.md
purpose: Why tinker-bridge's tool loop differs from pi-agent-core's; consequences and the heartbeat-stream proposal
audience: AI
last_verified: 2026-10-09
last_verified_commit: HEAD
single_owner: yes — this is the one place to learn why fork tool-loop ≠ upstream
see_also: flows.md (F1 tinker-bridge spawn flow), failures.md (M1 idle-watchdog SIGTERM), config-shape.md (timeoutSeconds), panels.md (thinking indicator + prefrontal panel), topology.md (the `openclaw mcp tools` bridge and its start path), turn-latency.md (§10, what a plan call costs)
verify:
  - name: a fractal- run's result line writes its ledger row and emits fractal-check (Fractal v2, 2026-10-09)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'scheduleFractalLedger({' extensions/tinkerclaw-tinker-bridge/src/stream.ts && grep -qF '"fractal-check"' extensions/tinkerclaw-tinker-bridge/src/fractal-ledger.ts && test -f extensions/tinkerclaw-tinker-bridge/src/fractal-ledger.test.ts
  - name: a fractal-<P> run on a fresh session forks the CLI session that served run P (2026-10-09)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'forkSourceFor({' extensions/tinkerclaw-tinker-bridge/src/stream.ts && grep -qF 'noteRunWorker(runId, sessionKey)' extensions/tinkerclaw-tinker-bridge/src/stream.ts && grep -qF 'forkSession: true' extensions/tinkerclaw-tinker-bridge/src/stream.ts && grep -qF 'args.push("--fork-session")' extensions/tinkerclaw-tinker-bridge/src/worker.ts && test -f extensions/tinkerclaw-tinker-bridge/src/fork-parent.test.ts
  - name: an adaptive worker gets a real per-turn effort, never the env override (2026-10-09)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'apply_flag_settings' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'delete cleanEnv.CLAUDE_CODE_EFFORT_LEVEL' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'delete cleanEnv.MAX_THINKING_TOKENS' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'isAdaptiveEffortModel(params.model)' extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts && grep -qF '__openclawUltracode' extensions/tinkerclaw-tinker-bridge/src/stream.ts && grep -qF '__openclawUltracode' src/agents/embedded-agent-runner/run/attempt.ts
  - name: core's prompt is fitted to the claude CLI before it becomes the persona block (2026-10-09)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'adaptCorePromptForClaudeCode(systemPromptBody' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'Tool availability (filtered by policy):' extensions/tinkerclaw-tinker-bridge/src/prompt-adapt.ts && grep -qF 'Tool availability (filtered by policy):' src/agents/system-prompt.ts && grep -qF '# Spawning subagents' extensions/tinkerclaw-tinker-bridge/prompts/subagent-helper.md
  - name: tinkerclaw-core carries the harness card to both sides and recipe hints to plain Claude Code (2026-10-09)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && python3 -c 'import json; h=json.load(open("claude-plugins/tinkerclaw-core/hooks/hooks.json"))["hooks"]; ss=[c["command"] for e in h["SessionStart"] for c in e["hooks"]]; assert sum("moral-code-session-start.mjs" in c for c in ss)==10, "the 10 moral-code slots changed"; assert sum("harness-context.mjs" in c for c in ss)==12, "the 12 harness-context slots are missing"; ups=[c["command"] for e in h.get("UserPromptSubmit",[]) for c in e["hooks"]]; assert any("recipe-hint.mjs" in c for c in ups), "the recipe-hint UserPromptSubmit hook is missing"; assert "TC_SESSION_KEY" in open("claude-plugins/tinkerclaw-core/scripts/hook-common.mjs").read(), "harnessSide no longer tells a worker by TC_SESSION_KEY"'
  - name: a worker's plan calls try the lean gateway client first and run the CLI line only when nothing was sent (exit 3); an unknown outcome (exit 5) is reconciled through plan.get, never resent blind, and the client never sends after it has given up; the bridge exports TC_RPC only when the child env carries the worker route (TC_RPC_URL and its own TC_MCP_TOKEN) or the gateway URL and token, and the client is a tracked file despite the root bin/ ignore rule (2026-10-29; armed through the worker route since 2026-12-08)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && test -f extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs && git ls-files --error-unmatch extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs >/dev/null 2>&1 && grep -qF 'const tcRpc = tcRpcEnvFor(cleanEnv, resolveTcRpcPath());' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'if (!workerRoute && !sharedToken) {' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'node "$TC_RPC" prefrontal.plan.set "$P"; r=$?; }; if [ $r -eq 3 ]; then openclaw gateway call prefrontal.plan.set --timeout 60000' extensions/tinkerclaw-tinker-bridge/prompts/plan-tools.md && grep -qF 'node "$TC_RPC" prefrontal.plan.step "$P"; r=$?; }; if [ $r -eq 3 ]; then openclaw gateway call prefrontal.plan.step --timeout 60000' extensions/tinkerclaw-tinker-bridge/prompts/plan-tools.md && grep -qF '`prefrontal.plan.get`' extensions/tinkerclaw-tinker-bridge/prompts/plan-tools.md && ! grep -qF '|| openclaw gateway call' extensions/tinkerclaw-tinker-bridge/prompts/plan-tools.md && grep -qF 'NOT_SENT: 3,' extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs && grep -qF 'OUTCOME_UNKNOWN: 5,' extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs && grep -qF 'state === WebSocket.CONNECTING || state === WebSocket.OPEN' extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs && test -f extensions/tinkerclaw-tinker-bridge/src/tc-rpc.test.ts
  - name: the bridge loads with the gateway, so its loopback routes for worker tools and plan calls are served and gateway_start reaches it; a spawn before gateway_start arms the route from the config; a worker's credentials go by 0600 file in its own dir, never on --setenv (2026-12-08 on the file transport, 2026-12-22 on pipes too; bugs worker-mcp-never-armed, worker-tc-rpc-never-armed, credentials-in-process-arguments)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && python3 -c 'import json; a=json.load(open("extensions/tinkerclaw-tinker-bridge/openclaw.plugin.json"))["activation"]; assert a.get("onStartup") is True, "the bridge manifest lost activation.onStartup: its /tinker-bridge/mcp route answers 404 and gateway_start never reaches it, so every worker starts the stdio helper"' && grep -qF 'setWorkerEndpointResolver(() => endpointParams());' extensions/tinkerclaw-tinker-bridge/index.ts && grep -qF 'await armFromResolver();' extensions/tinkerclaw-tinker-bridge/src/worker-mcp.ts && grep -qF 'writeWorkerSecretFiles(secretDir, cleanEnv)' extensions/tinkerclaw-tinker-bridge/src/worker.ts && grep -qF 'export "$n=$v"' extensions/tinkerclaw-tinker-bridge/src/worker-transport.ts && test -f extensions/tinkerclaw-tinker-bridge/src/gateway-startup.test.ts && test -f extensions/tinkerclaw-tinker-bridge/src/worker-secrets.test.ts
  - name: the spawn argv is NUL-quarantined (a single NUL makes Node refuse to start the child at all)
    cmd: python3 -c 'import os; w=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/worker.ts")).read(); assert "stripNulBytesFromArgv(rawWrapperArgs)" in w, "worker.ts no longer strips NUL bytes from the spawn argv — one stray NUL anywhere in the appended system prompt or a --setenv value makes Node throw ERR_INVALID_ARG_VALUE BEFORE the child exists, and the worker dies fatally in a retry loop that can never succeed (27 deaths on 2026-08-18)"'
  - name: no tracked source file carries a RAW NUL byte (the byte that poisons transcripts, and through them every later spawn)
    cmd: python3 -c 'import os,subprocess; root=os.path.expanduser("~/src/tinkerclaw"); names=[n for n in subprocess.run(["git","-C",root,"ls-files","-z","*.ts","*.tsx","*.mjs","*.cjs","*.js","*.md","*.json"],capture_output=True).stdout.split(b"\x00") if n]; bad=[n.decode("utf8","replace") for n in names if b"\x00" in open(os.path.join(root,n.decode("utf8","replace")),"rb").read()]; assert not bad, "raw NUL byte(s) committed in tracked source -> " + str(bad[:5]) + " -- an agent meant to write the two-character escape and emitted the byte instead. Every agent that READS the file inherits it permanently in its transcript, which is replayed into --append-system-prompt. Replace with the escape sequence"'
  - name: tinker-bridge stream.ts still suppresses tool_use blocks from assistant.message.content
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/stream.ts")).read(); assert "FORK (2026-04-22)" in t and "re-execute them via the OpenClaw exec tool" in t, "the 2026-04-22 tool-loop divergence comment block is missing from stream.ts — verify the suppression still holds"'
  - name: idle-timeout-diag log line is emitted on each turn (idle watchdog is wrapped)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/src/agents/embedded-agent-runner/run/attempt.ts")).read(); assert "[idle-timeout-diag]" in t, "the idle-timeout-diag canary log line is missing from attempt.ts"'
  - name: tinker-bridge heartbeat is wired in stream.ts (FORK 2026-05-11)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/stream.ts")).read(); assert "FORK 2026-05-11" in t and "heartbeat" in t.lower() and "HEARTBEAT_INTERVAL_MS" in t, "the tinker-bridge heartbeat that resets the idle watchdog of the embedded runner is missing or undocumented"'
  - name: tinker-ui has no stale-run watchdog (FORK 2026-05-14 — deleted; trust lifecycle:end instead)
    cmd: python3 -c 'import os,re; t = open(os.path.expanduser("~/src/tinkerclaw/tinker-ui/src/app.ts")).read(); assert "STALE_RUN_WATCHDOG_MS" not in t, "STALE_RUN_WATCHDOG_MS reappeared in app.ts — the UI-side stale-run watchdog was deleted on 2026-05-14 and must stay deleted; the cure for a stuck thinking indicator is to harden lifecycle:end emission in attempt.ts, not to add a UI-side timer that lies"; assert re.search(r"activeRuns\.delete\(\s*runId\s*\)[^}]*stalePruned", t) is None, "a force-clear of activeRuns from a timer reappeared — the watchdog pattern is back"; assert "bumpActiveRunActivity" in t, "bumpActiveRunActivity is still useful for keeping lastEventAt fresh (drives lastEventAge in the prefrontal panel); do not delete"'
  - name: lifecycle:end / lifecycle:error are emitted by handleAgentEnd (FORK 2026-05-14 — the UI trusts these to clear the thinking indicator since the watchdog was deleted)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/src/agents/embedded-agent-subscribe.handlers.lifecycle.ts")).read(); assert "handleAgentEnd" in t and "phase: \"end\"" in t and "phase: \"error\"" in t and "emitAgentEvent" in t, "handleAgentEnd no longer emits a lifecycle:end (or :error) event via emitAgentEvent — the UI trusts these emissions to clear the thinking indicator. Restore the emission or expect stuck thinking indicators that can only be cleared by browser refresh."'
  - name: shutdown-frame handler enrolls activeRuns into unconfirmedRuns (FORK 2026-05-24 — graceful-restart prune wouldn't fire otherwise)
    cmd: python3 -c 'import os,re; t = open(os.path.expanduser("~/src/tinkerclaw/tinker-ui/src/app.ts")).read(); block = re.search(r"f\.event === \"shutdown\".*?f\.payload\?\.restartExpectedMs.*?\}", t, re.S); assert block, "the shutdown-frame handler in app.ts is missing or has been refactored — re-locate and verify it still adds runIds to unconfirmedRuns"; assert "unconfirmedRuns.add(runId)" in block.group(0), "the shutdown-frame handler no longer enrolls activeRuns into unconfirmedRuns. Without this, an in-tab graceful restart leaves stale activeRuns entries forever (no lifecycle:end will ever come from the dead gateway process), the prefrontal panel shows the indicator + clock frozen at the pre-restart state, and only a page reload clears the ghost. See bug-log.md FIXED 2026-05-24 ghost-run."'
  - name: in-flight steer is wired end-to-end (FORK 2026-06-10 / P4 — a mid-answer message folds into the live tinker-bridge turn instead of next-turn-only)
    cmd: python3 -c 'import os; R=lambda p: open(os.path.expanduser(p)).read(); assert "steer(text: string): boolean" in R("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/worker.ts"), "worker.steer() primitive missing — mid-turn stdin injection gone"; assert "tryInflightSteer(sessionId, combined)" in R("~/src/tinkerclaw/src/agents/embedded-agent-runner/runs.ts"), "flushSteerBuffer no longer routes through the in-flight steer hook — mid-turn steer regressed to next-turn-only"; reg=R("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/inflight-worker-registry.ts"); assert "registerInflightSteerHook(" in reg and "worker.steer(text)" in reg, "tinker-bridge no longer bridges worker.steer into the core in-flight steer hook"'
  - name: tinker-bridge protocol carries the forward-compat server-tool/redacted CcContentBlock arms (FORK 2026-06-11)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/protocol.ts")).read(); assert "server_tool_use" in t and "web_search_tool_result" in t and "redacted_thinking" in t, "the forward-compat CcContentBlock arms (server_tool_use / web_search_tool_result / redacted_thinking) are missing from protocol.ts — claude-cli currently normalizes WebSearch/WebFetch into plain tool_use/tool_result, but the typed arms must stay so a future schema bump does not fall into the open-ended forward-compat catch-all undecoded"'
  - name: tinker-bridge emits a turn-incomplete lifecycle event for any non-success result.subtype (FORK 2026-06-11)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/stream.ts")).read(); assert "turn-incomplete" in t, "the phase:\"turn-incomplete\" lifecycle event is missing from stream.ts — error_max_turns / error_during_execution / generic error results no longer badge the run as incomplete. It MUST be emitted from the result/done branch BEFORE the is_error early-return, because done is always stopReason:\"stop\" and pi-ai StopReason has no incomplete member, so a non-success subtype can only be surfaced as a free-form lifecycle event."; assert "flattenResultContent" in t, "the exported flattenResultContent helper is no longer used in stream.ts — tool_result content blocks (string | CcContentBlock[]) must be flattened to plain text through the shared helper"'
  - name: tinker-bridge sets MAX_THINKING_TOKENS as the third native Claude Code env knob on the claude child (FORK 2026-06-11 — per-session thinking budget)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/worker.ts")).read(); assert "MAX_THINKING_TOKENS" in t, "MAX_THINKING_TOKENS is gone from worker.ts — the per-session thinking-budget knob (the third native Claude Code env var tinker-bridge sets on the claude child, alongside CLAUDE_CODE_MAX_OUTPUT_TOKENS) must be in allowedKeys and set from the resolved per-session think level; for level off the var is OMITTED, not set to 0"'
  - name: the resolved think level rides the pi-ai options smuggle as __openclawThinkLevel into stream.ts (FORK 2026-06-11)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/stream.ts")).read(); assert "__openclawThinkLevel" in t, "__openclawThinkLevel is gone from stream.ts — the per-run think level no longer rides the existing pi-ai options smuggle from attempt.ts into pool.getOrCreate; the worker child will spawn without the per-session thinking budget"'
  - name: tinker-bridge stream.ts emits the server-computed stream:"effort" agent-event (FORK 2026-06-11 — actual-effort telemetry)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/stream.ts")).read(); assert "effort" in t and "thinkingChars" in t and "hadRealThinking" in t, "the server-computed stream:\"effort\" agent-event (fields thinkingChars / hadRealThinking / configuredBudget …) is gone from stream.ts — the UI effort chip loses its only honest signal for how much the model actually thought. It is computed SERVER-SIDE from accumulatedThinking so it works at every level incl Auto; do not move the computation to the client (the client never sees accumulatedThinking)."'
  - name: the think-level-pending lifecycle phase is emitted when a level change is deferred behind a busy warm worker (FORK 2026-06-11)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/stream.ts")).read(); assert "think-level-pending" in t, "the phase:\"think-level-pending\" lifecycle event is missing from stream.ts — when a think-level change lands on a BUSY warm worker the new budget is deferred one turn (env is read at spawn only), and the UI needs this badge to tell the user the new effort applies next turn rather than now. Without it the chip silently lies about the active budget for one turn."'
  - name: worker-pool getOrCreate compares thinkLevel so a level change is not swallowed by a warm worker (FORK 2026-06-11 — the warm-worker thinkLevel LAG fix)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts")).read(); assert "thinkLevel" in t, "getOrCreate no longer references thinkLevel — it would hand back the warm worker WITHOUT comparing the requested thinkLevel to the one it was spawned with, so a level change is swallowed until the worker happens to be evicted (the warm-worker thinkLevel LAG). On an idle level-change getOrCreate must evict+respawn with the new MAX_THINKING_TOKENS (--resume re-attaches the same claude conversation, history preserved); on a busy worker it must defer one turn and record the pending level."'
  - name: oversized-resume guard + RESUME_MAX_TRANSCRIPT_BYTES are wired (FORK 2026-06-23 — a fat resumed transcript starts FRESH instead of choking claude --resume)
    cmd: python3 -c 'import os; w = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/worker.ts")).read(); d = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/defaults.ts")).read(); assert "RESUME_MAX_TRANSCRIPT_BYTES" in d, "RESUME_MAX_TRANSCRIPT_BYTES is gone from defaults.ts — the 8MB oversized-resume threshold that makes a fat transcript start FRESH instead of choking claude --resume is missing"; assert "RESUME_MAX_TRANSCRIPT_BYTES" in w, "worker.ts no longer consults RESUME_MAX_TRANSCRIPT_BYTES before --resume — the oversized-resume guard regressed; it MUST be fail-open (stat error → resume as before)"; assert os.path.exists(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/transcript-path.ts")), "transcript-path.ts (resolves the resume transcript path for the stat-size guard) was deleted"'
  - name: a session the resume guard starts new is handed the chat's last turns, and the block is registered as not the owner's words (FORK 2026-11-13, bug fresh-session-no-recap)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && d=extensions/tinkerclaw-tinker-bridge/src && [ "$(grep -cF 'this.freshStart = {' $d/worker.ts)" -ge 2 ] && grep -qF 'this.takeFreshStartRecap(params)' $d/worker.ts && grep -qF 'renderFreshStartRecap(context.messages' $d/stream.ts && grep -qF 'earlier_conversation source=' src/shared/appended-prompt-blocks.ts && grep -qF 'earlier_conversation source=' $d/fresh-start-recap.ts && test -f $d/fresh-start-recap.test.ts && test -f $d/worker.fresh-start-recap.test.ts
  - name: init-only fast-fail stall watchdog is wired and line-count gated (FORK 2026-06-23 — catches the choked-resume never-started shape without killing heavy tool turns)
    cmd: python3 -c 'import os; s = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/stream.ts")).read(); d = open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/src/defaults.ts")).read(); assert "FAST_FAIL_INIT_SILENT_MS" in d and "FAST_FAIL_MAX_INIT_LINES" in d, "the FAST_FAIL_* knobs are gone from defaults.ts"; assert "FAST_FAIL_INIT_SILENT_MS" in s and "FAST_FAIL_MAX_INIT_LINES" in s, "stream.ts no longer fast-fails an init-only stall gated on FAST_FAIL_MAX_INIT_LINES — without the line-count gate it would kill legitimately-silent heavy tool turns; it must NOT lower DEFAULT_REQUEST_TIMEOUT_MS (600s)"'
  - name: idle-timeout failover suppresses a futile same-model re-resume of a zero-content attempt (FORK 2026-06-23)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/src/agents/embedded-agent-runner/run.ts")).read(); assert "producedNoContent" in t, "run.ts no longer tracks producedNoContent — the idle-timeout retry would re-resume the same fat transcript that just stalled, reproducing the stall. A same-model re-resume must be suppressed when the aborted attempt produced zero content."'
  - name: the prefrontal exploration gate counts reads per chat in a process-wide slot, so another chat's turn or a plugin re-register cannot erase a chat's read (2026-10-30, bug id exploration-gate-shared-counter)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'Symbol.for("tinkerclaw.prefrontal.explorationReads")' extensions/tinkerclaw-prefrontal/exploration-gate.ts && grep -qF 'explorationGate.resetTurn(ctx.sessionKey)' extensions/tinkerclaw-prefrontal/index.ts && grep -qF 'explorationGate.recordToolCall(event.toolName, ctx.sessionKey, event.params)' extensions/tinkerclaw-prefrontal/index.ts && grep -qF 'sessionKey: ctx.sessionKey,' extensions/tinkerclaw-prefrontal/index.ts
---

# Tool loop — the tinker-bridge / claude-cli divergence (FORK 2026-04-22)

This is the single most consequential fork-side decision. Every "why does tinker-bridge behave like that?" question routes through this section.

## The upstream behavior

In native (non-tinker-bridge) providers, `pi-agent-core`'s agent loop processes the stream as it arrives:

1. Stream emits `tool_use` block → block appears in `assistant.message.content`.
2. Agent loop sees `assistant.message.content[i].type === "tool_use"` → executes via the OpenClaw exec tool (Bash, Read, Edit, etc.).
3. Tool result is fed back as the next user message → loop continues.

This is the canonical agent loop. It works because pi-agent-core OWNS the tool execution.

## The tinker-bridge problem

tinker-bridge does NOT own tool execution. Inside the `claude-cli` subprocess, tool calls execute _natively_ — claude-cli has its own implementations of Read/Bash/Edit, with its own permission gates (`--permission-mode bypassPermissions`), its own subagent system, its own plugin host. When the stream emits `tool_use` and `tool_result` blocks, they reflect work claude-cli ALREADY did.

If tinker-bridge were to forward those `tool_use` blocks into `assistant.message.content`, pi-agent-core would see them and _re-execute_ via the OpenClaw exec tool. This:

1. Re-runs every tool the model already ran (file reads, bash commands, edits).
2. Hits the prefrontal "Exploration required" gate on the second execution.
3. Surfaces as red error bubbles in the UI for every claude-cli internal call.

This was observed and documented in the 2026-04-22 fix.

## The tinker-bridge solution

Tool calls are visible to the user via `stream` events (tinker-bridge emits a `tool_start` / `tool_result` synthetic stream event per call), but **NOT placed in `assistant.message.content`**. The final assistant message contains only the model's natural-language output. Pi-agent-core never sees the `tool_use` blocks. No re-execution.

```mermaid
sequenceDiagram
  participant CLI as claude-cli
  participant CC as tinker-bridge stream.ts
  participant CON as stream-event consumer (UI)
  participant PI as pi-agent-core (assistant.message.content)

  CLI->>CC: stream-json: {"type":"assistant","content":[{"type":"tool_use",...}]}
  CC->>CON: stream event "tool" {name, args, runId}
  Note over CC,PI: tool_use block is NOT added to assistant.message.content
  CLI->>CLI: executes tool internally
  CLI->>CC: stream-json: {"type":"user","content":[{"type":"tool_result",...}]}
  CC->>CON: stream event "tool" {result}
  Note over CC,PI: tool_result is NOT added either
  CLI->>CC: stream-json: text deltas
  CC->>PI: assistant.message.content[text] (text only)
  CC->>CON: stream event "text"
  CLI->>CC: stream-json: {"type":"result"}
  CC->>PI: done
```

## The consequence: idle watchdog starvation

`streamWithIdleTimeout` (`src/agents/embedded-agent-runner/run/llm-idle-timeout.ts`) resets per `pi-ai` stream event. tinker-bridge intentionally suppresses tool-related stream events to pi-ai (the synthetic ones above go to the UI consumer, not into pi-ai's event stream). On a long claude-cli tool chain (read several outlook emails, then several people.read calls, then a write), pi-ai sees NO events flow → idle timer ticks → SIGTERM.

**Workaround (2026-05-05 / corrected 2026-05-10):** bump the idle timeout via provider-level `timeoutSeconds: 600` (tinker-bridge plugin overlay path). Heavy turns now have 10 minutes per stretch of silence. See config-shape.md.

**Architectural fix (LIVE 2026-05-11, commit on tinker-bridge `stream.ts`):** tinker-bridge now emits an empty-delta heartbeat through the pi-ai stream every 25s of silence during a turn. The 600s overlay timeout becomes belt-and-suspenders rather than load-bearing; a future accidental reset to 120s no longer reproduces the 2026-05-05 incident.

```mermaid
sequenceDiagram
  participant CLI as claude-cli
  participant CC as tinker-bridge stream.ts
  participant PI as embedded runner (streamWithIdleTimeout)

  loop every 25s while no real event has fired
    CC->>CC: heartbeat setInterval fires
    alt textStarted && !textEnded
      CC->>PI: { type: "text_delta", delta: "" }
      Note over PI: the idle timer starts again
    else thinkingStarted && !thinkingEnded
      CC->>PI: { type: "thinking_delta", delta: "" }
      Note over PI: the idle timer starts again
    else
      Note over CC: neither content block active — heartbeat suppressed (pi-ai protocol invariants)
    end
  end
```

Empty delta is a no-op for accumulated content (string concat with `""` preserves the value) but yields an event through `iterator.next()` so `streamWithIdleTimeout` resets its timer. `recordPush()` is wired into every real push helper too, so the heartbeat only fires when no real event has fired for ≥25s — it doesn't double-pump on already-active streams.

**Don't regress:**

- The heartbeat MUST stay gated on `textStarted && !textEnded` (or thinking equivalent). Emitting a `text_delta` outside a `text_start...text_end` window violates pi-ai's discriminated-union invariants and will crash downstream consumers.
- Never emit a `tool_use`-shaped event from the heartbeat path — that would re-execute the tool through OpenClaw's exec tool, exactly what the suppression above is preventing.
- The 25s interval is chosen well under the 600s default (`DEFAULT_LLM_IDLE_TIMEOUT_MS`, 120s until 2026-09-03) and the 600s overlay. Lowering it further is fine; raising it past 60s reintroduces the risk that the overlay-as-load-bearing assumption silently returns.

## The UI-side stale-run watchdog (DELETED 2026-05-14)

`tinker-ui/src/app.ts` used to host a 1 Hz tick that force-cleared entries from `activeRuns` whenever a run's elapsed time crossed a 5-minute threshold — first against `startedAt` (total elapsed), then briefly against `lastEventAt` (silence elapsed). Both shapes were the wrong fix for the wrong problem.

The right model: the UI is a **reflection** of the server's authoritative lifecycle. lifecycle:start adds a run to `activeRuns`; lifecycle:end (or :error, or `chat.final`, or `chat.error`) removes it. The UI does not have an independent opinion. Claude Code itself doesn't have a UI-side stale-run watchdog — its UX is "trust the event stream" — and the result is that you can see what the model is doing at every step without the UI ever lying about whether a run is active.

The previous watchdog was compensating for a presumed unreliability in lifecycle:end emission. But the cure for "lifecycle:end was missed" is to **fix the server-side emission**, not to add a UI-side timer that lies in the opposite direction. A UI timer that disagrees with the server's truth is a code smell: it either over-fires (clears the indicator while the run is alive — the 2026-05-14 incident; runId `43202545`, 473 s tool turn, killed mid-flight because the user retyped after the indicator vanished) or under-fires (never catches a genuinely dead run because the silence threshold is too long).

The lifecycle audit lives in `src/agents/embedded-agent-subscribe.handlers.lifecycle.ts`:

- `handleAgentStart` emits `stream: "lifecycle"` `phase: "start"`.
- `handleAgentEnd` emits `phase: "end"` on clean termination, `phase: "error"` on error termination. The bible verify in this file's frontmatter asserts both `phase` values + the `emitAgentEvent` call are present.
- The outer attempt loop in `src/agents/embedded-agent-runner/run/attempt.ts` already wraps everything in `try ... finally` (line 3383 at the time of this writing); a future hardening can hang a synthetic lifecycle:end on that finally if a real-world missed-emission case is ever observed.

What was kept in `app.ts`:

- `ActiveRunInfo.lastEventAt` and `bumpActiveRunActivity()` — still useful for the prefrontal panel's `lastEventAge` display (shows how long since any event on a run, surfaces hangs without force-clearing).
- The 1 Hz tick — but now its only job is to update the elapsed-seconds counter on each indicator row, and call `updatePrefrontalTree()` so panel state advances. Nothing is force-cleared.

```mermaid
sequenceDiagram
  participant CCB as tinker-bridge stream.ts
  participant SRV as gateway / handleAgentEnd
  participant WS as gateway WS
  participant UI as tinker-ui activeRuns

  Note over CCB,SRV: turn begins
  SRV->>WS: stream:"lifecycle" phase:"start"
  WS->>UI: activeRuns.set(runId, ...)
  loop entire turn — no UI-side timer
    CCB->>WS: tool / text_delta / heartbeat
    WS->>UI: bumpActiveRunActivity (updates lastEventAt for panel display)
  end
  SRV->>WS: stream:"lifecycle" phase:"end" (or :"error")
  WS->>UI: activeRuns.delete(runId)
  Note over UI: indicator clears, panel goes idle
```

## In-flight steer — mid-turn message folds into the live turn (FORK 2026-06-10 / P4)

A message sent while a tinker-bridge turn is in flight now **folds into the current answer**, matching Claude Code (whose own loop drains its message queue between tool rounds). Previously a mid-turn message could only run as a **separate next turn** (pi steeringQueue → next `worker.send`), because pi-agent-core cannot inject between claude-cli's internal tool rounds — the whole claude-cli agentic loop is one opaque `worker.send`.

**Why it works:** `claude -p --input-format stream-json` drains additional `{"type":"user",...}` stdin lines mid-turn, between its internal tool rounds (verified empirically 2026-06-10: a stdin user-line injected during a tool chain was acknowledged before the turn's `result` line). So writing to the live subprocess's stdin reaches the model mid-answer.

**The path:**

1. `worker.steer(text)` (`extensions/tinkerclaw-tinker-bridge/src/worker.ts`) writes one user line to the already-open persistent stdin — WITHOUT touching `currentTurn`/`turnQueue`/`kill` (the live turn keeps owning its `result`). No-ops between turns; EPIPE-safe.
2. `extensions/tinkerclaw-tinker-bridge/src/inflight-worker-registry.ts` tracks `openclawSessionId → live worker` (set around `worker.send` in `stream.ts`) and registers a hook into the core via `registerInflightSteerHook` (`src/agents/embedded-agent-runner/inflight-steer-hook.ts`, stored on `globalThis[Symbol.for(...)]` so it crosses the core/extension bundle split).
3. `runs.ts flushSteerBuffer` calls `tryInflightSteer(sessionId, combined)` FIRST; if a live worker accepts it (folds in), it RETURNS and does NOT also `handle.queueMessage` — so the message is delivered exactly once. Only with no live worker does it fall back to the pi steeringQueue (next-turn, old behaviour).

So: during a live turn → mid-turn fold (`worker.steer`); between turns → next turn (pi steeringQueue → `worker.send`). The 300ms debounce still batches rapid messages into one injection.

**Don't regress (in-flight steer):**

- The two delivery paths MUST stay mutually exclusive (the early `return` in `flushSteerBuffer` after a successful `tryInflightSteer`). Calling both = the message delivered twice (once mid-turn, once as the next round).
- `worker.steer` MUST NOT touch `currentTurn`/`turnQueue`/`kill` — it only writes stdin. Mutating `currentTurn` would orphan the in-flight `send()` promise (caller hangs); killing would defeat the whole "queue not SIGTERM" point.
- The hook MUST live on `globalThis[Symbol.for(...)]`, not a module-level var — the registrar (tinker-bridge) and caller (core) can be separate runtime bundles.

## Resume size guard + init-only fast-fail (FORK 2026-06-23)

A 14.5MB resumed session transcript fed to `claude --resume <uuid>` choked claude-cli's ingestion at spawn: the worker emitted 2–3 init lines then `text.len=0`/`thinking.len=0` for the **full 600s** idle watchdog window before SIGTERM, and the idle-timeout auto-retry re-resumed the **same** fat transcript → identical stall. Surfaced as "Jarvis not responding". The `gm`/credential angle was a **RED HERRING** — the bridge injects no credential; the spawned `claude` reads its own `~/.claude/.credentials.json` (see §Auth). Three layered guards, none of which lowers the 600s `DEFAULT_REQUEST_TIMEOUT_MS`:

1. **Oversized-resume guard (commit `b7ea26b0a6`)** — before spawning `claude --resume <uuid>`, `stat` the transcript (path resolved by the new `extensions/tinkerclaw-tinker-bridge/src/transcript-path.ts`); if it exceeds `RESUME_MAX_TRANSCRIPT_BYTES` (8MB, `defaults.ts`) start a **FRESH** session instead. **Fail-open**: any stat error resumes as before — a stat failure must never block a turn.
2. **Init-only fast-fail watchdog (commit `923be5f3e3`, `stream.ts`)** — abort early (SIGTERM) when the worker has emitted only init lines AND produced zero content (`text.len=0`/`thinking.len=0`) past `FAST_FAIL_INIT_SILENT_MS` (90s), **gated on `linesSeen <= FAST_FAIL_MAX_INIT_LINES`**. The line-count gate is load-bearing: a heavy legitimate tool turn emits many lines, so it never trips this fast-fail and keeps the full 600s budget. This catches the _never-started_ shape fast without touching the long-tool-turn budget.
3. **No futile same-model re-resume (commit `fbebe20648`, `src/agents/embedded-agent-runner/run.ts`)** — when the aborted attempt produced zero content (`producedNoContent`), the idle-timeout failover does NOT re-resume the same model/session. Re-resuming an unchanged transcript can only reproduce the stall.

**Don't regress:**

- The oversized-resume guard MUST stay **fail-open** — a `stat` error resumes (never start fresh on a stat failure, that would silently drop session continuity on a transient FS hiccup).
- A session the resume guard starts new MUST be handed the chat's last turns (`fresh-start-recap.ts`, 2026-11-13, bug `fresh-session-no-recap`). The guard protects the CLI from a fat transcript; it does not license dropping the conversation. The bridge sends the CLI only the last user turn, so without the block the new session holds nothing. The block is registered in `src/shared/appended-prompt-blocks.ts` `LEADING_PROMPT_BLOCKS`: a block the bridge puts in front of a prompt and does not register there is read as the owner's words by the guard, by rewind and by the CLI-history import.
- The init-only fast-fail MUST stay gated on `linesSeen <= FAST_FAIL_MAX_INIT_LINES` — without that gate it would kill heavy multi-tool turns that are legitimately silent on the pi-ai event stream (exactly the case the 25s heartbeat + 600s overlay exist to protect). It is NOT a replacement for the 600s `DEFAULT_REQUEST_TIMEOUT_MS`; it is a narrow early-out for the choked-resume shape only.
- The zero-content re-resume suppression keys on `producedNoContent` — a turn that produced ANY content and then idle-timed-out still retries normally; only the never-produced shape is suppressed.

## THALAMUS v4 seams in the tool loop (2026-10-01)

**What this is for.** Where the v4 router can and cannot touch a model call, per lane, and what each seam does when nothing is registered. **Derived from** the Phase A probes (`docs/plans/2026-09-30-thalamus-v4-design.md`, P2 and P3) and the code. **Status:** `IMPLEMENTED` on `feat/thalamus-v4`; every seam is the identity when the plugin is off, each with its own test.

| Lane                               | What can switch                     | Seam                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Embedded runner                    | nothing (the call is only observed) | `src/agents/embedded-agent-runner/call-router.ts`, a slot the runner reads; the same function object when unregistered. A registered router only gets `observe` before the call (the model, the context, the run's data and the number of the call, not the options): it cannot switch the call, and it must defer any write. The thalamus shadow is that router (`extensions/tinkerclaw-thalamus/src/shadow.ts`).                         |
| Embedded runner                    | a long tool result                  | `src/agents/embedded-agent-runner/tool-result-digest.ts`, an async digester slot; the raw result is kept on disk under a name and is recallable.                                                                                                                                                                                                                                                                                           |
| Claude Code worker (tinker-bridge) | the turn, the unit, the tool result | `extensions/tinkerclaw-tinker-bridge/src/thalamus-worker-seam.ts`: a provider slot the bridge reads by its `Symbol.for` key (no import, so a missing export cannot break a spawn) that may add `--agents`, allowlisted env and a per-spawn model; the argument list is identical with no provider. `extensions/tinkerclaw-thalamus/hooks/post-tool-digest.mjs` replaces the largest string of `tool_response` through `updatedToolOutput`. |

**Why the Claude Code lane does not switch per call:** the CLI owns the loop (this file's premise). A model change between two calls of one thread is a cold cache (probe P2: Haiku to Sonnet 5.5 gave `cache_read 0`, `cache_creation 5,329`) and thinking signatures do not cross models. No cross-vendor translation happens inside a Claude Code worker.

**Don't regress:** the worker provider may add only variables on an allowlist (empty by default) and never overwrites a key the bridge set (`TC_SESSION_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`); the digest hook clones `tool_response` and swaps only its largest string, because the CLI keeps the original when the replacement does not have the tool's own shape; sub-agent call events (`parent_tool_use_id`) are counted into `subagent_calls` and never change the per-call feed.

## GPT turns run in the codex app-server unit (offload v2, 2026-12-08)

**What this is for.** Where a GPT (ChatGPT-seat) turn runs, and why it no longer runs inside the gateway. **Derived from** the offload-v2 design (jarvis-icu `docs/superpowers/specs/2026-12-08-offload-v2-gpt-workers-design.md`, D1, D2, D7, §5) and the measured baseline there: with GPT first, an `openai-codex/*` turn ran whole in the gateway (one 797 s Sol turn: 29 model calls, 28 tool calls, 56 tool hooks), and on 2026-12-08 two `ffmpeg` children of those turns stalled every chat (bug-log `exec-child-outranks-gateway`). **Changes when** the flag default flips, the unit moves host, or the codex harness stops mirroring the transcript.

| Piece                                                                                                                                                                    | Where it runs now                                                                                                                                                                                                                                                                                                                                                                                           | Owner                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| The model loop, codex's own tools (shell, apply-patch) and every command they start                                                                                      | `codex-app-server.service`, a user unit in `work.slice/work-chats.slice` (CPUWeight 100 vs the gateway's 1000, Nice 5, OOMScoreAdjust 500, OOMPolicy continue, Restart on-failure)                                                                                                                                                                                                                          | `scripts/codex-app-server-unit.mjs` (install / status / uninstall / print)                                                           |
| The connection                                                                                                                                                           | loopback websocket `ws://127.0.0.1:<port>`; one shared client for every chat; connect retried for 15 s while the unit restarts; a close mid-turn ends that turn with `codex app-server connection closed during the turn` instead of waiting for the turn timeout                                                                                                                                           | `extensions/codex/src/app-server/transport-websocket.ts`, `run-attempt.ts`                                                           |
| OpenClaw tools (messaging, cron, sessions, plan) and their `before_tool_call` / `after_tool_call` hooks, event projection, the user and assistant rows of the transcript | the gateway, as before                                                                                                                                                                                                                                                                                                                                                                                      | `extensions/codex/src/app-server/`                                                                                                   |
| Codex's tool hooks (PreToolUse, PostToolUse, Stop)                                                                                                                       | a lean client the gateway writes beside a user-only unix socket in `$XDG_RUNTIME_DIR/openclaw-hook-relay/`; ~150 ms per call, answered by the same `invokeNativeHookRelay` the `nativeHook.invoke` RPC uses; `bypass_hook_trust: true` in the thread config and one relay id per session (`relayIdKey`), because a loaded thread keeps its first turn's hook command                                        | `src/agents/harness/native-hook-relay-socket.ts`                                                                                     |
| The conversation                                                                                                                                                         | before each turn, the transcript rows the thread has not seen (a new thread: the whole session context; later: rows after the binding's `historyEntryId` cursor that the thread did not write) go into the thread with `thread/inject_items`; same heartbeat filter, DM turn limit and context budget as the embedded runner; a codex without the method gets them as a quoted block in front of the prompt | `extensions/codex/src/app-server/history-sync.ts`, `src/agents/harness/replay-history.ts`                                            |
| The persona                                                                                                                                                              | the thread's developer instructions carry the workspace bootstrap files (AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md, USER.md, MEMORY.md, …) through the embedded prompt's own builders: same files, same order, same `bootstrapMaxChars` / `bootstrapTotalMaxChars` caps, BOOTSTRAP.md left out, none with `contextInjection: "never"`                                                                       | `src/agents/harness/project-context.ts` → `resolveBootstrapContextForRun` + `buildProjectContextPromptSections` (`system-prompt.ts`) |

**Design criteria.** (1) A GPT turn's CPU and memory never share the gateway's cgroup: that is the whole point, so the app-server is not a gateway child. (2) One owner for each fact: the persona block, the hook decision and the routing rule each have one builder that both runtimes call; nothing is copied. (3) Every switch is revertible without code (D7): `OPENCLAW_GPT_RUNTIME=embedded` puts GPT turns back on the embedded runner, `OPENCLAW_NATIVE_HOOK_RELAY_TRANSPORT=cli` puts the hook relay back on the CLI, and removing `plugins.entries.codex.config.appServer` (or any transport but `websocket` with a url) does the same for routed turns (`resolveGptRuntime`; auth-routing.md), so the gateway never spawns a codex child for a routed GPT turn. (4) A `before_tool_call` refusal must reach codex as a refusal inside codex's hook timeout (30 s; the client's own deadline 25 s, counted from its process start). Two failures, one answer: the gateway GONE (no socket, refused or closed connection, unknown relay id) gets the relay's refusal for PreToolUse, as the CLI did, since nothing owns the turn any more; the gateway UP but late (event loop stalled past the deadline) gets the same refusal since 2026-12-21 (bug-log `codex-turn-relay-expiry`), with a line on stderr and in `relay-timeouts.log` beside the socket (`answer=deny`). Until then a late answer ALLOWED the call (G2, 2026-12-08), because the guards on this relay protect load and record the call (heavy guard, amygdala, intuition) rather than a secret. Why deny: the empty success let a call through even when the guard was about to refuse it. The price: a stall past 25 s fails that GPT tool call (100 of the 428 refusals in bug-log `relay-refusal-under-stall`). The late request still reaches the gateway, which records it when it gets to it. So a guard on this relay holds through a stall of the gateway: the call is refused. One that must hold whatever happens belongs in the sandbox or the tool. (5) A GPT turn sees the same conversation on both runtimes: the replay's rows are chosen by core's `selectHarnessReplayHistory`, the embedded runner's own filters and budget, never by a list of the harness's own.

**Rejected alternatives.** A child-process embedded runner: identical behaviour, but every hook, event and steer becomes an RPC (56 hook round-trips in the sample turn), the biggest build. The `codex-cli` backend (`codex exec --json`): no tool events, no steer, no transcript rows, a cold process per turn. The app-server as a stdio child of the gateway (the harness default): codex and every command it runs sit in `openclaw-gateway.service` again. The `openclaw hooks relay` CLI as the hook command: it loads the whole CLI, 16-18 s wall, 9.4-9.8 CPU-s and 340 MB per call on the reference Pi (2026-12-08), so it could never answer inside codex's 5 s hook timeout and every relayed refusal was lost. Codex's approval policy as the guard: it asks the owner instead of refusing. `--ws-auth` on the listener: codex requires it only for non-loopback listeners; on a single-owner host a loopback port is reachable only by local processes, which can already read the gateway token.

**Accepted costs.** On reload a GPT chat shows its text rows, not every codex tool row (as the Claude bridge does). The app-server keeps one process resident whether or not a GPT chat is running (its size not yet measured under load). The unit pins the codex binary path it was installed with; after a codex bump run `install` again (`status` says `binary=MISSING` when the path is gone). A replayed tool call is a line of text inside an assistant message, not a codex tool item; an image in a replayed row is named, not sent. A replay that timed out may have landed: the cursor does not move, so the next turn offers the same rows again (rare, and a duplicate is cheaper than a gap).

**Hooks on codex 0.172, live probe (G2, 2026-12-08).** One scratch thread over a loopback websocket, three runs of one session on one connection, the real relay, socket and hook runner with a test registry: run 1 (`thread/start`) and run 2 (`thread/resume`) each ran a shell command and the gateway saw `before_tool_call` and `after_tool_call` for both (same relay id); in run 3 a blocking handler made codex refuse (`Command blocked by PreToolUse hook: …`), the command's marker file was never written. Without `bypass_hook_trust` the hook ran 0 times; a `thread/resume` with new hooks on the same connection is not applied (earlier probe).

**Open (review 2026-12-08, not fixed yet).** (3) A `codex/<id>` codex has not listed is text-only (`extensions/codex/provider.ts`), where its `openai-codex/<id>` twin takes images. (4) `scripts/codex-app-server-unit.mjs` defaults to the managed codex (0.145, no GPT-6 ids) and `status` checks only that the binary exists: install with `--codex-bin` a 0.172 binary.

**Don't regress:** never start the app-server as a gateway child on the reference install (`appServer.transport` stays `websocket`); never let the hook client depend on the CLI or on any package (Node built-ins only, regenerated by the gateway at start, so it matches the gateway serving it); never give the hook client's gone-gateway or late answer for PreToolUse an allow (a late answer cannot authorize a call); never mint a fresh relay id per run for a codex thread that outlives the run; never drop `bypass_hook_trust` (the hooks stop running and nothing says so); never start a codex thread for a session with history without replaying it; never filter the persona files with a list of the harness's own.

## Don't regress

- **NEVER add tool_use blocks back to `assistant.message.content` for tinker-bridge.** This re-introduces the red-error-bubble cascade.
- **NEVER assume tinker-bridge timeouts are just like other providers.** They are not. tinker-bridge needs longer timeouts because its event stream is sparse during tool work.
- **NEVER reintroduce a UI-side stale-run watchdog.** The bible verify enforces this — `STALE_RUN_WATCHDOG_MS` must not reappear in `app.ts`, and no force-clear of `activeRuns` from a timer is allowed. If you observe a stuck thinking indicator, the bug is in lifecycle:end emission, not in the UI; fix it server-side in `handleAgentEnd` / `attempt.ts` and add a verify that catches the missed-emission case.
- The tinker-bridge sessionKey is a hash over the stable part of the system prompt, a separator and the session id (`extensions/tinkerclaw-tinker-bridge/src/stream.ts` `deriveSessionKey`; 128 bits of SHA-256 since 2026-12-22, djb2 before, bug-log `pool-key-32-bit`). `splitWorkerSystemPrompt` (`turn-context.ts`) cuts that part off where core says it ends; a sub-agent's prompt is hashed whole. The hash drifts when the stable part changes; the text behind the cache mark is left out. The worker pool looks a session up by its session id first (`getLatestResumeSessionIdByOpenclawSessionId`, `session-map.ts`), and that handles this drift; do not remove it.

## Verify (proposed)

```yaml
verify:
  - cmd: openclaw gateway call debug.session.config --params '{"provider":"claude-code"}'
    expect: ".requestTimeoutMs == 600000"
  - cmd: journalctl --user -u openclaw-gateway.service --since '5 minutes ago' --no-pager | grep -E '\[idle-timeout-diag\].*idleTimeoutMs=600000'
    expect: "at least one match (assumes a turn has happened)"
```

## See also

- `extensions/tinkerclaw-tinker-bridge/src/stream.ts` — the stream pipeline (text-end fix 2026-05-04, runId smuggle 2026-04-27).
- `extensions/tinkerclaw-tinker-bridge/src/worker-pool.ts` — resume lookup priority.
- `extensions/tinkerclaw-tinker-bridge/src/session-map.ts` — the lookup by openclawSessionId, which goes first.
- `src/agents/embedded-agent-runner/run/llm-idle-timeout.ts` — the watchdog.
- bible.md §11.6d / §11.6e — the regression + fix history.

---

## Provider mechanics (migrated 2026-05-11 from bible.md §5.66)

> The "why" of tinker-bridge is the divergence above. The "how" is below — the spawn shape, the auth path, the lifecycle-fields fix, and the workspace-skills wrapper plugin. Migrated verbatim from bible.md §5.66 (2026-04-17 → 2026-04-20).

### The bridge

Jarvis runs on the real `claude` CLI consuming the flat-rate Claude Code subscription instead of burning Anthropic API tokens. The OpenClaw provider plugin (`extensions/tinkerclaw-tinker-bridge/`) registers provider `claude-code` and spawns a persistent `claude` subprocess per OpenClaw session with `--input-format stream-json --output-format stream-json --permission-mode bypassPermissions --disallowedTools Agent,ExitPlanMode,AskUserQuestion,TodoWrite,Task…`. The fork's tool loop stays authoritative; claude only does reasoning (see "The tinker-bridge solution" above for what that means in practice).

### System prompt

tinker-bridge worker reads `extensions/tinkerclaw-fractal-reflection/fractal-prompt.md` at spawn time and appends it via `--append-system-prompt` so the fractal-reflection instructions live inside claude's own session rather than per-turn. **FORK 2026-06-10 (amygdala retirement):** the per-turn `🧠 AMYGDALA` reply section was retired — `amygdala-prompt.md` is no longer loaded (`PROMPT_FILES` in `worker.ts` holds only the fractal entry) and the file has been deleted. The always-on Amygdala side panel (gate-decision stream) is the feedback surface now; the per-turn reply is just `💬 ANSWER → 🌿 FRACTAL`.

#### Amygdala PreToolUse hook — pre-execution enforcement on the primary runner (FORK 2026-06-11, v3.1)

> **The "observe-only on tinker-bridge is a physics limit" claim is RETRACTED.** It was a spawn-config choice, not physics.

The long-standing story elsewhere in this file — the gateway only _observes_ tinker-bridge tool calls (it sees `stream:"tool"` events _after_ claude-cli already ran the tool, so it can never block) — held only because tinker-bridge never wired claude-cli's own hook system. claude-cli (v2.1.x) accepts `--settings <file>` whose JSON can register a **PreToolUse hook**, and a PreToolUse hook can return a `deny` permission decision that **synchronously blocks the tool — even under `--permission-mode bypassPermissions`** (the bridge's mode). So there _is_ a pre-execution seam; it was simply unused.

v3.1 wires it:

- The `tinkerclaw-learned-intuition` extension compiles its AEGIS rule set (single source of truth: `src/rule-based-gate.ts` `AEGIS_RULES`) into `~/.openclaw/data/amygdala/policy.json` and writes a claude-cli settings file `~/.openclaw/data/amygdala/cc-hook-settings.json` registering a dependency-free hook script (`hook/amygdala-pretooluse.mjs`, staged into the data dir by `src/policy-snapshot.ts`).
- `extensions/tinkerclaw-tinker-bridge/src/worker.ts` pushes `--settings <that file>` into the claude spawn argv **iff the file exists** (`AMYGDALA_CC_HOOK_SETTINGS_PATH` in `defaults.ts`). Presence is the enable signal; the amygdala extension owns the file's lifecycle (writes it when `hookEnforcement` is on, deletes it when off). Absent file → identical prior behavior.
- The hook reads the PreToolUse payload on stdin, matches the policy rules, and on an **enforced** match prints `{hookSpecificOutput:{permissionDecision:"deny",…}}`. It is **fail-open** (any error → exit 0, allow), **<100 ms**, and spools every decision to `hook-decisions.jsonl`, which the extension ingests into the live feed — real enforced denials, previously invisible (the strongest feedback signal).
- **Enforce tiers (anti-cry-wolf):** only destructive-EXECUTION rules (`rm -rf /`, `mkfs`, `dd of=/dev/*`, `DROP/TRUNCATE/DELETE`, force-push main, credential exfil) deny; credential-PATTERN rules (a `.env` path, the bare word "password") are observe-only. Scope `"exec"` means a rule matches only execution-tool command text — a `.sql` file containing `DROP TABLE` is content, not an execution, so file-content tools are not scanned in v1.
- The **native** `before_tool_call` path (non-tinker-bridge tools) was _also_ never actually blocking: it returned `{abort,message}`, but the host honours `{block,blockReason}` (see `src/plugins/hook-types.ts` `PluginHookBeforeToolCallResult` + `src/agents/pi-tools.before-tool-call.ts` `if (hookResult?.block)`). v3.1 returns the correct shape, so the native hard floor now actually denies. Config keys: `config-shape.md`. The rule list has a single owner: `rule-based-gate.ts`.
- **Bounded (FORK 2026-10-22, bug-log `tool-hook-hang`):** the native chain waits at most 10 min for each `before_tool_call` handler (`src/plugins/hooks.ts` `DEFAULT_MODIFYING_HOOK_TIMEOUT_MS_BY_HOOK`, twice amygdala's 5-minute hold). The global runner runs this hook fail-closed, so a handler past the bound blocks that one call ("Tool call blocked because before_tool_call hook failed") and the turn goes on; the error line names the plugin. Before the bound, a handler that never settled held its chat until the run timeout (three hours on 2026-10-21).

#### `combinedSystemPrompt` block order (FORK 2026-05-21)

The tinker-bridge worker assembles `--append-system-prompt` from blocks in this order. Persona answers WHO I am; ethical-rules answer WHAT I will and will not do; the remaining blocks answer HOW the mechanics work. Asimov-style priority ordering matches document order — earlier blocks preempt later ones when there's tension.

```
persona  →  narration  →  subagent-helper  →  tool-choice  →  plan-tools
```

**2026-10-09 — the persona block is core's prompt, fitted to the CLI first (`src/prompt-adapt.ts`).** Core's `buildAgentSystemPrompt` was written for OpenClaw's own tool runtime, and four of its sections were false inside the claude CLI, measured on a live worker prompt file: `## Tooling` said "Call tools exactly as listed" over OpenClaw names the CLI does not have (`read`, `exec`, `sessions_spawn` …); `## Tool Call Style` said "do not narrate routine, low-risk tool calls" against the chat-row narration contract appended to every user message; `## Workspace` named the agent workspace as the working directory while the worker runs in `resolveDefaultCwd()`; `## OpenClaw CLI Quick Reference` routed config and restarts through a `gateway` tool the CLI is never given. `worker.ts` now passes `systemPromptBody` through `adaptCorePromptForClaudeCode(…, { cwd, disallowedTools, subagentHelper })` before it becomes the persona block: Claude Code tool names with the OpenClaw names each one replaces, gateway tools as `mcp__jarvis__<name>` (load with ToolSearch first), the never-exposed ones (core's `DEFAULT_GATEWAY_HTTP_TOOL_DENY`) on one not-callable line, narration per the contract, the real cwd beside the workspace. A section is rewritten only while it still carries core's own signature line, nothing at or below `## Workspace Files (injected)` is touched, and the function is pure and idempotent. The identity line and every OpenClaw tool name stay visible (MECHANISM A, 2026-09-20: never subtract harness identity). `stream.ts` keys the session on the UNADAPTED prompt, so adapting never moves a session. Code, not prompt: a counter-instruction appended later would leave two contradictory texts on every turn.

**2026-09-22:** ethical rules, objectives and the starter kit left this chain. They form the moral code pack (`extensions/tinkerclaw-moral-code`), which reaches the claude child once per conversation through the `tinkerclaw-core` plugin's `SessionStart` hook (`--plugin-dir claude-plugins/tinkerclaw-core`; startup | clear | compact). A resumed conversation whose transcript lacks the pack gets it prefixed to its next user message once (`moral-code-delivery.ts`; the transcript is JSONL, so the marker is matched JSON-escaped). Plugin missing → the pack falls back into this chain.

**2026-10-02 — in full, as parts (the owner asked for the full moral code at session creation and again after compaction).** The claude CLI replaces any hook `additionalContext` over 10,000 chars with a ~2,000-char preview plus a file path (CLI 2.1.287, `L3o=1e4`, applied to each hook's output separately; a hook's raw stdout is never sent). From 2026-09-22 the ~40k pack went out as one output, so every claude child — Tinker workers and interactive Claude Code sessions alike, which load the same plugin from its marketplace install — got the first 2 KB and a path. Now `hooks.json` registers `PART_SLOTS` (10) commands on the same matcher, `moral-code-session-start.mjs --part i`; each prints part i of the pack (`moral-code-parts.mjs`): a complete block (the published opening marker, a `[moral code, part i of N]` line, the pack's text, the closing tag) under 9,500 chars, cut before a `#`/`##` heading (a bigger section at blank lines, then lines). The parts' texts, in order, are the pack byte for byte; the CLI gathers hook outputs as each finishes, so the label carries the order. Measured on the published pack: 40,329 chars → 5 parts of 7.3k–9.1k. A slot past the last part prints nothing; a pack needing more than 10 parts says so on stderr and fails the resume check below. The resume check (`transcriptHasMoralCode` → `moralCodeDeliveredIn`, `src/moral-code/contract.ts`) used to pass on ANY occurrence of the opening marker, so the preview (and the unsent stdout holding the whole pack) read as delivered and the fallback never fired. It now counts only text the CLI sends (hook context, user text, tool results; never stdout or a sidechain), only after the last compaction boundary, and only a COMPLETE delivery: one unlabelled block (the resume prefix) or every part 1..N of one set. The plugin's version went to 0.2.0 so `claude plugin update` refreshes the marketplace copy, which a session also loads; both copies dedupe per session + source + part.

**2026-10-09 — the harness card, the workspace files and recipe hints (tinkerclaw-core 0.3.0).** One assistant runs in two harnesses on one host, a Tinker chat worker and plain Claude Code (a terminal or a background job), and neither was told the other exists; plain Claude Code also never saw the workspace files a worker gets in its system prompt, nor any recipe matching. After the 10 moral-code slots, `hooks.json` now runs 12 `harness-context.mjs --part i` slots on the same SessionStart matcher and one `recipe-hint.mjs` on UserPromptSubmit. The side is `TC_SESSION_KEY` (the bridge exports it to every worker; plain Claude Code never has it), read by `hook-common.mjs harnessSide()`. Part 1, on both sides, is a short card: which harness this is, that the other exists and shares the memory bank, the workspace, the recipes and the moral code, what this side lacks, and, on plain Claude Code, that chat-only rules (the spoken first line, `html-render` cards, the FRACTAL turn, "reply last") do not apply in a terminal. Parts 2..N, plain Claude Code only, carry the workspace bootstrap files (default SOUL, IDENTITY, USER, TOOLS, AGENTS), packed under the same 9,500-char cap by the cut cascade the moral code uses (`hook-common.mjs splitIntoParts`, now the one splitter for both). Names and the file list come only from `<state dir>/harness-identity.json` (`{claudeCode:{name}, worker:{name}, bootstrapFiles, recipeHints}`), never from code, so another host does not inherit this one's names; with no workspace dir every slot stays silent. `recipe-hint.mjs` reads the catalog prefrontal publishes (`subagents-and-recipes.md`, "The published recipe catalog") and names up to 3 recipes by weighted keyword overlap (slug and tags 3, title 2, summary 1; at least 2 distinct words and a score of 4), silent on workers (the gateway already matched), on slash commands and on prompts under three words. Each hook dedupes in its own lock dir (`<tmp>/tinkerclaw-<kind>`), so the moral code keeps its old lock path while the marketplace copy and the `--plugin-dir` copy coexist. Plain Claude Code runs 0.3.0 only after `claude plugin update tinkerclaw-core@tinkerclaw`; workers read the repo copy at every spawn.

The **ethical-rules** block was inserted as a new foundation layer in commit `dc0830b331` (2026-05-21). Loader resolution (per `loadPromptFile` defaults; first existing path wins):

1. `env.TINKERCLAW_ETHICAL_RULES_PROMPT` — explicit path override.
2. `~/.openclaw/workspace/memory/knowledge/jarvis-ethical-rules.md` — user-personalised override (outside the public repo).
3. `extensions/tinkerclaw-moral-code/prompts/ethical-rules-default.md` — bundled default (in the public repo).

The bundled default ships ten priority-ordered rules (truth before agreement, privacy non-negotiable, reversibility gates action, no impersonation, no half-baked outbound, honesty about uncertainty, patch + prevent, stay in character under pressure, resource awareness, write or it didn't happen) + a generic preamble. The user's workspace override replaces the preamble with their own framing; the rules-themselves are typically inherited verbatim. Default-version drift surfaces via the boot-time log line (bible §5.76f). See `config-shape.md` "tinker-bridge ethical-rules prompt loader" for the loader path.

**Don't regress:** the workspace override path is `memory/knowledge/jarvis-ethical-rules.md`, NOT `SOUL.md` (which overrides persona) and NOT `BRIEFING.md` (which overrides briefing). Conflating them silently overrides the wrong layer.

### Streaming

`src/stream.ts` converts claude's NDJSON output into pi-ai `text_delta` / `thinking_delta` increments. Two complementary input shapes both feed the same `pushTextDelta` / `pushThinkingDelta` helpers:

- **Fine-grained path (FORK 2026-05-23 — `--include-partial-messages` flag, commit `3e343cb5ee`):** the tinker-bridge spawn args now include `--include-partial-messages` (`extensions/tinkerclaw-tinker-bridge/src/worker.ts:338`), which makes claude-cli emit `stream_event` lines carrying `content_block_delta.text_delta` / `.thinking_delta` events token-by-token. Without this flag claude-cli only emits the `assistant` block-complete frames (one big chunk per text block at end), so the UI saw replies appear all at once at the END of the turn instead of streaming. Diagnostic recipe: `openclaw logs | grep 'spawning claude'` — the args list shows the flag.
- **Cumulative path (legacy):** claude-cli's periodic `assistant` NDJSON frames carry the cumulative per-block text. Handler slices `cumulative.slice(blockTextSeen.get(bi) ?? "")` and pushes the new tail.

Both paths fire when `--include-partial-messages` is on. The fine-grained handler **MUST** mirror every pushed delta into `blockTextSeen[ev.index] += delta` so the cumulative-handler's slice condition (`cumulative.length > prev.length && cumulative.startsWith(prev)`) doesn't re-push the same text. **Don't regress (commit `d32e44cc24`, 2026-05-24):** before this sync, every block of streamed text was emitted twice — once via fine-grained deltas, once via the cumulative re-push (`prev = ""` → it sliced the whole cumulative as a "new delta"). The duplicate appeared in the rendered bubble as `"Good catches…Good catches…## 💬 ANSWER…"`, and with gap-split bubbles in the mix the `_segmentStart` cursors went past `finalText.length` during tail-recover, surfacing to the user as "truncation."

**A subagent's lines are no part of the answer (2026-12-22, `subagent-lines.ts`).** The CLI prints what a Task subagent says and does on the same stdout, marked with `parent_tool_use_id`. Of those lines only the tool calls are shown; their text and thinking never reach the two push helpers. There they stood inside the answer, made the text after them come twice, and sent a channel reply that was meant to stay silent.

The `pushStart()` is eager — fires the instant the turn begins so the 4 thinking indicators (chat label, session panel, model glow, prefrontal tree) animate during long tool-call chains.

### Producer additions — forward-compat blocks, turn-incomplete badge, result flattening (FORK 2026-06-11)

Three additions on the tinker-bridge **producer** side (the stream→pi-ai converter, `stream.ts`, plus the wire-shape decls in `protocol.ts`). None changes the suppression invariant above; they harden the producer against schema drift and surface non-success terminations.

#### 1. Forward-compat `CcContentBlock` arms

`protocol.ts`'s `CcContentBlock` union gains three named arms — `server_tool_use`, `web_search_tool_result`, and `redacted_thinking` — corresponding to the raw Anthropic server-tool / web-search-result / redacted-thinking block shapes.

**LIVE FACT (why they are inert today):** claude-cli currently **normalizes** its built-in `WebSearch` / `WebFetch` tools into plain `tool_use` / `tool_result` blocks before they ever reach tinker-bridge's stdout. So in the present claude-cli schema these three arms **never match** — every web-search round arrives as ordinary `tool_use`/`tool_result` and flows through the existing handlers. The arms are pure **forward-compat**: they fire only if a future claude-cli schema bump starts surfacing the raw Anthropic server-tool blocks (or raw `redacted_thinking`) on the wire. Naming them now keeps such a bump from silently dropping into the open-ended `{ type: string; [key: string]: unknown }` forward-compat catch-all (where it would decode to nothing) and gives the decoder a typed branch to grow into.

**Don't regress:** keep the three named arms even though they are inert. Deleting them as "dead code" is the trap — they are a deliberate landing pad for a schema bump, and `config-shape.md`'s dead-code register should NOT list them as removable.

#### 2. `phase:"turn-incomplete"` lifecycle event

The result/done branch now emits a free-form **`stream:"lifecycle"` `phase:"turn-incomplete"`** agent event (via `emitAgentEvent`, same envelope shape as the `phase:"start"` / `phase:"end"` events) for **any non-success `result.subtype`** — `error_max_turns`, `error_during_execution`, and the generic `error` subtype all badge.

**Placement is load-bearing:** the emit sits in the result/done branch **BEFORE the `is_error` early-return** (the `if (result.is_error && …) { … return; }` block that ends the turn with the `__ERR_ENV__` envelope and returns: in place of the streamed text when the result has a text of its own, below it when the CLI gave only `errors` or a subtype, 2026-12-22, bug-log `error-without-text`). If it were placed after, the `is_error` path would `return` first and the auth/billing-error and `error_during_execution` cases would never badge. By sitting ahead of that return, every non-success subtype is reported regardless of which downstream arm (envelope-reset, tail-recover, or clean done) ultimately runs.

**Why a free-form lifecycle event and NOT a pi-ai `StopReason`:** the `done` event tinker-bridge pushes is **always `stopReason:"stop"`** (pi-agent-core honors the final message and replaces partial content; tinker-bridge has no incomplete `done` shape). The pi-ai `StopReason` discriminated union has **no `"incomplete"` member** — pushing one would violate pi-ai's invariants exactly like an out-of-window `text_delta` would. So "this turn ended in a non-success subtype" cannot ride the `StopReason` enum; it travels as a free-form `lifecycle` event the UI consumer reads independently of the `done` message. The thinking indicator still clears on the subsequent `phase:"end"` from the `finally` block; `turn-incomplete` is an additive badge, not a replacement for `end`.

**Don't regress:** keep `turn-incomplete` BEFORE the `is_error` early-return, and do NOT try to express it as a `StopReason` — `done` stays `stopReason:"stop"`.

#### 3. Exported `flattenResultContent` helper

The `tool_result` content-flattening that was inline in the `user`-role stream-line handler (a `tool_result.content` is `string | CcContentBlock[]`; the array form must be reduced to plain text by concatenating the `text` of its `text` blocks) is now an **exported `flattenResultContent` helper**. It is the single place that turns a `CcContentBlock` `tool_result` payload into the `resultText` string fed to `emitToolResult`, so the array-of-blocks case and the plain-string case decode identically everywhere they appear.

### Per-session thinking budget — `MAX_THINKING_TOKENS` (FORK 2026-06-11)

tinker-bridge now sets a **per-session thinking budget** on the spawned `claude` child via the native Claude Code env knob `MAX_THINKING_TOKENS`. This is the **third** native Claude Code env var tinker-bridge sets on the child, alongside `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (the output cap) — and like that one it is added to `worker.ts`'s `allowedKeys` so the env scrub (which strips `ANTHROPIC_API_KEY` et al., see Auth) lets it through to the subprocess. It is **set from the resolved per-session think level**: a higher think level buys the model a bigger interleaved-thinking budget for the turn.

#### Level → budget map

The per-session think level maps to a `MAX_THINKING_TOKENS` value as follows:

| level      | `MAX_THINKING_TOKENS`               |
| ---------- | ----------------------------------- |
| `off`      | **omitted** (var not set — NOT `0`) |
| `minimal`  | 2 000                               |
| `low`      | 4 000                               |
| `medium`   | 8 000                               |
| `adaptive` | 8 000                               |
| `high`     | 16 000                              |
| `xhigh`    | 22 000                              |
| `max`      | 28 000                              |

The resolved value is **clamped to `maxOutputTokensFor(model) - 4000`** so the thinking budget can never crowd out the answer — at least 4 000 tokens of the model's output budget are always reserved for the natural-language reply regardless of the level requested. For level `off` the variable is **omitted entirely** (deleted from the child env), not set to `0`: omission lets claude-cli fall back to its own default thinking behaviour, whereas an explicit `0` would be a distinct (and stricter) instruction.

#### The per-run plumbing

The think level is resolved on the core side and travels to the worker spawn through the **existing pi-ai options smuggle** — the same side-channel the run already uses to carry fork-only knobs that pi-ai's typed options shape has no field for:

1. `src/agents/embedded-agent-runner/run/attempt.ts` resolves the per-session think level and writes it onto the pi-ai options as **`__openclawThinkLevel`** (the smuggle key).
2. `extensions/tinkerclaw-tinker-bridge/src/stream.ts` reads `__openclawThinkLevel` off the options and passes it down to `pool.getOrCreate(...)`.
3. The worker pool threads it into the `worker` spawn, where `worker.ts` maps the level → budget (table above, clamped) and sets `MAX_THINKING_TOKENS` in the child's `env` (omitting it for `off`).

#### Next-message semantics (env is read at child spawn)

`MAX_THINKING_TOKENS`, like every process env var, is read by the `claude` child **at spawn time only** — it cannot change for an already-running subprocess. So a **pooled worker keeps the budget it was spawned with for the life of that process**: changing the session's think level does NOT re-budget the in-flight (or even the next, same-process) turn. The new level takes effect only when the worker is **respawned** (pool eviction / a fresh worker for the session). In practice: bump the level, and the change lands on the next turn that happens to spawn a fresh child — not necessarily the very next message. This mirrors the heartbeat/idle-timeout knobs, which are likewise per-spawn.

**Don't regress:**

- Keep `MAX_THINKING_TOKENS` in `worker.ts`'s `allowedKeys`. If it falls out of the allow-list, the env scrub strips it before spawn and the per-session budget silently reverts to claude-cli's default for every level.
- For level `off`, **omit** the var — do not set it to `0`. Omission and `0` are different instructions to claude-cli.
- Keep the clamp to `maxOutputTokensFor(model) - 4000`. Without it, a high/xhigh/max level on a small-output model can starve the answer.
- The level travels as `__openclawThinkLevel` on the pi-ai options smuggle; do not try to add a typed pi-ai field for it (pi-ai's options shape is upstream-owned — that is exactly why the smuggle exists).

#### Adaptive models: the level is a real effort, applied per turn (FORK 2026-10-09)

**Why.** On adaptive-effort models (Claude 5.x, Fable, Opus 4.7+) everything above was inert. Measured on CLI 2.1.295: `MAX_THINKING_TOKENS>0` switches thinking to a legacy fixed budget instead of effort, the bridge never set an effort, so every worker ran at whatever the host's `~/.claude/settings.json` gave the model (Opus 5.5 at `xhigh`), and the slider moved nothing. A 10-char "hello" on Auto ran at the dial's `max`.

**How, as built** (`worker.ts`, `worker-pool.ts`, `thinking-budget.ts`, `stream.ts`):

- `isAdaptiveEffortModel(model)` decides the path. Adaptive children get no `MAX_THINKING_TOKENS`; no child ever gets `CLAUDE_CODE_EFFORT_LEVEL`, because that env overrides everything for the process's life AND makes the per-turn apply answer success while changing nothing.
- Before a turn's user line, when the turn's `{effortLevel, ultracode}` differs from what this process last applied, the worker writes a stdin `control_request` `apply_flag_settings` with both keys and awaits the matching `control_response` (~5 s; a timeout warns and the turn goes on). The effort applies to the next API request of the SAME process; then `get_settings` is read back and a mismatch is one warn line. `control_response` lines are taken off stdout before any other reader, so they never reach the chat.
- `thinkLevelToClaudeEffort`: minimal→low; low…max as is; `ultracode` → `{effortLevel: <level or max>, ultracode: true}`; a turn with no level on a process that never applied one sends nothing (the host default). A fresh or adopted process starts as "nothing applied".
- The pool no longer respawns an adaptive worker on a level change (the apply covers it); non-adaptive models keep the env-at-spawn budget and its respawn, and every model change still respawns.
- The per-turn inputs ride the options smuggle next to `__openclawThinkLevel`: `__openclawUltracode` and `__openclawThinkSource` (`pin` | `thalamus` | `allocator` | `default`), set in `attempt.ts`. The `stream:"effort"` event adds `effort`, `ultracode` and `thinkSource`; `configuredBudget` stays for old consumers and is 0 on adaptive models.

Who decides the level: a slider pin for that turn only, else THALAMUS from the task (`auth-routing.md`, THALAMUS v4, "Effort from the task"), else the allocator. The "Next-message semantics" above hold only for non-adaptive models.

### Per-session effort visibility — warm-worker LAG fix, the `stream:"effort"` contract, Auto semantics, honest limits (FORK 2026-06-11)

The per-session thinking budget above (`MAX_THINKING_TOKENS`) is set at child **spawn time only**. That spawn-time-only nature created a latency bug, and surfacing "how much did the model actually think this turn" to the UI needed a new server-computed event. Both are documented here.

#### (a) The warm-worker `thinkLevel` LAG + fix

**Root cause:** `worker-pool.ts` `getOrCreate(params)` returned the warm pooled worker the instant it was alive (`existing && existing.isAlive() → return existing`) **without comparing `params.thinkLevel` to the level the warm worker was spawned with**. Because `MAX_THINKING_TOKENS` is read by the `claude` child only at spawn, a level change made on a session that already had a warm worker was **silently swallowed** — the new budget did not take effect until the worker happened to be evicted (idle-TTL or LRU) and respawned, which could be many turns later. The slider moved, the chip claimed the new level, but the running process kept the old budget. That is the **warm-worker `thinkLevel` LAG**.

**Fix:** `getOrCreate` now compares the requested `thinkLevel` against the warm worker's spawned level and, on a change, does one of two things depending on whether the worker is busy:

- **idle warm worker (`!isBusy()`)** → **evict + respawn** with the new `MAX_THINKING_TOKENS`. Respawn uses `--resume <sessionId>` (the same path the post-eviction code already takes), so claude-cli **re-attaches the same conversation thread — history is preserved**; only the env-baked thinking budget changes. The new level is live on **this** turn.
- **busy warm worker (`isBusy()`, mid-turn)** → **defer one turn**: the in-flight turn keeps the budget it was spawned with (env can't change for a running process), the new level is **recorded as pending**, and a **`phase:"think-level-pending"`** lifecycle event is emitted so the UI can badge "new effort applies next turn." The pending level is consumed on the next `getOrCreate` for that session (which respawns the now-idle worker with the new budget).

**Don't regress:** `getOrCreate` MUST keep comparing `thinkLevel` before handing back a warm worker; deleting that comparison reintroduces the LAG. Never kill a **busy** worker to apply a level change — that orphans the in-flight `send()` promise and defeats the queue-not-SIGTERM contract; defer instead.

#### (b) The `stream:"effort"` agent-event contract

tinker-bridge's `stream.ts` now emits a **`stream:"effort"`** agent event (same `emitAgentEvent` envelope as the `phase:"start"`/`phase:"end"` lifecycle events) so the UI can show **how much the model actually thought** this turn — not just the requested cap. It is emitted **throttled-live** during the turn (so the chip animates as thinking accumulates) and **once-final** at turn end. Fields:

| field              | meaning                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `phase`            | `"live"` for the throttled mid-turn emits, `"final"` for the single end-of-turn emit                                    |
| `thinkLevel`       | the resolved per-session level for this turn (`""`/Auto, `off`, `minimal`…`max`)                                        |
| `configuredBudget` | the `MAX_THINKING_TOKENS` value the child was spawned with (the **requested cap**; omitted/null for Auto and for `off`) |
| `thinkingChars`    | `accumulatedThinking.length` so far — the **actual-effort** measure (CHARACTERS of real thinking)                       |
| `hadRealThinking`  | boolean — true once any readable thinking has arrived; the placeholder of a redacted block is none (2026-12-22)         |
| `redacted`         | true when the thinking was present but its size is hidden (redacted-thinking block) — present-but-size-unknown          |
| `output_tokens`    | from the result usage; **mixes thinking + answer** (there is no separate thinking-token count — see honest limits)      |
| `num_turns`        | claude-cli's internal turn count for the run                                                                            |

**Computed SERVER-SIDE.** The values are derived inside `stream.ts` from `accumulatedThinking` (and the result usage), so the chip works **at every level including Auto** — the client never sees `accumulatedThinking`, only the converted text deltas, so it could not compute `thinkingChars` itself. **Per-subagent automatically**: `attempt.ts` re-wraps the `streamFn` per attempt, so each spawned subagent's run goes through its own `stream.ts` instance and emits its own `effort` events — no per-subagent wiring needed.

#### (c) The `think-level-pending` lifecycle phase

When a level change lands on a **busy** warm worker (see (a)), `stream.ts` emits a free-form **`stream:"lifecycle"` `phase:"think-level-pending"`** event carrying the pending level. The UI reads it to badge that the **new effort applies on the next turn**, not the in-flight one. Like `phase:"turn-incomplete"`, it is an **additive** badge — it does not replace `phase:"end"` and does not ride the pi-ai `StopReason` enum (which has no member for it).

#### (d) AUTO semantics (`thinkLevel === ""`)

`thinkLevel === ""` (the Auto stop) means **`MAX_THINKING_TOKENS` is OMITTED** from the child env — the model **decides its own thinking budget** for the turn. Auto is **NOT** `off`, and **NOT** a fixed tier: a live Auto turn was observed producing **3 381 chars of real thinking**. **Never set the env to `0`** for Auto (or for `off`) — `0` is a distinct, stricter instruction to claude-cli; omission is the only correct encoding for "let the model choose."

**⚠ Red herring — the gateway-log `thinking.len` field is ALWAYS `0`.** The `[duprep] … thinking.len=N` / `progress … thinking.len=N` log lines in `stream.ts` report `0` even on a turn with thousands of chars of real thinking, so DO NOT use `thinking.len` to judge whether the model thought. The real thinking measure is **`accumulated.len` / `accumulatedThinking.length`** (the same value `thinkingChars` carries in the effort event). Reading `thinking.len` as "the model didn't think" is the trap.

#### (e) HONEST LIMITS — there is no provider reasoning-token count

There is **no provider-reported reasoning-token count** available to tinker-bridge: claude-cli's usage payload (`CcUsage`) has **no thinking-token field**, and `output_tokens` **mixes thinking + answer** in one number. So the honest "actual effort" measure is **thinking CHARACTERS (`thinkingChars`) plus the `hadRealThinking` boolean** — never a fabricated reasoning-token number. Do not synthesize a "reasoning tokens: N" figure; if a token-shaped number is shown anywhere it can only be `configuredBudget` (the requested cap) or `output_tokens` (the mixed total), each labelled as such. **Non-claude providers do not route through tinker-bridge**, so they emit **no `effort` event at all** — the chip is a claude-code-only surface, and its absence on other providers is correct, not a bug.

**Don't regress (effort visibility):**

- `thinkingChars` / `hadRealThinking` MUST be computed in `stream.ts` from `accumulatedThinking`, never on the client (the client lacks the raw thinking stream).
- Never read the log `thinking.len` field as the effort measure — it is always `0`; use `accumulatedThinking.length`.
- For Auto (`""`) and `off`, OMIT `MAX_THINKING_TOKENS`; never write `0`.
- Never present `output_tokens` or any token number as a "reasoning-token count" — there is no such count; the honest effort measure is chars + a boolean.

### Fork a run's CLI session from its parent run (FORK 2026-10-09)

A fresh worker receives only the latest user message (`extractUserText`), so a new session cannot see another session's conversation. One case needs it: the background Fractal (`bible.md` §5.67c). The page sends it as run `fractal-<P>` into its own session. `stream.ts` remembers which pool worker served each run (`noteRunWorker`, 512 runs, in memory). When a `fractal-<P>` run lands on a session with no conversation of its own (no live worker, no session-map binding by key or by openclaw session id), `forkSourceFor` returns the CLI session P ended in (`noteRunSession`, 2026-12-22, bug-log `fork-of-a-rewound-chat`: a Rewind, EVICT or `/clear` since then binds the chat to another one), or the chat's own when none was noted, and the worker spawns with `--resume <that id> --fork-session`. The CLI writes the copy under a new id, which the init line records for the side session as usual; the parent's file is only read. Checked on CLI 2.1.295 on 2026-10-09: the fork answered from the parent's context under a new session id. A gateway restart between P's end and the Fractal's start loses the index; the run then starts fresh, logs `[fork-parent] … found no CLI session to fork`, and its prompt names the parent chat for `sessions_history`.

### The Fractal ledger row (FORK 2026-10-09, `bible.md` §5.67d)

When a `fractal-` run's result line arrives, `stream.ts` hands the turn to `scheduleFractalLedger` (`fractal-ledger.ts`): the run's own Edit/Write/NotebookEdit paths (from `peekToolEventsForRun`, which leaves the buffer for the persist drain), the commits its Bash calls made (a commit line in a log it only read does not count, 2026-12-22), every path and sha its final text claims (looked up on disk and in `~/src/tinkerclaw`, `~/src/jarvis-icu`, `~/.openclaw` and the worker's own folder; more than 100 claims make the row `unverified`), usage, duration, model and the prompt's `Triggers:` line. It appends one row to `<stateDir>/data/fractal/ledger.jsonl` and emits the agent event `fractal-check`. Only `fractal-` runs pay for it; the hook is wrapped and a failure logs one `[fractal-ledger]` line, never touching the turn.

### A worker's calls back to the gateway: plan calls and gateway tools (FORK 2026-10-29)

From inside its own tool loop a claude worker reaches the gateway in two ways, and until 2026-10-29 both started the whole TinkerClaw CLI first.

**Plan calls go through the lean client `bin/tc-rpc.mjs` when the bridge arms it (`d074a3e637a5`).**

- **WANT:** a worker's `prefrontal.plan.set`, `.step` and `.close` cost about a second each. The plan-tools block (`prompts/plan-tools.md`, last in the order above) had every worker send each one as `openclaw gateway call …`, which starts the CLI to send one RPC: 7.9-9.2 s wall, 10.8-11.9 CPU-s and about 500 MB per call on the reference Pi (2026-10-29 analysis), about 23 plan calls a day inside chat turns, for an answer the gateway gives in under a second.
- **Choice:** `extensions/tinkerclaw-tinker-bridge/bin/tc-rpc.mjs`, on Node built-ins only. It reads `OPENCLAW_GATEWAY_URL` and `OPENCLAW_GATEWAY_TOKEN` from its environment and nothing else (no `openclaw.json`, no CLI or plugin import), performs the same backend handshake as core's `callGateway()` (`connect.challenge`, then `connect` as `gateway-client`/backend with the shared token and no device identity), asks for exactly the method's least-privilege scope (`operator.admin` for the plan RPCs, `operator.read` for `health`), prints the result as JSON, and on failure exits with one line on stderr: 3 (NOT_SENT) when the request never left the client, 5 (OUTCOME_UNKNOWN) when the request was written and the answer was lost or cannot be read (cut, no JSON, a redirect; on the worker route too since 2026-12-22, bug-log `tc-rpc-resent-after-unreadable-answer`), so the gateway may have applied it. Once it has settled it sends nothing more, and its cleanup also closes a socket that is still connecting. It refuses a method it has no scope for, and plaintext `ws://` off loopback; nothing it prints carries the token. In `worker.ts`, `resolveTcRpcPath()` finds the script (the `TINKERCLAW_TC_RPC_BIN` override, the bundled plugins dir, beside the module, the dev clone), and `tcRpcEnvFor()` sets `TC_RPC` only when the environment the child really gets carries both gateway variables; otherwise the bridge logs once per process `[tc-rpc] lean plan-call client off: <why>; plan calls use "openclaw gateway call"`. The prompt (version 1.2) sends each plan call as one Bash line that runs the CLI half, `openclaw gateway call <method> --timeout 60000 --params "$P"`, only when `TC_RPC` is unset or the client exits 3; on exit 5 the worker reads `prefrontal.plan.get` and sends the call again only if the plan does not show it.
- **Second way in (2026-11-29):** the worker route. The client also takes `TC_RPC_URL` (the bridge's `/tinker-bridge/rpc` on the gateway's loopback port) with the worker's own `TC_MCP_TOKEN`, and the route sends the call to the gateway's WebSocket with the shared token, which never enters the worker. The bridge sets both when it arms the worker's HTTP `jarvis` entry (next subsection), and `tcRpcEnvFor()` exports `TC_RPC` when the child env has this pair or the two gateway variables.
- **Invariant:** a plan call is recorded once. Both halves send the same params, and the CLI half runs only when nothing was sent, because `set` and `close` are not idempotent: a second set replaces the plan and resets every step, and a second close fails with "no plan". `TC_RPC` is never exported without a way in beside it (the worker route or the URL and token), since a client that cannot connect would fail every plan call once before the fallback (#24).
- **Rejected:** filling the shared token in from `openclaw.json` for the worker. It would sit in the environment of every process the worker starts, and on `systemd-run`'s argv as `--setenv=K=V`, where other local users can read it for the life of a `--pipe` unit. Exporting the URL alone: the CLI then takes its credentials from the environment only, so the fallback would fail as well. Taken instead (2026-11-29 and 2026-12-08): a per-chat worker token on the bridge's own route, delivered on the file transport as a 0600 file the unit's shell exports (next subsection). Also rejected (2026-10-29, cross-provider review r1): the first version's fallback on ANY failure, which repeated a mutation the gateway may already have applied, and a retry inside `tc-rpc`, which cannot know whether the call went through. Server-side idempotency keys remain the next option.
- **Mechanism:** code for the client and for the export gate, which fire the same way on every spawn. The command line is prompt text the model copies, so a worker that types the old line still records its step, only slower.
- **RUN (2026-10-29): dormant.** On the reference install the gateway reads its token from config and its service environment sets neither variable, so the bridge never exports `TC_RPC` and every plan call takes the CLI line: no speedup, and no regression. Measured through the client against the live gateway, read-only methods, 3 runs each: `health` median 0.34 s wall, 0.11 CPU-s and 54 MB peak RSS, where `openclaw gateway call health --json` took 7.87 s, 10.71 CPU-s and 496 MB; `prefrontal.plan.get` for a session with no plan answered in 0.33 s, so the admin scope survives the handshake. Expected once armed: about 7.5 s per plan call (turn-latency.md §10).
- **RUN (2026-12-08): still off, now through the worker route.** The worker route shipped 2026-11-29 but was never armed (bug-log `worker-tc-rpc-never-armed`): every worker spawned on 2026-12-08 logged `[tc-rpc] lean plan-call client off: the worker env has neither the worker RPC route …`. Fixed in source with the route itself (next subsection); the proof after the rebuild is a worker whose plan call shows `node "$TC_RPC"` exit 0 and no `openclaw gateway call` child.
- **Don't regress:** keep `--timeout 60000` on the CLI half of every plan call (the CLI's 10 s default times out while the gateway is busy with a fan-out, and the step is silently not recorded); keep `TC_RPC` tied to the environment the child gets; keep the client on Node built-ins, with the token out of everything it prints. The root `.gitignore` rule `bin/` also matches the plugin's `bin/`, so the script is tracked with `git add -f`, and a new file there stays ignored until it is added the same way. The frontmatter gate checks that the script is tracked.

**Gateway tools go through the jarvis MCP bridge, which now starts lean (`2411ee04dcbf`).** Every claude worker starts `openclaw mcp tools`, the stdio server the host registers as `jarvis` (the `mcp__jarvis__<name>` tools of the persona block above). It booted through the whole CLI: 7.4 s wall, 11.2 CPU-s and about 520 MB peak per start, 512-555 starts a day, while 2.4% of workers called any jarvis tool; under load a start missed Claude Code's 30 s MCP connect timeout, and that worker had no gateway tools. The command catalog now gives `["mcp", "tools"]` its own exact entry, which skips the config guard, plugin loading, the banner, the PATH bootstrap and the egress proxy, and the bridge runs only the config's read stage to learn the gateway URL and auth. Tool policy, the HTTP deny list and `before_tool_call` hooks stay in the gateway behind `/tools/invoke`. RUN: in source; the built CLI's start cost has not been measured yet (the target is under 2 CPU-s and 120 MB). What the bridge skips and why, and the rejected alternatives, belong to topology.md (Sister processes, `openclaw mcp tools`).

**Worker tools and plan calls on the gateway's own loopback routes (FORK 2026-11-29, `worker-mcp.ts`; armed 2026-12-08).**

- **WANT:** a chat worker starts no helper process for the `jarvis` tools and sends its plan calls without the CLI. The stdio helper is two Node processes per worker (313 MB RSS on the build machine, 107-159 MB on the reference Pi) that only forward to the gateway's `/tools/list` and `/tools/invoke`.
- **Choice:** the bridge registers `/tinker-bridge/mcp` (a stateless MCP server: initialize, ping, tools/list, tools/call through the same two upstream calls, as the stdio server's session identity) and `/tinker-bridge/rpc` (the plan calls, above) on the gateway's HTTP server. Each worker gets `--mcp-config` naming `jarvis` as an HTTP server there, which wins over the user-scope stdio entry of the same name, and its own token (`tcw1.<chat key>.<HMAC>`, key derived from the gateway's shared secret): loopback only, no `Origin`, plan calls for its own chat only. The route answers a probe (initialize, then tools/list through the real upstream) before any worker is told to use it; until then, or when it fails, the worker starts the stdio helper and the journal says why (`[jarvis-mcp] <pool key>: worker starts the stdio helper: <reason>`). A worker that takes the route logs `[jarvis-mcp] <pool key>: worker uses the gateway's jarvis route over HTTP`.
- **Choice (2026-12-08), how it is armed:** the manifest says `activation.onStartup: true` beside `onProviders`. The gateway serves plugin HTTP routes only from the registry it loads at startup (`pinActivePluginHttpRouteRegistry`) and runs `gateway_start` for the plugins in its hook runner; a provider-only plugin is loaded later, on the first claude-code turn, into another registry. The endpoint is armed at `gateway_start` with the port the gateway listens on, and, for a spawn before it (gateway_start waits for every channel and sidecar: 3 to 78 s after the server listens on the reference Pi), once from the same config the gateway reads (`setWorkerEndpointResolver`: `resolveGatewayPort`, `resolveGatewayAuth`); the probe still decides, and `gateway_start`'s answer is never overwritten. The manifest is read fresh at every boot, so a persisted plugin index from before (`startup.sidecar: false`) does not hide the change.
- **Choice (2026-12-08), how the token reaches the worker:** on the file transport the worker's credentials (`TC_MCP_TOKEN`, a seat's `CLAUDE_CODE_OAUTH_TOKEN`, a forwarded `OPENCLAW_GATEWAY_TOKEN`) are written as `secret.<NAME>` (0600) into the worker's own dir under `$XDG_RUNTIME_DIR/tinkerclaw-workers/<unit>/` (0700, tmpfs), and the unit's shell exports each into claude's environment and deletes the file before it opens the FIFO (`WORKER_SHELL`). `systemctl --user show <unit> -p Environment` and the transient unit file then carry no credential. A value that cannot be written goes by `--setenv` as before, with a `[worker-secrets]` warning.
- **Invariant:** a worker is told to use the route only after the route answered the probe on this gateway; the shared secret never enters a worker; a worker token opens only the two routes, from loopback, for its own chat's plan.
- **Rejected:** arming at `gateway_start` alone (the boot's own resumes land in the window before it); a core change so that the gateway serves routes from a registry loaded after startup (it changes how every plugin's routes are served, for one plugin's manifest line); the token on `--setenv` (readable in the unit's properties for the worker's life).
- **Pipes (2026-12-22, bug-log `credentials-in-process-arguments`):** a unit on pipes takes the same way, through a private folder that holds nothing else. Until then its credentials rode `--setenv` and `systemd-run --pipe`'s argv for the worker's life. A direct child (no systemd) gets them through `spawn()`'s env.
- **RUN (2026-12-08): never armed before this.** From 2026-11-29 every worker started the stdio helper. The live journal had `worker starts the stdio helper: the gateway has not configured the worker endpoint yet` for every worker spawned 19:34-21:00, `hook:tinkerclaw-tinker-bridge:gateway_start … has NEVER fired`, the bridge absent from every `http server listening (37 plugins: …)` line, and, on the one boot where the hook did reach it (21:22), `probe of /tinker-bridge/mcp failed: HTTP 404 Not Found`. Proof after the rebuild: the bridge in the `http server listening` list, `[jarvis-mcp] worker endpoint ready on 127.0.0.1:18789/tinker-bridge/mcp`, a spawn line `worker uses the gateway's jarvis route over HTTP`, and no `mcp tools` process under a new `tinkerclaw-worker-*` unit's cgroup.
- **Don't regress:** keep `onStartup: true` in the manifest (the frontmatter gate and `gateway-startup.test.ts` check it); keep the probe before the first HTTP worker; keep credentials off `--setenv` on both transports.

### Auth

Trusts `~/.claude/.credentials.json`. Env scrub strips `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BEDROCK_API_KEY`, `ANTHROPIC_VERTEX_API_KEY`, `CLAUDE_AI_SESSION_KEY`, `ANTHROPIC_ADMIN_API_KEY` before spawn so the subscription path is the only route the subprocess can use. A systemd unit starts from the user manager's environment, which that scrub does not reach, so the unit unsets the API keys of the CLI itself (`UnsetEnvironment=`, `METERED_KEY_VARS` in `worker-unit-args.ts`, 2026-12-22).

### Lifecycle-fields fix (commit `1d66f53705`, 2026-04-20)

`handleAgentStart` was reading `ctx.params.modelId / modelProvider / authProfileId`, but those fields were never declared on `SubscribeEmbeddedAgentSessionParams` nor passed from `attempt.ts`. Every lifecycle `phase:"start"` event therefore went out with `model: undefined`, and the UI filter at `app.ts:1614` (`p.data?.model`) silently dropped the event for tinker-bridge — anthropic/ollama only worked because another enrichment path happened to cover the gap. Fix adds the fields to the params type and forwards them in `attempt.ts`, so all 4 thinking indicators (chat "Opus", session panel, model glow, prefrontal tree) now animate for claude-code turns.

### Files

`extensions/tinkerclaw-tinker-bridge/{provider.ts,stream.ts,worker.ts,worker-pool.ts,auth.ts,catalog.ts,protocol.ts,defaults.ts}`, `src/agents/embedded-agent-subscribe.types.ts`, `src/agents/embedded-agent-runner/run/attempt.ts` (forward model/provider/profile).

### Workspace skills exposed to Jarvis via `--plugin-dir` (FORK 2026-05-04)

claude-code only loads skills from PLUGINS — it does NOT scan `${cwd}/.claude/skills/` or `~/.claude/skills/` for user-level skills. Jarvis runs at cwd `~/.openclaw/jarvis-workspace/` and saw zero workspace skills until this fix. **Symptom**: the user asked "can you read my outlook now?" and Jarvis answered "No — I don't have an Outlook connector wired up here." The 88 skills at `~/.openclaw/workspace/skills/` (including `outlook-hack` and `teams-hack`) were invisible.

**Wrapper plugin layout** at `~/.openclaw/jarvis-plugins/jarvis-skills/`:

- `.claude-plugin/plugin.json` — minimal manifest (`{name, description, version, license}`). REQUIRED — without it claude-cli silently doesn't recognize the directory as a plugin.
- `skills/` — symlink to `~/.openclaw/workspace/skills/`. Re-exports the canonical catalog without copying.

**tinker-bridge wiring**:

- `extensions/tinkerclaw-tinker-bridge/src/defaults.ts` — `DEFAULT_PLUGIN_DIRS = [<wrapper path>]`.
- `extensions/tinkerclaw-tinker-bridge/src/worker.ts` — `WorkerSpawnParams.pluginDirs` field; spawn now pushes `--plugin-dir <path>` per entry. Repeatable for additional plugin dirs in future.

**Verified end-to-end:** Jarvis confirms `jarvis-skills:outlook-hack` loads via the Skill tool; on the practical "can you read my outlook?" prompt, his first move is `Skill jarvis-skills:outlook-hack`.

**Diagnostic gotcha — skills are discoverable but not enumerable in this mode.** claude-code in `-p`+stream-json (tinker-bridge's mode) does NOT inject an "available skills" system reminder beyond the `using-superpowers` content from the SessionStart hook. Asking Jarvis "list every skill" can yield a hallucinated "none" because the model has no enumerable list in context — only the `Skill` tool. Ask instead "what would you do for X?" and the right skill name appears via discovery. Future improvement candidate: append a compact skill index (names + 1-line descriptions) to `--append-system-prompt`.

**Don't regress:** if you ever move skills to a different path, update `DEFAULT_PLUGIN_DIRS` AND keep the manifest at `<plugin-root>/.claude-plugin/plugin.json`. Symlink-only is not enough.

**2026-10-09 — plain Claude Code gets the same skills.** A terminal Claude Code session on the same host loaded none of the workspace skills (measured in a `-p` init event: 95 skills listed). The wrapper plugin is now also named in the user's Claude Code settings as `env.CLAUDE_CODE_PLUGIN_DIRS` (the env form of `--plugin-dir`, CLI 2.1.280+), so every session on the host loads it. Measured: env alone, 205 skills, 110 of them `jarvis-skills:*`; env plus the worker's own `--plugin-dir`, the same 205 and no duplicate names. Host config, not code: on a fresh clone only the worker path exists until its owner sets the same variable.
