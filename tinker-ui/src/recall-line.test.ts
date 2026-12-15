import { describe, expect, it, vi } from "vitest";
import {
  cronLineHtml,
  parseCronPrompt,
  parseRecallSwitch,
  recallHint,
  recallLineHtml,
  recallRestText,
  recallSwitchHtml,
  recallSwitches,
  splitRecallPack,
  type RecallSwitchState,
} from "./recall-line.js";

// FORK 2026-12-13 (recall line): invented text, shaped like the stored turns DESIGN.md measured.
const PACK =
  "## Retrieved Memory Context\n\n## Retrieved Context\n" +
  "[2026-12-06T07:37:17] [agent_message] The fern bed was watered at noon.\n" +
  "[2026-12-07T09:12:03] [user_message] Remind me about the bike tyres.\n\n" +
  "## From the Shared Memory Bank\n\n(memory files and notes every session shares)\n" +
  "[2026-12-08T10:00:00] [system_event] Bank note about a red kettle.";
const HUMOR = '## Humor: the purple line only\n\n- "The kettle sings in B flat." → unobserved';
const UUID = "0f3c2a9e-1b2d-4c5e-8f70-a1b2c3d4e5f6";

describe("splitRecallPack", () => {
  it("cuts at the delivery stamp: pack before, the stamp line on in rest", () => {
    const s = splitRecallPack(
      `${PACK}\n\n${HUMOR}\n\n[Sat 2026-12-12 20:43 GMT+1] where are the tyres?`,
    );
    expect(s).toEqual({
      lead: "",
      pack: `${PACK}\n\n${HUMOR}`,
      rest: "[Sat 2026-12-12 20:43 GMT+1] where are the tyres?",
      items: 3,
      recall: true,
    });
    expect(recallRestText(s!)).toBe("where are the tyres?");
  });

  it("cuts at a cron mark, with the humour block between pack and mark kept in the pack", () => {
    const s = splitRecallPack(
      `${PACK}\n\n${HUMOR}\n\n[cron:${UUID} Morning fern check] Look at the ferns.\nThen report.`,
    );
    expect(s!.pack.endsWith(HUMOR)).toBe(true);
    expect(s!.rest).toBe(`[cron:${UUID} Morning fern check] Look at the ferns.\nThen report.`);
    expect(recallRestText(s!)).toBe(s!.rest);
  });

  it("cuts at the LAST seam line, so an old pack quoting a stamp stays inside", () => {
    const nested =
      `${PACK}\n[2026-12-12T04:40:49] [user_message] ## Retrieved Memory Context\n` +
      "[Fri 2026-12-11 08:00 GMT+1] an old prompt quoted in memory\n" +
      `[cron:${UUID} Old job] quoted too\n\n${HUMOR}\n\n` +
      "[Sat 2026-12-12 21:02 GMT+1] the real prompt";
    const s = splitRecallPack(nested)!;
    expect(s.rest).toBe("[Sat 2026-12-12 21:02 GMT+1] the real prompt");
    expect(s.pack).toContain("an old prompt quoted in memory");
    expect(s.items).toBe(4);
  });

  it("drops the Queued lead and keeps it for the rest", () => {
    const lead = "[Queued user message that arrived while the previous turn was still active]";
    const s = splitRecallPack(`${lead}\n${PACK}\n\n[Sun 2026-12-13 09:01 GMT+1] and the kettle?`)!;
    expect(s.lead).toBe(lead);
    expect(s.pack).toBe(PACK);
    expect(recallRestText(s)).toBe(`${lead}\nand the kettle?`);
  });

  it("no seam: the whole text is the pack and rest is empty", () => {
    const s = splitRecallPack(`  ${PACK}\n\n${HUMOR}`)!;
    expect(s.rest).toBe("");
    expect(s.pack).toBe(`${PACK}\n\n${HUMOR}`);
    expect(recallRestText(s)).toBe("");
  });

  it("counts 0 items for the shared bank head with no entry lines", () => {
    const s = splitRecallPack(
      "## From the Shared Memory Bank\n\n(notes)\n[Sat 2026-12-12 20:43 GMT+1] hi",
    )!;
    expect(s.items).toBe(0);
  });

  it("is null without a pack head", () => {
    expect(splitRecallPack("## From my notes\n[Sat 2026-12-12 20:43 GMT+1] hello")).toBeNull();
    expect(splitRecallPack("[Sat 2026-12-12 20:43 GMT+1] ## Retrieved Memory Context")).toBeNull();
  });

  // FORK 2026-12-13 (standing jobs): recall off leaves the humour block first; it is turn context, cut the same way.
  it("cuts a humour-only preamble at the cron mark, with recall false and no items", () => {
    const s = splitRecallPack(`${HUMOR}\n\n[cron:${UUID} Morning fern check] Look at the ferns.`)!;
    expect(s).toEqual({
      lead: "",
      pack: HUMOR,
      rest: `[cron:${UUID} Morning fern check] Look at the ferns.`,
      items: 0,
      recall: false,
    });
  });

  it("cuts a humour-only preamble at the delivery stamp of his prompt", () => {
    const s = splitRecallPack(`${HUMOR}\n\n[Sun 2026-12-13 12:44 GMT+1] where is the kettle?`)!;
    expect(s.recall).toBe(false);
    expect(recallRestText(s)).toBe("where is the kettle?");
  });

  // FORK 2026-12-14 (green announce rows): the announce turn opens with Jev's advice tag, then the humour block.
  it("cuts an advice-led preamble at the stamp of an announce turn", () => {
    const adv = '<recipe_advice source="Jev">Use: conversation-loop · source: Jev</recipe_advice>';
    const s = splitRecallPack(
      `${adv}\n\n${HUMOR}\n\n[Mon 2026-12-14 00:34 GMT+1] Agent-to-agent announce step.`,
    )!;
    expect(s.recall).toBe(false);
    expect(recallRestText(s)).toBe("Agent-to-agent announce step.");
    expect(splitRecallPack(`${adv}\n\nno stamp here`)).toBeNull();
  });

  it("leaves a humour-only text whole when no seam follows", () => {
    expect(splitRecallPack(`${HUMOR}\n\nno stamp here`)).toBeNull();
  });

  it("does not take a mid-line stamp or a short cron id as the seam", () => {
    const s = splitRecallPack(
      `${PACK}\nsee [Sat 2026-12-12 20:43 GMT+1] inline\n[cron:abc job] no`,
    )!;
    expect(s.rest).toBe("");
  });
});

describe("parseCronPrompt", () => {
  it("reads the job name and body", () => {
    expect(
      parseCronPrompt(`[cron:${UUID} Morning fern check] Look at the ferns.\nThen report.`),
    ).toEqual({
      job: "Morning fern check",
      body: "Look at the ferns.\nThen report.",
    });
  });
  it("names an unnamed job by its uuid", () => {
    expect(parseCronPrompt(`[cron:${UUID}] body`)).toEqual({ job: UUID, body: "body" });
  });
  it("is null for anything else", () => {
    expect(parseCronPrompt("[Sat 2026-12-12 20:43 GMT+1] hi")).toBeNull();
    expect(parseCronPrompt("I set up [cron:x] yesterday")).toBeNull();
  });
});

const fold = (key: string) => (key ? ` data-fold-key="${key}"` : "");

describe("recallLineHtml", () => {
  const base = {
    idx: 3,
    uid: "u9",
    items: 3,
    source: "/tmp/README.md",
    packHtml: "<p>p</p>",
    foldAttrs: fold,
  };
  it("draws the design's markup", () => {
    expect(recallLineHtml(base)).toBe(
      `<div class="msg user msg-agent msg-longjob-line msg-recall-line" data-msg-idx="3">` +
        `<span class="msg-agent-badge">🧠 Memory recall</span>` +
        `<span class="msg-longjob-headline">· 3 items</span>` +
        `<code class="fs-link user-prompt-link" data-path="/tmp/README.md" title="Open /tmp/README.md">📝<span class="recall-src-word"> source</span> ↗</code>` +
        `<details class="msg-system-auto-detail" data-fold-key="rc:u9">` +
        `<summary>show what was sent to the model</summary>` +
        `<div class="msg-system-auto-body"><p>p</p></div></details></div>`,
    );
  });
  it("says shared bank for 0 items, 1 item singular, no link before the source is known", () => {
    expect(recallLineHtml({ ...base, items: 0 })).toContain("· shared bank");
    expect(recallLineHtml({ ...base, items: 1 })).toContain("· 1 item<");
    expect(recallLineHtml({ ...base, source: "" })).not.toContain("fs-link");
  });
  it("escapes the source path", () => {
    const html = recallLineHtml({ ...base, source: `/tmp/a"><b>.md` });
    expect(html).not.toContain("<b>");
    expect(html).toContain(`data-path="/tmp/a&quot;&gt;&lt;b&gt;.md"`);
  });
});

describe("cronLineHtml", () => {
  it("draws the cron line with an escaped job name", () => {
    expect(
      cronLineHtml({ idx: 4, uid: "c1", job: "<i>x</i>", bodyHtml: "<p>b</p>", foldAttrs: fold }),
    ).toBe(
      `<div class="msg user msg-agent msg-longjob-line msg-cron-line" data-msg-idx="4">` +
        `<span class="msg-agent-badge">⏱ Cron</span>` +
        `<span class="msg-longjob-headline">· &lt;i&gt;x&lt;/i&gt;</span>` +
        `<details class="msg-system-auto-detail" data-fold-key="cr:c1">` +
        `<summary>show what was sent to the model</summary>` +
        `<div class="msg-system-auto-body"><p>b</p></div></details></div>`,
    );
  });
});

const ON: RecallSwitchState = {
  global: true,
  chat: null,
  on: true,
  file: "/tmp/recall-switch.json",
  source: "/tmp/README.md",
};

describe("the switch markup", () => {
  it("parses the gateway's answer", () => {
    expect(parseRecallSwitch({ ok: true, ...ON })).toEqual(ON);
    expect(parseRecallSwitch({ ok: false, error: "bad" })).toBeNull();
    expect(parseRecallSwitch(null)).toBeNull();
  });
  it("draws the one Auto-remind toggle: no word, the settings file in its hint", () => {
    const html = recallSwitchHtml({ id: "chat-head-recall", state: ON });
    expect(html).toContain(`class="area-remind recall-switch"`);
    expect(html).toContain(
      `role="switch" id="chat-head-recall" data-recall-scope="chat" aria-label="Auto-remind"`,
    );
    expect(html).toContain(" checked>");
    expect(html).not.toContain("🧠");
    expect(html).not.toContain("area-remind-label");
    expect(html).toContain(
      `data-hint="Auto-remind: memory recall in this chat is on · settings file /tmp/recall-switch.json"`,
    );
  });
  it("is off and disabled while unread and when global is off", () => {
    expect(recallSwitchHtml({ id: "x", state: null })).toContain(" disabled>");
    const off = { ...ON, global: false, on: false };
    const html = recallSwitchHtml({ id: "x", state: off });
    expect(html).not.toContain(" checked");
    expect(html).toContain(" disabled>");
    expect(recallHint(off)).toBe(
      "Auto-remind: memory recall is off for every chat · settings file /tmp/recall-switch.json",
    );
  });
  it("carries phone-recall on the phone", () => {
    const html = recallSwitchHtml({ id: "phone-recall", state: ON, phone: true });
    expect(html).toContain("recall-switch phone-recall");
  });
  it("the 🧠 line's fold holds no switch row any more", () => {
    const html = recallLineHtml({
      idx: 1,
      uid: "u",
      items: 2,
      source: "",
      packHtml: "<p>p</p>",
      foldAttrs: fold,
    });
    expect(html).not.toContain("data-recall-scope");
  });
});

describe("recallSwitches", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  it("reads once per chat open and caches per sessionKey and the source", async () => {
    const req = vi.fn(async () => ({ ok: true, ...ON }));
    const changed = vi.fn();
    const sw = recallSwitches({ req, changed });
    sw.viewing("agent:main:a");
    sw.viewing("agent:main:a");
    await flush();
    expect(req).toHaveBeenCalledTimes(1);
    expect(req).toHaveBeenCalledWith("recall.switch.get", { sessionKey: "agent:main:a" });
    expect(sw.stateOf("agent:main:a")).toEqual(ON);
    expect(sw.source()).toBe("/tmp/README.md");
    sw.viewing("agent:main:b");
    sw.viewing("agent:main:a");
    await flush();
    expect(req).toHaveBeenCalledTimes(3);
  });

  it("draws a chat change at once and keeps the gateway's answer", async () => {
    let resolve: (v: unknown) => void = () => {};
    const req = vi.fn((m: string) =>
      m === "recall.switch.get"
        ? Promise.resolve({ ok: true, ...ON })
        : new Promise((r) => (resolve = r)),
    );
    const sw = recallSwitches({ req, changed: () => {} });
    sw.viewing("k");
    await flush();
    const done = sw.set("chat", "k", false);
    expect(sw.stateOf("k")).toMatchObject({ chat: false, on: false });
    expect(req).toHaveBeenLastCalledWith("recall.switch.set", {
      scope: "chat",
      sessionKey: "k",
      on: false,
    });
    resolve({ ok: true, ...ON, chat: false, on: false });
    expect(await done).toBe(true);
    expect(sw.stateOf("k")).toMatchObject({ chat: false, on: false });
  });

  it("puts a change back when the call fails", async () => {
    const failed = vi.fn();
    const req = vi.fn(async (m: string) => {
      if (m === "recall.switch.get") return { ok: true, ...ON };
      throw new Error("disconnected");
    });
    const sw = recallSwitches({ req, changed: () => {}, failed });
    sw.viewing("k");
    await flush();
    expect(await sw.set("chat", "k", false)).toBe(false);
    expect(sw.stateOf("k")).toEqual(ON);
    expect(failed).toHaveBeenCalledOnce();
  });

  it("global off turns every cached chat off; a chat's own off survives global on", async () => {
    const answers: Record<string, unknown> = {
      a: { ok: true, ...ON },
      b: { ok: true, ...ON, chat: false, on: false },
    };
    const req = vi.fn(async (m: string, p: { sessionKey?: string; on?: boolean }) =>
      m === "recall.switch.get"
        ? answers[p.sessionKey!]
        : { ok: true, ...ON, global: p.on, on: !!p.on },
    );
    const changed = vi.fn();
    const sw = recallSwitches({ req, changed });
    sw.viewing("a");
    await flush();
    sw.viewing("b");
    await flush();
    await sw.set("global", "a", false);
    expect(req).toHaveBeenLastCalledWith("recall.switch.set", {
      scope: "global",
      on: false,
      sessionKey: "a",
    });
    expect(sw.stateOf("a")).toMatchObject({ global: false, on: false });
    expect(sw.stateOf("b")).toMatchObject({ global: false, on: false });
    expect(sw.globalState()?.global).toBe(false);
    expect(changed).toHaveBeenCalledWith(null);
    await sw.set("global", "a", true);
    expect(sw.stateOf("a")).toMatchObject({ on: true });
    expect(sw.stateOf("b")).toMatchObject({ global: true, chat: false, on: false });
  });
});
