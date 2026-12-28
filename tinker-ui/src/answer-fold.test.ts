import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

// Exercise the page's actual before/after paint observer, without booting the app.
const file = ["tinker-ui/src", "src"].map((d) => join(process.cwd(), d, "app.ts")).find(existsSync);
const app = readFileSync(file!, "utf8");
const source = app.slice(
  app.indexOf("const answerFoldStats ="),
  app.indexOf("function reportAnswerFold("),
);
const observer = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function paint(after: string, closed: string | null = null) {
  const events: string[] = [];
  const pane = document.createElement("div");
  const rect = () => ({ top: 10, bottom: 40, height: 30 }) as DOMRect;
  pane.getBoundingClientRect = rect;
  const draw = (html: string) => {
    pane.innerHTML = html;
    for (const n of pane.querySelectorAll("*")) {
      n.getBoundingClientRect = rect;
      n.getClientRects = () => ({ length: n.closest("[hidden]") ? 0 : 1 }) as DOMRectList;
    }
  };
  const measure = new Function(
    "reportAnswerFold",
    "CSS",
    "closingSubjectBar",
    `
    const sessionKey = "test", chatOnScreen = new Set(["row"]), chatOnScreenAt = Date.now(), readKeysNow = () => new Set();
    const rowShown = n => !n.closest("[hidden]"), unitKeyOf = n => n.dataset.unit ?? "row";
    const markInfosFor = () => new Map(), markInfos = {}, keysMatch = () => false;
    const megaViewTab = () => ({});
    ${observer}
    return { before: answerFoldBefore, after: answerFoldAfter, stats: answerFoldStats };
  `,
  )(
    (kind: string, detail: string) => events.push(kind + " " + detail),
    {
      escape: (key: string) => key,
    },
    closed,
  );
  draw(
    '<div data-unit="topic-head:t-abcd"></div><div><div class="msg user" data-oc-id="prompt" data-oc-part="main"></div>' +
      main +
      "</div>",
  );
  const before = measure.before(pane);
  draw(after);
  measure.after(pane, before);
  return { events, shown: measure.stats.shown.size };
}

const main = '<div class="msg assistant" data-oc-id="r1" data-oc-part="main">Answer</div>';

it("counts the main answer once and ignores its hidden same-ID Commentary and the user prompt", () => {
  const commentary =
    '<div hidden><div class="msg assistant" data-oc-id="r1" data-oc-part="commentary"></div></div>';
  expect(paint(commentary + main)).toEqual({ events: [], shown: 1 });
  expect(paint('<div class="subject-bar-body" hidden>' + main + "</div>" + main).events).toEqual(
    [],
  );
});

it.each([
  [
    "legacy",
    '<div class="subject-group subject-group--dismissed" data-topic-closure="legacy"><div class="subject-bar-body" hidden>',
  ],
  ["earlier", '<div class="subject-group"><div class="subject-bar-body" hidden>'],
  ["report", '<div class="report-fold"><div class="report-body" hidden>'],
])("identifies the hidden main answer under %s", (source, wrapper) => {
  const { events } = paint(wrapper + main + "</div></div>");
  expect(events).toHaveLength(1);
  expect(events[0]).toContain("source=" + source);
  expect(events[0]).toContain("why=auto");
  // FORK 2026-12-27: an automatic fold names its row and whether the screen set held it.
  expect(events[0]).toContain("unit=row inSet=yes set=1 setAgeMs=");
});

it("distinguishes an actual Dismiss on any screen from an automatic whole-topic fold", () => {
  for (const source of ["dismiss", "legacy"]) {
    const { events } = paint(
      `<div data-unit="subject-dismissed:t-abcd" class="subject-group subject-group--dismissed" data-topic-closure="${source}"><div class="subject-bar-body" hidden>${main}</div></div>`,
    );
    expect(events).toHaveLength(2);
    expect(events[0]).toContain("topic-close why=" + (source === "dismiss" ? "dismiss" : "auto"));
    expect(events[1]).toContain("answer-fold why=" + (source === "dismiss" ? "tap" : "auto"));
  }
});

it("attributes the closing of an earlier-answer bar only to a tap on that bar", () => {
  const bar =
    '<div class="subject-group"><button class="subject-bar" data-tid="tb-test"></button><div class="subject-bar-body" hidden>' +
    main +
    "</div></div>";
  expect(paint(bar, "tb-test").events[0]).toContain("why=tap");
  expect(paint(bar, "tb-other").events[0]).toContain("why=auto");
});
