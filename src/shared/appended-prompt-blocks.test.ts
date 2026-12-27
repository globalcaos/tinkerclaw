import { describe, expect, it } from "vitest";
import {
  APPENDED_PROMPT_BLOCKS,
  FRACTAL_DOCTRINE_MARKER,
  QUEUED_LEAD,
  splitRecallPack,
  withoutLeadingPromptBlocks,
} from "./appended-prompt-blocks.js";

/** Cut a prompt the way its readers do (session-rewind.ts composerText): at every block that matches. */
function cut(raw: string): string {
  let s = raw;
  for (const re of APPENDED_PROMPT_BLOCKS) {
    const m = re.exec(s);
    if (m) {
      s = s.slice(0, m.index);
    }
  }
  return s.trim();
}

// FORK 2026-10-09 (Fractal v2, charter C4) — new prompts open the doctrine with a neutral marker
// instead of "After your reply…"; old transcripts keep the old literal, so both must cut.
describe("APPENDED_PROMPT_BLOCKS — the Fractal doctrine seam", () => {
  it("names the C4 marker literally", () => {
    expect(FRACTAL_DOCTRINE_MARKER).toBe("⟦FRACTAL-DOCTRINE⟧");
  });

  it("cuts the old literal seam (old transcripts)", () => {
    expect(
      cut(
        "are you stuck?\n\n---\n\n**After your reply, append a 🌿 FRACTAL reflection section** doctrine…",
      ),
    ).toBe("are you stuck?");
  });

  it("cuts the new marker seam at the same position", () => {
    expect(cut("are you stuck?\n\n---\n\n⟦FRACTAL-DOCTRINE⟧\n# 🌿 FRACTAL core\n\nchapter")).toBe(
      "are you stuck?",
    );
  });

  it("cuts the new marker before the chat-row contract too", () => {
    expect(
      cut(
        "do X\n\n---\n\n⟦FRACTAL-DOCTRINE⟧\ncore\n\n<!-- TINKERCLAW chat-row contract -->\nBefore EVERY tool call",
      ),
    ).toBe("do X");
  });

  it("leaves a marker the owner merely quotes, with no rule before it, alone", () => {
    expect(cut("what does ⟦FRACTAL-DOCTRINE⟧ mean?")).toBe("what does ⟦FRACTAL-DOCTRINE⟧ mean?");
  });
});

// FORK 2026-12-13 (recall line): the seam rule. Invented text, shaped like the stored turns.
const PACK = [
  "## Retrieved Memory Context",
  "[2026-12-06T07:37:17] [agent_message] the lamp test passed on the bench",
  "[2026-12-07T09:02:44] [user_message] order two more relays",
].join("\n");
const HUMOR = "## Humor: the purple line only\nKeep it dry.";
const CRON =
  "[cron:2f60a494-ee03-45e4-aa73-f9dc54ac816a garden hourly review] Continue the review.";
const STAMPED = "[Sat 2026-12-12 20:43 GMT+1] how warm is the shed?";

describe("splitRecallPack — the recall-line seam rule", () => {
  it("ends the pack at the delivery stamp", () => {
    expect(splitRecallPack(`${PACK}\n\n${STAMPED}`)).toEqual({
      lead: "",
      pack: PACK,
      rest: STAMPED,
    });
  });

  it("ends the pack and the plugin blocks after it at a cron mark", () => {
    expect(splitRecallPack(`${PACK}\n\n${HUMOR}\n\n${CRON}`)).toEqual({
      lead: "",
      pack: `${PACK}\n\n${HUMOR}`,
      rest: CRON,
    });
  });

  it("takes the LAST stamp or mark, so ones quoted inside an old pack stay in the pack", () => {
    const nested = [
      "## From the Shared Memory Bank",
      "[2026-12-05T10:00:00] [user_message] ## Retrieved Memory Context",
      "[Fri 2026-12-04 08:00 GMT+1] an old prompt",
      "[cron:11111111-2222-3333-4444-555555555555 old job] old body",
    ].join("\n");
    const out = splitRecallPack(`${nested}\n\n${STAMPED}`);
    expect(out).toEqual({ lead: "", pack: nested, rest: STAMPED });
  });

  it("keeps the Queued lead apart", () => {
    expect(splitRecallPack(`${QUEUED_LEAD}\n${PACK}\n\n${STAMPED}`)).toEqual({
      lead: QUEUED_LEAD,
      pack: PACK,
      rest: STAMPED,
    });
  });

  it("makes the whole text context when no stamp or mark follows", () => {
    expect(splitRecallPack(`${PACK}\n\n${HUMOR}`)).toEqual({
      lead: "",
      pack: `${PACK}\n\n${HUMOR}`,
      rest: "",
    });
  });

  // FORK 2026-12-13 (standing jobs): recall off leaves the humour block first.
  it("cuts a humour-only opener at a cron mark or a stamp, and not at all with no seam", () => {
    expect(splitRecallPack(`${HUMOR}\n\n${CRON}`)).toEqual({ lead: "", pack: HUMOR, rest: CRON });
    expect(splitRecallPack(`${HUMOR}\n\n${STAMPED}`)).toEqual({
      lead: "",
      pack: HUMOR,
      rest: STAMPED,
    });
    expect(splitRecallPack(`${HUMOR}\n\nno seam`)).toBeNull();
  });

  it("returns null when the turn has no pack", () => {
    expect(splitRecallPack(STAMPED)).toBeNull();
    expect(splitRecallPack(`${QUEUED_LEAD}\n${STAMPED}`)).toBeNull();
    expect(splitRecallPack(`please read this:\n${PACK}\n${STAMPED}`)).toBeNull();
  });
});

describe("LEADING_PROMPT_BLOCKS — the recall pack entry", () => {
  it("takes the pack off a stamped turn", () => {
    expect(withoutLeadingPromptBlocks(`${PACK}\n\n${STAMPED}`)).toBe(STAMPED);
  });

  it("takes the pack and plugin blocks off a cron turn", () => {
    expect(withoutLeadingPromptBlocks(`${PACK}\n\n${HUMOR}\n\n${CRON}`)).toBe(CRON);
  });

  it("takes a Queued lead with the pack", () => {
    expect(withoutLeadingPromptBlocks(`${QUEUED_LEAD}\n${PACK}\n\n${STAMPED}`)).toBe(STAMPED);
  });

  it("leaves a turn with no pack alone", () => {
    expect(withoutLeadingPromptBlocks(STAMPED)).toBe(STAMPED);
  });

  // FORK 2026-12-22: with recall and the humor note off, one of the prefrontal plugin's notes opens the turn.
  it.each([
    "effort_adaptation",
    "branch_decompose",
    "active_recipe",
    "recipe_gap",
    "recipe_low_confidence",
    "corf_debate",
    "forcing_questions",
  ])("takes a leading <%s> note off", (tag) => {
    const note = `<${tag} level="deep">\nThink it through.\n</${tag}>`;
    expect(withoutLeadingPromptBlocks(`${note}\n\n${STAMPED}`)).toBe(STAMPED);
    expect(withoutLeadingPromptBlocks(`what does ${note} mean?`)).toBe(`what does ${note} mean?`);
  });

  it("takes the recipe advice off in front of such a note", () => {
    const advice = '<recipe_advice v="1">Use: garden</recipe_advice>';
    const questions = "<forcing_questions>\nWhat is asked?\n</forcing_questions>";
    expect(withoutLeadingPromptBlocks(`${advice}\n\n${questions}\n\n${STAMPED}`)).toBe(STAMPED);
  });

  it("takes a humour-only opener off a cron turn and a stamped turn, never off a text with no seam", () => {
    expect(withoutLeadingPromptBlocks(`${HUMOR}\n\n${CRON}`)).toBe(CRON);
    expect(withoutLeadingPromptBlocks(`${HUMOR}\n\n${STAMPED}`)).toBe(STAMPED);
    expect(withoutLeadingPromptBlocks(`${HUMOR}\n\nno seam`)).toBe(`${HUMOR}\n\nno seam`);
  });

  // FORK 2026-12-14 (green announce rows): an announce turn opens with Jev's advice tag before the humour block.
  it("takes a leading advice tag with the humour block off a stamped turn, never off a text with no seam", () => {
    const adv = '<recipe_advice source="Jev">Use: conversation-loop · source: Jev</recipe_advice>';
    expect(withoutLeadingPromptBlocks(`${adv}\n\n${HUMOR}\n\n${STAMPED}`)).toBe(STAMPED);
    expect(withoutLeadingPromptBlocks(`${adv}\n\n${STAMPED}`)).toBe(STAMPED);
    expect(splitRecallPack(`${adv}\n\n${HUMOR}\n\n${STAMPED}`)?.rest).toBe(STAMPED);
    expect(withoutLeadingPromptBlocks(`${adv}\n\nno seam`)).toBe(`${adv}\n\nno seam`);
  });
});
