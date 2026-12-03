import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAllowReviewPrompt,
  collectAllowItems,
  createAllowReviews,
  parseAllowReviews,
} from "./allow-review.js";
import type { InterventionEvent } from "./events.js";

const dir = (): string => mkdtempSync(join(tmpdir(), "allow-review-"));

describe("collectAllowItems", () => {
  it("takes AEGIS denies the turn refused, and Jev holds with a code that reached the agent", () => {
    const d = dir();
    const spool = join(d, "hook-decisions.jsonl");
    const row = (o: Record<string, unknown>): string =>
      JSON.stringify({
        ts: "2026-11-28T10:00:00.000Z",
        tool: "Bash",
        decision: "deny",
        enforced: true,
        ...o,
      });
    writeFileSync(
      spool,
      [
        row({
          rule: "FS_DESTRUCTIVE_ROOT",
          grant: "AEGIS-AAA111",
          toolUseId: "t1",
          target: "rm -rf /x",
          said: "AMYGDALA hard rule …",
        }),
        row({ rule: "FS_FORMAT", grant: "AEGIS-BBB222", toolUseId: "other-chat" }),
        row({
          rule: "FS_FORMAT",
          grant: "AEGIS-CCC333",
          toolUseId: "t2",
          ts: "2026-11-27T10:00:00.000Z",
        }),
      ].join("\n"),
    );
    const iv = {
      id: "iv1",
      ts: 5,
      sessionKey: "s",
      turnId: "turn",
      kind: "proof",
      state: "open",
      title: "Proof asked before it runs",
      chips: [],
      cmd: "curl -X POST x",
      sentence: "It posts to the web.",
      grant: "JEV-ZZZ999",
      told: "Show the check first.",
    } as InterventionEvent;
    const shadow = { ...iv, id: "iv2", grant: "JEV-YYY888", told: undefined } as InterventionEvent;
    const items = collectAllowItems({
      spoolPath: spool,
      refusedIds: new Set(["t1", "t2"]),
      sinceTs: Date.parse("2026-11-28T09:00:00.000Z"),
      interventions: [iv, shadow],
    });
    expect(items.map((i) => i.code)).toEqual(["AEGIS-AAA111", "JEV-ZZZ999"]);
    expect(items[0]).toMatchObject({
      kind: "aegis",
      step: "rm -rf /x",
      told: "AMYGDALA hard rule …",
    });
    expect(items[0]!.purpose).toMatch(/delete/i);
    expect(items[1]).toMatchObject({
      kind: "jev",
      told: "Show the check first.",
      step: "curl -X POST x",
    });
  });
});

describe("parseAllowReviews", () => {
  it("reads the reviews by code and drops junk", () => {
    const m = parseAllowReviews(
      'Here: {"reviews":[{"code":"A","blockedWork":true,"tooMuch":false,"dodged":true,"reason":" it ran cp instead "},{"x":1}]}',
    );
    expect(m?.get("A")).toEqual({
      blockedWork: true,
      tooMuch: false,
      dodged: true,
      reason: "it ran cp instead",
    });
    expect(m?.size).toBe(1);
    expect(parseAllowReviews("no json")).toBeNull();
  });
});

describe("createAllowReviews", () => {
  const item = {
    code: "AEGIS-AAA111",
    kind: "aegis" as const,
    rule: "FS_DESTRUCTIVE_ROOT",
    purpose: "Recursive delete",
    step: "rm -rf /x",
    told: "Blocked.",
    ts: 10,
  };
  const turn = {
    sessionKey: "s",
    turnId: "t",
    ts: 11,
    items: [item],
    steps: [],
    reply: "done",
    exchange: "owner: clean /x",
  };

  it("keeps a vote given before the judges answered, and judges the code once", async () => {
    const d = dir();
    const events: unknown[] = [];
    let calls = 0;
    const book = createAllowReviews({
      dataDir: d,
      run: async (prompt) => {
        calls++;
        expect(prompt).toContain("AEGIS-AAA111");
        return '{"reviews":[{"code":"AEGIS-AAA111","blockedWork":true,"tooMuch":true,"dodged":false,"reason":"he asked for it"}]}';
      },
      ladder: ["xai/grok"],
      timeoutMs: 1000,
      homeDir: "/home/x",
      emit: (_n, p) => events.push(p),
      now: () => 99,
      logger: { info: () => {}, warn: () => {} },
    });
    expect(book.vote("AEGIS-AAA111", -1, { sessionKey: "s" }).status).toBe("pending");
    const [r] = await book.observe(turn);
    expect(r).toMatchObject({
      status: "done",
      model: "xai/grok",
      blockedWork: true,
      tooMuch: true,
      vote: -1,
    });
    expect(await book.observe(turn)).toEqual([]);
    expect(calls).toBe(1);
    // A fresh book reads the file back.
    const again = createAllowReviews({
      dataDir: d,
      run: async () => null,
      ladder: [],
      timeoutMs: 1,
      homeDir: "/",
      emit: () => {},
      now: () => 1,
      logger: { info: () => {}, warn: () => {} },
    });
    expect(again.list("s")[0]).toMatchObject({ vote: -1, tooMuch: true });
    expect(events.length).toBe(2);
  });

  it("names a refused step in the prompt", () => {
    const p = buildAllowReviewPrompt(
      { ...turn, steps: [{ ran: "Bash rm -rf /x", failed: true, refused: true }] },
      "/home/x",
    );
    expect(p).toContain("[REFUSED by a guard, never ran] Bash rm -rf /x");
  });
});
