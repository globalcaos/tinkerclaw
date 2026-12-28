import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// FORK 2026-12-06 (choice buttons) — the tap path lives in app.ts, which a test cannot import, so this
// reads its source (same method as panels/context-buttons.test.ts). Proves the call shape: the tap is
// an owner prompt sent through send(), and with `keepDraft` send() never writes his box or saved draft.
describe("app.ts sends a choice tap as the owner's prompt and keeps his draft (source check)", () => {
  // Resolved from the run root, NOT from import.meta.url: under jsdom that is an http:// URL.
  const srcRoot = ["tinker-ui/src", "src"]
    .map((p) => join(process.cwd(), p))
    .find((p) => existsSync(join(p, "app.ts")));
  const raw = srcRoot ? readFileSync(join(srcRoot, "app.ts"), "utf8") : "";
  // Line comments stripped, so a comment can neither satisfy nor break an assertion.
  const app = raw.replace(/\/\/.*$/gm, "");
  const slice = (from: string, to: string): string => {
    const i = app.indexOf(from);
    return i < 0 ? "" : app.slice(i, app.indexOf(to, i));
  };

  it("finds app.ts", () => {
    expect(srcRoot, `app.ts not found from ${process.cwd()}`).toBeTruthy();
  });

  it("the choices fence is drawn on the chat's markdown parser", () => {
    expect(app).toContain("drawChoicesBlocks(mdParser);");
  });

  it("sendOwnerTap raises the owner-intent flag and sends with keepDraft, nothing else", () => {
    const fn = slice("function sendOwnerTap(", "\n}\n");
    expect(fn).toContain(
      "composerSendArmed = true;\n  return send(text, undefined, undefined, true);",
    );
    expect(app).toMatch(/async function send\([^)]*keepDraft = false,?\s*\)/);
  });

  it("the click delegate sends a live button of the chat feed, through sendOwnerTap only", () => {
    const h = slice('closest(\n      ".choice-btn",', "\n  });\n");
    expect(h).toContain("btn.disabled ||");
    expect(h).toContain('!btn.closest("#messages") ||');
    expect(h).toContain("sendOwnerTap(markTapped(label || text, text))");
    expect(h).not.toMatch(/\breq\(|\bsend\(|sendFromComposer\(/);
  });

  // Review round 1: a card's hand-written button, a copy of the inert block, and a command never send.
  it("the delegate takes only a button of the page's own live block, outside any html-render card", () => {
    const h = slice('closest(\n      ".choice-btn",', "\n  });\n");
    const gate = h.slice(0, h.indexOf("ev.preventDefault();"));
    expect(gate).toContain('!btn.closest(".choices.choices--live[data-choices]") ||');
    expect(gate).toContain('btn.closest(".chat-html-inline") ||');
    expect(gate).toMatch(
      /if \(isCommandLikeChoice\(text\)\) \{\s*console\.warn\("\[choices\] refused a command-shaped option"\);\s*return;\s*\}/,
    );
    expect(h.indexOf("isCommandLikeChoice(text)")).toBeLessThan(
      h.indexOf("sendOwnerTap(markTapped(label || text, text))"),
    );
  });

  it("every inline html-render card is cleaned with the options that forbid the choice attributes", () => {
    const fn = slice("function htmlRenderInline(", "\n}\n");
    expect(fn).toContain("DOMPurify.sanitize(rawHtml, HTML_CARD_PURIFY)");
    expect(app.match(/DOMPurify\.sanitize\(/g)).toHaveLength(1);
  });

  it("with keepDraft, send() writes neither the box nor the saved draft", () => {
    const body = slice("async function send(", "\nfunction retryProvider(");
    expect(body.length).toBeGreaterThan(1000);
    expect(body).toContain("const draft = keepDraft || resendOf ? null : submittedDraft;");
    const gate = body.indexOf("const releaseDraft = () => {");
    expect(body).toContain("if (draft === null || loadDraftFor(sentTabId) !== draft) return;");
    expect(body).toContain("if (!promptProtected && draft !== null) {");
    expect(gate).toBeGreaterThan(-1);
    const before = body.slice(0, gate);
    // Every put-back of the text is gated, and nothing before the gated block clears the draft or
    // writes the box. The two saved-draft writes before it are the /rewind and
    // /clear page commands'; /clear's own is gated too.
    expect(before.match(/restoreComposerText\(text\)/g)).toHaveLength(2);
    expect(before.match(/if \(!keepDraft\) \{\s*restoreComposerText\(text\);/g)).toHaveLength(2);
    expect(before).not.toContain("clearDraftFor(");
    expect(before).not.toContain("chat-textarea");
    const saves = [...before.matchAll(/saveDraftFor\(/g)].map((m) => m.index);
    expect(saves).toHaveLength(2);
    expect(before.lastIndexOf("if (rewindArg !== null) {", saves[0])).toBeGreaterThan(-1);
    expect(before.lastIndexOf('if (text.trim() === "/clear") {', saves[1])).toBeGreaterThan(
      saves[0],
    );
    expect(before.slice(0, saves[1]).endsWith("if (!keepDraft && !resendOf) ")).toBe(true);
  });
});
