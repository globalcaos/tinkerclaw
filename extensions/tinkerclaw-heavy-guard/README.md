# tinkerclaw-heavy-guard

A `before_tool_call` guard for shell tools. On a small gateway machine, a model's exec call that starts heavy work
(a test suite or build, a video encode, a render, a container build or run, LaTeX, Blender or Unreal) is refused, and
the refusal names the exact command that runs it on a bigger machine. The model reads the refusal as the tool result,
so the next call goes the right way and the transcript shows where the work ran.

Off by default. Enable it with `plugins.entries.tinkerclaw-heavy-guard.enabled: true` (and the id in `plugins.allow`).

## Config

| Key          | Default                                    | Meaning                                                              |
| ------------ | ------------------------------------------ | -------------------------------------------------------------------- |
| `rulesPath`  | `~/.openclaw/heavy-rules.json`             | The rules (below). No file: every command runs.                      |
| `statePath`  | `$XDG_RUNTIME_DIR/pi-gov/state.json`       | The host registry. No file: nothing is refused.                      |
| `offFile`    | `~/.openclaw/heavy-guard.off`              | While it exists, every command runs. `OPENCLAW_HEAVY_GUARD=off` too. |
| `logPath`    | `~/.openclaw/logs/heavy-guard.log`         | One line per refusal (also in the gateway log).                      |
| `tools`      | `exec bash shell local_shell exec_command` | Tool names whose `command` is a shell line.                          |
| `defaultCwd` | none                                       | The folder an exec call without `workdir` runs in.                   |

## Rules

`heavy-rules.sample.json` is a working sample. A rule's `match` and `unless` are regexes (the subset JavaScript and
Python share) tested against one simple command written `<program> <args...>`: the program is the basename after
wrappers (`env`, `nice`, `timeout`, `sudo`, `nohup`, ...) are dropped, `bash x.sh a` reads `x.sh a`, `bash -c '<s>'`
is read as its own commands, `cd X` moves the folder later commands run in, and redirections are dropped.
`exempt.programs` skips one simple command (already routed: `ssh`, `offload`, ...); `exempt.text` anywhere in the
command skips it all (the `# pi-only` escape); `prefilter` must hit the raw text before anything else runs.
`routes[route].instead` is the replacement, with `{cwd}`, `{cmd}`, `{name}` and `{job_q}` (the whole `cd … && …`,
shell-quoted); `routes[route].hosts` are the registry hosts that must have room (2 free cores, enough memory, a probe
under 3 minutes old) before a command is refused. With none up, the command runs: the network being down never blocks
work.

The same rule language is read by a Python classifier on the owner's machine (its Claude Code PreToolUse hook and its
long-job placement use it), so one rules file governs every agent. Change both engines together.

## Tests

`src/guard.test.ts` (vitest).
