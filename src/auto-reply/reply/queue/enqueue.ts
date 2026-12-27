import { resolveGlobalDedupeCache } from "../../../infra/dedupe.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import { normalizeOptionalString } from "../../../shared/string-coerce.js";
import { applyQueueDropPolicy, shouldSkipQueueItem } from "../../../utils/queue-helpers.js";
import { kickFollowupDrainIfIdle, rememberFollowupDrainCallback } from "./drain.js";
import { getExistingFollowupQueue, getFollowupQueue, notifyFollowupItemsDropped } from "./state.js";
import {
  resolveFollowupRunPromptKeys,
  type FollowupRun,
  type QueueDedupeMode,
  type QueueSettings,
} from "./types.js";

/**
 * Keep queued message-id dedupe shared across bundled chunks so redeliveries
 * are rejected no matter which chunk receives the enqueue call.
 */
const RECENT_QUEUE_MESSAGE_IDS_KEY = Symbol.for("openclaw.recentQueueMessageIds");

const RECENT_QUEUE_MESSAGE_IDS = resolveGlobalDedupeCache(RECENT_QUEUE_MESSAGE_IDS_KEY, {
  ttlMs: 5 * 60 * 1000,
  maxSize: 10_000,
});

function followupRouteIdentityKey(run: FollowupRun): string {
  return channelRouteDedupeKey({
    channel: run.originatingChannel,
    to: run.originatingTo,
    accountId: run.originatingAccountId,
    threadId: run.originatingThreadId,
  });
}

function buildRecentMessageIdKey(run: FollowupRun, queueKey: string): string | undefined {
  const messageId = normalizeOptionalString(run.messageId);
  if (!messageId) {
    return undefined;
  }
  // Use JSON tuple serialization to avoid delimiter-collision edge cases when
  // channel/to/account values contain "|" characters.
  return JSON.stringify(["queue", queueKey, followupRouteIdentityKey(run), messageId]);
}

function isRunAlreadyQueued(
  run: FollowupRun,
  items: FollowupRun[],
  allowPromptFallback = false,
): boolean {
  const routeKey = followupRouteIdentityKey(run);
  const hasSameRouting = (item: FollowupRun) => followupRouteIdentityKey(item) === routeKey;

  const messageId = normalizeOptionalString(run.messageId);
  if (messageId) {
    return items.some(
      (item) => normalizeOptionalString(item.messageId) === messageId && hasSameRouting(item),
    );
  }
  if (!allowPromptFallback) {
    return false;
  }
  return items.some((item) => item.prompt === run.prompt && hasSameRouting(item));
}

/**
 * FORK 2026-12-24 (s17 review round 3): an item in the queue holds this run's own key (its message id among the
 * item's prompt keys), so that item's run ends the key. Chosen by key, not by routing or prompt text: chat.send marks
 * an `already-queued` prompt backlogged, and only an item that names the key will ever end it.
 */
function holdsRunKey(run: FollowupRun, items: FollowupRun[]): boolean {
  const key = normalizeOptionalString(run.messageId);
  return (
    key !== undefined && items.some((item) => resolveFollowupRunPromptKeys(item).includes(key))
  );
}

/**
 * FORK 2026-12-24 (s17 review round 2, §4): why an enqueue did not add the run. `already-queued`: an item in the
 * queue holds the run's key and will answer it. `recent-duplicate`: the same message id was enqueued in the
 * last five minutes and is not queued now (it already ran, or was dropped). `full`: the queue is full and its drop
 * policy is `new`, so the run was discarded.
 */
export type FollowupEnqueueRejection = "already-queued" | "recent-duplicate" | "full";

export type FollowupEnqueueResult = { ok: true } | { ok: false; reason: FollowupEnqueueRejection };

export function enqueueFollowupRun(
  key: string,
  run: FollowupRun,
  settings: QueueSettings,
  dedupeMode: QueueDedupeMode = "message-id",
  runFollowup?: (run: FollowupRun) => Promise<void>,
  restartIfIdle = true,
  /** FORK 2026-12-24 (s17): told why, when the run was not added. */
  onRejected?: (reason: FollowupEnqueueRejection) => void,
): boolean {
  const result = enqueueFollowupRunWithResult(
    key,
    run,
    settings,
    dedupeMode,
    runFollowup,
    restartIfIdle,
  );
  if (!result.ok) {
    onRejected?.(result.reason);
  }
  return result.ok;
}

/** enqueueFollowupRun, with the reason a run was not added (FollowupEnqueueRejection). */
export function enqueueFollowupRunWithResult(
  key: string,
  run: FollowupRun,
  settings: QueueSettings,
  dedupeMode: QueueDedupeMode = "message-id",
  runFollowup?: (run: FollowupRun) => Promise<void>,
  restartIfIdle = true,
): FollowupEnqueueResult {
  const queue = getFollowupQueue(key, settings);
  const recentMessageIdKey = dedupeMode !== "none" ? buildRecentMessageIdKey(run, key) : undefined;
  if (recentMessageIdKey && RECENT_QUEUE_MESSAGE_IDS.peek(recentMessageIdKey)) {
    return {
      ok: false,
      reason: holdsRunKey(run, queue.items) ? "already-queued" : "recent-duplicate",
    };
  }

  const dedupe =
    dedupeMode === "none"
      ? undefined
      : (item: FollowupRun, items: FollowupRun[]) =>
          isRunAlreadyQueued(item, items, dedupeMode === "prompt");

  // Deduplicate: skip if the same message is already queued.
  if (shouldSkipQueueItem({ item: run, items: queue.items, dedupe })) {
    return { ok: false, reason: "already-queued" };
  }

  queue.lastEnqueuedAt = Date.now();
  queue.lastRun = run.run;

  const before = queue.items.slice();
  const shouldEnqueue = applyQueueDropPolicy({
    queue,
    summarize: (item) => normalizeOptionalString(item.summaryLine) || item.prompt.trim(),
  });
  if (!shouldEnqueue) {
    return { ok: false, reason: "full" };
  }
  // The drop policy evicts in place. Whoever owns those prompts hears of it (state.ts onFollowupItemsDropped).
  notifyFollowupItemsDropped(
    key,
    before.filter((item) => !queue.items.includes(item)),
  );

  queue.items.push(run);
  if (recentMessageIdKey) {
    RECENT_QUEUE_MESSAGE_IDS.check(recentMessageIdKey);
  }
  if (runFollowup) {
    rememberFollowupDrainCallback(key, runFollowup);
  }
  // If drain finished and deleted the queue before this item arrived, a new queue
  // object was created (draining: false) but nobody scheduled a drain for it.
  // Use the cached callback to restart the drain now.
  if (restartIfIdle && !queue.draining) {
    kickFollowupDrainIfIdle(key);
  }
  return { ok: true };
}

export function getFollowupQueueDepth(key: string): number {
  const queue = getExistingFollowupQueue(key);
  if (!queue) {
    return 0;
  }
  return queue.items.length;
}

export function resetRecentQueuedMessageIdDedupe(): void {
  RECENT_QUEUE_MESSAGE_IDS.clear();
}
