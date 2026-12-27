import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearFollowupQueue,
  enqueueFollowupRun,
  scheduleFollowupDrain,
  type FollowupRun,
  type QueueSettings,
} from "./queue.js";
import {
  createDeferred,
  createQueueTestRun,
  installQueueRuntimeErrorSilencer,
} from "./queue.test-helpers.js";
import { getExistingFollowupQueue } from "./queue/state.js";

installQueueRuntimeErrorSilencer();
const key = "agent:main:tinker:wake-batch-test";
const settings: QueueSettings = { mode: "steer-backlog", debounceMs: 0 };
function wake(n: number, ticket = "garden"): FollowupRun {
  const source = `agent:main:tinker:${ticket}`;
  const text = `⟦AGENT:${ticket}⟧ turn finished, continue\n⟦FROM⟧ ${source}\n⟦TASK⟧ step ${n}`;
  const item = createQueueTestRun({
    prompt: `runtime ${n}\n${text}`,
    messageId: `wake-${source}-${n}`,
    originatingChannel: "webchat",
  });
  item.run.messageProvider = "webchat";
  item.ticketWakeSource = source;
  item.transcriptPrompt = text;
  return item;
}
function add(item: FollowupRun, options = settings) {
  expect(enqueueFollowupRun(key, item, options, "none")).toBe(true);
}
async function drained() {
  await vi.waitFor(() => expect(getExistingFollowupQueue(key)).toBeUndefined());
}

describe("ticket wake drain", () => {
  afterEach(() => {
    clearFollowupQueue(key);
  });

  it("joins only contiguous wakes, preserving each head, transcript and key in order", async () => {
    const items = [
      wake(1),
      wake(2),
      wake(3),
      wake(4, "pond"),
      wake(5),
      createQueueTestRun({ prompt: "owner" }),
      wake(6),
      wake(7),
    ];
    for (const item of items) {
      add(item);
    }
    const calls: FollowupRun[] = [];
    scheduleFollowupDrain(key, async (run) => {
      calls.push(run);
    });
    await drained();
    expect(calls).toHaveLength(5);
    expect(calls.slice(1, 4)).toEqual(items.slice(3, 6));
    for (const [run, batch] of [
      [calls[0], items.slice(0, 3)],
      [calls[4], items.slice(6)],
    ] as const) {
      expect(run.prompt).toBe(batch.map((item) => item.prompt).join("\n\n"));
      expect(run.transcriptPrompt).toBe(batch.map((item) => item.transcriptPrompt).join("\n\n"));
      expect(run.promptKeys).toEqual(batch.map((item) => item.messageId));
    }
  });

  it("splits at a route, authorization, buffered steer or unverified lookalike", async () => {
    const items = Array.from({ length: 7 }, (_, i) => wake(i));
    items[1].originatingThreadId = 1;
    items[3].run.senderIsOwner = true;
    items[5].promptKeys = ["owner", items[5].messageId!];
    delete items[6].ticketWakeSource;
    items.push(wake(7));
    for (const item of items) {
      add(item);
    }
    const calls: FollowupRun[] = [];
    scheduleFollowupDrain(key, async (run) => {
      calls.push(run);
    });
    await drained();
    // FORK 2026-12-24 (s17 review round 2, §3): item 5 answers a buffered steer of the owner, so it starts before the
    // agent-only wakes queued ahead of it (drain.ts promoteOwnerFollowup); every split still runs alone.
    expect(calls).toEqual([items[5], ...items.slice(0, 5), ...items.slice(6)]);
  });

  it("summarizes the oldest waiting prompt when a third typed prompt fills a two-slot backlog", async () => {
    const options = { ...settings, cap: 2, dropPolicy: "summarize" as const };
    const owners = [1, 2, 3].map((n) =>
      createQueueTestRun({ prompt: `owner ${n}`, messageId: `typed-${n}` }),
    );
    const batch = [wake(1), wake(2)];
    for (const item of batch) add(item, options);
    const started = createDeferred<void>();
    const resume = createDeferred<void>();
    const calls: FollowupRun[] = [];
    scheduleFollowupDrain(key, async (run) => {
      calls.push(run);
      if (calls.length === 1) {
        started.resolve();
        await resume.promise;
      }
    });
    await started.promise;
    try {
      for (const owner of owners) add(owner, options);
      expect(getExistingFollowupQueue(key)?.items).toEqual([...batch, ...owners.slice(1)]);
    } finally {
      resume.resolve();
    }
    await drained();
    expect(calls[0].promptKeys).toEqual(batch.map((item) => item.messageId));
    expect(calls[1].prompt).toContain("owner 1");
    expect(calls[1].promptKeys).toBeUndefined();
    expect(calls.slice(2)).toEqual(owners.slice(1));
  });

  it.each(["old", "summarize", "new"] as const)(
    "keeps a mid-batch owner prompt in place under %s overflow",
    async (dropPolicy) => {
      const options = { ...settings, cap: 2, dropPolicy };
      const first = wake(1),
        second = wake(2),
        owner = createQueueTestRun({ prompt: "owner", messageId: "typed" });
      const third = wake(3),
        fourth = wake(4);
      add(first, options);
      add(second, options);
      const started = createDeferred<void>();
      const resume = createDeferred<void>();
      const calls: FollowupRun[] = [];
      scheduleFollowupDrain(key, async (run) => {
        calls.push(run);
        if (calls.length === 1) {
          started.resolve();
          await resume.promise;
        }
      });
      await started.promise;
      try {
        add(owner, options);
        add(third, options);
        expect(enqueueFollowupRun(key, fourth, options, "none")).toBe(dropPolicy !== "new");
        expect(getExistingFollowupQueue(key)?.items).toEqual([
          first,
          second,
          owner,
          dropPolicy === "new" ? third : fourth,
        ]);
      } finally {
        resume.resolve();
      }
      await drained();
      expect(calls[0].promptKeys).toEqual([first.messageId, second.messageId]);
      if (dropPolicy === "summarize") {
        expect(calls[1].prompt).toContain("step 3");
        expect(calls[1].promptKeys).toBeUndefined();
      }
      expect(calls.filter((item) => item.messageId).slice(1)).toEqual([
        owner,
        dropPolicy === "new" ? third : fourth,
      ]);
    },
  );
});
