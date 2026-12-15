import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import { markTapped } from "../../src/shared/tap-marker.js";
import { buildChatUnits, type ChatUnitDeps } from "./chat-units.js";
import { drawChoicesBlocks } from "./choices-block.js";

// FORK 2026-12-06 (choice buttons) — a reply's choices block is live until the owner's next prompt, then answered by it.

type Row = Record<string, unknown>;

const md = MarkdownIt({ html: false, linkify: true, breaks: true });
drawChoicesBlocks(md);

const textOf = (msg: unknown): string | null => {
  const c = (msg as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return c.find((b) => b.type === "text")?.text ?? null;
};
const user = (uid: string, text: string, extra: Row = {}): Row => ({
  role: "user",
  _uid: uid,
  content: [{ type: "text", text }],
  ...extra,
});
const say = (uid: string, text: string, extra: Row = {}): Row => ({
  role: "assistant",
  _uid: uid,
  content: [{ type: "text", text }],
  ...extra,
});

function deps(over: Partial<ChatUnitDeps> = {}): ChatUnitDeps {
  return {
    renderMsg: (msg) => {
      const m = msg as Row;
      return `<div class="msg ${String(m.role)}" data-uid="${String(m._uid)}">${md.render(textOf(m) ?? "")}</div>`;
    },
    extractUserText: textOf,
    expandedTools: new Set(),
    streamRunId: null,
    streamMsgUid: null,
    esc: (s) => s,
    skillNoticesHtmlAfter: () => "",
    renderThinkingIndicator: () => "",
    queuedRows: () => [],
    ...over,
  };
}

const ASK =
  "Ready to merge.\n\n```choices\n? Merge the branch now?\n* Merge now => Merge feat/x into develop now\nWait for the tests\nNo\n```";

const unitOf = (rows: Row[], uid: string, over: Partial<ChatUnitDeps> = {}): string =>
  buildChatUnits(rows, deps(over)).find((u) => u.key === `u:${uid}`)?.html ?? "";

describe("buildChatUnits — choices blocks", () => {
  it("live at the end of the chat: buttons enabled", () => {
    const html = unitOf([user("u1", "can we merge?"), say("a1", ASK)], "a1");
    expect(html).toContain('<div class="choices choices--live" data-choices>');
    expect(html).not.toContain("disabled");
  });

  it("answered by the text a tap sends: that button chosen, all disabled", () => {
    const rows = [
      user("u1", "can we merge?"),
      say("a1", ASK),
      user("u2", "Merge feat/x into develop now"),
    ];
    const html = unitOf(rows, "a1");
    expect(html).toContain("choices--answered");
    expect(html.match(/ disabled>/g)).toHaveLength(3);
    expect(html).toMatch(
      /choice-btn--rec choice-btn--chosen"[^>]*aria-pressed="true" disabled>Merge now</,
    );
  });

  // FORK 2026-12-13 (tap marker): the tap's prompt opens with its marker line, and the store keeps the gateway's stamp.
  it("answered by a tap-marked prompt as stored: the tapped button is chosen", () => {
    const sent = markTapped("Merge now", "Merge feat/x into develop now");
    for (const stored of [sent, `[Sun 2026-12-13 14:21 GMT+1] ${sent}`]) {
      const rows = [user("u1", "can we merge?"), say("a1", ASK), user("u2", stored)];
      const html = unitOf(rows, "a1");
      expect(html, stored).toContain("choices--answered");
      expect(html, stored).toMatch(
        /choice-btn--rec choice-btn--chosen"[^>]*aria-pressed="true" disabled>Merge now</,
      );
    }
  });

  it("answered by other typing: all inert, none chosen", () => {
    const html = unitOf(
      [user("u1", "can we merge?"), say("a1", ASK), user("u2", "hold on, one more fix first")],
      "a1",
    );
    expect(html).toContain("choices--answered");
    expect(html).not.toContain("choice-btn--chosen");
    expect(html.match(/ disabled>/g)).toHaveLength(3);
  });

  it("a row an agent or the gateway wrote is not his answer: still live after it", () => {
    for (const later of [
      "⟦AGENT:📿 Loop⟧ keep going with the plan",
      "[System] The gateway restarted and interrupted your previous turn.",
      '<cross-session-message from-name="tab b">hello</cross-session-message>',
    ]) {
      const html = unitOf([user("u1", "can we merge?"), say("a1", ASK), user("u2", later)], "a1");
      expect(html, later).toContain("choices--live");
    }
    // …and his own prompt after the agent's row answers it.
    const html = unitOf(
      [
        user("u1", "can we merge?"),
        say("a1", ASK),
        user("u2", "⟦AGENT:📿 Loop⟧ keep going"),
        say("a2", "ok"),
        user("u3", "wait for the tests"),
      ],
      "a1",
    );
    expect(html).toContain('data-choice-send="Wait for the tests" aria-pressed="true" disabled>');
  });

  it("a prompt still in the queue answers the block", () => {
    const queued = [user("q1", "No", { _promptState: "behind" })];
    const html = unitOf([user("u1", "can we merge?"), say("a1", ASK)], "a1", {
      queuedRows: () => queued,
    });
    expect(html).toContain('data-choice-send="No" aria-pressed="true" disabled>No</button>');
  });

  it("an agent's prompt in the queue does not answer it", () => {
    const queued = [user("q1", "⟦AGENT:x⟧ No")];
    const html = unitOf([user("u1", "can we merge?"), say("a1", ASK)], "a1", {
      queuedRows: () => queued,
    });
    expect(html).toContain("choices--live");
  });

  it("reload: the same transcript draws the same units, with nothing stored", () => {
    const rows = () => [
      user("u1", "can we merge?"),
      say("a1", ASK),
      user("u2", "merge feat/x into develop now"),
      say("a2", ASK),
    ];
    const first = buildChatUnits(rows(), deps());
    const again = buildChatUnits(rows(), deps());
    expect(again).toEqual(first);
    expect(first.find((u) => u.key === "u:a1")?.html).toContain("choice-btn--chosen");
    expect(first.find((u) => u.key === "u:a2")?.html).toContain("choices--live");
  });

  it("two blocks in one message: each marks its own match", () => {
    const two =
      "```choices\n? Merge?\nYes\nNo\n```\n\nand\n\n```choices\n? Deploy?\nNo\nLater\n```";
    const html = unitOf([user("u1", "go"), say("a1", two), user("u2", "no")], "a1");
    expect(html.match(/choices--answered/g)).toHaveLength(2);
    expect(html.match(/choice-btn--chosen/g)).toHaveLength(2);
  });

  it("a row with no block, and an owner prompt that holds one, keep renderMsg's HTML", () => {
    const rows = [user("u1", "```choices\nA\nB\n```"), say("a1", "plain answer")];
    const d = deps();
    const units = buildChatUnits(rows, d);
    expect(units.find((u) => u.key === "u:a1")?.html).toBe(
      d.renderMsg(rows[1], 1, false, new Map(), new Map()),
    );
    expect(units.find((u) => u.key === "u:u1")?.html).toContain(
      '<div class="choices" data-choices>',
    );
    expect(units.find((u) => u.key === "u:u1")?.html).toContain(" disabled>");
  });

  it("a block folded into a Reasoning group is settled too, and its group repaints when he answers", () => {
    const run = (): Row[] => [
      user("u1", "go"),
      {
        role: "assistant",
        _uid: "a1",
        content: [
          { type: "text", text: "```choices\nA\nB\n```" },
          { type: "tool_use", id: "t1", name: "read", input: {} },
        ],
      },
      {
        role: "user",
        _uid: "r1",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
      },
      say("a2", "the answer, longer than the narration above it, which is long enough"),
    ];
    const group = (rows: Row[]) =>
      buildChatUnits(rows, deps()).find((u) => u.key.startsWith("g:"))?.html ?? "";
    expect(group(run())).toContain("choices--live");
    const answered = group([...run(), user("u2", "B")]);
    expect(answered).toContain("choice-btn--chosen");
    expect(answered).not.toBe(group(run()));
  });

  it("the streaming reply: an open fence is the pending pill, a closed one is live", () => {
    const live = { streamRunId: "run1", streamMsgUid: "a1" };
    const open = unitOf(
      [user("u1", "go"), say("a1", "```choices\nA\nB", { _temporary: true })],
      "a1",
      live,
    );
    expect(open).toContain("choices--pending");
    expect(open).not.toContain("<button");
    const closed = unitOf(
      [user("u1", "go"), say("a1", "```choices\nA\nB\n```", { _temporary: true })],
      "a1",
      live,
    );
    expect(closed).toContain("choices--live");
  });
});
