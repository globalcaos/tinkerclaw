import { Worker } from "node:worker_threads";

// A timer on the main thread only sees the wait after it ends. This Linux observer
// reads a shared tick once a second. Only a stuck tick causes procfs reads.
// Keep the worker self-contained in both the plugin bundle and the source loader.
const source = String.raw`
const { parentPort, workerData: { beat, intervalMs } } = require("node:worker_threads");
const { readFileSync } = require("node:fs");
const task = "/proc/self/task/" + process.pid + "/";
function read(file) {
  try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
}
function counter(text, key) {
  const match = text.match(new RegExp("^" + key + ":? +([0-9]+)", "m"));
  return match ? Number(match[1]) : undefined;
}
let last = Atomics.load(beat, 0);
let missed = 0;
setInterval(() => {
  const value = Atomics.load(beat, 0);
  if (value !== last) {
    last = value;
    missed = 0;
    return;
  }
  // Bounded even if the gateway cannot drain the message queue.
  if (![2, 5, 10, 15, 30].includes(++missed)) return;
  const at = new Date().toISOString();
  const stat = read(task + "stat");
  // comm (field 2) can contain spaces and parentheses. State is field 3, majflt field 12.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const wchan = read(task + "wchan");
  // Never send syscall arguments, addresses, paths, or text from a session.
  const call = read(task + "syscall").split(" ")[0];
  const sched = read(task + "schedstat").split(" ");
  const io = read(task + "io");
  const vm = read("/proc/vmstat");
  const group = read("/proc/self/cgroup").match(/^0::(\/[^\n]*)$/m)?.[1];
  const cpu = group ? read("/sys/fs/cgroup" + group + "/cpu.stat") : "";
  if (Atomics.load(beat, 0) !== value) return;
  parentPort.postMessage({
    at, pid: process.pid, tick: value, missed, state: fields[0] || "?",
    wchan: wchan || "?", syscall: /^-?\d+$/.test(call) ? Number(call) : undefined,
    majorFaults: fields[9], runNs: sched[0] || undefined, runQueueNs: sched[1],
    cgroupThrottledUs: counter(cpu, "throttled_usec"),
    readBytes: counter(io, "read_bytes"), writeBytes: counter(io, "write_bytes"),
    hostSwapInPages: counter(vm, "pswpin"), hostSwapOutPages: counter(vm, "pswpout")
  });
}, intervalMs);
`;

export function startStallProbe(log: (line: string) => void, intervalMs = 1000) {
  if (process.platform !== "linux") {
    return;
  }
  try {
    const beat = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(source, {
      eval: true,
      execArgv: [],
      workerData: { beat, intervalMs },
    });
    worker.on("message", (row) => log("[diag] main-thread wait " + JSON.stringify(row)));
    worker.on("error", (err) => log("[diag] wait observer failed: " + String(err)));
    worker.unref();
    return {
      tick: () => Atomics.add(beat, 0, 1),
      stop: () => {
        worker.removeAllListeners("message");
        void worker
          .terminate()
          .catch((err) => log("[diag] wait observer stop failed: " + String(err)));
      },
    };
  } catch (err) {
    // Diagnostic startup cannot prevent the gateway from starting.
    log("[diag] wait observer unavailable: " + String(err));
    return;
  }
}
