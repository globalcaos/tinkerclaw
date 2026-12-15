import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { promptAuthorOf } from "./chat-units.js";
import { parseReminder, reminderLineHtml } from "./reminder-line.js";

// FORK 2026-12-12 (mega-chat reminder): the reminder's line. Invented paths and steps only.
const BODY = [
  "2 dropped asks",
  "Prompt file: /home/someone/.openclaw/data/megachat-reminder.md",
  "",
  "Reminder: finish the open asks.",
  "",
  "Steps to look at (card · step · level · quiet):",
  "- t-abc123 · s2 · red · 3 h · water the ferns",
].join("\n");

const fold = (key: string) => (key ? ` data-fold-key="${key}"` : "");

describe("parseReminder", () => {
  it("takes the headline from the first line and the path from Prompt file:", () => {
    expect(parseReminder("⏰ Reminder", BODY)).toEqual({
      headline: "2 dropped asks",
      path: "/home/someone/.openclaw/data/megachat-reminder.md",
    });
  });

  it("has no path when no Prompt file: line", () => {
    expect(parseReminder("⏰ Reminder", "1 dropped ask\n\nbody")).toEqual({
      headline: "1 dropped ask",
      path: null,
    });
  });

  it("is null for another label", () => {
    expect(parseReminder("⏳ Longjob", BODY)).toBeNull();
    expect(parseReminder("Reminder", BODY)).toBeNull();
    expect(parseReminder("⏰ Reminders-ish", BODY)).toBeNull();
  });
});

describe("reminderLineHtml", () => {
  const base = {
    idx: 7,
    uid: "u1",
    headline: "2 dropped asks",
    path: "/tmp/r.md",
    bodyHtml: "<p>sent</p>",
    foldAttrs: fold,
  };

  it("draws the design's markup", () => {
    expect(reminderLineHtml(base)).toBe(
      `<div class="msg user msg-agent msg-longjob-line msg-reminder-line" data-msg-idx="7">` +
        `<span class="msg-agent-badge">⏰ Reminder</span>` +
        `<span class="msg-longjob-headline">· 2 dropped asks</span>` +
        `<code class="fs-link user-prompt-link" data-path="/tmp/r.md" title="Open /tmp/r.md">📝 prompt ↗</code>` +
        `<details class="msg-system-auto-detail" data-fold-key="rm:u1">` +
        `<summary>show what was sent to the model</summary>` +
        `<div class="msg-system-auto-body"><p>sent</p></div></details></div>`,
    );
  });

  it("draws no link without a path, and no fold key without a uid", () => {
    const html = reminderLineHtml({ ...base, path: null, uid: "" });
    expect(html).not.toContain("fs-link");
    expect(html).toContain(`<details class="msg-system-auto-detail">`);
  });

  it("escapes an HTML-looking headline and path", () => {
    const html = reminderLineHtml({
      ...base,
      headline: `<img src=x onerror="alert(1)">`,
      path: `/tmp/a"><b>.md`,
    });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("· &lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain(`data-path="/tmp/a&quot;&gt;&lt;b&gt;.md"`);
  });
});

describe("the mega-chat units", () => {
  it("count the reminder as another's prompt, not the owner's", () => {
    const row = { role: "user", content: `⟦AGENT:⏰ Reminder⟧ ${BODY}` };
    expect(promptAuthorOf(row, (m) => (m as { content: string }).content)?.by).toBe("other");
  });
});

describe("the reminder line's style", () => {
  it("never lets the chat column shrink it (overflow: hidden makes its min height 0)", () => {
    const srcRoot = ["tinker-ui/src", "src"]
      .map((p) => join(process.cwd(), p))
      .find((p) => existsSync(join(p, "styles/base.css")));
    const css = srcRoot ? readFileSync(join(srcRoot, "styles/base.css"), "utf8") : "";
    const rule =
      /\.msg\.user\.msg-agent\.msg-longjob-line\.msg-reminder-line \{([^}]*)\}/.exec(css)?.[1] ??
      "";
    expect(rule).toContain("overflow: hidden");
    expect(rule).toContain("flex-shrink: 0");
  });
});
