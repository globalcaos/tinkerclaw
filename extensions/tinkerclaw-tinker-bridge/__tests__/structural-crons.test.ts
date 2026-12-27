import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callUsage,
  claudeProjectSlug,
  defaultSourceDirs,
  derive,
  resolvePaths,
  scan,
} from "../crons/memory-consolidation/memory-breakeven.mjs";
import {
  collectOwnerPrompts,
  labelOffsetMinutes,
  ownerWords,
  stampInstant,
} from "../crons/wind-down/owner-prompts.mjs";

const CRONS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "crons");

type Job = { id: string; schedule: { kind: string; expr: string; tz?: string } };

function bundle(): Job[] {
  return readdirSync(CRONS, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => JSON.parse(readFileSync(join(CRONS, e.name, "job.json"), "utf8")) as Job);
}

function minuteOfDay(expr: string): number {
  const [minute, hour] = expr.split(/\s+/);
  return Number(hour) * 60 + Number(minute);
}

/** The transcript is renamed or deleted between the look at the folder and the read. */
function rotateWhenOpened(name: string): void {
  const open = fs.createReadStream;
  vi.spyOn(fs, "createReadStream").mockImplementation((file, options) => {
    if (String(file).endsWith(name)) {
      rmSync(file);
    }
    return open(file, options);
  });
}

describe("bundled cron jobs", () => {
  it("every job folder holds a job.json named after it and a routine", () => {
    for (const e of readdirSync(CRONS, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const job = JSON.parse(readFileSync(join(CRONS, e.name, "job.json"), "utf8")) as Job;
      expect(job.id).toBe(e.name);
      expect(existsSync(join(CRONS, e.name, "routine.md"))).toBe(true);
    }
  });

  it("schedules wind-down before memory-consolidation, which reads its reflection", () => {
    const jobs = new Map(bundle().map((j) => [j.id, j]));
    const wind = jobs.get("wind-down");
    const consolidation = jobs.get("memory-consolidation");
    expect(wind?.schedule.tz).toBe(consolidation?.schedule.tz);
    expect(minuteOfDay(wind!.schedule.expr)).toBeLessThan(
      minuteOfDay(consolidation!.schedule.expr),
    );
  });

  it("every helper a routine calls by $CRONS path ships in the bundle", () => {
    for (const job of bundle()) {
      const routine = readFileSync(join(CRONS, job.id, "routine.md"), "utf8");
      for (const m of routine.matchAll(/\$CRONS\/([\w./-]+\.(?:mjs|json))/g)) {
        expect(existsSync(join(CRONS, m[1])), `${job.id} names ${m[1]}`).toBe(true);
      }
    }
  });
});

describe("owner-prompts", () => {
  const stamp = "[Tue 2026-10-27 21:04 GMT+1]";

  it("keeps the owner's words between the bridge context and the appended blocks", () => {
    const text = `<turn_context>chat state</turn_context>\n${stamp} why did the build fail?\n\n<!-- TINKERCLAW chat-row contract -->\nrules`;
    expect(ownerWords(text)).toEqual({
      day: "2026-10-27",
      hm: "21:04",
      label: "GMT+1",
      text: "why did the build fail?",
    });
  });

  it("cuts the reflection doctrine appended after the words", () => {
    const text = `${stamp} rename the tab\n\n---\n\n⟦FRACTAL-DOCTRINE⟧\nreflect after`;
    expect(ownerWords(text)?.text).toBe("rename the tab");
  });

  it.each([
    "⟦AGENT:Fan-out · prompt 2⟧ do the thing",
    "⟦AGENT⟧ Parent took over",
    "[System] The gateway restarted",
    "[Subagent Context] You are a subagent",
    "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> payload",
    "<task-notification>done</task-notification>",
  ])("drops a turn no person wrote: %s", (body) => {
    expect(ownerWords(`${stamp} ${body}`)).toBeNull();
  });

  it("drops a worker's own background turn and an unstamped prompt", () => {
    expect(ownerWords(`${stamp} [bg-turn bgt-abc-1] carry on`)).toBeNull();
    expect(ownerWords("a terminal prompt with no stamp")).toBeNull();
  });

  const sender =
    'Sender (untrusted metadata):\n```json\n{ "label": "Tinker UI (webchat-ui)" }\n```\n\n';
  const quoted = "[Sun 2026-10-18 07:00 GMT+2] a prompt from last week";
  const pasted = "explain this line\n[Mon 2026-10-19 08:00 GMT+2] is the disk full?";

  it.each([
    ["nothing", ""],
    ["the turn context", `<turn_context>\n${quoted}\n</turn_context>\n`],
    ["the moral code", '<moral_code source="tinkerclaw">\nbe kind\n</moral_code>\n\n'],
    [
      "the recap of an earlier session",
      `<earlier_conversation source="tinkerclaw-bridge">\n${quoted}\n</earlier_conversation>\n\n`,
    ],
    ["a plugin's contract", `<ticket_contract id="1">\n${quoted}\n</ticket_contract>\n`],
    ["the sender", sender],
    ["a memory pack and the sender", `## Retrieved Memory Context\n\n${quoted}\n\n${sender}`],
    ["a gateway event", "System: [2026-10-27 21:03:00 GMT+1] node connected\n\n"],
    [
      "an attachment",
      "[media attached: /tmp/a.png (image/png)]\nTo send an image back, prefer the message tool.\n",
    ],
  ])("keeps a chat line the owner pasted inside the prompt, behind %s", (_, front) => {
    expect(ownerWords(`${front}${stamp} ${pasted}`)).toEqual({
      day: "2026-10-27",
      hm: "21:04",
      label: "GMT+1",
      text: pasted,
    });
  });

  it.each([
    ["a block it does not know", `<block_of_next_year>\n${quoted}\n</block_of_next_year>\n`],
    [
      "an unanswered prompt the gateway put in front",
      `[Queued user message that arrived while the previous turn was still active]\n${quoted}\n\n`,
    ],
    ["the details of the conversation", `Conversation info (untrusted metadata):\n{}\n\n${sender}`],
  ])("still finds the words behind %s", (_, front) => {
    expect(ownerWords(`${front}${stamp} rename the tab`)?.text).toBe("rename the tab");
  });

  it.each([
    ["a terminal prompt", pasted],
    ["a gateway notice", `[System] The gateway restarted. It was answering:\n${quoted}`],
    ["a cron job", `[cron:0b8f7c1e-1111-4222-8333-944455556666 Digest] Sort these:\n${quoted}`],
  ])("does not take a line quoted in %s for a prompt of the owner", (_, text) => {
    expect(ownerWords(text)).toBeNull();
  });

  it("reads offsets and resolves an abbreviation in the owner's zone", () => {
    expect(labelOffsetMinutes("GMT+2")).toBe(120);
    expect(labelOffsetMinutes("UTC")).toBe(0);
    expect(labelOffsetMinutes("GMT-5:30")).toBe(-330);
    expect(labelOffsetMinutes("PDT")).toBeUndefined();
    const at = stampInstant("2026-10-27", "21:04", "PDT", "America/Los_Angeles");
    expect(at.offset).toBe(-420);
    expect(new Date(at.epochMs).toISOString()).toBe("2026-10-28T04:04:00.000Z");
  });

  it.each([
    ["EDT", "2026-11-01T05:30:00.000Z"],
    ["EST", "2026-11-01T06:30:00.000Z"],
  ])("tells the two hours apart when the clocks go back: %s", (label, instant) => {
    const at = stampInstant("2026-11-01", "01:30", label, "America/New_York");
    expect(new Date(at.epochMs).toISOString()).toBe(instant);
  });

  describe("collectOwnerPrompts", () => {
    let dir: string;
    afterEach(() => {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    });

    it("keeps each prompt once, inside the window, oldest first", async () => {
      dir = mkdtempSync(join(tmpdir(), "owner-prompts-"));
      const line = (text: string) =>
        JSON.stringify({ message: { role: "user", content: [{ type: "text", text }] } });
      const original = [
        line("[Tue 2026-10-27 22:10 GMT+1] second"),
        line("[Tue 2026-10-27 09:00 GMT+1] first"),
        line("[Mon 2026-10-26 09:00 GMT+1] before the window"),
        JSON.stringify({
          message: { role: "assistant", content: "[Tue 2026-10-27 10:00 GMT+1] not a user" },
        }),
      ];
      writeFileSync(join(dir, "chat-a.jsonl"), `${original.join("\n")}\n`);
      // A resumed chat copies the history into a new file.
      writeFileSync(join(dir, "chat-b.jsonl"), `${original.slice(0, 2).join("\n")}\n`);
      const prompts = await collectOwnerPrompts({
        dirs: [dir],
        sinceMs: Date.parse("2026-10-27T00:00:00+01:00"),
        untilMs: Date.parse("2026-10-28T00:00:00+01:00"),
        timeZone: "UTC",
      });
      expect(prompts.map((p) => [p.when, p.text])).toEqual([
        ["2026-10-27T09:00+01:00", "first"],
        ["2026-10-27T22:10+01:00", "second"],
      ]);
    });

    it("goes on when a transcript disappears before it is read", async () => {
      dir = mkdtempSync(join(tmpdir(), "owner-prompts-"));
      for (const name of ["kept", "rotated"]) {
        writeFileSync(
          join(dir, `${name}.jsonl`),
          `${JSON.stringify({ message: { role: "user", content: `[Tue 2026-10-27 09:00 GMT+1] ${name}` } })}\n`,
        );
      }
      rotateWhenOpened("rotated.jsonl");
      const prompts = await collectOwnerPrompts({
        dirs: [dir],
        sinceMs: Date.parse("2026-10-27T00:00:00Z"),
        untilMs: Date.parse("2026-10-28T00:00:00Z"),
        timeZone: "UTC",
      });
      expect(prompts.map((p) => p.text)).toEqual(["kept"]);
    });

    /** The prompts a run that covers the time from `since` on reads from these transcripts. */
    const read = async (since: string, chats: { [chat: string]: object[] }) => {
      dir = mkdtempSync(join(tmpdir(), "owner-prompts-"));
      for (const [chat, records] of Object.entries(chats)) {
        const lines = records.map((record) => JSON.stringify(record));
        writeFileSync(join(dir, `${chat}.jsonl`), `${lines.join("\n")}\n`);
      }
      const prompts = await collectOwnerPrompts({
        dirs: [dir],
        sinceMs: Date.parse(since),
        untilMs: Date.parse("2026-10-29T00:00:00Z"),
        timeZone: "UTC",
      });
      return prompts.map((p) => p.text);
    };
    const prompt = (text: string, timestamp?: string) => ({
      type: "user",
      timestamp,
      message: { role: "user", content: text },
    });

    it("splits the minute a run started in by the time a prompt was written", async () => {
      const texts = await read("2026-10-27T21:04:30+01:00", {
        chat: [
          prompt(`${stamp} the run before saw this one`, "2026-10-27T20:04:10.000Z"),
          prompt(`${stamp} sent while that run was reading`, "2026-10-27T20:04:40.000Z"),
        ],
      });
      expect(texts).toEqual(["sent while that run was reading"]);
    });

    it("reads a prompt that waited behind a long turn while the last run was reading", async () => {
      const texts = await read("2026-10-27T21:30:00+01:00", {
        chat: [prompt(`${stamp} after this, the other one`, "2026-10-27T20:50:00.000Z")],
      });
      expect(texts).toEqual(["after this, the other one"]);
    });

    it("leaves out what the run before could already read in another copy", async () => {
      const texts = await read("2026-10-27T21:04:30+01:00", {
        worker: [prompt(`${sender}${stamp} once is enough`, "2026-10-27T20:04:40.000Z")],
        gateway: [prompt(`${stamp} once is enough`, "2026-10-27T20:04:10.000Z")],
      });
      expect(texts).toEqual([]);
    });

    it("leaves out an old prompt in a copy that got new dates", async () => {
      const texts = await read("2026-10-27T21:04:30+01:00", {
        fork: [prompt("[Sat 2026-10-24 09:00 GMT+2] from the weekend", "2026-10-27T21:00:00.000Z")],
      });
      expect(texts).toEqual([]);
    });

    it("finds the owner's prompt behind a memory pack that quotes another one", async () => {
      const pack = `## Retrieved Memory Context\n\n${quoted}\n\n`;
      const texts = await read("2026-10-27T00:00:00Z", {
        chat: [{ ...prompt(`${pack}${sender}${stamp} rename the tab`), promptSource: "sdk" }],
      });
      expect(texts).toEqual(["rename the tab"]);
    });

    it("keeps two prompts of one minute that open alike", async () => {
      const opening = "the same long opening ".repeat(8);
      const texts = await read("2026-10-27T00:00:00Z", {
        chat: [prompt(`${stamp} ${opening}first`), prompt(`${stamp} ${opening}second`)],
      });
      expect(texts).toEqual([`${opening}first`, `${opening}second`]);
    });

    it.each([
      ["the warning on cut files", "\n\n[Bootstrap truncation warning]\nSOUL.md was cut"],
      ["the front desk", "\n\n<megachat_front_desk>\nopen tickets: 2\n</megachat_front_desk>"],
    ])("knows a worker's copy again with %s behind the words", async (_, tail) => {
      const texts = await read("2026-10-27T00:00:00Z", {
        gateway: [prompt(`${stamp} rename the tab`)],
        worker: [prompt(`${stamp} rename the tab${tail}`)],
      });
      expect(texts).toEqual(["rename the tab"]);
    });

    it("skips a file not written since before the window", async () => {
      dir = mkdtempSync(join(tmpdir(), "owner-prompts-"));
      const file = join(dir, "old.jsonl");
      writeFileSync(
        file,
        `${JSON.stringify({ message: { role: "user", content: "[Tue 2026-10-27 09:00 GMT+1] hi" } })}\n`,
      );
      const old = new Date("2026-10-01T00:00:00Z");
      utimesSync(file, old, old);
      const prompts = await collectOwnerPrompts({
        dirs: [dir],
        sinceMs: Date.parse("2026-10-27T00:00:00Z"),
        untilMs: Date.parse("2026-10-28T00:00:00Z"),
        timeZone: "UTC",
      });
      expect(prompts).toEqual([]);
    });
  });
});

describe("memory-breakeven", () => {
  it("names Claude Code project folders the way Claude Code does", () => {
    expect(claudeProjectSlug("/srv/agent/.openclaw")).toBe("-srv-agent--openclaw");
  });

  it("reads one call per record from both transcript shapes", () => {
    const cc = {
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 1000,
          output_tokens: 50,
          cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 },
        },
      },
    };
    expect(callUsage(cc, "claude-code")).toEqual([10, 100, 1000, 50, 100, 0, "claude-opus-5-5"]);
    const gw = {
      message: {
        role: "assistant",
        provider: "xai",
        model: "grok",
        usage: { input: 20, cacheWrite: 5, cacheRead: 200, output: 7 },
      },
    };
    expect(callUsage(gw, "gateway")).toEqual([20, 5, 200, 7, 0, 5, "xai/grok"]);
    // The gateway's copy of a claude-code turn sums many calls already counted per call.
    expect(
      callUsage({ message: { ...gw.message, provider: "claude-code" } }, "gateway"),
    ).toBeNull();
    expect(
      callUsage({ message: { ...cc.message, model: "<synthetic>" } }, "claude-code"),
    ).toBeNull();
  });

  it("derives the hop cost and the carry limits from the formula", () => {
    // Every call: 100,000 tokens of context, all cache reads; 1,000 output; 4 calls per session.
    const calls = Array.from({ length: 8 }, () => [0, 0, 100_000, 1000, 0, 0]);
    const prices = { r_cache_read: 0.05, w_cache_write_5m: 1.25, w_cache_write_1h: 2, g_output: 5 };
    const res = derive({ calls, perSession: [4, 4], prices });
    // H = C * r_mix + o * g = 100,000 * 0.05 + 1,000 * 5
    expect(res.derived.hop_cost_H_in_input_tokens).toBe(10_000);
    // No cache writes seen: priced as the 1-hour lifetime (w = 2), as when 1h writes dominate.
    expect(res.measured.cache_ttl).toBe("1h");
    // Carry wins at any size above P = rR / (w + rR/2) = 0.2 / 2.1
    expect(res.derived.need_share_above_which_carry_wins_at_any_size).toBeCloseTo(0.095, 3);
    expect(res.derived.max_always_loaded_tokens_by_need_share["0.1"]).toBeNull();
    // s*(0.05) = 0.05 * 10,000 / (0.2 - 0.05 * 2.1)
    expect(res.derived.max_always_loaded_tokens_by_need_share["0.05"]).toBe(5263);
    // An index line of 30 tokens pays when needed in 1 of H / (30 * r * R) sessions
    expect(res.derived.index_line_pays_if_target_needed_in_one_of_N_sessions).toBe(1667);
  });

  describe("over transcripts", () => {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "memory-breakeven-"));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    });

    /** One API call, as a chat worker's transcript records it. */
    const call = (id: string, at: number, tokens = 1000) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(at).toISOString(),
        message: {
          id,
          role: "assistant",
          model: "claude-opus-5-5",
          usage: { input_tokens: 0, cache_read_input_tokens: tokens, output_tokens: tokens / 100 },
        },
      });
    const transcript = (name: string, lines: string[]) => {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
    };

    it("counts the calls of the window, not the older ones of a chat still in use", async () => {
      const now = Date.now();
      transcript("projects/chat.jsonl", [
        call("a", now - 60 * DAY),
        call("b", now - 7 * DAY - HOUR),
        call("c", now - 7 * DAY + HOUR),
        call("d", now - HOUR),
      ]);
      const gateway = (id: string, at: number) =>
        JSON.stringify({
          type: "message",
          id,
          timestamp: new Date(at).toISOString(),
          message: { role: "assistant", provider: "xai", model: "grok", usage: { input: 20 } },
        });
      transcript("sessions/chat.jsonl", [gateway("e", now - 9 * DAY), gateway("f", now - HOUR)]);
      const res = await scan(
        [
          { dir: join(dir, "projects"), kind: "claude-code" },
          { dir: join(dir, "sessions"), kind: "gateway" },
        ],
        7,
        10,
        now,
      );
      expect(res.calls).toHaveLength(3);
      expect(res.perSession.toSorted((a, b) => a - b)).toEqual([1, 2]);
    });

    it("goes on when a transcript disappears before it is read", async () => {
      const now = Date.now();
      transcript("kept.jsonl", [call("a", now - HOUR)]);
      transcript("rotated.jsonl", [call("b", now - HOUR)]);
      rotateWhenOpened("rotated.jsonl");
      const res = await scan([{ dir, kind: "claude-code" }], 7, 10, now);
      expect(res.calls).toHaveLength(1);
    });

    it("reads the folder a chat worker runs in, wherever the bridge was told to work", () => {
      const home = join(dir, "home");
      const inState = `${claudeProjectSlug(join(home, ".openclaw"))}-workspace`;
      transcript(`home/.claude/projects/${inState}/00000000.jsonl`, [call("a", 0)]);
      transcript("home/.claude/projects/-srv-chat/6f0f7c1e.jsonl", [call("b", 0)]);
      transcript("home/.claude/projects/-srv-other/11111111.jsonl", [call("c", 0)]);
      transcript("home/.openclaw/tinker-bridge/session-map.json", [
        JSON.stringify({ "tinker-sp-1": { sessionId: "6f0f7c1e", updatedAt: 1 } }),
      ]);
      const names = defaultSourceDirs(resolvePaths({}, home)).map((source) => basename(source.dir));
      expect(names.toSorted()).toEqual([inState, "-srv-chat"].toSorted());
    });

    describe("the report", () => {
      const SCRIPT = join(CRONS, "memory-consolidation", "memory-breakeven.mjs");
      const PRICES = {
        r_cache_read: 0.05,
        w_cache_write_5m: 1.25,
        w_cache_write_1h: 2,
        g_output: 5,
      };
      const run = (args: string[] = [], nodeArgs: string[] = []) =>
        spawnSync(
          process.execPath,
          [
            ...nodeArgs,
            SCRIPT,
            "--dir",
            join(dir, "projects"),
            "--prices",
            join(dir, "prices.json"),
            "--out",
            join(dir, "out", "breakeven.json"),
            ...args,
          ],
          { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } },
        );
      const report = () => readFileSync(join(dir, "out", "breakeven.json"), "utf8");
      beforeEach(() => {
        const at = Date.now() - HOUR;
        transcript(
          "projects/chat.jsonl",
          Array.from({ length: 60 }, (_, i) => call(`call-${i}`, at)),
        );
        transcript("prices.json", [JSON.stringify(PRICES)]);
      });

      it("names a transcript it cannot read and counts the others", () => {
        mkdirSync(join(dir, "projects", "folder.jsonl"));
        const res = run();
        expect(res.stderr).toContain("folder.jsonl");
        expect(res.status).toBe(0);
        expect(JSON.parse(report()).window.calls).toBe(60);
      });

      it("is written by each of two runs that overlap", () => {
        // The other run starts and ends between this one's write and its rename.
        writeFileSync(
          join(dir, "overlap.mjs"),
          `import { execFileSync } from "node:child_process";
           import fs from "node:fs";
           const rename = fs.renameSync;
           fs.renameSync = (from, to) => {
             fs.renameSync = rename;
             execFileSync(process.execPath, process.argv.slice(1), { stdio: "ignore" });
             rename(from, to);
           };`,
        );
        const res = run([], ["--import", pathToFileURL(join(dir, "overlap.mjs")).href]);
        expect(res.stderr).toBe("");
        expect(res.status).toBe(0);
        expect(JSON.parse(report()).window.calls).toBe(60);
        expect(readdirSync(join(dir, "out"))).toEqual(["breakeven.json"]);
      });

      it.each([
        ["missing", { ...PRICES, g_output: undefined }, "g_output"],
        // Nothing was written to the cache in this sample: the tie picks the 1-hour price.
        [
          "missing for the lifetime in use",
          { ...PRICES, w_cache_write_1h: undefined },
          "w_cache_write_1h",
        ],
        ["not a number", { ...PRICES, r_cache_read: "cheap" }, "r_cache_read"],
        ["negative", { ...PRICES, w_cache_write_5m: -1 }, "w_cache_write_5m"],
      ])("keeps the old one when a price ratio is %s", (_, prices, key) => {
        transcript("prices.json", [JSON.stringify(prices)]);
        transcript("out/breakeven.json", ["the report of yesterday"]);
        const res = run();
        expect(report()).toBe("the report of yesterday\n");
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(key);
        expect(res.stderr).toContain(join(dir, "prices.json"));
      });

      it("is not made from calls whose provider counts no tokens", () => {
        const at = Date.now() - HOUR;
        transcript(
          "projects/chat.jsonl",
          Array.from({ length: 60 }, (_, i) => call(`call-${i}`, at, 0)),
        );
        const res = run();
        expect(existsSync(join(dir, "out", "breakeven.json"))).toBe(false);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("too little data");
      });
    });
  });
});

describe("price ratios shipped with the bundle", () => {
  it("has every ratio the script reads", () => {
    const p = JSON.parse(
      readFileSync(join(CRONS, "memory-consolidation", "price-ratios.json"), "utf8"),
    );
    for (const k of ["r_cache_read", "w_cache_write_5m", "w_cache_write_1h", "g_output"]) {
      expect(typeof p[k]).toBe("number");
    }
  });
});
