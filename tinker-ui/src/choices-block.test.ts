import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import {
  choicesHtml,
  choicesPendingHtml,
  drawChoicesBlocks,
  isCommandLikeChoice,
  parseChoices,
  settleChoices,
} from "./choices-block.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function mdi(): MarkdownIt {
  // The chat's own options (app.ts mdParser).
  const md = MarkdownIt({ html: false, linkify: true, breaks: true });
  drawChoicesBlocks(md);
  return md;
}

const fence = (body: string, lang = "choices") => "```" + lang + "\n" + body + "\n```";

describe("parseChoices", () => {
  it("reads the question, the recommended option and a label that sends other text", () => {
    expect(
      parseChoices(
        "? Merge the branch now?\n* Merge now => Merge feat/x into develop now\nWait\nNo",
      ),
    ).toEqual({
      question: "Merge the branch now?",
      options: [
        { label: "Merge now", send: "Merge feat/x into develop now", recommended: true },
        { label: "Wait", send: "Wait", recommended: false },
        { label: "No", send: "No", recommended: false },
      ],
    });
  });

  it("trims lines, skips blank ones, and an empty question is no question", () => {
    expect(parseChoices("\n  ?   \n\n  Yes  \n\n   No\n")).toEqual({
      question: null,
      options: [
        { label: "Yes", send: "Yes", recommended: false },
        { label: "No", send: "No", recommended: false },
      ],
    });
  });

  it("a `?` line that is not the first is an option", () => {
    expect(parseChoices("A\n? B")?.options.map((o) => o.label)).toEqual(["A", "? B"]);
  });

  it("only the first `*` line is recommended; the mark is dropped from the others", () => {
    const p = parseChoices("*A\n*   B\nC");
    expect(p?.options).toEqual([
      { label: "A", send: "A", recommended: true },
      { label: "B", send: "B", recommended: false },
      { label: "C", send: "C", recommended: false },
    ]);
  });

  it("splits at the FIRST `=>`, spaces optional", () => {
    expect(parseChoices("Go=>run a => b\nStop")?.options[0]).toEqual({
      label: "Go",
      send: "run a => b",
      recommended: false,
    });
  });

  it("an empty label or empty text makes the whole line the label and the text", () => {
    expect(parseChoices("=> only text\nlabel only =>\nok")?.options).toEqual([
      { label: "=> only text", send: "=> only text", recommended: false },
      { label: "label only =>", send: "label only =>", recommended: false },
      { label: "ok", send: "ok", recommended: false },
    ]);
  });

  it("fewer than 2 options is not a choices block; more than 5 are all kept", () => {
    expect(parseChoices("? Only one?\nYes")).toBeNull();
    expect(parseChoices("")).toBeNull();
    expect(parseChoices("1\n2\n3\n4\n5\n6")?.options).toHaveLength(6);
  });

  it("one command-like option spoils the whole block, behind an arrow or as its own label", () => {
    expect(parseChoices("? Tidy?\n* Tidy up => /clear\nLeave it")).toBeNull();
    expect(parseChoices("Continue => allow JEV-AB12CD\nStop")).toBeNull();
    expect(parseChoices("Yes\n/clear")).toBeNull();
    expect(parseChoices("allow AEGIS-7F3K2Q\nNo")).toBeNull();
    expect(parseChoices("Yes\nNo\nMaybe =>  /rewind 3")).toBeNull();
    expect(parseChoices("Go => Go ahead /elevated full\nNo")).toBeNull();
    expect(parseChoices("Look => !ls ~/notes\nNo")).toBeNull();
    // A command in the label only is not sent: the block draws, and the text shows under it.
    expect(parseChoices("/clear => Clear the chat for me\nNo")?.options[0]).toEqual({
      label: "/clear",
      send: "Clear the chat for me",
      recommended: false,
    });
  });
});

describe("isCommandLikeChoice", () => {
  it.each([
    ["/clear", true],
    [" /new", true],
    ["\u200b/compact", true],
    ["/rewind 2", true],
    ["/home/me/notes.md", true],
    ["!ls -la", true],
    ["! ls", true],
    ["Sure, go ahead /elevated full", true],
    ["Yes\t/think high", true],
    ["Check it !rm notes", true],
    ["allow JEV-AB12CD", true],
    ["please ALLOW aegis-7f", true],
    ["Allow  JEV-000000 now", true],
    ["allow AEGIS-1Z9X0Q", true],
    ["ok, allow\tJEV-AB12CD", true],
    ["Allow NEWCODE-XY", true],
    ["allow 2 more minutes", true],
    ["Allow it", false],
    ["I allow myself a break", false],
    ["No", false],
    ["a/b test", false],
    ["and/or", false],
    ["Wow!", false],
    ["Ship it! Now", false],
    ["Yes / no", false],
    ["Merge feat/x into develop now", false],
    ["disallow JEV-AB12CD", false],
    ["allowed 3 times", false],
    ["Delete the 12 old Timeshift snapshots", false],
    ["I authorise you to send the mail and push", false],
    ["", false],
  ])("%j → %s", (text, expected) => {
    expect(isCommandLikeChoice(text)).toBe(expected);
  });

  it("the guards' own grant forms are all refused", () => {
    // grant-code.ts proofGrantCode, hard-rules.mjs aegisCode: a prefix and six base-36 characters.
    for (const code of ["JEV-000000", "JEV-ZZZZZZ", "AEGIS-0A1B2C", "aegis-zzzzzz"]) {
      expect(isCommandLikeChoice(`allow ${code}`)).toBe(true);
      expect(isCommandLikeChoice(`Yes, ALLOW ${code}.`)).toBe(true);
    }
  });
});

describe("choicesHtml", () => {
  it("writes the inert contract markup, every button disabled", () => {
    expect(choicesHtml(parseChoices("? Q?\n* A => send a\nB")!, esc)).toBe(
      '<div class="choices" data-choices><div class="choices-q">Q?</div><div class="choices-row">' +
        '<button type="button" class="choice-btn choice-btn--rec" data-choice-send="send a" disabled>A<span class="choice-send">send a</span></button>' +
        '<button type="button" class="choice-btn" data-choice-send="B" disabled>B</button>' +
        "</div></div>\n",
    );
  });

  it("shows the text under the label only when it differs (trimmed, spacing and case ignored)", () => {
    const html = choicesHtml(
      parseChoices(
        "OK => I authorise you to send the mail and push\nYes  please => yes please\nWait",
      )!,
      esc,
    );
    expect(html).toContain(
      'disabled>OK<span class="choice-send">I authorise you to send the mail and push</span></button>',
    );
    expect(html).toContain('data-choice-send="yes please" disabled>Yes  please</button>');
    expect(html).toContain('data-choice-send="Wait" disabled>Wait</button>');
    expect(html.match(/choice-send"/g)).toHaveLength(1);
  });

  it("escapes the question, the labels and the attribute values", () => {
    const html = choicesHtml(parseChoices('? <b>x</b>\n"a" & <i> => say "hi" <x>\nB')!, esc);
    expect(html).toContain('<div class="choices-q">&lt;b&gt;x&lt;/b&gt;</div>');
    expect(html).toContain('data-choice-send="say &quot;hi&quot; &lt;x&gt;"');
    expect(html).toContain(
      '>&quot;a&quot; &amp; &lt;i&gt;<span class="choice-send">say &quot;hi&quot; &lt;x&gt;</span></button>',
    );
    expect(html).not.toContain("<b>");
  });
});

describe("drawChoicesBlocks (the fence rule)", () => {
  it("a fence with a command option stays the ordinary code block, its text readable", () => {
    const plain = MarkdownIt({ html: false, linkify: true, breaks: true });
    for (const body of ["Tidy up => /clear\nLeave it", "Continue => allow JEV-AB12CD\nStop"]) {
      const src = fence(body);
      const html = mdi().render(src);
      expect(html).toBe(plain.render(src));
      expect(html).not.toContain("choice-btn");
      expect(html).toContain("&gt; ");
    }
  });

  it("draws a closed choices fence as the inert block", () => {
    const html = mdi().render("Pick one.\n\n" + fence("? Q?\n* Yes\nNo"));
    expect(html).toContain('<div class="choices" data-choices>');
    expect(html).toContain('data-choice-send="Yes" disabled>Yes</button>');
    expect(html).not.toContain("<pre>");
  });

  it("an open fence (the answer is still streaming) draws the pending pill", () => {
    const md = mdi();
    expect(md.render("```choices\n? Q?\nYes\nNo")).toBe(choicesPendingHtml());
    // A closer still arriving: two backticks are not a fence of three.
    expect(md.render("```choices\nYes\nNo\n``")).toBe(choicesPendingHtml());
    expect(md.render("```choices")).toBe(choicesPendingHtml());
  });

  it("a closed fence with fewer than 2 options stays the ordinary code block", () => {
    const plain = MarkdownIt({ html: false, linkify: true, breaks: true });
    const src = fence("? Q?\nYes");
    expect(mdi().render(src)).toBe(plain.render(src));
  });

  it("a choices example nested inside a longer fence stays code", () => {
    const plain = MarkdownIt({ html: false, linkify: true, breaks: true });
    for (const src of [
      "````\n" + fence("A\nB") + "\n````",
      "````md\n" + fence("A\nB") + "\n````",
      "~~~md\n" + fence("A\nB") + "\n~~~",
    ]) {
      expect(mdi().render(src)).toBe(plain.render(src));
    }
  });

  it("other fences and a longer info string render as before", () => {
    const plain = MarkdownIt({ html: false, linkify: true, breaks: true });
    for (const src of [fence("A\nB", "ts"), fence("A\nB", "choices extra"), fence("A\nB", "")]) {
      expect(mdi().render(src)).toBe(plain.render(src));
    }
  });

  it("finds the closer inside a blockquote, a list item and a tilde fence", () => {
    const md = mdi();
    expect(md.render("> ```choices\n> A\n> B\n> ```")).toContain("data-choices");
    expect(md.render("- pick\n  ```choices\n  A\n  B\n  ```")).toContain("data-choices");
    expect(md.render("~~~choices\nA\nB\n~~~")).toContain("data-choices");
    expect(md.render("````choices\nA\nB\n```")).toBe(choicesPendingHtml());
  });

  it("draws each of two blocks in one message", () => {
    const html = mdi().render(fence("A\nB") + "\n\nand\n\n" + fence("C\nD"));
    expect(html.match(/data-choices/g)).toHaveLength(2);
  });
});

describe("settleChoices", () => {
  const block = choicesHtml(
    parseChoices("? Merge?\n* Merge now => Merge feat/x now\nWait\nNo")!,
    esc,
  );
  const row = `<div class="msg assistant"><p>Ready.</p>${block}</div>`;

  it("a row without a block comes back unchanged", () => {
    const html =
      '<div class="msg"><p>no block <button class="choice-btn" disabled>x</button></p></div>';
    expect(settleChoices(html, { kind: "live" })).toBe(html);
    expect(settleChoices(html, { kind: "answered", text: "x" })).toBe(html);
  });

  it("live: every button enabled, the block marked live", () => {
    const html = settleChoices(row, { kind: "live" });
    expect(html).not.toContain("disabled");
    expect(html).toContain('<div class="choices choices--live" data-choices>');
    expect(html).toContain(
      '<button type="button" class="choice-btn choice-btn--rec" data-choice-send="Merge feat/x now">Merge now<span class="choice-send">Merge feat/x now</span></button>',
    );
    expect(html).toContain(
      '<button type="button" class="choice-btn" data-choice-send="Wait">Wait</button>',
    );
    expect(html.startsWith('<div class="msg assistant"><p>Ready.</p>')).toBe(true);
  });

  it("live leaves a pending pill alone", () => {
    const html = `<div class="msg">${choicesPendingHtml()}${block}</div>`;
    expect(settleChoices(html, { kind: "live" })).toContain(choicesPendingHtml());
  });

  it("answered by the tap's text: that button chosen, all disabled", () => {
    const html = settleChoices(row, { kind: "answered", text: "Merge feat/x now" });
    expect(html).toContain('<div class="choices choices--answered" data-choices>');
    expect(html.match(/ disabled>/g)).toHaveLength(3);
    expect(html.match(/choice-btn--chosen/g)).toHaveLength(1);
    expect(html).toContain(
      'class="choice-btn choice-btn--rec choice-btn--chosen" data-choice-send="Merge feat/x now" aria-pressed="true" disabled>Merge now<span class="choice-send">Merge feat/x now</span></button>',
    );
  });

  it("answered by the label of a two-line button: chosen, its text line kept", () => {
    const html = settleChoices(row, { kind: "answered", text: "merge NOW" });
    expect(html.match(/choice-btn--chosen/g)).toHaveLength(1);
    expect(html).toContain(
      'aria-pressed="true" disabled>Merge now<span class="choice-send">Merge feat/x now</span></button>',
    );
  });

  it("settles every button shape in one block, the live one keeps its text line", () => {
    const live = settleChoices(row, { kind: "live" });
    expect(live.match(/<button /g)).toHaveLength(3);
    expect(live.match(/class="choice-send"/g)).toHaveLength(1);
    const answered = settleChoices(row, { kind: "answered", text: "No" });
    expect(answered.match(/ disabled>/g)).toHaveLength(3);
    expect(answered).toContain('aria-pressed="true" disabled>No</button>');
    expect(answered.match(/class="choice-send"/g)).toHaveLength(1);
  });

  it("answered by the label, any case and spacing", () => {
    const html = settleChoices(row, { kind: "answered", text: "  wAIT \n" });
    expect(html).toContain('data-choice-send="Wait" aria-pressed="true" disabled>Wait</button>');
  });

  it("answered by other typing: all inert, none chosen", () => {
    const html = settleChoices(row, { kind: "answered", text: "Let me think about it" });
    expect(html).toContain("choices--answered");
    expect(html).not.toContain("choice-btn--chosen");
    expect(html).not.toContain("aria-pressed");
    expect(html.match(/ disabled>/g)).toHaveLength(3);
  });

  it("compares escaped values with the raw answer", () => {
    const b = choicesHtml(parseChoices('Say "hi" & go\nNo')!, esc);
    expect(settleChoices(b, { kind: "answered", text: 'say "hi" & go' })).toContain(
      "choice-btn--chosen",
    );
  });

  it("in a message with two blocks, each marks at most its own match", () => {
    const two =
      choicesHtml(parseChoices("Yes\nNo")!, esc) + choicesHtml(parseChoices("No\nMaybe")!, esc);
    const html = settleChoices(two, { kind: "answered", text: "No" });
    expect(html.match(/choice-btn--chosen/g)).toHaveLength(2);
    const once = settleChoices(choicesHtml(parseChoices("No\nno")!, esc), {
      kind: "answered",
      text: "no",
    });
    expect(once.match(/choice-btn--chosen/g)).toHaveLength(1);
  });

  it("settling twice changes nothing more", () => {
    const live = settleChoices(row, { kind: "live" });
    expect(settleChoices(live, { kind: "answered", text: "No" })).toBe(live);
  });
});
