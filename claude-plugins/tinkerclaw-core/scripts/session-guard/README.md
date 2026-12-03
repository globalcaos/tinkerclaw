# Session guards

Claude Code hooks for a machine where several sessions work in the same git trees at once: terminal
sessions and the TinkerClaw chat workers. They share the files and the git index, and none of them
can see what the others are doing. Each guard below exists because a session lost or swept someone
else's work at least twice, and a written note after the first time did not stop the second.

`hooks/hooks.json` registers them. They need `bash`, `python3` and `git`.

| Hook                              | Event                  | What it does                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guard-blanket-stage.sh`          | PreToolUse Bash        | Refuses `git add -A/./--all/-u`, `git commit -a`, `git checkout -- .`, `git restore .`, `git reset --hard` and `git clean -f` when the tree holds dirty files this session did not edit. `git add -- <paths>` always passes.                                                                                                                                               |
| `record-file-ownership.py`        | PostToolUse Edit/Write | Appends one row per edit to `<state dir>/data/session-file-ownership.jsonl`, so "whose file is this?" is a lookup. Never blocks.                                                                                                                                                                                                                                           |
| `guard-stash-pop.sh`              | PreToolUse Bash        | Refuses `git stash pop/apply` unless the same command checks `refs/stash` with `rev-parse`. All worktrees share one stash stack, so `stash@{0}` may be another session's.                                                                                                                                                                                                  |
| `guard-update-ref-checked-out.sh` | PreToolUse Bash        | Refuses `git update-ref` on a branch some worktree has checked out. The branch moves, the checkout's files do not, and git shows a staged revert.                                                                                                                                                                                                                          |
| `guard-pkill-self-match.sh`       | PreToolUse Bash        | Refuses `pkill -f` / `pgrep -f` with an unbracketed pattern: the Bash tool's own shell carries the pattern in its argv and kills or counts itself.                                                                                                                                                                                                                         |
| `guard-no-ai-signature.sh`        | PreToolUse Bash        | Refuses a commit, tag, merge or PR whose text carries a Co-Authored-By Claude line, the Anthropic noreply address or a "Generated with Claude Code" footer.                                                                                                                                                                                                                |
| `guard-tc-rpc-unset.sh`           | PreToolUse Bash        | Refuses a plan call through `node "$TC_RPC"` when the bridge left `TC_RPC` unset (it sends nothing and can hang).                                                                                                                                                                                                                                                          |
| `guard-local-builds.sh`           | PreToolUse Bash        | Only on the minion hub's machine (marker `~/.config/minion-hub/route-builds-to-minions`): refuses a heavy local build or test run (`run-vitest`, `vitest`, `pnpm build`, `pnpm test`, `tsc -b`, `vite build`, `tsdown`) and prints the `minion test` line. Passes when the hub is silent, when no other machine is online, through `minion`, and with `MINION_LOCAL_OK=1`. |
| `orca-nudge.sh`                   | PreToolUse Edit/Write  | Once per session, after edits to two different files, reminds the model that independent multi-file work goes through ORCA. Never blocks.                                                                                                                                                                                                                                  |
| `guard-no-empty-signoff.py`       | Stop                   | Sends back a turn whose whole final text is "No response requested."                                                                                                                                                                                                                                                                                                       |

The state dir is `$OPENCLAW_STATE_DIR`, else `~/.openclaw`, the same rule as `hook-common.mjs`.

## Whose file is this?

```sh
claude-plugins/tinkerclaw-core/scripts/session-guard/whose-file.sh            # sort every dirty file: MINE / ANOTHER SESSION'S / NO RECORD
claude-plugins/tinkerclaw-core/scripts/session-guard/whose-file.sh <path>...  # one answer per path
```

A hook learns its session from the `session_id` field of its payload. A command run inside a
session reads `$CLAUDE_CODE_SESSION_ID`. `ownership.py` holds the one rule all callers use.

## Matching commands, not text

The Bash guards judge what the shell will run. A quoted string or a heredoc body that only mentions
a command is data, so a commit message or a note about `git add -A` passes. The exception: a heredoc
that a shell reads (`bash <<'EOF'`) does run. The blanket-stage guard also follows the command's
`cd` chain to find the repo it acts on.

## Limits

- An edit made outside a hooked session (an editor, `sed -i`) has no owner in the ledger. The guard
  treats it as someone else's and still blocks; it cannot say whose it is.
- Deletes are not recorded. Only Edit, Write and MultiEdit fire the recorder.
- Nothing here serialises two sessions editing one file. Claude Code's "modified since read" check
  covers that.

## Tests

`__tests__/*.sh`, each runnable on its own; `src/moral-code/session-guards.test.ts` runs them all
under vitest. They work in a throwaway repo and a throwaway `$HOME`, never the real ledger.
