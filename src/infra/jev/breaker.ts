/**
 * Circuit breaker for the Jev call path (design doc §1 C6). After N consecutive failures it opens; after
 * `resetMs` it lets exactly ONE probe through (half-open) and closes on that probe's success.
 *
 * What counts (2026-12-21): the breaker is there for a Jev that is down. Calls in flight together that fail together are
 * ONE failure, so a caller passes when its call started; a call our own process spoiled (a blocked event loop) says
 * nothing about Jev and goes to `release`. Before, one gateway freeze over three calls paused Jev for 30 s.
 */

export type BreakerState = "closed" | "open" | "half-open";

export class CircuitBreaker {
  private readonly failuresToOpen: number;
  private readonly resetMs: number;
  private readonly now: () => number;
  private consecutive = 0;
  private openedAt: number | null = null;
  private probing = false;
  private lastFailureAt: number | null = null;

  constructor(o: { failures?: number; resetMs?: number; now?: () => number } = {}) {
    this.failuresToOpen = o.failures ?? 3;
    this.resetMs = o.resetMs ?? 30_000;
    this.now = o.now ?? Date.now;
  }

  get state(): BreakerState {
    if (this.openedAt === null) return "closed";
    return this.now() - this.openedAt >= this.resetMs ? "half-open" : "open";
  }

  /** When an open breaker lets a probe through (ms), or null while closed. Pure: unlike `isOpen` it changes nothing. */
  get retryAt(): number | null {
    return this.openedAt === null ? null : this.openedAt + this.resetMs;
  }

  /** True when the caller must NOT call. In half-open the first caller gets the probe (false), the rest see true. */
  isOpen(): boolean {
    const st = this.state;
    if (st === "closed") return false;
    if (st === "open") return true;
    if (this.probing) return true;
    this.probing = true;
    return false;
  }

  recordSuccess(): void {
    this.consecutive = 0;
    this.openedAt = null;
    this.probing = false;
    this.lastFailureAt = null;
  }

  /** The call told nothing about Jev (answered from the cache, or spoiled by our own freeze): a held probe is free again. */
  release(): void {
    this.probing = false;
  }

  /** `startedAt`: when the failed call began. One that began before the last counted failure is the same incident. */
  recordFailure(startedAt?: number): void {
    if (startedAt !== undefined && this.lastFailureAt !== null && startedAt < this.lastFailureAt) {
      return;
    }
    this.lastFailureAt = this.now();
    if (this.openedAt !== null) {
      // A failed probe restarts the wait.
      this.openedAt = this.now();
      this.probing = false;
      return;
    }
    this.consecutive += 1;
    if (this.consecutive >= this.failuresToOpen) {
      this.openedAt = this.now();
      this.probing = false;
    }
  }
}
