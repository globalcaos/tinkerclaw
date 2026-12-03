---
schema: recipe/1.0
id: deploy
title: Deploy
category: operations
summary: Build, deploy, and verify — pre-flight checks, build, deploy, verify, rollback plan
triggers: [deploy, release, ship, "push to prod", "go live"]
effort: standard
tools: [exec, read, grep]
children: []
---

## Goal

Deploy changes safely with verification at each stage and a clear rollback path.

## When to Use

- Deploying new features or fixes
- Releasing a new version
- Applying configuration changes to production

## Steps

### 1. Pre-flight

**Tools:** exec, read
**Done when:** All checks pass, rollback plan documented

Verify clean working tree. Run full test suite. Check that all fork patches are intact (run merge-guardian). Document the current state for rollback (`git log -1 --format=%H`). List what's changing and what it affects.

### 2. Build

**Tools:** exec
**Done when:** Clean build with no warnings

Clear caches (`rm -rf dist/.cache node_modules/.cache`). Run `pnpm install` (deps may have changed). Run `pnpm build`. Verify no TypeScript errors. Check bundle size for unexpected growth.

### 3. Deploy

**Tools:** exec
**Done when:** New version running

For gateway: use `openclaw-restart` (SIGUSR1) or `--full` for code changes. For Tinker UI: build completes, gateway restart picks up new cached index.html. For config changes: edit file, restart gateway.

### 4. Verify

**Tools:** exec
**Done when:** All services operational, no errors in logs

Check health endpoint (port 18792). Verify WebSocket (port 18789). Check Tinker UI loads (port 18790). Monitor logs for errors in first 2 minutes. Test the specific feature that was deployed.

### 5. Rollback Plan

**Done when:** Documented and ready if needed

If issues found:

- `git checkout <previous-hash> -- <affected-files>` for targeted rollback
- `git revert HEAD` for full rollback
- Rebuild and restart
- Verify rollback restores previous behavior

### Phone app and Tinker page (added 2026-11-29)

The steps above describe the gateway. Two other surfaces deploy differently:

- **Before any preparation:** write a charter (the order, the scope, the decisions, the next command) to a file beside the work, and set the plan on the board. Preparation that takes more than two minutes is itself a long job.
- **Tinker page:** the `tinker-rebuild` skill, `frontend` mode, with a `--reason`, as the last tool call of the turn (it reloads every open page). Live means the page the owner has open runs the new build.
- **Jarvis phone app:** compile and run the unit tests on a machine with memory to spare first, then the signed release build as a long job (`apps/android/scripts/jarvis-pi-publish.sh "<notes>"`). An install only goes through while the app is open on screen: exit 3 means published, not installed; then run `apps/android/scripts/update-when-on-screen.mjs <versionCode> 3` as a long job. Android refuses a lower version code, so a rollback is a new build of the reverted code, never the old file.
- **Code between machines** travels as a `git bundle`, fetched into a private clone. A `git push` of a new branch runs the pre-push gates over the whole history.

## Constraints

- Never deploy without running tests first
- Never deploy during active user sessions (check first)
- Always have a rollback plan before deploying
- Monitor logs for at least 2 minutes after deploy

## Safety Notes

- Gateway caches index.html -- UI changes need full restart
- pnpm build uses cache -- clear it for reliable builds
- OAuth tokens refresh on restart -- verify auth works after deploy

## Failures Overcome

- **Deploy without tests:** Agent deploys a "simple change" that breaks something unexpected. Pre-flight tests are mandatory.
- **No rollback path:** Deploy goes wrong, scramble to figure out previous state. Capturing the commit hash before deploy enables instant rollback.
- **Cache poisoning:** Build cache serves stale code, "deployed" change doesn't take effect. Cache clearing is now mandatory before build.
- **Prepared for 15 minutes, launched nothing (2026-11-29):** a deploy turn did its pre-flight in the foreground and was cut before any worker started. The plan existed only in the turn's reasoning, and the cut came from the turn's own command (a push of a new branch made the pre-push privacy scan hold the whole history in memory). The charter goes on disk first, durable units start in the first calls.
