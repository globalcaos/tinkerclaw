// FORK 2026-12-05 — the Projects panel by area, the slave rows and the slave strip (projects-panel.ts).
import { describe, expect, it } from "vitest";
import type { TrailEntry } from "./job-trail.js";
import {
  areaHeadHtml,
  areaStartsFolded,
  chooserClosedHtml,
  chooserHtml,
  MEGA_TAG_HTML,
  closedHeadHtml,
  cutTitle,
  groupProjects,
  isProjectFoldKey,
  lastReplyLine,
  pairRowParts,
  parseProjectFolds,
  presentTurn,
  PROJECT_FOLD,
  PROJECT_FOLDS_CHOICE,
  type ProjectsInput,
  rowDropBefore,
  serializeProjectFolds,
  slaveState,
  slaveStripHtml,
  tabDropPlace,
  unitHtml,
} from "./projects-panel.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const match = (a: string, b: string) => a === b || a.endsWith(`:${b}`) || b.endsWith(`:${a}`);

type Chat = { key: string; at: number; owner?: string };
const K = (id: string) => `agent:main:tinker:${id}`;

/** tabs: the open chats' keys in tab order; areas: key → area for every chat the book knows. */
function input(
  chats: Chat[],
  tabs: string[],
  areas: Record<string, string>,
  pairs: ProjectsInput<Chat>["pairs"] = [],
  extra: Partial<ProjectsInput<Chat>> = {},
): ProjectsInput<Chat> {
  return {
    areaIds: ["main", "work", "family"],
    chats,
    keyOf: (c) => c.key,
    updatedAtOf: (c) => c.at,
    tabIndexOf: (key) => tabs.findIndex((t) => match(t, key)),
    areaOf: (key) => areas[key] ?? "main",
    pairs,
    match,
    ...extra,
  };
}
const keysOf = (units: { rows: { key: string }[] }[]) => units.map((u) => u.rows.map((r) => r.key));

describe("groupProjects", () => {
  it("sorts open chats by tab order and closed ones newest first, per area", () => {
    const chats = [
      { key: K("a"), at: 10 },
      { key: K("b"), at: 50 },
      { key: K("c"), at: 30 },
      { key: K("d"), at: 40 },
      { key: K("e"), at: 20 },
    ];
    const g = groupProjects(
      input(chats, [K("c"), K("a")], {
        [K("a")]: "work",
        [K("c")]: "work",
        [K("b")]: "work",
        [K("d")]: "family",
        [K("e")]: "work",
      }),
    );
    const work = g.areas.find((a) => a.areaId === "work")!;
    expect(keysOf(work.open)).toEqual([[K("c")], [K("a")]]);
    expect(keysOf(work.closed)).toEqual([[K("b")], [K("e")]]);
    expect(keysOf(g.areas.find((a) => a.areaId === "family")!.closed)).toEqual([[K("d")]]);
    expect(g.areas.map((a) => a.areaId)).toEqual(["main", "work", "family"]);
    expect(g.count).toBe(5);
  });

  it("puts a chat with no area, or an area that is gone, in Main", () => {
    const g = groupProjects(
      input(
        [
          { key: K("x"), at: 1 },
          { key: K("y"), at: 2 },
        ],
        [],
        { [K("y")]: "deleted" },
      ),
    );
    expect(keysOf(g.areas[0].closed)).toEqual([[K("y")], [K("x")]]);
  });

  it("keeps a pair as one unit in the master's area, even when the book files the slave elsewhere", () => {
    const g = groupProjects(
      input(
        [
          { key: K("slave"), at: 5 },
          { key: K("other"), at: 4 },
          { key: K("master"), at: 3 },
        ],
        [K("other"), K("slave"), K("master")],
        { [K("master")]: "work", [K("slave")]: "family", [K("other")]: "work" },
        [{ masterKey: "tinker:master", slaveKey: "tinker:slave", color: "#d4a94a" }],
      ),
    );
    const work = g.areas.find((a) => a.areaId === "work")!;
    expect(keysOf(work.open)).toEqual([[K("other")], [K("master"), K("slave")]]);
    expect(work.open[1].color).toBe("#d4a94a");
    expect(work.open[1].rows.map((r) => r.role)).toEqual(["master", "slave"]);
    expect(g.areas.find((a) => a.areaId === "family")!.open).toEqual([]);
    expect(g.count).toBe(3);
  });

  it("lists a pair with one end closed where the master is, the other end saying so", () => {
    const pair = [{ masterKey: K("m"), slaveKey: K("s"), color: "#5fb3a0" }];
    const openMaster = groupProjects(
      input(
        [
          { key: K("m"), at: 1 },
          { key: K("s"), at: 2 },
        ],
        [K("m")],
        {},
        pair,
      ),
    );
    expect(openMaster.areas[0].open[0].rows.map((r) => [r.key, r.note])).toEqual([
      [K("m"), null],
      [K("s"), "closed"],
    ]);
    expect(openMaster.areas[0].closed).toEqual([]);

    const closedMaster = groupProjects(
      input(
        [
          { key: K("m"), at: 1 },
          { key: K("s"), at: 2 },
        ],
        [K("s")],
        {},
        pair,
      ),
    );
    expect(closedMaster.areas[0].open).toEqual([]);
    expect(closedMaster.areas[0].closed[0].rows.map((r) => [r.key, r.note])).toEqual([
      [K("m"), null],
      [K("s"), "open"],
    ]);
  });

  it("leaves a lone end of a pair as a plain row", () => {
    const g = groupProjects(
      input([{ key: K("m"), at: 1 }], [], {}, [
        { masterKey: K("m"), slaveKey: K("gone"), color: "#fff" },
      ]),
    );
    expect(g.areas[0].closed[0]).toEqual({
      color: null,
      rows: [{ item: { key: K("m"), at: 1 }, key: K("m"), open: false, role: null, note: null }],
    });
  });

  it("admin view: the areas hold the viewer's chats and every open one; other users' closed chats go apart", () => {
    const chats = [
      { key: K("mine"), at: 3, owner: "me" },
      { key: K("theirs"), at: 2, owner: "ana" },
      { key: K("theirs-open"), at: 1, owner: "ana" },
      { key: K("untagged"), at: 0 },
    ];
    const g = groupProjects(
      input(chats, [K("theirs-open")], {}, [], {
        isOwn: (c) => !c.owner || c.owner === "me",
      }),
    );
    expect(keysOf(g.areas[0].open)).toEqual([[K("theirs-open")]]);
    expect(keysOf(g.areas[0].closed)).toEqual([[K("mine")], [K("untagged")]]);
    expect(g.others.map((c) => c.key)).toEqual([K("theirs")]);
    expect(g.count).toBe(3);
  });

  it("an area starts folded only when it has no open chat", () => {
    const g = groupProjects(input([{ key: K("a"), at: 1 }], [K("a")], { [K("a")]: "work" }));
    expect(g.areas.map((a) => areaStartsFolded(a))).toEqual([true, false, true]);
  });
});

describe("panel rows", () => {
  const area = { id: "work", name: "Work", icon: "🏭" };
  it("an area head carries the area tab's second line and its fold key", () => {
    const html = areaHeadHtml(
      {
        area,
        iconHtml: "🏭",
        status: { chats: 3, review: ["t1", "t2"], thinking: ["t3"] },
        runColor: "#38bdf8",
        active: true,
        folded: false,
      },
      esc,
    );
    expect(html).toContain('data-proj-fold="area:work"');
    expect(html).toContain('data-proj-go="work"');
    expect(html).toContain("proj-area-active");
    expect(html).toContain("2 to review");
    expect(html).toContain("--proj-think:#38bdf8");
    expect(html).toContain("1 thinking");
    const quiet = areaHeadHtml(
      {
        area,
        iconHtml: "🏭",
        status: { chats: 5, review: [], thinking: [] },
        runColor: null,
        active: false,
        folded: true,
      },
      esc,
    );
    expect(quiet).toContain("5 chats");
    expect(quiet).toContain("proj-folded");
    expect(quiet).toContain('aria-expanded="false"');
  });

  it("the closed fold and the pair box", () => {
    expect(closedHeadHtml("work", 4, true, esc)).toContain('data-group="area:work:closed"');
    expect(PROJECT_FOLD.closed("work")).toBe("area:work:closed");
    expect(unitHtml(null, ["<a>"], esc)).toBe("<a>");
    expect(unitHtml("#d4a94a", ["<m>", "<s>"], esc)).toBe(
      '<div class="proj-pair" style="--pair-color:#d4a94a"><m><s></div>',
    );
    expect(pairRowParts({ role: "slave", note: "closed" }, esc)).toEqual({
      cls: " proj-slave",
      tagHtml: '<span class="proj-slave-tag">slave</span>',
      noteHtml: ' <span class="proj-note">(closed)</span>',
    });
    expect(pairRowParts({ role: null, note: null }, esc).cls).toBe("");
  });
});

describe("slave strip", () => {
  const base = {
    running: false,
    pending: false,
    job: false,
    unread: false,
    stop: null,
    color: "#c084fc",
  };

  it("reads thinking, job running, result to review, idle", () => {
    expect(slaveState({ ...base, running: true }).state).toEqual({
      kind: "thinking",
      color: "#c084fc",
    });
    expect(slaveState({ ...base, pending: true }).state.kind).toBe("thinking");
    expect(slaveState({ ...base, job: true }).state.kind).toBe("job");
    expect(slaveState({ ...base, running: true, job: true }).state.kind).toBe("thinking");
    expect(slaveState({ ...base, unread: true }).state.kind).toBe("review");
    expect(slaveState(base).state.kind).toBe("idle");
  });

  it("says stopped from the press until the slave runs again after the stop landed", () => {
    const pressed = slaveState({ ...base, running: true, stop: { landed: false } });
    expect(pressed.state.kind).toBe("stopped");
    expect(pressed.stop).toEqual({ landed: false });
    const landed = slaveState({ ...base, unread: true, stop: pressed.stop });
    expect(landed.state.kind).toBe("stopped");
    expect(landed.stop).toEqual({ landed: true });
    const again = slaveState({ ...base, running: true, stop: landed.stop });
    expect(again.state.kind).toBe("thinking");
    expect(again.stop).toBeNull();
  });

  it("draws the master's strip with Stop only while the slave thinks", () => {
    const thinking = slaveStripHtml(
      {
        role: "master",
        color: "#d4a94a",
        iconHtml: "🧪",
        title: "Test runner for the night build",
        state: { kind: "thinking", color: "#c084fc" },
        lastLine: "Ran 40 tests, 2 failed",
        watching: false,
      },
      esc,
    );
    expect(thinking).toContain("--pair-color:#d4a94a");
    expect(thinking).toContain("Test runner for th…");
    expect(thinking).toContain("--slave-think:#c084fc");
    expect(thinking).toContain('data-strip-act="stop"');
    expect(thinking).toContain('data-strip-act="watch"');
    expect(thinking).toContain('data-strip-act="release"');
    expect(thinking).toContain("Ran 40 tests, 2 failed");
    const idle = slaveStripHtml(
      {
        role: "master",
        color: "#d4a94a",
        iconHtml: "🧪",
        title: "Tests",
        state: { kind: "idle" },
        lastLine: "",
        watching: true,
      },
      esc,
    );
    expect(idle).not.toContain('data-strip-act="stop"');
    expect(idle).toContain('aria-pressed="true"');
    expect(idle).not.toContain("slave-last");
  });

  it("draws the slave's own strip and nothing for a chat with no chain", () => {
    const of = slaveStripHtml(
      { role: "slave", color: "#5fb3a0", iconHtml: "🏠", title: "Main" },
      esc,
    );
    expect(of).toContain("slave of");
    expect(of).toContain('data-strip-act="open-master"');
    expect(of).not.toContain('data-strip-act="watch"');
    expect(slaveStripHtml(null, esc)).toBe("");
  });

  it("cuts titles and finds the last reply line", () => {
    expect(cutTitle("Short", 18)).toBe("Short");
    expect(cutTitle("A title of exactly twenty", 18)).toBe("A title of exactly…");
    const rows = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [{ type: "text", text: "## Done\n\nAll **green**:\n`40` tests" }],
      },
      { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] },
      { role: "toolResult", content: "x" },
    ];
    expect(lastReplyLine(rows)).toBe("Done All green: 40 tests");
    expect(lastReplyLine([{ role: "assistant", content: "x".repeat(100) }], 80)).toBe(
      `${"x".repeat(80)}…`,
    );
    expect(lastReplyLine([{ role: "user", content: "hi" }])).toBe("");
  });

  it("keeps the present turn of a trail", () => {
    const e = (t: TrailEntry["t"], text = ""): TrailEntry => ({ t, text });
    const entries = [e("prompt", "one"), e("text"), e("prompt", "two"), e("tool"), e("result")];
    expect(presentTurn(entries).map((x) => x.t)).toEqual(["prompt", "tool", "result"]);
    expect(presentTurn([e("text"), e("tool")])).toHaveLength(2);
  });

  it("takes the master's mark off the slave's task", () => {
    const turn = presentTurn([{ t: "prompt", text: "⟦AGENT:Test runner⟧ Fix the link step." }]);
    expect(turn[0].text).toBe("Fix the link step.");
    expect(presentTurn([{ t: "prompt", text: "Plain task" }])[0].text).toBe("Plain task");
  });
});

describe("chooser", () => {
  const area = { id: "work", name: "Work", icon: "🏭" };
  it("lists the area's open chats, marks the one on screen, then Closed and New chat", () => {
    const html = chooserHtml(
      area,
      [
        { tabId: "t1", titleHtml: "📊 Plan", current: true, review: false, thinking: null },
        { tabId: "t2", titleHtml: "🧾 Offer", current: false, review: true, thinking: "#38bdf8" },
      ],
      3,
      esc,
    );
    expect(html).toContain('aria-current="true">✓ 📊 Plan');
    expect(html).toContain('data-choose-tab="t2"');
    expect(html).toContain("proj-dot--review");
    expect(html).toContain("--proj-think:#38bdf8");
    expect(html).toContain("Closed · 3 ▸");
    expect(html).toContain("data-choose-new");
    expect(chooserHtml(area, [], 0, esc)).toContain('data-choose-closed="1" disabled');
  });

  it("the closed list holds the newest eight and ends with All in Projects", () => {
    const closed = Array.from({ length: 11 }, (_, i) => ({ key: K(`c${i}`), title: `Chat ${i}` }));
    const html = chooserClosedHtml(closed, esc);
    expect(html.match(/data-choose-key=/g)).toHaveLength(8);
    expect(html).toContain("All in Projects…");
  });
});

describe("the folds kept across reloads", () => {
  it("knows the panel's own fold keys and no other", () => {
    for (const key of ["area:work", "area:work:closed", "area-others", "area-system"]) {
      expect(isProjectFoldKey(key)).toBe(true);
    }
    for (const key of [
      "cron",
      "subagent",
      "pinned",
      "area:",
      "area:work:open",
      "area:a:b:closed",
    ]) {
      expect(isProjectFoldKey(key)).toBe(false);
    }
    expect(PROJECT_FOLDS_CHOICE).toBe("projects:folds");
  });

  it("round-trips the chosen folds, sorted, folded and unfolded alike", () => {
    const folds = { "area:work": true, "area-system": false, "area:main:closed": false };
    const raw = serializeProjectFolds(folds, ["main", "work"]);
    expect(raw).toBe('{"area-system":false,"area:main:closed":false,"area:work":true}');
    expect(parseProjectFolds(raw)).toEqual(folds);
    expect(serializeProjectFolds({}, ["main"])).toBe("{}");
  });

  it("ignores unknown keys, values that are not true or false, and broken text", () => {
    expect(
      parseProjectFolds(
        JSON.stringify({ "area:work": true, cron: true, "area:family": "yes", "area-others": 1 }),
      ),
    ).toEqual({ "area:work": true });
    expect(parseProjectFolds("not json")).toEqual({});
    expect(parseProjectFolds("[true]")).toEqual({});
    expect(parseProjectFolds("null")).toEqual({});
  });

  it("drops the keys of an area that is gone when it writes", () => {
    const raw = serializeProjectFolds(
      {
        "area:gone": true,
        "area:gone:closed": false,
        "area:work": true,
        "area-others": true,
        cron: true,
      },
      ["main", "work"],
    );
    expect(JSON.parse(raw)).toEqual({ "area:work": true, "area-others": true });
  });
});

describe("where a dragged row lands", () => {
  const boxes = [
    { tabId: "a", top: 100, bottom: 120 },
    { tabId: "pair", top: 120, bottom: 160 },
    { tabId: "c", top: 160, bottom: 180 },
  ];

  it("goes before the first unit whose middle is below the pointer, after the last on null", () => {
    expect(rowDropBefore(boxes, 90)).toBe("a");
    expect(rowDropBefore(boxes, 109)).toBe("a");
    expect(rowDropBefore(boxes, 111)).toBe("pair");
    // A pair is one unit: its middle, not its first row's, decides.
    expect(rowDropBefore(boxes, 135)).toBe("pair");
    expect(rowDropBefore(boxes, 145)).toBe("c");
    expect(rowDropBefore(boxes, 175)).toBeNull();
    expect(rowDropBefore([], 50)).toBeNull();
  });

  it("puts the chat before the row's tab, or right after the area's last chat in the tab list", () => {
    // The tab list holds every area's chats; work = w1, w2 here, family = f1.
    const all = ["tab-main", "w1", "f1", "w2", "f2"];
    expect(tabDropPlace(all, ["w1", "w2"], "w2")).toEqual({ move: true, beforeId: "w2" });
    expect(tabDropPlace(all, ["w1", "w2"], null)).toEqual({ move: true, beforeId: "f2" });
    expect(tabDropPlace(all, ["f1", "f2"], null)).toEqual({ move: true, beforeId: null });
  });

  it("keeps the chat's place in an area with no other open chat, and reads a gone row as the end", () => {
    expect(tabDropPlace(["tab-main", "w1"], [], null)).toEqual({ move: false });
    expect(tabDropPlace(["tab-main", "w1", "f1"], ["w1"], "gone")).toEqual({
      move: true,
      beforeId: "f1",
    });
  });
});

describe("the area's root chat (§5.8BI)", () => {
  it("lists the root first among the area's open chats and marks its row; the rest keep tab order", () => {
    const chats = [
      { key: K("a"), at: 1 },
      { key: K("r"), at: 2 },
      { key: K("b"), at: 3 },
    ];
    const g = groupProjects(
      input(
        chats,
        [K("a"), K("b"), K("r")],
        { [K("a")]: "work", [K("r")]: "work", [K("b")]: "work" },
        [],
        {
          isRoot: (key) => key === K("r"),
        },
      ),
    );
    const work = g.areas.find((a) => a.areaId === "work")!;
    expect(keysOf(work.open)).toEqual([[K("r")], [K("a")], [K("b")]]);
    expect(work.open[0].rows[0].root).toBe(true);
    expect(work.open[1].rows[0].root).toBeUndefined();
    const parts = pairRowParts(work.open[0].rows[0], esc);
    expect(parts.cls).toBe(" proj-root");
    expect(parts.tagHtml).toBe(MEGA_TAG_HTML);
    expect(parts.tagHtml).toContain(">mega-chat<");
  });

  it("without isRoot the order is as before", () => {
    const chats = [
      { key: K("a"), at: 1 },
      { key: K("r"), at: 2 },
    ];
    const g = groupProjects(input(chats, [K("a"), K("r")], { [K("a")]: "work", [K("r")]: "work" }));
    expect(keysOf(g.areas.find((a) => a.areaId === "work")!.open)).toEqual([[K("a")], [K("r")]]);
  });

  it("puts the root first in the chooser, marked as the mega-chat", () => {
    const area = { id: "work", name: "Work", icon: "🏭" };
    const html = chooserHtml(
      area,
      [
        { tabId: "t1", titleHtml: "📊 Plan", current: false, review: false, thinking: null },
        {
          tabId: "tr",
          titleHtml: "🏭 Work",
          current: true,
          review: false,
          thinking: null,
          root: true,
        },
      ],
      0,
      esc,
    );
    const host = document.createElement("div");
    host.innerHTML = html;
    const items = [...host.querySelectorAll(".chooser-item")];
    expect(items.map((b) => b.textContent)).toEqual(["✓ 🏭 Workmega-chat", "📊 Plan"]);
    expect(items[0].querySelector(".proj-mega-tag")).not.toBeNull();
    expect(items[1].querySelector(".proj-mega-tag")).toBeNull();
  });
});
