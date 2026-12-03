// A first-in, first-out queue of jobs that run after the caller has returned (Secret Keeper turn 04, decision 2).
//
// FOR: the trajectory recorder runs the secret-detector pass over every event. On a large event that pass costs up
//      to ~30 ms, which must not sit inside the call that records the event. The recorder does the cheap structural
//      part at once and queues the detector part and the write here.
// DERIVED: measured 2026-11-27 on 10,000 events (real size mix): the detector pass took p99 25.8 ms against 7.2 ms
//      without it. A time slice of 4 ms and one setImmediate per slice lets the event loop serve I/O between jobs.
// CHANGE: the bound and the slice are constants below; raise them only with a measurement of the loop delay.
//
// Order: one queue for the whole process, jobs run in the order they were queued. So the events of one recorder reach
// its writer in the order of their `seq`. Nothing is written by this module; a job holds whatever it needs.
// Back-pressure: when MAX_PENDING jobs wait, a call first runs the OLDEST waiting job (one job, not the whole queue),
// so memory stays bounded, no event is dropped, the order holds, and the caller pays one job, never a burst. A first
// version drained the whole queue here and cost one caller 280-615 ms in a 10,000-event burst (measured).

export const DEFERRED_MAX_PENDING = 512;
export const DEFERRED_SLICE_MS = 4;

type Job = () => void;

let queue: Array<Job | undefined> = [];
let head = 0;
let scheduled = false;
let slices = 0;

function runNext(): void {
  const job = queue[head];
  queue[head] = undefined;
  head += 1;
  if (head >= queue.length) {
    queue = [];
    head = 0;
  }
  try {
    job?.();
  } catch (err) {
    // A job owns its own failure marker; this line only keeps the queue alive.
    console.error("deferred trajectory job failed", err);
  }
}

function runSlice(): void {
  scheduled = false;
  slices += 1;
  const start = performance.now();
  while (head < queue.length) {
    runNext();
    if (performance.now() - start >= DEFERRED_SLICE_MS) {
      break;
    }
  }
  if (head < queue.length) {
    schedule();
  }
}

function schedule(): void {
  if (!scheduled) {
    scheduled = true;
    setImmediate(runSlice);
  }
}

export function pendingDeferredJobs(): number {
  return queue.length - head;
}

/** Number of time slices the queue has used since the process started (tests and measurements). */
export function deferredSlicesRun(): number {
  return slices;
}

/** Runs every waiting job now, in order. A recorder calls this before it flushes its writer. */
export function drainDeferredJobs(): void {
  while (head < queue.length) {
    runNext();
  }
}

export function enqueueDeferred(job: Job): void {
  if (pendingDeferredJobs() >= DEFERRED_MAX_PENDING) {
    runNext();
  }
  queue.push(job);
  schedule();
}
