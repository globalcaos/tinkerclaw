// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { isAbortTrigger } from "../../src/shared/abort-trigger.js";
import { historyPromptKey, heldPromptKeys, noteSentPromptKey } from "./history-reconcile.js";
import { outboxPromptFacts, promptStateOf } from "./msg-order.js";
import * as outbox from "./outbox.js";
import { gatewayHolderFacts } from "./prompt-state.js";

const src = readFileSync(
  fileURLToPath(import.meta.url).replace("prompt-handoff.test.ts", "app.ts"),
  "utf8",
);
const sk = "agent:main:tinker:demo";

function fixture() {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  return { store, entry: { id: "p", sessionKey: sk, text: "first", ts: 1 } };
}

// Run the actual composer send with a deferred socket. Reload reads the saved draft,
// and a second keystroke can arrive before the first send gets its receipt.
function submit(
  mega = false,
  busy = true,
  tap = false,
  text = "first",
  full = false,
  connected = true,
) {
  const { store, entry } = fixture();
  entry.text = text;
  if (full)
    store.setItem = () => {
      throw new Error("quota");
    };
  const state = { draft: entry.text };
  const box = { value: entry.text, dispatchEvent() {} };
  let saved = entry.text;
  let resolve!: (v: unknown) => void;
  let reject!: (e: Error) => void;
  const wire = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const noop = () => {};
  const deps = {
    ...outbox,
    isAbortTrigger,
    submittedDraft: tap ? null : entry.text,
    outboxStore: store,
    composerSendArmed: true,
    filesForNextSend: null,
    dictationForNextSend: null,
    rewindCommandArg: () => null,
    sessionKey: sk,
    sessionEndedAt: new Map(),
    tabs: [{ id: "tab-main", sessionKey: sk }],
    activeTabId: "tab-main",
    tabStates: new Map([["tab-main", state]]),
    captureSendTarget: () => ({ tabId: "tab-main", sessionKey: sk }),
    sessionKeyMatches: () => true,
    sendTargetIsActive: () => true,
    messages: [{}],
    retryState: new Map(),
    uuid: () => entry.id,
    notePhonePrompt: noop,
    pendingDiscussReplies: () => [],
    taskDiscussedBy: () => [],
    outboxSendCursor: () => ({}),
    uiLang: { now: () => "en" },
    uiLangField: () => ({}),
    sendWouldDefer: () => busy,
    isRootKey: () => mega,
    connected,
    chatQueueKey: null,
    chatQueueItems: [],
    setSending: noop,
    preModelSince: new Map(),
    openPreModelWindow: noop,
    repaintActivitySurfaces: noop,
    pushUserMsgDeduped: vi.fn(),
    archiveDraft: vi.fn(),
    notePendingDiscussSent: noop,
    noteTaskDiscussed: noop,
    pendingSince: null,
    recordPhaseTiming: noop,
    finishedPhase: noop,
    updateBudgetPanel: noop,
    dropPromptBubbles: noop,
    applyChatQueueAnswer: noop,
    showToast: noop,
    uiText: (x: string) => x,
    reinjectOutboxBubbles: noop,
    currentTurnNumber: 1,
    preparingSince: null,
    turnPhase: null,
    turnPhaseTrail: [],
    resetPhaseGroup: noop,
    buildInjectedPrompt: async (s: string) => s,
    pendingQueuedSends: [],
    chatFollow: true,
    nextFollowState: () => ({ follow: true }),
    viewParkedByOwner: false,
    voiceHold: null,
    releaseViewport: noop,
    scheduleViewportPersist: noop,
    updateChat: noop,
    scrollChat: noop,
    oneTurnModel: null,
    typedTurnFields: () => ({ fields: {} }),
    req: vi.fn(() => wire),
    notePromptFacts: noop,
    activeRuns: new Map(),
    updateBtn: noop,
    preparingStages: [],
    $: () => box,
    loadDraftFor: () => saved,
    saveDraftFor: (_id: string, value: string) => {
      saved = value;
    },
    clearDraftFor: () => {
      saved = "";
    },
    console: { error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  };
  const body = src.slice(
    src.indexOf("async function send(text:"),
    src.indexOf("function retryProvider(provider:"),
  );
  const add = src.slice(
    src.indexOf("function shouldHoldComposer("),
    src.indexOf("async function onChatQueueClick("),
  );
  const js = transformSync(add + body, { loader: "ts" }).code;
  const run = new Function(...Object.keys(deps), js + "; return send;")(...Object.values(deps));
  const result = run(entry.text, undefined, undefined, tap);
  box.value = "";
  return {
    result,
    box,
    state,
    store,
    req: deps.req,
    pushed: deps.pushUserMsgDeduped,
    archive: deps.archiveDraft,
    resolve,
    reject,
    reload: () => saved,
    type: (text: string) => {
      saved = state.draft = box.value = text;
    },
  };
}

describe("prompt ownership", () => {
  it("reload during send finds one outbox copy and no draft", async () => {
    const f = submit();
    const beforeAck = f.reload();
    f.resolve({ status: "started" });
    await f.result;
    expect(outbox.readOutbox(f.store)).toHaveLength(1);
    expect(beforeAck).toBe("");
  });
  it("an accepted send with a dropped acknowledgement stays out of the composer", async () => {
    const f = submit();
    f.reject(new Error("socket closed"));
    await f.result;
    outbox.markAcked(f.store, "p", 123);
    expect([f.reload(), f.box.value, f.state.draft]).toEqual(["", "", ""]);
  });
  it("a late receipt preserves the next draft", async () => {
    const f = submit();
    f.type("second");
    f.resolve({ status: "started" });
    await f.result;
    expect([f.reload(), f.state.draft]).toEqual(["second", "second"]);
  });
  it("an accepted prompt has no retry action while the first snapshot is in flight", () => {
    const { store, entry } = fixture();
    outbox.enqueueOutbox(store, entry);
    outbox.markAcked(store, entry.id, 100);
    const copy = outbox.readOutbox(store)[0];
    const facts = gatewayHolderFacts({
      key: entry.id,
      outbox: copy,
      snapshot: null,
      stranded: false,
      clientIdle: true,
      followupStarted: false,
    });
    expect(
      promptStateOf({ role: "user", _promptState: { ...outboxPromptFacts(copy), ...facts } }),
    ).toBe("ACCEPTED");
  });
});

describe("gateway handoff", () => {
  it.each([
    [true, true, false, "chatQueue.add"],
    [true, false, false, "chat.send"],
    [false, true, false, "chat.send"],
    [true, true, true, "chat.send"],
  ] as const)("mega %s busy %s tap %s uses %s", async (mega, busy, tap, method) => {
    const f = submit(mega, busy, tap);
    f.resolve({ durable: true, items: [] });
    await f.result;
    expect(f.req).toHaveBeenCalledTimes(1);
    expect(f.req).toHaveBeenCalledWith(
      method,
      expect.objectContaining({
        sessionKey: sk,
        [method === "chat.send" ? "idempotencyKey" : "id"]: "p",
      }),
    );
    expect(f.reload()).toBe(tap ? "first" : "");
    expect(outbox.readOutbox(f.store)).toEqual([]);
    expect(outbox.readJournal(f.store)[0].acceptedAt).toBeGreaterThan(0);
  });
  it("reconnect retains a queued send's route and id until durable acceptance", async () => {
    const f = submit(true, false, false, "first", false, false);
    f.reject(new Error("offline"));
    await f.result;
    const [entry] = outbox.dueForReplay(outbox.readOutbox(f.store), Date.now() + 20000);
    expect(entry).toMatchObject({ queue: {}, id: "p", text: "first" });
    const stale = outbox.readJournal(f.store);
    outbox.recordPromptReceipt(f.store, entry.id, Date.now(), { durable: true });
    expect(outbox.readOutbox(f.store)).toEqual([]);
    expect(outbox.recoverJournalPrompts(f.store, stale, Date.now())).toEqual([]);
  });
});

it.each(["/approve yes", "/stop", "please stop!"])(
  "sends %s immediately even while busy",
  async (text) => {
    const f = submit(true, true, false, text);
    f.resolve({ durable: true });
    await f.result;
    expect(f.req).toHaveBeenCalledWith("chat.send", expect.objectContaining({ message: text }));
  },
);

it("still offers recovery after a non-durable ACK and a restart with no holder or history", () => {
  const { store, entry } = fixture();
  outbox.enqueueOutbox(store, entry);
  outbox.recordPromptReceipt(store, entry.id, 100, { status: "started" });
  outbox.markProofChecked(store, sk, 300);
  const [copy] = outbox.readOutbox(store);
  const evidence = gatewayHolderFacts({
    key: entry.id,
    outbox: copy,
    snapshot: { at: 400, runLive: false, pendingPrompts: [] },
    stranded: true,
    clientIdle: true,
    followupStarted: false,
  });
  expect(
    promptStateOf({ role: "user", _promptState: { ...outboxPromptFacts(copy), ...evidence } }),
  ).toBe("LOST");
});

it("keeps a failed queue add visible when storage is full and the next draft has begun", async () => {
  const f = submit(true, true, false, "first", true);
  f.type("second");
  f.reject(new Error("queue full"));
  await f.result;
  expect(f.archive).toHaveBeenCalledWith("tab-main", "first");
  expect(f.pushed).toHaveBeenCalledWith(
    expect.objectContaining({ content: "first", _promptState: { transport: "rejected" } }),
  );
  expect([f.reload(), f.box.value, f.state.draft]).toEqual(["second", "second", "second"]);
});

it.each([
  [true, false, 1],
  [false, true, 1],
  [false, false, 2],
] as const)(
  "outbox repaint during a provider retry (running %s, newly sent %s)",
  (running, recent, count) => {
    const { store, entry } = fixture();
    outbox.enqueueOutbox(store, { ...entry, ts: recent ? Date.now() : 1 });
    const messages = [{ role: "user", _clientMsgId: "original", content: entry.text }];
    noteSentPromptKey(messages, "original", entry.id);
    const deps = {
      ...outbox,
      historyPromptKey,
      heldPromptKeys,
      outboxStore: store,
      messages,
      pendingQueuedSends: [],
      activeRuns: new Set(running ? [entry.id] : []),
      sessionKeyMatches: (a: string, b: string) => a === b,
      strandedPromptIds: () => new Set(),
      outboxPromptFacts,
      promptHolderFacts: () => ({}),
      placeByTime: (list: unknown[], m: unknown) => list.push(m),
    };
    const start = src.indexOf("function reinjectOutboxBubbles(");
    const js = transformSync(src.slice(start, src.indexOf("\n}", start) + 2), {
      loader: "ts",
    }).code;
    new Function(...Object.keys(deps), js + ";return reinjectOutboxBubbles;")(
      ...Object.values(deps),
    )(sk);
    expect(messages).toHaveLength(count);
  },
);
