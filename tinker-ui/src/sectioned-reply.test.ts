import { describe, it, expect } from "vitest";
import {
  splitSectionedReply,
  renderSectionedReply,
  scrubResidualSectionMarkers,
  splitLeadingNarration,
  splitReasoningFromAnswer,
  isFractalSectionText,
  isSectionedBubble,
} from "./sectioned-reply";

// FORK 2026-08-15 — the predicate app.ts's run classifier keys on. The literal test it replaces
// (`trimStart().startsWith("🌿 FRACTAL:")`) recognised only the clean-turn form, so every
// reflection that actually DID something — `🌿 FRACTAL ACTION:` — slipped past the guard written
// to stop it demoting the answer.
describe("isFractalSectionText", () => {
  it("recognises BOTH mandated prefixes", () => {
    expect(isFractalSectionText("🌿 FRACTAL: clean — nothing to learn")).toBe(true);
    expect(isFractalSectionText("🌿 FRACTAL ACTION: appended the rule to the framing note")).toBe(
      true,
    );
  });

  it("tolerates the same decoration as the section markers", () => {
    expect(isFractalSectionText("  🌿 FRACTAL: x")).toBe(true);
    expect(isFractalSectionText("**🌿 FRACTAL ACTION:** x")).toBe(true);
    expect(isFractalSectionText("## 🌿 FRACTAL x")).toBe(true);
  });

  it("is anchored at the START — a reply that MENTIONS the section is not one", () => {
    expect(isFractalSectionText("Here is the answer.\n\n🌿 FRACTAL: clean")).toBe(false);
    expect(isFractalSectionText("see the 🌿 FRACTAL block above")).toBe(false);
    expect(isFractalSectionText("the fractal reflection is separate")).toBe(false);
    expect(isFractalSectionText("")).toBe(false);
  });
});

// Identity stubs — the structural assertions below (which bubbles/classes are
// emitted) are independent of real markdown rendering / HTML escaping.
const md = (s: string): string => s;
const esc = (s: string): string => s;
const render = (sec: Parameters<typeof renderSectionedReply>[0]): string =>
  renderSectionedReply(sec, "", md, esc);

describe("splitSectionedReply — amygdala retired (only 💬 ANSWER / 🌿 FRACTAL are sections)", () => {
  it("splits a normal ANSWER + FRACTAL reply", () => {
    const sec = splitSectionedReply(
      "💬 ANSWER\n\nThe answer body.\n\n🌿 FRACTAL\n\nThe reflection.",
    );
    expect(sec).not.toBeNull();
    expect(sec!.answer).toBe("The answer body.");
    expect(sec!.fractal).toBe("The reflection.");
    expect(sec!.other).toBeUndefined();
    // amygdala is no longer a field at all.
    expect((sec as Record<string, unknown>).amygdala).toBeUndefined();
  });

  it("does NOT treat a 🧠 AMYGDALA header as a section — it falls into `other`", () => {
    // Model still emits the old three-part shape out of session habit.
    const sec = splitSectionedReply(
      "🧠 AMYGDALA\n\ngut read here\n\n💬 ANSWER\n\nThe real answer\n\n🌿 FRACTAL\n\nrefl",
    );
    expect(sec).not.toBeNull();
    // The 🧠 chunk before the first recognised marker is preface → `other`.
    expect(sec!.other).toContain("gut read here");
    expect(sec!.answer).toBe("The real answer");
    expect(sec!.fractal).toBe("refl");
    expect((sec as Record<string, unknown>).amygdala).toBeUndefined();
  });

  it("keeps pre-answer narration as `other`", () => {
    const sec = splitSectionedReply("Let me check that.\n\n💬 ANSWER\n\nDone.");
    expect(sec!.other).toBe("Let me check that.");
    expect(sec!.answer).toBe("Done.");
  });

  it("returns null when there is no ANSWER or FRACTAL marker", () => {
    expect(splitSectionedReply("just a plain reply, no markers")).toBeNull();
    expect(splitSectionedReply("")).toBeNull();
  });

  it("MARKER-FREE (bug A): 🌿 FRACTAL with NO 💬 ANSWER keeps the answer prose in `other`", () => {
    // After retiring the 💬 ANSWER marker the model emits its answer then a 🌿 FRACTAL section.
    // The answer must stay accessible (renderSectionedReply promotes `other` when a fractal exists),
    // never lost or buried — this is the marker-free contract the structural run-grouping relies on.
    const sec = splitSectionedReply("Here is the real answer.\n\n🌿 FRACTAL: my reflection")!;
    expect(sec).not.toBeNull();
    expect(sec.other).toBe("Here is the real answer.");
    expect(sec.fractal).toBe("my reflection");
    expect(sec.answer).toBeUndefined();
  });
});

describe("renderSectionedReply — no fabricated amygdala block, fractal preserved", () => {
  it("REGRESSION (fabricated amygdala): pre-answer narration must NOT become a collapsed 🧠 block", () => {
    // Old code: sec.other + any marker → mergedAmygdala → <details class='msg msg-amygdala'>.
    const h = render({ other: "Let me check.", answer: "The answer", fractal: "refl" });
    expect(h).not.toContain("msg-amygdala");
    expect(h).not.toContain("amygdala-summary");
    // Narration is folded INTO the answer bubble, inline (nothing on the floor).
    expect(h).toContain("Let me check.");
    expect(h).toContain("The answer");
    // Fractal still renders as its own collapsed bubble.
    expect(h).toContain("fractal-details");
    expect(h).toContain("msg-fractal");
  });

  it("REGRESSION (literal amygdala header): a residual 🧠 gut-read renders inline as prose, no 🧠 label, no block", () => {
    // After the split, the 🧠 chunk lives in `other`.
    const sec = splitSectionedReply(
      "🧠 AMYGDALA\n\ngut read here\n\n💬 ANSWER\n\nThe real answer",
    )!;
    const h = render(sec);
    expect(h).not.toContain("msg-amygdala");
    // The bare "🧠 AMYGDALA" marker line is scrubbed; the gut-read text survives inline.
    expect(h).toContain("gut read here");
    expect(h).not.toMatch(/🧠\s*AMYGDALA/i);
    expect(h).toContain("The real answer");
  });

  it("renders a plain ANSWER inline (expanded), no amygdala bubble", () => {
    const h = render({ answer: "Hello world." });
    expect(h).toContain('class="msg assistant"');
    expect(h).toContain("Hello world.");
    expect(h).not.toContain("msg-amygdala");
  });

  it("MARKER-FREE (bug A): answer + fractal with NO 💬 ANSWER renders the answer VISIBLE", () => {
    const sec = splitSectionedReply("Here is the real answer.\n\n🌿 FRACTAL: refl")!;
    const h = render(sec);
    expect(h).toContain("Here is the real answer."); // answer surfaced, not hidden
    expect(h).toContain("fractal-details"); // fractal still its own collapsed bubble
  });

  it("preserves the FRACTAL collapsed bubble for an ANSWER + FRACTAL reply", () => {
    const h = render({ answer: "ans", fractal: "MEMORY: something worth keeping" });
    expect(h).toContain('class="fractal-details"');
    expect(h).toContain("fractal-summary");
    expect(h).toContain("msg-fractal");
    expect(h).not.toContain("msg-amygdala");
  });

  it("promotes narration to the answer when only a FRACTAL marker exists (no answer dropped)", () => {
    const h = render({ other: "narration only", fractal: "refl" });
    expect(h).toContain("narration only");
    expect(h).toContain("fractal-details");
    expect(h).not.toContain("msg-amygdala");
  });
});

describe("splitLeadingNarration — peels leading tinker-bridge inter-tool narration only", () => {
  it("is a pure no-op when the first sentence is not narration", () => {
    expect(splitLeadingNarration("The value is 5.")).toEqual({
      narration: "",
      answer: "The value is 5.",
    });
  });

  it("peels a single leading narration sentence off the answer", () => {
    const r = splitLeadingNarration("Let me check the config.\n\nThe value is 5.");
    expect(r.narration).toBe("Let me check the config.");
    expect(r.answer).toBe("The value is 5.");
  });

  it("accumulates consecutive leading narration sentences, stops at the answer", () => {
    const r = splitLeadingNarration("Let me check X. Now I will read Y. The answer is Z.");
    expect(r.narration).toContain("Let me check X.");
    expect(r.narration).toContain("Now I will read Y.");
    expect(r.answer).toBe("The answer is Z.");
  });

  it("GUARD: never blanks the answer when every sentence is narration", () => {
    expect(splitLeadingNarration("Let me check the config.")).toEqual({
      narration: "",
      answer: "Let me check the config.",
    });
  });

  it("EXCLUDE: 'let me know …' closing is answer content, not peeled", () => {
    expect(
      splitLeadingNarration("Let me know if you need anything else. The data is ready."),
    ).toEqual({
      narration: "",
      answer: "Let me know if you need anything else. The data is ready.",
    });
  });
});

describe("renderSectionedReply — leading narration becomes a collapsed Commentary block, not inline", () => {
  it("emits narration-details + Commentary when sec.other is set, and does NOT inline sec.other into the answer .msg bubble", () => {
    const h = render({ other: "Let me check.", answer: "The answer" });
    expect(h).toContain("narration-details");
    expect(h).toContain("Commentary");
    // The narration text lives only inside the Commentary block — the answer
    // .msg bubble (after the </details>) must not contain it.
    const afterDetails = h.slice(h.indexOf("</details>") + "</details>".length);
    expect(afterDetails).toContain("The answer");
    expect(afterDetails).not.toContain("Let me check.");
  });

  it("peels leading narration fused into the answer body itself into the Commentary block", () => {
    const h = render({ answer: "Let me check the config. The value is 5." });
    expect(h).toContain("narration-details");
    expect(h).toContain("Let me check the config.");
    const afterDetails = h.slice(h.indexOf("</details>") + "</details>".length);
    expect(afterDetails).toContain("The value is 5.");
    expect(afterDetails).not.toContain("Let me check the config.");
  });

  it("no Commentary block for a plain answer with no leading narration", () => {
    const h = render({ answer: "Hello world." });
    expect(h).not.toContain("narration-details");
    expect(h).toContain("Hello world.");
  });
});

describe("scrubResidualSectionMarkers — strips bare 🧠 AMYGDALA / 💬 ANSWER / 🌿 FRACTAL lines", () => {
  it("removes a standalone retired 🧠 AMYGDALA marker line but keeps surrounding prose", () => {
    const out = scrubResidualSectionMarkers("intro\n🧠 AMYGDALA\nbody text");
    expect(out).not.toMatch(/🧠\s*AMYGDALA/i);
    expect(out).toContain("intro");
    expect(out).toContain("body text");
  });

  it("strips a 💬 ANSWER marker glued MID-LINE without fusing the surrounding words", () => {
    const out = scrubResidualSectionMarkers("Body. 💬 ANSWER restated mid-text.");
    expect(out).not.toMatch(/💬\s*ANSWER/i);
    expect(out).toContain("Body.");
    expect(out).toContain("restated mid-text.");
    // collapsed to a single space — no "Body.restated" fusion.
    expect(out).not.toMatch(/Body\.restated/);
  });

  it("strips an inline-echo 💬 ANSWER reference from prose", () => {
    const out = scrubResidualSectionMarkers("As noted in the 💬 ANSWER above, x.");
    expect(out).not.toMatch(/💬\s*ANSWER/i);
    expect(out).toContain("As noted in the");
    expect(out).toContain("above, x.");
  });

  it("NEVER strips ordinary prose that merely contains the word answer", () => {
    expect(scrubResidualSectionMarkers("the answer is 42")).toBe("the answer is 42");
  });
});

describe("renderSectionedReply — residual section markers never render mid-answer", () => {
  it("REGRESSION: a 💬 ANSWER glued mid-answer does not appear in the rendered HTML", () => {
    const h = render({ answer: "Body. 💬 ANSWER restated mid-text." });
    expect(h).not.toMatch(/💬\s*ANSWER/i);
    expect(h).toContain("Body.");
    expect(h).toContain("restated mid-text.");
  });

  it("REGRESSION: an inline-echo 💬 ANSWER reference does not appear in the rendered HTML", () => {
    const h = render({ answer: "As noted in the 💬 ANSWER above, x." });
    expect(h).not.toMatch(/💬\s*ANSWER/i);
    expect(h).toContain("above, x.");
  });
});

describe("splitReasoningFromAnswer", () => {
  const NARR = "Let me check the merge layer to confirm the dedup case here please.";
  const NARR2 = "Now let me read the gate region to pick the correct fix carefully.";
  const ANS = "The backend is clean; the duplication is injected on the serve path.";

  it("peels interleaved narration anywhere, not just the leading run", () => {
    const text = `${NARR} ${ANS} ${NARR2}`;
    const r = splitReasoningFromAnswer(text);
    expect(r.reasoning).toContain("Let me check");
    expect(r.reasoning).toContain("Now let me read");
    expect(r.answer).toContain("backend is clean");
    expect(r.answer).not.toContain("Let me check");
  });

  it("folds everything before a confident conclusion anchor into reasoning (numbered list)", () => {
    const text = `${NARR} ${NARR2} Found the cause.\n\n1. Root: serve path.\n2. Fix: dedup at the boundary.`;
    const r = splitReasoningFromAnswer(text);
    expect(r.answer.startsWith("1.")).toBe(true);
    expect(r.reasoning).toContain("Found the cause");
  });

  it("folds before a recap phrase anchor", () => {
    const text = `${NARR} Some finding here that is long enough to matter.\n\nBottom line: pin the model to claude-opus.`;
    const r = splitReasoningFromAnswer(text);
    expect(r.answer.toLowerCase().startsWith("bottom line")).toBe(true);
  });

  it("NEVER blanks the answer when there is no anchor and everything looks like notes", () => {
    const text = `${NARR} ${NARR2}`;
    const r = splitReasoningFromAnswer(text);
    expect(r.answer.length).toBeGreaterThan(0);
  });

  it("is a pure no-op when there is no narration and no anchor", () => {
    const text = "Here is a single plain answer sentence with no narration and no anchor.";
    const r = splitReasoningFromAnswer(text);
    expect(r.reasoning).toBe("");
    expect(r.answer).toBe(text);
  });

  it("does not hide content without a confident anchor (only narration removed)", () => {
    const text = `${NARR} ${ANS} A second substantive finding that is not narration at all.`;
    const r = splitReasoningFromAnswer(text);
    expect(r.answer).toContain("backend is clean");
    expect(r.answer).toContain("second substantive finding");
  });

  it("is idempotent on the answer", () => {
    const text = `${NARR} ${ANS}`;
    const once = splitReasoningFromAnswer(text).answer;
    expect(splitReasoningFromAnswer(once).answer).toBe(once);
  });

  // FORK 2026-08-16 — the anchor says WHERE a conclusion may start; it must not by itself decide
  // that everything before it is disposable. Measured over 45 sessions: 24 folds, 24 of them with a
  // hidden head under 10% narration. These pin the discrimination in both directions.
  it("does NOT fold substantive prose just because a heading appears late", () => {
    const prose =
      "the architect — you're right, and the sharpest evidence is from tonight's own wind-down: I filed B037 " +
      "before checking whether the report had already landed, and it had. The same shape shows up in " +
      "the two cron failures earlier this week, which is why the count looks worse than it is. " +
      "None of this is narration; it is the answer to the question you asked.";
    const text = `${prose}\n\n## What to change\n\nGate the filing on a disk read.`;
    const r = splitReasoningFromAnswer(text);
    expect(r.reasoning).toBe("");
    expect(r.answer).toContain("you're right");
    expect(r.answer).toContain("What to change");
  });

  it("STILL folds when the head really is working notes", () => {
    const text = `${NARR} ${NARR2} Found the cause.\n\n## Fix\n\nDedup at the boundary.`;
    const r = splitReasoningFromAnswer(text);
    expect(r.reasoning).toContain("Let me check");
    expect(r.answer.startsWith("## Fix")).toBe(true);
  });

  it("handles a working-note stream that ends in a JSON dump without throwing or blanking", () => {
    const text = `${NARR} ${NARR2} {"raw":"claude subprocess exited (SIGTERM)"}`;
    const r = splitReasoningFromAnswer(text);
    expect(typeof r.answer).toBe("string");
    expect(r.answer.length).toBeGreaterThan(0);
  });
});

describe("✨ DEEPER with a closing card and no 🌿 section (2026-10-31)", () => {
  // Since the reflection became its own background turn a reply no longer carries 🌿, so answer + ✨ DEEPER +
  // card is the common shape. The block-array render path tested `answer || fractal` only and drew it as plain
  // prose; the card also sits in the deeper body, because the curiosity contract puts it right after that section.
  const card = '```html-render\n<div style="color:#3b2a1a">Summary</div>\n```';
  const reply = `**Jarvis:** *Done.*\n\nThe answer.\n\n✨ DEEPER\n\n**Question:** why?\n\n${card}`;

  it("counts as a sectioned bubble, so both render paths take it", () => {
    expect(isSectionedBubble(splitSectionedReply(reply))).toBe(true);
    expect(isSectionedBubble(splitSectionedReply("Answer.\n\n🌿 FRACTAL: clean."))).toBe(true);
    expect(isSectionedBubble(splitSectionedReply("A plain reply."))).toBe(false);
  });

  it("draws the closing card after the yellow bubble, not inside it", () => {
    const html = renderSectionedReply(
      splitSectionedReply(reply)!,
      "",
      (t) => `<p>${t}</p>`,
      (t) => t,
    );
    const yellow = html.indexOf("msg-deeper");
    const question = html.indexOf("**Question:**");
    const cardAt = html.indexOf("html-render");
    expect(question).toBeGreaterThan(yellow);
    expect(cardAt).toBeGreaterThan(question);
    expect(html.slice(yellow, cardAt)).toContain('</div><div class="msg assistant">');
    expect(html.split("html-render").length).toBe(2);
  });

  it("a deeper section holding only the card draws no empty yellow bubble", () => {
    const html = renderSectionedReply(
      splitSectionedReply(`The answer.\n\n✨ DEEPER\n\n${card}`)!,
      "",
      (t) => `<p>${t}</p>`,
      (t) => t,
    );
    expect(html).not.toContain("msg-deeper");
    expect(html).toContain("html-render");
  });
});

describe("✨ DEEPER — the curiosity sense's bubble (2026-10-01)", () => {
  const reply =
    "**Jarvis:** *Done.*\n\nThe build is green.\n\n✨ DEEPER\nOne thing I found: [a paper](https://example.org/p) on fractal attention.\n\nA question: what pulls you to fractals?\n\n🌿 FRACTAL: clean.";

  it("splits answer, deeper and fractal; a reply without 💬 keeps its text as the answer", () => {
    const s = splitSectionedReply(reply)!;
    expect(s.other).toContain("The build is green.");
    expect(s.deeper).toContain("fractal attention");
    expect(s.deeper).toContain("what pulls you to fractals?");
    expect(s.deeper).not.toContain("FRACTAL:");
    expect(s.fractal).toBe("clean.");
  });

  it("renders the deeper bubble between the answer and the reflection, with its yellow-border class", () => {
    const md = (t: string) => `<p>${t}</p>`;
    const esc = (t: string) => t;
    const html = renderSectionedReply(splitSectionedReply(reply)!, "", md, esc);
    const ans = html.indexOf("The build is green.");
    const dee = html.indexOf('class="msg assistant msg-deeper"');
    const fra = html.indexOf("fractal-details");
    expect(ans).toBeGreaterThanOrEqual(0);
    expect(dee).toBeGreaterThan(ans);
    expect(fra).toBeGreaterThan(dee);
    expect(html).toContain("✨ Deeper");
    expect(html).not.toMatch(/✨ DEEPER/);
  });

  // FORK 2026-10-03 — a SERVED sectioned answer was drawn with no `data-oc-id`, so the snapshot
  // census and scripts/ui-dup-proof.mjs, which tell a served row from a client-written bubble by that
  // attribute, counted the history copy of a duplicated answer as client-written.
  // Only the parts drawn as bubbles on the page carry it. The 🌿 and ▸ Commentary bodies sit inside a
  // <details> that is usually closed, and Chromium still reports a box for a closed fold's content, so
  // a stamped fold body could become the "first row on screen" the reload anchor names (review round
  // 1, 2026-10-03).
  it("stamps the answer and the deeper bubble with the row's history identity, never a fold body", () => {
    const md = (t: string) => `<p>${t}</p>`;
    const idAttrs = (part: string) => ` data-oc-id="ext:abc" data-oc-part="${part}"`;
    const render = (text: string) =>
      renderSectionedReply(
        splitSectionedReply(text)!,
        "",
        md,
        (t) => t,
        "",
        () => "",
        "",
        idAttrs,
      );
    const html = render(reply);
    expect(html).toMatch(/<div class="msg assistant" data-oc-id="ext:abc" data-oc-part="main">/);
    expect(html).toContain(
      'class="msg assistant msg-deeper" data-oc-id="ext:abc" data-oc-part="deeper"',
    );
    expect(html).toContain('<div class="msg msg-fractal">');
    expect(html).not.toContain('data-oc-part="fractal"');
    const withCommentary = render(
      "Let me check the build first.\n\n💬 ANSWER\nThe build is green.\n\n🌿 FRACTAL: clean.",
    );
    expect(withCommentary).toContain('data-oc-part="main"');
    expect(withCommentary).not.toContain('data-oc-part="commentary"');
  });

  it("stamps nothing for a client-written bubble (no identity passed)", () => {
    const html = renderSectionedReply(
      splitSectionedReply(reply)!,
      "",
      (t) => t,
      (t) => t,
    );
    expect(html).not.toContain("data-oc-id");
  });

  it("a deeper section with no reflection still renders both bubbles", () => {
    const md = (t: string) => `<p>${t}</p>`;
    const html = renderSectionedReply(
      splitSectionedReply("Answer here.\n\n**✨ DEEPER:** more")!,
      "",
      md,
      (t) => t,
    );
    expect(html).toContain("Answer here.");
    expect(html).toContain("msg-deeper");
  });
});

// FORK 2026-12-05 — 📡 RADAR: ideas from liked videos, after ✨ DEEPER and before the closing card, drawn as a
// bubble of their own (DEEPER's shape, a teal border). Order in a reply: answer, deeper, radar, card, fractal.
describe("📡 RADAR — its own bubble after ✨ DEEPER (2026-12-05)", () => {
  const md = (t: string) => `<p>${t}</p>`;
  const esc = (t: string) => t;
  const draw = (text: string) => renderSectionedReply(splitSectionedReply(text)!, "", md, esc);
  const card = '```html-render\n<div style="color:#3b2a1a">Summary</div>\n```';
  const radar = "A liked video shows [a small model](https://example.org/v) that runs on a phone.";

  it("radar alone: a reply that is only a 📡 RADAR section is a sectioned bubble with the radar label", () => {
    const sec = splitSectionedReply(`📡 RADAR\n\n${radar}`)!;
    expect(sec.radar).toBe(radar);
    expect(sec.deeper).toBeUndefined();
    expect(isSectionedBubble(sec)).toBe(true);
    const html = draw(`📡 RADAR\n\n${radar}`);
    expect(html).toBe(
      `<div class="msg assistant msg-radar"><div class="radar-label">📡 Radar</div><p>${radar}</p></div>`,
    );
  });

  it("answer + deeper + radar + card: four parts in that order, the card drawn once after the radar bubble", () => {
    const reply = `**Jarvis:** *Done.*\n\nThe answer.\n\n✨ DEEPER\n\n**Question:** why?\n\n📡 RADAR\n\n${radar}\n\n${card}`;
    const sec = splitSectionedReply(reply)!;
    expect(sec.other).toBe("**Jarvis:** *Done.*\n\nThe answer.");
    expect(sec.deeper).toBe("**Question:** why?");
    expect(sec.radar).toBe(`${radar}\n\n${card}`);
    const html = draw(reply);
    const ans = html.indexOf("The answer.");
    const dee = html.indexOf('class="msg assistant msg-deeper"');
    const rad = html.indexOf('class="msg assistant msg-radar"');
    const cardAt = html.indexOf("```html-render");
    expect(ans).toBeGreaterThanOrEqual(0);
    expect(dee).toBeGreaterThan(ans);
    expect(rad).toBeGreaterThan(dee);
    expect(cardAt).toBeGreaterThan(rad);
    expect(html.split("html-render").length).toBe(2);
    expect(html.slice(rad, cardAt)).toContain(`${radar}</p></div><div class="msg assistant"><p>`);
    expect(html).toContain("✨ Deeper");
    expect(html).toContain('<div class="radar-label">📡 Radar</div>');
  });

  it("radar + card without deeper: the card comes off the radar body and draws after it", () => {
    const html = draw(`The answer.\n\n📡 RADAR\n\n${radar}\n\n${card}`);
    expect(html).not.toContain("msg-deeper");
    const rad = html.indexOf("msg-radar");
    const cardAt = html.indexOf("```html-render");
    expect(html.indexOf("The answer.")).toBeLessThan(rad);
    expect(cardAt).toBeGreaterThan(rad);
    expect(html.slice(rad, cardAt)).toContain('</div><div class="msg assistant">');
    expect(html.split("html-render").length).toBe(2);
  });

  it("a radar section holding only the card draws no empty radar bubble", () => {
    const html = draw(`The answer.\n\n📡 RADAR\n\n${card}`);
    expect(html).not.toContain("msg-radar");
    expect(html).toContain("html-render");
  });

  it("radar written before deeper: the card still comes off the end of the last body, drawn once", () => {
    const html = draw(`The answer.\n\n📡 RADAR\n\n${radar}\n\n✨ DEEPER\n\nWhy?\n\n${card}`);
    const dee = html.indexOf("msg-deeper");
    const rad = html.indexOf("msg-radar");
    const cardAt = html.indexOf("```html-render");
    expect(dee).toBeGreaterThan(0);
    expect(rad).toBeGreaterThan(dee);
    expect(cardAt).toBeGreaterThan(rad);
    expect(html.split("html-render").length).toBe(2);
  });

  it("radar then fractal: the reflection stays its own fold after the radar bubble", () => {
    const sec = splitSectionedReply(`The answer.\n\n📡 RADAR\n\n${radar}\n\n🌿 FRACTAL: clean.`)!;
    expect(sec.radar).toBe(radar);
    expect(sec.fractal).toBe("clean.");
    const html = renderSectionedReply(sec, "", md, esc);
    const rad = html.indexOf("msg-radar");
    expect(rad).toBeGreaterThan(html.indexOf("The answer."));
    expect(html.indexOf("fractal-details")).toBeGreaterThan(rad);
  });

  it("is told by the same tolerance as ✨ DEEPER: a marker mid-sentence is no section, a heading is", () => {
    const shapes = [
      "I will add a MARK section tomorrow.",
      "Plain answer, and the MARK idea below.",
      "Done.MARK\n\nbody",
      "Done. MARK body",
      "Answer.\n\nMARK\n\nbody",
      "Answer.\n\n## **MARK:**\n\nbody",
      "Answer.\n\n### MARK: body",
      "Answer.\n\n__MARK__\nbody",
    ];
    for (const shape of shapes) {
      const deeper = splitSectionedReply(shape.replace("MARK", "✨ DEEPER"))?.deeper;
      const radarBody = splitSectionedReply(shape.replace("MARK", "📡 RADAR"))?.radar;
      expect([shape, radarBody]).toEqual([shape, deeper]);
    }
    expect(splitSectionedReply("I will add a 📡 RADAR section tomorrow.")).toBeNull();
    expect(splitSectionedReply("Answer.\n\n📡 radar\n\nbody")?.radar).toBe("body");
    expect(splitSectionedReply("Answer.\n\n📡RADAR body")?.radar).toBe("body");
  });

  it("`📡 RADAR` never reaches the page as text, the label does", () => {
    const html = draw(
      `The answer, and the 📡 RADAR below.\n\n✨ DEEPER\n\nSee the **📡 RADAR** part.\n\n📡 RADAR\n\nAs the 📡 RADAR says: ${radar}`,
    );
    expect(html).not.toMatch(/📡\s*(?:\*\*|__)?\s*RADAR/);
    expect(html).toContain("📡 Radar");
    expect(html).toContain(radar);
    expect(scrubResidualSectionMarkers("intro\n📡 RADAR\nbody")).toBe("intro\nbody");
  });

  it("stamps the radar bubble with the row's history identity, like the deeper bubble", () => {
    const html = renderSectionedReply(
      splitSectionedReply(`The answer.\n\n📡 RADAR\n\n${radar}\n\n${card}`)!,
      "",
      md,
      esc,
      "",
      () => "",
      "",
      (part) => ` data-oc-id="ext:abc" data-oc-part="${part}"`,
    );
    expect(html).toContain(
      'class="msg assistant msg-radar" data-oc-id="ext:abc" data-oc-part="radar"',
    );
    expect(html).toContain('<div class="msg assistant" data-oc-id="ext:abc" data-oc-part="card">');
  });
});

// The HTML a reply with ✨ DEEPER and no 📡 RADAR rendered before RADAR existed, byte for byte (written out from the
// renderer of develop 2466c72632f0 and run against it). A change for RADAR must leave these strings alone.
describe("✨ DEEPER with no 📡 RADAR renders as before (2026-12-05)", () => {
  const md = (t: string) => `<p>${t}</p>`;
  const card = '```html-render\n<div style="color:#3b2a1a">Summary</div>\n```';

  it("answer + deeper + card", () => {
    const html = renderSectionedReply(
      splitSectionedReply(
        `**Jarvis:** *Done.*\n\nThe answer.\n\n✨ DEEPER\n\n**Question:** why?\n\n${card}`,
      )!,
      "",
      md,
      (t) => t,
    );
    expect(html).toBe(
      '<div class="msg assistant"><p>**Jarvis:** *Done.*\n\nThe answer.</p></div>' +
        '<div class="msg assistant msg-deeper"><div class="deeper-label">✨ Deeper</div><p>**Question:** why?</p></div>' +
        `<div class="msg assistant"><p>${card}</p></div>`,
    );
  });

  it("answer + deeper + fractal, with identity, anchor and fold attributes", () => {
    const html = renderSectionedReply(
      splitSectionedReply(
        "The build is green.\n\n✨ DEEPER\nA question: why?\n\n🌿 FRACTAL: clean.",
      )!,
      "<span>2s</span>",
      md,
      (t) => t,
      ' data-fractal-parent-run="r1"',
      (key) => ` data-fold="${key}"`,
      "u1",
      (part) => ` data-oc-part="${part}"`,
    );
    expect(html).toBe(
      '<div class="msg assistant" data-oc-part="main"><p>The build is green.</p><span>2s</span></div>' +
        '<div class="msg assistant msg-deeper" data-oc-part="deeper"><div class="deeper-label">✨ Deeper</div><p>A question: why?</p></div>' +
        '<details class="fractal-details" data-fractal-parent-run="r1" data-fold="f:u1">' +
        '<summary class="fractal-summary">🌿 clean.</summary><div class="msg msg-fractal"><p>clean.</p></div></details>',
    );
  });
});
