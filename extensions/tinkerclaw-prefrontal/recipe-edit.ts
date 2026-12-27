/**
 * FORK 2026-12-22: recipe-edit — change one thing in a recipe's text and leave every other byte alone.
 *
 * The self-apply loop (recipe-apply.ts) used to parse a recipe and write it anew. The parsed form does not hold
 * everything the runner reads, so sharpening one step lost tool limits, sub-recipes, parameters, sections and the version.
 * These edits work on the text. Each throws, with the reason, when the change does not fit the recipe.
 */

import { isSeq, parseDocument } from "yaml";
import { oneLine, renderStep, type RecipeStepSpec } from "./recipe-author.js";
import { normTitle, siblingHeading, splitSteps } from "./recipe-extract.js";
import { parseKitStepsAndParallelism } from "./recipe-runner.js";
import { isDirectiveLine } from "./recipe-types.js";

const FRONTMATTER_RE = /^---\n([\s\S]+?)\n---\n/;
const NOTE_RE = /^\*\*(?:Tools|Done when):\*\*/i;
/** A paragraph with the tools or the criterion that ends the text. */
const LAST_NOTE_RE = /\n[ \t]*\n[ \t]*\*\*(?:Tools|Done when):\*\*(?:(?!\n[ \t]*\n)[^])*$/i;
/** The criterion with the lines it wraps onto. */
const DONE_WHEN_RE =
  /^[ \t]*\*\*Done when:\*\*(?:(?!\n[ \t]*(?:\n|\*\*(?:Tools|Done when):\*\*))[^])*/im;

/** In the runner's order, which is the order of a plan's rows. */
const stepsOf = (text: string) => splitSteps(text).sort((a, b) => a.number - b.number);
const hasNote = (s: string) => s.split("\n").some((line) => NOTE_RE.test(line.trim()));

/**
 * Where a step keeps its own words, `from` to `to`: below its directives and the paragraphs with its tools and its
 * criterion, above such paragraphs at its end, and above a section behind the last step (`## Constraints`).
 */
function locate(text: string, index: number) {
  const step = stepsOf(text)[index];
  if (!step) {
    throw new Error(`step ${index} out of range`);
  }
  const top = step.start + step.headingLen;
  const end = top + (siblingHeading(text.slice(top, step.end), step.level)?.at ?? step.end - top);
  let from = end;
  let at = top;
  let inNote = false;
  for (const line of text.slice(top, end).split("\n")) {
    if (line.trim() === "") {
      inNote = false;
    } else if (NOTE_RE.test(line.trim())) {
      inNote = true;
    } else if (!inNote && !isDirectiveLine(line)) {
      from = at;
      break;
    }
    at += line.length + 1;
  }
  let to = from + text.slice(from, end).trimEnd().length;
  for (;;) {
    const note = LAST_NOTE_RE.exec(text.slice(from, to));
    if (!note) {
      break;
    }
    to = from + text.slice(from, from + note.index).trimEnd().length;
  }
  return { step, top, from, to, end };
}

/** A change inside one step must leave the list of steps as it should be; a numbered heading in the new text would not. */
function withSteps(next: string, titles: string[]): string {
  const now = stepsOf(next).map((s) => normTitle(s.title));
  if (JSON.stringify(now) !== JSON.stringify(titles.map(normTitle))) {
    throw new Error("the new text changes the list of steps");
  }
  return next;
}

/** The title of a step and the words a rewrite may change. */
export function stepProse(text: string, index: number): { title: string; prose: string } {
  const { step, from, to } = locate(text, index);
  const prose = text.slice(from, to);
  if (!prose) {
    throw new Error(`step ${index + 1} has no instruction text of its own`);
  }
  if (hasNote(prose)) {
    throw new Error(`step ${index + 1} has its tools or its criterion in the middle of its text`);
  }
  return { title: step.title, prose };
}

export function replaceStepProse(text: string, index: number, prose: string): string {
  const { from, to } = locate(text, index);
  const words = prose.trim();
  const first = words.split("\n", 1)[0];
  if (isDirectiveLine(first) || NOTE_RE.test(first)) {
    throw new Error(`the new text starts with a directive: ${first}`);
  }
  return withSteps(
    text.slice(0, from) + words + text.slice(to),
    stepsOf(text).map((s) => s.title),
  );
}

export function setDoneWhen(text: string, index: number, doneWhen: string): string {
  const { top, from, to, end } = locate(text, index);
  if (!oneLine(doneWhen)) {
    throw new Error("the new criterion is empty");
  }
  const line = `**Done when:** ${oneLine(doneWhen)}`;
  const find = (a: number, b: number) => {
    const m = DONE_WHEN_RE.exec(text.slice(a, b));
    return m ? { at: a + m.index, old: m[0].trimEnd() } : undefined;
  };
  const found = find(top, from) ?? find(to, end);
  let next: string;
  if (found) {
    if (from === end && found.old.includes("\n")) {
      throw new Error(`step ${index + 1} has its task and its criterion in one paragraph`);
    }
    next = text.slice(0, found.at) + line + text.slice(found.at + found.old.length);
  } else if (hasNote(text.slice(from, to))) {
    throw new Error(`step ${index + 1} has its tools or its criterion in the middle of its text`);
  } else if (from < end) {
    next = `${text.slice(0, from)}${line}\n\n${text.slice(from)}`;
  } else {
    const at = top + text.slice(top, end).trimEnd().length;
    next = `${text.slice(0, at)}\n\n${line}${text.slice(at)}`;
  }
  return withSteps(
    next,
    stepsOf(text).map((s) => s.title),
  );
}

/** Put a new step at place `at` (0-based). Whatever names a later step by its number then names it by the next one. */
export function insertStep(source: string, at: number, spec: RecipeStepSpec): string {
  const titles = splitSteps(source).map((s) => s.title);
  if (titles.length === 0 || !splitSteps(source).every((s, i) => s.number === i + 1)) {
    throw new Error("the steps are not numbered 1, 2, 3, … in order");
  }
  if (!Number.isInteger(at) || at < 0 || at > titles.length) {
    throw new Error(`the new step cannot stand at place ${at + 1} of ${titles.length + 1}`);
  }
  const title = oneLine(spec.title);
  const body = spec.body.trim();
  if (!title || !body) {
    throw new Error("the new step needs a title and a body");
  }
  if (isDirectiveLine(body.split("\n", 1)[0])) {
    throw new Error(`the new step starts with a directive: ${body.split("\n", 1)[0]}`);
  }

  const headLength = FRONTMATTER_RE.exec(source)?.[0].length ?? 0;
  const text =
    source.slice(0, headLength) +
    source
      .slice(headLength)
      .replace(/\bsteps\.(\d+)\.out\b/g, (ref, n: string) =>
        Number(n) > at ? `steps.${Number(n) + 1}.out` : ref,
      );
  const steps = splitSteps(text);
  const place = at < steps.length ? steps[at].start : locate(text, at - 1).end;
  const { level } = steps[Math.min(at, steps.length - 1)];
  const block = renderStep(
    {
      ...spec,
      body,
      ...(spec.tools ? { tools: spec.tools.map(oneLine) } : {}),
      ...(spec.doneWhen ? { doneWhen: oneLine(spec.doneWhen) } : {}),
    },
    `${"#".repeat(level)} ${at + 1}. ${title}`,
  );
  let after = text;
  for (const s of steps.slice(at).toReversed()) {
    const heading = text.slice(s.start, s.start + s.headingLen);
    after =
      after.slice(0, s.start) +
      heading.replace(/\d+/, String(s.number + 1)) +
      after.slice(s.start + s.headingLen);
  }
  after = after.slice(place);
  const before = text.slice(0, place);
  const gap = before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  return withSteps(regroup(`${before}${gap}${block}\n${after && "\n"}${after}`, at), [
    ...titles.slice(0, at),
    title,
    ...titles.slice(at),
  ]);
}

/** The parallel groups after a step was put in at place `at`: the new step is a group of its own. */
function regroup(text: string, at: number): string {
  const fm = FRONTMATTER_RE.exec(text)?.[1];
  const node =
    fm === undefined ? undefined : parseDocument(fm).getIn(["parallelism", "groups"], true);
  const groups = parseKitStepsAndParallelism(text).parallelism?.groups;
  if (fm === undefined || !isSeq(node) || !node.range || !groups) {
    return text; // without groups the steps run one after the other
  }
  if (!groups.every(Array.isArray)) {
    throw new Error("the parallel groups of the recipe cannot be read");
  }
  const next = groups.map((g) => g.map((i) => (i >= at ? i + 1 : i)));
  const follower = groups.findIndex((g) => g.includes(at));
  next.splice(follower < 0 ? next.length : follower, 0, [at]);

  const [start, end] = node.range;
  const items = next.map((g) => `[${g.join(", ")}]`);
  const indent = " ".repeat(start - (fm.lastIndexOf("\n", start - 1) + 1));
  const list = node.flow ? `[${items.join(", ")}]` : items.map((i) => `- ${i}`).join(`\n${indent}`);
  const length = fm.slice(start, end).trimEnd().length;
  const offset = "---\n".length + start;
  return text.slice(0, offset) + list + text.slice(offset + length);
}
