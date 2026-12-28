import { describe, expect, it } from "vitest";
import {
  DEFAULT_HISTORY_RECONCILE_DEPS as deps,
  heldPromptKeys,
  noteSentPromptKey,
  reconcileHistoryIntoPage,
} from "./history-reconcile.js";
import { rowHoldsPromptWords } from "./outbox.js";
import { ECHO_TEXT_TAIL, promptEchoOnPage, promptRowText } from "./prompt-echo.js";

it("keeps the line break after a restart notice until proof strips the envelope", () => {
  const row = {
    content: [{ type: "text", text: "System: recovered\n[Sun 2026-12-27 12:15 GMT+1] first" }],
  };
  expect(rowHoldsPromptWords(promptRowText(row), "first")).toBe(true);
});

// FORK 2026-12-27 — one prompt, one bubble. Synthetic prompts only. See prompt-echo.ts.

const T0 = Date.parse("2026-12-27T10:00:00Z");
const TEXT = "water the plants";
const bubble = (id: string, text = TEXT): Record<string, unknown> => ({
  role: "user",
  _clientMsgId: id,
  content: [{ type: "text", text }],
  _promptStartedAt: T0,
});
const echo = (text: string, key?: string): Record<string, unknown> => ({
  role: "user",
  content: text,
  timestamp: T0,
  ...(key ? { idempotencyKey: key } : { __openclaw: { id: "row-1" } }),
});
const STAMP = "[Sun 2026-12-27 11:00 GMT+1] ";

describe("promptEchoOnPage — the pushed copy of a prompt the page draws", () => {
  it("knows a queued prompt by its key: the echo arrives when the gateway accepts it", () => {
    expect(promptEchoOnPage(echo(TEXT, "k1"), [], [bubble("k1")])).toBe(true);
  });

  it("knows the page's own bubble and a served row by key, whatever the words", () => {
    expect(promptEchoOnPage(echo("other words", "k1"), [bubble("k1")])).toBe(true);
    expect(promptEchoOnPage(echo("other words", "k1"), [echo(TEXT, "k1")])).toBe(true);
  });

  it("knows a retry by the key it was sent under", () => {
    const b = bubble("k1");
    expect(noteSentPromptKey([b], "k1", "k2")).toBe(true);
    expect(promptEchoOnPage(echo("other words", "k2"), [b])).toBe(true);
  });

  it("knows an unkeyed transcript row by its whole words, stamp off, on the page or queued", () => {
    expect(promptEchoOnPage(echo(STAMP + TEXT), [bubble("k1")])).toBe(true);
    expect(promptEchoOnPage(echo(STAMP + TEXT), [], [bubble("k1")])).toBe(true);
  });

  it("CONTROL: a prompt from another screen is not on the page", () => {
    expect(promptEchoOnPage(echo("feed the cat", "k9"), [bubble("k1")], [bubble("k2")])).toBe(
      false,
    );
  });

  it("CONTROL: a longer prompt that starts with the same words is another prompt", () => {
    expect(promptEchoOnPage(echo(`${TEXT} and the tree`), [bubble("k1")])).toBe(false);
  });

  it("CONTROL: a keyed push with a queued prompt's words but another key is another prompt", () => {
    expect(promptEchoOnPage(echo(TEXT, "k9"), [], [bubble("k1")])).toBe(false);
    expect(promptEchoOnPage(echo(TEXT, "k9"), [bubble("k1")])).toBe(false);
  });

  it("CONTROL: the same words further up than the tail do not hide a new prompt", () => {
    const later = Array.from({ length: ECHO_TEXT_TAIL }, (_, i) => bubble(`n${i}`, `note ${i}`));
    expect(promptEchoOnPage(echo(TEXT, "k9"), [bubble("k1"), ...later])).toBe(false);
  });

  it("CONTROL: an answer is never the prompt, and a push with no words matches nothing", () => {
    expect(promptEchoOnPage(echo(TEXT), [{ role: "assistant", content: TEXT }])).toBe(false);
    expect(promptEchoOnPage(echo(""), [bubble("k1", "")])).toBe(false);
  });
});

describe("a retry's served row is the bubble that was retried", () => {
  const served = { ...echo(TEXT, "k2"), timestamp: T0 + 90_000, __openclaw: { id: "row-2" } };
  const older = { role: "user", content: "older", timestamp: T0 - 1, __openclaw: { id: "row-0" } };

  it("history adds no second prompt once the bubble holds the retry's key", () => {
    const b = bubble("k1");
    noteSentPromptKey([older, b], "k1", "k2");
    const r = reconcileHistoryIntoPage([older, b], [served], deps);
    expect(r.added).toEqual([]);
    expect(r.skippedKnown).toBe(1);
  });

  it("CONTROL: without the recorded key the served row is a stranger and is added", () => {
    expect(reconcileHistoryIntoPage([older, bubble("k1")], [served], deps).added).toEqual([served]);
  });

  it("records each key once, keeps the bubble's id, and says when the bubble is not there", () => {
    const b = bubble("k1");
    noteSentPromptKey([b], "k1", "k2");
    noteSentPromptKey([b], "k1", "k2");
    expect(heldPromptKeys(b)).toEqual(["k1", "k2"]);
    expect(noteSentPromptKey([b], "gone", "k3")).toBe(false);
    expect(heldPromptKeys({ ...b, role: "assistant" })).toEqual([]);
  });
});
