import { channelRouteCompactKey } from "../../../plugin-sdk/channel-route.js";
import { isAgentWakeKey } from "../../../process/lane-priority.js";
import { defaultRuntime } from "../../../runtime.js";
import { resolveGlobalMap } from "../../../shared/global-singleton.js";
import {
  buildCollectPrompt,
  beginQueueDrain,
  clearQueueSummaryState,
  drainCollectQueueStep,
  drainNextQueueItem,
  hasCrossChannelItems,
  previewQueueSummaryPrompt,
  type QueueState,
  waitForQueueDebounce,
} from "../../../utils/queue-helpers.js";
import { isRoutableChannel } from "../route-reply.js";
import { FOLLOWUP_QUEUES } from "./state.js";
import { resolveFollowupRunPromptKeys, type FollowupRun } from "./types.js";

// Persists the most recent runFollowup callback per queue key so that
// enqueueFollowupRun can restart a drain that finished and deleted the queue.
const FOLLOWUP_DRAIN_CALLBACKS_KEY = Symbol.for("openclaw.followupDrainCallbacks");

const FOLLOWUP_RUN_CALLBACKS = resolveGlobalMap<string, (run: FollowupRun) => Promise<void>>(
  FOLLOWUP_DRAIN_CALLBACKS_KEY,
);

export function rememberFollowupDrainCallback(
  key: string,
  runFollowup: (run: FollowupRun) => Promise<void>,
): void {
  FOLLOWUP_RUN_CALLBACKS.set(key, runFollowup);
}

export function clearFollowupDrainCallback(key: string): void {
  FOLLOWUP_RUN_CALLBACKS.delete(key);
}

/** Restart the drain for `key` if it is currently idle, using the stored callback. */
export function kickFollowupDrainIfIdle(key: string): void {
  const cb = FOLLOWUP_RUN_CALLBACKS.get(key);
  if (!cb) {
    return;
  }
  scheduleFollowupDrain(key, cb);
}

type OriginRoutingMetadata = Pick<
  FollowupRun,
  | "originatingChannel"
  | "originatingTo"
  | "originatingAccountId"
  | "originatingThreadId"
  | "answerTo"
>;

function resolveOriginRoutingMetadata(items: FollowupRun[]): OriginRoutingMetadata {
  return {
    originatingChannel: items.find((item) => item.originatingChannel)?.originatingChannel,
    originatingTo: items.find((item) => item.originatingTo)?.originatingTo,
    originatingAccountId: items.find((item) => item.originatingAccountId)?.originatingAccountId,
    // Support both number (Telegram topic) and string (Slack thread_ts) thread IDs.
    originatingThreadId: items.find(
      (item) => item.originatingThreadId != null && item.originatingThreadId !== "",
    )?.originatingThreadId,
    // One batch has one route; its answer has an address only if each of its prompts had one.
    answerTo: items.every((item) => item.answerTo) ? items[0]?.answerTo : undefined,
  };
}

// Keep this key aligned with the fields that affect per-message authorization or
// exec-context propagation in collect-mode batching. Display-only sender fields
// stay out of the key so profile/name drift does not force conservative splits.
// Fields like authProfileId, elevatedLevel, ownerNumbers, and config are
// intentionally excluded because they are session-level or not consulted in
// per-message authorization checks.
export function resolveFollowupAuthorizationKey(run: FollowupRun["run"]): string {
  return JSON.stringify([
    run.senderId ?? "",
    run.senderE164 ?? "",
    run.senderIsOwner === true,
    run.execOverrides?.host ?? "",
    run.execOverrides?.security ?? "",
    run.execOverrides?.ask ?? "",
    run.execOverrides?.node ?? "",
    run.bashElevated?.enabled === true,
    run.bashElevated?.allowed === true,
    run.bashElevated?.defaultLevel ?? "",
  ]);
}

function splitCollectItemsByAuthorization(items: FollowupRun[]): FollowupRun[][] {
  if (items.length <= 1) {
    return items.length === 0 ? [] : [items];
  }

  const groups: FollowupRun[][] = [];
  let currentGroup: FollowupRun[] = [];
  let currentKey: string | undefined;

  for (const item of items) {
    const itemKey = resolveFollowupAuthorizationKey(item.run);
    if (currentGroup.length === 0 || itemKey === currentKey) {
      currentGroup.push(item);
      currentKey = itemKey;
      continue;
    }

    groups.push(currentGroup);
    currentGroup = [item];
    currentKey = itemKey;
  }

  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  return groups;
}

function renderCollectItem(item: FollowupRun, idx: number): string {
  const senderLabel =
    item.run.senderName ?? item.run.senderUsername ?? item.run.senderId ?? item.run.senderE164;
  const senderSuffix = senderLabel ? ` (from ${senderLabel})` : "";
  return `---\nQueued #${idx + 1}${senderSuffix}\n${item.prompt}`.trim();
}

function collectQueuedImages(items: FollowupRun[]): Pick<FollowupRun, "images" | "imageOrder"> {
  const images = items.flatMap((item) => item.images ?? []);
  const imageOrder = items.flatMap((item) => item.imageOrder ?? []);
  return {
    ...(images.length > 0 ? { images } : {}),
    ...(imageOrder.length > 0 ? { imageOrder } : {}),
  };
}

/**
 * FORK 2026-09-24 (TINKER_UI_DESIGN_BIBLE/prompt-queue.md §6.3 / §7 G3) — every prompt key of the
 * items one batch run answers, in queue order, each item's own keys included (an item re-enqueued
 * from a lost steer already holds several). Spread like collectQueuedImages: no key, no field.
 */
function collectQueuedPromptKeys(items: FollowupRun[]): Pick<FollowupRun, "promptKeys"> {
  const promptKeys = resolveFollowupRunPromptKeys({
    promptKeys: items.flatMap((item) => resolveFollowupRunPromptKeys(item)),
  });
  return promptKeys.length > 0 ? { promptKeys } : {};
}

function resolveCrossChannelKey(item: FollowupRun): { cross?: true; key?: string } {
  const { originatingChannel: channel, originatingTo: to, originatingAccountId: accountId } = item;
  const threadId = item.originatingThreadId;
  if (!channel && !to && !accountId && (threadId == null || threadId === "")) {
    return {};
  }
  if (!isRoutableChannel(channel) || !to) {
    return { cross: true };
  }
  const key = channelRouteCompactKey({ channel, to, accountId, threadId });
  return key ? { key } : { cross: true };
}

// Only direct completions carry a source. Unlike collect mode, routed webchat is
// eligible, but the entire route and authorization must match, even across a reset.
// FORK 2026-12-28 (unsorted wakes, owner 07:09): the source ticket is no longer part of the key. Wakes from
// DIFFERENT tickets that wait together now share one turn. Measured on the gateway journal 26-28 Dec: a wake
// waited a median 7 min in a mega-chat queue, and joining the ones waiting together (same model) removes 116 of 546 wake
// turns (98M of 490M tokens). Each wake keeps its own head, `⟦FROM⟧` line and prompt key in the joined prompt,
// and every reader takes all of them (pending-decisions.mjs wakesOf, stuck-guard.mjs wokenByAll, the page's
// wake-task.ts). The joined run inherits the first item's routing, so model, effort, reply route and the
// static system prompt are in the key: only wakes that would run the same way join.
function ticketWakeKey(item: FollowupRun): string | undefined {
  if (!item.ticketWakeSource || item.promptKeys?.length) {
    return undefined;
  }
  const { run } = item;
  return JSON.stringify([
    item.originatingChannel,
    item.originatingTo,
    item.originatingAccountId,
    item.originatingThreadId,
    item.originatingChatType,
    run.messageProvider,
    run.agentAccountId,
    run.agentId,
    run.sessionKey,
    run.sessionId,
    run.runtimePolicySessionKey,
    run.groupId,
    run.groupChannel,
    run.groupSpace,
    run.traceAuthorized,
    run.elevatedLevel,
    run.authProfileId,
    resolveFollowupAuthorizationKey(run),
    run.provider,
    run.model,
    run.thinkLevel,
    run.extraSystemPromptStatic,
    item.answerTo?.channel,
    item.answerTo?.to,
    item.answerTo?.accountId,
    item.answerTo?.threadId,
  ]);
}

function ticketWakeBatch(items: FollowupRun[]): FollowupRun[] | undefined {
  const key = items.length > 1 && ticketWakeKey(items[0]);
  if (!key) {
    return undefined;
  }
  let end = 1;
  while (end < items.length && ticketWakeKey(items[end]) === key) {
    end++;
  }
  return end > 1 ? items.slice(0, end) : undefined;
}

async function drainTicketWakes(
  queue: QueueState<FollowupRun>,
  wakes: FollowupRun[],
  run: (item: FollowupRun) => Promise<void>,
): Promise<void> {
  const first = wakes[0];
  const active = new Set(wakes);
  // Protect the batch and prefer waiting wakes over typed prompts on overflow.
  queue.reservation = { active, canDrop: (item) => Boolean(item.ticketWakeSource) };
  try {
    await run({
      ...first,
      run: { ...first.run },
      prompt: wakes.map((item) => item.prompt).join("\n\n"),
      transcriptPrompt: wakes.map((item) => item.transcriptPrompt ?? item.prompt).join("\n\n"),
      ...collectQueuedImages(wakes),
      ...collectQueuedPromptKeys(wakes),
    });
    queue.items = queue.items.filter((item) => !active.has(item));
  } catch (err) {
    // Retry through the normal drain, individually: a permanently failing batch
    // must not loop forever or consume the prompts that arrived during the run.
    for (const item of wakes) {
      delete item.ticketWakeSource;
    }
    throw err;
  } finally {
    delete queue.reservation;
  }
}

/** Every prompt this item answers is an agent's (a ticket or longjob wake, a reminder, a report). */
function isAgentOnlyItem(item: FollowupRun): boolean {
  const keys = resolveFollowupRunPromptKeys(item);
  return keys.length > 0 && keys.every(isAgentWakeKey);
}

/**
 * FORK 2026-12-24 (s17 review round 2, §3): an item that answers one of the owner's prompts starts before the
 * agent-only items queued ahead of it. Before, the queue ran strictly from its head, so a prompt he typed while a
 * turn ran waited behind every ticket wake and handed-over ledger wake that queued first. Only the head is passed
 * over; the order among agent items and among owner items stays. An item with no key is never moved: its source is
 * unknown. Runs at the top of each drain step, when no item of the queue is running.
 */
function promoteOwnerFollowup(items: FollowupRun[]): void {
  if (items.length < 2 || !isAgentOnlyItem(items[0])) {
    return;
  }
  const at = items.findIndex((item) =>
    resolveFollowupRunPromptKeys(item).some((key) => !isAgentWakeKey(key)),
  );
  if (at > 0) {
    const [owner] = items.splice(at, 1);
    items.unshift(owner);
  }
}

export function scheduleFollowupDrain(
  key: string,
  runFollowup: (run: FollowupRun) => Promise<void>,
): void {
  const queue = beginQueueDrain(FOLLOWUP_QUEUES, key);
  if (!queue) {
    return;
  }
  const effectiveRunFollowup = FOLLOWUP_RUN_CALLBACKS.get(key) ?? runFollowup;
  // Cache callback only when a drain actually starts. Avoid keeping stale
  // callbacks around from finalize calls where no queue work is pending.
  rememberFollowupDrainCallback(key, effectiveRunFollowup);
  void (async () => {
    try {
      const collectState = { forceIndividualCollect: false };
      while (queue.items.length > 0 || queue.droppedCount > 0) {
        await waitForQueueDebounce(queue);
        if (queue.mode === "collect") {
          // Once the batch is mixed, never collect again within this drain.
          // Prevents “collect after shift” collapsing different targets.
          //
          // Debug: `pnpm test src/auto-reply/reply/reply-flow.test.ts`
          // Check if messages span multiple channels.
          // If so, process individually to preserve per-message routing.
          const isCrossChannel = hasCrossChannelItems(queue.items, resolveCrossChannelKey);

          const collectDrainResult = await drainCollectQueueStep({
            collectState,
            isCrossChannel,
            items: queue.items,
            run: effectiveRunFollowup,
          });
          if (collectDrainResult === "empty") {
            // FORK 2026-09-24 (prompt-queue.md §7 G3): the two summary-only runs of collect mode
            // (here and `authGroups.length === 0` below) carry NO prompt key. The live queue is
            // empty on both, and the prompts the summary stands for were dropped at enqueue:
            // utils/queue-helpers.ts applyQueueDropPolicy keeps each one's summary line, not its
            // key. Their keys left sessions.list's BEHIND when they were dropped, so the client
            // already counts them toward LOST (PQ-5). Naming them here needs the drop policy to keep
            // the keys (queue/enqueue.ts, queue/state.ts, utils/queue-helpers.ts): not done yet.
            const summaryOnlyPrompt = previewQueueSummaryPrompt({ state: queue, noun: "message" });
            const run = queue.lastRun;
            if (summaryOnlyPrompt && run) {
              await effectiveRunFollowup({
                prompt: summaryOnlyPrompt,
                run,
                enqueuedAt: Date.now(),
                ...collectQueuedImages(queue.items),
              });
              clearQueueSummaryState(queue);
              continue;
            }
            break;
          }
          if (collectDrainResult === "drained") {
            continue;
          }

          const items = queue.items.slice();
          const summary = previewQueueSummaryPrompt({ state: queue, noun: "message" });
          const authGroups = splitCollectItemsByAuthorization(items);
          if (authGroups.length === 0) {
            // Summary-only again: no prompt key (see the `empty` branch above).
            const run = queue.lastRun;
            if (!summary || !run) {
              break;
            }
            await effectiveRunFollowup({
              prompt: summary,
              run,
              enqueuedAt: Date.now(),
            });
            clearQueueSummaryState(queue);
            continue;
          }

          let pendingSummary = summary;
          for (const groupItems of authGroups) {
            const run = groupItems.at(-1)?.run ?? queue.lastRun;
            if (!run) {
              break;
            }

            const routing = resolveOriginRoutingMetadata(groupItems);
            const prompt = buildCollectPrompt({
              title: "[Queued messages while agent was busy]",
              items: groupItems,
              summary: pendingSummary,
              renderItem: renderCollectItem,
            });
            await effectiveRunFollowup({
              prompt,
              run,
              enqueuedAt: Date.now(),
              ...routing,
              ...collectQueuedImages(groupItems),
              // FORK 2026-09-24 (prompt-queue.md §7 G3): this ONE run answers every item of the
              // batch, so it names every item's key (the follow-up start event and the reply
              // operation read them; followup-runner.ts resolveFollowupPromptKeys).
              ...collectQueuedPromptKeys(groupItems),
            });
            queue.items.splice(0, groupItems.length);
            if (pendingSummary) {
              clearQueueSummaryState(queue);
              pendingSummary = undefined;
            }
          }
          continue;
        }

        const summaryPrompt = previewQueueSummaryPrompt({ state: queue, noun: "message" });
        if (summaryPrompt) {
          const run = queue.lastRun;
          if (!run) {
            break;
          }
          // A summary answers only dropped messages. Borrow the route, not the
          // head itself: it may be a typed prompt queued during a wake batch.
          const item = queue.items[0];
          await effectiveRunFollowup({
            prompt: summaryPrompt,
            run,
            enqueuedAt: Date.now(),
            originatingChannel: item?.originatingChannel,
            originatingTo: item?.originatingTo,
            originatingAccountId: item?.originatingAccountId,
            originatingThreadId: item?.originatingThreadId,
            answerTo: item?.answerTo,
          });
          clearQueueSummaryState(queue);
          continue;
        }

        promoteOwnerFollowup(queue.items);
        const wakes = ticketWakeBatch(queue.items);
        if (wakes) {
          await drainTicketWakes(queue, wakes, effectiveRunFollowup);
          continue;
        }
        if (!(await drainNextQueueItem(queue.items, effectiveRunFollowup))) {
          break;
        }
      }
    } catch (err) {
      queue.lastEnqueuedAt = Date.now();
      defaultRuntime.error?.(`followup queue drain failed for ${key}: ${String(err)}`);
    } finally {
      queue.draining = false;
      if (queue.items.length === 0 && queue.droppedCount === 0) {
        FOLLOWUP_QUEUES.delete(key);
        clearFollowupDrainCallback(key);
      } else {
        scheduleFollowupDrain(key, effectiveRunFollowup);
      }
    }
  })();
}
