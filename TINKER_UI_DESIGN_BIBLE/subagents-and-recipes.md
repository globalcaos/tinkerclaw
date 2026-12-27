---
file: subagents-and-recipes.md
purpose: How fork subagents are spawned, how kits drive orchestration, how plans persist across restarts, how Prefrontal observes it all
audience: AI
last_verified: 2026-10-09
last_verified_commit: 24237e0cd22
single_owner: yes — subagent + kit orchestration + plan persistence + skill-library behavior + marketplace semantics facts live here
see_also: topology.md (Prefrontal plugin), flows.md (F6 tinker-bridge tool loop, F-PLAN-RESUME, F-KIT-INSTALL), tool-loop.md (why fork orchestration is different from upstream), memory-layout.md (WHERE recipe-archive / skill-library / failure-state stores live on disk), probes.md (fork.skill.* / fork.prefrontal.* RPC surface), config-shape.md (RECIPE_AUTOAPPLY_ENABLED, dead-code trap registry)
verify:
  - name: recipe-matcher exists and auto-seeds a plan at turn start (FORK 2026-05-16 — the smart-router matching half)
    cmd: python3 -c 'import os; m=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-matcher.ts")).read(); assert "export async function seedPlanFromPrompt" in m and "NO-MATCH" in m and "recipe-gap" in m, "recipe-matcher.ts missing seedPlanFromPrompt or the no-match recipe-gap WARN — the smart-router matching half regressed"; idx=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/index.ts")).read(); assert "seedPlanFromPrompt" in idx and "before_prompt_build" in idx, "index.ts no longer wires seedPlanFromPrompt into a before_prompt_build hook — turn-start auto-seed is dead, restart-continue has nothing to resume for normal turns"'
  - name: recipe retrieval v2 — interactive-session gate, runtime notices get no list, a plan seeds only from a confident USE, overlay wins, one ranker slot, recipe.extract exists (2026-10-06)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && python3 -c 'a=open("extensions/tinkerclaw-prefrontal/recipe-advice.ts").read(); t=open("src/shared/enhancement-task-rank.ts").read(); m=open("extensions/tinkerclaw-prefrontal/recipe-matcher.ts").read(); i=open("extensions/tinkerclaw-prefrontal/index.ts").read(); assert "isInteractiveSession" in a or "isInteractiveSession" in t, "the matcher gate is the main-only test again (bible subagents-and-recipes retrieval v2)"; assert "SEED_CONFIDENCE = 0.6" in t and "allowSeed" in m, "a plan can seed from an INSPIRE or a weak match (bible retrieval v2)"; assert "wins over" in m, "the overlay recipe no longer wins a slug collision (bible retrieval v2)"; assert "openclaw.thalamus.taskRanker" in open("src/infra/thalamus-task-ranking.ts").read(), "the one-ranker slot is gone: Jev is asked twice per turn (bible retrieval v2)"; assert "task-notification" in open("src/shared/enhancement-text.ts").read(), "runtime notices get a list again (bible retrieval v2)"; assert "prefrontal.recipe.extract" in open("extensions/tinkerclaw-prefrontal/recipe-rpcs.ts").read(), "recipe.extract is not registered (bible retrieval v2)"'
  - name: the Overseer never arms itself; only an explicit fork.overseer.activate call starts it (2026-10-05)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && ! grep -qE 'callGatewayFromCli\([[:space:]]*"fork\.overseer\.activate' extensions/tinkerclaw-prefrontal/index.ts && ! grep -qF 'Overseer engaged (' extensions/tinkerclaw-prefrontal/index.ts && grep -qF '"fork.overseer.activate": async' src/fork/overseer-runtime.ts
  - name: the gateway publishes the recipe catalog for Claude Code sessions and warms it at start (2026-10-09)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'void publishRecipeIndex(index' extensions/tinkerclaw-prefrontal/recipe-matcher.ts && grep -qF 'void loadRecipeIndex(ownRecipesDir' extensions/tinkerclaw-prefrontal/index.ts && grep -qF 'resolveStateDir' extensions/tinkerclaw-prefrontal/recipe-index-publish.ts && grep -qF 'recipe-index.json' claude-plugins/tinkerclaw-core/scripts/recipe-hint.mjs
  - name: spawn helper script is executable
    cmd: test -x ~/src/tinkerclaw/scripts/openclaw-spawn-subagent.mjs
  - name: a detached fan-out runs on its own unit and --status tells running from dead (2026-10-01)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'buildDetachedLaunch({' scripts/openclaw-orchestrate.mjs && grep -qF 'ws.on("close"' scripts/openclaw-orchestrate.mjs && grep -qF 'export function readFanoutStatus(' scripts/lib/fanout-unit.mjs && node scripts/openclaw-orchestrate.mjs --status no-such-fanout-0 >/dev/null; test $? -eq 2
  - name: openclaw-orchestrate refuses a fan-out when the host is short of memory (2026-11-21) — swap over 80 % full AND under 1.5 GB RAM available, exit 4, --force overrides
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/lib/memory-preflight.test.mjs
  - name: recipe-state helper script is executable
    cmd: test -x ~/src/tinkerclaw/scripts/openclaw-recipe-state.mjs
  - name: every slug→file resolver goes through recipe-locate.ts, and triggers: are scored (FORK 2026-09-02)
    cmd: python3 -c 'import os; r=lambda p: open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/"+p)).read(); m=r("recipe-matcher.ts"); assert "collectRecipeTargets" in m and "parsed.triggers" in m and "st.mtimeMs" in m, "recipe-matcher.ts no longer scans via recipe-locate / folds triggers: / keys the cache on file mtimes — coding playbooks go back to confidence:low and edits inside category folders go stale"; assert "locateRecipe" in r("recipe-runner.ts") and "locateRecipe" in r("recipe-rpcs.ts"), "runner loadRecipeText or prefrontal.recipe.read stopped resolving through recipe-locate.ts — a uses: target in coding/ becomes unloadable again"; assert "SCAN_MAX_DEPTH" in r("recipe-locate.ts")'
  - name: the coding pipeline composes its seven sub-recipes by slug (FORK 2026-09-02)
    cmd: python3 -c 'import os,re; d=os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/"); f=open(d+"coding/feature.md").read(); uses=re.findall(r"^uses: ([a-z-]+)$", f, re.M); assert uses==["brainstorm-gate","implementation-plan","parallel-build","test-hardening","verification-gate","code-review","finish-branch"], uses; [open(p) for p in [d+"brainstorm-gate/recipe.md", d+"implementation-plan/recipe.md", d+"coding/parallel-build.md", d+"coding/test-hardening.md", d+"verification-gate/recipe.md", d+"coding/code-review.md", d+"coding/finish-branch.md"]]'
  - name: recipe-runner emits recipe-state (onRecipeState sink) and recipe-rpcs forwards it to fork.prefrontal.setRecipe (18e618d241 — closes the dead RECIPES panel)
    cmd: python3 -c 'import os; r=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts")).read(); assert "onRecipeState" in r and "RecipeStateUpdate" in r, "recipe-runner.ts lost the onRecipeState observability sink — RECIPES header has no data source again"; p=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts")).read(); assert "fork.prefrontal.setRecipe" in p and "fork.prefrontal.trailEvent" in p, "recipe-rpcs.ts no longer wires setRecipe/trailEvent loopback — recipe-state + autonomous-evolution trails are unobservable"'
  - name: prefrontal.recipe.read returns a parsed recipe via single-source parseRecipeMd (BROCA-visibility server contract, 2026-06-06 b545eb0a/e100f351)
    cmd: python3 -c 'import os; p=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts")).read(); assert "prefrontal.recipe.read" in p, "recipe.read RPC missing — the recipe page + composition panel lose their parsed-recipe source"; assert os.path.exists(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-parse.ts")), "recipe-parse.ts (single-source parseRecipeMd, shared with the runner) missing"'
  - name: kits library has ≥10 kit.md files with schema:"kit/1.0"
    cmd: bash -lc 'count=$(grep -l "^schema: \"kit/1.0\"" ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/kits/*/kit.md 2>/dev/null | wc -l); test "$count" -ge 10 || (echo "only $count kits found"; exit 1)'
  - name: every kit.md parses cleanly via yaml + carries slug/title/summary
    cmd: python3 -c 'import os,re,yaml,sys; r1=os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/kits"); r2=os.path.expanduser("~/.openclaw/workspace/kits"); bad=[]; [bad.append(f+" (parse/field err)") if not all(yaml.safe_load(re.search(r"^---\n(.+?)\n---",open(f).read(),re.DOTALL).group(1)).get(k) for k in ["slug","title","summary"]) else None for root in [r1,r2] if os.path.isdir(root) for a in os.listdir(root) for f in ([os.path.join(root,a,"kit.md")] if os.path.isfile(os.path.join(root,a,"kit.md")) else [os.path.join(root,a,b,"kit.md") for b in os.listdir(os.path.join(root,a)) if os.path.isdir(os.path.join(root,a,b)) and os.path.isfile(os.path.join(root,a,b,"kit.md"))])]; sys.exit(1) if bad else print("ok "+str(len([f for root in [r1,r2] if os.path.isdir(root) for a in os.listdir(root) for f in ([os.path.join(root,a,"kit.md")] if os.path.isfile(os.path.join(root,a,"kit.md")) else [os.path.join(root,a,b,"kit.md") for b in os.listdir(os.path.join(root,a)) if os.path.isdir(os.path.join(root,a,b)) and os.path.isfile(os.path.join(root,a,b,"kit.md"))])]))+" kits")'
  - name: every parallelism.groups in our recipes holds each step exactly once exit=2
    cmd: |
      cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && python3 << 'PYEOF'
      import glob, re, sys
      try:
          import yaml
      except Exception:
          sys.exit(0)  # yaml not available; skip silently
      bad = []
      for fp in glob.glob("extensions/tinkerclaw-prefrontal/recipes/**/*.md", recursive=True):
          text = open(fp).read()
          m = text.find("---\n")
          if m < 0: continue
          e = text.find("\n---\n", m + 4)
          if e < 0: continue
          try:
              fm = yaml.safe_load(text[m + 4:e]) or {}
          except Exception as ex:
              bad.append(f"{fp}: yaml parse error {ex}"); continue
          par = fm.get("parallelism")
          if par is None: continue
          groups = par.get("groups") if isinstance(par, dict) else None
          if not isinstance(groups, list):
              bad.append(f"{fp}: parallelism.groups missing or not a list"); continue
          body = text[e + 5:]
          step_count = len(re.findall(r"^#{1,6}\s+\d+\.\s+", body, re.M))
          if step_count == 0: continue
          seen = set()
          for g in groups:
              if not isinstance(g, list):
                  bad.append(f"{fp}: group not a list"); continue
              for idx in g:
                  if not isinstance(idx, int) or idx < 0 or idx >= step_count:
                      bad.append(f"{fp}: invalid step index {idx} (count={step_count})")
                  elif idx in seen:
                      bad.append(f"{fp}: step {idx} appears in multiple groups")
                  else:
                      seen.add(idx)
          if len(seen) != step_count:
              bad.append(f"{fp}: groups hold {len(seen)} of {step_count} steps")
      if bad:
          print("\n".join(bad)); sys.exit(1)
      PYEOF
  - name: U1 recipe-evolution loop is present (fitness store + never-delete archive + mutation operator + isAutoPromotable gate)
    cmd: python3 -c 'import os; b=os.path.expanduser("~/src/tinkerclaw/src/memory/engram"); f=open(os.path.join(b,"recipe-fitness.ts")).read(); assert "loadRecipeFitness" in f and "makeFitnessLookup" in f and "function laplace" in f, "recipe-fitness.ts lost loadRecipeFitness/makeFitnessLookup/laplace — U1 selection feedback regressed"; a=open(os.path.join(b,"recipe-archive.ts")).read(); assert "never" in a.lower() and "deprecate" in a and "putVariant" in a, "recipe-archive.ts lost the never-delete variant store"; e=open(os.path.join(b,"recipe-evolution.ts")).read(); assert "proposeMutations" in e and "isAutoPromotable" in e, "recipe-evolution.ts lost proposeMutations/isAutoPromotable"'
  - name: U1 producer — recipe-runner stamps recipe:<owner/slug> attribution via onTag, recipe-rpcs forwards it AND threads makeFitnessLookup as feedback
    cmd: python3 -c 'import os; r=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts")).read(); assert "onTag" in r and "recipe:${opts.kitRef}" in r and "TagStamp" in r, "recipe-runner.ts lost the onTag recipe-attribution producer — empirical fitness goes inert (no events tagged)"; p=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts")).read(); assert "makeFitnessLookup" in p and "onTag:" in p, "recipe-rpcs.ts no longer wires makeFitnessLookup feedback or forwards onTag — the U1 select<->measure loop is broken"'
  - name: U5 durable checkpointing — recipe-runner has resume/onCheckpoint/per-step artifact, resume is in the run-params schema, recipe-rpcs gates on resume:true
    cmd: python3 -c 'import os; r=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts")).read(); assert "resume?" in r and "onCheckpoint" in r and "collectPriorArtifacts" in r and "withPriorArtifacts" in r and "ARTIFACT_DIGEST_MAX" in r, "recipe-runner.ts lost a U5 checkpointing seam (resume / onCheckpoint / prior-artifact carry-forward)"; s=open(os.path.expanduser("~/src/tinkerclaw/src/gateway/protocol/schema/prefrontal-kit.ts")).read(); assert "resume:" in s, "prefrontal-kit.ts schema lost the resume field"; p=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts")).read(); assert "resume: p.resume === true" in p, "recipe-rpcs.ts no longer gates auto-resume on explicit resume:true (silent re-attach is the architect-forbidden default)"'
  - name: U6 skill-library — extract/library/invocation modules present, fork.skill.* RPCs wired, library injected into the engram-consolidate cron
    cmd: python3 -c 'import os; b=os.path.expanduser("~/src/tinkerclaw/src/memory/engram"); lib=open(os.path.join(b,"skill-library.ts")).read(); assert "createSkillLibrary" in lib and "recordOutcome" in lib and "verifiedCode" in lib and "SKILL_DEDUP_JACCARD" in lib, "skill-library.ts lost a U6 invariant (never-delete + recordOutcome + verifiedCode opt-in + dedup)"; ex=open(os.path.join(b,"skill-extraction.ts")).read(); assert "isSkillWorthy" in ex and "extractSkill" in ex, "skill-extraction.ts lost the worthiness gate / extractor"; inv=open(os.path.join(b,"skill-invocation.ts")).read(); assert "invokeSkill" in inv and "recordSkillOutcome" in inv, "skill-invocation.ts lost invokeSkill/recordSkillOutcome"; rpc=open(os.path.expanduser("~/src/tinkerclaw/src/fork/skill-rpc.ts")).read(); assert "fork.skill.search" in rpc and "fork.skill.recordOutcome" in rpc, "skill-rpc.ts lost the fork.skill.* RPCs"; cron=open(os.path.expanduser("~/src/tinkerclaw/src/cron/jobs/engram-consolidate.ts")).read(); assert "createSkillLibrary" in cron, "engram-consolidate.ts no longer injects the SkillLibrary — skills are never extracted"'
  - name: fork.skill.search is live (U6, k=1, read-only search may use embeddings)
    cmd: node ~/src/tinkerclaw/scripts/bible/skill-search-probe.mjs one
  - name: U11 external recipe acquisition — cc-skills-bridge transpiler present, recipe.search has a local fallback, recipe.install has a transitive dep resolver
    cmd: python3 -c 'import os; b=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/cc-skills-bridge.ts")).read(); assert "skillMdToRecipeSpec" in b and "buildBridgedKitMd" in b and "BRIDGED_AUTHORED_BY" in b and "assertNoSymlink" in b, "cc-skills-bridge.ts lost the SKILL.md->RecipeSpec transpiler / symlink guard"; p=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts")).read(); assert "fetchDeps" in p and "splitDepRef" in p and "source: \"local\" as const" in p, "recipe-rpcs.ts lost the U11 transitive dep resolver or the recipe.search local fallback"'
  - name: U12 marketplace — versioning/immutability/resolution + clamped rating tie-break, composed AFTER U1 feedback (precedence base->feedback->rating)
    cmd: python3 -c 'import os; m=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-marketplace.ts")).read(); assert "bumpVersion" in m and "resolveVersion" in m and "hasVersion" in m and "getRatingBonusSync" in m and "makeRatingLookup" in m, "recipe-marketplace.ts lost a U12 semantics primitive"; km=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-matcher.ts")).read(); assert "ratingScoreDelta" in km and "fitnessFeedbackDelta" in km and "RATING_CLAMP" in km, "recipe-matcher.ts lost the rating/fitness deltas"; i=km.index("if (feedback)"); j=km.index("if (rating)"); assert 0 <= i < j, "scoreRecipe precedence regressed: rating must be folded in AFTER feedback (base -> feedback -> rating)"; p=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts")).read(); assert "hasVersion" in p and "bumpVersion" in p, "recipe-rpcs.ts publish lost the version-bump / immutability gate"'
  - name: SS3 `invoke skill:` directive recognized by BOTH io-scanners (order-independence)
    cmd: python3 -c 'import os; rr=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts")).read(); rt=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts")).read(); assert "parseInvokeSkillDirective" in rr and "skillId" in rr and r"invoke\s+skill:" in rr, "SS3 invoke skill: parse/dispatch regressed in recipe-runner.ts"; assert r"invoke\s+skill:" in rt, "recipe-types.ts OTHER_DIRECTIVE_RE no longer recognizes the two-word invoke skill: form — directive order-independence regressed"'
  - name: SS3 typed Skill record is additive (optional inputSchema/outputSchema/lineage.composedFrom)
    cmd: python3 -c 'import os; t=open(os.path.expanduser("~/src/tinkerclaw/src/memory/storage/types.ts")).read(); assert "inputSchema?:" in t and "outputSchema?:" in t and "lineage?:" in t and "composedFrom" in t, "SS3 typed Skill record regressed or became required in storage/types.ts (would break round-trip of untyped prose skills)"'
  - name: SS3 stdlib seed present (seedStdlibSkills + 4 typed primitives)
    cmd: python3 -c 'import os; s=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/seed-skills/index.ts")).read(); assert "seedStdlibSkills" in s and all(n in s for n in ["summarize-text","extract-json-field","web-search-and-cite","classify-text"]), "SS3 stdlib seed lost seedStdlibSkills or one of the 4 typed primitives that bootstrap an empty library"'
  - name: SS3 extractor fix — buildEpisode derives keyDecisions from the tool_call trace (not hardcoded [])
    cmd: python3 -c 'import os; e=open(os.path.expanduser("~/src/tinkerclaw/src/memory/engram/episode-detection.ts")).read(); assert "keyDecisions: extractKeyDecisions(events)" in e and "tool_call" in e, "SS3 extractor regressed — keyDecisions back to [] re-deadens the whole skill flywheel"'
  - name: SS3 deposit RPC + LIVE-MARGIN promotion bar + shared embed fn (J16, never a frozen N)
    cmd: python3 -c 'import os; r=open(os.path.expanduser("~/src/tinkerclaw/src/fork/skill-rpc.ts")).read(); assert "fork.skill.put" in r and "clearsPromotionBar" in r and "allowReplace" in r and "resolveSkillEmbedFn" in r, "skill-rpc.ts lost fork.skill.put / clearsPromotionBar / allowReplace / the shared semantic embed fn"; assert "Math.sqrt" in r and "mean + std" in r, "clearsPromotionBar is no longer a LIVE-MARGIN (mean+1std) bar — a frozen-N threshold violates J16"'
  - name: SS3 compose is mechanical + lineage in FRONTMATTER + authoredBy jarvis-on-the-fly
    cmd: python3 -c 'import os; p=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts")).read(); s=open(os.path.expanduser("~/src/tinkerclaw/src/gateway/protocol/schema/prefrontal-kit.ts")).read(); n=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-snapshot.ts")).read(); a=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-author.ts")).read(); assert "prefrontal.recipe.compose" in p and "PrefrontalKitComposeParamsSchema" in s, "prefrontal.recipe.compose RPC or its param schema regressed"; assert "injectLineageFrontmatter" in n, "recipe-snapshot.ts no longer stamps lineage into the snapshot FRONTMATTER"; assert "jarvis-on-the-fly" in a and "invoke skill:" in a, "recipe-author.ts no longer stamps authoredBy:jarvis-on-the-fly or emits the invoke skill: directive"'
  - name: SS2a when:/return:/done: directives are recognized by the io-scanner (OTHER_DIRECTIVE_RE)
    cmd: grep -Fq 'when|return|done' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts
  - name: SS2a when-eval.ts exists and is PURE (no node:fs import — a tiny grammar, never JS eval / fs)
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/when-eval.ts && ! grep -q 'node:fs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/when-eval.ts
  - name: SS2a frozen leading-directive cap is gone (recipe-runner.ts no longer has the >=3 cap that would drop a 4th directive)
    cmd: ! grep -Fq 'out.length >= 3' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS2a early-exit is a third terminal state (recipe-runner.ts settles return:/done: as outcome: "early-exit")
    cmd: grep -Fq 'outcome: "early-exit"' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS2b kitRef value vocabulary (parseKitRefValue + KITREF_RE) present in recipe-types.ts
    cmd: grep -Fq 'export function parseKitRefValue' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts
  - name: SS2b combinator-budget.ts is PURE (no node:fs) and derives both bounds
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/combinator-budget.ts && ! grep -q 'node:fs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/combinator-budget.ts && grep -Fq 'deriveCombinatorFanOut' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/combinator-budget.ts && grep -Fq 'deriveUsesDepthBudget' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/combinator-budget.ts
  - name: SS2b uses-depth is DERIVED (no frozen MAX_USES_DEPTH = 3 literal)
    cmd: ! grep -Eq 'const MAX_USES_DEPTH = 3' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'deriveUsesDepthBudget({})' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS2b map/filter directives recognized by the io-scanner (OTHER_DIRECTIVE_RE) + runtime arm present
    cmd: grep -Fq 'map|filter' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts && grep -Fq 'parseMapIterDirective' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'deriveCombinatorFanOut' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS2b seed-time checkCombinatorRefs present + gated in runRecipe
    cmd: grep -Fq 'export function checkCombinatorRefs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'combinator-ref check failed' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS2b the four combinator recipes exist on disk
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/combinator/if-then-else.recipe.md && test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/combinator/map.recipe.md && test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/combinator/filter.recipe.md && test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/combinator/compose.recipe.md
  - name: SS5a onError recovery directive is parsed by the runner (parseOnErrorDirective)
    cmd: grep -Fq 'export function parseOnErrorDirective' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS5a recovery-budget.ts exists, is PURE (no node:fs), and derives the retry bound (deriveRecoveryRetryBudget)
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recovery-budget.ts && ! grep -q 'node:fs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recovery-budget.ts && grep -Fq 'export function deriveRecoveryRetryBudget' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recovery-budget.ts
  - name: SS5a onError directive is recognized by the io-scanner (OTHER_DIRECTIVE_RE includes onError)
    cmd: grep -Fq 'keep|onError|allow-tools' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts
  - name: SS5a a step that lost something (onError continue-partial) settles without ending the recipe
    cmd: grep -Fq 'kind: "partial-completion"' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS5a classified-error envelope present in recipe-types.ts (ClassifiedError + isRecoverableKind)
    cmd: grep -Fq 'export interface ClassifiedError' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts && grep -Fq 'export function isRecoverableKind' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts
  - name: SS5a plan-store.ts durably persists PlanStep.error (error64 base64 line, like artifact64/output64)
    cmd: grep -Fq 'error64:${' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/plan-store.ts
  - name: SS4 step-struggle reader present + PURE (no node:fs) — per-step plan-archive struggle signal
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/step-struggle.ts && ! grep -q 'node:fs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/step-struggle.ts && grep -Fq 'export function readStepStruggle' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/step-struggle.ts
  - name: SS4 struggle thresholds are DERIVED, never frozen (no const MIN_RUNS / const FLOOR)
    cmd: grep -Fq 'export function deriveMinRuns' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/step-struggle.ts && grep -Fq 'export function deriveStruggleThreshold' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/step-struggle.ts && ! grep -Eq 'const (MIN_RUNS|FLOOR|STRUGGLE_THRESHOLD) = ' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/step-struggle.ts
  - name: SS4 rewrite_step_text mutation op + proposeStepRewrites present in recipe-evolution.ts
    cmd: grep -Fq '"rewrite_step_text"' ~/src/tinkerclaw/src/memory/engram/recipe-evolution.ts && grep -Fq 'export function proposeStepRewrites' ~/src/tinkerclaw/src/memory/engram/recipe-evolution.ts
  - name: SS4 step-rewrite apply branch + buildStepRewritePrompt present in recipe-apply.ts
    cmd: grep -Fq 'export function buildStepRewritePrompt' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-apply.ts && grep -Fq 'input.op === "rewrite_step_text"' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-apply.ts
  - name: SS4 optimizeRecipe orchestrator present (recipe-optimize.ts) and proposes-only by default (kill-switch reused)
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-optimize.ts && grep -Fq 'export async function optimizeRecipe' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-optimize.ts && grep -Fq 'isApplyEnabled' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-optimize.ts
  - name: SS4 prefrontal.recipe.optimize RPC present (mirrors applyProposal)
    cmd: grep -Fq '"prefrontal.recipe.optimize"' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts && grep -Fq 'optimizeRecipe' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts
  - name: SS5b deriveSpawnBudget present + PURE (no node:fs) + derived (POSITIVE_INFINITY no-signal fallback)
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/spawn-budget.ts && ! grep -q 'node:fs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/spawn-budget.ts && grep -Fq 'export function deriveSpawnBudget' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/spawn-budget.ts && grep -Fq 'Number.POSITIVE_INFINITY' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/spawn-budget.ts
  - name: SS5b per-spawn budget is DERIVED, never a frozen const (no const MAX_TOKENS / MAX_TOOL_CALLS / SPAWN_BUDGET)
    cmd: ! grep -Eq 'const (MAX_TOKENS|MAX_TOOL_CALLS|SPAWN_BUDGET) =' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/spawn-budget.ts
  - name: SS5b per-spawn directives (allow-tools/max-tokens/max-tool-calls) parsed by the runner + on StepDispatch
    cmd: grep -Fq 'allow-tools|max-tokens|max-tool-calls' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'allowTools' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'maxToolCalls' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: SS5b parallel()/pipeline() return catchable Settled<T> partials (orchestration-runtime.ts)
    cmd: grep -Fq 'export type Settled<T>' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/orchestration-runtime.ts && grep -Fq 'Promise<Array<Settled<T>>>' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/orchestration-runtime.ts
  - name: SS5b budget enforcement is LIVE — attempt-loop watchdog (evaluateSpawnBudget) stamps stopReason budget-exhausted; orchestration-deps throws catchable budget-exceeded
    cmd: grep -Fq 'export function evaluateSpawnBudget' ~/src/tinkerclaw/src/agents/embedded-agent-runner/run/spawn-budget.ts && grep -Fq 'checkSpawnBudget' ~/src/tinkerclaw/src/agents/embedded-agent-runner/run/attempt.ts && grep -Fq 'stopReason: "budget-exhausted"' ~/src/tinkerclaw/src/agents/embedded-agent-runner/run/attempt.ts && grep -Fq 'budget-exceeded' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/orchestration-deps.ts
  - name: SS5b tool-whitelist enforcement is LIVE — allowTools validated at the RPC, forwarded from the spawn, filtered child-side (no longer inert)
    cmd: grep -Fq 'export function validateSpawnBudget' ~/src/tinkerclaw/src/fork/subagents-rpc.ts && grep -Fq 'allowTools: params.allowTools' ~/src/tinkerclaw/src/agents/subagent-spawn.ts && grep -Fq 'applyEmbeddedAttemptToolsAllow(allTools, params.toolsAllow)' ~/src/tinkerclaw/src/agents/embedded-agent-runner/run/attempt.ts
  - name: SS5b spawn budget fields (allowTools/maxToolCalls) on SpawnSubagentParams
    cmd: grep -Fq 'allowTools' ~/src/tinkerclaw/src/agents/subagent-spawn.ts && grep -Fq 'maxToolCalls' ~/src/tinkerclaw/src/agents/subagent-spawn.ts
  - name: SS5b matcher keys recipe fitness by the exact owner/slug recipeId (not the bare slug)
    cmd: grep -Fq 'owner: string' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-matcher.ts && grep -Fq 'feedback(kit.owner' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-matcher.ts
  - name: Recipe edits SURVIVE git pull — ~/.openclaw/recipes overlay has read-precedence (runner + recipe.read RPC) + the save endpoint write-redirects to it
    cmd: grep -Fq 'export function resolveRecipeOverlayDir' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'overlay: resolveRecipeOverlayDir()' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts && grep -Fq '.openclaw/recipes' ~/src/tinkerclaw/extensions/tinkerclaw-tinker/index.ts
  - name: Agent-freedom — default runRecipe path is live-dispatch (no confirm/dry-run stopper); contract test pins it
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/__tests__/recipe-run-no-stopper.test.ts && grep -Fq 'dryRun' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/__tests__/recipe-run-no-stopper.test.ts
  - name: Overseer DERIVES its loop bound EVERYWHERE (no frozen cap) — the per-turn engine (src/fork/overseer.ts) AND the recipe-runner loop both use deriveOverseerLoopBudget (canonical in src/fork, re-exported to the extension); right-side keep-going bubble via onKeepGoing
    cmd: test -f ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/overseer/recipe.md && grep -Fq 'loop: until OVERSEER_DONE' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/overseer/recipe.md && grep -Fq 'export function deriveOverseerLoopBudget' ~/src/tinkerclaw/src/fork/overseer-budget.ts && grep -Fq 'deriveOverseerLoopBudget' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/overseer-budget.ts && grep -Fq 'deriveOverseerLoopBudget(' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'onKeepGoing' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'deriveOverseerLoopBudget' ~/src/tinkerclaw/src/fork/overseer.ts && grep -Fq 'OVERSEER_LOOP_HARD_CEILING' ~/src/tinkerclaw/src/fork/overseer.ts && ! grep -Fq 'export const MAX_OVERSEER_ITERATIONS' ~/src/tinkerclaw/src/fork/overseer.ts
  - name: Overseer nudges are FULL-CONTEXT completion DIRECTIVES (not "keep going"); the loop runs only when explicitly activated (auto-engage removed 2026-10-05)
    cmd: grep -Fq 'CONCRETE COMPLETION DIRECTIVE' ~/src/tinkerclaw/src/fork/overseer.ts && grep -Fq 'FULL CONVERSATION SO FAR' ~/src/tinkerclaw/src/fork/overseer.ts && grep -Fq 'windowTurns != null ? messages.slice' ~/src/tinkerclaw/src/fork/overseer.ts
  - name: Prompt caching — the tools array gets a cache_control breakpoint (tools->system->messages), the highest-ROI budget-prompting win
    cmd: grep -Fq 'export function applyAnthropicCacheControlToTools' ~/src/tinkerclaw/src/agents/anthropic-payload-policy.ts && grep -Fq 'applyAnthropicCacheControlToTools(payloadObj.tools' ~/src/tinkerclaw/src/agents/anthropic-payload-policy.ts
  - name: P0 typed recipe parameters — RecipeParamSpec declared (recipe-author) + parsed (recipe-parse) so recipes are fill-in-the-blank functions
    cmd: grep -Fq 'export interface RecipeParamSpec' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-author.ts && grep -Fq 'RecipeParamSpec' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-parse.ts
  - name: P0 param validation at run ingress (validateParams) + seed-time checkParamRefs gate (scans prose only, not directive templates)
    cmd: grep -Fq 'export function validateParams' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'export function checkParamRefs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: P0 private VarStore — recipe-vars.json, chmod 600 on every write (real values never in the public recipe .md)
    cmd: grep -Fq 'export function createVarStore' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-var-store.ts && grep -Fq 'recipe-vars.json' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-var-store.ts && grep -Fq '0o600' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-var-store.ts
  - name: P0 recipe-vars.json — tracked in the PRIVATE jarvis-brain repo (recoverable on crash), NEVER the public fork; non-credential config only
    cmd: grep -Fq '!recipe-vars.json' ~/.openclaw/.gitignore && ! git -C ~/src/tinkerclaw ls-files | grep -q 'recipe-vars.json'
  - name: P0 missing-var clear-fail gate — missing-var ErrorKind + checkRequiredVars (no silent pass; the run waits for a value only with askIfMissing)
    cmd: grep -Fq '"missing-var"' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-types.ts && grep -Fq 'export function checkRequiredVars' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: P0 SS5b spawn-flag fix — the spawn CLI forwards allow-tools/max-tokens/max-tool-calls so enforcement reaches the recipe spawn path
    cmd: grep -Fq 'allow-tools' ~/src/tinkerclaw/scripts/openclaw-spawn-subagent.mjs && grep -Fq 'max-tool-calls' ~/src/tinkerclaw/scripts/openclaw-spawn-subagent.mjs
  - name: BROCA CONTEXT+MEMORY resolution tiers — recipe.run resolves still-unresolved vars from conversation context then engram BEFORE any ask (resolve-before-asking; J16-derived timeouts; run-scoped)
    cmd: grep -Fq '"context"' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-var-store.ts && grep -Fq '"memory"' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-var-store.ts && grep -Fq 'export function deriveContextTimeoutMs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-resolve-context.ts && grep -Fq 'fork.memory.search' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-resolve-memory.ts && grep -Fq 'export async function resolveContextMemoryTiers' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-resolve-tiers.ts && grep -Fq 'resolveContextMemoryTiers' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts
  - name: CONTEXT/MEMORY tiers NEVER auto-resolve a secret var — secret-skip guard present (an inferred credential is a hint, not ground truth → falls through to the confirmed ask)
    cmd: grep -Fq 'secret === true' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-resolve-tiers.ts
  - name: BROCA P1.1 ask-for-missing — durable blocked-awaiting-input pause + J16-derived wait (LAST resort after context/memory; never a frozen timeout)
    cmd: grep -Fq 'blocked-awaiting-input' ~/src/tinkerclaw/src/gateway/protocol/schema/prefrontal-plan.ts && grep -Fq 'async setStatus' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/plan-store.ts && grep -Fq 'interactiveMode' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts && grep -Fq 'export function deriveAskTimeoutMs' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-runner.ts
  - name: BROCA P1.1 ask is OPT-IN (askIfMissing) with clear-fail the default; the resolver persists the answer (asked-once-then-reused, secret-confirm)
    cmd: grep -Fq 'askIfMissing' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-rpcs.ts && grep -Fq 'export function makeAskResolver' ~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipe-ask-resolver.ts
  - name: bible-currency-gate exists and is mandated by the always-read doctrine
    cmd: python3 -c 'import os; r=os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/bible-currency-gate/recipe.md"); d=open(os.path.expanduser("~/src/tinkerclaw/extensions/tinkerclaw-tinker-bridge/prompts/orchestration-disposition.md")).read(); assert os.path.exists(r), "bible-currency-gate recipe missing"; assert "bible-currency-gate" in d, "orchestration-disposition.md does not mandate the gate"'
  # Enforced by a SCRIPT (FOUNDATION.md, "Three different jobs, three different homes"). The inline
  # version asserted `"agent:main:main" not in source` and went RED on 2026-08-04 against a tree
  # where the invariant HELD — both CLIs mention the literal inside a COMMENT that documents its
  # removal. The script strips comments before matching; see its header.
  - name: announce-misdelivery fix pinned (2026-08-04) — headless sink, no default main-tab parent in CLI code, RPC-boundary substitution wired
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node scripts/bible/subagents-announce-sink.mjs
  - name: a chat shows every child it set running (2026-11-25) — chatSessionKey resolved to the root chat, display only, sent by both CLIs, drawn as child rows, no hand-started watch row in the prompts
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'chatSessionKey: ctx.chatSessionKey' src/agents/subagent-spawn.ts && grep -qF '"fork.subagents.children"' src/fork/subagents-rpc.ts && grep -qF 'chatSessionKey: CHAT' scripts/openclaw-spawn-subagent.mjs && grep -qF 'chatSessionKey: CHAT' scripts/openclaw-orchestrate.mjs && grep -qF 'CHILD_RUNS_METHOD' tinker-ui/src/app.ts && ! grep -qF -- '-watch --kind' extensions/tinkerclaw-tinker-bridge/prompts/subagent-helper.md extensions/tinkerclaw-tinker-bridge/prompts/orchestration-disposition.md && grep -qF 'walks a subagent up its requesters to the chat' src/fork/chat-attribution.test.ts && grep -qF 'child runs (a chat shows every subagent it set running' tinker-ui/src/longjob-rows.test.ts
  - name: a child row opens the child's work (2026-11-25) — openable via childTrailOpen while running and ended, a second job-trail controller fed by the child session's chat.history, tail merged by row id, rows tested
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -qF 'childTrailOpen: (id) => childTrailUi.isOpen(id),' tinker-ui/src/app.ts && grep -qF 'storageKey: "tinker.childTrails.open",' tinker-ui/src/app.ts && grep -qF 'if (kind === CHILD_JOB_KIND) {' tinker-ui/src/app.ts && grep -qF 'return deps.childTrailOpen && job.childSessionKey ? deps.childTrailOpen(job.id) : null;' tinker-ui/src/longjob-rows.ts && grep -qF 'export function createChildTrailFetcher(' tinker-ui/src/child-trail.ts && grep -qF 'fetchTrail(t.id, before, t)' tinker-ui/src/job-trail.ts && grep -qF 'opens into the child' tinker-ui/src/child-trail.test.ts && grep -qF 'an ended child stays openable during its done / failed window' tinker-ui/src/longjob-rows.test.ts
  - name: ORCA Phase-A injects DOC_REQUIREMENT (bible annotate + update old entries) AND MECHANISM_REQUIREMENT (code vs prompt) — 2026-09-01
    cmd: python3 -c 'import os; w=open(os.path.expanduser("~/src/jarvis-icu/docs/superpowers/parallel-implement.workflow.js")).read(); g=open(os.path.expanduser("~/src/.claude_global/workflows/parallel-implement.js")).read(); assert "const DOC_REQUIREMENT" in w and "const MECHANISM_REQUIREMENT" in w; i=w.index("const draftPrompt"); src=w[i:i+2000]; assert "DOC_REQUIREMENT" in src and "MECHANISM_REQUIREMENT" in src, "a standing ORCA rule is declared but not injected into draftPrompt"; assert "promptly UPDATE" in w and "plasticity" in w.lower() and "prefer code whenever it is possible" in w.lower(); gi=g.index("const draftPrompt"); assert "const DOC_REQUIREMENT" in g and "MECHANISM_REQUIREMENT" in g[gi:gi+2000], "the .claude_global copy drifted — it is a second firing surface, not a backup"'
---

# Subagents, kits, plans, and Prefrontal observability

## Why the fork has its own subagent path

tinker-bridge sessions use claude-cli internally; claude-cli has its own subagent mechanism (`Task` tool, agents-md hierarchy). But the fork needs a SECOND path: spawn an OpenClaw subagent that uses a non-tinker-bridge provider (e.g., openai, google), or an OpenClaw subagent that runs orchestration logic separate from claude-cli's tool tree.

The fork RPC for this is `fork.subagents.spawn` (`src/fork/subagents-rpc.ts`, FORK 2026-04-20). It wraps `spawnSubagentDirect` from the agent runtime.

## The spawn helper

`~/src/tinkerclaw/scripts/openclaw-spawn-subagent.mjs` is the CLI wrapper Jarvis uses from tinker-bridge:

```
node ~/src/tinkerclaw/scripts/openclaw-spawn-subagent.mjs \
     --task "<instruction>" \
     --label "<short-name>" \
     [--model claude-code/claude-opus-4-7] \
     [--thinking medium] \
     [--timeout 600] \
     [--parent <requester-session-key>] \
     --json
```

Stdout (with `--json`) returns `{childSessionKey, runId}`.

`--parent <sessionKey>` names the REQUESTER session — the lane the child's completion announcement is delivered back to (see the requester-session contract below). A caller WITH a UI tab passes its own tab key. Omitted, the requester resolves to the headless sink `agent:<agentId>:orchestrator` (substituted at the RPC boundary) — never `agent:main:main`. Until 2026-08-04 this flag defaulted to the `agent:main:main` literal; that documented default was one half of the announce-misdelivery defect below.

When the active provider is a regular LLM (anthropic, openai, google, ollama), the **native `sessions_spawn` tool** takes over automatically — no orchestration code rewrite required. The helper is the fallback for the claude-cli mode where the native tool isn't exposed.

## A fan-out that outlives its worker — `openclaw-orchestrate --detach` (2026-10-01)

A fan-out held by a worker dies with it: at 14:29 on 2026-10-01 the pool's idle sweep stopped a build worker and the six-agent Workflow it held, and the waiter, which only looked for report files, noticed 43 minutes later (bug-log `[fanout-dies-with-its-worker]`). `openclaw-orchestrate --detach [--id <slug>] [--wake-session <key>]` runs the same plan as systemd user unit `tinkerclaw-fanout-<id>` and returns at once, so the worker can end its turn. The unit keeps `job.json`, `plan.js`, `run.log`, `result.json` and `done.json` under `~/.openclaw/fanout/<id>/` (`scripts/lib/fanout-unit.mjs` owns the layout) and wakes `--wake-session` (default `$TC_SESSION_KEY`) with `chat.send`, retried across a restart. `openclaw-orchestrate --status <id>` answers `running`, `done`, `failed`, `dead` (the unit is gone and no `done.json` was written) or `unknown`, with exit 0 / 0 / 1 / 3 / 2: a waiter asks whether the fan-out lives, not only whether its files exist.

Limits: the plan still runs inside the gateway (`prefrontal.recipe.orchestrate`), so a gateway restart ends it; the runner now sees the closed connection at once and reports the failure instead of waiting out `--timeout`. On this machine the RPC is off (`plugins.entries.tinkerclaw-prefrontal.config.orchestration.allowScripts` unset, seen 2026-10-01), so only the Claude Code `Workflow` tool runs fan-outs here; those live in the worker's CLI, which L2 now keeps busy (`lifecycles.md` §L2) and whose finish now wakes the chat.

## The requester-session contract — where completion announcements land (FIXED 2026-08-04)

A subagent run records a `requesterSessionKey`; when the child settles, its completion announcement is INJECTED into that session — and the injection mints a real model turn on the requester's lane. The contract:

- **Callers WITH a UI tab** (a Tinker webchat turn, a WhatsApp lane) supply their own session key; the announcement lands back on the tab that asked.
- **Callers WITHOUT a tab** (the spawn/orchestrate CLIs, ORCA, Claude Code sessions) resolve to the **headless sink** `agent:<agentId>:orchestrator`. The key shape has a single owner — `src/agents/headless-requester-session-key.ts` — and every tab-less caller derives it from there; nobody re-hardcodes the string.

**`agent:main:main` is NOT a headless lane.** It is the live Tinker UI webchat tab — `sessions.json` records `origin.label: "Tinker UI"`, `provider: "webchat"` for it (verified 2026-08-04). It is the session the human is actually typing on, which is exactly why the old default was harmful.

**The defect this replaces (2026-08-04):** TWO INDEPENDENT defaults both landed tab-less callers on the human Main tab — (1) the CLI literals: `openclaw-spawn-subagent.mjs` `--parent` and `openclaw-orchestrate.mjs` `--session` each defaulted to the `agent:main:main` string; (2) the server-side fallback: `subagent-spawn.ts` resolved a missing `ctx.agentSessionKey` to the main-session `alias`. Because the defaults were independent, fixing either one alone still routed announcements onto Main through the other. Measured cost: **64 announce injections in one 6-day `agent:main:main` session** — each injection minted a model turn on a single serialized lane, so completion bursts queued behind the human's own turns and starved the announce deadline. The fix removes the literal from BOTH CLIs and substitutes the headless key at the RPC boundary, so a tab-less spawn cannot reach the human lane by default. The verify block in this file's frontmatter pins all three surfaces.

## The display-chat contract — a chat shows every child it set running (2026-11-25)

A run also records `chatSessionKey`: the human chat it is SHOWN under. It is display only. The completion announcement still goes to `requesterSessionKey`, so the headless sink above keeps human tabs free of announce turns.

- **Who sets it:** `fork.subagents.spawn` takes `chatSessionKey` from the caller and walks it to the top of the subagent → requester chain (`src/fork/chat-attribution.ts` `resolveChatSessionKey`): a subagent key is replaced by its run's stored chat, else by its requester, until a non-subagent key; the headless sink means "no chat". With no `chatSessionKey`, the requester's chain is walked. The CLIs send their worker's `$TC_SESSION_KEY` (`--chat` overrides; a detached orchestrate inner run uses its `--wake-session`); the orchestrate RPC forwards it to every unit spawn (`orchestration-deps.ts`).
- **Who reads it:** `fork.subagents.children` (READ) lists every run with a chat that is running (for up to 12 hours; an older one with no end is a ghost and is left out), or ended under 90 s ago, as kind `child` rows (`session` = the chat). The Tinker page polls it with the long-job census and draws them under the thinking indicator (longjob-rows.ts `childRow`): model icon, label, model name, elapsed; ✅ done / ❌ failed for the 90 s after. A click opens the child's work (see "Opening a child row" below). `fork.subagents.resolveChat` (READ) answers a session's root chat: `longjob run` asks it when its launcher is a subagent and stores `chat` in state.json; `/api/longjob/list` shows such a job under `chat` (`shownInChat`), while the wake stays on the launcher, which is the one waiting for the result.
- **Why in code, not in the prompt:** until this change the agent had to start a longjob watch row by hand for any child that outlived the turn. It forgot on 2026-11-25 and a 16-minute builder ran with no row. The prompts (subagent-helper.md wait contract item 5, orchestration-disposition.md detached fan-out) now say the row is automatic.
- **Opening a child row (2026-11-25, owner: a click must show the child's detail as if it ran in the foreground):** a child row that names `childSessionKey` is openable (▸ / ▾) while it runs and during its ✅ / ❌ window. The click opens a trail under the same renderer and placement as a long job's (`job-trail.ts`: the feed's `.msg.assistant`, `.msg-thinking`, `.tool-row` that opens to its arguments and result through `expandedTools`), read-only, no composer. Its data is the child session's own `chat.history`, not tinker-prod-ui: a second `createJobTrailUi` (`childTrailUi`, its own storage key `tinker.childTrails.open`) with the fetcher from `child-trail.ts`. A Claude Code child's history has no seq cursor and folds a tool's result into its call's row, so the fetcher reads the whole history once (1000 rows), then a 20-row tail every 2.5 s while the child runs, matches rows by `__openclaw.externalId` (else seq), and hands the trail every entry with `reset` only when a row changed. A tail that reaches back to no known row triggers a whole re-read. The trail stays open after the row leaves the census (the child's session key is kept with the trail, across a reload too); it is then placed by its end time, or by its last row's time after a reload. Long-job rows keep their own trail. Opening a child after its 90 s window without having opened it before is not offered.
- **Compatibility:** a gateway older than this change refuses the new orchestrate field (strict schema); the orchestrate CLI then asks again without it. An old gateway answers `fork.subagents.*` reads with "unknown method": the page draws no child rows and longjob keeps the row on its launcher.

## Kits

### Kit format (kit/1.0)

The kit/1.0 format is documented at https://www.journeykits.ai/api/docs/kit-md. Each kit is a markdown file (`kit.md`) with:

- YAML frontmatter: `schema: "kit/1.0"`, `slug`, `title`, `summary`, `tags[]` (a recipe/1.0 file says `triggers[]`), `steps[]` (optional inline), `constraints[]`, `safety_notes[]`
- Markdown body: numbered Steps, each with a title + optional tool list + success criteria

### Kit RPCs

Eight RPCs in `prefrontal.kit.*` (was five; `run` added 2026-05-16, `author` + `match` added 2026-05-29):

| RPC                      | Params                                                                               | Returns                                                   |
| ------------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `prefrontal.kit.search`  | `{ query: string, limit?: number }`                                                  | `{ results: KitSummary[] }`                               |
| `prefrontal.kit.get`     | `{ kitRef: string }`                                                                 | `{ kit: KitManifest, body: string }`                      |
| `prefrontal.kit.install` | `{ kitRef: string, allowRisky?: boolean }`                                           | `{ ok, installedPath, preflightResults, nextSteps }`      |
| `prefrontal.kit.publish` | `{ slug, body, apiKey? }`                                                            | `{ ok, url }`                                             |
| `prefrontal.kit.list`    | `{}`                                                                                 | `{ kits: LocalKitEntry[] }`                               |
| `prefrontal.kit.run`     | `{ kitRef, sessionKey, intent, parameters?, dryRun? }`                               | `{ ok, planId, dryRunPlan?, results? }`                   |
| `prefrontal.kit.author`  | `{ slug, title, summary, tags, category?, steps[], parallelismGroups?, overwrite? }` | `{ ok, kitRef, path, stepCount }`                         |
| `prefrontal.kit.match`   | `{ prompt, limit? }`                                                                 | `{ confidence, catalogSize, recommendAuthor, matches[] }` |

`kitRef` format: `<owner>/<slug>` (e.g., `globalcaos/feature`). Search and get hit `https://www.journeykits.ai`.

### Kit storage layout

- **Source tree (bundled):** `extensions/tinkerclaw-prefrontal/recipes/`, as `<slug>/recipe.md` or `<category>/<name>.md` (the old home `kits/` is read only when `recipes/` is missing)
- **Downloaded at install:** `~/.openclaw/workspace/kits/<owner>/<slug>/` (contains `kit.md` + any installed files)

### Sandbox enforcement

Every file path written by kit-install goes through `resolveSandboxPath`:

- Absolute paths are refused
- `..` traversal sequences are refused
- Only relative paths within the install target dir are accepted
- Kits with `risk: ["Critical"]` or `risk: ["High Risk"]` require `allowRisky: true` in the install call

## Canonical kit translation contract

Playbooks on disk come in two frontmatter shapes: kit/1.0
(https://www.journeykits.ai/api/docs/kit-md), with its matchable phrases in `tags`, and
recipe/1.0, with them in `triggers`. The matcher folds both lists into one scored index
(`recipe-matcher.ts`). The RPC `prefrontal.kit.list` parses every recipe file, ours and downloaded
(`recipe.md`, the older `kit.md`, or a bare `<name>.md` in a category folder of ours), via `yaml.parse`
and returns a normalized array:

| Field      | Source                                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| `kitRef`   | `<owner>/<slug>` derived from path                                                                         |
| `owner`    | `globalcaos` for ours; remote owner for downloaded                                                         |
| `slug`     | frontmatter `slug` field, falls back to dir name                                                           |
| `title`    | frontmatter `title`                                                                                        |
| `summary`  | frontmatter `summary` (block scalars folded by `yaml.parse`)                                               |
| `tags`     | frontmatter `tags`                                                                                         |
| `category` | derived: explicit `category` field → tag match → pattern fallback (parser-internal `inferCategory`)        |
| `source`   | `"ours"` for `extensions/tinkerclaw-prefrontal/recipes/`, `"downloaded"` for `~/.openclaw/workspace/kits/` |
| `path`     | absolute path to the recipe file                                                                           |

**There is no `RECIPE_CATALOG` or any hand-coded kit list in the UI.** Adding a
kit means dropping a `<slug>/recipe.md` (or `<category>/<name>.md`) into `recipes/` — the
gateway picks it up and the UI shows it on next render. Deleting a kit means deleting the file.

**Adding a new field to kit/1.0:** add it to `RecipeFrontmatter` type in
`recipe-rpcs.ts`, surface it in the RPC response, consume it in the UI. Update the
table above. The merge gate (verify block in this file's frontmatter) catches
parse failures of a `kit.md` in the old `kits/` and in the downloaded kits. No check
reads all files of `recipes/`.

### Kit catalog

Hand-written orchestration kits live at `~/src/tinkerclaw/extensions/tinkerclaw-prefrontal/recipes/`: a directory `<slug>/` with a `recipe.md`, or a bare `<name>.md` in a category folder.

Some entries (paths under `recipes/`). `recipes/CATALOG.md` is kept by hand and lacks some; the full list is `<state dir>/prefrontal/recipe-index.json`, which the gateway publishes (see below). To improve a paper, the default is `writing/papers/adversarial-review-loop.md`; `revise-paper.md` is the pass of one model alone.

| Kit                               | Triggers (informal)            | Purpose                                                                            |
| --------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------- |
| `writing/papers/revise-paper.md`  | solo revision, not the default | structure audit → evidence check → prose tightening → fresh additions → final pass |
| `writing/papers/write-paper.md`   | new paper from scratch         | sketch → outline → draft → review                                                  |
| `writing/planning/brainstorm.md`  | open-ended ideation            | divergent generation → cluster → prioritize                                        |
| `writing/planning/write-plan.md`  | implementation plan            | spec → step decomposition → invariants                                             |
| `coding/code-review.md`           | review code                    | systematic pass with checklist                                                     |
| `coding/debug.md`                 | debug issue                    | hypothesis → probe → confirm → fix                                                 |
| `coding/feature.md`               | implement feature              | scope → design → implement → verify                                                |
| `coding/refactor.md`              | refactor existing code         | tests-first → behavior-preserving change                                           |
| `implementation-plan/recipe.md`   | plan a coding task             | step decomposition + risk identification                                           |
| `verification-gate/recipe.md`     | verify completion              | checklist + probe runs                                                             |
| `analysis/investigate.md`         | investigate unknown            | data gathering → pattern recognition → conclusions                                 |
| `analysis/dependency-analysis.md` | outdated / vulnerable packages | inventory → audit → risk → upgrade plan                                            |

Usage discipline: when the user's task matches a kit's `triggers`, READ the kit FIRST, use its Steps as the skeleton of the plan, and reference the kit id in orchestration narration. Kits are PLAYBOOKS, not executable code. Combine them with the spawn helper: dispatch each Step in a kit to its own subagent when independent and parallelisable.

## Plans

Plans are the runtime counterpart of kits. A kit is a template; a plan is an instance of execution rooted in a session.

### Plan file location

`~/.openclaw/workspace/state/prefrontal/plans/<sessionKey-slug>.md`

Active plans live here. On `plan.close`, the file is archived to:
`~/.openclaw/workspace/state/prefrontal/plans/archive/<YYYY-MM-DD>/<sessionKey-slug>-<runId-slug>.md`

### Plan RPCs

Four RPCs in `prefrontal.plan.*`:

| RPC                     | Params                                                                               | Returns                          |
| ----------------------- | ------------------------------------------------------------------------------------ | -------------------------------- |
| `prefrontal.plan.set`   | `{ sessionKey, intent, steps: [{title}], runId?, recipe?, kitRef? }`, no other field | `{ planId, path }`               |
| `prefrontal.plan.step`  | `{ sessionKey, stepIndex, status: StepStatus, note?: string }`                       | `{ ok }`                         |
| `prefrontal.plan.get`   | `{ sessionKey }`                                                                     | `{ plan: PlanDocument \| null }` |
| `prefrontal.plan.close` | `{ sessionKey, status: "done" \| "aborted" }`                                        | `{ ok, archivedTo }`             |

### Plan frontmatter shape

```yaml
---
schema: prefrontal-plan/1.0
sessionKey: agent:main:main
runId: abc123
intent: "implement the feature branch"
kitRef: globalcaos/feature # optional — if seeded from a kit
status: in_progress # in_progress | done | aborted
currentStep: 1 # 0-indexed, index of the active step
---
```

Steps follow in the body, one line each: `- [ ] **0. <title>**`. The mark is the status: `[ ]` pending, `[▶]` in progress, `[x]` done, `[!]` error. The times stand in a comment under the line.

### Plan step statuses

`pending` → `in_progress` → `done` | `error`

### The `currentStep` invariant

**At most one step may be `in_progress` at a time per plan.** When `plan.step` is called with `status: "in_progress"` for step N, any previously `in_progress` step is automatically demoted to `pending` before step N is promoted. This invariant is enforced by the plan-store, not the caller.

### Plans-as-instances vs kits-as-templates

When `plan.set` is called with a `kitRef` and an empty list (`kitRef: "<owner>/<slug>", steps: []`):

1. `plan-rpcs.ts` reads the recipe the way the runner does: home folder, then shipped library, then installed
2. The recipe's step headings become the plan's step list
3. `kitRef` is recorded in the plan frontmatter so the origin is traceable
4. Subsequent `plan.step` mutations track execution of those steps

Otherwise the steps are provided inline in the `plan.set` call, at least one and at most 50.

### The recipe-matcher — auto-seed at turn start (FORK 2026-05-16)

`extensions/tinkerclaw-prefrontal/recipe-matcher.ts` is the **matching half** of the smart router; `recipe-runner.ts` is the execution half. Before 2026-05-16 nothing called the execution half from a normal conversational turn — Jarvis had to remember to invoke `prefrontal.kit.run`, and he didn't (the 2026-05-14 plan-not-set incident: a 7-minute turn with no plan, so restart-continue had nothing to resume). Per the "force rules in code" preference, matching now fires automatically.

Flow:

1. Registered as a second `before_prompt_build` hook in `index.ts` (priority 20, separate concern from the anti-goldplating hook at 40). The hook event carries `{ prompt, messages }`; ctx carries `{ sessionKey, trigger, runId }`.
2. Gate: only `sessionKey` ending `:main` (not `:subagent:`), and `trigger` not `heartbeat`/`cron`. Every other user turn is scored — there is **no complexity heuristic**; "no match" frequency is itself the signal (see below).
3. `loadRecipeIndex(ownRecipesDir)` scans the local catalog's frontmatter (slug/title/summary/tags), cached by every recipe file's path, mtime and size (`recipe-matcher.ts:363-386`). No Journey network call on the hot path.
4. `matchRecipes` scores each kit: exact phrase tag in prompt = 5, single-word tag hit = 3, title word = 2, summary word = 1. Threshold 3, top 3 kits.
5. `buildMergedPlan` concatenates matched kits' steps (parsed via the exported `parseKitStepsAndParallelism`), deduped by normalized title, highest-scored kit's phrasing wins. This is the user's "merge into one plan" decision (2026-05-14).
6. `planStore.set` seeds the plan — UNLESS an active plan already exists, `in_progress` or waiting for an answer (explicit/prior-turn plans win; never clobbered: checked at the start and again under the lock of the write).
7. No match → a `WARN [recipe-matcher] NO-MATCH … prompt="…" (catalog=N kits)` line. **This is the recipe-gap signal**: if it fires often for a class of prompts, the catalog is too thin, or the work has drifted into new territory, or we need on-the-fly kit authoring. Mining this WARN is how the catalog grows. The implicit 2-step panel (content-rich, see `tinker-ui.md` / `prefrontal-tree.ts` `humanizeRootStatus`) is the acceptable recovery UX for genuinely trivial no-match turns.

Recovery contract: because the matcher seeds a plan for substantially every non-trivial turn, **restart-continue almost always has an `in_progress` plan to resume** — that is the "working recovery system against restart." Trivial no-match turns are short enough that a restart just means the user re-asks; no plan-replay machinery is needed (deliberately not built — minimal blast radius).

## Recipe retrieval v2 — one ranked result per task, USE and INSPIRE, and recipes that split (FORK 2026-10-06)

**WANT (the architect, 2026-10-05):** the agent sometimes fails to retrieve the right recipe; recipes from earlier work that do not match today's job exactly should still offer inspiration; when the agent takes inspiration it should lift the reusable part out of the old recipe into a recipe of its own and link to it; and Jev should give a list, sorted by match, that says which recipes can be used directly and which only as inspiration. **Status:** `IMPLEMENTED` on `feat/broca-retrieval-v2`; live after `tinker-rebuild full`. Plan and review: `~/Documents/AI_reports/Papers/J17_broca/2026-10-05-retrieval-v2-plan.md` (private paper, never in the repo).

**Why it was needed (measured 2026-10-05, 7 days):** the matcher hook skipped every session that did not end in `:main`, so it never ran in a Tinker tab; Thalamus's list held the card the agent used 4 to 9 % of the time; Jev built that list 29 % of the time (800 ms wait); `~/.openclaw/recipes` was not scanned at all (matcher recall of used recipes 28 %, 67 % once scanned).

**RUN.**

- **Gate.** The hook runs for an interactive session (the main chat or a Tinker tab, `isInteractiveSession`); never subagents, cron, heartbeat or channel chats. Effort guidance stays main-only.
- **No recommendation to a runtime-generated prompt.** A prompt whose run provenance is not `external_user` (`inputProvenanceKind`, now carried on the hook context), or that starts with a marked notice (`[System`, `⟦AGENT`, `<task-notification>`, `System (untrusted):`, an internal-context block, `[Subagent Context]`), gets no match, plan, advice or short list.
- **One ranked result per task.** Recall (text, session context, history from earlier uses, named-surface map; up to 15) then ONE Jev request: a USE / INSPIRE / NO question per candidate, a part question for candidates with sections, and one comparative question that separates (asked one by one, Jev says USE to anything plausible). The first of the two `before_prompt_build` hooks (matcher priority 20, short-list seam priority 0) that asks starts it; the other gets the same promise (`openclaw.thalamus.taskRanker` slot on `globalThis`). Lists are capped at 3 USE and 3 INSPIRE; each entry carries source (jev | local), mode and, for INSPIRE, the section. A context-free follow-up (under 6 words, no card named) is ranked on the previous user turn. House rules stay mandatory behaviour and are excluded from recall and statistics.
- **Seeding.** A plan is seeded only from a USE Jev chose with a comparative share of at least 0.6 (`SEED_CONFIDENCE`); with Jev off, only a recipe the lexical matcher scored high. An INSPIRE never seeds and never triggers authoring.
- **Degraded honestly.** Jev unavailable or late: the local order is used and labelled `local`, never called Jev; the ledger records why (`skip_reason`, `skip_detail`, `jev_ms`). A wholly local ranking is shown only where the old local list would be (89 of 129 held-out requests used no card, so a list on every turn is noise). Budget default 1500 ms (live Jev median 288 ms over 20 requests).
- **Overlay wins.** A recipe in `~/.openclaw/recipes` wins a slug collision with a shipped one in the matcher, as it already did in the runner; one `[recipe-matcher] slug collision` line.
- **`prefrontal.recipe.extract {from, section, slug, title}`** lifts one step into a recipe of its own beside the parent (the shipped dir included: generic skeletons in the public fork; private values never leave `recipe-vars.json`) and puts `uses: <slug>` where the step was. It validates every affected recipe first, stages the writes and rolls back all of them on failure, refuses steps tied to the parent (`in:`/`out:`/`when:`/`uses:`/`loop:`, `{{steps…}}`) and never deletes a source. Operator-called; an agent calls it only when it actually reuses a part, and says so in its reply.
- **Learning.** The nightly card loop gains one step: off-list uses give a card its tasks' key phrases (at most 3 of 48 characters, in at least 2 different tasks, bare names never), kept only if later tasks say so, versioned and reversible (`design-principles.md` #25). On the first held-out run no edit was kept (0 of 4 gained): the safeguard doing its job.

**Rejected:** a second Jev client and store; per-token answers sorted by mode alone (over-assigns USE); seeding from an INSPIRE; a list on every turn; reusing the card `parent` field (it is a version number) for recipe dependency, which stays `uses:` / `composes:`.

**Don't regress:** the privacy gate (`RoutingReader.gate`) applies to every ranking read; the advice is never a `chat.send`; the matcher hook must not run for subagents or cron; a ranking with no Jev entry must never be labelled Jev.

**Files:** `src/shared/enhancement-{text,recall,rank,replay,replay-rank,budget,task-rank}.ts`, `src/infra/thalamus-task-ranking.ts`, `extensions/tinkerclaw-thalamus/src/{task-ranker,store,runtime}.ts`, `extensions/tinkerclaw-prefrontal/{recipe-matcher,recipe-advice,recipe-extract,index}.ts`, `scripts/broca-retrieval-replay.ts`, `scripts/broca-rank-live.ts`.

## The published recipe catalog — Claude Code reads what the gateway publishes (FORK 2026-10-09)

The matcher's catalog lived only inside the gateway, so a plain Claude Code session (a terminal or a background job) could run a recipe it already knew by slug but could not discover one, and the hand-kept `CATALOG.md` was missing 30 of 111 slugs. Same pattern as the moral code: the gateway publishes, Claude Code only reads.

- **Producer.** `recipe-index-publish.ts publishRecipeIndex()` writes `<state dir>/prefrontal/recipe-index.json` = `{version:1, generatedAt, recipes:[{slug, owner, title, summary, tags, category?, subdivision?, path}]}`, sorted by slug, one entry per slug exactly as `loadRecipeIndex` resolved it (the overlay wins). The state dir comes from `resolveStateDir` (`openclaw/plugin-sdk/state-paths`), the resolver the moral code uses, so both files sit under one root. It runs from `loadRecipeIndex`'s rebuild branch (fire-and-forget, never on a cache hit) and once at plugin register, so the file exists right after start. The write is atomic (tmp + rename), skipped when the recipes array is unchanged, and never throws into its caller. `category` and `subdivision` now ride on `RecipeIndexEntry` (not scored) so the catalog keeps each recipe's shelf.
- **Consumers.** `tinkerclaw-core`'s `recipe-hint.mjs` (UserPromptSubmit, plain Claude Code only; `tool-loop.md`, 2026-10-09) and the Claude Code `jarvis-recipe` skill's locate step. A chat worker keeps the gateway's own per-turn matcher above; it never reads this file.

## Composition, loops, and on-the-fly authoring (FORK 2026-05-29/30)

The matcher's fuzzy scorer (`matchRecipesDetailed`, stem + prefix + edit-distance-1, with a `none|low|high` confidence) feeds three capabilities that close most of the gap vs Claude Code's dynamic workflows:

- **Composition — recipes built from recipes.** A kit's frontmatter `composes: [slug, ...]` expands those kits' steps into the merged plan ahead of its own (cycle-guarded). A step body whose **leading directive** is `uses: <owner/slug>` (or a bare own-slug) makes `recipe-runner` recurse into that sub-kit at runtime on a derived `sessionKey` (`…::uses::<idx>`), depth-capped (`MAX_USES_DEPTH=3`) + cycle-guarded by the `_usesChain`. The task of every worker names the request that the first run was started with (`intent`). The sub-kit gets what a worker of the step would get (`subKitInput`): the parent's parameters, the step's `in:` ports as parameters of the same names, and what the earlier steps gave. A parameter that it declares itself and that nothing of this fills gets the value saved for it (`savedValues`), or else its default; `invoke skill:` works in it as in the parent. The last report of the sub-kit goes on the parent's row, and so does its value (`returnValue`): what the step at a `return:` gave, or the typed value of its last step. When the step declares `out:` and nothing in there fits, one worker of the step ends it, from the reports of the sub-kit, which does not run again. Without an `out:` nobody gets the text of a `uses:` step: there it only describes. An element of a `map:`/`filter:` gets the parameters and the ports only, and what came of each element stands in the note of the step. A `uses:` buried in prose or a code fence does NOT fire — only the **consecutive leading directive lines** are parsed (`leadingDirectives`), a 2026-05-29 review fix.
- **Loops — the structural gap, now closed.** A leading `loop:` directive repeats a step (spawn or sub-kit) until a condition or a hard cap: `loop: count <N>`, `loop: until-dry [max <M>]` (stops when the subagent's done-note reads "dry" per `isDryNote`: it says that there is nothing new, or nothing but "done"), or `loop: until <MARKER> [max <M>]` (stops when the report has that word; of a list, when the value of every element has it somewhere, and when an element is a `map:` itself, that of every element in there). Bounded by `DEFAULT_LOOP_MAX=5`, hard-capped at `HARD_LOOP_MAX=25` — a recipe can never spin forever. `uses:` and `loop:` coexist on the leading lines (loop a whole sub-recipe until dry). A typed step (`out:`) in a loop saves the value of the last round that fits its schema. `until-dry` has rules of its own, because each round is asked for what is new:
  - **Whose word counts.** Of a sub-kit its last report, of a list every element (its note then says "nothing new" behind the numbers); a loop in there found something when it went round more than once. Only the words beside the value count, never a find in it, and "Done." beside a find or another block ends nothing. The worker whose word counts is told to say "nothing new" when it has nothing, and each round what the ones before it found. The note of the step has what its rounds found, then what they said beside "nothing new", as much as there is room for and at least the last 500 characters (no more than these at the end of a recipe that another step runs: its report stands beside others). In all it has at most the last 4,000: declare an `out:` for finds that a later step needs.
  - **The value** is what all rounds gave (`together`): a list grows by what it does not have yet, also one in an object, and of anything else the last round counts. Over a `map:` it is one flat list of what its items gave; what two of them give word for word alike in different rounds counts once, so let a find name its item. A later round, or an element of a `map:`, that says "nothing new" adds nothing, whatever value it gives. Only when it says more than that and gives a list with items ("nothing new on the menu, but the map has a dead link"), these count; without such a list its words are in the note only. So finds belong into a list, and what is still open belongs into `until <MARKER>`.
  - **One worker is asked for the whole**, from the reports, when a round found something and gave no value, when all of it together does not fit the step's `out:`, and when the round that ends the loop did not say "nothing new" and changes something that is no list: is that one more find or none? It counts when nobody answers, and in a step without an `out:`, which has nobody to ask.
- **Guards.** `when: <expression>` decides whether a step runs, and `keep: <expression>` which elements of its list a `filter:` keeps; without a `uses:` the runner filters alone. Both compare `{{parameters}}` as what they are declared to be, `{{item}}`/`{{index}}` of a list, and JSON literals, and `when:` also `steps.<n>.out[.<path>]`, bare or in braces, with quotes around them or without: in quotes such a value is compared with a text as a text, and in an order (`<`, `>=`) as a number when both are one. What a step did not give is null, also when its own guard left it out. A guard that cannot be read, a name in it that nothing gives a value, a `map:`/`filter:` that names no output of a step before it (`steps.<n>.out`, bare or in braces), an `onError:` that is none of the three, and a `loop:` or a limit that cannot be read stop the run before its first step (`checkDirectives`, `checkCombinatorRefs`). The message shows the line as it is written, never a value: that can be a secret. With a capital letter ("Loop: until all links work, …") such a line is a sentence for the worker, but never a guard: that decides whether the step may run at all. A `map:` in a step that names no recipe is read by its worker. An element that `keep:` cannot judge has failed.
- **When a step fails.** A leading `onError:` directive says what then: `retry <N>` tries again (at most the derived budget, which also counts when a parameter gives no number, and never after a hard limit), `fallback kit:<slug>` lets another recipe do the step, `continue-partial` goes on with what is left of it. It covers every failure of the step: its worker, the form of its reply, a round of its loop, an element of its list, a sub-kit. A new try of a list goes on at the element that failed. A new try of a `uses:` step runs the sub-kit again, unless it had come to its end: then only the worker behind it is asked again. The value for a whole `until-dry` loop is asked for again as well, without a further round. Without the directive the recipe ends there, and its `errorMessage` names each step that failed and why. Every new try, stand-in, correction and loss is in the trail, also of a sub-kit, under the name of its own step; the note of the step that ran it counts what was lost ("2 sub-steps, 1 not whole"; of a list "over 4 → 3 (dropped 1, 2 not whole)").
- **Typed values + ports (SS1, 2026-06-04).** Two more **leading step-body directives** make data flow typed (gradual — untyped steps are byte-for-byte unchanged): `out: <JSON-Schema>` declares a step's structured output; `in: [{name, from}]` declares named input ports bound from a prior step's typed output via a `steps.<n>.out[.<path>]` reference (1-based step number). A typed step's subagent is told to emit one ```json fenced block; `recipe-runner`extracts + Ajv-validates it (all schemas are compiled before the first step; one that is no schema stops the run there), persists the full validated object as`PlanStep.output` (`outputKind:"json"`) alongside the ≤500-char prose `artifact` digest, and on schema mismatch asks a worker, a **budget-derived** number of times, to put the reply into the right form (`correctionTask`: it gets the reply and not the task, so nothing is done twice, and the note keeps the reply in front of the corrected one; `deriveRedispatchBudget`— J16: never a frozen`MAX_SCHEMA_RETRIES`), emitting a `schema-mismatch`trail on each and a recorded step error on exhaustion (never a silent pass). Downstream`{{steps.<n>.out.<path>}}` refs are resolved from the live plan (`resolveStepRefs`); a seed-time `checkPortWiring`fails fast if any`in:`port references a non-existent/later step or a field the producer's`out:`schema doesn't declare, and `checkScheduleRefs` does if a step reads from a step of its own parallel group. The value-flow helpers live in`recipe-types.ts`(single owner of the wire format). Like`uses:`/`loop:`, `out:`/`in:`are parsed only from the **consecutive leading directive lines**; the runner strips them before the subagent sees the body. SS3 adds a third leading-directive sibling,`invoke skill:`, which reuses this exact validate→budget-redispatch→persist output path — see §SS3.
- **On-the-fly authoring.** On NO-MATCH for a non-trivial turn, the `before_prompt_build` hook injects a `<recipe_gap>` directive telling Jarvis to call `prefrontal.kit.author` ({slug,title,summary,tags,steps,parallelismGroups}). `recipe-author.ts` validates (traversal-safe slug, parallelism coverage, no phantom `### N.` heading in any field, title, `tools` and `doneWhen` on one line each), assembles `kit.md`, and writes it to the own-kits dir (curated kits are never overwritten — only `authoredBy: jarvis-*` kits, and only with `overwrite:true`). The new kit is matchable next turn. `prefrontal.kit.match` is the LLM-free lookup Jarvis can call to inspect candidates first. SS3 inserts `prefrontal.recipe.compose` (search the skill stdlib, assemble `invoke skill:` steps) AHEAD of this from-scratch author, riding the same `authoredBy: jarvis-*` overwrite guard — see §SS3.

```mermaid
stateDiagram-v2
  [*] --> Searched: user turn (before_prompt_build)
  Searched --> Matched: matchRecipesDetailed score≥threshold
  Searched --> NoMatch: nothing clears threshold
  Matched --> Merged: ≥2 kits OR composes: expansion
  Matched --> Seeded: single kit
  Merged --> Seeded: dedup'd step list
  Seeded --> Running: prefrontal.kit.run fans groups → subagents
  Running --> Looping: step has loop: directive
  Looping --> Running: condition not met & iter<max
  Looping --> Running: (count/until-dry/until-marker)
  Running --> Composing: step has uses: → recurse sub-kit
  Composing --> Running: sub-plan settles
  Running --> [*]: all groups done → plan closed
  NoMatch --> Authoring: non-trivial → <recipe_gap> directive
  Authoring --> [*]: kit.author writes recipe.md (matchable next turn)
  NoMatch --> Idle: trivial → implicit 2-step panel
  Idle --> [*]
```

Every transition emits a provenance trail verb (`searched`/`matched`/`merged`/`composed`/`authored`) the RECIPES panel renders as its decision trail.

## Authoring recipes — the parameterized, shareable pattern (FORK 2026-06-11)

A recipe is authored two ways: the `prefrontal.recipe.author` RPC (validates a RecipeSpec → `buildRecipeMd` → sandboxed write) or by dropping a canonical `recipe.md` on disk (the matcher scans `ownRecipesDir`; same effect). Both land at `extensions/tinkerclaw-prefrontal/recipes/<slug>/recipe.md`. In the text of a step the RPC takes a directive only as it is documented, in small letters: a text that begins with `Return:` or `When: …` stays text for the worker (`newStepText` makes that word bold). The import of a skill takes no directive from the skill's text at all: a step that begins with one, in either case, gets "Do the following." in front (`asProse` in cc-skills-bridge.ts), so a `uses:` or `model:` line in a skill is text for the worker too.

**GOTCHA — `params` is NOT in the author RPC schema.** `PrefrontalKitAuthorParamsSchema` (prefrontal-kit.ts) is `additionalProperties:false` and has no `params` field, so a `prefrontal.recipe.author` call carrying `params` is rejected (`(root) must NOT have additional properties`). SS-params added `params` to recipe-author.ts's `RecipeSpec` + `buildRecipeMd` + `recipe-parse.ts`, but never to the RPC param schema. → To author a PARAMETERIZED recipe, **write the canonical `recipe.md` directly** (replicate `buildRecipeMd`'s frontmatter incl. the `params:` inline-flow block); the runner + matcher read it fine. (Fix-forward: add `params` to `PrefrontalKitAuthorParamsSchema`.)

**The shareable/private pattern (architect rule, 2026-06-11).** Make every recipe a bare-bones, shareable template: abstract product/business specifics into typed `params` declared in frontmatter and referenced as `{{name}}` in step bodies — the `.md` then contains NO private specifics, so it is reusable by anyone and safe to publish. The real values live ONLY in the PRIVATE VarStore (`~/.openclaw/recipe-vars.json` — committed to the private jarvis-brain repo, chmod 600) under the **`"global"`** scope (checked for every recipe in the resolution precedence: call-site → recipe-scope → **global** → env → default → context → memory → ask). Mark genuinely-sensitive vars `secret:true` (default stripped from the `.md`, masked in trails, never auto-resolved from context/memory). Bonus: parameterizing forces the abstraction that makes a recipe generalize beyond our use (e.g. `create-sales-offer` lifted from a real product offer at the owner's company; the `marketing-*` campaign suite). Verified live: the seeded `global` scope resolves `{{owned_site}}` etc. for any recipe declaring them.

Discipline: every `{{param}}` in prose MUST be declared (`checkParamRefs`); names can't be reserved (`item`/`index`/`steps.*`); `required` + `default` are mutually exclusive. A type is `string`, `number`, `integer`, `boolean`, `enum` or `list<string>`; `min` and `max` bound a number or an integer, and a value the declaration forbids stops the run before its first step. An empty value counts as not given. A parameter that has neither a value nor a default stands in the task as `(not given: name)`. Bundle/orchestrator recipes compose others: each step body leads with `uses: <owner/slug>` (runtime recursion, depth ≤ `MAX_USES_DEPTH=3`) — sub-recipes stay standalone-runnable. Because a parameterized `.md` leaks nothing, it is safe to commit/share; `recipe-vars.json` is committed to the PRIVATE jarvis-brain repo (recoverable), never the public fork.

**Public-vs-private repo split (architect rule, 2026-06-11) — the WHOLE POINT of the skeleton+variables divide.** The generic skeleton `.md` BELONGS IN the public `tinkerclaw` fork — it's shareable AND crash-recoverable via the public git, and it's matchable (the matcher scans the fork's source tree). The private VALUES belong ONLY in the gitignored `recipe-vars.json`. So **never commit a recipe carrying private data** (client names, IBANs, host paths, internal strategy) to the fork — parameterize it into a skeleton first. Worked example: a private Spanish-language offer recipe carried an IBAN + a real client name, so it was scrubbed into the generic `create-sales-offer` (public skeleton) + private vars, then deleted. **If private data DID reach the public fork:** `git rm` it from HEAD **and scrub it from history** (filter-repo/BFG) **before any push** — the pre-push PII grep scans the working tree, not history, so a historical commit (e.g. a parallel session's `add crear-oferta` commit) still leaks on push. **Recovery divide:** skeletons recover from the public fork git; `recipe-vars.json` is committed to the PRIVATE jarvis-brain repo (whitelisted in `~/.openclaw/.gitignore`, recoverable on crash) and holds NON-CREDENTIAL config only. HARD RULE: now that recipe-vars.json is tracked, a real credential (token/key/password/IBAN) must NEVER be added to it — keep those in a separate untracked store, or the never-track-secrets guarantee is lost. **Why no overlay needed:** because skeletons go to the public source tree (matched + recovered there) and only VALUES are private, there are no private recipe _files_ — so the `~/.openclaw/recipes` overlay (which the matcher does NOT scan) isn't needed for our recipes.

## Bible-currency gate (2026-06-19)

Any BROCA task (recipe run/compose/author) that changes tinkerclaw design / structure / behavior / config MUST end by updating the bible per the single-owner discipline (fix → `bug-log.md`; structural → owning optic + `verify:`; decision → `bible.md` §sub-letter) and confirming `pnpm bible:invariants` green. Enforced by the `bible-currency-gate` recipe, mandated in `orchestration-disposition.md` + the `model-effort-gating` skill. Read-only/marketing/research runs are exempt (no-op). Orchestrator-level, once per task. Origin: a §5.8 grouping change that left the owning optic stale (see `bug-log.md` FIXED A).

## The OSS-harness upgrades — how recipes/skills/plans LEARN (FORK 06f8647fdc, 2026-06-02)

Twelve OSS-harness upgrades landed together on `develop` (`06f8647fdc` on top of `70ad58e45d`); the five that change how **recipes/kits/plans/skills behave** are owned here (U1, U5, U6, U11, U12). The Cerebellum-side STORES they read/write — `recipe-archive/`, `skill-library/`, `failure-state.json` — are owned by `memory-layout.md`; the gateway RPC SURFACE (`fork.skill.*`, `fork.prefrontal.*`) is owned by `probes.md`. This optic owns the BEHAVIOR.

The recurring fork-wide pattern across all five: **a SYNC producer-side reader memoized once per turn**, threaded into `scoreRecipe`/`seedPlanFromPrompt` as an injected lookup, with **graceful degradation to neutral** when the store/network is absent (an offline or fitness-less deploy keeps pure-lexical scoring byte-identical). The scoring never waits for the network. Before it, the prompt-build hook waits at most 3 s for the turn's one ranking call (`RANK_WAIT_MS`, `recipe-advice.ts`), and scores without it when it is late. The matcher's disk reads are synchronous and small (per prompt: a listing of the recipe folders, one stat per recipe file, the fitness index once, and the latest variant of each recipe that has a record).

### U1 — the recipe-evolution loop (fitness-aware selection ↔ measurement)

The closed loop is: a kit RUNS → its outcome is ATTRIBUTED to the recipe → fitness is MEASURED at consolidation → the next match PREFERS the empirically-better recipe → a chronically-failing recipe gets a MUTATION PROPOSAL → an applied mutation re-enters the catalog and is re-measured. Three Cerebellum modules + two Prefrontal seams:

- **Fitness** (`src/memory/engram/recipe-fitness.ts`): `updateRecipeFitness` folds one episode into a `RecipeFitness` (Laplace-smoothed `successRate = (successes+1)/(runs+2)` so 1/1 is not a perfect 1.0; running-mean latency/tokens; mean `turnCount` as Gödel "difficulty"). `attributeRecipe` reads a `recipe:<owner/slug>` tag off the episode's events — **no tag ⇒ null ⇒ the episode is counted against NO recipe** (no false attribution).
- **Archive** (`recipe-archive.ts`): an append-only, **never-delete** versioned variant store (modeled on `artifact-store.ts`: `<baseDir>/recipe-archive/index.json` + `<slug>/v<n>.json`). `deprecate()` marks a variant obsolete but its body stays readable — so every mutation is **reversible** (the rollback guarantee the autonomy gate depends on). `rank()` is best-fitness-first with an epsilon-greedy explorer slot and optional `taskDifficulty` biasing (Gödel: difficulty-aware selection).
- **Evolution operator** (`recipe-evolution.ts`): `proposeMutations` emits `add_step`/`tighten_criteria` when `successRate < floor` (default 0.5) AND `runs >= minRuns` (3), or `remove_step`/`reorder` on a latency regression vs the window mean. `isAutoPromotable` flags a corrective proposal to skip human review ONLY when it is high-confidence (`successRate <= floor × autoFloorRatio`, i.e. FAR below the floor) AND well-evidenced (`runs >= autoMinRuns`, 8) AND reversible (always — the never-delete archive). Latency/efficiency proposals stay human-gated. This module never WRITES a recipe; the apply lives in the Prefrontal layer (`prefrontal.recipe.applyProposal`, see the autonomous-evolution observability below).

**The PRODUCER (the missing half that made fitness inert until U1):** `recipe-runner.ts` stamps the attribution tag via the `onTag` sink — a `TagStamp` (`tag: "recipe:<owner/slug>"`, `phase: "start"|"dispatch"`) emitted ONCE at run start and once per actually-dispatched step (skipped resume steps do NOT stamp, so the tag count tracks real dispatches). `recipe-rpcs.ts` `prefrontal.recipe.run` forwards each `TagStamp` to `fork.prefrontal.trailEvent` (kind `recipe-tag`); the tag rides into the run's episode events so `attributeRecipe()` can attribute the outcome at consolidation. Best-effort + fire-and-forget: a broken sink can NEVER throw into the dispatch loop.

**The SELECTION feedback:** `recipe-fitness.makeFitnessLookup(baseDir)` returns a SYNC `(slug) => successRate | undefined` (memoized per-lookup; reads the latest archived variant's `.fitness`; degrades to the Laplace-neutral 0.5 → `undefined` on any read failure). It is threaded as `feedback` into `matchRecipesDetailed`/`seedPlanFromPrompt`. In `scoreRecipe` it is applied AFTER the lexical base via `fitnessFeedbackDelta`: `successRate <= 0.5 → +0` (FLOOR — the matcher never DEMOTES a lexically-relevant recipe; demotion is recipe-evolution's job), `> 0.5 → a bounded integer boost in (0, 3]` on the same scale as the tag/title/summary weights. The turn-start seed (`index.ts`) and the local-match RPCs (`recipe.match`, the `recipe.search` local fallback) all build this lookup. Gated by `RECIPE_AUTOAPPLY_ENABLED` (already `true`; the apply half) — config key owned by `config-shape.md`.

### U5 — durable checkpointing (resume / artifact carry-forward)

A long `prefrontal.recipe.run` survives a gateway restart. `recipe-runner.runRecipe` gained three seams (all in `recipe-runner.ts`):

- **`resume?: boolean`** — when `true`, an existing plan for this `sessionKey` that is `in_progress` or was left waiting for an answer, and whose `kitRef` AND step-count MATCH, is resumed: settled steps are SKIPPED (idempotent — trust the durable row over re-running work), and a stale/unrelated plan is never hijacked. A step that had begun goes on from what it had come to: its row carries that in `progress` (`StepProgress`; one comment line of the plan file, like `output`) until the runner settles the step and takes it away. It holds the rounds of a loop that are over with the last reply and the last value that fits; how far a `map:` or `filter:` list is and what came of it; a reply whose form is still being put right; and a failure while a new try or a stand-in recipe is at work. So no reply that was saved is asked for twice. `done` alone does not settle a step, because somebody else can mark a row (`settledBefore`). A sub-recipe that was running goes on as well, unless its plan is older than the parent's; what it came to is saved in the parent's row before its own plan is closed. A step that had just failed gets a new try. A plan that cannot be read stops the resume, and also a run that is about to start a worker or to judge a guard, which would not know what the steps before it gave; such a run lets the steps beside that one end and leaves its plan open, and a later resume goes on with it. A resume takes over from a run that is still alive. **Architect policy (2026-05-30): NO silent re-attach** — a bare run always force-restarts at step 0. `prefrontal.recipe.run` gates this on `resume: p.resume === true`, and `resume` is a field in `PrefrontalKitRunParamsSchema` (`src/gateway/protocol/schema/prefrontal-kit.ts`). A partially-written plan that fails to parse is quarantined (`store.get()` → null) → fresh run (Risk 4 lossy-recovery mitigation).
- **Per-step artifact persistence** — each successful step persists a ≤500-char `artifact` digest (`summarizeOutput`, bounded by `ARTIFACT_DIGEST_MAX=500`, the plan schema's `artifact` field cap) alongside the full `note`. `collectPriorArtifacts` + `withPriorArtifacts` then prepend a `## Prior step outputs` block to each downstream step's task so a subagent reads upstream output: the whole note (the last 4,000 characters of a report), because the result stands at its end and the digest keeps the beginning. The live plan is re-read each dispatch, so artifacts produced earlier THIS run are included, not just the resume snapshot.
- **`onCheckpoint`** — a heartbeat fired every `CHECKPOINT_INTERVAL_MS` (120s) while a step waits for its worker or for room, so a long step is observably alive (`prefrontal.recipe.run` forwards it to `fork.prefrontal.trailEvent` kind `checkpoint`). Lets the guardian distinguish a stalled poll from genuine long work.

### U6 — the Voyager skill library (extract on consolidation → retrieve by embedding → invoke + record)

Distinct from recipes (markdown playbooks): a **Skill** is a first-class, addressable, structured PROCEDURE (named `steps[]` + `prerequisites[]` + `testCases[]` + `successMetrics`, with an OPTIONAL `verifiedCode` — the true-Voyager skill-as-code opt-in). Three Cerebellum modules, the same own-fitness / Prefrontal-executes split as U1:

- **Extract** (`skill-extraction.ts`): `extractSkill` runs at consolidation on a COMPLETED, skill-worthy episode. `isSkillWorthy` is a STRICT gate (completed AND used a tool AND recorded ≥1 key decision) — the primary defense against library bloat / retrieval pollution. The procedure body comes from an injected extractor (production: `defaultSkillExtractor` in `engram-consolidate.ts`, no LLM, the episode's tool calls as steps); a malformed/declined body yields null (no spurious skills). One skill per worthy episode; higher-order clustering is deferred.
- **Library** (`skill-library.ts`): a versioned, **never-delete** registry (`<baseDir>/skill-library/library.json` + `skill-<id>/v<n>.json`, atomic tmp+rename writes). `put` versions a same-named OR Jaccard>0.8 near-identical skill instead of duplicating (merges provenance, never resets metrics). `search` reuses the recall-tool embedding path — one BATCH embed of `[query, ...skillTexts]` (no N+1), cosine-ranked — and a keyword (Jaccard) fallback when no `EmbedFn` is wired. `rank` is by `successRate` (Laplace), recency tie-break. `recordOutcome` updates the monotonic counters so a skill encoding an obsolete API SINKS and becomes deprecation-reachable.
- **Invoke** (`skill-invocation.ts`): `invokeSkill` gates on prerequisites + validates inputs against `testCases`, runs via an INJECTED runner (the Prefrontal recipe-runner in production), and records the outcome back into the library — but only when the skill actually RAN (a prerequisite/validation refusal records nothing, so a never-run skill is not penalized). `recordSkillOutcome` is the externally-observed-outcome callback the Wire phase hands the runner.

RPC surface: `fork.skill.search(query, k)` + `fork.skill.recordOutcome(skillId, success)` (`src/fork/skill-rpc.ts`, schema owned by `probes.md`). The `engram-consolidate` cron (`src/cron/jobs/engram-consolidate.ts`) builds the library with `createSkillLibrary` (`skill-library.ts`) and injects it into `sleep-consolidation.ts` — the same library the `fork.skill.*` RPCs read.

## SS3 — skill-stdlib + `invoke skill:` + compose-from-library (FORK 24237e0cd22, 2026-06-04)

SS3 is the recipe-programming-system's L3+L5 built directly atop the U6 Voyager skill library above, governed by the same J16 SALIENCE discipline the rest of this optic inherits (no frozen bounds; overlay-not-delete; no silent failure). It CLOSES the U6 flywheel gap: `lib.put` existed but was never exposed as an RPC (a reusable skill was undepositable), and the consolidation extractor always emitted `keyDecisions: []` so `isSkillWorthy` never fired and the live library never grew organically. The recipe-runner + the new RPCs live in the J13 Prefrontal extension; the Skill STORE is owned by `memory-layout.md`, the `fork.skill.*` schema surface by `probes.md`. This optic owns the BEHAVIOR. Nine changes:

### Typed Skill record + seeded stdlib (the primitives)

The U6 `Skill` shape gains two ADDITIVE optional facets (`src/memory/storage/types.ts`): `inputSchema?`/`outputSchema?: JsonSchema` (`= Record<string, unknown>`, the SS1 typed-ports schema type) and a flat `lineage? { composedFrom: "compose"|"extraction"|"promotion", composedSkills?, composedRecipes?, sourceQuery? }`. Untyped prose skills round-trip byte-for-byte (every field optional). `skill-library.ts` `put()`'s version-bump path ADOPTS a freshly-provided schema/lineage, mirroring how `verifiedCode` is adopted — never resetting metrics.

`seedStdlibSkills(lib)` (`extensions/tinkerclaw-prefrontal/seed-skills/index.ts`) bootstraps an empty library with four typed primitives — `summarize-text`, `extract-json-field`, `web-search-and-cite`, `classify-text` — each carrying an input + output JSON Schema and `lineage.composedFrom: "promotion"` (so they read as curated seeds, not organic extractions).

### The extractor fix — why the live library finally grows

`episode-detection.ts` `buildEpisode` now derives `keyDecisions` from the episode's `tool_call` trace (`extractKeyDecisions(events)`): ≥2 distinct actions ⇒ a multi-step procedure ⇒ the U6 `isSkillWorthy` gate passes; a lone one-shot tool call ⇒ `[]` ⇒ declined. This closes the gap where `detectEpisodes` always emitted `keyDecisions: []`, so `isSkillWorthy` (UNCHANGED — only its INPUT was wrong) never fired and the organic skill-library was permanently dead. The threshold here is a plain tunable, distinct from the J16 live-margin bounds elsewhere.

### `invoke skill:` — a third leading-directive sibling of `uses:`/`loop:`

`invoke skill:<id>` is a leading step-body directive that calls a stdlib skill primitive inline, parsed by `parseInvokeSkillDirective()` in `recipe-runner.ts`. The two-word form is recognized by BOTH io-scanners — `recipe-types.ts` `OTHER_DIRECTIVE_RE` (`/^(?:uses|loop):|^invoke\s+skill:/i`) and `recipe-runner.ts` `leadingDirectives` — so it can sit in any order among the leading directive lines (the exact order-dependence bug a single-scanner addition would reintroduce). `StepDispatch` carries `skillId?`; `RecipeRunOptions` gains `skillLibrary?`/`onSkillOutcome?`.

EXECUTE half (`executeOnce`): injects the skill's procedure into the task (plus its `verifiedCode` hint; `inputSchema` surfaced as guidance), ADOPTS the skill's `outputSchema` (a step `out:` still NARROWS it), and reuses the SS1 typed-output path verbatim — validate → budget-bounded corrections of the form (`deriveRedispatchBudget`, never a frozen N) → the value on the row → `schema-mismatch` trail, never a silent pass. It fires `onSkillOutcome(skillId, ok)` → `fork.skill.recordOutcome` (the fitness loopback) — but NOT on the resume-skip path, so a skipped durable step never re-records fitness. A missing/deprecated skill fails CLOSED (`invoke skill: <id> not found or deprecated`, a recorded step error). `compileSteps` EAGERLY lifts the skill's `outputSchema` so the seed-time `checkPortWiring` validates downstream `in:` ports against it. `recipe-rpcs.ts` `prefrontal.recipe.run` constructs the engram skill library (`createSkillLibrary`) and wires `onSkillOutcome` → `fork.skill.recordOutcome`. DEFERRED: a hard structured-input gate vs `inputSchema` is left to SS2's structured-call model — this path binds inputs as prompt TEXT (there is no structured input object to reject without false-failures); OUTPUT is always strictly validated.

### `fork.skill.search` is now semantic (was keyword-only)

`src/fork/skill-rpc.ts` resolves an in-process embed fn via the shared `resolveSkillEmbedFn` (`src/memory/engram/skill-embed.ts`) — the SAME path the consolidation cron uses (DRY) — so search batched-embeds `[query, ...skillTexts]` and cosine-ranks live; it falls back to the U6 keyword (Jaccard) path only when no provider is wired.

### `prefrontal.recipe.compose` — mechanical compose-from-library

`prefrontal.recipe.compose` (`extensions/tinkerclaw-prefrontal/recipe-rpcs.ts`; `PrefrontalKitComposeParamsSchema {sessionKey, query, k?, label?}` in `src/gateway/protocol/schema/prefrontal-kit.ts`) is MECHANICAL — deterministic, never runs a model (a `query` of several lines becomes one line of title and summary): `fork.skill.search` → emit one `invoke skill:` step per hit in rank order → `validateRecipeSpec` → `persistKitSpec` (`buildRecipeMd` stamps `authoredBy: "jarvis-on-the-fly"` so the authorship guard allows it; a curated kit is never clobbered) → `snapshotKit` with lineage. `recipe-author.ts` `RecipeStepSpec` gains `invokeSkill?` and `buildRecipeMd` emits the directive. Compose is the search-first sibling of `prefrontal.kit.author` (see "On-the-fly authoring" above).

### `fork.skill.put` — the deposit RPC (the genuine flywheel gap)

`fork.skill.put` (`src/fork/skill-rpc.ts`) finally exposes `lib.put`, so "deposit a reusable skill" is RPC-callable (compose + consolidation are the callers). The deposit gate: fail-CLOSED on a malformed skill (a non-empty `name` and ≥1 `steps` entry are required); reversible for free (the U6 never-delete archive; dedup/version-bump on a same name); a curated-overwrite guard refuses to auto-clobber a `lineage.composedFrom: "promotion"` seed unless `allowReplace: true`. `promote: true` applies `clearsPromotionBar(candidateRate, existingRates)` — a LIVE-MARGIN fitness bar (the candidate's MEASURED `successRate` must exceed `mean + 1 std-dev` of the library's CURRENT rate distribution; J16, never a frozen N; an empty library is permissive). The replay-before-promote check is the CALLER's pre-step, not part of the RPC.

### Compose-first trigger + lineage in the frontmatter

`extensions/tinkerclaw-prefrontal/index.ts` REORDERS the NO-MATCH flow: the `<recipe_gap>` directive now instructs `prefrontal.recipe.compose` FIRST (skill-search), THEN from-scratch `prefrontal.recipe.author`. A `<recipe_low_confidence>` advisory branch fires on a WEAK seeded match, gated on the LIVE MARGIN of the score distribution (the top score must clear the field's `mean + 1 std` — never `DEFAULT_THRESHOLD+3` / `second>=2`; J16). `recipe-snapshot.ts` `snapshotKit(..., lineage?)` + `injectLineageFrontmatter()` stamp `composedFrom`/`sourceQuery`/`composedSkills` into the snapshot FRONTMATTER (frontmatter keys, NOT a sidecar file).

### Live proof

VERIFIED 2026-06-04 / 24237e0cd22 end-to-end: `fork.skill.put` deposited 2 skills → `fork.skill.search` ranked them SEMANTICALLY (cosine 0.71 — the live embed provider, not keyword) → `prefrontal.recipe.compose` emitted `globalcaos/composed-…` whose `recipe.md` carried `invoke skill: dep-…` steps + `authoredBy: "jarvis-on-the-fly"`, and the `.recipe-archive` snapshot carried `lineage:` frontmatter. 68 SS3 tests green; tsgo type-clean; `pnpm build` EXIT 0; merged + restarted + live.

### U11 — external recipe acquisition (CC SKILL.md import + local search fallback + transitive deps)

Three ways the catalog grows beyond hand-authoring + on-the-fly authoring:

- **CC-skills bridge** (`cc-skills-bridge.ts`): imports a Claude-Code `SKILL.md` (frontmatter `name`/`description` + a documented procedure) as a recipe/1.0. `skillMdToRecipeSpec` infers an ordered step list from the body's `### N.` / `### Step N -` headings (none inside a code sample) and transpiles to a `RecipeSpec` (title: the first top heading that is no step, else the skill's name; summary: the description on one line), then runs it through the EXISTING `recipe-author.ts` guards (`validateRecipeSpec` + `buildRecipeMd`) — the phantom-step + slug-traversal guards apply for free (no validator fork). Bridged recipes are stamped `authoredBy: "tinker-bridge"` (low-trust / filterable) and land under `<sandbox>/bridged-skills/<slug>/`. The matcher scans everything installed there, downloads included (`collectInstalledTargetsSync`), so it is matchable next turn under the reference that runs it, `<owner>/<slug>` as the folder says (`bridged-skills/<slug>` for a skill). The `kitRef` of the import is kept as the skill's `source`: a different skill of the same name from another source is refused, a new version from the same source replaces the old one. An import from before this line existed counts as one from the same source, and gets the line. Untrusted-content safety: `assertNoSymlink` vets every path segment with `lstat` before any read (`resolveSandboxPath` blocks `../` but NOT symlinks). Triggered via `prefrontal.recipe.install { skillMd }`.
- **Local search fallback** (`recipe.search`): when Journey is unreachable the search degrades to the LOCAL catalog (own-kits + installed recipes) scored with the SAME fitness+rating signals as the turn-start seed (`source: "local"`, `fallbackReason` set) — same Risk-7 graceful-degradation posture as the marketplace, never hard-fails a search.
- **Transitive dependency resolver** (`recipe.install`): `fetchDeps` parses the fetched kit's frontmatter `composes: [...]` AND leading `uses: <ref>` step directives and fetches each, recursively, cycle-guarded by a `seen` set. A dependency the library already holds is not fetched. Only when every kit is fetched and judged are the files written, the root last: a refused dependency, or a file that would go through a link, leaves what is installed as it was. Each dep resolves with its OWN declared constraint (a trailing `@<constraint>`) or `latest` — **the root install's `p.ref` constraint is NEVER inherited by a transitive dep**. The risk-gate + sandbox checks apply uniformly to root and deps.

### U12 — the recipe marketplace (versioning / immutability / clamped rating tie-break)

`recipe-marketplace.ts` layers SEMANTICS on the existing `prefrontal.recipe.publish` plumbing (pure logic + one injectable `MarketplaceFetch` + a ~1h TTL cache; mirrors `semantic-matcher.ts`):

- **Versioning + immutability** (`recipe.publish`): an OWNER check (frontmatter `owner:` must equal the publishing identity), then `bumpVersion` per `level` (default `patch`; a missing/garbage version starts the chain at `1.0.0`), then — if a marketplace is wired and the bumped version is already published (`hasVersion`) — REFUSE: **versions are immutable; a bad recipe is yanked + re-bumped, never overwritten in place**.
- **Version resolution** (`recipe.get`/`recipe.install`): `resolveVersion(kitRef, constraint)` accepts `latest` | exact `1.2.3` | caret/tilde/`>=` ranges. `latest`/range skip `yanked` versions; an EXACT pin can still hit a yanked version (pinned consumers stay reproducible). Risk-7: on fetch failure it degrades to the (even stale) cache and NEVER throws — a marketplace outage degrades a match to local cache, never hard-fails a turn.
- **Discovery tie-break** — `getRatingBonusSync(slug)` reads the WARMED in-memory cache only (no fetch — `scoreRecipe` is sync) and returns the recipe's `ratingBonus(meta)` (rating 0–5 dominant + a log-scaled download nudge, clamped to `[0, MAX_RATING_BONUS=2]`). `makeRatingLookup` wraps it into the matcher's `rating` lookup. In `scoreRecipe` it is folded in LAST via `ratingScoreDelta` — re-clamped to a tiny **±0.2** band centered on the 1.0 midpoint, so popularity only breaks ties between otherwise equally-relevant recipes and can NEVER rescue a lexical mismatch or override empirical fitness. The threshold and the confidence are decided before it, on `relevanceOf`, so a low rating drops no match either.

**The composed precedence (the load-bearing ordering in `scoreRecipe`):** `base (lexical) → feedback (U1 empirical fitness, integer 0..3, floor-preserving) → rating (U12 popularity, ±0.2, tie-breaker only)`. The order is an invariant: `if (feedback)` MUST be applied before `if (rating)`. So a strong-fitness proven recipe dominates a merely-popular one, and a lexical mismatch is never rescued by popularity, nor by a good history: the fitness counts only for a recipe the prompt has a word for. Both lookups omitted ⇒ pure lexical scoring (historical behaviour, byte-identical).

```mermaid
flowchart LR
  subgraph select[selection — turn-start matcher, all SYNC]
    base[lexical base score] --> fb["+ fitnessFeedbackDelta<br/>(U1, 0..3, floor)"]
    fb --> rt["+ ratingScoreDelta<br/>(U12, ±0.2, tie-break)"]
  end
  rt --> run[prefrontal.recipe.run → runRecipe]
  run -->|onTag recipe:owner/slug| ep[episode events]
  run -->|onCheckpoint / artifact| ck[durable plan rows]
  ep --> cons[engram-consolidate cron]
  cons -->|updateRecipeFitness| arch[(recipe-archive<br/>never-delete)]
  cons -->|extractSkill| lib[(skill-library<br/>never-delete)]
  arch -->|makeFitnessLookup| fb
  cons -->|proposeMutations + isAutoPromotable| ap[recipe.applyProposal]
  ap -->|new variant| arch
```

## Prefrontal observability — the kit-state CLI

Kits coordinate; Prefrontal observes. The kit-state CLI publishes orchestration state to the Prefrontal panel (which renders it as the call tree visible in Tinker UI).

`~/src/tinkerclaw/scripts/openclaw-recipe-state.mjs`:

```bash
# announce or advance kit state (call on every Step transition)
node ~/src/tinkerclaw/scripts/openclaw-recipe-state.mjs --recipe revise-paper \
     --step 3 --total 6 --step-name "evidence check" --cap 3 \
     --in-flight '§3-oauth-check,§7-ev'

# push a trail event (dispatch, complete, note, transition, warn)
node ~/src/tinkerclaw/scripts/openclaw-recipe-state.mjs --trail dispatch \
     --label '§7-ev' --message 'sonnet, ~240s budget'

node ~/src/tinkerclaw/scripts/openclaw-recipe-state.mjs --trail complete \
     --label '§2-threat-ref' --message '6s · 340w delta'

node ~/src/tinkerclaw/scripts/openclaw-recipe-state.mjs --trail transition \
     --label 'Step 3 → Step 4' --message 'evidence clean; tightening prose'
```

Rule of thumb: every spawn gets a paired `--trail dispatch` BEFORE the spawn, and a paired `--trail complete` (or `--trail warn`) AFTER the child's result. Every kit-step change gets a `--recipe ... --step N` call.

### runRecipe emits recipe-state in-process (FORK 18e618d241) — the dead-panel fix

The CLI above is the OUT-OF-PROCESS path (Jarvis narrating a hand-driven kit). The IN-PROCESS path is `recipe-runner.ts` `runRecipe`, and until 18e618d241 it was **silent** — it never emitted `prefrontal-recipe-state`. That was the root cause of the dull RECIPES panel: the rich recipe header (render owned by `panels.md`) had no data source, so the panel always fell back to the synthetic 2-step plan of `prefrontal-tree.ts` `renderPlanSection` ("Thinking", then "Acting — waiting on context" or a `humanizeRootStatus` label, see `tinker-ui.md`).

Now `runRecipe` emits at THREE points: (1) kit start, (2) each parallel-group transition, and (3) through `uses:` composition (a sub-kit inherits the same sink, so the latest emit wins in the UI — the deepest active recipe is what shows).

Mechanism:

- `RecipeRunOptions.onRecipeState?: (state: RecipeStateUpdate) => void` is an optional sink. `RecipeStateUpdate` mirrors the `fork.prefrontal.setRecipe` param shape (`recipeId`, optional `step`/`totalSteps`/`stepName`/`parallelismCap`/`inFlightLabels`/`sessionKey`) so the caller forwards it verbatim.
- `recipe-rpcs.ts` (`prefrontal.recipe.run`) wires the sink to `callGateway('fork.prefrontal.setRecipe', {...})` — the same loopback `callGateway` pattern `surfaceKitOutcome` already used. That RPC broadcasts the `prefrontal-recipe-state` lifecycle event.
- **Best-effort, fire-and-forget:** recipe-runner wraps every emit so observability can NEVER throw into the dispatch loop. A failed broadcast loses a header update, not a kit step.

(The `fork.prefrontal.setRecipe` RPC + its param schema are owned by `probes.md`; the header RENDER is owned by `panels.md`.)

### emitTrail now carries a structured payload (FORK 18e618d241)

The in-extension `emitTrail` helper (`index.ts`, the `before_prompt_build` matching half — distinct from the CLI `--trail`) gained an optional 4th `payload` arg broadcast on the `prefrontal-trail-event` lifecycle event alongside the prose message. Payload fields: `recipeId`, `confidence` (`none`/`low`/`high`), `score`, `matches`, `catalogSize`, `composedFrom`, `semanticInvoked`, `recoveredBySemantic`, and (FORK 2026-08-28) `recipeTitle` + `recipePath` on `matched`/`merged` — taken off the matcher's index entry so the chat can draw a one-line 🍳 notice under the prompt that matched, linking the recipe's own `recipe.md`. The chat-chip RENDER is owned by `tinker-ui.md` §5.8N; this optic owns the producer fields. Added to the `matched` / `merged` / `searched` / `composed` emits so the UI can render confidence chips + composition sub-lines from `d.payload` instead of re-parsing prose. (Chip/sub-line styling owned by `tinker-ui.md`.)

### Autonomous-evolution trail events (FORK 18e618d241)

`recipe-rpcs.ts` `prefrontal.recipe.applyProposal` (the J5 self-rewrite loop — previously RPC-only, invisible) now emits `recipe-apply` / `recipe-reject` trail events via `fork.prefrontal.trailEvent`. That RPC was extended to forward the structured `payload` too (same shape as above), so a recipe rewriting itself shows up in the decision trail. (`fork.prefrontal.trailEvent` + its payload are owned by `probes.md`.)

### Per-subagent task surfaces as the tree-node summary

In the `prefrontal-tree` broadcast, each node's `summary` is the subagent's task text: `prefrontal-monitor.ts` `runToNode` sets `summary = stored?.summary ?? run.task.slice(0, 200)` — a stored live summary (`updateNodeProgress`) wins when present, otherwise the first 200 chars of the dispatched task. This is what makes each spawned subagent legible in the call tree without a separate trail line.

## Split of concerns

The split is structural and load-bearing:

| Channel                                           | Owns                                                                  | Should NOT contain      |
| ------------------------------------------------- | --------------------------------------------------------------------- | ----------------------- |
| **Prefrontal panel** (via kit-state CLI + trails) | orchestration mechanics: dispatches, kit steps, spawn/complete trails | substance               |
| **Chat text** (assistant message content)         | substance: what was found, what changed, what's stuck                 | orchestration mechanics |

These complement each other. Do not duplicate orchestration into chat; do not push substance into trails. If the user has to flip between panels to know where the agent is, the split was wrong.

## Subagent guidelines

- **Spawn only when the work parallelizes.** Small tasks stay inline.
- **Pick the model by task weight:** `claude-code/claude-haiku-4-5` for minimal tasks (lookups, format); `claude-code/claude-sonnet-4-6` for standard work; `claude-code/claude-opus-4-7` for genuinely hard reasoning.
- **Always pass a short `--label`.** Prefrontal tree readability depends on it.
- **Do NOT narrate dispatches in chat.** Use trails. Chat is for substance.

## Prefrontal infrastructure status

From bible / memory:

- Monitoring loop: 5s rebuild, stall detection at 180s threshold.
- UI: `tinker-ui/src/panels/prefrontal-tree.ts`.
- Guardian: Phase 3.5 in `scripts/cron-health-gate.sh` kills sessions stalled >5min and preserves recovery state in `/tmp/prefrontal/recovery.json`.
- HTTP API: gateway-internal, served by the Prefrontal plugin.

The infrastructure is COMPLETE (2026-04-01). Plan/kit RPCs added 2026-05-13 (Phases 1–7 of the plan-board implementation).

### The Overseer is manual only (2026-10-05)

The Overseer (`src/fork/overseer.ts`, `src/fork/overseer-runtime.ts`) re-checks a task after each turn with a separate judge and injects a `⟦OVERSEER⟧` prompt when work is left. From 2026-06-07 the prefrontal `before_prompt_build` hook armed it by itself on any prompt that looked multi-step (two list lines, "then", a seeded plan of 2+ steps). The owner switched that off on 2026-10-05: across Aug–Oct it made 250 deliveries and none was a useful directive (123 error envelopes, empty runs, "the task is complete" read as a nudge, its own report re-arming it), while each check cost a full-transcript subagent and a main-chat wake-up. Fractal rule 15 checks expected against delivered inside the same turn.

Still available on purpose: the `fork.overseer.activate` / `deactivate` / `status` RPCs and the `overseer` recipe. Armed sessions live in memory only, so a gateway restart clears them. If it is ever re-armed automatically, fix first: the done marker accepts only a bare word, its report re-arms it, a timed-out spawn still announces, and failed runs inject error envelopes as instructions.

## Kit parallelism

The `parallelism:` frontmatter block declares which step-groups can fan out:

```yaml
parallelism:
  groups:
    - [0, 1, 2]
    - [3]
    - [4, 5]
  notes: |
    Explore steps (0-2) are read-only and parallelizable; the design
    step (3) needs the prior reads. Write steps (4-5) can fan out per
    file/module.
```

Semantics: each inner array is a parallel group; groups execute sequentially. The
`prefrontal.kit.run` RPC consumes this block — for each group, it dispatches one
subagent per step via `scripts/openclaw-spawn-subagent.mjs` and waits for ALL of
them before advancing to the next group. The plan-row for each step is the per-step
write barrier (status:`in_progress` → status:`done`).

**A step ends with the last message of its subagent** (2026-12-22). The runner waits for the run
that its spawn named (`agent.wait`), reads the final text of that child (`chat.history`) and saves
it as the note of the row, at most the last 4000 characters. A child that failed, said nothing at
its end, or needed more than ten minutes fails the step. The reply of an earlier run, or of an
attempt that was given up, reaches no row. `prefrontal.plan.step` can still settle a row by hand; in a `loop:` that ends
the round, not the step.

**A step waits for room** (2026-12-23). The gateway lets `agents.defaults.subagents.maxChildrenPerAgent` subagents (5 by
default) run at once for one requester, all recipes together, and refuses the next start. The refused steps wait in one
line (`waits-for-room` in the trail), and so does every step that comes later. Only the first asks again, about every 15
seconds. A step fails when it has waited for ten minutes and nobody got room in that time.

**A subagent gets only the limits its step sets** (2026-12-22): `allow-tools:`, `max-tokens:` and `max-tool-calls:`
at the top of the step. On a step that another recipe does they hold for every subagent of that recipe: its own limits
can only be narrower, and a recipe that could use none of its tools is refused. They do not hold for the recipe that
stands in for the step (`onError: fallback`), which can do what the step could not do within them, nor for the worker
that puts its words into the form of the step. A number is written `8000`, `8,000`, `8k` or `{{parameter}}`; a recipe with any other value is
refused before its first step. The token limit counts all that the model reads and writes in the whole run, its
instructions too. A subagent that reaches a limit is cut off and its step fails. The embedded runner keeps the limits;
the tinker bridge does not know them. `model:` and `thinking:` at the same place choose the model and the effort, as a
word or as `{{parameter}}`; a parameter without a value leaves the choice to the gateway.

**Step indices are 0-based**, matching the `### N. Title` heading sequence
(heading "1." → index 0, "2." → index 1, etc.).

Absent `parallelism:` block, or one that does not hold every step exactly once → fully sequential
execution (one step per group). The runner reports a block it cannot use as a `schedule-ignored`
trail event.

### prefrontal.kit.run RPC

```
prefrontal.kit.run { kitRef, sessionKey, intent, parameters?, dryRun? }
→ { ok, planId, dryRunPlan?, results?, returnValue?, errorMessage? }
```

- `kitRef`: `"<owner>/<slug>"` e.g. `"globalcaos/code-review"`
- `sessionKey`: plan session key (used as the plan row identifier)
- `intent`: what the run is for: the label of the plan, and every worker reads it
- `parameters`: optional `Record<string, string>` for `{{key}}` substitution in step body text
- `dryRun: true`: returns the dispatch plan (groups + step tasks) without spawning anything; a secret value shows as `••••`

Live mode answers when the whole run has ended, with `results` (the note of every step) and the
`returnValue`: what the `return:` step gave that ran, or else the typed value of the last step. Watch
the TUI plan board for live step progress. A caller that gives up sooner (`openclaw gateway call`
waits 10 s unless `--timeout <ms>` says more) does not stop the run.

### Implementation files

| File                                                | Role                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extensions/tinkerclaw-prefrontal/recipe-runner.ts` | Core runner — loads kit, resolves groups, fans out via spawn helper, waits for each subagent's reply; emits `prefrontal-recipe-state` via the optional `onRecipeState` sink (start / group-transition / `uses:` composition)                                                                 |
| `extensions/tinkerclaw-prefrontal/recipe-rpcs.ts`   | `prefrontal.kit.run` RPC wired here, delegates to recipe-runner; wires `onRecipeState` → `fork.prefrontal.setRecipe`, and `prefrontal.recipe.applyProposal` → `recipe-apply`/`recipe-reject` via `fork.prefrontal.trailEvent`                                                                |
| `src/gateway/protocol/schema/prefrontal-kit.ts`     | `PrefrontalKitRunParamsSchema` added (kitRef, sessionKey, intent, parameters, dryRun)                                                                                                                                                                                                        |
| `scripts/openclaw-spawn-subagent.mjs`               | CLI helper invoked per-step for gateway subagent dispatch, with the task on its stdin (`--task -`), because one argument of a command line holds at most 128 KB; the runner looks for it from its own folder upwards, because the build moves the runner into a chunk at the root of `dist/` |

### Parallelism decision rules (heuristics)

- **Read-only / exploratory** (Read/Grep/Glob/WebFetch) → fan out freely
- **Analytical / synthesising** → single-step barrier
- **Write / mutating** (Edit/Write/destructive Bash) → serialize (shared file = collision risk)
- **Verify** (test/build) → barrier after the writes it verifies
- **Safety-ordered** (credential-rotation, deploy, incident contain) → fully serial regardless

### Anti-patterns

- Never fan steps that write the same output file (merge conflict)
- Never parallelize safety gates (revoke-before-verify, deploy-before-test)
- Never fan steps with strict data dependencies (reproduce→diagnose→fix→verify)
- Do not fan steps faster than ~30s expected duration (spawn overhead dominates)

Reference playbook: `docs/superpowers/specs/2026-05-13-kits-parallelism-playbook.md`
(in the jarvis-icu repo) for the per-kit recommendations and per-pattern speedup
estimates.

## ORCA — the external parallel multi-agent CODING orchestrator (FORK-adjacent, 2026-06-05)

The kit-parallelism above governs the fork's OWN subagent dispatch. **ORCA** is the
complementary tool for _writing code across many files at once_: a Claude-Code
Workflow (not a kit) that any session — Claude Code or this runtime via tinker-bridge —
should reach for **by default whenever a coding task touches 2+ independently-editable
files**, instead of editing them serially.

- **Design:** lease-based, three-phase. Phase A (NO lease, fully parallel) — every edit-unit
  reads + drafts its EXACT patch (~95% of wall-clock). Phase B (brief per-file lease, fast
  handoff) — acquire the file leases → apply the prepared patch → verify → release. Disjoint
  files run concurrently; shared files serialize; a staleness guard makes a Phase-B agent
  AUTO-RE-DERIVE a patch that no longer applies. "Clean merge" is a non-event. This is the
  right tool for `tinker-ui/src/app.ts`-class contention between parallel sessions.
- **Phase C — fast committing (on by default):** commits each applied unit as its OWN commit so
  nothing is left as an orphan pile. Commits are SERIALIZED (git's index/HEAD is one shared
  resource → concurrent commits would race) and stage ONLY that unit's files — NEVER `git add -A`,
  so a parallel session's WIP is never swept in. Enforces a commit-message ruleset (subject
  `<type>(<scope>): summary` ≤72; body = what+why from the unit task; quote task IDs; co-author
  trailer; no `--no-verify`/`--force`). `commit:false` to skip; `commitScope`/`coAuthor` to tune.
- **UI quiescence (2026-08-16) — why this optic cares:** the Tinker UI is served by a vite dev
  server that WATCHES its source, so every write to a watched file rebuilds and reloads whatever
  page the architect has open. Applying a patch hunk-by-hunk therefore perturbed the live UI once
  per HUNK, each intermediate state a half-applied file. ORCA now never edits a watched file in
  place: the finished content is assembled where the watcher cannot see it (the per-agent worktree,
  or `/tmp/orca-ui-stage-<unitId>` in `worktreePerAgent:false` mode), verified there, and every
  file of the unit is copied back in ONE burst — one transition, old coherent state → new. In the
  default worktree mode the Phase-C merge-back IS that single write, and it must not interleave a
  build with landing the commit. Content copy only — `mv`/rename/symlink swaps the inode and can
  make the watcher drop the file and stop reloading entirely. Watched roots come from `hmrPaths`
  (default the `tinker-ui` vite roots; `false` disables).
- **Surfaces:** Claude Code skill `orca` (the workflow `meta` IS the skill — no SKILL.md) and
  the runtime skill `~/.openclaw/workspace/skills/orca/SKILL.md`.
- **Invoke:** Workflow tool, `scriptPath:
jarvis-icu/docs/superpowers/parallel-implement.workflow.js`, `args:{repoRoot,
units:[{id,task,writes:[paths]}], wrapPath?, verifyHint?}`. Spec:
  `docs/superpowers/specs/2026-06-04-parallel-multi-agent-coding-design.md`.

## THALAMUS v4 scheduler and `model: "auto"` in `openclaw-orchestrate` (2026-10-01)

**What this is for.** How a fan-out gets a model per unit, and what is and is not wired. Mechanism and lines not to cross: `auth-routing.md` § THALAMUS v4. **Status:** `IMPLEMENTED` on `feat/thalamus-v4`, inert until the plugin runs in `enforce` with `enforce.orchestrateAuto`.

- **The plan graph** (`src/shared/thalamus-graph.ts`, pure): inputs from declared outputs, same-write edges from declared changes only, cycles and self-waits refused; critical path and slack; the ready set re-checks declared changes at the moment of starting; provider caps; shared-start groups; hedge only on a critical unit, once, for at most a fifth of the units.
- **The scheduler** (`extensions/tinkerclaw-thalamus/src/scheduler.ts`) prices each unit as a fresh point with `routeCall`, feeds slack back into the price, and runs one state machine under two drivers: `simulate` on a virtual clock (what shadow records and the preview returns) and `execute` on the real clock (enforce only). A provider at its cap is priced again without it.
- **The consumer.** `model: "auto"` asks a registered resolver; with none it behaves exactly like an omitted model. A unit asks as a `slave`, so the quota share answers: Astra or Opus for code, Sonnet or Astra for other work, never Fable (`auth-routing.md`, "What happens for a sub-agent"). `orchestrate.allowedLeafProviders` does not reach it. The billing guard behind it lets the flat seats through, `claude-code/*`, `openai-codex/*` and `codex/*` (`FLAT_SEAT_PREFIXES`); a model that is paid per token is refused, and any other becomes Sonnet. Since 2026-10-03 a unit with **no** model asks too (site `orchestrate-default`, under `enforce.ownModelChoices`), unless the caller set its own default leaf; so does a sub-agent spawned with no model (`auth-routing.md`, "Owned model choices").
- **`thalamus.plan.preview`** returns a plan from outside (input checked and clipped, a `planId` over 64 characters refused so two plans are never recorded over each other, no task text back) and can record it as a shadow plan (`record: true`). `openclaw-orchestrate --dry-run` does not exist: a script's units are not known before it runs.
- **Not built:** prefetch, pipeline and outline-then-fill; nothing calls the shadow scheduler live yet, so the UI's Plan group stays empty until something does.
- **Don't regress:** a shared-start sibling is priced at what the cache makes it cost (the first on a model writes the start, later ones read it); a hedge copy cancels the loser; a failed unit cancels the rest.

## Don't regress

- The `--trail` verbs are a small fixed set: `dispatch`, `complete`, `note`, `transition`, `warn`. Adding a new verb requires coordinating with the Prefrontal renderer.
- `runRecipe` MUST emit `prefrontal-recipe-state` (via `onRecipeState`) at kit start + every group transition + `uses:` recursion. A silent runner is exactly the bug 18e618d241 fixed: the RECIPES header loses its data source and the panel rots back to the synthetic 2-step plan. Keep every emit best-effort-wrapped — observability never throws into the dispatch loop.
- **`triggers:` ARE scored (FORK 2026-09-02).** The line that used to sit here — "the kit catalog's `triggers` are documentation only" — was the reason every recipe/1.0 coding playbook matched at `confidence:"low"`: the scanner read `tags:` and ignored `triggers:`. Both lists fold into the scored tags now. The matching stays lexical + fuzzy; do not over-engineer it, but do not regress the fold.
- **The library layout has ONE owner: `recipe-locate.ts`** (`collectRecipeTargets` / `findRecipeFile` / `locateRecipe` / `SCAN_MAX_DEPTH=3`, a leaf module with no runner/matcher imports). `locateRecipe` turns a reference into a file: `globalcaos/<slug>` (or a bare slug) is the overlay's recipe, then the shipped one, then an installed one; `<other owner>/<slug>` is the one installed under that owner, or a library file whose `owner:` names it, and never a shipped recipe that only has the same name. The matcher's scanner, `recipe-runner.loadRecipeText` and `prefrontal.recipe.read` MUST all resolve a slug through it. Three layouts are legal — `<slug>/recipe.md`, `<category>/<name>.md`, `<category>/<subdivision>/<name>.md` — and on 2026-09-02 each resolver honoured a different subset, so the matcher could select a recipe the runner then could not load (`feature` → `uses: parallel-build` in `coding/`). A resolver that re-implements the probe inline is the bug returning. `loadRecipeIndex`'s cache is keyed on every recipe FILE's `(path, mtime, size)`, never on a directory mtime — an in-place rewrite inside `coding/` does not move the root's mtime, and the live gateway served stale scores for exactly that reason.
- **The coding pipeline is a composed recipe (2026-09-02).** `coding/feature.md` v2 is `uses:` × 7 — `brainstorm-gate → implementation-plan → parallel-build → test-hardening → verification-gate → code-review → finish-branch` — then a code-free report. Each sub-recipe also runs standalone and exchanges the shared artifacts `{{plans_dir}}/YYYY-MM-DD-<feature>-{spec,plan}.md`, the edit-unit shape `{id, task, writes, reads, complexity, wave}` that ORCA consumes, and a `Ruling: <what> — <why> — <cost if wrong>` ledger. Questions are front-loaded into `brainstorm-gate`; after its approval gate every implementation choice is a logged ruling, and only four things stop a run (irreversible op, security-sensitive action, side effect outside the worktree, a plan where every path is a guess). Renaming a slug in that chain breaks `feature`; the CATALOG "Coding" row lists the set.
- The split between Prefrontal panel and chat text is the single most important orchestration invariant. If it breaks, both panels become useless noise.
- The `currentStep` invariant (at most one `in_progress` step per plan) is enforced by the plan-store. Never bypass it.
- Kit sandbox enforcement (`resolveSandboxPath`) must run on every file in every install — no exceptions, no trusted-path bypass.
- **U1+U12 score precedence (`scoreRecipe`) is `base → feedback → rating`** — the `feedback` (empirical fitness) delta MUST be applied before the `rating` (popularity) delta, and `fitnessFeedbackDelta` MUST preserve the lexical floor (`successRate <= 0.5 → +0`). Reordering or letting either signal demote a lexically-relevant recipe re-introduces the rich-get-richer / fitness-tyranny failure the clamps prevent. The verify block asserts the source order.
- **U1 attribution producer must stay wired.** `recipe-runner.onTag` stamping `recipe:<owner/slug>` (and `recipe.run` forwarding it) is the ONLY producer of the tag `recipe-fitness.attributeRecipe()` reads. Drop it and empirical fitness silently goes inert again (everything still runs, nothing is ever measured) — the exact dead-loop U1 closed. Keep it best-effort-wrapped.
- **U5 auto-resume requires explicit `resume:true`** (architect policy: no silent re-attach). A bare `recipe.run` always force-restarts at step 0, and resume only re-attaches a plan whose `kitRef` AND step-count match.
- **Never-delete is an invariant for BOTH stores.** `recipe-archive` and `skill-library` deprecate, never delete — it is what makes every recipe mutation reversible (the precondition for `isAutoPromotable`) and keeps obsolete skills auditable. A real delete breaks rollback.
- **U11 transitive deps resolve with their OWN constraint** — the root install's `p.ref` must never leak onto a `composes:`/`uses:` dependency, and the symlink guard (`assertNoSymlink`) must run on every imported SKILL.md path.
- **U12 published versions are immutable** — publish bumps + refuses an already-published version (`hasVersion`); yank + re-bump, never overwrite. Marketplace fetch failures degrade to cache, never throw into a turn (Risk 7).
- **SS3 `invoke skill:` must stay recognized by BOTH io-scanners** — `recipe-types.ts` `OTHER_DIRECTIVE_RE` AND `recipe-runner.ts` `leadingDirectives` parse the two-word form, so directive order is irrelevant. Teaching only one scanner reintroduces order-dependence (the exact bug SS3 fixed).
- **The `invoke skill:` output path always strictly validates** via the SS1 validate→budget-redispatch→persist path and **fails CLOSED on a missing/deprecated skill** — never a silent pass. `onSkillOutcome` must NOT fire on the resume-skip path (skipped durable steps never re-record fitness).
- **Compose + deposit must stamp `authoredBy: "jarvis-on-the-fly"`** and respect the curated/promotion-seed overwrite guard — never clobber a curated kit or a `lineage.composedFrom:"promotion"` seed without `allowReplace:true`.
- **`clearsPromotionBar` is a LIVE-MARGIN J16 bar** (`mean + 1 std` of the CURRENT `successRate` distribution), never a frozen N — and lineage lands in the snapshot FRONTMATTER, never a sidecar.
- **ORCA (parallel multi-agent CODING) is the default for any 2+ independent-file edit** — its lease-based Phase-A-parallel / Phase-B-per-file-serialized design is what keeps concurrent writes from clobbering (esp. `tinker-ui/src/app.ts` between parallel sessions). Don't regress to serial hand-edits when files are disjoint. The canonical workflow `meta.name` is `orca`; the file keeps the `parallel-implement` name. Surfaces as Claude Code skill `orca` + runtime skill `~/.openclaw/workspace/skills/orca/`.
- **ORCA Phase-A `DOC_REQUIREMENT` + `MECHANISM_REQUIREMENT` (2026-09-01).** Every draft prompt carries both. (1) New design principles, features, and requirements are annotated in the owning bible optic in the SAME change; old entries the change makes wrong are updated in the same run — a duty, not an "also consider". Callers composing a run include the bible unit up front when they already know the change is one of those. (2) Code buys consistency, prompt buys plasticity; prefer code whenever possible, keep prompt when plasticity is the point or there is no structural producer. A unit must choose and say which. Don't regress either constant out of `draftPrompt` — a declared-but-uninjected rule is a rule the Phase-A model never sees (design-principles #21/#22/#23).
- **`prefrontal.recipe.read` is the single parsed-recipe source for the UI (BROCA visibility).** It returns a `BrocaRecipe` (steps with `skillId`/`ins`/`out`/`when`/`returns`/`prose`) via `recipe-parse.ts` `parseRecipeMd` — the SAME parser the runner uses, so the recipe page + composition panel render what actually executes. Keep `parseRecipeMd` single-source (do NOT fork a second client-side parser). The `prefrontal-recipe-state` event carries optional `turnId` (stable per prompt) + per-step `skillId` so the UI can scope composition to the current turn and color the exact skill — both OPTIONAL/back-compat; old clients ignore them. `TreeNode.skill` is wired end-to-end but stays `undefined` until the subagent-spawn lifecycle event carries `skill` (a gateway/`src/agents` follow-up); until then the UI joins recipe-state `{inFlightLabels, skillId}` to a node by label. See `tinker-ui.md` §5.75. (Server half landed test-only on develop; goes live at the next safe build — develop is currently build-gated.)
- **A tab-less spawn must NEVER default its `requesterSessionKey` to `agent:main:main`.** That key is the live human webchat tab, not a headless lane. The only legal default is the headless sink `agent:<agentId>:orchestrator`, single-owned by `src/agents/headless-requester-session-key.ts` and substituted at the RPC boundary. Re-hardcoding the Main literal in a spawn CLI — or restoring `subagent-spawn.ts`'s bare-`alias` fallback — re-creates the announce-starvation defect (64 injections in one 6-day session). The verify block pins both CLIs and the substitution.

## External knowledge imports — the vendor layer (FORK 2026-06-12, decision in bible §5.83a)

First real U11 instance: `coreyhaines31/marketingskills` (MIT). Structural facts:

- **Vendor home:** `~/.openclaw/workspace/vendor/<repo>/` — a plain git clone, NEVER added to the workspace git index (nested repo), updated by `git pull`. Vendored files are read-only: patch via a wrapper skill or an upstream PR, never in place.
- **Activation = ONE router skill per vendor repo (AMENDED 2026-06-13, total-recall eviction; supersedes the day-one symlink-six).** The vendor's whole catalog is fronted by a single umbrella skill (`~/.openclaw/workspace/skills/marketing/SKILL.md`): ~130-token always-loaded description carrying the umbrella trigger phrases; on-demand body = read `.agents/product-marketing.md` first + a route table task→`vendor/.../skills/<x>/SKILL.md` (all 44). Standing cost is flat regardless of vendor catalog size — no growth cap. Don't regress to per-skill symlinks unless a specific framework proves it needs its own daily trigger; if one does, re-symlinking is one `ln -s` (loader follows symlinks — pp-\* precedent; both the add AND the eviction were verified live 2026-06-12/13 with NO gateway restart).
- **Recipes never needed this treatment — the matcher IS total recall.** `recipe-matcher.ts` runs code-side at `before_prompt_build` over the on-disk catalog and injects ONLY the matched recipe's plan (`<active_recipe>`) or a small gap/low-confidence note; the catalog itself never enters the prompt (`catalogSize` is just a number in the gap note). Recipe storage is uncapped by design.
- **`marketing` recipe category:** in `CANONICAL_CATEGORIES` (`recipe-author.ts`, gates the author RPC only — `recipe-parse.ts` passes any category string through). 8 recipes carry it (7 recategorized + `marketing-page-audit`). Catalog color: coral.
- **Shared context contract:** `~/.openclaw/workspace/.agents/product-marketing.md` (upstream's own convention, adopted verbatim so vendored skills find it unmodified; symlinked into jarvis-workspace). Every marketing skill/recipe reads it FIRST and asks only what it doesn't cover. It owns the hard rules (PII boundary, no fabricated metrics, draft-only outbound) so no imported framework can override them.
- **Authoring standards adopted upstream-style for OUR ClawHub skills:** per-skill `evals/evals.json` (prompt + assertions, LLM-judge runnable) and trigger descriptions written as user-phrase lists ("when the user says '…'"), not capability prose.
