import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedCards } from "openclaw/plugin-sdk/fork-thalamus";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type LessonsConfig } from "../src/config.js";
import { createCorrectionCapture } from "../src/correction-capture.js";
import { LESSON_SPECS } from "../src/lesson-ladder.js";
import { appendLessonLine, createLessonSleep, LESSONS_HEADING } from "../src/lesson-sleep.js";
import { ThalamusStore } from "../src/store.js";

// The nightly pass on a real folder: a workspace with its always-read files, a skills folder and a notes folder, in a
// temp directory. What it may write is the point: watch changes no rule file, apply adds only a line that tightens.

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 25, 4, 15);
const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8"),
) as {
  configSchema: { properties: { lessons: { properties: Record<string, { default?: unknown }> } } };
};

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function workspace(files: Record<string, string>, mtimeMs = NOW - 30 * DAY) {
  const root = mkdtempSync(join(tmpdir(), "lesson-sleep-"));
  dirs.push(root);
  const ws = join(root, "ws");
  for (const [rel, text] of Object.entries(files)) {
    const p = join(ws, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
    utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
  }
  return { root, ws, data: join(root, "data") };
}

function pass(
  w: { ws: string; data: string },
  mode: LessonsConfig["mode"],
  store = new ThalamusStore(":memory:"),
  now = NOW,
  over: Partial<Parameters<typeof createLessonSleep>[0]> = {},
) {
  const cfg = parseConfig({ lessons: { mode } }).lessons;
  const sleep = createLessonSleep({
    store: () => store,
    config: () => cfg,
    dataDir: w.data,
    workspaceDir: () => w.ws,
    noteDirs: () => [join(w.ws, "memory")],
    cards: () => [],
    now: () => now,
    ...over,
  });
  return { sleep, store };
}

const correction = (
  store: ThalamusStore,
  runId: string,
  ts: number,
  words: string,
  cls = "reply_language",
  cards: Array<{ id: string; name: string; kind: string }> = [],
) =>
  store.addCorrection({
    ts,
    session: "agent:main:tinker:t",
    runId,
    cls,
    via: "rule",
    cards,
    words,
  });

describe("config", () => {
  it("ships watch-only, and a typo is off", () => {
    expect(parseConfig({}).lessons).toEqual({
      mode: "watch",
      minSlips: 2,
      windowHours: 24,
      alwaysRead: [],
      taskDirs: [],
      noteDirs: [],
      target: "",
    });
    expect(manifest.configSchema.properties.lessons.properties.mode.default).toBe("watch");
    expect(manifest.configSchema.properties.lessons.properties.minSlips.default).toBe(2);
    expect(parseConfig({ lessons: { mode: "aply" } }).lessons.mode).toBe("off");
    expect(parseConfig({ lessons: { minSlips: 1 } }).lessons.minSlips).toBe(2);
  });
});

describe("the nightly pass", () => {
  const files = {
    "AGENTS.md": "# AGENTS\n\n## Tools\n\nSkills provide your tools.\n",
    "USER.md": "- Reply in English even when the files on disk are Catalan or Spanish.\n",
    "memory/language.md": "Reply in the same language he uses.\n",
  };

  it("watch: finds why the lesson slipped, drafts the repair, and changes no rule file", async () => {
    const w = workspace(files);
    const { sleep, store } = pass(w, "watch");
    correction(store, "r1", NOW - 5 * 3_600_000, "why did you switch to Spanish");
    correction(store, "r2", NOW - 2 * 3_600_000, "wrong language again");
    const out = await sleep.run({ dry: false });
    expect(out).toMatchObject({
      ok: true,
      mode: "watch",
      corrections: 2,
      applied: [],
      lessons: [{ id: "reply_language", status: "repair", cause: "not-loaded", rungAfter: 1 }],
    });
    for (const [rel, text] of Object.entries(files)) {
      expect(readFileSync(join(w.ws, rel), "utf8")).toBe(text);
    }
    const report = readFileSync(join(w.data, "lessons", "reports", "2026-10-25.md"), "utf8");
    expect(report).toContain("Why it slipped: not loaded");
    expect(report).toContain(`Repair: "${LESSON_SPECS.reply_language.rule}" in AGENTS.md.`);
    expect(report).toContain(`Yours to decide: ${join(w.ws, "USER.md")}:1`);
    const ledger = JSON.parse(readFileSync(join(w.data, "lessons", "ledger.json"), "utf8"));
    expect(ledger).toMatchObject({
      lastRunTs: NOW,
      lessons: { reply_language: { slipCount: 2, rung: 1 } },
    });
  });

  it("a dry run writes nothing at all and returns the same report", async () => {
    const w = workspace(files);
    const { sleep, store } = pass(w, "apply");
    correction(store, "r1", NOW - 5 * 3_600_000, "why did you switch to Spanish");
    correction(store, "r2", NOW - 2 * 3_600_000, "wrong language again");
    const out = await sleep.run({ dry: true });
    expect(out).toMatchObject({ ok: true, dry: true, applied: [] });
    expect(existsSync(w.data)).toBe(false);
    expect(readFileSync(join(w.ws, "AGENTS.md"), "utf8")).toBe(files["AGENTS.md"]);
  });

  it("apply: adds the tightening line where it is read every turn, never strikes a line, and reads it there the next night", async () => {
    const w = workspace(files);
    const { sleep, store } = pass(w, "apply");
    correction(store, "r1", NOW - 5 * 3_600_000, "why did you switch to Spanish");
    correction(store, "r2", NOW - 2 * 3_600_000, "wrong language again");
    const out = await sleep.run({ dry: false });
    expect(out.ok && out.applied).toHaveLength(1);
    const agents = readFileSync(join(w.ws, "AGENTS.md"), "utf8");
    expect(agents).toContain(`${LESSONS_HEADING}\n`);
    expect(agents).toContain(
      `- ${LESSON_SPECS.reply_language.rule} _(nightly lesson 2026-10-25: corrected 2 times)_`,
    );
    // The opposing line is the owner's to strike: untouched.
    expect(readFileSync(join(w.ws, "USER.md"), "utf8")).toBe(files["USER.md"]);

    // The next night: one more slip. The rule is now in view, and the opposing line is the cause.
    const next = createLessonSleep({
      store: () => store,
      config: () => parseConfig({ lessons: { mode: "apply" } }).lessons,
      dataDir: w.data,
      workspaceDir: () => w.ws,
      noteDirs: () => [join(w.ws, "memory")],
      cards: () => [],
      now: () => NOW + DAY,
    });
    correction(store, "r3", NOW + DAY - 3_600_000, "Spanish, please");
    const night2 = await next.run({ dry: false });
    expect(night2).toMatchObject({
      lessons: [{ id: "reply_language", status: "repair", cause: "contradicted", rungAfter: 3 }],
      applied: [],
    });
    expect(readFileSync(join(w.ws, "AGENTS.md"), "utf8")).toBe(agents);
  });

  it("a second pass asked for while one runs gets the answer of that one, and its report stays", async () => {
    const w = workspace(files);
    const { sleep, store } = pass(w, "apply");
    correction(store, "r1", NOW - 5 * 3_600_000, "why did you switch to Spanish");
    correction(store, "r2", NOW - 2 * 3_600_000, "wrong language again");
    const [first, second] = await Promise.all([
      sleep.run({ dry: false }),
      sleep.run({ dry: false }),
    ]);
    expect(first.ok && first.applied).toHaveLength(1);
    expect(readFileSync(join(sleep.dir, "reports", "2026-10-25.md"), "utf8")).toContain(
      `Added: "${LESSON_SPECS.reply_language.rule}" in AGENTS.md.`,
    );
    expect(second).toEqual(first);
    // The next call is a pass of its own again.
    expect(await sleep.run({ dry: false })).toMatchObject({ ok: true, corrections: 0 });
  });

  it("apply: a target that cannot be written costs one line, not the pass", async () => {
    // AGENTS.md is a folder here; a folder that takes no new file fails the same way.
    const w = workspace({
      "AGENTS.md/x.txt": "x",
      "memory/language.md": "Reply in his language.\n",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sleep, store } = pass(w, "apply");
    correction(store, "r1", NOW - 5 * 3_600_000, "why did you switch to Spanish");
    correction(store, "r2", NOW - 2 * 3_600_000, "wrong language again");
    const out = await sleep.run({ dry: false });
    expect(out).toMatchObject({ ok: true, applied: [], lessons: [{ cause: "not-loaded" }] });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not added to .*AGENTS\.md: .*EISDIR/));
    // The report still asks for the line, and the night is on record.
    expect(readFileSync(join(sleep.dir, "reports", "2026-10-25.md"), "utf8")).toContain(
      `Repair: "${LESSON_SPECS.reply_language.rule}" in AGENTS.md.`,
    );
    expect(JSON.parse(readFileSync(sleep.ledgerPath, "utf8"))).toMatchObject({ lastRunTs: NOW });
  });

  it("drafts a check, under the data folder, for a rule in view, clear, unopposed and still broken", async () => {
    const w = workspace({
      "AGENTS.md": `- ${LESSON_SPECS.dont_ask.rule}\n`,
    });
    const { sleep, store } = pass(w, "watch");
    correction(store, "r1", NOW - 6 * 3_600_000, "do it yourself", "dont_ask");
    correction(store, "r2", NOW - 3_600_000, "don't ask me to run commands", "dont_ask");
    const out = await sleep.run({ dry: false });
    expect(out).toMatchObject({ lessons: [{ id: "dont_ask", status: "promoted", rungAfter: 4 }] });
    const draft = readFileSync(join(w.data, "lessons", "checks", "dont_ask.md"), "utf8");
    expect(draft).toContain("**How it starts:** watch-only.");
    expect(draft).toContain(`"don't ask me to run commands"`);
  });

  it("a rule that was sharpened after the last slip is not called still broken: the new text gets its chance", async () => {
    const w = workspace({ "AGENTS.md": `- ${LESSON_SPECS.dont_ask.rule}\n` });
    const store = new ThalamusStore(":memory:");
    const night = (n: number) => pass(w, "watch", store, NOW + n * DAY).sleep.run({ dry: false });
    const slip = (n: number) =>
      correction(store, `r${n}`, NOW + n * DAY - 5 * 3_600_000, "do it yourself", "dont_ask");
    slip(0);
    expect(await night(0)).toMatchObject({ lessons: [{ id: "dont_ask", status: "seen-once" }] });

    // The next evening it slips again, and wind-down sharpens the rule an hour before the pass.
    slip(1);
    const agents = join(w.ws, "AGENTS.md");
    writeFileSync(agents, `- ${LESSON_SPECS.dont_ask.rule} Never ask first.\n`);
    const edited = new Date(NOW + DAY - 3_600_000);
    utimesSync(agents, edited, edited);
    const second = await night(1);
    expect(second).toMatchObject({
      lessons: [{ id: "dont_ask", status: "waiting", rungAfter: 3 }],
    });
    expect(second.ok && second.report).toContain("Waiting for the next one.");
    expect(existsSync(join(w.data, "lessons", "checks"))).toBe(false);

    // A slip after the change is the proof it waited for.
    slip(2);
    expect(await night(2)).toMatchObject({ lessons: [{ id: "dont_ask", status: "promoted" }] });
  });

  // The rule of a named card is any line that names it, so what the day's note says about the card counts too.
  const tubeFetch = { id: "skill:tube-fetch", name: "tube-fetch", kind: "skill" };
  const cardRule = "Downloads: run the skill `tube-fetch` before improvising.";
  const all = (notes: string[]) => notes.map((note) => `- ${note}\n`).join("");
  const newest = (notes: string[]) => `- ${notes.at(-1)}\n`;
  const onOneLine = (notes: string[]) => `- Downloads: ${notes.join(", ")}\n`;

  it.each([
    ["the rule of a class", LESSON_SPECS.dont_ask.rule, "dont_ask", [], "", all],
    ["a card it names", cardRule, "use_existing", [tubeFetch], ": done without tube-fetch", all],
    ["a card, its rule repeated", cardRule, "use_existing", [tubeFetch], ": tube-fetch first", all],
    ["old lines leave", cardRule, "use_existing", [tubeFetch], ": tube-fetch first", newest],
    ["on one line", cardRule, "use_existing", [tubeFetch], ": tube-fetch first", onOneLine],
  ])(
    "a rule that slips every day moves up to a check, although the memory index gets its line every evening: %s",
    async (_name, rule, cls, cards, says, indexOf) => {
      const w = workspace({ "AGENTS.md": `- ${rule}\n`, "MEMORY.md": "# Memory\n" });
      const store = new ThalamusStore(":memory:");
      const statuses: string[] = [];
      const notes: string[] = [];
      for (let n = 0; n < 3; n++) {
        const now = NOW + n * DAY;
        correction(store, `r${n}`, now - 5 * 3_600_000, "do it yourself", cls, cards);
        // The evening routine files the day's notes, and their lines in the index, before it calls the pass.
        const index = join(w.ws, "MEMORY.md");
        notes.push(`[note ${n}](memory/note-${n}.md)${says}`);
        writeFileSync(index, `# Memory\n${indexOf(notes)}`);
        utimesSync(index, new Date(now - 600_000), new Date(now - 600_000));
        const out = await pass(w, "watch", store, now).sleep.run({ dry: false });
        statuses.push(out.ok ? out.lessons[0].status : out.error);
      }
      // The first night proves nothing: the index changed after the slip. The same line stood there one night later.
      expect(statuses).toEqual(["seen-once", "promoted", "watching"]);
    },
  );

  it.each([
    [
      "a sentence",
      cardRule,
      "Every download goes through `tube-fetch`, never through another tool.",
    ],
    [
      "a link",
      "[tube-fetch](skills/tube-fetch/SKILL.md): run it before another tool.",
      "[tube-fetch](skills/tube-fetch/SKILL.md): every download goes through it, never through another tool.",
    ],
  ])(
    "a card's rule that was rewritten after the slip gets its chance, although a note names the card: %s",
    async (_form, rule, rewritten) => {
      const w = workspace({
        "AGENTS.md": `- ${rule}\n`,
        "MEMORY.md": "- [downloads](memory/downloads.md): done without tube-fetch\n",
      });
      const store = new ThalamusStore(":memory:");
      const night = async (n: number, line: string) => {
        const now = NOW + n * DAY;
        const evening = new Date(now - 3_600_000); // the file is written every evening, after the slip
        correction(store, `r${n}`, now - 5 * 3_600_000, "do it", "use_existing", [tubeFetch]);
        writeFileSync(join(w.ws, "AGENTS.md"), `- ${line}\n`);
        utimesSync(join(w.ws, "AGENTS.md"), evening, evening);
        const out = await pass(w, "watch", store, now).sleep.run({ dry: false });
        return out.ok ? out.lessons[0].status : out.error;
      };
      expect(await night(0, rule)).toBe("seen-once");
      expect(await night(1, rewritten)).toBe("waiting");
      expect(await night(2, rewritten)).toBe("promoted");
    },
  );

  it("a slip whose cause was repaired before the pass proves nothing: the rule gets its chance first", async () => {
    const w = workspace({
      "AGENTS.md": `- ${LESSON_SPECS.dont_ask.rule}\n`,
      "MEMORY.md": "# Memory\n",
    });
    const store = new ThalamusStore(":memory:");
    const statuses: string[] = [];
    const day = async (n: number, repaired: boolean) => {
      const now = NOW + n * DAY;
      const changed = (name: string, at: Date) => utimesSync(join(w.ws, name), at, at);
      correction(store, `r${n}`, now - 6 * 3_600_000, "do it yourself", "dont_ask");
      if (repaired) {
        // A line that said the opposite had got into the file that morning. The owner struck it after the slip.
        changed("AGENTS.md", new Date(now - 5 * 3_600_000));
      }
      changed("MEMORY.md", new Date(now - 600_000)); // as every evening
      const out = await pass(w, "watch", store, now).sleep.run({ dry: false });
      statuses.push(out.ok ? out.lessons[0].status : out.error);
    };
    await day(0, false);
    await day(1, true);
    expect(statuses).toEqual(["seen-once", "waiting"]);
    expect(existsSync(join(w.data, "lessons", "checks"))).toBe(false);
    await day(2, false);
    expect(statuses[2]).toBe("promoted");
  });

  describe("a slip from before its cause was repaired waits too, when", () => {
    const rule = "- Always reply in the language the owner is typing.\n";

    /** The lesson slips 6 hours before each pass. The given files are written an hour before it, or in the morning. */
    function evenings(w: ReturnType<typeof workspace>) {
      const store = new ThalamusStore(":memory:");
      let now = NOW - DAY;
      return async (files: Record<string, string> = {}, hoursBefore = 1) => {
        now += DAY;
        correction(store, `r${now}`, now - 6 * 3_600_000, "wrong language again");
        const at = new Date(now - hoursBefore * 3_600_000);
        for (const [rel, text] of Object.entries(files)) {
          writeFileSync(join(w.ws, rel), text);
          utimesSync(join(w.ws, rel), at, at);
        }
        const out = await pass(w, "watch", store, now).sleep.run({ dry: false });
        return out.ok ? out.lessons[0].status : out.error;
      };
    }

    it("the rule stands in two files and only one of its lines was sharpened", async () => {
      const evening = evenings(workspace({ "SOUL.md": rule }));
      const agents = (line: string) => ({ "AGENTS.md": `- ${line}\n` }); // written every evening
      const sharper = agents("Never answer in another language than the last message.");
      expect(await evening(agents("Answer in the language of the last message."))).toBe(
        "seen-once",
      );
      expect(await evening(sharper)).toBe("waiting");
      expect(await evening(sharper)).toBe("promoted");
    });

    const skill = "skills/translate/SKILL.md";
    const other = "skills/garden/SKILL.md";

    it.each<[string, Record<string, string>, number]>([
      ["and was struck", { [skill]: "" }, 1],
      ["and the whole skill was taken away", {}, 1],
      ["and it was taken away on a day that began with another one", { [other]: "Water it.\n" }, 9],
    ])("the line that said the opposite stood in a skill, %s", async (_how, files, hoursBefore) => {
      const says = "Always answer in English.\n";
      const w = workspace({ "AGENTS.md": rule, [skill]: says, [other]: "Dig.\n" });
      const evening = evenings(w);
      expect(await evening()).toBe("seen-once");
      expect(await evening()).toBe("repair"); // the pass asks to strike that line
      if (!(skill in files)) {
        rmSync(join(w.ws, skill)); // no file is left whose time tells when
      }
      expect(await evening(files, hoursBefore)).toBe("waiting");
      expect(await evening()).toBe("promoted");
    });
  });

  it("a broken entry in the ledger does not stop the pass: it starts again, and the other lessons stay", async () => {
    const w = workspace(files);
    const { sleep, store } = pass(w, "watch");
    const entry = (cls: string) => ({
      id: cls,
      cls,
      title: cls,
      slips: [{ ts: NOW - DAY, runId: "r0", via: "rule", words: "x" }],
      slipCount: 1,
      rung: 0,
    });
    mkdirSync(sleep.dir, { recursive: true });
    writeFileSync(
      sleep.ledgerPath,
      JSON.stringify({
        version: 1,
        lastRunTs: NOW - DAY,
        lessons: {
          simpler: entry("simpler"),
          dont_ask: { ...entry("dont_ask"), slips: undefined },
          keep_going: null,
          purple_line: { ...entry("purple_line"), id: undefined },
          reply_language: { ...entry("reply_language"), cls: "no_such_class" },
          use_existing: { ...entry("use_existing"), title: undefined },
        },
      }),
    );
    const slipped = ["dont_ask", "purple_line", "reply_language", "use_existing"];
    for (const cls of slipped) {
      correction(store, `r-${cls}`, NOW - 3_600_000, "do it yourself", cls);
    }
    expect(await sleep.run({ dry: false })).toMatchObject({
      ok: true,
      lessons: slipped.map((id) => ({ id, status: "seen-once" })),
    });
    const { lessons } = JSON.parse(readFileSync(sleep.ledgerPath, "utf8"));
    expect(Object.keys(lessons).toSorted()).toEqual([...slipped, "simpler"].toSorted());
    expect(Object.values(lessons)).toMatchObject(Array(5).fill({ slipCount: 1 }));
  });

  it.each(["opposedIn", "cleanLines", "changedAfterSlip"])(
    "nor does one whose `%s` is no list",
    async (field) => {
      const w = workspace({ "AGENTS.md": `- ${LESSON_SPECS.dont_ask.rule}\n` });
      const { sleep, store } = pass(w, "watch");
      const slips = [{ ts: NOW - DAY, runId: "r0", via: "rule", words: "x" }];
      const entry = { id: "dont_ask", cls: "dont_ask", title: "x", slips, slipCount: 1, rung: 3 };
      const lessons = { dont_ask: { ...entry, [field]: 7 } };
      mkdirSync(sleep.dir, { recursive: true });
      writeFileSync(sleep.ledgerPath, JSON.stringify({ version: 1, lastRunTs: 0, lessons }));
      correction(store, "r1", NOW - 3_600_000, "do it yourself", "dont_ask");
      expect(await sleep.run({ dry: false })).toMatchObject({
        ok: true,
        lessons: [{ id: "dont_ask", status: "seen-once" }],
      });
    },
  );

  it("from the owner's prompt to the ledger: the capture keeps his words, a named card is its own lesson", async () => {
    const w = workspace({
      "AGENTS.md": "# AGENTS\n",
      "skills/youtube-ultimate/SKILL.md": "# youtube-ultimate\n",
    });
    const store = new ThalamusStore(":memory:");
    const cards = seedCards([
      { kind: "skill", name: "youtube-ultimate", description: "Download YouTube videos." },
    ]);
    let t = NOW - 4 * 3_600_000;
    const cap = createCorrectionCapture({
      store: () => store,
      cards: () => cards,
      now: () => t,
      emit: () => {},
      keep: (c) =>
        store.addCorrection({
          ts: t,
          session: c.input.sessionKey,
          runId: c.input.runId,
          cls: c.cls,
          via: c.via,
          cards: c.cards.map((x) => ({ id: x.id, name: x.name, kind: x.kind })),
          words: c.words,
        }),
    });
    const typed = (runId: string, text: string) => ({
      runId,
      sessionKey: "agent:main:tinker:abc",
      text,
      source: "tinker",
      trigger: "user",
    });
    cap.observe(typed("a", "Did you forget we have a youtube skill?"));
    t += 3_600_000;
    cap.observe(
      typed("b", "Why didn't you use the youtube-ultimate skill? We have a skill for this"),
    );
    expect(
      store.listCorrections().map((r) => [r.runId, r.cls, r.cards.map((c) => c.name)]),
    ).toEqual([
      ["a", "use_existing", ["youtube-ultimate"]],
      ["b", "use_existing", ["youtube-ultimate"]],
    ]);
    const { sleep } = pass(w, "watch", store);
    const out = await sleep.run({ dry: false });
    expect(out).toMatchObject({
      lessons: [
        {
          id: "use_existing:youtube-ultimate",
          status: "repair",
          cause: "not-loaded",
          rungAfter: 2,
        },
      ],
    });
  });

  it("two passes asked for at once do not write over each other: the second joins the first, and a slip that came in meanwhile counts in the next pass", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`slow/n${i}.md`, "Nothing about it here.\n"]),
    );
    const w = workspace({ ...files, ...many });
    let t = NOW;
    let reads = 0;
    const { sleep, store } = pass(w, "watch", undefined, undefined, {
      now: () => t,
      noteDirs: () => (reads++ === 0 ? [join(w.ws, "slow")] : []),
    });
    correction(store, "r1", NOW - 3_600_000, "wrong language");
    const first = sleep.run({ dry: false });
    await new Promise((r) => setImmediate(r)); // the first pass is reading its files
    t += 1000;
    correction(store, "r2", t, "wrong language again");
    await Promise.all([first, sleep.run({ dry: false })]);
    const ledger = () => JSON.parse(readFileSync(sleep.ledgerPath, "utf8"));
    expect(ledger().lessons.reply_language.slipCount).toBe(1);
    // The slip that came in while the first pass read is not lost: the next pass counts it.
    await sleep.run({ dry: false });
    expect(ledger().lessons.reply_language.slipCount).toBe(2);
  });

  it("a second pass on the same day keeps the first one's verdicts in the day's report", async () => {
    const w = workspace(files);
    let t = NOW;
    const { sleep, store } = pass(w, "watch", undefined, undefined, { now: () => t });
    correction(store, "r1", NOW - 2 * 3_600_000, "why did you switch to Spanish");
    correction(store, "r2", NOW - 3_600_000, "wrong language again");
    const out = await sleep.run({ dry: false });
    const path = out.ok ? out.reportPath! : "";
    const morning = readFileSync(path, "utf8");
    t += 3_600_000;
    await sleep.run({ dry: false });
    expect(readFileSync(path, "utf8")).toBe(morning); // nothing new, nothing written
    correction(store, "r3", t + 1000, "do it yourself", "dont_ask");
    t += 2000;
    await sleep.run({ dry: false });
    const evening = readFileSync(path, "utf8");
    expect(evening.startsWith(morning)).toBe(true);
    expect(evening).toContain("1 correction since the last pass");
  });

  it("forgets a lesson quiet for a year, but never that its check was declined", async () => {
    const w = workspace(files);
    const { sleep, store } = pass(w, "watch");
    const old = (id: string, check?: object) => ({
      id,
      cls: id,
      title: id,
      slips: [{ ts: NOW - 500 * DAY, runId: "r0", via: "rule", words: "x" }],
      slipCount: 2,
      rung: 3,
      ...check,
    });
    mkdirSync(sleep.dir, { recursive: true });
    const declined = { check: { path: "checks/simpler.md", at: 1 }, checkDeclinedAt: 2 };
    const lessons = { simpler: old("simpler", declined), keep_going: old("keep_going") };
    writeFileSync(sleep.ledgerPath, JSON.stringify({ version: 1, lastRunTs: 1, lessons }));
    correction(store, "r1", NOW - 3_600_000, "wrong language");
    await sleep.run({ dry: false });
    const ledger = JSON.parse(readFileSync(sleep.ledgerPath, "utf8"));
    expect(Object.keys(ledger.lessons).toSorted()).toEqual(["reply_language", "simpler"]);
    expect(ledger.lessons.simpler.checkDeclinedAt).toBe(2);
  });

  it("mode off runs nothing", async () => {
    const w = workspace(files);
    const { sleep } = pass(w, "off");
    expect(await sleep.run({ dry: false })).toEqual({ ok: false, error: "lessons-off" });
  });
});

describe("appendLessonLine", () => {
  it("puts the line inside its section when other sections follow, and never twice", () => {
    const w = workspace({
      "AGENTS.md": `# A\n\n${LESSONS_HEADING}\n\n- one\n\n## Later\n\ntext\n`,
    });
    const p = join(w.ws, "AGENTS.md");
    expect(appendLessonLine(p, "two", "_(n)_")).toBe("added");
    expect(readFileSync(p, "utf8")).toBe(
      `# A\n\n${LESSONS_HEADING}\n\n- one\n- two _(n)_\n\n## Later\n\ntext\n`,
    );
    expect(appendLessonLine(p, "two", "_(n)_")).toBe("present");
    expect(appendLessonLine(join(w.ws, "missing.md"), "x", "")).toBe("missing");
  });

  it.each([
    [
      "in a file with Windows line ends",
      `# A\r\n\r\n${LESSONS_HEADING}\r\n\r\n- one\r\n\r\n## Later\r\n\r\ntext\r\n`,
      `# A\r\n\r\n${LESSONS_HEADING}\r\n\r\n- one\r\n- two _(n)_\r\n\r\n## Later\r\n\r\ntext\r\n`,
    ],
    [
      "on the first line",
      `${LESSONS_HEADING}\n\n- one\n`,
      `${LESSONS_HEADING}\n\n- one\n- two _(n)_\n`,
    ],
    [
      "on a last line with no line end",
      `# A\n\n${LESSONS_HEADING}`,
      `# A\n\n${LESSONS_HEADING}\n- two _(n)_\n`,
    ],
  ])("finds its heading %s, and adds no second section", (_where, before, after) => {
    const w = workspace({ "AGENTS.md": before });
    const p = join(w.ws, "AGENTS.md");
    expect(appendLessonLine(p, "two", "_(n)_")).toBe("added");
    expect(readFileSync(p, "utf8")).toBe(after);
  });

  it("starts its section with the line ends the file has", () => {
    const w = workspace({ "AGENTS.md": "# A\r\n\r\ntext\r\n" });
    const p = join(w.ws, "AGENTS.md");
    expect(appendLessonLine(p, "one", "_(n)_")).toBe("added");
    const text = readFileSync(p, "utf8");
    expect(text).toContain(`\r\n\r\n${LESSONS_HEADING}\r\n\r\n`);
    expect(text.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it.each([
    ["on the first line", `${LESSONS_HEADING}\n\n- one\n\n## Later\n\ntext\n`],
    ["on the first line and last", `${LESSONS_HEADING}\n\n- one\n`],
    ["with spaces after it", `# A\n\n${LESSONS_HEADING}  \n\n- one\n\n## Later\n\ntext\n`],
  ])("finds a heading %s, with either line ending", (_name, text) => {
    for (const eol of ["\n", "\r\n"]) {
      const w = workspace({ "AGENTS.md": text.replaceAll("\n", eol) });
      const p = join(w.ws, "AGENTS.md");
      expect(appendLessonLine(p, "two", "_(n)_")).toBe("added");
      expect(readFileSync(p, "utf8")).toBe(
        text.replace("- one\n", "- one\n- two _(n)_\n").replaceAll("\n", eol),
      );
    }
  });

  it("starts the section in the file's own line ending, once", () => {
    const w = workspace({ "AGENTS.md": "# A\r\n\r\nRules.\r\n" });
    const p = join(w.ws, "AGENTS.md");
    expect(appendLessonLine(p, "one", "_(n)_")).toBe("added");
    expect(appendLessonLine(p, "two", "_(n)_")).toBe("added");
    const text = readFileSync(p, "utf8");
    expect(text.split(LESSONS_HEADING)).toHaveLength(2);
    expect(text.endsWith("- one _(n)_\r\n- two _(n)_\r\n")).toBe(true);
    expect(text.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it("finds a heading on a last line with no line end", () => {
    const w = workspace({ "AGENTS.md": `# A\n\n${LESSONS_HEADING}` });
    const p = join(w.ws, "AGENTS.md");
    expect(appendLessonLine(p, "two", "_(n)_")).toBe("added");
    expect(readFileSync(p, "utf8")).toBe(`# A\n\n${LESSONS_HEADING}\n- two _(n)_\n`);
  });
});
