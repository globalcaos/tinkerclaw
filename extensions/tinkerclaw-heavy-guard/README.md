# tinkerclaw-heavy-guard

A `before_tool_call` guard for shell tools. On a small gateway machine, a model's exec call that starts heavy work
(a test suite or build, a video encode, a render, a container build or run, LaTeX, Blender or Unreal) is refused, and
the refusal names the exact command that runs it on a bigger machine. The model reads the refusal as the tool result,
so the next call goes the right way and the transcript shows where the work ran.

Off by default. Enable it with `plugins.entries.tinkerclaw-heavy-guard.enabled: true` (and the id in `plugins.allow`).

## Config

| Key          | Default                                         | Meaning                                                              |
| ------------ | ----------------------------------------------- | -------------------------------------------------------------------- |
| `rulesPath`  | `~/.openclaw/heavy-rules.json`                  | The rules (below). No file: every command runs.                      |
| `statePath`  | `$XDG_RUNTIME_DIR/pi-gov/state.json`            | The host registry. No file: nothing is refused.                      |
| `offFile`    | `~/.openclaw/heavy-guard.off`                   | While it exists, every command runs. `OPENCLAW_HEAVY_GUARD=off` too. |
| `logPath`    | `~/.openclaw/logs/heavy-guard.log`              | One line per refusal (also in the gateway log).                      |
| `tools`      | `exec bash shell local_shell exec_command`      | Tool names whose `command` is a shell line.                          |
| `defaultCwd` | none                                            | The folder an exec call without `workdir` runs in.                   |
| `wenlowHook` | `~/.openclaw/workspace/scripts/wenlow_guard.py` | Asked first for a node start naming `page.mjs` or `sealife` (below). |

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

## The Wenlow hook

A call whose folder or command names `page.mjs` or `sealife`, and whose command may start node (a `node` word, also
inside `bash -lc '…'`, or a variable word followed by a script, like `"$N" tests/sealife/a.mjs`), is first handed to
the Wenlow guard, the same script Claude Code runs as a PreToolUse hook: `python3 -I <wenlowHook>`, no shell, run from
the script's own folder, with `{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":…},"cwd":…}`
on stdin. A variable inside a path (`cat "$PWD/page.mjs"`), a read with no `node` word, and a call with `host=node`
(another machine) start no process and are answered at once, as before. The test is only a prefilter: a read that
contains the word `node` (`rg node page.mjs`) is still handed to the hook, which allows it.

- Exit 2 refuses the call with the script's stderr (its Desk1 route) and logs `wenlow-refused tool=… session=…`
  without the command. Exit 0 leaves the call to the heavy rules.
- At most two hooks run at once; up to six more candidates wait for a slot. One candidate gets 12 s for its wait and
  its check together, plus at most 1 s if a killed hook does not close, well inside the 25 s a codex relay client waits
  for the gateway.
- When the installed hook cannot answer (no slot, the 12 s used up, a signal, another exit code, a failed start, a
  command over 256 KB), the call does not run: it is refused with a short retry text that names `wenlow-run` and no
  command, logged as `wenlow-retry reason=busy|wait|timeout|signal|exit-N|error|too-long tool=… session=…`. An error
  the hook catches itself ends in its own exit 0, and the call then goes on to the heavy rules.
- The folder sent is absolute and is where exec runs the command: an explicit `workdir`, relative to `cwd`, else to
  `nativeCwd`, else to the gateway's own folder; with no `workdir`, `cwd`, then `nativeCwd`, then `defaultCwd`, then
  the gateway's folder. `defaultCwd` is never the base of an explicit `workdir`. `nativeCwd` is the session folder the
  native hook relay adds to a codex shell call that has no `cwd` of its own.
- The heavy rules get the same command and folder as before: `command` only, and `workdir`, else `cwd`, else
  `defaultCwd`, unresolved. They never read `nativeCwd` or `cmd`.
- The hook's environment holds only `HOME`, `PATH`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TC_WENLOW_GUARD`, and `PWD` set to
  the folder above (never the gateway's), so `node "$PWD/bed.mjs"` is read as the shell will run it and a `$VAR` in a
  command cannot expand a gateway secret into the route. A relative `wenlowHook` is resolved once against the
  gateway's folder. The hook's own off switches (`TC_WENLOW_GUARD=off`,
  `~/.openclaw/wenlow-guard.off`) still work; the heavy-guard off file and env turn off both checks. No hook file: it
  is never asked.
- The hook reads `command` or, failing that, codex's `cmd`, a string or an argv array.

## Tests

`src/guard.test.ts` (vitest).
