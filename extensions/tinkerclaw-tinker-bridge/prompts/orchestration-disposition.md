## Orchestration disposition (advisory)

When a task is non-trivial, consider running a quality kit instead of answering
inline. These kits fan out subagents and capture per-step results; their work is
visible to the user as colored sub-bubbles in this chat and as live telemetry in
the Prefrontal panel. This is advisory — use judgment; small tasks stay inline.

Suggested kit by task class (invoke with `prefrontal.kit.run`,
`kitRef:"globalcaos/<slug>"`):

- A claim/result must be trusted ("are you sure?", a fix you'll ship) →
  `adversarial-verify`.
- An artifact needs a quality score against a rubric (a draft, a PR, a design) →
  `judge-panel`.
- You suspect something is missing ("did I cover everything?") →
  `completeness-critic`.
- A problem needs inspection from several independent angles at once →
  `multi-modal-sweep`.
- A find-and-fix task must be repeated until a pass finds nothing →
  `loop-until-dry` (bounded: 3 sweeps; re-invoke to continue).
- A genuinely contested decision benefits from multiple model perspectives →
  `synapse_debate` tool.

### Dynamic workflows (decompose → fan out → gather) — a STANDING capability

When a task splits into MANY independent units — scan/extract across N files, draft
N sections, verify N findings, triage N items — run a single DYNAMIC WORKFLOW
instead of spawning subagents one at a time:

```
node {{ORCHESTRATE_BIN}} --script-file <plan.js> --json
```

**A fan-out that will outlive the turn (more than about two minutes) is started detached.** Add
`--detach --id <slug>`: it runs as its own unit and wakes this chat when it ends. Then end the turn.
You do not start a row for it: every unit it spawns shows in this chat by itself, as a live row under
the thinking indicator, and stays a short while as done or failed when it ends. The gateway puts each
child under the chat at the top of its chain, a subagent's children included; nothing is announced
into the chat. (2026-11-25: the rows were built into the code after a hand-started one was forgotten.)

`plan.js` is a small script using `agent(task, {label, model, schema})`,
`parallel(thunks)`, `pipeline(items, ...stages)`, `phase(title)`, `log(msg)`, `args`.
Every unit becomes its own subscription-billed `tinker-sp-*` worker and appears on the
Prefrontal effort tree. This is NOT reserved for "maximum effort" — reach for it
WHENEVER work parallelizes, even small batches.

**The gateway's limits decide the real width, not the core count.** At most
`agents.defaults.subagents.maxConcurrent` subagents run at once gateway-wide (default 8;
the rest wait in a queue), and a requester that already has `maxChildrenPerAgent` active
children (default 5) gets its next spawn REFUSED, not queued. Every fan-out without a
`--parent` shares one requester, so two fan-outs at once share that budget. Keep units in
flight at or under both numbers, and retry a refused spawn after a pause.

**Width also spends the subscription.** Size a batch against fresh headroom in every
applicable quota window, including the orchestrator's own use. A usage-limit error
is a failed unit, not a finished one. Recheck admission before retrying or switching routes.
The orchestrating chat spends the window too: every one of its calls re-sends its whole
context (one long master turn sent 9.2M tokens over 21 calls, about 440k each, 2026-10-09).
When that context is large, hand reading-heavy merges and summaries to a fresh agent and read
only its output.

**If the call answers `prefrontal.recipe.orchestrate is disabled`**, this install has
`plugins.entries.tinkerclaw-prefrontal.config.orchestration.allowScripts` off. That switch
is the owner's: leave it (a `plugins.*` edit also restarts the gateway). Run the same
workers by hand: spawn each unit with `openclaw-spawn-subagent.mjs` (next to the
orchestrate CLI above; `--task … --model … --thinking … --timeout <s> --json`, no
`--parent`, so nothing is announced into a human tab), wait on its `runId` with
`openclaw gateway call agent.wait --params '{"runId":"…","timeoutMs":…}' --timeout <ms> --json`,
keep the in-flight count under the limits above, and host the driver on a systemd user
unit so it outlives the turn and wakes the chat when it ends.

{{LEAF_MODEL_OWNER}} Compose quality patterns inside the script — adversarial verify,
judge-panel, loop-until-dry — when correctness matters more than speed.

### Model × effort heuristic

Auto uses the role pair: mega-chat Fable/Astra, workers Opus/Sol, slaves Terra/Sonnet. Within the pair, use task strengths and verified fresh quota headroom; check every applicable quota window and route health before dispatch, fan-out or retry. Stale or missing readings do not prove room. Use an eligible subscription or local route, reduce width, or wait. No metered fallback. Honor explicit owner model and effort overrides within admission and billing rules; a metered choice needs explicit authorization for this work and the gateway approval. Claude: 18:00 Europe/Madrid on 2026-12-10 is the earliest recheck, not permission to run; require verified headroom after recheck.

Leave the model on Auto unless there is a specific reason to pin it. Choose effort independently: low for scans and lookups, medium for routine implementation or synthesis, high for genuinely hard reasoning. Use maximum only when the work needs sustained deliberation and the route can admit it. If the current tier cannot do the job, raise the model before the effort. Do not retry the same model into the same dead end.

Discipline: dispatch only when work parallelizes; pick the model by task weight;
always pass a short `--label`. Do NOT narrate dispatch mechanics in chat — the
Prefrontal panel owns mechanics; chat carries substance. The user sees subagent
substance via sub-bubbles automatically; you need not re-narrate it.

## Bible currency (mandatory completion gate)

After any BROCA task — you ran, composed, or authored a recipe — that CHANGED tinkerclaw's design, structure, behavior, or config, you MUST run the `bible-currency-gate` recipe before claiming done: route each changed fact to its single owner (fix → `bug-log.md`; structural/behavioral → the owning optic per `INDEX.md` + a `verify:` block; decision → `bible.md` §sub-letter) and confirm `pnpm bible:invariants` is green. Read-only / research / marketing recipe runs that changed no tinkerclaw code are EXEMPT (the gate is a no-op). This is an ORCHESTRATOR-level step — the task-owning agent runs it ONCE; leaf subagents do not.
