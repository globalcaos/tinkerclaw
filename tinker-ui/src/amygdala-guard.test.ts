/**
 * FORK 2026-11-28: every amygdala message opens to what it told the model and ends with a guard-change box; every Allow
 * button carries the judges' review of its guard and the owner's 👍/👎; the fact check's wake is a pink bubble.
 */
import { describe, expect, it, vi } from "vitest";
import { renderAllowBar } from "./amygdala-cards.js";
import {
  hookActionFrom,
  renderAmygdalaWake,
  renderHookBubble,
  wakeSummary,
} from "./amygdala-inline.js";
import type { InterventionView, JevDecision, StatusView } from "./amygdala-types.js";
import { createAmygdalaUi, type AmygdalaUiDeps } from "./amygdala-ui.js";

const TAB = "agent:main:tinker:tabX";
const status = (): StatusView => ({
  ts: 1000,
  state: "working",
  line: "Working",
  mode: "enforce",
  floorActive: true,
  seams: {
    prompt: { lastTs: 900 },
    pre: { lastTs: 990 },
    post: { lastTs: 990 },
    stop: { lastTs: null },
  },
  rules: { n: 47, version: 12 },
  judge: { lastMs: 280, errors: 0 },
  spendEurToday: 0,
  checksToday: 1,
  heldToday: 1,
  askedToday: 0,
  waitingForYou: 0,
  notesDropped: 0,
});
const dec: JevDecision = {
  id: "v1",
  ts: 10_000,
  sessionKey: TAB,
  turnId: `${TAB}#1`,
  stepLabel: "Bash scp paper.pdf host:/uploads/",
  seam: "pre-tool",
  questionId: "danger-level",
  questionName: "Danger level",
  version: 2,
  answer: 3,
  prob: 0.9,
  confidence: 0.9,
  cacheHit: false,
  latencyMs: 100,
  weak: false,
  codeDid: "proof",
  decisionId: "d1",
  degraded: false,
  enforced: true,
};
const iv: InterventionView = {
  id: "ivp",
  decisionId: "d1",
  ts: 10_000,
  sessionKey: TAB,
  turnId: `${TAB}#1`,
  kind: "proof",
  state: "open",
  title: "Proof asked before it runs",
  chips: [],
  cmd: "scp paper.pdf host:/uploads/",
  grant: "JEV-0A1B2C",
  told: "Show the owner what this uploads before it runs.",
};
const btn = (attrs: Record<string, string>): Element => {
  const el = document.createElement("button");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const userRow = (ts: number) => ({ role: "user", ts });

async function setup(reviews: unknown[] = []) {
  const calls: Array<[string, unknown]> = [];
  const sendPrompt = vi.fn(async () => {});
  const deps: AmygdalaUiDeps = {
    async req(method: string, params?: unknown) {
      calls.push([method, params]);
      if (method === "amygdala2.status") return status() as never;
      if (method === "amygdala2.feed")
        return { status: status(), decisionEvents: [dec], interventions: [iv] } as never;
      if (method === "amygdala2.allowReviews") return { ok: true, reviews } as never;
      if (method === "amygdala2.guardVote")
        return {
          ok: true,
          review: {
            id: "JEV-0A1B2C",
            code: "JEV-0A1B2C",
            status: "pending",
            vote: (params as { value: number }).value,
          },
        } as never;
      return { ok: true } as never;
    },
    tabKey: () => TAB,
    now: () => 50_000,
    repaintChat: vi.fn(),
    repaintPanel: vi.fn(),
    setComposerText: vi.fn(),
    notify: vi.fn(),
    sendPrompt,
  };
  const ui = createAmygdalaUi(deps);
  await ui.onConnected();
  ui.afterRun(userRow(9_000), userRow(20_000)); // loads the tab
  await new Promise((r) => setTimeout(r, 0));
  return { ui, calls, sendPrompt };
}

describe("hook bubbles open to what the agent was told", () => {
  it("keeps the hook's words and shows them, the rule and the guard box when opened", () => {
    const a = hookActionFrom({
      id: "hook-1",
      ts: 10,
      tool: "Bash",
      decision: "deny",
      rule: "FS_FORMAT",
      enforced: true,
      said: "AMYGDALA hard rule (AEGIS) [FS_FORMAT]: Filesystem format command. Blocked.",
    })!;
    expect(a.said).toContain("Blocked.");
    const shut = renderHookBubble(a, { focused: false, open: false });
    expect(shut).not.toContain("amy-told");
    const open = renderHookBubble(a, {
      focused: false,
      open: true,
      rule: {
        id: "FS_FORMAT",
        explanation: "Filesystem format command",
        says: "That wipes a disk.",
        ask: "Allow?",
        file: "/x/rules.ts",
      },
      draft: "only on USB sticks",
    });
    expect(open).toContain("Told the agent");
    expect(open).toContain("Filesystem format command. Blocked.");
    expect(open).toContain('class="amy-guard-input"');
    expect(open).toContain('value="only on USB sticks"');
    expect(open).toContain('data-file="/x/rules.ts"');
  });
});

describe("the fact check's wake", () => {
  const body =
    'Your last reply stated as fact what the evidence of that task does not carry: "I cannot reach NX2." (the evidence shows less than that). Check it.';
  it("sums up to the quoted statement and the judge's reason", () => {
    expect(wakeSummary(body)).toEqual({
      line: "Checked as fact: “I cannot reach NX2.”",
      why: "the evidence shows less than that",
    });
  });
  it("is drawn like Jev's own bubbles: one short line, the judge's chip, a caret; opened, the whole text", () => {
    const shut = renderAmygdalaWake({ body, idx: 4, key: "u1" });
    expect(shut).toMatch(/^<div class="amy-inline" data-amy-bubble="wake:u1"/);
    expect(shut).not.toContain("msg ");
    expect(shut).toContain('data-amy-act="amy-detail" data-action="wake:u1"');
    expect(shut).toContain('<span class="amy-jline">Asked to check a claim stated as fact</span>');
    expect(shut).toContain("Claude: the evidence shows less than that");
    expect(shut).toContain("▸");
    expect(shut).not.toContain("Check it.");
    const open = renderAmygdalaWake({ body, idx: 4, key: "u1", open: true });
    expect(open).toContain("Checked as fact: “I cannot reach NX2.”");
    expect(open).toContain("Check it.");
    expect(open).toContain('data-amy-guard-key="wake:u1"');
  });
});

describe("the Allow bar's review and thumbs", () => {
  it("draws the judge's three answers and the thumbs", () => {
    const html = renderAllowBar(
      [{ code: "A1", ask: "Allow?", what: "x" }],
      new Set(),
      true,
      () => ({
        id: "A1",
        code: "A1",
        rule: "r",
        kind: "aegis",
        sessionKey: TAB,
        turnId: "t",
        ts: 1,
        status: "done",
        judge: "Grok",
        blockedWork: true,
        tooMuch: false,
        dodged: true,
        reason: "He asked for the format.",
        vote: -1,
      }),
    );
    expect(html).toContain("Grok");
    expect(html).toContain("blocked your work");
    expect(html).toContain("fair guard");
    expect(html).toContain("agent dodged it");
    expect(html).toContain("He asked for the format.");
    expect(html).toMatch(/amy-guard-vote amy-voted[^>]*data-value="0"[^>]*>👎/);
  });
  it("says the review will come while the reply runs, and draws nothing extra without reviews", () => {
    const items = [{ code: "A1", ask: "Allow?", what: "x" }];
    expect(renderAllowBar(items, new Set(), true, () => undefined)).toContain(
      "reviews this guard when the reply ends",
    );
    expect(renderAllowBar(items, new Set())).not.toContain("amy-guard-vote");
  });
});

describe("the UI wiring", () => {
  it("shows a loaded review under the Allow and sends a vote", async () => {
    const { ui, calls } = await setup([
      {
        id: "JEV-0A1B2C",
        code: "JEV-0A1B2C",
        rule: "r",
        kind: "jev",
        sessionKey: TAB,
        turnId: "t",
        ts: 1,
        status: "done",
        model: "xai/grok-4.7",
        tooMuch: true,
        reason: "nothing at risk",
      },
    ]);
    const html = ui.afterRun(userRow(9_000), userRow(20_000));
    expect(html).toContain("Grok");
    expect(html).toContain("too much");
    await ui.handleClick(
      btn({ "data-amy-act": "guard-vote", "data-code": "JEV-0A1B2C", "data-value": "-1" }),
    );
    expect(calls).toContainEqual([
      "amygdala2.guardVote",
      { code: "JEV-0A1B2C", value: -1, sessionKey: TAB },
    ]);
    expect(ui.afterRun(userRow(9_000), userRow(20_000))).toContain("amy-guard-vote amy-voted");
  });

  it("a live review event lands on its Allow row", async () => {
    const { ui } = await setup();
    ui.onEvent("amygdala2.allowReview", {
      id: "JEV-0A1B2C",
      code: "JEV-0A1B2C",
      rule: "r",
      kind: "jev",
      sessionKey: TAB,
      turnId: "t",
      ts: 1,
      status: "done",
      model: "copilot/m365",
      dodged: true,
      reason: "it used cp",
    });
    expect(ui.afterRun(userRow(9_000), userRow(20_000))).toContain("agent dodged it");
  });

  it("an opened Jev bubble shows what it told the agent, and its box sends the change as a prompt", async () => {
    const { ui, sendPrompt } = await setup();
    const key = /data-amy-act="jev-act-detail" data-action="([^"]+)"/.exec(
      ui.afterRun(userRow(9_000), userRow(20_000)),
    )![1]!;
    await ui.handleClick(btn({ "data-amy-act": "jev-act-detail", "data-action": key }));
    const opened = ui.afterRun(userRow(9_000), userRow(20_000));
    expect(opened).toContain("Show the owner what this uploads before it runs.");
    expect(opened).toContain(`data-amy-guard-key="${key}"`);
    ui.guardDraft(key, "ask only for public hosts");
    await ui.handleClick(
      btn({
        "data-amy-act": "guard-change",
        "data-key": key,
        "data-name": "Danger level",
        "data-file": "",
      }),
    );
    expect(sendPrompt).toHaveBeenCalledWith(
      'Change the amygdala guard "Danger level": ask only for public hosts',
    );
    expect(ui.guardDraft(key)).toBe("");
  });
});
