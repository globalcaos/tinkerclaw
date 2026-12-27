/** The edits of a recipe's text, on every recipe of the library: the runner reads the change, and reads the rest as before. */
import { beforeAll, describe, expect, it } from "vitest";
import { insertStep, replaceStepProse, setDoneWhen, stepProse } from "../recipe-edit.js";
import { splitSteps } from "../recipe-extract.js";
import { collectRecipeTargets, readFirstCandidate } from "../recipe-locate.js";
import { parseKitStepsAndParallelism } from "../recipe-runner.js";

const recipes: { path: string; text: string; steps: number }[] = [];
beforeAll(async () => {
  for (const target of await collectRecipeTargets(
    new URL("../recipes", import.meta.url).pathname,
  )) {
    const hit = await readFirstCandidate(target);
    const steps = hit ? splitSteps(hit.text).length : 0;
    if (hit && steps > 0) {
      recipes.push({ ...hit, steps });
    }
  }
});

const read = (text: string) => parseKitStepsAndParallelism(text);
/** The edited text, or the reason it was refused. */
const attempt = (edit: () => string): { next?: string; refused?: string } => {
  try {
    return { next: edit() };
  } catch (err) {
    return { refused: (err as Error).message };
  }
};

describe("on every step of every shipped recipe", () => {
  it("new words change the words of that step and nothing else", () => {
    let done = 0;
    for (const { path, text, steps } of recipes) {
      for (let i = 0; i < steps; i++) {
        const edit = attempt(() => {
          const { prose } = stepProse(text, i);
          const next = replaceStepProse(text, i, "Do it in one go.");
          expect(next.length, path).toBe(text.length - prose.length + "Do it in one go.".length);
          return next;
        });
        if (edit.next === undefined) {
          expect(edit.refused, path).toMatch(
            /^step \d+ has (no instruction text of its own|its tools or its criterion in the middle)/,
          );
          continue;
        }
        done++;
        const was = read(text);
        const now = read(edit.next);
        expect(now.parallelism, path).toEqual(was.parallelism);
        expect(now.steps.map((s) => s.title)).toEqual(was.steps.map((s) => s.title));
        now.steps.forEach((s, n) => {
          if (n !== i) {
            expect(s.body, path).toBe(was.steps[n].body);
          }
        });
        expect(now.steps[i].body, path).toContain("Do it in one go.");
      }
    }
    expect(done).toBeGreaterThan(300);
  });

  it("a new criterion changes that line and nothing else", () => {
    for (const { path, text, steps } of recipes) {
      for (let i = 0; i < steps; i++) {
        const { next } = attempt(() => setDoneWhen(text, i, "it is proven"));
        if (next === undefined) {
          continue;
        }
        const was = read(text);
        const now = read(next);
        expect(now.steps[i].body, path).toContain("**Done when:** it is proven");
        const words = attempt(() => stepProse(text, i).prose).next;
        if (words !== undefined) {
          expect(stepProse(next, i).prose, path).toBe(words);
        }
        expect(now.steps.filter((_, n) => n !== i)).toEqual(was.steps.filter((_, n) => n !== i));
      }
    }
  });

  it("a new step keeps the others, their order and their groups", () => {
    let done = 0;
    for (const { path, text, steps } of recipes) {
      for (let at = 0; at <= steps; at++) {
        const { next, refused } = attempt(() =>
          insertStep(text, at, { title: "Check first", body: "Look before you go." }),
        );
        if (next === undefined) {
          expect(refused, path).toBe("the steps are not numbered 1, 2, 3, … in order");
          continue;
        }
        done++;
        const was = read(text);
        const now = read(next);
        expect(now.steps[at].title, path).toBe("Check first");
        const kept = now.steps.filter((_, n) => n !== at);
        const bodies = kept.map((s) =>
          s.body.replace(/\bsteps\.(\d+)\.out\b/g, (ref, n: string) =>
            Number(n) > at ? `steps.${Number(n) - 1}.out` : ref,
          ),
        );
        if (at === steps) {
          // the runner reads a section behind the steps as the end of the last one; it stays behind the new last step
          bodies.push(
            `${bodies.pop()}\n\n${now.steps[at].body.replace("Look before you go.", "").trim()}`.trim(),
          );
        }
        expect(bodies, path).toEqual(was.steps.map((s) => s.body));
        expect(kept.map((s) => s.title)).toEqual(was.steps.map((s) => s.title));
        if (was.parallelism) {
          const back = now
            .parallelism!.groups.filter((g) => !g.includes(at))
            .map((g) => g.map((n) => (n > at ? n - 1 : n)));
          expect(back, path).toEqual(was.parallelism.groups);
        }
      }
    }
    expect(done).toBeGreaterThan(300);
  });
});
