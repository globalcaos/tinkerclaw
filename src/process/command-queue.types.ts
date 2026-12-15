export type CommandQueueEnqueueFn = <T>(
  task: () => Promise<T>,
  opts?: {
    warnAfterMs?: number;
    onWait?: (waitMs: number, queuedAhead: number) => void;
    /** LanePriority (command-queue.ts); Normal when absent. */
    priority?: number;
  },
) => Promise<T>;
