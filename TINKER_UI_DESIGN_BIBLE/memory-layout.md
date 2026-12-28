---
file: memory-layout.md
purpose: Where memory lives under the workspace + the ENGRAM root, who writes it, retention policy
audience: AI
last_verified: 2026-10-09
last_verified_commit: bbb34ec2530
single_owner: yes — directory map + writer + retention + the W/R path diagrams (WHERE a turn's data lands, sync vs deferred, evictable vs not) live here (both workspace/memory/ AND ~/.openclaw/engram/). Call ORDER is flows.md; state machines are lifecycles.md; the duplicate-implementation ledger is canonical-derivations.md.
see_also: topology.md (workspace symlinks), flows.md (sequence-of-calls — this optic owns WHERE data lands, not the call order), canonical-derivations.md (duplicate ledger + the plugin-SDK boundary crossing), crons.md (engram-consolidate writer), subagents-and-recipes.md (recipe/skill BEHAVIOR — selection, fitness scoring, never-delete), pii-boundary.md (everything under workspace/memory is PRIVATE), failures.md (what a dead vector index looks like from outside — "Faults that surface as silence"), embedder-fit.md (which embedding model, if any, memorySearch runs on this machine, and the governor its embedding calls go through)
verify:
  - name: workspace memory dir exists
    cmd: test -d ~/.openclaw/workspace/memory
  - name: people/ has profile files (at least 100)
    cmd: '[ "$(ls ~/.openclaw/workspace/memory/people 2>/dev/null | wc -l)" -ge 100 ]'
  - name: consolidation-state.json exists
    cmd: test -f ~/.openclaw/workspace/memory/consolidation-state.json
  - name: U2 curiosity-gaps dir has at least one daily jsonl
    cmd: python3 -c 'import glob,os; assert len(glob.glob(os.path.expanduser("~/.openclaw/workspace/memory/curiosity-gaps/*.jsonl"))) >= 1'
  - name: U9 ENGRAM links dir exists (link-index store)
    cmd: test -d ~/.openclaw/engram/links
  - name: U6 ENGRAM skill-library dir exists
    cmd: test -d ~/.openclaw/engram/skill-library
  - name: ENGRAM packs dir exists (persisted retrieval packs; the cold-session seed, FORK 2026-09-03)
    cmd: test -d ~/.openclaw/engram/packs
  # NOTE this one asserts the PLUGIN copy (memory_search tool + `openclaw memory` CLI). The
  # 2026-08-04 verify-the-shape work landed in the FORK copy, asserted by the three VECTOR
  # CONTRACT gates below. Two live trees — see "Two live trees own this table".
  - name: PLUGIN TWIN — extensions/memory-core ensureVectorTable reconciles the vec0 dim against the on-disk shape, not an early-undefined in-memory field (FORK 2026-06-23)
    cmd: python3 -c 'import os; t = open(os.path.expanduser("~/src/tinkerclaw/extensions/memory-core/src/memory/manager-sync-ops.ts")).read(); assert "sqlite_master" in t, "ensureVectorTable no longer reads the actual on-disk FLOAT[N] dim from sqlite_master — gating the DROP only on the in-memory this.vector.dims (undefined right after a restart) lets a stale 3072-dim table survive and reject every 1024-dim mxbai-embed-large insert. The correction MUST compare against the on-disk dim."'
  # VECTOR CONTRACT (2026-08-04) — pointers, not programs: FOUNDATION.md, "Three different
  # jobs, three different homes". Assertions + their negative test live in the script.
  - name: VECTOR CONTRACT — the FORK copy reads the vec0 shape back from sqlite_master BEFORE the fast path, and again after every CREATE
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node scripts/bible/memory-vector-contract.mjs --check=shape
  - name: VECTOR CONTRACT — an unfixable dim mismatch DISABLES vector search loudly instead of throwing on every insert
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node scripts/bible/memory-vector-contract.mjs --check=degrade
  - name: VECTOR CONTRACT — chunks_vec is still derived in two live trees and the count has not grown (ratchet; the LEDGER is owned by canonical-derivations.md)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node scripts/bible/memory-vector-contract.mjs --check=derivations
  - name: VECTOR CONTRACT self-test — each of the three checks goes RED when the thing it guards is broken
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node scripts/bible/memory-vector-contract.mjs --self-test
  - name: DIAGRAM W — onTurnComplete is still dispatched fire-and-forget, so every ENGRAM write stays inside the crash window
    cmd: python3 -c 'import os; t=open(os.path.expanduser("~/src/tinkerclaw/src/agents/embedded-agent-runner/run/attempt.ts")).read(); i=t.find(".onTurnComplete("); assert i > 0, "attempt.ts no longer calls onTurnComplete — diagram W in memory-layout.md is stale"; assert ".catch(" in t[i:i+1400], "onTurnComplete is no longer .catch()-chained fire-and-forget. If it is awaited now, the durability split drawn in diagram W (transcript survives a crash, ENGRAM writes do not) MUST be rewritten."'
  - name: DIAGRAM W — the deferred writers still fire from onTurnComplete
    cmd: python3 -c 'import os; t=open(os.path.expanduser("~/src/tinkerclaw/src/fork/attempt-hooks.ts")).read(); missing=[n for n in ("consumeToolEventsForRun", "insertAnatomyEvent", "ingestionRuntime", "extractAndIndex", "onCuriosityScan", "reasoning_tree_state") if n not in t]; assert not missing, "onTurnComplete lost deferred writers -> " + repr(missing) + " — update diagram W in memory-layout.md"'
  - name: DIAGRAM W+R — every symbol named in the two diagrams still exists at the named path
    cmd: python3 -c 'import os; root=os.path.expanduser("~/src/tinkerclaw"); want=["src/memory/engram/retrieval-integration.ts|export function assembleRetrievalPack(", "src/memory/engram/retrieval-integration.ts|export async function assembleRetrievalPackAsync(", "src/memory/engram/retrieval-integration.ts|async function ftsSearchChunked(", "src/memory/engram/retrieval-integration.ts|setImmediate as yieldToEventLoop", "extensions/tinkerclaw-total-recall/index.ts|function schedulePackRefresh(", "extensions/tinkerclaw-total-recall/index.ts|function loadPersistedPack(", "extensions/tinkerclaw-total-recall/index.ts|function persistPack(", "src/memory/engram/retrieval-integration.ts|DEFAULT_RETRIEVAL_MAX_TOKENS = 4096", "src/memory/engram/retrieval-integration.ts|FTS_TOP_N = 50", "src/memory/engram/search-index.ts|export function ftsSearch(", "src/memory/engram/search-index.ts|export async function vectorSearch(", "src/memory/engram/search-index.ts|applyFilters(store.readAll(), filters)", "src/memory/engram/event-store.ts|export function createEventStore(", "src/memory/engram/event-store.ts|appendFileSync(filePath", "src/memory/engram/ingestion.ts|export function createIngestionPipeline(", "src/memory/engram/ingestion.ts|DEFAULT_ARTIFACT_THRESHOLD_BYTES = 1024", "src/memory/engram/ingestion.ts|ingestedCount", "src/memory/engram/pointer-compaction.ts|export function pointerCompact(", "src/memory/engram/pointer-compaction.ts|export function estimateCacheTokens(", "src/memory/engram/pointer-compaction.ts|MARKER_TOKEN_ESTIMATE = 40", "src/memory/engram/task-conditioned-scoring.ts|export function taskConditionedScore(", "src/memory/engram/global-fts-bridge.ts|export function globalFtsSearch(", "src/memory/engram/global-fts-bridge.ts|export function globalFtsMultiSearch(", "src/memory/engram/daily-log-cache.ts|export function loadTodayDailyLog(", "src/memory/engram/entity-extraction.ts|export function extractEntities(", "src/memory/engram/entity-extraction.ts|export function entitiesToQueries(", "src/memory/engram/contradiction-gate.ts|export function hasWriteIntent(", "src/memory/engram/contradiction-gate.ts|export function findContradictions(", "src/memory/mmr.ts|export function mmrRerank", "src/fork/curiosity-store.ts|export function appendGap(", "src/fork/attempt-hooks.ts|export async function injectRetrievalPack(", "src/fork/attempt-hooks.ts|RETRIEVAL_PACK_MAX_TOKENS = 4096", "src/fork/attempt-hooks.ts|engram:retrieval-pack-inject", "src/agents/pi-extensions/retrieval-runtime.ts|function buildDefaultAssemble(", "src/agents/pi-extensions/retrieval-runtime.ts|export const getRetrievalRuntime", "src/agents/embedded-agent-runner/extensions.ts|searchIndex", "src/agents/embedded-agent-runner/extensions.ts|globalFtsSearch"]; bad=[w for w in want if w.split("|",1)[1] not in open(os.path.join(root, w.split("|",1)[0])).read()]; assert not bad, "the W/R diagrams in memory-layout.md name symbols that no longer exist -> " + repr(bad)'
  - name: DIAGRAM R — the LIVE injector is the memory PLUGIN via before_prompt_build, reaching ENGRAM through the plugin-SDK crossing
    cmd: python3 -c 'import os; root=os.path.expanduser("~/src/tinkerclaw"); p=open(os.path.join(root,"extensions/tinkerclaw-total-recall/index.ts")).read(); need=["openclaw/plugin-sdk/memory-engram", "before_prompt_build", "assembleRetrievalPackAsync(query, store", "assembleRetrievalPackAsync(query, ccStore", "prependContext: cached.pack", "CC_EXPERIENCE_BUDGET_SHARE = 0.35"]; miss=[n for n in need if n not in p]; assert not miss, "the LIVE read path drawn in diagram R changed -> " + repr(miss); sdk=open(os.path.join(root,"src/plugin-sdk/memory-engram.ts")).read(); assert "assembleRetrievalPackAsync" in sdk and "memory/engram/retrieval-integration.js" in sdk, "the plugin-SDK crossing no longer re-exports assembleRetrievalPackAsync from src/memory/engram — diagram R in memory-layout.md is stale"'
  - name: DIAGRAM R — the inline retrieval lane stays DEAD (injectRetrievalPack uncalled, pushPack unread)
    cmd: python3 -c 'import os; root=os.path.expanduser("~/src/tinkerclaw/src"); files=[os.path.join(dp,f) for dp,dn,fn in os.walk(root) for f in fn if f.endswith(".ts") and not f.endswith(".test.ts")]; texts=dict((q, open(q, errors="ignore").read()) for q in files); hooks=os.path.join(root,"fork/attempt-hooks.ts"); rt=os.path.join(root,"agents/pi-extensions/retrieval-runtime.ts"); callers=sorted(os.path.relpath(q,root) for q,t in texts.items() if "injectRetrievalPack(" in t and q != hooks); readers=sorted(os.path.relpath(q,root) for q,t in texts.items() if "pushPack" in t and q != rt); assert not callers and not readers, "an inline-retrieval DEAD SEAM came alive -> callers " + repr(callers) + " readers " + repr(readers) + " — the DEAD-SEAM note under diagram R in memory-layout.md must be re-derived"'
  - name: DIAGRAM R — the vendored ENGRAM twin stays collapsed and the SDK crossing still exists
    cmd: python3 -c 'import os; root=os.path.expanduser("~/src/tinkerclaw"); d=os.path.join(root,"extensions/tinkerclaw-total-recall/src"); assert not os.path.isdir(d), "the vendored ENGRAM twin under extensions/tinkerclaw-total-recall/src/ is BACK — diagram R in memory-layout.md draws src/memory/engram/ as the single implementation"; assert os.path.isfile(os.path.join(root,"src/plugin-sdk/memory-engram.ts")), "the plugin-SDK crossing is gone — deleting it is what pushed the plugin into vendoring the first time"'
  - name: DIAGRAM E — NON_EVICTABLE_KINDS is exactly compaction_marker + persona_state + system_event, tokens are ceil of chars over 4, and eviction stays lossless
    cmd: python3 -c 'import os,re; base=os.path.expanduser("~/src/tinkerclaw/src/memory/engram"); t=open(base + "/event-types.ts").read(); m=re.search(r"NON_EVICTABLE_KINDS[^=]*=\s*new Set\(\[(.*?)\]\)", t, re.S); assert m, "NON_EVICTABLE_KINDS not found in src/memory/engram/event-types.ts"; got=sorted(set(re.findall(r"[a-z_]{4,}", m.group(1)))); assert got == ["compaction_marker", "persona_state", "system_event"], "NON_EVICTABLE_KINDS changed to " + repr(got) + " — update the Retention and eviction table in memory-layout.md"; es=open(base + "/event-store.ts").read(); assert "Math.ceil(text.length / 4)" in es, "estimateTokens is no longer ceil of chars over 4 — the Retention and eviction section quotes that as the eviction accounting unit"; pc=open(base + "/pointer-compaction.ts").read(); assert "Compaction invariant violated" in pc and "store.readById" in pc, "the pointerCompact store-readback guard is gone — eviction is no longer provably lossless and diagram E in memory-layout.md is wrong"'
  - name: MEMORY.md index budget ships watch-only at 8000 chars, and the shipped template calls MEMORY.md an index (2026-10-25)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'export const DEFAULT_MEMORY_INDEX_MAX_CHARS = 8_000;' src/agents/embedded-agent-helpers/bootstrap.ts && grep -qF 'export const DEFAULT_MEMORY_INDEX_WARNING_MODE = "watch";' src/agents/embedded-agent-helpers/bootstrap.ts && grep -qF 'It is an index, not the memory itself.' docs/reference/templates/AGENTS.md
  - name: KEYWORD LEG — buildFtsQuery ORs the quoted keywords in both trees (an AND found no row for 40 of 40 natural-language questions, so the 0.7/0.3 hybrid ran vector-only; 2026-10-29)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'return quoted.join(" OR ");' src/memory/hybrid.ts && grep -qF 'const keywords = extractKeywords(raw);' src/memory/hybrid.ts && grep -qF 'return quoted.join(" OR ");' extensions/memory-core/src/memory/hybrid.ts && ! grep -qF 'quoted.join(" AND ")' src/memory/hybrid.ts extensions/memory-core/src/memory/hybrid.ts
---

# Memory layout — workspace directory map

All paths below are under `~/.openclaw/workspace/memory/` unless otherwise noted. This entire tree is PRIVATE (lives in jarvis-brain GitLab repo). It is NEVER symlinked into public tinkerclaw.

## The two paths — W (write) and R (read)

Memory has more moving parts than any other subsystem in the harness. Read these two diagrams before the directory map: the map says WHAT each store holds, the diagrams say HOW a turn's data gets in and back out.

> **Scope (single-owner discipline).** These diagrams own **where each piece of a turn LANDS and what survives a crash** — store ownership + durability. They do NOT own the sequence of calls (flows.md), state machines (lifecycles.md), or the duplicate-implementation ledger (canonical-derivations.md). If the call ORDER changes, edit flows.md; if a piece of a turn starts landing in a different store, edit here.

### W. Write path — what a turn produces, and where each piece lands

The load-bearing fact: **`attempt.ts` returns the turn without waiting for a single memory write.** The post-turn hook is dispatched fire-and-forget — `_forkAttemptHooks.onTurnComplete({…})` at `src/agents/embedded-agent-runner/run/attempt.ts:3539`, `.catch()`-chained at `:3555`, with the `return` immediately after at `:3559`. That gives exactly two durability classes:

- **Synchronous, on the turn — survives a crash.** The session transcript. pi-agent-core's `SessionManager` has already persisted the assistant text before the hook runs; that ordering is precisely why `onTurnComplete`'s tool entries trail the assistant message in jsonl order and need a reorder pass on read (`src/gateway/session-utils.fs.ts:305`, applied at `:301` via `reorderTinkerBridgeToolBlocks` `:349`).
- **Deferred, after the turn — lost on a crash.** Every ENGRAM write, the EEG anatomy row, the link index, the curiosity gap, the reasoning trace. Kill the process (or restart the gateway) between "turn returned" and "hook finished" and all of them vanish silently: the reply the user saw is in the transcript but never entered memory.

```mermaid
flowchart TD
  A["attempt.ts — model turn"]

  subgraph sync["1 · ON THE TURN — synchronous · SURVIVES A CRASH"]
    TX[("session transcript<br/>~/.openclaw/agents/AGENT/sessions/SESSION_ID.jsonl<br/>writer — pi-agent-core SessionManager")]
  end

  subgraph deferred["2 · AFTER THE TURN — onTurnComplete, never awaited · LOST ON CRASH"]
    H["onTurnComplete<br/>src/fork/attempt-hooks.ts:900"]
    TB["drain tinker-bridge tool buffer<br/>consumeToolEventsForRun :920<br/>appendCustomEntry :943"]
    AN["insertAnatomyEvent<br/>attempt-hooks.ts:1051"]
    ING["ingestionRuntime.ingest<br/>attempt-hooks.ts:1126 · ingestion.ts:251"]
    LNK["linkBuilder.extractAndIndex — U9<br/>attempt-hooks.ts:1160<br/>nested fire-and-forget INSIDE the ingest .then"]
    CUR["onCuriosityScan then appendGap — U2<br/>attempt-hooks.ts:1177 · curiosity-store.ts:484"]
    TOT["eventStore.append reasoning_tree_state — U10<br/>attempt-hooks.ts:1197 · opt-in, usually inert"]
  end

  subgraph nightly["3 · NIGHTLY — engram-consolidate cron 04:00 · crons.md"]
    CONS["src/cron/jobs/engram-consolidate.ts<br/>plus memory/engram/sleep-consolidation.ts"]
  end

  subgraph stores["WHERE IT LANDS"]
    EV[("engram/events/SESSION_KEY.jsonl<br/>append-only · event-store.ts:106 appendFileSync")]
    ART[("engram/artifacts/<br/>tool output over 1 KB · ingestion.ts:230")]
    EMB[("engram/embeddings/<br/>REMOVED 2026-10-29 — nothing writes or reads it")]
    LK[("engram/links/SESSION_KEY.jsonl")]
    GAP[("workspace/memory/curiosity-gaps/YYYY-MM-DD.jsonl")]
    DBA[("EEG context-anatomy SQLite")]
    KN[("engram/skill-library/ · recipe-archive/<br/>failure-state.json · reconciliation-ledger.json<br/>reflections/YYYY-MM-DD.jsonl")]
  end

  A -->|"assistant text persisted BEFORE the hook fires"| TX
  A -.->|"fire-and-forget · attempt.ts:3539"| H
  H --> TB
  H --> AN
  H --> ING
  H --> CUR
  H --> TOT
  ING --> LNK
  TB --> TX
  AN --> DBA
  ING --> EV
  ING -->|"externalise large tool output"| ART
  TOT --> EV
  EV -.->|"REMOVED 2026-10-29 — the embedding worker this fed had no reader<br/>see the embeddings-lane invariant below"| EMB
  LNK --> LK
  CUR --> GAP
  EV --> CONS
  CONS --> KN
```

**Invariants**

- The transcript is the ONLY per-turn record with a durability guarantee. Anything that must survive a crash cannot be written from `onTurnComplete`.
- `createIngestionPipeline` keeps an internal cursor (`ingestedCount`, `ingestion.ts:254`) so re-calling `ingest()` on a growing snapshot never double-writes — `attempt.ts` retry loops are safe.
- Every store above is either **append-only JSONL** (events, links, curiosity gaps, reflections) or **whole-file JSON written temp-then-rename**. Nothing on the write path is mutated in place.
- **The embeddings lane is REMOVED (2026-10-29); the WANT stays.** Until then `eventStore.append` was monkey-patched to enqueue every event into an embedding worker as soon as a hard-coded `mxbai-embed-large` provider object was built, and building it contacts no server, so the lane armed itself whether Ollama was up or not. Its `.vec` files under `engram/embeddings/` had no reader: the vector-upgraded retrieval runtime they fed is the dead inline lane under diagram R (`injectRetrievalPack` has no caller). No `.vec` file was written after 2026-10-13, and the setup line `[engram] Hybrid retrieval active: FTS + vector` was false every time it printed. The runner now keeps only the FTS retrieval runtime (`searchIndex: globalFtsSearch`). **WANT:** semantic recall over ENGRAM events, taking its model from the per-machine embedder fit and its calls through the governor (embedder-fit.md), and wired only together with a reader on the live path.
- This whole lane is inline-ENGRAM, gated by `isInlineMode("engram")` (`attempt-hooks.ts:74`, key `fork.cognitive.engram`, absent ⇒ inline) and by `agents.defaults.compaction.mode === "engram"` at session setup (`extensions.ts:146`). Set either off and every deferred write above is silently absent — see config-shape.md.

### R. Read path — query → retrieval pack → prompt

**The live injector is the memory PLUGIN, not the inline runtime.** `tinkerclaw-total-recall` registers a `before_prompt_build` hook (`extensions/tinkerclaw-total-recall/index.ts:1409`, priority 50) and returns `{ prependContext }`; the plugin host merges it (`src/plugins/hooks.ts:290`) and `attempt.ts:2712` prepends it to the TURN prompt (`resolvePromptBuildHookResult` at `:2703`), not the system prompt. FORK 2026-10-10 (`a7b82f1e752`): the pack changes every turn, so as `prependSystemContext` a warm Claude Code worker saw it only at spawn and every change moved the whole cached system-prompt prefix; it now rides the turn, like the other per-turn hook blocks. The pack itself is built by **`assembleRetrievalPackAsync`** (`src/memory/engram/retrieval-integration.ts:377`) — the YIELDING variant introduced 2026-09-03 — reached across the sanctioned boundary crossing `openclaw/plugin-sdk/memory-engram` → `src/plugin-sdk/memory-engram.ts:87`.

**Why the drawing names the Async twin (FORK 2026-09-03).** `assembleRetrievalPack` (`retrieval-integration.ts:236`) is SYNCHRONOUS — it returns a string, not a promise — so the `await Promise.all([…])` the plugin wrapped around it resolved values that had already been computed, and handed the event loop back exactly never. `assembleRetrievalPackAsync` (`:377`) chunks the one unbounded loop (`ftsSearchChunked` `:303`, which still delegates each slice to `ftsSearch`) and awaits `setImmediate as yieldToEventLoop` (`:9`) between slices (`:338`) and around the bounded stages (`:400`, `:405`). The synchronous variant still exists and is still re-exported by the SDK, but it has NO production caller left inside the gateway — anything running in-process must call the Async one.

**And the build is no longer on the critical path at all.** All three branches of the hook return in the SAME TICK: fresh → the cached pack verbatim; stale-but-held → the held pack plus a scheduled rebuild (`:744`); cold → the pack this session last PERSISTED to disk (`~/.openclaw/engram/packs/`, max age 24 h) or an empty seed, plus a scheduled rebuild (`:795`). The assembled pack therefore lands in the CACHE, never in the prompt of the turn that triggered it — the freshest a turn can be is one turn behind. The latency policy behind that trade is owned by turn-latency.md; what this optic owns is WHERE the pack lands, which is the `packs/` store below.

**The refresh itself, off the main thread (FORK 2026-09-23, chat-history-incremental-rehaul).** Three changes to `schedulePackRefresh` → `refreshPackInBackground`, none of which move WHERE the pack lands:

1. **Single-flight, coalesced scheduler.** `createPackRefreshScheduler` (`extensions/tinkerclaw-total-recall/index.ts`) runs at most one session's refresh at a time; a request for the session already queued replaces its args in place, a request for the session already RUNNING becomes one follow-up (latest args win) enqueued at the tail when the run ends, and a session may not start again sooner than `PACK_REFRESH_MIN_INTERVAL_MS = 60_000` after its own last refresh ENDED (a cold, never-seeded session bypasses the interval). Before this, every call spawned its own `setImmediate` guarded only by a per-session boolean, and two rapid requests for the same session could overlap. **Two hardening fixes (FORK 2026-09-23, F10):** a run that hangs past `PACK_REFRESH_WATCHDOG_MS = 180_000` is abandoned — its slot is freed exactly once, by the run ending normally or by the watchdog, and a late settle after abandonment is ignored (no second end/`onError`, reported once via `onLateSettle`); and a queued refresh whose args were coalesced in place now `resolveStores()`s its store/ccStore/counts AT RUN TIME (`packRefreshInputs()`, called inside `refreshPackInBackground`'s own try, at both hook call sites) instead of at enqueue time, so a coalesced request searches the current store rather than the one captured when it was first queued.
2. **Exact trigram prefilter (`src/memory/engram/trigram-index.ts`).** `TrigramIndex` maps hashed trigrams (13-bit buckets) to a bitset of events; a query term's candidate set is the AND of its trigrams' rows — a superset of the true hits (hashing only merges buckets, never drops a real hit), so the existing exact `indexOf` scoring still runs unchanged on the narrowed candidate set. `ftsSearch`/`ftsSearchChunked` (`retrieval-integration.ts`) are otherwise unchanged: same scoring, same chunked/yielding shape (`ftsSearchChunked`, `setImmediate as yieldToEventLoop` — verify strings below). Measured on the live cc-experience store (76 MB, 10,173 events): CPU per `ftsSearch` call fell from 8.3–16.9 s to 4.4–6.9 s; the remaining cost is the exact `countOccurrences` scan over true hits (19–28% of the corpus, cost-weighted) plus residual trigram false positives, which no bucketed prefilter removes.
3. **FTS worker thread (`src/memory/engram/fts-worker.ts` + `fts-worker-client.ts`).** For any store over `FTS_SINGLE_SLICE_MAX_EVENTS` (200 events), `assembleRetrievalPackAsync`'s step-1 search runs `ftsSearchOffThread()` first: a persistent worker thread (since 2026-12-09 it holds NO parsed corpus: one on-disk SQLite FTS5 trigram index per events file, `fts-disk-index.ts`, extended from the last indexed byte offset, candidate lines read from the JSONL by offset; see "Gateway RAM: the engram FTS worker" at the end of this file; until then it kept its own parsed per-file corpus, trigram index and lower-case memo) answers `{filePath, query, topN, filters, count, fingerprint}` with hit positions verified against the caller's own snapshot (count + an FNV-1a fingerprint over `(id, contentLength)`, so a mismatched snapshot is refused, never silently searched stale). `undefined` from the client (`ftsSearchOffThread`) means "search in-thread" — the unchanged `ftsSearchChunked` path, and since 2026-12-09 only for a store whose file is under the in-thread bound (`inThreadFtsRefusal`, search-index.ts; a larger store gets `[]` and a log line, never a whole-file parse on the event loop) — and covers: the worker failing to spawn, crashing, erroring, timing out (`FTS_WORKER_TIMEOUT_MS = 120_000`, FORK 2026-09-23, was `30_000`), refusing the snapshot, or the kill switch `OPENCLAW_TOTAL_RECALL_FTS_WORKER=0` (also accepts `false`/`off`/`no`, read per call). **Observability + hardening, FORK 2026-09-23 (F4):** every fallback (backoff and shutdown included; the kill switch is not a fallback) is counted and logged at INFO, rate-limited to ≤1 line per kind per minute (`FTS_FALLBACK_LOG_INTERVAL_MS = 60_000`, `noteFallback(kind, err)`, `fallbacks=<total> <kind>=<n>`); a refused snapshot — fingerprint mismatch OR the corpus holding fewer events than the snapshot, the same stale-corpus condition on both branches — is re-read once (`syncCorpus` again; since 2026-12-09 the disk index is rebuilt once, at most once per file inode, size and mtime) before refusing; and the worker's heap is capped at `FTS_WORKER_MAX_OLD_GENERATION_MB = 2048` via `resourceLimits`, on both the dist entry and the tsx bootstrap. A crash-looping worker backs off `FTS_WORKER_RESPAWN_BACKOFF_MS = 60_000` before respawning. The gateway's `gateway_stop` hook calls `shutdownFtsWorker()` (re-exported through `src/plugin-sdk/memory-engram.ts`) so the worker does not outlive the process. Measured on the live cc-experience + session-store copy (both packs, session 1,300 tokens + cc 700 tokens, per `refreshPackInBackground`'s own `Promise.all` shape): **main-thread CPU per refresh fell from 3.3–6.3 s to 70–110 ms** (about 98%); wall time and total process CPU are roughly unchanged, because the same work now runs serialized on the worker thread instead of interleaved on the main one. Cost then: about +170 MB steady RSS once the worker had loaded a file, and a transient +420 MB peak on the FIRST cold load of the 76 MB cc-experience store; at 309 MB that became ~1 GB steady and 1.9 GB at every start, and the 2048 MB cap never bound (the gateway's NODE_OPTIONS `--max-old-space-size` overrides Worker resourceLimits). Replaced by the disk index on 2026-12-09.

Neither the trigram prefilter nor the worker thread changes what a pack CONTAINS — every comparison across ~2,500 search cases and ~100 real packs is exact (same event identities, `Object.is`-equal scores, byte-identical packs by sha256) between the old linear in-thread scan and the new path, in every mode (in-thread, worker, kill-switched).

```mermaid
flowchart TD
  Q["turn query — payload.query or userMessage or prompt"]
  HOOK["before_prompt_build hook runner<br/>attempt.ts:2563 · attempt.prompt-helpers.ts:147"]
  PL["total-recall plugin hook, priority 50<br/>extensions/tinkerclaw-total-recall/index.ts:643"]
  SKIP{"sessionKey contains heartbeat or cron?"}
  DROP["return — automated sessions get no pack<br/>index.ts:656"]
  FRESH{"pack cache still fresh?<br/>packIsStillFresh index.ts:492<br/>under 20 new events AND under 30 min"}
  REUSE["return the PREVIOUS pack VERBATIM<br/>byte-identical prompt keeps the worker<br/>and the prompt-cache prefix alive"]
  STALE["a pack IS held but is stale — serve it ANYWAY<br/>index.ts:744 · stale-while-revalidate"]
  SEED["cold session — serve the pack last PERSISTED to disk<br/>loadPersistedPack index.ts:288 · max age 24h at :277<br/>or an EMPTY seed · index.ts:795"]
  REFRESH["schedulePackRefresh index.ts:605<br/>then refreshPackInBackground index.ts:522 — OFF the critical path<br/>the hook returns in the SAME TICK; the fresh pack lands NEXT turn<br/>the latency policy is owned by turn-latency.md"]

  subgraph budget["two sources, separate budgets — index.ts:539"]
    SB["session budget<br/>budgetTokens 2000 minus cc share · index.ts:621"]
    CB["cc-experience budget<br/>CC_EXPERIENCE_BUDGET_SHARE 0.35 · index.ts:375"]
  end

  subgraph asm["assembleRetrievalPackAsync — the YIELDING assembler, FORK 2026-09-03<br/>retrieval-integration.ts:377 · called at index.ts:548 session and :551 cc"]
    FT["FTS, FTS_TOP_N 50 · over 200 events: ftsSearchOffThread, the FTS worker<br/>over its on-disk SQLite trigram index, candidates read by offset, 2026-12-09<br/>else ftsSearchChunked: trigram-prefiltered TF scan over store.readAll,<br/>refused for a store file over the in-thread bound"]
    TC["taskConditionedScore<br/>task-conditioned-scoring.ts:132"]
    MM["MMR dedup, lambda 0.7"]
    YD["setImmediate as yieldToEventLoop · retrieval-integration.ts:9<br/>awaited between slices :338 and around the bounded stages :400 :405"]
    PKT["token-bounded lines under header Retrieved Context<br/>budget DEFAULT_RETRIEVAL_MAX_TOKENS 4096"]
  end

  subgraph src2["WHAT IT READS — both are per-store JSONL scans"]
    SESS[("engram/events/SESSION_KEY.jsonl<br/>this session · getOrCreateStore index.ts:101")]
    CCS[("engram/events/cc-experience.jsonl<br/>distilled Claude Code experience<br/>getCcExperienceStore index.ts:344")]
  end

  OUT["sections — Retrieved Memory Context<br/>plus From the Shared Memory Bank"]
  CACHE[("packCache index.ts:574 + persistPack index.ts:316<br/>~/.openclaw/engram/packs/SESSION_KEY.json<br/>the assembled pack lands HERE, never in THIS turn prompt")]
  MERGE["prependContext merged<br/>src/plugins/hooks.ts:290"]
  SP["prepended to the TURN prompt, not the system prompt<br/>attempt.ts:2712 · FORK 2026-10-10"]

  Q --> HOOK --> PL --> SKIP
  SKIP -->|yes| DROP
  SKIP -->|no| FRESH
  FRESH -->|yes| REUSE --> MERGE
  FRESH -->|"no, a pack is held"| STALE --> MERGE
  FRESH -->|"no, nothing in memory"| SEED
  SEED -->|"a persisted pack, else the shared-bank seed (2026-10-09)"| MERGE
  STALE --> REFRESH
  SEED --> REFRESH
  REFRESH --> SB
  REFRESH --> CB
  SB --> FT
  CB --> FT
  FT -.->|reads| SESS
  FT -.->|reads| CCS
  FT -.->|yields| YD
  MM -.->|yields| YD
  FT --> TC --> MM --> PKT --> OUT --> CACHE
  CACHE -.->|"read by the NEXT turn"| FRESH
  MERGE --> SP
```

**2026-10-09 — cold sessions, query size, `engram.search`.** A brand-new session used to get nothing on its first turn (190 of 230 measured empty packs). The SEED branch now serves the latest shared-bank section when no persisted pack exists (`renderSharedBankSection`, persisted at `packs/_shared-bank.json`, logged `source=shared-bank`), still marked `seeded` so the rebuild replaces it. The refresh queries `packQuery(prompt)`, the prompt's last 2,000 chars, not the whole prompt (full-text cost on the 93 MB bank: ~3 s at 1K chars, 71-85 s at 45K). The `engram.search` RPC searches one store, `events/<sessionKey>.jsonl` (`agent:main:main` when omitted), returns at most 20 hits cut by count and clips each at 4,000 chars; the library packer now skips an oversized hit instead of stopping (bug-log `[engram-search-empty]`).

**⚠️ The whole INLINE retrieval lane is DEAD — and its instrument reads NEVER by construction** (verified at HEAD `e57d22f5fcf`). This is exactly the "registered means running" conflation `src/infra/instrument-liveness.ts` exists to catch, so read it carefully before touching retrieval:

1. **`injectRetrievalPack`** (`src/fork/attempt-hooks.ts:309`) has ZERO callers. `attempt.ts` imports `* as _forkAttemptHooks` but calls only `applyMidContextReinjectHook` (`:2892`), `captureForensicDumpHook` (`:2975`), `interceptTextToolCalls` (`:3345`) and `onTurnComplete` (`:3539`). The single textual hit elsewhere (`src/fork/reasoning-runtime.ts:227`) is a COMMENT describing a wiring that does not exist.
2. Because that function is the only reader of `rt.assemble` (`attempt-hooks.ts:326`), **`buildDefaultAssemble` (`src/agents/pi-extensions/retrieval-runtime.ts:156`) assembles a pack nothing consumes.** Everything reachable only from it is therefore dead too: `loadTodayDailyLog`, `hasWriteIntent`/`findContradictions`, `extractEntities`/`entitiesToQueries`, `expandViaBacklinks` (`:85`), the recency boost (`:239`), and `mmrRerank` at `:249`.
3. **`RetrievalRuntime.pushPack`** (`retrieval-runtime.ts:57`) has ZERO readers.
4. The `engram:retrieval-pack-inject` instrument is DECLARED at `attempt-hooks.ts:59` and FIRED at `:335` — inside the uncalled function. **It can only ever report NEVER; do not read it as evidence either way.**

**Consequence — `engram-fts.db` is on the dead lane.** `globalFtsSearch` / `globalFtsMultiSearch` (`src/memory/engram/global-fts-bridge.ts:22` / `:93`) are the only readers of `~/.openclaw/engram/engram-fts.db` (`:16`), and they are wired only into the inline runtime (the FTS `setRetrievalRuntime` in `extensions.ts`, the only wiring left since its vector-upgraded twin was removed on 2026-10-29; `retrieval-runtime.ts:197`; plus `contradiction-gate.ts:128`, which is itself reached only from `buildDefaultAssemble`). Nothing in the repo WRITES that file either. The pack the model actually gets comes from a term-frequency scan of two JSONL stores (in-thread for a small store, the FTS worker's on-disk trigram index for a large one since 2026-12-09; same scores either way), so **recall today is lexical TF over this session plus the cc-experience store — there is no cross-session semantic recall on the live path.** `vectorSearch` (`search-index.ts:120`) exists and is session-local (`applyFilters(store.readAll(), filters)` at `:137`) but sits behind the same dead runtime.

**Twin collapse — done, do not redraw it.** The 26-file vendored copy under `extensions/tinkerclaw-total-recall/src/` was deleted at HEAD `e57d22f5fcf`; `assembleRetrievalPack` now has ONE implementation — plus the `assembleRetrievalPackAsync` yielding twin beside it in the same file (FORK 2026-09-03), which is the one the live path calls — and the plugin reaches it through the plugin-SDK surface. The duplicate ledger and the "boundary rule with no crossing launders coupling into duplication" reasoning are owned by canonical-derivations.md — see there, not here.

## Directory map

### `people/` — people-profile cards

- **Writer:** `tinkerclaw-people` plugin (via `people.update_consulted_at`) + the `people-profiles` cron (auto-generation from WhatsApp inbound).
- **Reader:** `tinkerclaw-people` plugin (`people.{resolve,read,list}` RPCs); auto-reply pipeline (sender-profile prefetch via `people-prefetch.ts`).
- **Layout:** `people/<slug>/profile.md` + aliases file.
- **Cardinality:** ~1014 aliases / ~1223 profile files (2026-05-04 snapshot).
- **Retention:** unbounded; consolidation cron removes stale alias mappings.

### `morning-briefings/`

- **Writer:** `morning-briefing` cron at 07:00; user `/new` flow may also append a user-pass.
- **Reader:** Tinker UI `/new` flow, user.
- **Layout:** `YYYY-MM-DD.md` (cumulative passes) + `YYYY-MM-DD-preflight.json` (preflight matrix).
- **Critical:** cron pass = audit; user `/new` = pass-1. See M8 in failures.md.

### `knowledge/`

- **Writer:** mostly hand (Jarvis adds knowledge files at user request).
- **Reader:** memorySearch retrieval, ad-hoc reads.
- **Notable files:** `INDEX.md`, `evolution-log.md`, `ripple-tracker.md`, `tinkerclaw-tinker-bridge.md`, `tinkerclaw-people-plugin.md`, `tinkerclaw-whatsapp-plugin.md`, `wa-owner-prefix-invariant.md`, `whatsapp-strategy.md`, `cost-aware-model-routing.md`, `hermes-agent-analysis.md`, `operational-lessons.md`, and a private work-projects state note.

### `butler-log/`

- **Writer:** `life-butler` cron + user-facing butler interactions.
- **Reader:** morning-briefing cron (carryover), Jarvis context.
- **Layout:** `INDEX.md`, `butler-scope.md`, `dates-registry.md` (anniversaries / birthdays / flowers), `YYYY-MM-DD.md` per day.

### `online-presence/`

- **Writer:** `online-engagement` cron.
- **Reader:** morning-briefing (online income priority axis).
- **Layout:** `engagement-state.json` + `YYYY-MM-DD.md` daily.

### `security-reports/`

- **Writer:** `security-updates-check` cron.
- **Layout:** `META.md` + `YYYY-MM-DD-report.md` daily.

### `self-evolution/`

- **Writer:** `self-evolution` cron.
- **Layout:** `index.md`, `model-intelligence-state.json`, `YYYY-MM-DD.md` daily.

### `spiritual-tech/`

- **Writer:** `spiritual-tech` cron.
- **Layout:** `interests.md`, `ethics-codex.md`, `YYYY-MM-DD.md` daily.

### `whatsapp-summaries/`

- **Writer:** wind-down or related cron (TBD; confirm).
- **Layout:** `YYYY-MM-DD.md` per day.

### `consolidation-logs/`

- **Writer:** `cleaning-lady` (memory consolidation) cron.
- **Layout:** `YYYY-MM-DD.md` daily.

### `maintenance-reports/`

- **Writer:** `fork-scanner` cron + ad-hoc.
- **Layout:** `YYYY-MM-DD.md` + `YYYY-MM-DD-fork-sync.md` + `YYYY-MM-DD-wind-down.md`.

### `cron-receipts/`

- **Writer:** cron scheduler itself.
- **Layout:** `YYYY-MM-DD-<jobId>.json` per run.
- **Note:** this is a flat archive of run outcomes; the rolling `~/.openclaw/cron/runs/<jobId>.jsonl` is the live tail.

### `bugs/`

- **Writer:** Jarvis when documenting unresolved bug reports.
- **Layout:** `INDEX.md` + `BNNN-<slug>.md` files.

### `ai-research/`

- **Writer:** Jarvis tracking external AI development.
- **Layout:** `agent-oss-tracklist.json`, `fork-watchlist.json`, `fork-survey/YYYY-MM-DD.md`.

### `chat-profiles/`

- **Writer:** auto-reply pipeline writing per-chat config (chat-rhythm settings, response policy overrides).
- **Layout:** per chat-jid subdirectories.

### `shopping/`

- **Writer:** marketplace-watcher cron, ad-hoc.
- **Layout:** `watchlist-state.json`.

### `curiosity-gaps/` — U2 intrinsic-motivation episodic buffer (J8 THALAMUS)

- **Writer:** `appendGap()` in `src/fork/curiosity-store.ts`. PRODUCERS: the `2a` hedging/uncertainty detector wired into `attempt-hooks.ts` `onTurnComplete` (`source:"lcm-entropy"`), a prefrontal NO-MATCH (`2e`, `source:"no-match"`), retrieval miss, or user correction. RPC surface: `fork.curiosity.logGap/topGaps/resolveGap` (`curiosity-rpc.ts`).
- **Reader:** `readGaps()`/`topGaps()`; auto-indexed by `memorySearch` (any new dir under workspace/memory/ is picked up — see "Writer ↔ reader summary").
- **Layout:** `YYYY-MM-DD.jsonl` — one append-only JSONL of `Gap` records per day.
- **Atomic-write:** JSONL append is naturally append-safe (single `O_APPEND` write); any future daily-index summary must go read-modify-write-rename (`feedback_atomic_store_writes`).
- **Invariant — no self-output-as-truth:** `source:"lcm-entropy"` gaps are _questions_, not facts; resolution must come from an EXTERNAL channel (`resolutionSource` recorded here; "external-only" enforced in the active-learning cron body).
- **Dedupe:** NO-MATCH spam collapses by `(recipe|tool|reason)`; other sources by `(source|topic)` — frequency counted, never duplicated.
- **Note:** the ONLY OSS-harness (U1–U12) store under `workspace/memory/`; the rest live under the ENGRAM root — see below.

## Engram + compaction state

- `consolidation-state.json` — the last run of the nightly memory-consolidation routine: its time, the inputs and the counts (`crons/memory-consolidation/routine.md` of the tinker-bridge, step 9). (Lives under `workspace/memory/`; at the ENGRAM root the nightly job keeps one file of the same name with a map of all sessions — see next section.)
- See J1 (ENGRAM) and J14 (MNEMOSYNE) for the full memory-engine theory.

## ENGRAM root — `~/.openclaw/engram/` (OSS-harness stores)

A SECOND private memory tree, distinct from `workspace/memory/`. Root resolves to `join(process.env.HOME ?? "~", ".openclaw", "engram")` in the inline-runtime branch (`src/agents/embedded-agent-runner/extensions.ts:190`), and to `join(process.env.OPENCLAW_HOME ?? homedir(), ".openclaw", "engram")` in `engramRoot(baseDir?)` (`src/fork/skill-rpc.ts`, `src/cron/jobs/engram-consolidate.ts`; tests pass `baseDir`): with `OPENCLAW_HOME` set the two differ. Pre-existing contents: `events/`, `embeddings/`, `engram-fts.db`, `artifacts/`, `reflections/`, daily `YYYY-MM-DD.jsonl` metrics logs, and one `consolidation-state.json` (a map from session key to its state: `lastConsolidatedEventId`, `lastConsolidatedAt` (the pass start), `episodeCount`, and since 2026-12-26 the optional `lastConsolidatedMarker`, the inode and byte range of that event's line, so the next pass reads only the bytes after it; `src/memory/engram/consolidation-tail.ts`). The OSS-harness upgrades (commit 06f8647fdc, on top of 70ad58e45d) add the stores below. This tree is PRIVATE — never symlinked into the public fork.

Convention shared by these stores: **atomic write = write-temp-then-rename** (`feedback_atomic_store_writes`) for whole-file JSON (not yet in `recipe-archive/` and `reconciliation-ledger.json`, which still write in place); **append-only JSONL** for per-event logs; **defensive read** (a missing file reads as empty, and so does a corrupt whole-file JSON; the JSONL readers of `event-store.ts`, `link-index.ts` and `metrics.ts` throw on a corrupt line, that of `reflections/` skips it); **never-delete** for the versioned knowledge stores (supersession marks `deprecated`, body stays readable + recoverable). The single highest-leverage WRITER here is the `engram-consolidate` cron (04:00 daily, code-only descriptor — see crons.md); RPC handlers (`fork.skill.*`, `fork.curiosity.*`) are the live read/write surface.

### `recipe-archive/` — U1 recipe-evolution versioned store (J5 + J13)

- **Writer:** `createRecipeArchive()` in `src/memory/engram/recipe-archive.ts`. PRODUCER chain: `recipe-runner.ts` stamps `recipe:<owner/slug>` attribution tags via `onTag` (threaded by `prefrontal.recipe.run`); the `engram-consolidate` cron runs `proposeMutations()` (`recipe-evolution.ts`) and writes new variants. Gated by `RECIPE_AUTOAPPLY_ENABLED` (already "true").
- **Reader:** `loadRecipeFitness(baseDir, slug)` / `makeFitnessLookup()` (`recipe-fitness.ts`) — a SYNC reader threaded as a `FitnessLookup` feedback into `matchRecipesDetailed` (turn-start seed + `recipe.match`). `rank()` returns variants best-fitness-first with an epsilon-greedy explorer slot.
- **Layout:** `index.json` (`{ recipeId -> { recipeId, versions: number[] } }`) + `<recipeId-slug>/v<n>.json` (`{ body, fitness, deprecated }`). `recipeId` is the canonical `owner/slug`; dir-name slugify escapes non-`[A-Za-z0-9._-]`.
- **No separate fitness store:** `recipe-fitness.ts` has NO file of its own — each variant's Laplace-smoothed `successRate` lives INSIDE its `v<n>.json` under `.fitness`. Default for an unmeasured recipe is the neutral `laplace(0,0)` = 0.5 (never penalised).
- **Retention:** NEVER deletes — supersession sets `deprecated:true`; the body stays readable for rollback (self-reinforcing-error-spiral mitigation). On-disk dir is created lazily on first promoted mutation (absent until then).
- **Behavior owner:** selection/scoring precedence (base → U1 fitness feedback → U12 rating tie-break) lives in subagents-and-recipes.md; this optic owns only the on-disk shape.

### `skill-library/` — U6 Voyager skill-library-as-code (J5 + J2)

- **Writer:** `createSkillLibrary()` in `src/memory/engram/skill-library.ts`. PRODUCERS: `defaultSkillExtractor` in the `engram-consolidate` cron, with no LLM, and the deposit RPC `fork.skill.put`, the only one that can carry the optional `verifiedCode` (the `Skill` type is in `src/memory/storage/types.ts`, the gate in `skill-extraction.ts`); `skill-invocation.ts` records outcomes back. RPC: `fork.skill.search` / `fork.skill.recordOutcome` / `fork.skill.put` (`src/fork/skill-rpc.ts`).
- **Reader:** embed-ranked search (an injected `EmbedFn` embeds the query + all live skill texts in ONE batch, cosine-ranked) with a token-overlap keyword fallback when no `EmbedFn` is wired.
- **Layout:** `library.json` (`{ skillId -> SkillLibraryIndexEntry }`) + `skill-<skillId>/v<n>.json` (full `Skill` body per version). Whole-file writes go temp-then-`renameSync` (atomic).
- **Retention:** NEVER deletes — `deprecate()` marks obsolete while `read()` still returns the body. Re-extraction of a same-named skill bumps `version`; a near-identical skill (Jaccard > 0.8, `SKILL_DEDUP_JACCARD`) merges `sourceEpisodeIds` rather than duplicating (library-bloat mitigation).
- **On-disk now:** the `skill-library/` dir EXISTS (empty until the consolidation cron extracts a skill).

### `links/<sessionKey>.jsonl` — U9 A-MEM Zettelkasten link index (J3)

- **Writer:** `createLinkIndex()` in `src/memory/engram/link-index.ts` (same JSONL-append + in-memory-cache pattern as `event-store.ts`). PRODUCER: `setLinkBuilderRuntime` registered at the session-setup site `src/agents/embedded-agent-runner/extensions.ts:208` (beside `setIngestionRuntime`, `:200`); `extractAndIndex()` fires fire-and-forget in `attempt-hooks.ts` `onTurnComplete`, parsing `[[wikilink]]` + entity refs via `mention-parser.ts`.
- **Reader:** `getBacklinks(targetKey)` — 1-hop backlink expansion folded into `retrieval-runtime.ts`. `resolveTargets(eventStore)` late-binds normalized mention keys to concrete event ids (a target may be mentioned before the note it names exists).
- **Layout:** `links/<sessionKey>.jsonl` — append-only `LinkRecord` rows (`{ id, sourceId, targetKey, mentionText, kind, createdAt }`); two in-memory `Map`s (`forward` / `backward`) rebuilt from the JSONL on first read.
- **Atomic-write:** `appendFileSync` (single append); never a blind whole-file overwrite.
- **On-disk now:** the `links/` dir EXISTS (per-session files appear once a turn writes a mention).

### `packs/<sessionKey>.json` — persisted retrieval packs (FORK 2026-09-03)

- **Writer:** `persistPack()` (`extensions/tinkerclaw-total-recall/index.ts:316`), called from `refreshPackInBackground` (`:576`) every time an OFF-PATH rebuild finishes. Root is `PACK_CACHE_DIR = ~/.openclaw/engram/packs` (`:270`).
- **Reader:** `loadPersistedPack()` (`:288`), on the COLD branch of the `before_prompt_build` hook only (`:777`). A pack older than `PERSISTED_PACK_MAX_AGE_MS` = 24 h (`:277`) is not served at all — a pack from the previous run is a fair seed for one turn, a pack from last week is just wrong text in the prompt.
- **Layout:** one whole-file JSON per session, `{ sessionKey, pack, eventCount, ccEventCount, builtAtMs }` (plus the transient `seeded: true` marker on a cold placeholder). The FILENAME is the session key with every character outside `[A-Za-z0-9._-]` collapsed to `_`, and the REAL key is stored INSIDE the file, so two keys that collapse to the same filename are detected on read instead of silently swapping packs (`packCachePath` `:281`).
- **Atomic-write:** `writeFileSync` to `<target>.<pid>.tmp` then `renameSync` (`:320`-`:322`) — a reader never sees a half-written pack. A failed persist is never fatal; the only thing lost is the next cold start's warm seed.
- **Retention:** nothing prunes this directory today — unbounded on disk, bounded only on READ by the 24 h age gate. 235 files (2026-09-07 snapshot).
- **Why it exists:** a cold session must return from the hook in the same tick (diagram R). Serving what this session last persisted is the closest thing to the real pack that costs nothing; the rebuild is scheduled either way.

### `failure-state.json` — U4 failure→strategy-switch durable store (J5)

- **Writer:** `updateFailureStateMap()` / `saveFailureState()` in `src/memory/engram/failure-tracking-store.ts`, driven by the `engram-consolidate` cron. RPC: `fork.strategy.switch.list/apply/review` (`src/gateway/server-methods/engram-strategy.ts`); proposals come from `strategy-switch.ts`.
- **Layout:** single JSON file `~/.openclaw/engram/failure-state.json` holding the per-strategy `FailureStateMap`.
- **Atomic-write:** write-temp-then-`renameSync`; `updateFailureStateMap` is a read-modify-write under that helper so a concurrent writer's fields are never clobbered (always re-reads the FRESH on-disk copy, not a stale snapshot). Defensive read → empty map on missing/corrupt (torn write degrades to "start fresh").
- **On-disk now:** absent until the cron proposes the first switch (`fork.strategy.switch.list` → `{ok:true,decisions:[]}` verified live).

### `reconciliation-ledger.json` — U8 Mem0 write-reconciliation ledger (J1)

- **Writer:** `createReconciliationLedger({ filePath })` in `src/memory/engram/reconciliation-ledger.ts`; the `engram-consolidate` cron passes `filePath: join(baseDir, "reconciliation-ledger.json")`. `reconciler.decideSync()` (`reconciliation.ts`, ADD or NONE only) runs in the ingestion append hot-path; `reconcileWindow` runs in consolidation.
- **Layout:** `{ entries: Record<eventId, LedgerEntry>, tail: LedgerEntry[] }` — UPDATE/DELETE take effect as _logical_ supersede/tombstone rows (one per fact-key, latest wins) + a bounded rolling tail of raw decisions. The underlying event JSONL is NEVER physically mutated (append-only audit plane).
- **Atomic-write:** whole-file `writeFileSync(JSON.stringify(...))` (a future hot path should move to temp-then-rename if it leaves consolidation-only writes); `filePath` absent ⇒ in-memory only.
- **DARK-LAUNCHED:** gated behind `ENGRAM_RECONCILE` (default OFF → default reconciler is always-ADD = today's behavior, no ledger written). On-disk absent until the flag is set and the cron runs.

### MEMORY.md writer (U8) — bounded, idempotent, **suggest-only**

- **Writer:** `src/memory/engram/memory-md-writer.ts` — a PURE function `facts + summaries + {maxLines} → { content, demotions, ... }`. It NEVER touches disk and NEVER decides to overwrite `MEMORY.md`. The Wire phase (behind `ENGRAM_RECONCILE`, default OFF) decides whether to persist the content and how to act on demotion suggestions.
- **Output target (when wired):** the user's `MEMORY.md` digest. Bounding mirrors MEMORY.md's own "one-line index entry; move detail to a topic file" discipline — when facts + summaries exceed `maxLines`, the LOWEST-importance facts are DEMOTED to a linked detail-file reference (never dropped). Deterministic/idempotent: facts sorted by (importance desc, key asc) → byte-identical output; re-serializing the bounded survivor set is a fixpoint.
- **Retention/authorship:** suggest-only by default PRESERVES MEMORY.md's hand-edited authorship — reconciliation can only _suggest_ prunes, never silently rewrite.

### MEMORY.md as the index — soft budget, **watch-only** (FORK 2026-10-25)

- **The shape:** the root `MEMORY.md` is the memory palace's index: one line per topic, the detail in `memory/<topic>.md`, opened with `memory_get`. The shipped template says so (`docs/reference/templates/AGENTS.md` § MEMORY.md, and `docs/concepts/memory.md` § The memory index). No code writes the index; the agent keeps it by hand.
- **Budget:** `agents.defaults.memoryIndexMaxChars` (default 8000) is checked by `analyzeMemoryIndexBudget` (`src/agents/bootstrap-budget.ts`) on the bootstrap stats both runners already build (embedded `run/attempt.ts`, CLI `cli-runner/prepare.ts`). It never truncates; truncation stays with `bootstrapMaxChars`/`bootstrapTotalMaxChars`.
- **Mode:** `agents.defaults.memoryIndexWarning`, default `watch` = one gateway log line per size step (a tenth of the budget), deduped through the persisted bootstrap warning signatures. `once`/`always` also append a `[Memory index over budget]` block to the turn prompt (the user turn, so the system prompt cache is untouched). `off` = no check anywhere. `/context` and `openclaw doctor` report it in every mode but `off`; doctor (`src/commands/doctor-memory-index.ts`) also flags index lines over 200 chars and pointers to missing topic files.
- **Not seen by:** subagent and cron sessions. `MINIMAL_BOOTSTRAP_ALLOWLIST` drops `MEMORY.md` there, so they get neither the index nor the notice.

### The memory write gate — one door for note writes, **watch by default** (FORK 2026-10-25)

- **What it guards:** tool writes of Markdown notes under a memory root: the Claude Code auto-memory folder (`autoMemoryDirectory`), `~/.claude/projects/*/memory`, and each agent workspace's `MEMORY.md` and `memory/` (skipping `archive`, `consolidation-logs`, `co-access`). Not the ENGRAM event JSONL: that is the transcript record, append-only by design (the `reconciliation-ledger` above stays the only reconciler there, and stays dark).
- **The gate:** `claude-plugins/tinkerclaw-core/scripts/memory-write-gate.mjs` decides (pure), `memory-gate-door.mjs` reads the folder's other notes and the always-loaded rule files, applies the outcome and logs. Labels and their one outcome: new → saved with `source:`/`date:`/`from:` stamped; repeat → skipped; update/correction → saved with the old line kept, struck and dated (or, for a replacing note, `supersedes:` plus a dated stamp on the old note); clash with a rule → refused, owner asked, row in `asks.jsonl`; unsourced rule (a `feedback` note whose source is not `owner`) → refused; third-party → saved as a blockquote, type `reference`. Lexical, no model call.
- **Two doors:** the tinkerclaw-core PreToolUse hook (`memory-gate-hook.mjs`, Write/Edit/MultiEdit: deny or `updatedInput`) and the tinkerclaw-memory-enhancements `before_tool_call` (embedded `write`/`edit`: block or params), the latter through `runMemoryGate` in `openclaw/plugin-sdk/memory-engram` (`src/memory/engram/write-gate.ts` re-exports the .mjs).
- **Config:** `plugins.entries.tinkerclaw-memory-enhancements.config.contradictionGate` (`warn` = watch, the default; `block` = enforce; `enabled: false` = off). The plugin publishes it on register to `~/.openclaw/memory-gate/config.json`; no file = the hook does nothing. Decisions: `~/.openclaw/data/memory-gate/gate.jsonl` (labels, files, line numbers, never note text).
- **Measured before shipping (2026-10-25, 953 live notes):** 150 recent notes replayed as new writes → 0 repeats, 0 clashes, 50 unsourced rules (no live note declares a source yet); 61 real Edits from two weeks of transcripts → 3 updates, each a fact that changed. About 70 ms per write over a 950-note folder, plus 50 ms to read it.
- **Not seen:** shell redirects into a note, `apply_patch`, and code that writes `MEMORY.md` directly (memory-core's short-term promotion).

### The nightly lesson pass — a repeated correction climbs a four-rung ladder, **watch by default** (FORK 2026-10-25)

- **Input:** Thalamus's correction capture (`extensions/tinkerclaw-thalamus/src/correction-capture.ts`) keeps each class it finds in table `corrections` of `thalamus.sqlite`, with the owner's words redacted and capped at 240 characters. `lessons.mode: off` keeps none. The `j.correction` event row is unchanged.
- **The pass:** `thalamus.lessons.run` (`src/lesson-sleep.ts` reads, `src/lesson-ladder.ts` decides, pure). Lesson = class, or class + named card. Rungs: 0 nowhere, 1 saved note (`lessons.noteDirs`), 2 task notes (`lessons.taskDirs`), 3 always-read (`lessons.alwaysRead`), 4 drafted check. The rung is read from disk every night, never trusted from the ledger. Causes and repairs: not loaded (rung < 3) → the rule line where it is read; contradicted (an opposing line on rung 2-3) → strike or scope it, always the owner's; vague (no directive, or a hedge) → the concrete line beside it. Only in view + clear + unopposed + a slip after the always-read files last changed (one from before such a change counts only when each file that changed since had also changed after an earlier slip, as the memory index does every evening, and the clear lines of the rule in it still stand, those of `MEMORY.md` aside: `cleanLines`, `changedAfterSlip` in the ledger; on the first night that the rule is clear and unopposed, a skill that changed after the slip makes it wait too, and so does the removal of the file that held the opposing line: `opposedIn`) → rung 4: a draft in `<dataDir>/lessons/checks/` with the slips as must-catch cases, built later as an amygdala question that starts watch-only (shadow + `earned`). A deleted draft is a decline and is not redrafted.
- **What it may change:** `watch` writes only `<dataDir>/lessons/` (ledger, reports, drafts). `apply` also appends a rule line under `## Lessons from the nightly pass` in `lessons.target` (default the workspace AGENTS.md); it never strikes or rewrites a line. The same asymmetry in amygdala: `learn.autoLoosen` defaults to false, so every loosening of a question waits as an owner card (`src/learn/changes.ts`).
- **Schedule:** none of its own. The bundled sleep routine (`extensions/tinkerclaw-tinker-bridge/crons/memory-consolidation/routine.md`, step 8a) calls it and copies its `## Lessons` section into the one morning report.

### Forget — one fact out of every store, with a receipt, **preview by default** (FORK 2026-10-25)

- **Door:** tool `forget` (owner, unsandboxed, optional: `tools.alsoAllow`) and gateway method `memory.forget` (`operator.admin`), both in `extensions/tinkerclaw-forget`. Two calls: a preview finds every copy and writes nothing; in `mode: apply` it returns a one-time confirm code (15 min, memory only, bound to the fact) and the second call redacts.
- **Places (the receipt's rows):** notes (workspace `*.md`, `memory/`, `memorySearch.extraPaths`, `extraRoots`, auto-memory, `~/.claude/projects/*/memory`, `<stateDir>/memory`; a folder the owner names is swept whole, also when it is the workspace or lies above it, but of `agents/` only the sessions, never an agent's logins, unless the folder named lies inside `agents/`); old versions (`archive/`, `.bak`, transcript checkpoint/reset/deleted copies, redacted; git history and remotes, counted with `git log -S`, never rewritten); search index (engram transcript index: `forgetFile` with `secure_delete` + re-read + `compact`; memory-core: `sync`, then a full rebuild if a search still finds it; any other binary store that still holds it is out of reach); summaries (`.dreams/`, consolidation logs, `<stateDir>/wiki`, engram packs/reflections/artifacts); chat record (gateway transcripts, engram events, Claude Code transcripts and `history.jsonl`, swept again 1 and 10 min after an apply); backups (`backupDirs` text redacted, archives and `remoteCopies` out of reach); the provider, always out of reach.
- **Redaction:** each copy → `[forgotten YYYY-MM-DD]`, byte-exact elsewhere, JSONL kept valid, temp file + one rename, restarted if the file moved meanwhile; no backup copy. A file it cannot write whole, or with one line over 64 MB, stays as it was and its row says failed (2026-12-22). A temp file that a killed gateway left behind is cleaned like any other file. Receipts in `<stateDir>/data/forget/` name files and counts, never the fact or its hash: a file or folder named after the fact is listed as out of reach (nothing renames it), with the fact taken out of its name. A receipt that cannot be saved is handed back with that line, and the later passes run all the same.
- **Not seen:** paraphrases (it matches the fact as written, plus up to 5 variants), anything outside the swept folders (the receipt lists them), channel archives such as the WhatsApp history database, logs and the journal.

## Retention and eviction

Two different mechanisms, routinely confused:

- **Retention** — does the row ever leave DISK? Across this optic the answer is essentially always **no**. The one exception is an owner-confirmed forget (above), which redacts one fact in place in every store it reaches.
- **Eviction** — does the row stay in the model's CONTEXT? Often no. Eviction is a context-window operation performed by `pointerCompact` (`src/memory/engram/pointer-compaction.ts:161`): it splices events out of the in-memory `ContextCache` and leaves a `TimeRangeMarker` in their place. **The event JSONL is never touched.** Eviction is lossless by construction — `pointerCompact` reads every victim back out of the store first (`:182`) and throws `Compaction invariant violated` (`:184`) if one is missing.

### What is evictable

| Event kind                                                                          | Evictable from context?        | Eviction priority (higher = evicted first) |
| ----------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------ |
| `tool_result`                                                                       | yes                            | 1.0 — biggest, cheapest to drop            |
| `tool_call`                                                                         | yes                            | 0.8                                        |
| `agent_message`                                                                     | yes                            | 0.5                                        |
| `user_message`                                                                      | yes                            | 0.5                                        |
| `artifact_reference`                                                                | yes                            | 0.3 — already a pointer                    |
| any kind not listed (`probe_result`, `humor_*`, `debate_*`, `reasoning_tree_state`) | yes                            | 0.5 (default)                              |
| `compaction_marker`                                                                 | **NO** — `NON_EVICTABLE_KINDS` | —                                          |
| `persona_state`                                                                     | **NO** — `NON_EVICTABLE_KINDS` | —                                          |
| `system_event`                                                                      | **NO** — `NON_EVICTABLE_KINDS` | —                                          |

`NON_EVICTABLE_KINDS` is exactly `{compaction_marker, persona_state, system_event}` (`src/memory/engram/event-types.ts:62`); the priority column is `EVICTION_PRIORITY` (`pointer-compaction.ts:17`). Two further overrides in `isEvictable` (`pointer-compaction.ts:62`) beat priority entirely: an event whose `turnId` falls in the **hot tail** (the `budgets.hotTailTurns` newest turns, `:172`) is never evicted, and neither is an event whose `metadata.tags` includes `"constraint"` (`:69`).

**Token accounting:** `estimateTokens(text) = Math.ceil(text.length / 4)` (`src/memory/engram/event-store.ts:61`), stamped onto `MemoryEvent.tokens` at ingest (`ingestion.ts:239`) and summed by `estimateCacheTokens` (`pointer-compaction.ts:53`), plus a flat `MARKER_TOKEN_ESTIMATE = 40` per marker (`:48`). It is a HEURISTIC, not billing — never report it as measured token usage.

```mermaid
flowchart TD
  S["pointerCompact · pointer-compaction.ts:161<br/>target = budgets.ctx minus budgets.headroom"]
  C{"cache tokens over target?"}
  DONE["stop"]
  V["chooseVictimBlock · :79<br/>the contiguous run of EVICTABLE events<br/>with the highest sum of priority times tokens<br/>(the oldest one only on a tie)"]
  K["NOT evictable · isEvictable :62<br/>NON_EVICTABLE_KINDS · hot-tail turnId · tag constraint"]
  P["read every victim back from the event store · :182<br/>else throw Compaction invariant violated · :184"]
  M["createTimeRangeMarker, splice events out of the cache<br/>mergeMarkers when over markerSoftCap · :204"]
  EVJ[("engram/events/SESSION_KEY.jsonl<br/>UNCHANGED — eviction never touches disk")]

  S --> C
  C -->|"no — or no victim block left"| DONE
  C -->|yes| V
  K -.->|"excluded from every candidate run"| V
  V --> P
  P --> M
  M --> C
  M -.-> EVJ
```

### Tool-output eviction and the markers it leaves (FORK 2026-10-25)

The diagram above is the engram `ContextCache` engine. What the embedded runner runs on the model's real message list is separate:

- **Junk-first** (`evictOldToolResults`, `src/fork/attempt-hooks.ts`, called from `run/attempt.ts` before each prompt; on by default, `ENGRAM_TOOL_EVICTION=0` turns it off). Past 80% of the window, old tool results (outside the last 3 user turns, over 200 tokens) are swapped, oldest first, for a marker until the desk is under 60%. Only `agent.state.messages` changes; every toolCallId pairing is kept and the transcript is not edited.
- **The marker** (`src/memory/engram/eviction-marker.ts`) quotes the start of the result's first non-empty line and the end of its last one, word for word (80 characters at most each, `MARKER_QUOTE_CHARS`), and names its toolCallId. It renders the same bytes for the same result, so the prompt-cache prefix moves once per eviction.
- **The way back**: `recall({id})` (total-recall plugin, via `findTranscriptItem` in `src/memory/engram/transcript-item.ts`) reads the caller's own transcript and returns the whole result, paged by `offset`/`length`. The record is the transcript, so nothing is copied to a second store.
- **Pointer compaction** manifests also quote the user's first and last words in the range and give the transcript path and first kept entry id. The **EVICT button** leaves a hidden `custom_message` (`openclaw.evicted-turns`) where it cut, quoting the dropped user words and naming the `.bak` archive.
- **Not covered**: CLI lanes (claude-code, cli backends) own their context, so none of this reaches them.

### Retention by store

- **Daily dirs** (`butler-log/YYYY-MM-DD.md`, `self-evolution/YYYY-MM-DD.md`, etc.) — retained indefinitely; cleaning-lady cron consolidates rather than deletes.
- **Cron receipts** — retained indefinitely as audit trail.
- **People profiles** — retained until explicitly archived. Stale aliases (no inbound > 90 days) flagged but not auto-deleted.
- **Knowledge files** — manual lifecycle.
- **ENGRAM versioned stores** (`recipe-archive/`, `skill-library/`) — NEVER deleted; supersession sets `deprecated:true` and old `v<n>.json` bodies stay on disk for rollback/audit. Bloat is bounded by dedup (Jaccard merge), not deletion.
- **`links/<sessionKey>.jsonl`** — append-only, retained indefinitely (rebuilt into memory on read).
- **`curiosity-gaps/YYYY-MM-DD.jsonl`** — daily JSONL, retained indefinitely; resolved gaps stay (audit), dedupe collapses frequency rather than dropping rows.
- **`failure-state.json` / `reconciliation-ledger.json`** — single bounded JSON files (latest-wins per key + a rolling tail); not append-growing.

## Writer ↔ reader summary

Writers are mostly crons + the auto-reply pipeline. Readers are mostly Jarvis context-injection at session start and memorySearch retrieval.

The single highest-leverage Reader is `agents.defaults.memorySearch`. It indexes the memory files (everything under workspace/memory/) plus `memorySearch.extraPaths` into a word index (FTS5), and adds a vector half only when this machine's embedder fit chose a model or the config pins one (embedder-fit.md). Session transcripts are indexed only when the config lists `sessions` in `sources` and turns on `experimental.sessionMemory`; the fit never adds them. Any new directory added under workspace/memory/ will be picked up automatically.

## Keyword leg contract — memorySearch's FTS5 query (2026-10-29)

`memorySearch` is a hybrid: BM25 over `chunks_fts`, plus cosine over `chunks_vec` when an embedder runs, merged at the default weights (0.7 vector, 0.3 text). The keyword half helps only if its MATCH expression finds rows.

**The contract.** `buildFtsQuery` (`src/memory/hybrid.ts`) quotes each keyword that `extractKeywords` (`src/memory/query-expansion.ts`) keeps, after it drops stop words, bare numbers and Latin words under three letters, and joins them with `OR`. When no keyword survives it ORs the raw tokens; with no word characters at all it returns null. BM25 adds a score for each matched term, so a row matching more keywords still ranks first. memory-core's twin (`extensions/memory-core/src/memory/hybrid.ts`) also joins with `OR`.

**Why OR.** Until 2026-10-29 both trees joined every raw token with AND. On the reference eval (100 files, 40 natural-language questions frozen before any run, 30 EN and 10 ES/CA) that AND returned zero rows for 40 of 40 questions, so the configured 0.7/0.3 hybrid was in fact vector-only, and an install without an embedder had no working search. The OR of keywords raised word-search R@5 from 0.475 (one search per keyword, best score kept) to 0.625, at 276 ms p50 and 377 ms p95 over 12 read-only queries on an 11.5 GB live index.

**Known limits.**

- CJK prose: the default `unicode61` tokenizer indexes a run of CJK characters without spaces as one token, so the characters and bigrams `extractKeywords` emits match only standalone tokens. Neither AND nor OR finds such prose.
- memory-core, dormant on the reference host, still ANDs on one path and says AND in one comment: the `trigram` tokenizer path (`store.fts.tokenizer: "trigram"`, `buildMatchQueryFromTerms` in `extensions/memory-core/src/memory/manager-search.ts`), and a comment in `extensions/memory-core/src/memory/manager.ts` that still calls the keyword query an "exact AND query".
- Precision on exact multi-word lookups may drop against AND; nothing has measured it yet.

Gate: `KEYWORD LEG` in this file's frontmatter.

## Vector store contract — memorySearch's sqlite-vec index

`memorySearch` is the highest-leverage reader named above, and its semantic half is a **sqlite-vec** index living in the same SQLite file as the keyword half. None of this was written down before 2026-08-04, which is a large part of why the index sat dead for weeks while every status line stayed green (`failures.md` → _Faults that surface as silence_, row 5).

**Where it lives.** One file: `~/.openclaw/memory/main.sqlite` (2,758,135,808 bytes on 2026-08-04). It holds the row store `chunks`, the FTS5 index `chunks_fts`, the vector index `chunks_vec`, and a `meta` key/value table. "The memory index" is therefore a **single artifact** — a wholly broken vector half does NOT show up as a missing file, a failed open, or a smaller DB.

**The table.** `chunks_vec` is a `vec0` VIRTUAL TABLE:

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
  id TEXT PRIMARY KEY,
  embedding FLOAT[<dims>]
)
```

`vec0` is not a plain table. Creating it also creates **shadow tables** — `chunks_vec_chunks`, `chunks_vec_info`, `chunks_vec_rowids`, `chunks_vec_vector_chunks00` (all four confirmed in `sqlite_master` on the live DB). Those are ordinary tables and they **survive a partial drop**: if `DROP TABLE chunks_vec` fails, or removes only the virtual table, the shadows remain and the next `CREATE VIRTUAL TABLE` can fail against them. `dropVectorTable()` (`src/memory/manager-sync-ops.ts:315`) therefore clears the four shadows explicitly and **returns whether the table is actually gone** (`:326`) — a failed drop must never look like a success. `chunks_vec_rowids` is also the row you COUNT: it is the honest answer to "how many vectors are in this index?", and the number that exposed the outage.

**`dims` is frozen at CREATE time and must equal the embedder's output width.** It is baked into the column type and cannot be altered. Changing the embedding model therefore REQUIRES dropping and recreating the table — and the vectors already in it are **unusable**: embeddings from a different model are not comparable, so they must be discarded and recomputed, never migrated. Live values are whatever this machine's embedder fit chose, or the `agents.defaults.memorySearch.{provider,model}` pin (embedder-fit.md owns which model runs where): 384 dims for granite-embedding:30m, 768 for granite-embedding:278m and nomic-embed-text, 1024 for mxbai-embed-large, and the earlier Gemini embedder wrote 3072. A re-fit that picks another model is a model change like any other: DROP + recreate + full reindex, and the old vectors are discarded.

**`meta.vectorDims` is a CLAIM, not the truth.** It is what some previous run _recorded_ (one JSON blob under the `meta` key `memory_index_meta_v1`, seeded back into `this.vector.dims` at `manager.ts:298-299`); the schema is what _is_. They diverged in production: on 2026-08-04 `meta` said `vectorDims=1024` while `chunks_vec` was declared `FLOAT[3072]`. The real dimension must be read back out of `sqlite_master`:

```sql
SELECT sql FROM sqlite_master WHERE type='table' AND name='chunks_vec';  -- then parse FLOAT[N]
```

That readback is `readVectorTableDims()` (`:238`) and it is called **twice**, deliberately:

1. **once per manager, before the `this.vector.dims === dimensions` fast path may be taken** (`:257`, guarded by `vectorDimsVerified`). Without it a lying `meta` short-circuits the whole check and the mismatch can never heal — that is the gap that made the first fix half-right;
2. **again immediately after every CREATE** (`:293`), because `CREATE VIRTUAL TABLE IF NOT EXISTS` is a **NO-OP** when a wrong-shaped table survived. The CREATE returning without error proves nothing.

**Degrade honestly.** When the shape cannot be made right, `ensureVectorTable` sets `vector.available = false` (`:301`), records the mismatch in `vector.loadError`, and logs at **error** (`:306`) with the remedy: stop the gateway, drop `chunks_vec` plus its `chunks_vec_*` shadows, resync. Keyword search keeps working. The pre-fix behaviour was the opposite and is the anti-pattern — a per-insert throw surfaced as `memory sync failed (…): Expected 3072 dimensions but received 1024` at **warn**, 198 times in three days, while retrieval quietly fell back to keyword-only. Measured then: `chunks` 5,258 rows, `chunks_fts` 5,305, `chunks_vec_rowids` **0** (`bc16efe811c`, corrected by `b5d18a37b46`). Measured after the resync: `chunks` 26,978, `chunks_fts` 26,975, `chunks_vec_rowids` **24,284**, table `FLOAT[1024]`.

**Word-only rows are a healthy state (2026-10-29).** When no embedder runs (no provider, a `none` decision, a dormant governor or an open breaker), the core index still chunks every file and writes its `chunks` and `chunks_fts` rows under the model key `fts-only`, with no `chunks_vec` row, and drains them to vectors later when the governor admits indexing. A zero `chunks_vec_rowids` beside a non-zero `chunks` is therefore expected on a word-only install; it is the 2026-08-04 outage only when the rows carry a real model key. Read the decision first (`openclaw embedder status`), then the count. The admission rules are embedder-fit.md's.

**History (FORK 2026-06-23, `a33cc632002`).** The first version of this correction landed on the plugin copy: `ensureVectorTable` began reading the on-disk `FLOAT[N]` out of `sqlite_master` and dropping + recreating only on a **genuine** mismatch, instead of gating the correction on `this.vector.dims` being truthy — which after a gateway restart is `undefined`, so the old guard short-circuited, a stale 3072-dim table survived, and every 1024-dim insert threw (79× before a reboot). See `bug-log.md` FIXED 2026-06-23 (memory-core vec0 dim). The 2026-08-04 work is the same lesson one level deeper: reading the shape is not enough if a persisted claim can skip the read.

### Two live trees own this table, and only one has the 2026-08-04 fix

`const VECTOR_TABLE = "chunks_vec"` is declared in **seven** non-test files across **two** implementations, and both are on live call paths:

| tree                                          | files declaring `VECTOR_TABLE`                                                                         | reached from                                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `src/memory/` (fork core)                     | `manager.ts:49`, `manager-sync-ops.ts:75`, `manager-embedding-ops.ts:44`, `storage/sqlite-store.ts:15` | `src/fork/memory-rpc.ts:41` → `src/memory/search-manager.js` — the `fork.memory.search` RPC                                     |
| `extensions/memory-core/src/memory/` (plugin) | `manager.ts:61`, `manager-sync-ops.ts:71`, `manager-embedding-ops.ts:48`                               | `extensions/memory-core/index.ts:14` → `src/runtime-provider.ts:3` → `./memory/index.js` — the `memory_search` tool and the CLI |

Upstream `cab4a192534` (2026-03-26, "move memory engine into memory plugin") moved the engine into the plugin; the fork's core copy is still on the live path for its own RPC, so **both trees run**. The 2026-08-04 verify-the-shape work landed **only in `src/memory/`**. The plugin twin still stands at `a33cc632002`: it sets `this.vector.dims = dimensions` unconditionally after the CREATE (`extensions/memory-core/src/memory/manager-sync-ops.ts:289`) and swallows a failed drop into `log.debug` (`:315`). **A fix to one copy leaves the other path unfixed** — and note that the 2026-06-23 `verify:` in this file's frontmatter asserts against the PLUGIN copy, so it stays green on the unfixed one; the three `VECTOR CONTRACT` gates beside it assert the copy that was actually repaired.

**Both trees read the embedder decision through one seam, and only the core tree is governed (2026-10-29).** `resolveMemorySearchConfig` returns `applyEmbedderFit(resolved)` (`src/agents/memory-search.ts`), and memory-core imports that same resolver through `openclaw/plugin-sdk/memory-core-host-engine-foundation`. An unset or `"auto"` provider therefore becomes this machine's fit, or `"none"`, in both trees; memory-core answers `"none"` with no provider (`extensions/memory-core/src/memory/embeddings.ts`) and indexes words only. The embedder governor (`src/fork/embedder-governor.ts`) wraps every provider the CORE `createEmbeddingProvider` returns. memory-core builds its own providers and is NOT governed: it keeps its own 600 s / 120 s deadlines, its own `remote.nonBatchConcurrency` and its `sync.embeddingBatchTimeoutSeconds`, and it awaits its query embed outside any catch, which is why a fast-failing breaker was not bolted onto it (embedder-fit.md, rejected alternatives). It is dormant on the reference host, where `tinkerclaw-total-recall` holds `plugins.slots.memory`.

The duplicate ledger and the collapse policy are owned by `canonical-derivations.md` — this seven-site derivation is not in its ledger yet and belongs there. The `--check=derivations` gate here is only a ratchet keeping the table above honest; do not collapse the sites from this optic.

## Don't regress

- Never symlink workspace/memory/ OR ~/.openclaw/engram/ subdirs into the public fork — both trees are PRIVATE.
- Cron receipts MUST stay as flat JSON (parseable by `cron.lastRun` probe when wired).
- The consolidation-state.json schema is owned by ENGRAM (J1); changes must coordinate.
- `recipe-archive/` + `skill-library/` are NEVER-DELETE: a "cleanup" that physically removes a `v<n>.json` breaks rollback and the never-delete invariant. Mark `deprecated`, don't unlink.
- The reconciliation ledger is the logical-supersede/tombstone plane: never mutate the underlying event JSONL in place to "apply" a reconciliation — the append-only audit plane is load-bearing.
- The MEMORY.md writer is suggest-only by default (gated by `ENGRAM_RECONCILE`); do not let consolidation silently overwrite the hand-edited `MEMORY.md`.
- Whole-file JSON stores here (`failure-state.json`, `reconciliation-ledger.json`, `skill-library/library.json`, `recipe-archive/index.json`) must use temp-then-rename and re-read-before-write — never blind `writeFileSync` of an in-memory snapshot onto a shared file (`feedback_atomic_store_writes`).
- Nothing that MUST survive a crash may be written from `onTurnComplete` — the turn has already returned and the hook is fire-and-forget (`attempt.ts:3539`). If a new fact needs a durability guarantee, write it ON the turn or accept that it is best-effort.
- Eviction is a CONTEXT operation, never a disk operation: `pointerCompact` must never delete from `engram/events/*.jsonl`. The store-readback guard (`pointer-compaction.ts:182`) is what enforces losslessness — do not weaken it to "skip missing events".
- The pack the model actually receives is built by `assembleRetrievalPackAsync` (the YIELDING variant, FORK 2026-09-03) and injected by the `tinkerclaw-total-recall` `before_prompt_build` hook; the synchronous `assembleRetrievalPack` still exists but has no in-gateway caller, and calling it in-process is exactly what blocked the event loop for the whole build on every cold session. Before "fixing" retrieval, confirm which path you are on: the inline `retrieval-runtime.ts` lane (`buildDefaultAssemble`, `injectRetrievalPack`, `pushPack`, the `globalFts*` bridge) is DEAD, and its `engram:retrieval-pack-inject` instrument reads NEVER by construction. Fixing a bug there ships nothing.
- `chunks_vec`'s `dims` is frozen at CREATE and must equal the live embedder's output width. **Never trust `meta.vectorDims`** — read the declared `FLOAT[N]` back from `sqlite_master` before any fast path may be taken, AND again after every `CREATE VIRTUAL TABLE IF NOT EXISTS` (which is a NO-OP when a wrong-shaped table survived). Changing the embedding model means DROP + recreate + full reindex; vectors from another model must be discarded, never migrated.
- A `vec0` drop is not done until its shadow tables (`chunks_vec_{chunks,info,rowids,vector_chunks00}`) are gone — they survive a partial drop and can make the next CREATE fail. `dropVectorTable()` must keep RETURNING whether the table is actually gone; a failed drop that logs at debug is the first domino of a permanently broken index.
- A vector-index fault must DISABLE vector search loudly (`log.error` + `vector.available = false`) rather than throw on every insert at warn level. Keyword search keeps answering either way, so the only user-visible signal is quietly worse recall — the class `failures.md` calls a plausible non-error.
- The memory engine exists in TWO live trees: `src/memory/` (the `fork.memory.search` RPC) and `extensions/memory-core/src/memory/` (the `memory_search` tool and CLI). Patch the one you measured, then CHECK THE OTHER before claiming the index is fixed — and make sure the `verify:` you add points at the copy you changed.
- The keyword leg ORs quoted keywords in both trees (`KEYWORD LEG` gate). An AND found no row for 40 of 40 natural-language questions; going back to AND, a phrase or NEAR needs a re-run of that eval that beats the OR.
- Word indexing never waits for the embedder: with no provider, a `none` decision, a dormant governor or an open breaker, files are still written to `chunks` and `chunks_fts` under `fts-only` (embedder-fit.md, don't-regress).

## Verify

```yaml
verify:
  - cmd: ls ~/.openclaw/workspace/memory/people | head -1 | wc -l
    expect: "integer > 0"
  - cmd: stat -c '%Y' ~/.openclaw/workspace/memory/morning-briefings/$(date +%Y-%m-%d).md 2>/dev/null
    expect: "recent (after today 07:00)" # confirms briefing cron ran
```

## Gateway RAM: allocation churn (2026-12-09)

**Purpose.** V8 sets its heap target from the allocation rate, so garbage that lives for a millisecond still keeps the main heap high. On 2026-12-09 the live gateway allocated about 96 MB/s. Most of it was work done again on every append or every read, for an answer that had not changed. This section owns the churn rules for the transcript push handler, the subagent registry read, usage attribution, the thalamus pointer index, the trajectory tool schemas and the tinker-bridge tool buffer.

**Invariant.** The cost of one transcript append does not grow with the transcript, and nothing is parsed or derived again while its source is unchanged.

1. `session.message` and `sessions.changed` (`src/gateway/server-session-events.ts`) read the transcript only for a session with a by-key subscriber (`sessions.messages.subscribe`). Pushes to all-sessions subscribers (`sessions.subscribe`: every Tinker tab, the MCP channel bridge) carry `messageId` and the row's `__openclaw.id`, and no `messageSeq`, `epoch` or `__openclaw.seq`. The Tinker page never read them: it strips both from `sessions.changed` (`session-rows-live.ts` ENVELOPE_KEYS), and its `session.message` handler reads role, text and idempotency key only. A prompt typed on another screen is now drawn without a seq, like the page's own prompt bubble, and the next `chat.history` reply stamps its seq by identity (`history-paging.ts` stampReplySeqs).
2. `subagents/runs.json` is parsed once per (inode, size, mtime) (`src/agents/subagent-registry-state.ts`). A read made less than 2 s after the file's mtime is not trusted on the next call (a same-size write in the same clock tick keeps all three), and this process's own writes drop the copy. The parity seam (read scope disabled) still reads fresh.
3. A tool call is attributed once per usage registry (`src/fork/usage-attribution.ts`): memo by tool-call id, checked against the registry object, tool name, home/cwd and the arguments field by field. The memo resets with the registry (rebuilt at most once a minute, which is how a new skill reaches old calls) and has a 20,000-entry ceiling. The shell splitter copies words as slices, not character by character.
4. The thalamus chat index is rebuilt only when the catalogue's path or mtime moved (`extensions/tinkerclaw-thalamus/src/pointer-sources.ts`). The mtime is the newer of the database and its `-wal`.
5. A tool schema goes through redaction and the secret detector once (`src/trajectory/runtime.ts`), remembered by object and by JSON text, with a 1,000-entry ceiling.
6. A tinker-bridge run's buffered tool events are dropped 30 min after its stream ended, if no drain took them and nothing was recorded since (`extensions/tinkerclaw-tinker-bridge/src/tool-buffer.ts`, armed from the stream's `finally`).
7. A run opens a transcript of 8 MiB or more through `openSessionManagerForRun` (`src/sessions/transcript-open-incremental.ts`, s20, 2026-12-25): the parse yields every 12 ms, and the parsed prefix is cached by inode, size and a SHA-256 of every prefix byte, so the next open parses only appended bytes. Each run gets its own copy of the entries. The cache is bounded by `OPENCLAW_TRANSCRIPT_OPEN_CACHE_MB` (transcript bytes, default 512, `0` = off; the Pi runs 300 from the gateway drop-in `transcript-cache.conf`), least recently used first. One idle timer is armed for the oldest entry and is never reset on use; it drops only entries unused for 30 min, then re-arms. The heap holds about 1.8x the transcript bytes.

The registry copy, the attribution memo and the schema memo report on `diag.caches` (`subagents.runs-json`, `usage-attribution.memo`, `trajectory.tool-schemas`, `transcript-open.parsed-prefix`). A dropped tool buffer logs `[tinker-bridge-tool] dropped N buffered tool events`.

**Alternatives rejected.**

- A per-session seq counter advanced on append. It would copy the projection's seq rules (runtime-context rows skipped, prompt errors spent but not served, restart notices, compactions) out of `projectTreeTranscript`, which is single-sourced on purpose (ruling R8). A counter that drifts sends a wrong seq, which is worse than none.
- Discarding the tool buffer in the bridge on error or abort. The stream always ends with `done`, and `onTurnComplete` still writes an aborted turn's tools into the transcript, so an eager discard would take them out of history.
- An attribution memo keyed by message object. The transcript index builds new objects when it reads demoted rows back, so it would miss exactly on the long chats.

**Measured** (the Spark, synthetic tree transcript, 40 appends after a warm-up, two Tinker tabs subscribed; "old" is the same handler with a by-key subscriber, which is the path every append took before):

| transcript             | old p50 / p95 per append    | old heap growth over 40 appends | new p50 / p95    | new heap growth |
| ---------------------- | --------------------------- | ------------------------------- | ---------------- | --------------- |
| 1,000 entries, 0.9 MB  | 0.47 / 1.4 ms               | 15.3 MB                         | 0.005 / 0.11 ms  | 0.4 MB          |
| 10,000 entries, 9.2 MB | 7.6 / 10.9 ms               | 28.3 MB                         | 0.005 / 0.012 ms | 0.4 MB          |
| 100,000 entries, 92 MB | 124 / 143 ms (first 527 ms) | 68.9 MB                         | 0.005 / 0.009 ms | 0.4 MB          |

The old cost grows with the transcript; the new one is flat. The shell splitter on a 16,000-character heredoc command: 0.233 → 0.200 ms per split (V8 joins small strings cheaply, so the gain is mostly fewer short-lived strings, not time).

**Not measured.** The allocation rate of the live gateway after the change (it needs the merge and a restart); how many tool buffers the live process holds today.

## Gateway RAM: the engram FTS worker (2026-12-09)

**Purpose.** The engram FTS worker ranks events of large stores (over 200 events) for the recall pack, off the main thread. Until this change it parsed the whole events file into its own heap and kept it, with a lower-cased copy and a trigram index beside it. For the shared experience log (309 MB, 34,870 lines, growing 3 to 47 MB a day) that was 1.5 GB at every gateway start and about 1 GB for the rest of the process life, 30 % of the live RSS. Its 2048 MB `resourceLimits` cap never bound: the gateway's `--max-old-space-size` from NODE_OPTIONS overrides a Worker's limits in V8.

**Invariant.**

- The FTS worker holds no parsed corpus. Its heap does not grow with the events file: a query holds one candidate bitset per distinct term (events / 8 bytes each), one 4 MiB read buffer and the scored hits.
- One on-disk index per events file, `<events dir>/.fts-index/<file>.sqlite` (readers of `events/` list only `*.jsonl`; the hidden folder is skipped by the hippocampus walk). It is rebuildable from the record at any time; deleting it costs one rebuild.
- The index only grows from the last indexed byte offset. A new inode, a shorter file, or changed bytes in the 64 bytes before the offset rebuilds it from byte 0.
- Answers are `ftsSearch`'s: same events, same order, `Object.is`-equal scores. The one exception is the first build of a large file: until it finishes, an answer covers the indexed prefix and says so (`coverage.complete: false`, plus a log line per file per minute).
- No main-thread scan of a store file at or over the in-thread bound, `min(32 MiB, heap_size_limit / 64)` (`inThreadFtsRefusal`, search-index.ts). A worker failure for such a store returns no hits and a log line. Under the bound the in-thread fallback stays as it was.

**Choice.**

- `fts-disk-index.ts`: a contentless FTS5 table (`tokenize='trigram case_sensitive 1'`, `detail=none`, `columnsize=0`) over each event's JS-lower-cased content, rowid = the event's ordinal; `ev(pos, off, len, fp)` with the byte range JSON.parse reads and the prefix fingerprint the request is checked against; `meta` with the file identity, offset, guard bytes, count and running fingerprint. WAL, `synchronous=NORMAL`.
- A term's candidates are the rows holding all of its trigrams (FTS5 refuses phrase queries without positions, so the term is an AND of its trigrams). That is a superset; the existing `ftsRawScore` (moved unchanged to `fts-scoring.ts`, shared with `ftsSearch`) decides on the real text, read from the events file by offset. A term FTS5 cannot index (fewer than three code points, a lone surrogate, a NUL) gets every row.
- The build runs in 2 MiB steps, each one IMMEDIATE transaction (two processes never index the same bytes). A request spends at most 250 ms extending the index (always at least one step, so a small file is complete in its first request); the worker continues between requests (`pump`), one step per turn of its event loop.
- R34 (a snapshot that does not match the file) rebuilds the index once, and at most once per (inode, size, mtime) of the file, so a caller that never matches cannot make every request rebuild 300 MB.
- A line that does not parse fails the request after the lines before it are committed; the next request resumes there instead of re-reading the file.

**Alternatives rejected.**

- Keep the hashed `TrigramIndex` in the worker's RAM and read text by offset: smaller (1 KiB per event, 35 MB here), but still RAM that grows with the store, and gone at every restart.
- `detail=full` to match each term as a phrase: positions for every trigram make the index several times larger, for a candidate set the scorer re-checks anyway.
- Store the lower-cased text in the index to skip JSON.parse and lower-casing (0.75 s per query here): a second copy of the record on disk, 290 MB.
- Prune candidates by a score upper bound: from (candidate mask, text length) the bound is about three times the real contribution on this corpus and pruned nearly nothing.
- Keep the main-thread fallback for big stores: a whole-file parse on the event loop per failed request, kept alive by the per-store trigram index.

**Measured.** Spark, a copy of the live `cc-experience.jsonl` (309 MB, 34,871 lines), node with `--max-old-space-size=8192` as on the gateway, the real worker through its client, 30 queries cut from real events (400, 2,000 and 6,000 characters), top 50:

|                                               | before (develop 7897441)  | after                                                                       |
| --------------------------------------------- | ------------------------- | --------------------------------------------------------------------------- |
| worker heap, peak                             | 1,545 MB                  | 48 MB                                                                       |
| worker heap used, after the 30 queries        | 962 MB                    | 21 MB                                                                       |
| first answer after a cold start               | 3.2 s (whole file parsed) | 0.6 s, partial (935 events); complete after a 22.8 s background build, once |
| first answer after a restart                  | 3.2 s and 1.5 GB again    | 1.5 s, complete; worker heap 6 MB                                           |
| query p50 / p95 / max                         | 8.3 / 19.1 / 20.2 s       | 9.0 / 19.5 / 20.0 s                                                         |
| next search after 20 appended events (196 KB) | (tail parse)              | +11 ms                                                                      |
| index on disk                                 | none                      | 78 MB                                                                       |
| answers                                       |                           | 30 of 30 identical, 1,500 hits, ids and scores                              |

Where a 6,000-character query's time goes after the change: the scoring rule itself (indexOf and countOccurrences over 1.7 to 1.9 million true (event, term) hits) 11.6 s, the candidate masks 1.5 s, reading 294 MB 0.7 s, JSON.parse 0.4 s, lower-casing 0.35 s. The scoring rule is unchanged, so it costs the same on both sides. Not measured on the Pi (live gateway); expect the one-time build there to take about a minute.

## Gateway RAM: the forensic run store (2026-12-09)

**Purpose.** The context and response treemaps read each chat's forensic run: every LLM call whole, from
`~/.openclaw/forensic-sessions/forensic-<key>.json` (bug-log `forensic-run-whole-reads`).

**What was wrong.** The run lived in the gateway heap. Each call (1,144 an hour on the reference host, 136 chats)
rewrote the file whole from memory, and a chat that had dropped out of the 20 kept in memory was first read
whole again: 136 such reloads in 6 h, about 795 MB. A 300 s retained-heap sample held 89 MB from those reads
(`scanRunFile` via `readRunFile`). Count bound only: 20 chats, any size. The folder is 11 GB in 51k files,
the largest 535 MB.

**Invariant.** Memory holds an index per chat, never its calls. A call costs what it adds (its new pool entries
and one line), never the rest of the chat. A call is read back by range when the panel asks for it.

**Choice.** `src/forensic/run-log.ts`: the same file name, one JSON object per line, only appended:
`{"v":3}` first, `{"p":…}` pool entries (numbered by order), `{"d":<call>,"la":n}` calls pointing into the pool
(`la` = the pool entry of the last assistant message, noted at write time so finalize reads one message, not
the next call), `{"r":…}` run fields and `{"a":i,"c":…}` answers, the last one counting. The index keeps, per
line, its offset and length, a SHA-1 per pool entry (to find a known piece) and a few fields per call (time,
model, sizes) for the run overview. Budgets are derived from `heap_size_limit`: indexes 1/256 (4..32 MiB),
calls read back 1/256 (8..64 MiB, 2 min idle), redacted prompt strings 1/1024 (2..8 MiB); an index idle 30 min
goes. Rows `forensic.run-index`, `forensic.call-views`, `forensic.redacted-strings` on `diag.caches`; a
summary of what was let go is logged at most every 10 min. An old file (spelled out, or the pool form of
2026-12-03) is turned into a log once, by the streaming reader, the first time its chat is touched; pool
numbers are kept. A file changed while it was read (the scrubber) is read again; a log whose last write was
cut short goes on after its last whole line.

**Alternatives rejected.** A byte cap on the old in-memory store: memory bounded, but each call still rewrote
the whole file and a reloaded chat was still parsed whole. Keeping the pool form and indexing it: the pool
sits before the calls in one JSON document, so a new entry cannot be appended without a rewrite. SQLite per
chat: a second format next to the scrubber's line reader, which already handles a log line by line.

**Measured** (Spark, synthetic 100 MB chat of 2,500 messages, 25 other chats between two of its calls, heap
limit 4.3 GB; `FORENSIC_BENCH=1 pnpm vitest run src/forensic/run-log.bench.test.ts`):

|                                        | develop 7897441       | log, first call (turns the file into a log) | log, later calls |
| -------------------------------------- | --------------------- | ------------------------------------------- | ---------------- |
| time per call                          | 2.1-2.5 s             | 1.2 s                                       | 2 ms             |
| heap above start, right after the call | 700 MB                | 107 MB                                      | 98 MB            |
| heap above start, after GC             | 500 MB                | 100 MB                                      | 98 MB            |
| reading its latest call back           | 0 ms (held in memory) | 170 ms                                      | 75-96 ms         |

About 98 MB of every figure is the bench's own live context: the redacted copy the writer keeps per live
message object, the same in both builds. So the store itself held about 400 MB for this chat before, and holds
its index now (about 0.3 MB by the row estimate). Before `ff3282f8f30d` a later call still took 420 ms and
200 MB of short-lived strings: `buildDump` wrote the whole conversation out twice to count it.

**Not covered.** The real-scrubber tests (`run-store-redaction.test.ts` a-e) need `age`, which neither the Pi nor
the Spark has: they were adapted, not run. The first touch of a big old file is still one blocking
streaming pass (535 MB: seconds), once per file. A key the gateway's own redactor misses comes back once per
scrubber pass when the chat sends that message again: a new pool line, not the old file rewritten.

## Gateway RAM: attribution (2026-12-09)

**Purpose.** Say who holds the gateway's RSS, part by part, every 10 minutes, so a memory fix starts from a measured owner. Owner principle P9 (J1 §7.3): memory no owner claims is a reported error, never an assumed zero. On 2026-12-09 nobody could say who held about 250 MB of V8 pages, about 600 MB of malloc or the main heap's 300-750 MB/h growth.

**Invariant.** One `memory breakdown:` journal line and one `gw.memory.breakdown` row (logging.md §4.1) every `MEMORY_BREAKDOWN_INTERVAL_MS` (10 min), from the diagnostic heartbeat (`emitDiagnosticMemorySample`, `src/logging/diagnostic-memory.ts`). Its parts add up to the RSS:

- `rss = file + shmem` (`/proc/self/status` RssFile, RssShmem)
- `+ main V8 heap pages` (`v8.getHeapStatistics().total_physical_size`)
- `+ each worker's V8 heap pages` (`worker.getHeapStatistics()`, node >= 22.16; workers from `src/infra/worker-registry.ts`)
- `+ native bytes an owner reports` (external and V8 malloced of every isolate, `registerCache` rows with `space: "native"`)
- `+ UNATTRIBUTED` (the rest: glibc arenas and fragmentation, addons that report nothing, thread stacks). Without `/proc/self/status` it is `unknown`, never 0; negative means two parts counted the same bytes.

Inside the main heap, `used = registered heap caches + UNOWNED`. The live heartbeat reports unowned growth without starting a profiler. With explicit profiling enabled, growth by 1/32 of the used heap can trigger a retained sample (`growth:heap_unowned`) at most once an hour. `diag.heap` also returns every worker's heap and the last breakdown.

**Choices.**

- Workers are enumerated through node's `worker_threads` diagnostics channel (present in node 22.23), subscribed when the registry module loads: every later `new Worker` is seen with no call at its site, named after its creator's `file:line`. `registerWorker(name, worker)` gives a clearer name; the ONNX worker registers as `learned-intuition-onnx` through `globalThis`. A worker that does not answer in 2 s is a row with its error and its bytes fall to the remainder.
- The opt-in heap sampler records RETAINED objects (both `includeObjectsCollectedBy*` flags off, 300 s window): the size of a site is what it allocated and still holds after the stop's full GC. Churn stays one call away (`diag.heapSample {includeCollected: true}`).
- `CacheReport.space` ("heap" default, "native") so each registered byte is subtracted from its own pool.
- The ONNX embedding sessions run without the CPU arena and report their model files as a native row.

**Alternatives rejected.** A heap snapshot (stops the main thread for seconds on a multi-GB heap). `mallinfo2` (not reachable from JS without an addon; `RssAnon` minus V8 pages gives the same pool). A registry that needs one call per worker site (misses any worker nobody remembered; kept only for names). Counting `diag.caches` bytes as the whole heap (it covers what registered; the rest has to show as UNOWNED, not vanish).

**Measured (2026-12-09).**

- The global heap flag beats Worker limits (node 22.23.5, a 20-line probe): with `--max-old-space-size=8192` on the command line or in NODE_OPTIONS, a worker asking `maxOldGenerationSizeMb: 64` got `heap_size_limit` 8,240 MB and held 600 MB; without the flag it got 112 MB and died `ERR_WORKER_OUT_OF_MEMORY` at about 50 MB. So the engram FTS worker's 2,048 MB cap, the events writer's and the ONNX worker's caps do nothing under the unit's `NODE_OPTIONS`. `v8.setFlagsFromString("--max-old-space-size=0")` on the main thread after start kept the main heap at 8,240 MB and made a later worker's 64 MB cap bind again (`enforceWorkerHeapLimits()`, not called by default).
- The breakdown on a process with known owners (main heap 400 MB, a worker 300 MB busy in 400 ms synchronous loops, 100 MB of Buffers, the ONNX encoder in a second worker): rss 1,034 = file 58 + main pages 411 + workers 321 + native known 107 + UNATTRIBUTED 137 MB. The 137 MB holds the encoder (92 MB of model files, about 147 MB of RSS when loaded) that the probe did not register; the gateway registers it now. Reading everything took 0.4-0.6 ms with the worker busy.
- ONNX arena, 300 embeds, 4 intra-op threads: RSS growth after load 17 MB without the arena, 23-26 MB with it; p50 9.0-10.0 ms against 8.6-9.1 ms (noise of the same size). With ORT's default thread count on a 20-core host the same work took p50 34-47 ms and 65 MB more RSS at load; the Pi's 4 cores match the 4-thread row.

## Gateway RAM: transcript reads (2026-12-09)

**Purpose.** Chat history, the session-events seq lookup and the Claude CLI import read transcripts
through three caches: the `TranscriptIndex` registry (`src/gateway/transcript-index.ts`), the read
cache above it (`src/gateway/session-utils.fs.ts`) and the Claude CLI transcript cache
(`src/gateway/cli-session-history.claude.ts`). What they read and hold must follow the chats being
read, never the length of a transcript or the number of chats touched since the start.

**Invariant.**

- An append costs the appended bytes plus two 4 KB probes. A read from byte 0 happens only for a
  rewrite, a new inode, a truncation, or a file never indexed in this process.
- A held index leaves the registry only for its structure bytes over budget, the 1,024-file
  ceiling, or 60 idle minutes; never for the number of other transcripts read.
- Parsed rows are held only for chats read in the last 10 minutes (registry idle demotion, read
  cache idle drop, Claude CLI idle eviction), within a share of `v8.getHeapStatistics().heap_size_limit`.
  A demoted index keeps its epoch, so client cursors stay valid.
- A tail parse extends the branch from the old leaf when the new rows chain onto it
  (`TranscriptIndex.extendBranch`): it walks the new rows only. A repeated id, a loop, or a branch
  switch walks the whole chain as before (a switch still bumps the epoch).
- `sessions.send` takes its `messageSeq` from `readSessionMessageCount`: the current read-cache
  entry's row count, with no copy; on a miss, the same cached read chat.history makes, so the next
  poll of that chat is a hit. It is the served-row count, never a file line count.
- A tool call's usage attribution is computed once per entry id for the life of the index
  (`TranscriptIndex.projectionMemo`, cleared by a full build), not once per parsed object.
- The Claude CLI 15-minute re-verify reads 8 KB (both ends of the committed bytes) plus a stat; the
  file is re-read whole only when that digest moved. A same-size write with a new mtime is checked
  the same way.

**Choice.** Budgets are shares of the heap limit, with the old fixed numbers kept as ceilings:
index rows 8 % (at most 768 MiB, env `OPENCLAW_TRANSCRIPT_INDEX_MAX_BYTES`; 3 % and 256 MiB until 2026-12-22,
bug `transcript-rows-reread-churn`: the open tabs polled ~440 MB of transcripts and re-read whole ones
on nearly every poll), index structure 1 %
(at most 96 MiB, about 256 B a line plus 16 KB an index), Claude CLI rows 1.5 % (at most 128 MiB,
env `OPENCLAW_CLAUDE_CLI_CACHE_MAX_BYTES`); 16 MiB floor. On the Pi (8,240 MB limit): 659 MB, 82 MB
and 124 MB. Idle windows: 10 min (rows), 60 min (index structure). Every release is logged
(`gateway/transcript-index`, `gateway/transcript-read-cache`, `gateway/claude-cli-transcripts`) and
counted in the `diag.caches` rows.

**Alternatives rejected.**

- A larger count cap (64, 128): still a number the readers can outgrow (every append of every
  session reads its transcript through the registry), and it says nothing about bytes.
- Keeping parsed rows for the open tabs only through the LRU: an index nobody polls stayed parsed
  until something pushed it out, so RAM followed the chats touched since the start.
- Re-reading the Claude CLI transcript whole on the 15-minute clock: 80 MB read per transcript per
  quarter hour to confirm nothing changed; the scrubber already tells the cache (`forgetClaudeCliTranscript`).

**Not done here (needs files outside this lane).** History of a long root chat still projects the
whole branch on each changed read, and the heap held per ACTIVE root chat still grows with its
length (about 1.3x the file bytes). The range read from the end needs `chat.history`'s tail plan to
stop handing the whole local list to the CLI-import merge (`server-methods/chat.ts`,
`chat-history-cursor.ts`, `cli-session-history.merge.ts`). Shape proposed: stamp each branch
entry's seq in the index structure at ingest, and project only from the last turn boundary before
the requested window; `readSessionMessageCount` then answers a miss from that seq too, where today a
miss after an append still pays the whole-branch projection (no whole-file read).

**The whole transcript file is still parsed per turn or per append** in these places, none in this
lane's files (line numbers of 2026-12-22). Once, through `openSessionManagerOnce` instead of pi's two
parses: `src/agents/embedded-agent-runner/run/attempt.ts:1459` (every embedded turn),
`src/gateway/server-methods/chat.ts:1093`, `src/agents/cli-runner/session-history.ts:166`,
`extensions/codex/src/app-server/run-attempt.ts:223` and `:1271`, `event-projector.ts:765`. Through pi's
`SessionManager.open` (`loadEntriesFromFile`): `src/gateway/restart-notice.ts:103`,
`src/agents/command/attempt-execution.ts:122` (every turn of an ACP agent, and of a CLI runner that the
`agent` command starts) and `src/agents/command/cli-compaction.ts:205` (the same turns of a CLI runner)
always, and `src/gateway/server-methods/chat-transcript-inject.ts:126` (an injected message),
`chat.ts:1698`, `src/config/sessions/transcript.ts:317` (the copy of a delivered message) and
codex `transcript-mirror.ts:79` only when the append at the end of the file
(`appendTranscriptEntriesAtTail`) cannot prove its place. In this lane only the legacy loader
(`session-utils.fs.ts`, a file with a fidelity gap) opens pi; the live Pi logged 0 legacy fallbacks in
24 h. Changed the same day (§ "Gateway RAM: the megachat root transcript", below): the appends
(`chat-transcript-inject.ts`, `chat.ts`, `transcript-mirror.ts`) read the ends of the file and open pi
only as a fallback, the reads go through `openSessionManagerOnce` (one parse), and of this list only
`restart-notice.ts` still calls pi's open each time.

**Measured.**
Live Pi, `events.sqlite`, 24 h before the change: 3,824 index builds labelled `first`
(1,742 s of main thread), 166 in the first 18 min after one start, `registry_entries` pinned at 32,
175 thrash evictions in that boot. Bench on the Spark (develop `7897441` against this branch, same
synthetic data, `--max-old-space-size=8192`): an 80 MB tree transcript (31,316 lines, 23,487 served
rows) plus 39 chats of 256 KB, read the way the tabs poll them.

| what                                                      | before                                                                       | after                                                      |
| --------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------- |
| a poll round of 40 chats, rounds 2-3                      | 89.8 MB read, ~520 ms (the root rebuilt from byte 0 every round)             | 0 MB read, 5 ms                                            |
| one append + history read of the 80 MB root               | 2,053 KB read, ~51 ms (the rebuild after the thrash, spread over 40 appends) | 5.5 KB read, ~44 ms                                        |
| history read after the root's rows were dropped           | 80.1 MB read, ~445 ms                                                        | 80.1 MB read, ~190 ms (no call attributed again)           |
| Claude CLI 80 MB transcript, the 15-minute re-verify      | 80 MB read, ~207 ms                                                          | 8 KB read, ~1 ms                                           |
| heap after 11 idle minutes (root + CLI transcript unread) | 332 → 252 MB                                                                 | 339 → 158 MB                                               |
| heap with the 40 chats held                               | 64 MB (the root kept being evicted)                                          | 173 MB (the root held parsed, as the active set should be) |

The ~44 ms per append that remains is the whole-branch projection (23k rows, memoised per row): it
goes only with the range read above.

## Gateway RAM: bounded per-session memory (2026-12-09)

**Purpose.** The memory the gateway keeps per chat follows the chats that are active, never every
chat touched since the start or the length of a chat's record. Megachat roots live longest; their
cost per turn and their RAM must not grow with their transcript.

**Invariant.**

- An engram event store (`src/memory/engram/event-store.ts`) holds a line index (offset, end, id,
  content length per event; ~58 B plus the id) and reads the lines a caller asks for by range.
  It never holds its events parsed. `heldBytes()` reports the index.
- The content index of a store file (`store-content-index.ts`) holds key -> (offset, length), never
  the events. `get` reads the line and checks its key; a line rewritten in place is re-indexed. A
  file's index unused for 30 min, or least recently used beyond 0.5 % of the V8 heap limit (64 MiB
  ceiling), is dropped and rebuilt by its next writer; each drop is logged
  (`engram-content-index`).
- total-recall (`extensions/tinkerclaw-total-recall/index.ts`) keeps one entry per chat (store,
  pipeline, pack) keyed by last use. Dropped when idle past the pack freshness window (30 min), or
  least recently used while all entries exceed 1 % of the V8 heap limit (128 MiB ceiling); the chat
  being served is never dropped for the budget. The shared bank's store (`cc-experience`) is held
  apart: every chat reads it, so a quiet chat never drops it (its index rebuild is a pass over a
  300 MB file on the prompt hook). Transcript indexes (SQLite, one per agent) close
  after 30 min unused unless a call is reading them. Every drop is one journal line
  (`[total-recall] session memory dropped ...`, `transcript index closed ...`).
- diag.caches rows: `engram.event-stores`, `engram.store-content-index`,
  `total-recall.session-memory`, `total-recall.transcript-indexes` (bytes are estimates).
- A forget (epoch move) still clears every total-recall entry at once. A pack or bank section saved
  before it is not read again, and a refresh it overtakes writes nothing (2026-12-22).

**Choice.** RAM is a cache over the record (J1 §1.5): the file is the one copy, the index is small,
reads go by address. The bounds are derived: the idle window is the pack's own freshness rule (a
chat quiet that long is rebuilt on its next turn anyway, so dropping it costs one re-index), the
byte budget is a share of the heap the process runs with.

**Alternatives rejected.**

- Keep small stores parsed under a byte cap (the 2026-11-29 rule, 32 MB): every chat under the cap
  stayed parsed for the process life, 2-3x its file, and the ingestion and search memos keyed on
  those objects kept them there.
- A cap on the number of chats: one long root and fifty small chats are not the same memory.
- Three maps with three policies: a pipeline and the store it writes must leave together, or a
  second store opens the same file and serves an index that misses the pipeline's appends.
- Persist the line index beside the store: saves the re-index after 30 min idle, but adds a second
  record to keep in step; not needed at the measured cost (below).

**Measured** (Spark, node 22, synthetic data: a chat store of ~1.2 KB events, a compaction archive
of ~2.6 KB events, every content distinct; heap retained after two GCs; `before` = develop
7897441, `after` = this branch, `after-patched` = this branch plus the ingestion change below):

| chat store         |                                      | before                        | after   | after-patched |
| ------------------ | ------------------------------------ | ----------------------------- | ------- | ------------- |
| 30 MB, 26k events  | store held after count + fingerprint | 33 MiB                        | 1.9 MiB | 1.9 MiB       |
|                    | ingestion pipeline held              | 37 MiB                        | 39 MiB  | 5.5 MiB       |
|                    | append p50                           | 0.02 ms                       | 0.02 ms | 0.04 ms       |
| 100 MB, 87k events | store held                           | 6.2 MiB (indexed above 32 MB) | 6.2 MiB | 6.2 MiB       |
|                    | ingestion pipeline held              | 129 MiB                       | 129 MiB | 18.7 MiB      |
|                    | first append (builds the memo)       | 560 ms                        | 476 ms  | 258 ms        |
|                    | append p50                           | 0.02 ms                       | 0.02 ms | 0.03 ms       |
|                    | index build (first count)            | 218 ms                        | 134 ms  | 120 ms        |

| compaction archive                | before  | after   |
| --------------------------------- | ------- | ------- |
| 30 MB, 11k distinct events: held  | 33 MiB  | 2.3 MiB |
| 100 MB, 37k distinct events: held | 110 MiB | 7.9 MiB |
| hit (read the line by offset)     | 1-2 µs  | 8-16 µs |
| build                             | 310 ms  | 187 ms  |

So a chat's cost per append does not grow with its length, and what it holds is about 74 B per
event (the line index) plus, with the ingestion change, about 220 B per distinct event (the
content index), against 1.2-1.3x the file before. The idle drop costs the index build on the
chat's next turn (~1.3 ms per MB on the Spark; expect 2-3x on the Pi).

**Not done in this branch.** `src/memory/engram/ingestion.ts` still builds its dedupe memo from
`readAll()`: every event of the chat parsed, per pipeline, for the pipeline's life. The one-line
change (its `knownEvents()` returns `storeContentIndex(eventStore.filePath)`) is the
`after-patched` row above; it belongs to the merge step. Two parity tests of the FTS lane
(`fts-worker.test.ts`, `search-index.prefilter-parity.test.ts`) compared hits by object identity,
which only a store holding its events parsed can give; they now compare the events by value (same
ids, same order, `Object.is` scores), commit `9b3f9a5970bc`.

## Gateway RAM: the megachat root transcript (2026-12-09)

**Purpose.** In the megachat design one root chat per area lives longest and holds the memory, so its
transcript grows the longest. Every path that touches a transcript per append, per turn or per
lookup must cost what it adds or looks for, never the length of that transcript.

**What fired, and how often** (live Pi, `events.sqlite`, 24 h on develop 7897441). Embedded turns
open the transcript through pi (`turn.span session-open`): 2,958 a day, 525 of them GPT turns
(openai-codex, 70.7 ms mean) and 1,332 Claude turns; one long chat alone opened 211 times at 347 ms
mean, 1.76 s max. `chat.send`: 389 a day, each one prompt-key marker append and one durable-key
lookup. Each codex turn also mirrors its messages (one more whole parse for the keys plus a pi open).
Delivery mirrors, injected assistant rows (abort partials, error partials, `chat.inject`) and the
restart notice are rarer. pi's `SessionManager.open` parses the whole file TWICE (static `open`
reads it for the header's cwd, the constructor reads it again).

**Invariant.**

- An append (injected assistant row, prompt-key marker, delivery mirror, codex turn mirror) reads
  the header line and the end of the file back to the leaf, never the whole file:
  `appendTranscriptEntriesAtTail` (`src/sessions/transcript-tail.ts`). pi's leaf after open is the
  last entry line in file order, so the leaf is the last parseable line. A non-assistant entry
  needs an assistant message in the file first (pi's `_persist` gate): the tail is searched back
  for one, at most 8 MiB.
- Anything the ends cannot prove goes to pi's own open and append, so behaviour on odd files stays
  pi's: a missing file, a header that is not pi's or is below version 3 (pi migrates and rewrites),
  a last line with no newline (pi glues the next line onto it), an id-less or second-header last
  line, no assistant within the window. The fallback is counted per reason
  (`transcriptTailStats.fallbacks`).
- An id written here is 16 hex characters: it cannot equal one of pi's 8-hex ids, and it is checked
  against the ids seen in the tail, so the append needs no whole-file id set.
- A lookup of one key (durable prompt key, `message.idempotencyKey`, the codex scope) reads the
  file in fixed 1 MiB steps and makes a string only of a line whose bytes hold the key; the line
  is read back by its byte range. The latest assistant text is read backward from the end.
- A per-turn open (`openSessionManagerOnce`, `src/sessions/transcript-open-once.ts`) parses the
  file once: the cwd comes from the header line, then pi's constructor.

**Still whole, and why.** The per-turn opens keep pi's whole-file load: the embedded runner
(`run/attempt.ts`) hands the instance to pi's agent session, which appends, compacts and builds
model context from it; the codex turn (`run-attempt.ts`) passes it to the history replay and the
context engine; cli-runner `session-history.ts` takes `getEntries()`. The branch since the last
compaction is the most a turn needs, but reaching it without the file means a pi `SessionManager`
over a partial entry set, which pi does not offer. The durable-key and idempotency lookups still
read every byte of the file (no parse, no string): a key may sit anywhere, and no index of keys
exists yet. The restart notice (rare) and the media-path rewrite (`chat.ts`, one per image prompt,
followed by a whole-file rewrite anyway) keep pi's open; the second uses the one-parse open.
`chat.history`'s range read from the end (proposed in "transcript reads" above) is not done.

**Alternatives rejected.**

- The TRANSCRIPT lane's `TranscriptIndex` for the leaf: its `refresh()` reads the rows of a demoted
  index back (a whole-file read), and the codex extension reaches gateway code only through the
  plugin SDK. The file's last line is the leaf by pi's own rule, two reads away.
- pi's 8-hex ids for these appends: without the whole id set a collision is about n / 2^32 per
  append (n = entries); a duplicated id is how a parent loop is made.
- A raw `appendFileSync` with no leaf: breaks the parent chain (the reason the inject path used pi).
- A pnpm patch of pi's `open`: one more patched dependency and an install on the live host; the
  wrapper does the same from our side and falls back to pi for anything else.

**Measured** (Spark, synthetic tree transcript of 94.4 MB, 37,659 lines, node with
`--max-old-space-size=8192`; `ROOT_BENCH=1 pnpm vitest run src/sessions/transcript-tail.bench.test.ts`).
"Heap" is the heap above the start right after the call; pi's own reads (2 x 94.4 MB per open) are
taken from its code, the bench's counter cannot see them.

| per call on the root                    | before                                          | after                                          |
| --------------------------------------- | ----------------------------------------------- | ---------------------------------------------- |
| injected assistant row                  | 2,605 ms, 189 MB read, 395 MB heap              | 6.8 ms, 0.13 MB read, 0 MB                     |
| prompt-key marker (each chat.send)      | 3,427 ms, 189 MB read, 395 MB heap              | 4.2 ms, 0.13 MB read, 0 MB                     |
| durable prompt key, miss (each send)    | 1,318 ms, 94 MB read, 94 MB string              | 95 ms, 94 MB read, no string                   |
| idempotency key, hit early              | 721 ms, 94 MB read, 94 MB held                  | 1.4 ms, 1 MB read, 0 MB                        |
| codex turn mirror (user + assistant)    | 4,018 ms, 283 MB read, 396 MB heap              | 74 ms, 94 MB read, 1.2 MB heap                 |
| latest assistant text (delivery mirror) | 510 ms, 94 MB read, 97 MB heap                  | 0.9 ms, 0.07 MB read, 0 MB                     |
| per-turn open, kept for the turn        | 2,175 ms, 189 MB read, 299 MB heap, 101 MB held | 1,104 ms, 94 MB read, 201 MB heap, 101 MB held |

So a GPT turn on this root went from about five whole parses (open 2, mirror 3) to one, and a
`chat.send` from two whole parses and a 94 MB string to none. The 101 MB the open still holds for
the turn is pi's parsed entries.

**Not measured.** The live gateway after the merge (needs a restart). How many fallbacks fire on the
live transcripts (`transcriptTailStats.fallbacks`; expected near zero, every live chat has a reply
in its tail).
