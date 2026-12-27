/**
 * FORK 2026-12-22 (TINKER_UI_DESIGN_BIBLE/bug-log.md `pool-cap-not-held`) — the wait for a place in the worker pool.
 *
 * The pool runs at most `maxWorkers` `claude` processes. With every one of them busy, `getOrCreate` throws
 * WorkerPoolFullError and the run waits here. The wait is bounded, because the turn that holds the place may itself be
 * waiting for this run (a turn that started a sub-agent and waits for its answer).
 */
import { isCronSessionKey, isSubagentSessionKey } from "openclaw/plugin-sdk/routing";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "./defaults.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

const WAIT_MS = 60_000;
/**
 * FORK 2026-12-22 (bug id sub-agents-give-up-on-a-small-machine): the wait of a run that nobody looks at. The gateway's
 * own limits let more sub-agents go at once than a machine with 4 to 8 GB has places, and those that found none ended
 * after a minute.
 * Not longer than this: core takes a run for hung that says nothing for DEFAULT_REQUEST_TIMEOUT_MS.
 */
const UNWATCHED_WAIT_MS = DEFAULT_REQUEST_TIMEOUT_MS - 60_000;
const POLL_MS = 500;

/** How long a run of this session waits for a place. */
export function waitForPlaceMs(openclawSessionKey: string | undefined): number {
  return isSubagentSessionKey(openclawSessionKey) || isCronSessionKey(openclawSessionKey)
    ? UNWATCHED_WAIT_MS
    : WAIT_MS;
}

/** Every place of the pool is held by a busy worker. */
export class WorkerPoolFullError extends Error {
  /**
   * The error card of a run that gave up. The text alone would be filed as "Provider error … send "continue"", and
   * neither is true: Claude never saw the prompt.
   */
  readonly card: { code: string; fatal: boolean; headline: string; explanation: string };

  constructor(
    readonly cap: number,
    /** Who holds the places, for the log. */
    readonly holders: string[],
  ) {
    super(
      `All ${cap} Claude workers this gateway may run at once are busy with other turns or background tasks. ` +
        "This message was not sent to Claude. Send it again when one of them has finished, or stop one.",
    );
    this.name = "WorkerPoolFullError";
    this.card = {
      code: "lane_busy",
      fatal: true, // nothing sends it again
      headline: `All ${cap} Claude workers are busy`,
      explanation: this.message,
    };
  }
}

/**
 * The worker for a run: `pick` it now; while the pool is full, ask again until there is a place, the run is stopped, or
 * the time is over (then the pool's own error).
 *
 * With a place there, this returns the worker and not a promise, and the caller must not `await` it: until its prompt
 * is sent a new worker is neither alive nor busy, so a run that starts in the same tick would count its place as free.
 * After a wait the promise settles in the tick of the pick, with the same effect.
 */
export function acquireWorker<T>(
  pick: () => T,
  opts: { signal?: AbortSignal; waitMs?: number; pollMs?: number; who?: string } = {},
): T | Promise<T> {
  try {
    return pick();
  } catch (err) {
    if (!(err instanceof WorkerPoolFullError)) {
      throw err;
    }
    log.warn(
      `[worker-pool] all ${err.cap} places are busy; ${opts.who ?? "a run"} waits for one. Held by: ${err.holders.join(", ")}`,
    );
    return waitForPlace(pick, opts);
  }
}

function waitForPlace<T>(
  pick: () => T,
  opts: { signal?: AbortSignal; waitMs?: number; pollMs?: number; who?: string },
): Promise<T> {
  const { signal, waitMs = WAIT_MS, pollMs = POLL_MS, who = "a run" } = opts;
  const since = Date.now();
  return new Promise<T>((resolve, reject) => {
    const end = () => {
      clearInterval(timer);
      signal?.removeEventListener("abort", stop);
    };
    const stop = () => {
      end();
      reject(stoppedError(signal?.reason));
    };
    const timer = setInterval(() => {
      let worker: T;
      try {
        worker = pick();
      } catch (err) {
        if (!(err instanceof WorkerPoolFullError) || Date.now() - since >= waitMs) {
          end();
          reject(err as Error);
        }
        return;
      }
      end();
      log.info(`[worker-pool] ${who} got a place after ${Date.now() - since} ms`);
      resolve(worker);
    }, pollMs);
    if (signal?.aborted) {
      stop();
    } else {
      signal?.addEventListener("abort", stop, { once: true });
    }
  });
}

/** No child was killed, but the message has the shape of worker.ts onExit, so the card names the same cause. */
function stoppedError(reason: unknown): Error {
  const cause =
    reason instanceof Error
      ? `${reason.name}: ${reason.message}`
      : typeof reason === "string"
        ? reason
        : "";
  return new Error(
    `claude subprocess exited (code=143 signal=SIGTERM reason=[${cause.replace(/[\r\n\]]+/g, " ").slice(0, 200)}])`,
  );
}
