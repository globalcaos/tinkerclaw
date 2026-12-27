import { describe, expect, it } from "vitest";
import { subjectLooksOf } from "./subject-groups.js";
import { NO_PLAN_TO_CHART, SLEEP_HINT } from "./ticket-head.js";
import {
  CARD_CLOSE_HINT,
  CARD_NO_PLAN,
  CARDS_HINT,
  ticketControlsOf,
  asleepCut,
  holdText,
  jobMinutes,
  jobTicketHtml,
  jobTicketOf,
  plainFirstLine,
  promptWords,
  railBadge,
  railCountWords,
  railGroups,
  railHeadHtml,
  railListHtml,
  railPlacement,
  splitBusyAsleep,
  swarmWords,
  tablessKeyOf,
  tablessPollKeys,
  tablessTabId,
  TABLESS_POLL_MAX,
  type TicketChat,
  ticketHtml,
  ticketOf,
  type TicketJob,
  ticketText,
  modelChoice,
  ticketUsageOf,
  tokenWords,
  type TicketPins,
  type RailSubjects,
  WORKER_SUBJECTS_MAX,
  workerSubjects,
  workerSubjectsHtml,
} from "./tickets-rail.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const match = (a: string, b: string) => a === b;

function chat(id: string, over: Partial<TicketChat> = {}): TicketChat {
  return {
    tabId: `tab-${id}`,
    key: `k:${id}`,
    iconHtml: "📄",
    title: `Chat ${id}`,
    current: false,
    closable: true,
    holds: [],
    unread: false,
    run: null,
    job: null,
    model: null,
    age: null,
    ctx: null,
    plan: null,
    text: { reply: `reply ${id}`, prompt: `prompt ${id}`, step: `step ${id}` },
    chain: null,
    ...over,
  };
}

const ids = (ts: { chat: TicketChat }[]) => ts.map((t) => t.chat.tabId);

describe("railGroups", () => {
  it("sorts by the first rule that matches: hold, then result, then working, then idle; holds lead Needs you", () => {
    const g = railGroups(
      [
        chat("a", { unread: true }),
        chat("b", { run: { color: "#c15f3c" } }),
        chat("c"),
        chat("d", { holds: ["Send the reply?"], unread: true, run: { color: "#c15f3c" } }),
        chat("e", { unread: true, run: { color: "#c15f3c" } }),
        chat("f", { job: { label: "nightly scan", share: null, color: "#d4a017" } }),
      ],
      [],
      match,
    );
    expect(ids(g.needs)).toEqual(["tab-d", "tab-a", "tab-e"]);
    expect(g.needs.map((t) => t.state)).toEqual(["hold", "need", "need"]);
    expect(ids(g.working)).toEqual(["tab-b", "tab-f"]);
    expect(ids(g.idle)).toEqual(["tab-c"]);
  });

  it("draws a slave through its master: no card of its own, a 'slave on' chip, and its hold on the master", () => {
    const g = railGroups(
      [
        chat("m", {
          chain: {
            role: "master",
            slaveWords: "thinking",
            slaveHolds: ["Publish the page?"],
            color: "#b08d57",
          },
        }),
        chat("s", {
          holds: ["Publish the page?"],
          chain: { role: "slave", masterKey: "k:m", masterTitle: "Chat m", color: "#b08d57" },
        }),
      ],
      [],
      match,
    );
    expect(ids([...g.needs, ...g.working, ...g.idle])).toEqual(["tab-m"]);
    const t = g.needs[0];
    expect(t.state).toBe("hold");
    expect(t.lead).toBe("In its slave: ");
    expect(t.task).toBe("Publish the page?");
    expect(t.chips.map((c) => c.text)).toEqual(["slave on", "✋ 1 held"]);
    expect(t.chips[0]).toMatchObject({ hint: "Slave: thinking", color: "#b08d57" });
    expect(ticketHtml(t, esc)).toContain(
      '<span class="tk-lead">In its slave: </span>Publish the page?',
    );
  });

  it("gives a slave whose master is not open in this area its own card, with 'slave of <title>'", () => {
    const g = railGroups(
      [
        chat("s", {
          chain: { role: "slave", masterKey: "k:far", masterTitle: "Build fix", color: "#7a9" },
        }),
      ],
      [],
      match,
    );
    expect(ids(g.idle)).toEqual(["tab-s"]);
    expect(g.idle[0].chips).toEqual([
      { kind: "slave-of", text: "slave of Build fix", hint: "Slave of Build fix", color: "#7a9" },
    ]);
  });

  it("an unread chat needs him, its task the latest reply's first line", () => {
    const t = ticketOf(chat("u", { unread: true }));
    expect(t.state).toBe("need");
    expect(t.task).toBe("reply u");
    expect(t.live).toBeNull();
  });

  it("a working chat shows its last prompt and the step it does now, dotted in the model's colour", () => {
    const t = ticketOf(chat("w", { run: { color: "#c15f3c" } }));
    expect(t).toMatchObject({
      state: "work",
      task: "prompt w",
      live: "step w",
      liveColor: "#c15f3c",
    });
    expect(ticketOf(chat("w", { run: { color: "#c15f3c" }, text: null })).live).toBe("thinking");
  });

  it("a long job: its label as the live line and one blue bar when its progress is known", () => {
    const t = ticketOf(
      chat("j", { job: { label: "videos to pages", share: 0.7, color: "#d4a017" } }),
    );
    expect(t).toMatchObject({ state: "work", live: "videos to pages", liveColor: "#d4a017" });
    expect(t.bar).toEqual([
      { mark: "job", w: 700 },
      { mark: "todo", w: 300 },
    ]);
    const none = ticketOf(chat("j", { job: { label: "scan", share: null, color: "#d4a017" } }));
    expect(none.bar).toBeNull();
  });

  it("a chat with a plan draws one segment per step; a job's bar takes its place", () => {
    const plan = ["done", "done", "doing", "todo"] as const;
    expect(ticketOf(chat("p", { plan })).bar).toEqual(plan.map((mark) => ({ mark, w: 1 })));
    const html = ticketHtml(ticketOf(chat("p", { plan })), esc);
    expect(html.match(/tk-seg--done/g)).toHaveLength(2);
    expect(html).toContain("tk-seg--doing");
    const job = ticketOf(chat("p", { plan, job: { label: "scan", share: 0.5, color: "#d4a017" } }));
    expect(job.bar?.map((s) => s.mark)).toEqual(["job", "todo"]);
  });

  it("no data, no gauge and no bar; a gauge says the context share", () => {
    const bare = ticketHtml(ticketOf(chat("n")), esc);
    expect(bare).not.toContain("tk-ctx");
    expect(bare).not.toContain("tk-bar");
    const t = ticketOf(chat("n", { ctx: 0.614 }));
    expect(t.gauge).toBe(61);
    expect(ticketHtml(t, esc)).toContain('data-hint="context 61 %"><i style="height:61%">');
    expect(ticketOf(chat("n", { ctx: 1.7 })).gauge).toBe(100);
  });

  it("orders the chips: model, slave, held; invents none", () => {
    const t = ticketOf(
      chat("c", {
        holds: ["Allow this step?", "Send it?"],
        model: { name: "Opus5.5", color: "#c15f3c" },
        chain: { role: "master", slaveWords: "idle", slaveHolds: [], color: "#b08d57" },
      }),
    );
    expect(t.chips.map((c) => c.kind)).toEqual(["model", "slave", "held"]);
    expect(t.chips[2].text).toBe("✋ 2 held");
    expect(t.lead).toBe("");
    expect(t.task).toBe("Allow this step?");
    expect(ticketOf(chat("x")).chips).toEqual([]);
  });

  it("marks the chat on screen and keeps a card a focusable button with Sleep inside", () => {
    const html = ticketHtml(ticketOf(chat("s", { current: true })), esc);
    expect(html).toContain(
      'class="tk-w tk-st-done tk-sel" role="button" tabindex="0" data-tk-tab="tab-s"',
    );
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('data-tk-sleep="tab-s"');
    expect(html).toContain("The chat is kept; a click in Asleep wakes it.");
    expect(ticketHtml(ticketOf(chat("m", { closable: false })), esc)).not.toContain("tk-sleep");
  });
});

describe("the head, the badge and the asleep chips", () => {
  const asleep = ["Old refactor", "Cost model", "Packaging specs"].map((title, i) => ({
    key: `k:z${i}`,
    title,
  }));

  it("counts open cards and asleep chats", () => {
    const g = railGroups([chat("a"), chat("b", { unread: true })], asleep, match);
    expect(railCountWords(g)).toBe("2 open · 3 asleep");
    const head = railHeadHtml(
      { area: { id: "work", name: "Work" }, groups: g, asleepShown: 3 },
      esc,
    );
    expect(head).toContain("Workers · Work");
    expect(head).toContain('data-tk-new="work" aria-label="New chat in this area"');
  });

  it("badges the closed handle with the cards that need him: pink when one is held, none at zero", () => {
    expect(railBadge(railGroups([chat("a")], [], match))).toBeNull();
    expect(railBadge(railGroups([chat("a", { unread: true }), chat("b")], [], match))).toEqual({
      n: 1,
      hold: false,
    });
    expect(
      railBadge(railGroups([chat("a", { unread: true }), chat("b", { holds: ["x"] })], [], match)),
    ).toEqual({ n: 2, hold: true });
  });

  it("cuts the asleep chips at two rows and puts the rest behind +n", () => {
    const measure = (w: string) => 16 + w.length * 6;
    const names = Array.from({ length: 12 }, (_, i) => `Chat number ${i}`);
    const cut = asleepCut(names, 323, measure);
    expect(cut.shown + cut.more).toBe(12);
    expect(cut.more).toBeGreaterThan(0);
    // what is shown and the +n chip fit in two rows of 323 px
    const w = [...names.slice(0, cut.shown), `+${cut.more}`].map(measure);
    let rows = 1;
    let x = 0;
    for (const cw of w) {
      if (x > 0 && x + 5 + cw > 323) {
        rows += 1;
        x = cw;
      } else {
        x += (x > 0 ? 5 : 0) + cw;
      }
    }
    expect(rows).toBeLessThanOrEqual(2);
    expect(asleepCut(["a", "b"], 323, measure)).toEqual({ shown: 2, more: 0 });
    const g = railGroups([], asleep, match);
    const html = railListHtml(
      { area: { id: "work", name: "Work" }, groups: g, asleepShown: 1 },
      esc,
    );
    expect(html).toContain('data-tk-wake="k:z0"');
    expect(html).not.toContain('data-tk-wake="k:z1"');
    expect(html).toContain('data-tk-more="work"');
    expect(html).toContain(">+2</button>");
  });

  it("an area with no open chat says so once and still lists its sleepers", () => {
    const g = railGroups([], asleep, match);
    const html = railListHtml(
      { area: { id: "work", name: "Work" }, groups: g, asleepShown: 3 },
      esc,
    );
    expect(html).toContain('<div class="tk-empty">No open workers</div>');
    expect(html).not.toContain("Needs you");
    expect(html).toContain("Asleep · click to wake");
    const none = railListHtml(
      { area: { id: "g", name: "Garden" }, groups: railGroups([], [], match), asleepShown: 0 },
      esc,
    );
    expect(none).toBe('<div class="tk-empty">No open workers</div>');
    // Phone app with no door: the empty list is unknown, not empty.
    const offline = railListHtml(
      {
        area: { id: "g", name: "Garden" },
        groups: railGroups([], [], match),
        asleepShown: 0,
        offline: true,
      },
      esc,
    );
    expect(offline).toBe(
      '<div class="tk-empty">📴 Offline: the workers list comes from the Pi</div>',
    );
  });

  it("draws only the groups that hold a card", () => {
    const g = railGroups([chat("a", { run: { color: "#c15f3c" } })], [], match);
    const html = railListHtml({ area: { id: "w", name: "W" }, groups: g, asleepShown: 0 }, esc);
    expect(html).toContain(">Working</div>");
    expect(html.match(/class="tk-sec">[^<]*/g)).toEqual(['class="tk-sec">Working']);
  });
});

describe("railPlacement", () => {
  it("draws nothing with the switch off, and lies over a chat that would keep less than 560 px", () => {
    expect(railPlacement({ on: false, phone: false, columnWidth: 1500 })).toBe("off");
    expect(railPlacement({ on: false, phone: true, columnWidth: 400 })).toBe("off");
    expect(railPlacement({ on: true, phone: true, columnWidth: 412 })).toBe("phone");
    expect(railPlacement({ on: true, phone: false, columnWidth: 1452 })).toBe("column");
    expect(railPlacement({ on: true, phone: false, columnWidth: 1132 })).toBe("column");
    expect(railPlacement({ on: true, phone: false, columnWidth: 812 })).toBe("over");
  });
});

describe("lines from history", () => {
  const summarize = (name: string, input: unknown) =>
    `${name} ${String((input as { description?: string }).description ?? "")}`.trim();

  it("takes the first line of a reply without its speaker mark and markdown", () => {
    expect(plainFirstLine("**Jarvis:** The report went out on **3 Dec**.\n\nMore below.")).toBe(
      "The report went out on 3 Dec.",
    );
    expect(plainFirstLine("\n## Done\nrest")).toBe("Done");
    expect(plainFirstLine("```\ncode\n```\n- see [the log](http://x) and `npm test`")).toBe(
      "see the log and npm test",
    );
    expect(plainFirstLine("**Atlas**: _all_ green")).toBe("all green");
  });

  it("reads his words from a user row and skips what the gateway injected", () => {
    expect(promptWords("⟦AGENT:Test runner⟧ Fix the arm64 link step.\nDetails…")).toBe(
      "Fix the arm64 link step.",
    );
    expect(promptWords("[System] The gateway restarted and interrupted your previous turn.")).toBe(
      "",
    );
    expect(promptWords("System: note\nCheck the offer")).toBe("Check the offer");
  });

  it("finds the latest reply, the last prompt and the present step in one read, cut at 110", () => {
    const long = `${"word ".repeat(40)}end`;
    const rows = [
      { role: "user", content: [{ type: "text", text: "Old ask" }] },
      { role: "assistant", content: [{ type: "text", text: `**Jarvis:** ${long}` }] },
      { role: "user", content: [{ type: "text", text: "Compare the two suppliers" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading both offers." },
          { type: "tool_use", id: "t1", name: "Read", input: { description: "the offers" } },
        ],
      },
    ];
    const t = ticketText(rows, summarize);
    expect(t.prompt).toBe("Compare the two suppliers");
    expect(t.reply).toBe("Reading both offers.");
    expect(t.step).toBe("Read the offers");
    const done = ticketText(rows.slice(0, 2), summarize);
    expect(done.reply.endsWith("…")).toBe(true);
    expect(Array.from(done.reply).length).toBeLessThanOrEqual(111);
    expect(done.reply.startsWith("word word")).toBe(true);
    expect(ticketText([], summarize)).toEqual({ reply: "", prompt: "", step: "" });
  });

  it("names a hold by its question", () => {
    expect(holdText({ ask: "Send the reply?", title: "hold" })).toBe("Send the reply?");
    expect(holdText({ title: "Publishing" })).toBe("Publishing");
    expect(holdText({})).toBe("A step waits for you");
  });
});

// ─── job tickets (tinker-ui.md §5.8BH) ───

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function job(id: string, over: Partial<TicketJob> = {}): TicketJob {
  return {
    id,
    kind: "child",
    status: "running",
    label: `Job ${id}`,
    iconHtml: "🤖",
    color: "#c15f3c",
    startedAt: NOW - 23 * MIN - 40_000,
    endedAt: null,
    stall: "",
    text: { prompt: `task ${id}`, reply: `reply ${id}`, step: `step ${id}` },
    progress: "",
    pct: null,
    agents: null,
    models: [{ name: "Opus", color: "#c15f3c" }],
    parent: null,
    hint: "",
    ...over,
  };
}

const jobIds = (ts: { job: TicketJob }[] | undefined) => (ts ?? []).map((t) => t.job.id);

describe("job tickets: groups", () => {
  it("puts running jobs in Working after the chats (oldest first), failed ones in Needs you after the chats, done ones in Done (newest end first)", () => {
    const g = railGroups(
      [chat("a", { unread: true }), chat("b", { run: { color: "#c15f3c" } }), chat("c")],
      [{ key: "k:z", title: "Asleep one" }],
      match,
      {
        now: NOW,
        jobs: [
          job("young", { startedAt: NOW - 2 * MIN }),
          job("old", { startedAt: NOW - 50 * MIN }),
          job("f1", { status: "failed", endedAt: NOW - 9 * MIN }),
          job("d-older", { status: "done", endedAt: NOW - 30 * MIN }),
          job("d-newer", { status: "done", endedAt: NOW - 3 * MIN }),
          job("u1", { status: "unknown", endedAt: NOW - 10 * MIN, hint: "ended; result not read" }),
        ],
      },
    );
    expect(ids(g.needs)).toEqual(["tab-a"]);
    expect(jobIds(g.jobNeeds)).toEqual(["f1"]);
    expect(ids(g.working)).toEqual(["tab-b"]);
    expect(jobIds(g.jobWorking)).toEqual(["old", "young"]);
    expect(ids(g.idle)).toEqual(["tab-c"]);
    expect(jobIds(g.done)).toEqual(["d-newer", "u1", "d-older"]);
    // The list draws them in that order: a group's job cards after its chat cards, Done after Idle, Asleep last.
    const html = railListHtml(
      { area: { id: "work", name: "Work" }, groups: g, asleepShown: 1 },
      esc,
    );
    const order = [
      'data-tk-tab="tab-a"',
      'data-tk-job="f1"',
      'data-tk-tab="tab-b"',
      'data-tk-job="old"',
      'data-tk-job="young"',
      'data-tk-tab="tab-c"',
      'class="tk-sec tk-sec--done"',
      'data-tk-job="d-newer"',
      'data-tk-job="u1"',
      'data-tk-job="d-older"',
      "Asleep · click to wake",
    ].map((x) => html.indexOf(x));
    expect(order.every((x) => x >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((x, y) => x - y));
    expect(html).toContain('data-tk-clear="work"');
    expect(html).toContain(">clear</button>");
  });

  it("a failed job follows the held chats and the unread results in Needs you, and the badge counts it, green", () => {
    const g = railGroups(
      [chat("r", { unread: true }), chat("h", { holds: ["Send it?"] })],
      [],
      match,
      { now: NOW, jobs: [job("f1", { status: "failed", endedAt: NOW - MIN })] },
    );
    const html = railListHtml({ area: { id: "w", name: "W" }, groups: g, asleepShown: 0 }, esc);
    expect(html.indexOf('data-tk-tab="tab-h"')).toBeLessThan(html.indexOf('data-tk-tab="tab-r"'));
    expect(html.indexOf('data-tk-tab="tab-r"')).toBeLessThan(html.indexOf('data-tk-job="f1"'));
    expect(railBadge(g)).toEqual({ n: 3, hold: true });
    const onlyJob = railGroups([chat("c")], [], match, {
      now: NOW,
      jobs: [
        job("f1", { status: "failed", endedAt: NOW - MIN }),
        job("d1", { status: "done", endedAt: NOW }),
      ],
    });
    expect(railBadge(onlyJob)).toEqual({ n: 1, hold: false });
  });

  it("the head still counts chats only", () => {
    const g = railGroups([chat("a"), chat("b")], [{ key: "k:z", title: "z" }], match, {
      now: NOW,
      jobs: [job("j1"), job("d1", { status: "done", endedAt: NOW })],
    });
    expect(railCountWords(g)).toBe("2 open · 1 asleep");
  });

  it("without jobs the groups and the list are as before", () => {
    const g = railGroups([chat("a")], [], match);
    expect(g.jobNeeds).toBeUndefined();
    expect(g.done).toBeUndefined();
    const html = railListHtml({ area: { id: "w", name: "W" }, groups: g, asleepShown: 0 }, esc);
    expect(html).not.toContain("tk-job");
    expect(html).not.toContain("tk-sec--done");
  });
});

describe("job tickets: one card of each kind", () => {
  it("a running child: its task, its present step in its colour, its model, elapsed in whole minutes", () => {
    const t = jobTicketOf(job("c1"), NOW);
    expect(t.state).toBe("work");
    expect(t.task).toBe("task c1");
    expect(t.live).toBe("step c1");
    expect(t.time).toEqual({ text: "23m", hint: "Running for" });
    expect(t.chips.map((c) => c.text)).toEqual(["Opus"]);
    expect(t.bar).toBeNull();
    const html = jobTicketHtml(t, esc);
    expect(html).toContain('class="tk-w tk-job tk-jst-work"');
    expect(html).toContain('role="button" tabindex="0"');
    expect(html).toContain('aria-label="Job c1, working"');
    expect(html).toContain("--tk-job:#c15f3c");
    expect(html).toContain('<span class="tk-ico" aria-hidden="true">↻</span>');
    expect(html).not.toContain("tk-ctx");
    expect(html).not.toContain("tk-sleep");
    expect(html).not.toContain("data-tk-rm");
    expect(html).not.toContain("data-tk-tab");
    // Not read yet: "thinking", and no task line at all (never the "…" placeholder).
    const unread = jobTicketOf(job("c2", { text: null }), NOW);
    expect(unread.live).toBe("thinking");
    expect(jobTicketHtml(unread, esc)).not.toContain("tk-task");
  });

  it("an ended child: its reply as the task line, no live line, 'took' and ×", () => {
    const t = jobTicketOf(
      job("c1", { status: "done", startedAt: NOW - 30 * MIN, endedAt: NOW - 7 * MIN }),
      NOW,
    );
    expect(t.state).toBe("done");
    expect(t.task).toBe("reply c1");
    expect(t.live).toBeNull();
    expect(t.time?.text).toBe("took 23m");
    const html = jobTicketHtml(t, esc);
    expect(html).toContain('aria-label="Job c1, done"');
    expect(html).toContain("✓");
    expect(html).toContain('data-tk-rm="c1"');
    expect(html).toContain("Remove this card. The work stays in the chat.");
    const failed = jobTicketHtml(
      jobTicketOf(job("c3", { status: "failed", endedAt: NOW - MIN }), NOW),
      esc,
    );
    expect(failed).toContain("tk-jst-fail");
    expect(failed).toContain("✗");
    expect(failed).toContain('aria-label="Job c3, failed"');
  });

  it("a process job: its progress words live, the job segment for its percent, no task line", () => {
    const t = jobTicketOf(
      job("p1", {
        kind: "process",
        iconHtml: "⚙",
        text: null,
        progress: "120 / 300 files",
        pct: 40,
        models: [],
      }),
      NOW,
    );
    expect(t.task).toBe("");
    expect(t.live).toBe("120 / 300 files");
    expect(t.bar).toEqual([
      { mark: "job", w: 400 },
      { mark: "todo", w: 600 },
    ]);
    expect(t.chips).toEqual([]);
    expect(jobTicketHtml(t, esc)).toContain('data-tk-job-kind="process"');
  });

  it("an agents job: 'k/n done', one segment per agent, two models then +n", () => {
    const t = jobTicketOf(
      job("a1", {
        kind: "agents",
        iconHtml: "⚙",
        text: null,
        progress: "2/5 done",
        agents: [true, true, false, false, false],
        models: [
          { name: "Opus", color: "#c15f3c" },
          { name: "GPT", color: "#10a37f" },
          { name: "Grok", color: "#888" },
        ],
      }),
      NOW,
    );
    expect(t.live).toBe("2/5 done");
    expect(t.bar?.map((s) => s.mark)).toEqual(["done", "done", "todo", "todo", "todo"]);
    expect(t.chips.map((c) => c.text)).toEqual(["Opus", "GPT", "+1"]);
  });

  it("a background task: its label and its time, nothing else", () => {
    const t = jobTicketOf(
      job("b1", { kind: "background", iconHtml: "⚙", text: null, models: [] }),
      NOW,
    );
    expect(t.task).toBe("");
    expect(t.live).toBeNull();
    expect(t.bar).toBeNull();
    expect(t.chips).toEqual([]);
  });

  it("a stalled job stays in Working with an amber stub and the stall words as its live line", () => {
    const g = railGroups([chat("a")], [], match, {
      now: NOW,
      jobs: [
        job("p1", {
          kind: "process",
          iconHtml: "⚙",
          text: null,
          progress: "12 / 40 files",
          stall: "no progress for 12m",
        }),
      ],
    });
    const t = g.jobWorking?.[0];
    expect(t?.stalled).toBe(true);
    expect(t?.live).toBe("no progress for 12m");
    const html = jobTicketHtml(t!, esc);
    expect(html).toContain("tk-jst-work tk-stall");
    expect(html).not.toContain("--tk-live:");
  });

  it("says its time in whole minutes, so the card does not change on every poll", () => {
    expect(jobMinutes(0)).toBe("<1m");
    expect(jobMinutes(59_999)).toBe("<1m");
    expect(jobMinutes(60_000)).toBe("1m");
    expect(jobMinutes(23 * MIN + 59_000)).toBe("23m");
    expect(jobMinutes(65 * MIN)).toBe("1h05m");
    const a = jobTicketHtml(jobTicketOf(job("c1"), NOW), esc);
    const b = jobTicketHtml(jobTicketOf(job("c1"), NOW + 4000), esc);
    expect(b).toBe(a);
  });

  it("an ended long job whose result was not read: in Done, the hint says so", () => {
    const t = jobTicketOf(
      job("u1", {
        kind: "process",
        status: "unknown",
        text: null,
        startedAt: NOW - 10 * MIN,
        endedAt: NOW - MIN,
        hint: "ended; result not read",
      }),
      NOW,
    );
    expect(t.state).toBe("done");
    expect(t.time).toEqual({ text: "took 9m", hint: "ended; result not read" });
  });

  it("carries the parent chip only when its chat is not the chat on screen", () => {
    expect(jobTicketOf(job("c1"), NOW).chips.some((c) => c.kind === "parent")).toBe(false);
    const t = jobTicketOf(job("c1", { parent: "Release notes for the winter build" }), NOW);
    const chip = t.chips.find((c) => c.kind === "parent");
    expect(chip?.text.startsWith("↳ Release notes")).toBe(true);
    expect(chip?.hint).toBe("Set running by Release notes for the winter build");
  });

  it("escapes a label and a reply that hold HTML", () => {
    const html = jobTicketHtml(
      jobTicketOf(
        job("x1", {
          label: '<img src=x onerror="alert(1)">',
          status: "done",
          endedAt: NOW,
          text: { prompt: "", reply: "<b>bold</b> & <script>x</script>", step: "" },
          parent: "<i>chat</i>",
        }),
        NOW,
      ),
      esc,
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>bold");
    expect(html).not.toContain("<i>chat");
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt; &amp; &lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });
});

describe("the card's four controls (§5.8BI)", () => {
  const el = (html: string): HTMLElement => {
    const host = document.createElement("div");
    host.innerHTML = html;
    return host.firstElementChild as HTMLElement;
  };

  it("says what the head's bar says, so the two places never disagree", () => {
    expect(CARD_NO_PLAN).toBe(NO_PLAN_TO_CHART);
    expect(CARD_CLOSE_HINT).toBe(SLEEP_HINT);
  });

  it("turns the chain and the chart into two switches", () => {
    expect(ticketControlsOf({ chain: null, gantt: { available: false, open: false } })).toEqual({
      slave: { on: false, hint: "Pick a slave for this chat from the other workers of its area." },
      gantt: { available: false, open: false, hint: CARD_NO_PLAN },
    });
    const master = ticketControlsOf({
      chain: { role: "master" },
      gantt: { available: true, open: true },
    });
    expect(master.slave.on).toBe(true);
    expect(master.gantt).toEqual({ available: true, open: true, hint: "Back to the chat" });
    const slave = ticketControlsOf({
      chain: { role: "slave", masterTitle: "Test runner" },
      gantt: { available: true, open: false },
    });
    expect(slave.slave).toEqual({
      on: true,
      hint: "Slave of Test runner. Off releases the chain.",
    });
    expect(slave.gantt.hint).toBe("Gantt chart of this chat's plan");
  });

  it("draws Close, Rename, Slave and Gantt in one row; Close keeps Sleep's act", () => {
    const controls = ticketControlsOf({
      chain: { role: "master" },
      gantt: { available: false, open: false },
    });
    const card = el(ticketHtml(ticketOf(chat("s", { controls })), esc));
    const row = card.querySelector<HTMLElement>(".tk-ctl");
    expect(row?.getAttribute("role")).toBe("group");
    const buttons = [...(row?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    expect(buttons.map((b) => b.textContent)).toEqual(["Close", "Rename", "Slave", "Gantt"]);
    expect(buttons[0].dataset.tkSleep).toBe("tab-s");
    expect(buttons[1].dataset.tkRename).toBe("tab-s");
    expect(buttons[2].dataset.tkSlave).toBe("tab-s");
    expect(buttons[2].getAttribute("role")).toBe("switch");
    expect(buttons[2].getAttribute("aria-checked")).toBe("true");
    expect(buttons[3].dataset.tkGantt).toBe("tab-s");
    expect(buttons[3].getAttribute("aria-checked")).toBe("false");
    expect(buttons[3].getAttribute("aria-disabled")).toBe("true");
    expect(buttons[3].dataset.hint).toBe(CARD_NO_PLAN);
    // The foot keeps its chips and bar; the controls are not in it.
    expect(card.querySelector(".tk-foot .tk-c")).toBeNull();
  });

  it("gives a chat that cannot close no Close, and a card with no switches its Close alone", () => {
    const controls = ticketControlsOf({ chain: null, gantt: { available: true, open: false } });
    const card = el(ticketHtml(ticketOf(chat("m", { closable: false, controls })), esc));
    expect(card.querySelector("[data-tk-sleep]")).toBeNull();
    expect(card.querySelectorAll(".tk-ctl button")).toHaveLength(3);
    const plain = el(ticketHtml(ticketOf(chat("p")), esc));
    expect([...plain.querySelectorAll(".tk-ctl button")].map((b) => b.textContent)).toEqual([
      "Close",
    ]);
  });

  it("escapes the hints", () => {
    const controls = ticketControlsOf({
      chain: { role: "slave", masterTitle: '<img src=x onerror="1">' },
      gantt: { available: false, open: false },
    });
    const card = el(ticketHtml(ticketOf(chat("s", { controls })), esc));
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector<HTMLElement>("[data-tk-slave]")?.dataset.hint).toContain("<img");
  });
});

// ─── mega-chat only (2026-12-07): in a butler area what waits for him is a panel card ───

describe("a butler area: Needs you is the panel's cards", () => {
  const butler = (cards: number) => ({ butler: { cards } });

  it("a guard hold with a panel card needs him, and its card points at the panel entry", () => {
    const g = railGroups(
      [
        chat("h", {
          holds: ["Send the reply?"],
          cards: { n: 1, guard: true, first: "guard:abc" },
        }),
      ],
      [],
      match,
      undefined,
      butler(1),
    );
    expect(ids(g.needs)).toEqual(["tab-h"]);
    const t = g.needs[0];
    expect(t.state).toBe("hold");
    expect(t.task).toBe("Send the reply?");
    expect(t.chips.map((c) => c.kind)).toEqual(["held", "cards"]);
    expect(t.chips[1]).toMatchObject({ text: "on the panel", hint: CARDS_HINT });
    expect(ticketHtml(t, esc)).toContain('data-tk-card="guard:abc"');
    expect(railBadge(g)).toEqual({ n: 1, hold: true });
    const two = ticketOf(
      chat("r", { unread: true, cards: { n: 2, guard: false, first: "item-7" } }),
    );
    expect(two).toMatchObject({ state: "need", task: "reply r" });
    expect(two.chips.at(-1)?.text).toBe("2 on the panel");
  });

  it("an unread result goes to With the butler, not Needs you; the badge says the panel's card count", () => {
    const g = railGroups(
      [
        chat("u", { unread: true, cards: null }),
        chat("c", { cards: { n: 1, guard: false, first: "item-1" } }),
      ],
      [],
      match,
      undefined,
      butler(3),
    );
    expect(ids(g.needs)).toEqual(["tab-c"]);
    expect(ids(g.withButler ?? [])).toEqual(["tab-u"]);
    expect(g.withButler?.[0]).toMatchObject({ state: "butler", task: "reply u" });
    expect(railBadge(g)).toEqual({ n: 3, hold: false });
    expect(railCountWords(g)).toBe("2 open · 0 asleep");
    const html = ticketHtml(g.withButler![0], esc);
    expect(html).toContain("tk-st-butler");
    expect(html).toContain('aria-label="Chat u, with the butler"');
    expect(html).toContain("✉");
    expect(html).not.toContain("data-tk-card");
    // No card on the panel: no badge, even with an unread result.
    expect(
      railBadge(
        railGroups([chat("u", { unread: true, cards: null })], [], match, undefined, butler(0)),
      ),
    ).toBeNull();
  });

  it("a failed job goes to With the butler, never to Needs you nor the badge; the list keeps its order", () => {
    const g = railGroups(
      [
        chat("n", { cards: { n: 1, guard: false, first: "item-1" } }),
        chat("w", { run: { color: "#c15f3c" }, cards: null }),
        chat("u", { unread: true, cards: null }),
        chat("i", { cards: null }),
      ],
      [],
      match,
      { now: NOW, jobs: [job("f1", { status: "failed", endedAt: NOW - MIN })] },
      butler(1),
    );
    expect(jobIds(g.jobNeeds)).toEqual([]);
    expect(jobIds(g.jobButler)).toEqual(["f1"]);
    expect(railBadge(g)).toEqual({ n: 1, hold: false });
    const html = railListHtml({ area: { id: "w", name: "W" }, groups: g, asleepShown: 0 }, esc);
    const order = [
      ">Needs you</div>",
      'data-tk-tab="tab-n"',
      ">Working</div>",
      'data-tk-tab="tab-w"',
      ">With the butler</div>",
      'data-tk-tab="tab-u"',
      'data-tk-job="f1"',
      ">Idle · close?</div>",
      'data-tk-tab="tab-i"',
    ].map((x) => html.indexOf(x));
    expect(order.every((x) => x >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((x, y) => x - y));
    expect(html).toContain('data-tk-card="item-1"');
  });

  it("without a butler the old rules stand: a hold, an unread result and a failed job all need him", () => {
    const g = railGroups(
      [chat("h", { holds: ["Send it?"] }), chat("u", { unread: true })],
      [],
      match,
      { now: NOW, jobs: [job("f1", { status: "failed", endedAt: NOW - MIN })] },
    );
    expect(ids(g.needs)).toEqual(["tab-h", "tab-u"]);
    expect(g.needs.map((t) => t.state)).toEqual(["hold", "need"]);
    expect(jobIds(g.jobNeeds)).toEqual(["f1"]);
    expect(g.withButler).toBeUndefined();
    expect(g.jobButler).toBeUndefined();
    expect(g.cardsTotal).toBeUndefined();
    expect(railBadge(g)).toEqual({ n: 3, hold: true });
    expect(ticketHtml(g.needs[0], esc)).not.toContain("data-tk-card");
  });

  it("working beats an unread result; a panel card beats working; a dismissed hold keeps its chip", () => {
    const w = ticketOf(chat("x", { unread: true, run: { color: "#c15f3c" }, cards: null }));
    expect(w.state).toBe("work");
    expect(w.live).toBe("step x");
    const c = ticketOf(
      chat("y", { run: { color: "#c15f3c" }, cards: { n: 1, guard: false, first: "item-2" } }),
    );
    expect(c.state).toBe("need");
    const d = ticketOf(chat("d", { holds: ["Publish?"], cards: null }));
    expect(d.state).toBe("done");
    expect(d.chips.map((ch) => ch.text)).toEqual(["✋ 1 held"]);
  });
});

describe("the turning arrow (2026-12-07)", () => {
  it("a working ticket and a running job turn; a stalled job, an idle, held, butler or done card never", () => {
    expect(ticketHtml(ticketOf(chat("w", { run: { color: "#c15f3c" } })), esc)).toContain(
      "tk-ico--spin",
    );
    expect(jobTicketHtml(jobTicketOf(job("r1"), NOW), esc)).toContain("tk-ico--spin");
    const stalled = jobTicketOf(
      job("s1", { kind: "process", text: null, stall: "no progress for 12m" }),
      NOW,
    );
    expect(jobTicketHtml(stalled, esc)).not.toContain("tk-ico--spin");
    expect(
      jobTicketHtml(jobTicketOf(job("d1", { status: "done", endedAt: NOW }), NOW), esc),
    ).not.toContain("tk-ico--spin");
    for (const c of [
      chat("i"),
      chat("h", { holds: ["x"] }),
      chat("n", { unread: true }),
      chat("b", { unread: true, cards: null }),
    ]) {
      expect(ticketHtml(ticketOf(c), esc)).not.toContain("tk-ico--spin");
    }
  });
});

// FORK 2026-12-08 (ticket controls): Stop, the Model and Effort menus, Delete and the token chip.
describe("ticket controls", () => {
  const pins = (over: Partial<TicketPins> = {}): TicketPins => ({
    model: null,
    defaultModel: "claude-opus-5-5",
    effort: null,
    efforts: ["", "low", "medium", "high", "xhigh", "max"],
    ...over,
  });

  it("shows the default model as Auto, never as a pin", () => {
    expect(modelChoice(pins())).toBe("");
    expect(modelChoice(pins({ model: "claude-code/claude-opus-5-5" }))).toBe("");
    expect(modelChoice(pins({ model: "claude-sonnet-5-5" }))).toBe("claude-code/claude-sonnet-5-5");
    expect(modelChoice(pins({ model: "deepinfra/moonshotai/Kimi-K3" }))).toBe(
      "deepinfra/moonshotai/Kimi-K3",
    );
    const html = ticketHtml(ticketOf(chat("a", { pins: pins() })), esc);
    expect(html).toContain('data-tk-model="k:a"');
    expect(html).toContain('<option value="" selected>Auto · Opus</option>');
    expect(html).not.toContain(">Opus</option>");
    expect(html).toContain(">Fable</option>");
  });

  it("is one control per setting: Auto names the model that ran, and no model chip sits beside the menu", () => {
    const model = { name: "Sonnet5.5", color: "#fff" };
    const html = ticketHtml(
      ticketOf(chat("a", { model, pins: pins({ ran: "claude-sonnet-5-5" }) })),
      esc,
    );
    expect(html).toContain('<option value="" selected>Auto · Sonnet</option>');
    expect(html).not.toContain("Sonnet5.5");
    // without the menus the chip still shows the model
    expect(ticketHtml(ticketOf(chat("a", { model })), esc)).toContain("Sonnet5.5");
  });

  it("gives a master's card its slave's own Model and Effort menus", () => {
    const html = ticketHtml(
      ticketOf(
        chat("a", {
          pins: pins(),
          chain: {
            role: "master",
            slaveWords: "idle",
            slaveHolds: [],
            color: "#ccc",
            slaveKey: "k:slave",
            slavePins: pins({ model: "claude-haiku-5-5", effort: "low", ran: "claude-haiku-5-5" }),
          },
        }),
      ),
      esc,
    );
    expect(html).toContain('data-tk-model="k:slave"');
    expect(html).toContain('data-tk-effort="k:slave"');
    expect(html).toContain('<option value="claude-code/claude-haiku-5-5" selected>Haiku</option>');
    expect(html).toContain('<option value="low" selected>Effort Low</option>');
    expect(html).toContain('aria-label="Model of the slave"');
    expect(html).toContain(">Slave</span>");
  });

  it("selects the stored model and effort, and keeps an unlisted stored one", () => {
    const html = ticketHtml(
      ticketOf(
        chat("a", { pins: pins({ model: "claude-code/claude-fable-5-2", effort: "minimal" }) }),
      ),
      esc,
    );
    expect(html).toContain('<option value="claude-code/claude-fable-5-2" selected>Fable</option>');
    expect(html).toContain('<option value="minimal" selected>Effort Minimal</option>');
    expect(html).toContain('data-tk-effort="k:a"');
  });

  it("offers Stop only while a turn runs, and Delete in two presses", () => {
    const idle = ticketHtml(ticketOf(chat("a", { pins: pins() })), esc);
    expect(idle).not.toContain("data-tk-stop");
    expect(idle).toContain('data-tk-delete="k:a"');
    expect(idle).toContain(">Delete</button>");
    const busy = ticketHtml(ticketOf(chat("a", { pins: pins(), run: { color: "#fff" } })), esc);
    expect(busy).toContain('data-tk-stop="k:a"');
    const step = ticketHtml(
      ticketOf(chat("a", { pins: pins(), job: { label: "sleep", share: null, color: "#fff" } })),
      esc,
    );
    expect(step).toContain('data-tk-stop="k:a"');
    expect(idle).toContain('<select class="tk-pick" data-tk-model="k:a"');
    const armed = ticketHtml(ticketOf(chat("a", { pins: pins(), armed: true })), esc);
    expect(armed).toContain("tk-del--armed");
    expect(armed).toContain("Delete for good?");
    // no pins (an area without the new controls), no menus and no Delete; Main cannot be deleted
    expect(ticketHtml(ticketOf(chat("a")), esc)).not.toContain("data-tk-delete");
    expect(ticketHtml(ticketOf(chat("a", { pins: pins(), closable: false })), esc)).not.toContain(
      "data-tk-delete",
    );
  });

  it("words tokens and draws the chip only when the week has some", () => {
    expect(tokenWords(950)).toBe("950");
    expect(tokenWords(12_345)).toBe("12k");
    expect(tokenWords(3_400_000)).toBe("3.4M");
    expect(tokenWords(1_200_000_000)).toBe("1.2B");
    const usage = {
      today: 3_400_000,
      week: 50_000_000,
      share: 0.1,
      seat: 4,
      seatWeek: 40,
      since: "2026-12-05",
    };
    const html = ticketHtml(ticketOf(chat("a", { usage })), esc);
    expect(html).toContain("tk-chip--tokens");
    expect(html).toContain("3.4M today · 50M wk · ≈4% seat");
    expect(ticketHtml(ticketOf(chat("a", { usage: { ...usage, week: 0 } })), esc)).not.toContain(
      "tk-chip--tokens",
    );
  });

  it("counts each chat's days in the window and its share of the Claude tokens", () => {
    const day = (date: string, tokens: number) => ({ date, tokens });
    const m = ticketUsageOf(
      [
        {
          key: "Agent:Main:Tinker:A",
          modelProvider: "claude-code",
          usage: {
            dailyBreakdown: [day("2026-12-04", 999), day("2026-12-05", 30), day("2026-12-08", 10)],
          },
        },
        {
          key: "agent:main:tinker:b",
          modelProvider: "claude-code",
          usage: { dailyBreakdown: [day("2026-12-06", 60)] },
        },
        {
          key: "agent:main:tinker:c",
          modelProvider: "deepinfra",
          usage: { dailyBreakdown: [day("2026-12-07", 500)] },
        },
      ],
      { today: "2026-12-08", since: "2026-12-05", seatWeek: 50 },
    );
    expect(m.get("agent:main:tinker:a")).toEqual({
      today: 10,
      week: 40,
      share: 0.4,
      seat: 20,
      seatWeek: 50,
      since: "2026-12-05",
    });
    expect(m.get("agent:main:tinker:b")?.share).toBe(0.6);
    expect(m.get("agent:main:tinker:c")?.share).toBeNull();
    expect(m.get("agent:main:tinker:c")?.seat).toBeNull();
    const noSeat = ticketUsageOf([{ key: "x", modelProvider: "claude-code" }], {
      today: "2026-12-08",
      since: "2026-12-05",
      seatWeek: null,
    });
    expect(noSeat.get("x")).toMatchObject({ week: 0, share: null, seat: null });
  });
});

// ─── subjects weave (tinker-ui/SUBJECTS-WEAVE.md §4-5): a worker wears the subjects it served ───

describe("subjects on a worker's card", () => {
  // A step's key is canonical (agent:main:…), a tab's may be bare: the page matches them as sessionKeyMatches does.
  const keyMatch = (a: string, b: string) => a === b || a.endsWith(`:${b}`) || b.endsWith(`:${a}`);
  const step = (key: string | null, askedAt: number) => ({
    ticket: key ? { key } : null,
    askedAt,
  });
  const board = [
    {
      id: "t-shelf",
      title: "Shelf labels",
      icon: "🏷️",
      color: "#3a7d44",
      createdAt: 1,
      steps: [step("agent:main:k:a", 10), step(null, 11)],
    },
    {
      id: "t-parts",
      title: "Parts list",
      icon: "🔩",
      color: "#3a7d44",
      createdAt: 2,
      steps: [step("agent:main:k:a", 40)],
    },
    {
      id: "t-beds",
      title: "Beds",
      icon: "🛏️",
      color: "#8a4fbf",
      createdAt: 3,
      steps: [step("agent:main:k:a", 30), step("agent:main:k:b", 5)],
    },
    {
      id: "t-roof",
      title: "Roof",
      icon: "🏠",
      color: "#8a4fbf",
      createdAt: 4,
      steps: [step("agent:main:k:a", 20)],
    },
    {
      id: "t-door",
      title: "Door",
      icon: "🚪",
      color: "#c15f3c",
      createdAt: 5,
      steps: [step("agent:main:k:a", 1)],
    },
    {
      id: "t-slv",
      title: "Slave work",
      icon: "⛓️",
      color: "#c15f3c",
      createdAt: 6,
      steps: [step("agent:main:k:s", 50)],
    },
  ];
  const subjects = (focus: string | null = null): RailSubjects => ({
    cards: board,
    looks: subjectLooksOf(board),
    focus,
    match: keyMatch,
  });

  it("joins a worker to the subjects whose steps it worked on, newest task first, bare key against canonical", () => {
    expect(workerSubjects(subjects(), ["k:a"])).toEqual([
      "t-parts",
      "t-beds",
      "t-roof",
      "t-shelf",
      "t-door",
    ]);
    expect(workerSubjects(subjects(), ["k:b"])).toEqual(["t-beds"]);
    expect(workerSubjects(subjects(), ["k:none"])).toEqual([]);
    expect(workerSubjects(subjects(), [""])).toEqual([]);
  });

  it("counts a driven slave's subjects on its master's card (the slave has no card)", () => {
    expect(workerSubjects(subjects(), ["k:b", "k:s"])).toEqual(["t-slv", "t-beds"]);
    const master = ticketOf(
      chat("b", {
        chain: {
          role: "master",
          slaveWords: "idle",
          slaveHolds: [],
          color: "#999",
          slaveKey: "k:s",
        },
      }),
    );
    const html = ticketHtml(master, esc, subjects());
    expect(html).toContain('data-subject-focus="t-slv"');
    expect(html).toContain('data-subject-focus="t-beds"');
  });

  it("shows at most three badges under the title, then +N naming the rest on hover", () => {
    expect(WORKER_SUBJECTS_MAX).toBe(3);
    const html = ticketHtml(ticketOf(chat("a")), esc, subjects());
    const badges = html.match(/data-subject-focus="([^"]+)"/g) ?? [];
    expect(badges).toEqual([
      'data-subject-focus="t-parts"',
      'data-subject-focus="t-beds"',
      'data-subject-focus="t-roof"',
    ]);
    expect(html).toContain('<span class="tk-subj-more" data-hint="Shelf labels · Door">+2</span>');
    // The badges sit under the title line, before the task line.
    expect(html.indexOf('class="tk-subj"')).toBeGreaterThan(html.indexOf('class="tk-top"'));
    expect(html.indexOf('class="tk-subj"')).toBeLessThan(html.indexOf('class="tk-task"'));
    // Each is the shared badge: swatch with the subject's colour and texture, icon, name.
    expect(html).toContain('class="subject-swatch"');
    expect(html).toContain("Parts list");
    expect(html).toContain('data-texture="dots"'); // Parts list: the second subject of its colour
  });

  it("draws nothing for a worker that served no subject, and nothing at all without the board", () => {
    const none = ticketHtml(ticketOf(chat("z")), esc, subjects());
    expect(none).not.toContain("tk-subj");
    const plain = ticketHtml(ticketOf(chat("a")), esc);
    expect(plain).not.toContain("tk-subj");
    expect(plain).not.toContain("data-subject-focus");
    expect(workerSubjectsHtml([], subjects(), esc)).toBe("");
  });

  it("with a subject in focus: its workers are lit with the badge pressed, every other card dims", () => {
    const lit = ticketHtml(ticketOf(chat("b")), esc, subjects("t-beds"));
    expect(lit).toContain("tk-subj-lit");
    expect(lit).not.toContain("tk-subj-dim");
    expect(lit).toMatch(
      /class="subject-badge is-focus"[^>]*data-subject-focus="t-beds" aria-pressed="true"/,
    );
    const dim = ticketHtml(ticketOf(chat("z")), esc, subjects("t-beds"));
    expect(dim).toContain("tk-subj-dim");
    const free = ticketHtml(ticketOf(chat("b")), esc, subjects());
    expect(free).not.toMatch(/tk-subj-(lit|dim)/);
  });

  it("keeps the subject in focus among the badges shown even when it is older than the first three", () => {
    const html = ticketHtml(ticketOf(chat("a")), esc, subjects("t-door"));
    const badges = (html.match(/data-subject-focus="([^"]+)"/g) ?? []).map((b) => b.slice(20, -1));
    expect(badges).toEqual(["t-parts", "t-beds", "t-door"]);
    expect(html).toContain('data-hint="Roof · Shelf labels">+2</span>');
  });

  it("helpers (job cards) wear no badges and dim while a subject is in focus; the rail passes the subjects through", () => {
    const g = railGroups([chat("a"), chat("z")], [], match);
    const view = {
      area: { id: "w", name: "W" },
      groups: g,
      asleepShown: 0,
      subjects: subjects("t-roof"),
    };
    const html = railListHtml(view, esc);
    expect(html).toMatch(/class="tk-w tk-st-done tk-subj-lit"[^>]*data-tk-tab="tab-a"/);
    expect(html).toMatch(/class="tk-w tk-st-done tk-subj-dim"[^>]*data-tk-tab="tab-z"/);
    const helper = jobTicketHtml(jobTicketOf(job("h1"), NOW), esc, subjects("t-roof"));
    expect(helper).toContain("tk-subj-dim");
    expect(helper).not.toContain("data-subject-focus");
    expect(jobTicketHtml(jobTicketOf(job("h1"), NOW), esc)).not.toContain("tk-subj");
  });
});

// ─── helpers inside their worker (2026-12-18) ───

describe("helpers inside their worker", () => {
  const view = (g: ReturnType<typeof railGroups>, open: string[] = []) =>
    railListHtml(
      { area: { id: "w", name: "W" }, groups: g, asleepShown: 0, swarmOpen: new Set(open) },
      esc,
    );
  const swarm = () =>
    railGroups([chat("b", { run: { color: "#c15f3c" } }), chat("c")], [], match, {
      now: NOW,
      jobs: [
        job("h1", { parentKey: "k:b" }),
        job("h2", { parentKey: "k:b", status: "done", endedAt: NOW - MIN }),
        job("h3", { parentKey: "k:b", status: "failed", endedAt: NOW - 2 * MIN }),
        job("solo", { parentKey: "k:c", kind: "process", label: "Rebuild" }),
        job("orphan", { parentKey: "k:asleep" }),
      ],
    });

  it("nests a worker's jobs in its card, display only: the badge and the job groups keep counting them", () => {
    const g = swarm();
    expect(g.helpers?.get("tab-b")?.map((t) => t.job.id)).toEqual(["h1", "h3", "h2"]);
    expect(g.helpers?.get("tab-c")?.map((t) => t.job.id)).toEqual(["solo"]);
    expect(g.helpers?.has("tab-asleep")).toBe(false);
    expect(jobIds(g.jobNeeds)).toEqual(["h3"]);
    expect(railBadge(g)).toEqual({ n: 1, hold: false });
  });

  it("draws a swarm as one folded line with its count, never as its own worker card", () => {
    const html = view(swarm());
    expect(html).toContain('data-tk-swarm="tab-b" aria-expanded="false"');
    expect(html).toContain("3 helpers · 1 running · 1 done · 1 failed");
    expect(html).not.toContain('data-tk-job="h1"');
    // No helper is drawn as a worker-like card, not even one whose worker has no card here.
    expect(html).not.toContain('class="tk-w tk-job');
    // The one helper of tab-c is one mini row in its card; the orphan is a mini row under its own "↳" line.
    expect(html).toContain('data-tk-job="solo"');
    expect(html).toMatch(
      /class="tk-loose"><div class="tk-helpers tk-helpers--loose"><div class="tk-h [^"]*" [^>]*data-tk-job="orphan"/,
    );
    const cardB = html.slice(
      html.indexOf('data-tk-tab="tab-b"'),
      html.indexOf('data-tk-tab="tab-c"'),
    );
    expect(cardB).toContain("tk-swarm");
    // The failed helper no longer stands in Needs you on its own.
    expect(html).not.toContain(">Needs you<");
  });

  it("unfolds the swarm into openable rows, running first, ended ones with ×", () => {
    const html = view(swarm(), ["tab-b"]);
    expect(html).toContain('aria-expanded="true"');
    const rows = ["h1", "h3", "h2"].map((id) => html.indexOf(`data-tk-job="${id}"`));
    expect(rows.every((i) => i > 0)).toBe(true);
    expect(rows).toEqual([...rows].toSorted((a, b) => a - b));
    expect(html).toContain('data-tk-rm="h2"');
    expect(html).not.toContain('data-tk-rm="h1"');
  });

  it("names a swarm's states and leaves out the ones with none", () => {
    const g = railGroups([chat("b")], [], match, {
      now: NOW,
      jobs: [job("a", { parentKey: "k:b" }), job("b", { parentKey: "k:b" })],
    });
    expect(swarmWords(g.helpers?.get("tab-b") ?? [])).toBe("2 helpers · 2 running");
  });

  it("puts a hidden slave's helpers in its master's card", () => {
    const g = railGroups(
      [
        chat("m"),
        chat("s", { chain: { role: "slave", masterKey: "k:m", masterTitle: "M" } as never }),
      ],
      [],
      match,
      { now: NOW, jobs: [job("x", { parentKey: "k:s" })] },
    );
    expect(g.helpers?.get("tab-m")?.map((t) => t.job.id)).toEqual(["x"]);
  });
});

describe("a busy worker with no tab (2026-12-19)", () => {
  it("carries a tab id no real tab has, and gives its session key back", () => {
    const id = tablessTabId("agent:main:tinker:mxt6ehyw");
    expect(tablessKeyOf(id)).toBe("agent:main:tinker:mxt6ehyw");
    expect(tablessKeyOf("tab-1")).toBeNull();
    expect(tablessKeyOf(tablessTabId(""))).toBeNull();
  });

  it("takes the busy chats out of Asleep and keeps the others in their order", () => {
    const asleep = [
      { key: "a", title: "A" },
      { key: "b", title: "B" },
      { key: "c", title: "C" },
    ];
    const out = splitBusyAsleep(asleep, (k) => k === "b");
    expect(out.busy.map((a) => a.key)).toEqual(["b"]);
    expect(out.asleep.map((a) => a.key)).toEqual(["a", "c"]);
  });

  it("asks for the helpers of the recent tab-less chats only, newest first, a bounded number", () => {
    const H = 60 * MIN;
    const rows = [
      { key: "old", updatedAt: NOW - 3 * H },
      { key: "never", updatedAt: 0 },
      { key: "mid", updatedAt: NOW - H },
      { key: "new", updatedAt: NOW - MIN },
    ];
    expect(tablessPollKeys(rows, NOW)).toEqual(["new", "mid"]);
    const many = Array.from({ length: 30 }, (_, i) => ({ key: `k${i}`, updatedAt: NOW - i * MIN }));
    expect(tablessPollKeys(many, NOW)).toHaveLength(TABLESS_POLL_MAX);
  });

  it("draws its card in Working with its swarm folded; Stop stays, the tab's own controls do not", () => {
    const key = "k:z";
    const worker = chat("z", {
      tabId: tablessTabId(key),
      key,
      closable: false,
      controls: null,
      run: { color: "#c15f3c" },
    });
    const g = railGroups([worker], [{ key: "k:y", title: "Sleeper" }], match, {
      now: NOW,
      jobs: [
        job("s1", { parentKey: key, kind: "background" }),
        job("s2", { parentKey: key, kind: "background" }),
      ],
    });
    expect(g.working.map((t) => t.chat.tabId)).toEqual([tablessTabId(key)]);
    expect(g.helpers?.get(tablessTabId(key))?.map((t) => t.job.id)).toEqual(["s1", "s2"]);
    const html = railListHtml(
      { area: { id: "w", name: "W" }, groups: g, asleepShown: 1, swarmOpen: new Set<string>() },
      esc,
    );
    expect(html).toContain(`data-tk-tab="${tablessTabId(key)}"`);
    expect(html).toContain(`data-tk-swarm="${tablessTabId(key)}" aria-expanded="false"`);
    expect(html).toContain("2 helpers · 2 running");
    expect(html).toContain(`data-tk-stop="${key}"`);
    expect(html).not.toContain("data-tk-sleep=");
    expect(html).not.toContain("data-tk-rename=");
    expect(html).toContain('data-tk-wake="k:y"');
  });
});
