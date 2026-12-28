# Tinker Diag

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — a self-improving OpenClaw fork that's been running 24/7 for months.

Your agent freezes for two seconds, then carries on as if nothing happened.

Was it the model? A plugin you added last week? The garbage collector? A log line can tell you that it happened and for how long. It seldom tells you whose code it was.

Tinker Diag asks the process itself. Thirty seconds after you call it you have a list: which plugin, which function, which line, and the share of the busy time each one took. Ask where the memory goes and it samples what stays alive, without the full heap dump that can take a big gateway down. In between, it keeps the time of every freeze and counts which code is sitting on your file watchers.

There is no debug port to open, no flag to add and no second program. Turn it on for an investigation, find the guilty one, turn it off again.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — real-time token tracking, self-improving crons, persistent cognitive memory. This is one piece of that stack; the repo has dozens more.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## Install

```sh
openclaw plugins install clawhub:@globalcaos/tinker-diag
```

It is off by default. Set `plugins.entries.tinkerclaw-diag.enabled` to `true` and, when you use an
allowlist, add `tinkerclaw-diag` to `plugins.allow`. Plugin changes need a gateway restart. Set
`enabled` back to `false` and restart to remove every trace of it from the process.

## Ask it

```sh
openclaw gateway call diag.eventLoop
openclaw gateway call diag.stalls
openclaw gateway call diag.cpuProfile --params '{"seconds": 30}' --timeout 60000
openclaw gateway call diag.heap
openclaw gateway call diag.heapSample --params '{"seconds": 30}' --timeout 60000
openclaw gateway call diag.caches
```

Give a profile call a `--timeout` (milliseconds) longer than its `seconds`. In the TinkerClaw
repository `node scripts/gateway-diag.mjs eventloop|cpu|heap|heap-sample|caches|stalls` prints the
same answers as tables.

Only request `diag.heapSample` during a maintenance window. Stopping a sample can force a
full garbage collection on the gateway thread. One stop on the Pi lasted 18.3 s. The gateway
heartbeat continues to report memory use and pressure without starting this profiler.

## What it touches

- It reads numbers about the gateway's own process. It sends nothing anywhere and opens no port.
- `diag.cpuProfile` and `diag.heapSample` write one file each into `/tmp/openclaw-diag`, readable by
  the gateway's user only, and keep the newest five of each kind. They contain function names, file
  paths and line numbers of the running code, not your messages. If that folder is a link or belongs
  to another user, the call is refused. Both need the `operator.admin` scope; the rest is
  `operator.read`.
- On Linux the stall watchdog checks a shared tick once a second in a worker. After two missed
  checks it samples the main thread through procfs. At most five `[diag] main-thread wait` lines
  per pause record the sample time, thread state, wait channel, syscall number, CPU and run queue
  time, faults, I/O, cgroup throttling and host swap counters where available. Compare counters
  within the same PID and tick. The time inside each line is when the worker observed the wait.
- While it is on it wraps Node's `fs.watch` to count live file watchers by the code that opened
  them. Recent OpenClaw versions warn about this when they install the plugin (`host-patch`).
  `watchAccounting: false` leaves `fs.watch` alone.

## Stock OpenClaw and TinkerClaw

Everything above works on both. Two answers are richer on TinkerClaw, because its core publishes
what this plugin reads:

- **Who held a stall.** TinkerClaw marks every gateway call and plugin hook, so a stall line can say
  `rpc chat.history` or `hook agent_end:some-plugin`. On stock OpenClaw the line gives the length of
  the stall and how much of it was garbage collection, and you take a CPU profile for the name.
  Recent stock versions (2026.12.1 does) also log their own `main-thread stall` lines; set
  `stallThresholdMs` to 0 if you do not want both.
- **The cache table.** `diag.caches` lists each long-lived cache with its bytes and limit on
  TinkerClaw. On stock OpenClaw `caches` is empty and the file-watcher part still answers.

## Methods

| Method            | Params                                                                                                   | Scope            | Answer                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `diag.eventLoop`  | `{reset?: boolean}`                                                                                      | `operator.read`  | Event-loop delay since the last reset: `window_s, samples, mean_ms, p50_ms, p90_ms, p99_ms, max_ms, utilization, excluded_s`                                                                                                                                                                                                                        |
| `diag.cpuProfile` | `{seconds?: 1..120 = 30, top?: 1..500 = 40}`                                                             | `operator.admin` | `file, duration_s, samples, idle_pct, gc_pct, program_pct, top_functions, by_file, by_package`                                                                                                                                                                                                                                                      |
| `diag.heap`       | `{}`                                                                                                     | `operator.read`  | `v8` heap and heap-space statistics, `process.memoryUsage()`, `process.resourceUsage()`, live handles by type                                                                                                                                                                                                                                       |
| `diag.heapSample` | `{seconds?: 1..300 = 30, intervalBytes?: 1024.. = 32768, includeCollected?: boolean, top?: 1..500 = 30}` | `operator.admin` | `file, seconds, sampled_mb, top_functions, top_files` from V8's sampling heap profiler                                                                                                                                                                                                                                                              |
| `diag.stalls`     | `{}`                                                                                                     | `operator.read`  | `threshold_ms` and the last 50 stalls the watchdog logged: `at, stallMs, culprit, culpritMs, inFlight`                                                                                                                                                                                                                                              |
| `diag.caches`     | `{}`                                                                                                     | `operator.read`  | `caches` (one row per registered long-lived cache: `name, entries, bytes, bytesBasis, limitBytes, limitEntries, hits, misses, evictions`), `total_bytes`, `memory`, `fs_watchers` (`live`, `fs_event_handles`, `opened`, `closed`, `by_owner`: live `fs.watch` handles by the first caller outside node_modules; off with `watchAccounting: false`) |

- **Event loop.** A `monitorEventLoopDelay` histogram (10 ms timer) starts with the gateway. The
  histogram records the time between timer ticks, so the plugin subtracts the 10 ms resolution:
  the numbers are the extra wait a callback sees. `utilization` is the busy share of the same window.
  A running CPU profile makes Node's utilization read far too busy (its sampling signals distort
  libuv's idle accounting), so profiling time is left out of `utilization`; `excluded_s` says how
  much; with less than 1 s left to measure, `utilization` is null. A reset also drops the timer interval in progress, so a stall that spans the reset counts
  in neither window.
- **CPU profile.** An in-process `node:inspector` Session runs the `Profiler` domain at a 1 ms
  sampling interval. The wait is a timer, so the gateway keeps serving while it records. One profile
  at a time; a second call is refused with `UNAVAILABLE` ("a CPU profile is already running").
  The raw profile goes to `/tmp/openclaw-diag/cpu-<timestamp>.cpuprofile` (only the newest 5 are
  kept) and opens in Chrome DevTools or speedscope.
- **Groups.** `by_package` maps each script to `extensions/<id>`, `node_modules/<pkg>` (scoped
  names whole), `node:<module>`, `src/<top folder>` (running from source), `dist/<chunk>` (the built
  gateway, an npm install included: hashed chunk name without the hash), `(native)` (V8 builtins, no
  url) or `(other)`.
  Idle, GC and "(program)" time are reported as percentages and left out of the tables.
- **Heap.** Numbers only. No heap snapshot: on a gateway holding several GB it could stop the process.
- **Heap sample.** `HeapProfiler.startSampling` through the same in-process Session: about one
  allocation per `intervalBytes` is recorded with its stack, and dropped when its object is
  collected. After the window the profile shows what was allocated in it and is still alive, which
  is what grows; `includeCollected: true` keeps collected objects too and shows allocation volume.
  Starting it does not walk the heap (a snapshot does). The file goes to
  `/tmp/openclaw-diag/heap-<timestamp>.heapprofile` (newest 5 kept; Chrome DevTools, Memory tab, Load).
- **Stall watchdog** (always on while the plugin is). A 100 ms unref'd timer notices how late it
  ran; a lateness of at least `stallThresholdMs` (plugin config, default 500, `0` turns it off) is a
  stall that just ended, and it logs one warning line. The TinkerClaw core marks every RPC and every
  plugin hook handler at its dispatch point (`src/infra/main-thread-scope.ts`): the synchronous part
  is timed and kept when it took 50 ms or more, and each counts as in flight until it settles. The
  line names the longest such part that overlaps the stall (`rpc <method>` or
  `hook <hook>:<plugin>`), or says none did (a timer, an I/O callback, a continuation after an
  `await`, or GC) and lists what was in flight. It sees no stack: that needs the CPU profiler, which
  costs too much to leave on.

## Settings

| Key                | Default | Meaning                                                                 |
| ------------------ | ------- | ----------------------------------------------------------------------- |
| `stallThresholdMs` | 500     | Log a line for each stall at least this long. 0 turns the watchdog off. |
| `watchAccounting`  | true    | Count live `fs.watch` handles by the code that opened them.             |
