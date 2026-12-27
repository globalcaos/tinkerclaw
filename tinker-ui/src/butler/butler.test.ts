import { describe, expect, it } from "vitest";
import { showWordsOf } from "../choices-block.js";
import { envelopeOf, voiceLevel, voiceStarted, voiceStopped } from "../voice-level.js";
import { drawBody, facing, project, reach, restPose, skeleton } from "./butler-body.js";
import { AWAY_MS, AWAY_PX, createDirector, rngOf, standIn, type World } from "./butler-life.js";
import {
  DEFAULT_LOOKS,
  DETAILS,
  GENDERS,
  HAIRS,
  LOOKS_KEY,
  loadLooks,
  readLooks,
  saveLooks,
} from "./butler-looks.js";
import { AREA_OUTFIT, OUTFITS, outfitFor } from "./butler-outfits.js";
import { checkScript, sentence, targetSelector } from "./butler-script.js";
import {
  BACK_MS,
  QUIET_MS,
  duskNow,
  floorAt,
  foldWords,
  freeSpans,
  keyboardUp,
  matchScore,
  pickSpan,
  pickSpot,
  standingRoom,
  typingNow,
  urgentOf,
  CLICK_THROUGH,
} from "./butler-stage.js";
import { startButlerSwitch } from "./butler-switch.js";
import { TOOLS } from "./butler-tools.js";

const dist = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

describe("body", () => {
  it("two-bone reach keeps bone lengths and lands on a reachable target", () => {
    const r = reach({ x: 0, y: 0, z: 0 }, { x: 0, y: -20, z: 5 }, 12, 11, { x: 0, y: 0, z: 1 });
    expect(dist({ x: 0, y: 0, z: 0 }, r.mid)).toBeCloseTo(12, 5);
    expect(dist(r.mid, r.end)).toBeCloseTo(11, 5);
    expect(dist(r.end, { x: 0, y: -20, z: 5 })).toBeLessThan(1e-6);
  });
  it("a standing pose has feet on the floor and the head on top", () => {
    const s = skeleton(restPose());
    for (const f of s.foot) expect(Math.abs(f.y)).toBeLessThan(0.6);
    expect(s.head.y).toBeGreaterThan(60);
    expect(s.head.y).toBeLessThan(70);
  });
  it("sitting lowers the pelvis; pointing puts the right hand toward the target", () => {
    expect(skeleton({ ...restPose(), sit: 1 }).pelvis.y).toBeLessThan(10);
    const target = { x: -40, y: 90, z: 10 };
    const s = skeleton({ ...restPose(), point: target });
    const toT = {
      x: target.x - s.shoulder[1].x,
      y: target.y - s.shoulder[1].y,
      z: target.z - s.shoulder[1].z,
    };
    const toH = {
      x: s.hand[1].x - s.shoulder[1].x,
      y: s.hand[1].y - s.shoulder[1].y,
      z: s.hand[1].z - s.shoulder[1].z,
    };
    const cos =
      (toT.x * toH.x + toT.y * toH.y + toT.z * toH.z) /
      (Math.hypot(toT.x, toT.y, toT.z) * Math.hypot(toH.x, toH.y, toH.z));
    expect(cos).toBeGreaterThan(0.97);
  });
  it("yaw +π/2 faces right on screen and the face turns away at π", () => {
    const fwd = project({ x: 0, y: 0, z: 10 }, Math.PI / 2, 1);
    expect(fwd.x).toBeGreaterThan(9);
    expect(facing({ x: 0, y: 0, z: 1 }, 0)).toBeCloseTo(1);
    expect(facing({ x: 0, y: 0, z: 1 }, Math.PI)).toBeCloseTo(-1);
  });
});

describe("outfits", () => {
  it("every area maps to a real outfit and an unknown area wears the butler's coat", () => {
    for (const id of Object.values(AREA_OUTFIT)) expect(OUTFITS[id]).toBeDefined();
    expect(outfitFor("nope").id).toBe("butler");
    expect(outfitFor("orbis").hat).toBe("hardhat");
  });
  it("adding a tool is one entry", () => {
    expect(TOOLS.ladder.use).toBe("climb");
  });
});

describe("script", () => {
  const onPage = (t: { id: string }) => t.id !== "gone";
  const good = {
    source: "qwen",
    made: 5,
    steps: [
      { act: "ladder", target: { kind: "card", id: "t-1" }, say: { kind: "finished", n: 2 } },
      { act: "read" },
    ],
  };
  it("keeps a good script", () => {
    expect(checkScript(good, onPage)?.steps).toHaveLength(2);
  });
  it("drops a script with an unknown act, a missing target, an untied sentence or a bad id", () => {
    expect(checkScript({ steps: [{ act: "dance" }] }, onPage)).toBeNull();
    expect(
      checkScript({ steps: [{ act: "ladder", target: { kind: "card", id: "gone" } }] }, onPage),
    ).toBeNull();
    expect(checkScript({ steps: [{ act: "ladder" }] }, onPage)).toBeNull();
    expect(checkScript({ steps: [{ act: "read", say: { kind: "finished" } }] }, onPage)).toBeNull();
    expect(
      checkScript({ steps: [{ act: "point", target: { kind: "card", id: 'x"]' } }] }, onPage),
    ).toBeNull();
    expect(
      checkScript(
        { steps: [{ act: "say", target: { kind: "card", id: "t-1" }, say: { kind: "gossip" } }] },
        onPage,
      ),
    ).toBeNull();
  });
  it("a target that is not drawn becomes the area's tab, which a script itself cannot name", () => {
    const stand = { kind: "area" as const, id: "orbis" };
    const gone = {
      steps: [
        { act: "ladder", target: { kind: "card", id: "gone" }, say: { kind: "finished", n: 12 } },
      ],
    };
    expect(checkScript(gone, onPage, stand)?.steps[0].target).toEqual(stand);
    expect(checkScript(gone, (t) => t.id !== "gone" && t.id !== "orbis", stand)).toBeNull();
    expect(checkScript({ steps: [{ act: "point", target: stand }] }, onPage, stand)).toBeNull();
    expect(targetSelector(stand)).toBe(
      '#tab-bar-scroll [data-area-id="orbis"], #phone-header:not([hidden]) #phone-chat-btn',
    );
  });
  it("the bubble takes the spot that covers the least text, the first on a tie", () => {
    expect(pickSpot([4, 0, 2])).toBe(1);
    expect(pickSpot([3, 1, 1])).toBe(1);
    expect(pickSpot([0, 0])).toBe(0);
  });
  it("sentences name only the area and what changed", () => {
    expect(sentence({ kind: "waiting", n: 2 }, { name: "ORBIS", icon: "🏭" })).toBe(
      "🏭 ORBIS · 2 questions wait for you",
    );
    expect(targetSelector({ kind: "pending", id: "n-1" })).toBe('[data-pending-id="n-1"]');
  });
});

describe("free stretches", () => {
  it("finds the gaps between blocked columns and prefers the one he stands in", () => {
    const blocked = [false, false, false, true, true, false, false, false, false, false];
    const spans = freeSpans(100, blocked, 10);
    expect(spans).toEqual([
      [0, 30],
      [50, 100],
    ]);
    expect(pickSpan(spans, 10, 25)).toEqual([0, 30]);
    expect(pickSpan(spans, 10, 40)).toEqual([50, 100]);
    expect(pickSpan(spans, 10, 80)).toBeNull();
  });
  it("dropped over text while keeping away: the nearest free floor on his own side, not the widest across the spot", () => {
    const spans: [number, number][] = [
      [0, 200],
      [300, 400],
      [1100, 1440],
    ];
    expect(pickSpan(spans, 600, 80)).toEqual([1100, 1440]);
    expect(pickSpan(spans, 600, 80, 1032)).toEqual([300, 400]);
    expect(pickSpan(spans, 600, 80, 500)).toEqual([1100, 1440]);
  });
  it("his centre keeps half his width from each end, so no part of him stands over the control beside it", () => {
    // A free stretch from 1200 to the Send button at 1340, he is 96 px wide: his centre stays in 1248..1292.
    expect(standingRoom([1200, 1340], 48)).toEqual([1248, 1292]);
    expect(standingRoom([1200, 1296], 48)).toEqual([1248, 1248]);
    expect(standingRoom([1200, 1290], 48)).toBeNull();
    expect(standingRoom(null, 48)).toBeNull();
  });
  it("stands in half his width plus half a sample column, so a control starting mid-column stays clear", () => {
    expect(standIn(1.2)).toBe(56); // desktop: 48 px half body + 8
    expect(standIn(0.8)).toBe(40); // phone: 32 + 8
  });
});

function world(over: Partial<World> = {}): World {
  return {
    floor: 800,
    span: [0, 1200],
    scale: 1,
    pointer: null,
    idleMs: 0,
    rectOf: (t) => (t.id === "t-1" ? { left: 900, right: 1100, top: 300, bottom: 380 } : null),
    outfit: "engineer",
    area: { name: "TinkerClaw", icon: "🦞" },
    ...over,
  };
}
function run(d: ReturnType<typeof createDirector>, ms: number, w: World, each?: () => void) {
  for (let t = 0; t < ms; t += 33) {
    d.tick(33, w);
    each?.();
  }
}
/** Tick until the act named ends (or the time runs out); true when it ended. */
function runAct(
  d: ReturnType<typeof createDirector>,
  name: string,
  ms: number,
  w: World,
  each: () => void,
) {
  for (let t = 0; t < ms; t += 33) {
    d.tick(33, w);
    if (d.look.act !== name) return true;
    each();
  }
  return false;
}

describe("director", () => {
  it("far from free floor he does not walk across the controls between: out of sight, then there", () => {
    const d = createDirector(rngOf(10), { x: 1000, outfit: "engineer" });
    run(d, 500, world());
    let seenBetween = false;
    run(d, 3000, world({ span: [0, 400] }), () => {
      if (!d.look.hidden && d.look.x > 500 && d.look.x < 900) seenBetween = true;
    });
    expect(seenBetween).toBe(false);
    expect(d.look.x).toBeLessThanOrEqual(400);
  });
  it("asleep over a spot the page took while the architect writes: out of sight, then up on free floor", () => {
    const d = createDirector(rngOf(9), { x: 600, outfit: "engineer" });
    run(d, 1500, world({ typing: true }));
    const x0 = d.look.x;
    run(d, 1000, world({ typing: true, span: [0, 400] }));
    expect(d.look.hidden).toBe(true);
    expect(d.look.x).toBe(x0); // no movement while he writes
    let seenOff = false;
    run(d, 3000, world({ span: [0, 400] }), () => {
      if (!d.look.hidden && d.look.x > 401) seenOff = true;
    });
    expect(seenOff).toBe(false);
    expect(d.look.hidden).toBe(false);
  });
  it("wakes after typing and walks off a floor that is no longer free (s19: the message box after a send)", () => {
    const d = createDirector(rngOf(7), { x: 600, outfit: "engineer" });
    run(d, 1500, world({ typing: true }));
    // The send changed the page: his spot is now over the box; free floor is 0..400.
    let worst = 0;
    run(d, 8000, world({ span: [0, 400] }), () => {
      worst = d.look.act === "back" || d.look.act === "rest" ? worst : Math.max(worst, d.look.x);
    });
    expect(d.look.x).toBeLessThanOrEqual(400);
    expect(worst).toBeLessThanOrEqual(400);
  });
  it("a sentence begun over a control is said while he steps back onto free floor", () => {
    const d = createDirector(rngOf(8), { x: 600, outfit: "engineer" });
    d.tell("By the way");
    let said = false;
    run(d, 6000, world({ span: [0, 400] }), () => {
      said ||= d.look.bubble?.text === "By the way";
    });
    expect(said).toBe(true);
    expect(d.look.x).toBeLessThanOrEqual(400);
  });
  it("changes clothes when the area wants another outfit", () => {
    const d = createDirector(rngOf(1), { x: 600, outfit: "butler" });
    const w = world();
    d.tick(33, w);
    expect(d.look.act).toBe("change");
    run(d, 1200, w);
    expect(d.look.outfit).toBe("engineer");
  });
  it("changes at once when the area changes in the middle of an idle act", () => {
    const d = createDirector(rngOf(6), { x: 600, outfit: "engineer" });
    run(d, 1000, world());
    d.play([{ act: "read" }]);
    run(d, 1500, world());
    expect(d.look.pose.read).toBeGreaterThan(0.5);
    run(d, 1600, world({ outfit: "site-lead" }));
    expect(d.look.outfit).toBe("site-lead");
  });
  it("plays a ladder script to the end: pulls the ladder in, climbs, points, speaks, puts it back", () => {
    const d = createDirector(rngOf(2), { x: 300, outfit: "engineer" });
    const w = world();
    d.play([{ act: "ladder", target: { kind: "card", id: "t-1" }, say: { kind: "finished" } }]);
    let maxLift = 0;
    let said = "";
    let hadTool = false;
    run(d, 40_000, w, () => {
      maxLift = Math.max(maxLift, d.look.lift);
      if (d.look.tool) hadTool = true;
      if (d.look.bubble) said = d.look.bubble.text;
    });
    expect(hadTool).toBe(true);
    expect(maxLift).toBeGreaterThan(300);
    expect(said).toBe("🦞 TinkerClaw · A worker finished");
    expect(d.look.tool).toBeNull();
    expect(d.look.lift).toBe(0);
    expect(d.busy()).toBe(false);
  });
  it("sets the ladder on free floor 250 px from the card and speaks only at the top", () => {
    const d = createDirector(rngOf(5), { x: 300, outfit: "engineer" });
    const w = world({ span: [0, 650] });
    d.play([
      { act: "ladder", target: { kind: "card", id: "t-1" }, say: { kind: "waiting", n: 2 } },
    ]);
    let maxLift = 0;
    let liftAtWords = -1;
    run(d, 40_000, w, () => {
      maxLift = Math.max(maxLift, d.look.lift);
      if (d.look.bubble && d.look.bubble.text !== "…" && liftAtWords < 0) liftAtWords = d.look.lift;
    });
    expect(maxLift).toBeGreaterThan(300);
    expect(liftAtWords).toBe(maxLift);
  });
  it("stays inside his stretch and hides when there is none", () => {
    const d = createDirector(rngOf(3), { x: 50, outfit: "engineer" });
    const w = world({ span: [400, 700] });
    run(d, 60_000, w, () => {
      expect(d.look.x).toBeGreaterThanOrEqual(400);
      expect(d.look.x).toBeLessThanOrEqual(700);
    });
    d.tick(33, world({ span: null }));
    expect(d.look.hidden).toBe(true);
  });
  it("dozes when the architect is away and wakes when he comes back", () => {
    const d = createDirector(rngOf(4), { x: 600, outfit: "engineer" });
    run(d, 600_000, world({ idleMs: 600_000 }));
    expect(d.look.pose.doze).toBeGreaterThan(0.5);
    run(d, 4000, world({ idleMs: 100 }));
    expect(d.look.pose.doze).toBe(0);
  });
  it("does not repeat a fixed loop: idle acts and their lengths vary", () => {
    const d = createDirector(rngOf(5), { x: 600, outfit: "engineer" });
    const seq: string[] = [];
    let last = "";
    run(d, 300_000, world(), () => {
      if (d.look.act !== last) seq.push((last = d.look.act));
    });
    expect(new Set(seq).size).toBeGreaterThanOrEqual(4);
    const half = Math.floor(seq.length / 2);
    expect(seq.slice(0, half).join()).not.toBe(seq.slice(half, half * 2).join());
  });
});

describe("floorAt", () => {
  it("stands on the window bottom on a desktop, whatever the input row", () => {
    expect(floorAt(1440, 900, 820)).toBe(897);
  });
  it("stands on the top edge of the input row on a phone, never over it", () => {
    expect(floorAt(390, 844, 780)).toBe(777);
  });
  it("falls back to the bottom when the phone row is missing or not near the bottom", () => {
    expect(floorAt(390, 844, null)).toBe(841);
    expect(floorAt(390, 844, 100)).toBe(841);
  });
});

describe("calm (owner 2026-12-23 07:53): no ladder by himself, asleep while he types, hidden on the phone", () => {
  it("never brings out the ladder or climbs in 30 idle minutes, for five seeds", () => {
    for (const seed of [11, 12, 13, 14, 15]) {
      const d = createDirector(rngOf(seed), { x: 600, outfit: "engineer" });
      let ladder = false;
      for (const idleMs of [0, 120_000, 300_000]) {
        run(d, 10 * 60_000, world({ idleMs }), () => {
          if (d.look.tool?.id === "ladder" || d.look.lift > 0 || d.look.pose.onLadder > 0)
            ladder = true;
        });
      }
      expect(ladder).toBe(false);
    }
  });
  it("lies down and sleeps while he types, stays asleep for a whole minute, gets up only after", () => {
    const d = createDirector(rngOf(21), { x: 600, outfit: "engineer" });
    run(d, 1300, world());
    let awake = 0;
    let moved = 0;
    run(d, 1500, world({ typing: true }));
    const x = d.look.x;
    run(d, 60_000, world({ typing: true }), () => {
      if (d.look.act !== "rest" || d.look.pose.lie < 1) awake++;
      if (d.look.x !== x || d.look.pose.stride > 0) moved++;
    });
    expect(awake).toBe(0);
    expect(moved).toBe(0);
    expect(d.look.zzz).toBeGreaterThan(0.9);
    run(d, 2000, world({ typing: false }));
    expect(d.look.pose.lie).toBe(0);
    expect(d.look.act).not.toBe("rest");
  });
  it("writing again while he gets up lays him down again", () => {
    const d = createDirector(rngOf(25), { x: 600, outfit: "engineer" });
    run(d, 1300, world());
    run(d, 3000, world({ typing: true }));
    run(d, 330, world({ typing: false }));
    run(d, 2000, world({ typing: true }));
    expect(d.look.act).toBe("rest");
    expect(d.look.pose.lie).toBe(1);
  });
  it("typing stops a ladder trip at once: the ladder goes and he lies down", () => {
    const d = createDirector(rngOf(22), { x: 300, outfit: "engineer" });
    run(d, 1300, world());
    d.show({ kind: "show", id: "t-1" }, "Here: Tasks");
    run(d, 6000, world());
    run(d, 1200, world({ typing: true }));
    expect(d.look.tool).toBeNull();
    expect(d.look.lift).toBe(0);
    expect(d.look.act).toBe("rest");
  });
  it("stands up before walking when a request to point interrupts a sit", () => {
    const d = createDirector(rngOf(23), { x: 300, outfit: "engineer" });
    const w = world();
    d.play([{ act: "sit" }]);
    run(d, 1600, w);
    expect(d.look.pose.sit).toBe(1);
    const start = d.look.x;
    d.show({ kind: "show", id: "t-1" }, "Here: Tasks");
    run(d, 220, w);
    expect(d.look.x).toBe(start);
    expect(d.look.pose.sit).toBeGreaterThan(0);
    expect(d.look.pose.sit).toBeLessThan(1);
    run(d, 700, w);
    expect(d.look.x).not.toBe(start);
    expect(d.look.pose.sit).toBe(0);
    expect(d.look.pose.stride).toBeGreaterThan(0);
  });
  it("brings the ladder out when asked, and an ask made while he types waits for the pause", () => {
    const d = createDirector(rngOf(23), { x: 300, outfit: "engineer" });
    run(d, 1300, world());
    run(d, 1000, world({ typing: true }));
    d.show({ kind: "show", id: "t-1" }, "Here: Tasks");
    let early = false;
    run(d, 10_000, world({ typing: true }), () => {
      if (d.look.tool || d.look.lift > 0) early = true;
    });
    expect(early).toBe(false);
    let maxLift = 0;
    let said = "";
    run(d, 40_000, world(), () => {
      maxLift = Math.max(maxLift, d.look.lift);
      if (d.look.bubble) said = d.look.bubble.text;
    });
    expect(maxLift).toBeGreaterThan(300);
    expect(said).toBe("Here: Tasks");
    expect(d.look.tool).toBeNull();
  });
  it("a prepared thought is said where he stands, without walking", () => {
    const d = createDirector(rngOf(24), { x: 500, outfit: "engineer" });
    run(d, 1300, world());
    const x = d.look.x;
    d.tell("TinkerClaw · A worker finished");
    let said = false;
    run(d, 800, world(), () => {
      if (d.look.bubble?.text === "TinkerClaw · A worker finished") said = true;
    });
    expect(said).toBe(true);
    expect(Math.abs(d.look.x - x)).toBeLessThan(1);
    expect(d.look.tool).toBeNull();
  });
  it("typing: a key, a text change or dictation keeps him asleep QUIET_MS; a draft in the focused box keeps him asleep", () => {
    expect(typingNow(0, false)).toBe(true);
    expect(typingNow(QUIET_MS - 1, false)).toBe(true);
    expect(typingNow(QUIET_MS + 1, false)).toBe(false);
    expect(typingNow(10 * 60_000, true)).toBe(true);
  });
  it("the phone keyboard counts as up when the window or the visual viewport shrinks by more than 120 px", () => {
    expect(keyboardUp(800, 800, 800)).toBe(false);
    expect(keyboardUp(500, 800, 500)).toBe(true); // the window shrank (app WebView)
    expect(keyboardUp(800, 800, 480)).toBe(true); // only the visual viewport shrank (browser)
    expect(keyboardUp(760, 800, 760)).toBe(false); // a small bar, not a keyboard
    expect(BACK_MS).toBeGreaterThanOrEqual(1000);
  });
  it("a ```show block names the thing; words match by label, case and accents aside", () => {
    expect(showWordsOf("Here it is.\n\n```show\nTasks board\n```\n")).toBe("Tasks board");
    expect(showWordsOf("no block")).toBeNull();
    expect(matchScore(foldWords("tasks"), [foldWords("Tasks")])).toBe(3);
    expect(matchScore(foldWords("decisió"), [foldWords("Decisió")])).toBe(3);
    expect(matchScore(foldWords("ladder"), [foldWords("Tasks")])).toBe(0);
    // An example inside a longer fence is code, never an ask.
    expect(showWordsOf("````md\n```show\nTasks\n```\n````\n")).toBeNull();
    expect(showWordsOf("~~~\n```show\nTasks\n```\n~~~\n")).toBeNull();
    expect(matchScore(foldWords("pend"), [foldWords("Pending")])).toBe(2);
  });
});

describe("show (2026-12-23): beside the thing he is asked about, not on his own free floor", () => {
  const far = { left: 960, right: 988, top: 60, bottom: 88 };
  const low = { left: 700, right: 760, top: 770, bottom: 790 };
  const rects = (t: { id: string }) => (t.id === "far" ? far : t.id === "low" ? low : null);
  it("stands the ladder 26 px beside a target outside his stretch, hand towards it, body clear of it", () => {
    const d = createDirector(rngOf(31), { x: 1300, outfit: "engineer" });
    const w = world({ span: [1150, 1440], width: 1440, rectOf: rects });
    run(d, 1500, w);
    d.show({ kind: "show", id: "far" }, "Here: New mega-chat");
    let top: { x: number; ladder: number; lift: number; point: unknown } | null = null;
    run(d, 40_000, w, () => {
      if (d.look.bubble?.text === "Here: New mega-chat" && !top)
        top = {
          x: d.look.x,
          ladder: d.look.tool!.state.x,
          lift: d.look.lift,
          point: d.look.pose.point,
        };
    });
    expect(top).not.toBeNull();
    expect(Math.abs(top!.x - (far.left - 26))).toBeLessThan(3);
    expect(Math.abs(top!.ladder - top!.x)).toBeLessThan(3);
    expect(top!.x).toBeLessThan(far.left);
    expect(top!.lift).toBeGreaterThan(600);
    expect(top!.point).not.toBeNull();
    expect(d.look.tool).toBeNull();
  });
  it("points at a low target from beside it, not from under it", () => {
    const d = createDirector(rngOf(32), { x: 1300, outfit: "engineer" });
    const w = world({ span: [1150, 1440], width: 1440, rectOf: rects });
    run(d, 1500, w);
    d.show({ kind: "show", id: "low" }, "Here: Queue");
    let at: number | null = null;
    run(d, 20_000, w, () => {
      if (d.look.pose.point && at === null) at = d.look.x;
    });
    expect(at).not.toBeNull();
    expect(Math.abs(at! - (low.left - 26))).toBeLessThan(3);
    expect(d.look.tool).toBeNull();
  });
  it("stays in sight when his floor is taken in the middle of a show (phone), hidden again after", () => {
    const d = createDirector(rngOf(34), { x: 217, outfit: "engineer" });
    const phoneFar = { left: 37, right: 125, top: 48, bottom: 88 };
    const w = world({
      span: [0, 320],
      width: 412,
      rectOf: (t) => (t.id === "far" ? phoneFar : null),
    });
    run(d, 1500, w);
    d.show({ kind: "show", id: "far" }, "Here: New mega-chat");
    let t = 0;
    let hiddenDuring = 0;
    let pointed = false;
    run(d, 40_000, w, () => {
      t += 33;
      if (t > 1000) w.span = null;
      if ((!pointed || d.look.tool || d.look.lift > 0) && d.look.hidden) hiddenDuring++;
      if (d.look.bubble?.text === "Here: New mega-chat") pointed = true;
    });
    expect(pointed).toBe(true);
    expect(hiddenDuring).toBe(0);
    run(d, 30_000, w);
    expect(d.look.hidden).toBe(true);
  });
  it("a script's ladder still keeps to his own stretch", () => {
    const d = createDirector(rngOf(33), { x: 1300, outfit: "engineer" });
    const w = world({ span: [1150, 1440], width: 1440, rectOf: rects });
    d.play([{ act: "ladder", target: { kind: "card", id: "far" } }]);
    run(d, 40_000, w, () => {
      expect(d.look.x).toBeGreaterThanOrEqual(1150);
    });
  });
});

describe("drag and drop (2026-12-23): the architect picks him up when he is in the way", () => {
  const start = (x = 600) => {
    const d = createDirector(rngOf(41), { x, outfit: "engineer" });
    const w = world({ width: 1440 });
    run(d, 1500, w);
    return { d, w };
  };
  it("hangs from the hand with arms and legs going, follows it, falls to the floor, lands and walks on", () => {
    const { d, w } = start();
    d.grab();
    expect(d.dragging()).toBe(true);
    let flailHeld = 0;
    for (let i = 0; i < 40; i++) {
      d.drag(300 + i * 5, 400);
      d.tick(33, w);
      flailHeld = Math.max(flailHeld, d.look.pose.flail);
    }
    expect(flailHeld).toBeGreaterThan(0.9);
    expect(Math.abs(d.look.x - 495)).toBeLessThan(20);
    expect(Math.abs(d.look.lift - 400)).toBeLessThan(20);
    expect(d.look.act).toBe("carried");
    d.drop();
    let fellFlailing = true;
    let landedAt = -1;
    let t = 0;
    run(d, 3000, w, () => {
      t += 33;
      if (d.look.lift > 0 && d.look.pose.flail < 0.9) fellFlailing = false;
      if (landedAt < 0 && d.look.lift === 0) landedAt = t;
    });
    expect(fellFlailing).toBe(true);
    expect(landedAt).toBeGreaterThan(0);
    expect(landedAt).toBeLessThan(1200);
    expect(d.look.pose.flail).toBe(0);
    let walked = false;
    run(d, 8000, w, () => {
      if (d.look.pose.stride > 0) walked = true;
    });
    expect(walked).toBe(true);
    expect(d.dragging()).toBe(false);
  });
  it("can be picked up asleep, mid-act or on the ladder; the ladder goes and he is awake in the hand", () => {
    const { d, w } = start(1300);
    d.show({ kind: "show", id: "t-1" }, "Here: Tasks");
    run(d, 2500, w);
    d.grab();
    d.drag(700, 500);
    run(d, 500, w);
    expect(d.look.tool).toBeNull();
    expect(d.look.pose.onLadder).toBe(0);
    expect(d.look.act).toBe("carried");
    const typing = world({ width: 1440, typing: true });
    const s = start();
    run(s.d, 3000, typing);
    expect(s.d.look.pose.lie).toBeGreaterThan(0.9);
    s.d.grab();
    s.d.drag(500, 500);
    run(s.d, 600, typing);
    expect(s.d.look.act).toBe("carried");
    expect(s.d.look.pose.lie).toBe(0);
    expect(s.d.look.zzz).toBe(0);
  });
  it("lands on the floor even when let go below it or outside the window, never stuck in the air", () => {
    const { d, w } = start();
    d.grab();
    d.drag(5000, 5000);
    run(d, 300, w);
    expect(d.look.lift).toBe(0);
    expect(d.look.x).toBeLessThanOrEqual(1440);
    d.drop();
    run(d, 2000, w);
    expect(d.look.lift).toBe(0);
    const s = start();
    s.d.grab();
    s.d.drag(200, -3000);
    run(s.d, 400, s.w);
    expect(s.d.look.lift).toBeGreaterThan(600);
    s.d.drop();
    run(s.d, 2500, s.w);
    expect(s.d.look.lift).toBe(0);
  });
  it("keeps away from the spot he was taken from, on his own side, for the whole keep-away time", () => {
    const { d, w } = start(600);
    const from = d.look.x;
    d.grab();
    d.drag(from + 5, 700);
    run(d, 200, w);
    d.drop();
    let t = 0;
    while (d.dragging() && t < 20_000) {
      d.tick(33, w);
      t += 33;
    }
    expect(d.dragging()).toBe(false);
    expect(Math.abs(d.look.x - from)).toBeGreaterThanOrEqual(AWAY_PX - 12);
    let closest = Infinity;
    let moved = 0;
    let last = d.look.x;
    run(d, AWAY_MS - t - 2000, w, () => {
      closest = Math.min(closest, Math.abs(d.look.x - from));
      moved += Math.abs(d.look.x - last);
      last = d.look.x;
    });
    expect(closest).toBeGreaterThanOrEqual(AWAY_PX - 12);
    expect(moved).toBeGreaterThan(50);
  });
  it("dropped beside the spot where his side has no room: he walks on away from it, never back across", () => {
    const d = createDirector(rngOf(43), { x: 120, outfit: "engineer" });
    const w = world({ width: 412, span: [0, 400] });
    d.grab();
    d.drag(60, 700);
    run(d, 300, w);
    d.drop();
    let crossed = false;
    let walked = false;
    run(d, 20_000, w, () => {
      if (d.look.x > 120) crossed = true;
      if (d.look.pose.stride > 0 && d.look.lift === 0) walked = true;
    });
    expect(crossed).toBe(false);
    expect(walked).toBe(true);
    expect(d.look.x).toBeLessThan(60);
  });
  it("lifted almost straight up on a phone (24 px aside): he still stays on his own side", () => {
    const d = createDirector(rngOf(43), { x: 84, outfit: "engineer" });
    const w = world({ width: 412, span: [0, 400] });
    d.grab();
    d.drag(60, 450);
    run(d, 300, w);
    d.drop();
    let crossed = false;
    run(d, 20_000, w, () => {
      if (d.look.x > 84) crossed = true;
    });
    expect(crossed).toBe(false);
  });
  it("typing does not drop him from the hand; once landed, typing lays him down", () => {
    const { d } = start();
    const typing = world({ width: 1440, typing: true });
    d.grab();
    d.drag(400, 300);
    run(d, 800, typing);
    expect(d.look.act).toBe("carried");
    d.drop();
    run(d, 4000, typing);
    expect(d.look.act).toBe("rest");
  });
  it("a click while he is in the hand does nothing; a flailing pose lifts both hands above the shoulders", () => {
    const { d, w } = start();
    d.grab();
    d.poke();
    run(d, 200, w);
    expect(d.look.act).toBe("carried");
    expect(d.look.pose.wave).toBe(0);
    const rest = skeleton(restPose());
    const fl = skeleton({ ...restPose(), flail: 1, flailPhase: 0.4 });
    for (const i of [0, 1]) expect(fl.hand[i].y).toBeGreaterThan(rest.hand[i].y + 10);
  });
});

describe("voice: lips and hands", () => {
  it("the loudness curve is 0 in silence and about 1 in the loud parts", () => {
    const rate = 1000;
    const x = new Float32Array(rate);
    for (let i = 500; i < 1000; i++) x[i] = Math.sin(i / 3) * 0.5;
    const env = envelopeOf(x, rate, 0.05);
    expect(env.length).toBe(20);
    expect(env[2]).toBe(0);
    expect(env[15]).toBeGreaterThan(0.9);
  });
  it("voiceLevel follows the line that plays, null after it stops", () => {
    let t = 0;
    const h = voiceStarted(() => t, Float32Array.from([0, 1, 0.5]));
    t = 0.04;
    expect(voiceLevel()).toBe(1);
    t = 0.07;
    expect(voiceLevel()).toBe(0.5);
    voiceStopped({}); // another line's handle does not stop this one
    expect(voiceLevel()).not.toBeNull();
    voiceStopped(h);
    expect(voiceLevel()).toBeNull();
  });
  it("talking moves the free hands up in front of the chest, more on a loud beat", () => {
    const rest = skeleton(restPose());
    const quiet = skeleton({ ...restPose(), talk: 1, talkBeat: 0 });
    const loud = skeleton({ ...restPose(), talk: 1, talkBeat: 1 });
    expect(quiet.hand[0].y).toBeGreaterThan(rest.hand[0].y + 6);
    expect(loud.hand[0].y).toBeGreaterThan(quiet.hand[0].y + 3);
    // A pointing hand keeps pointing.
    const target = { x: -40, y: 90, z: 10 };
    const p = skeleton({ ...restPose(), point: target });
    const pt = skeleton({ ...restPose(), point: target, talk: 1, talkBeat: 1 });
    expect(dist(p.hand[1], pt.hand[1])).toBeLessThan(1e-6);
  });
  it("with a voice the mouth opens on loud parts and shuts in pauses; the hands join in", () => {
    const d = createDirector(rngOf(3), { x: 600, outfit: "engineer" });
    run(d, 200, world());
    run(d, 400, world({ voice: 1 }));
    expect(d.look.pose.mouth).toBeGreaterThan(0.8);
    expect(d.look.pose.talk).toBeGreaterThan(0.9);
    run(d, 300, world({ voice: 0 }));
    expect(d.look.pose.mouth).toBeLessThan(0.1);
    run(d, 600, world({ voice: null }));
    expect(d.look.pose.talk).toBe(0);
  });
});

describe("broom and lantern", () => {
  it("both are tools; the lantern is drawn in front of him", () => {
    expect(TOOLS.broom.use).toBe("sweep");
    expect(TOOLS.lantern.use).toBe("hold");
    expect(TOOLS.lantern.front).toBe(true);
  });
  it("sweep: fetches the broom from a margin, sweeps along the floor, puts it back", () => {
    const d = createDirector(rngOf(4), { x: 600, outfit: "engineer" });
    run(d, 1300, world());
    expect(d.perform("sweep")).toBe(true);
    let swept = false;
    let x0 = 0;
    let x1 = 0;
    const ended = runAct(d, "sweep", 90_000, world(), () => {
      // After the 500 ms tween (k = 1): during it the bristles are still sliding down onto the floor.
      if (d.look.act === "sweep" && d.look.pose.sweep >= 1 - 1e-9 && d.look.tool) {
        if (!swept) x0 = d.look.x;
        swept = true;
        x1 = d.look.x;
        expect(Math.abs(d.look.tool.state.y - 800)).toBeLessThan(1e-6); // bristles on the floor
      }
    });
    expect(ended).toBe(true);
    expect(swept).toBe(true);
    expect(Math.abs(x1 - x0)).toBeGreaterThan(100);
    expect(d.look.tool).toBeNull();
  });
  it("lantern: hangs from his left hand while he walks, then goes back", () => {
    const d = createDirector(rngOf(5), { x: 600, outfit: "engineer" });
    run(d, 1300, world({ dark: true }));
    expect(d.perform("lantern")).toBe(true);
    let lit = 0;
    const ended = runAct(d, "lantern", 120_000, world({ dark: true }), () => {
      if (d.look.act === "lantern" && d.look.pose.hold > 0.99 && d.look.tool?.id === "lantern") {
        lit++;
        expect(d.look.tool.state.y).toBeLessThan(800 - 30); // up at hand height
      }
    });
    expect(ended).toBe(true);
    expect(lit).toBeGreaterThan(30);
    expect(d.look.tool).toBeNull();
  });
  it("dusk is 19:00 to 07:00", () => {
    expect(duskNow(new Date(2026, 11, 22, 18, 59))).toBe(false);
    expect(duskNow(new Date(2026, 11, 22, 19, 0))).toBe(true);
    expect(duskNow(new Date(2026, 11, 22, 6, 59))).toBe(true);
    expect(duskNow(new Date(2026, 11, 22, 12, 0))).toBe(false);
  });
});

describe("urgent jump and click (s9, s10)", () => {
  it("hops for something urgent, now and then; while the architect types only the red ! stays", () => {
    const d = createDirector(rngOf(16), { x: 600, outfit: "engineer" });
    let hops = 0;
    let wasHop = false;
    let said = "";
    let high = 0;
    run(d, 100_000, world({ urgent: true }), () => {
      const h = d.look.act === "hop";
      if (h && !wasHop) hops++;
      wasHop = h;
      high = Math.max(high, d.look.hop);
      if (d.look.bubble) said = d.look.bubble.text;
      expect(d.look.alert).toBe(1);
    });
    expect(hops).toBeGreaterThanOrEqual(2);
    expect(hops).toBeLessThanOrEqual(3);
    expect(high).toBeGreaterThan(10);
    expect(said).toBe("Something urgent · click me");
    run(d, 1500, world({ urgent: true, typing: true }));
    run(d, 100_000, world({ urgent: true, typing: true }), () => {
      expect(d.look.act).toBe("rest");
      expect(d.look.hop).toBe(0);
      expect(d.look.alert).toBe(1);
    });
    run(d, 3000, world({ urgent: false }));
    expect(d.look.alert).toBe(0);
  });
  it("urgentOf: only a decision closing within two hours, not yet closed, not acknowledged", () => {
    const now = Date.parse("2026-12-22T18:00:00Z");
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
    const items = [
      { id: "a", title: "A", before: at(5) },
      { id: "b", title: "B", before: at(1.5) },
      { id: "c", title: "C", before: at(0.5) },
      { id: "d", title: "D", before: at(-0.2) },
      { id: "e", title: "E", before: null },
    ];
    expect(urgentOf(items, now, () => false)?.id).toBe("c");
    expect(urgentOf(items, now, (k) => k.startsWith("c|"))?.id).toBe("b");
    expect(urgentOf(items, now, () => true)).toBeNull();
    expect(urgentOf([items[0], items[3], items[4]], now, () => false)).toBeNull();
  });
  it("a click on him while he thinks clears the idle … and he waves", () => {
    let seen = false;
    for (const seed of [31, 32, 33, 34, 35, 36]) {
      const d = createDirector(rngOf(seed), { x: 600, outfit: "engineer" });
      run(d, 1300, world());
      let t = 0;
      while (t < 20 * 60_000 && d.look.bubble?.text !== "…") {
        d.tick(50, world({ idleMs: 20_000 }));
        t += 50;
      }
      if (d.look.bubble?.text !== "…") continue;
      seen = true;
      d.poke();
      run(d, 100, world());
      expect(d.look.bubble?.text ?? null).not.toBe("…");
      expect(d.look.act).toBe("wave");
      break;
    }
    expect(seen).toBe(true);
  });
  it("speaking while lying down moves the lips, not the hands", () => {
    const lying = skeleton({ ...restPose(), lie: 1 });
    const talking = skeleton({ ...restPose(), lie: 1, talk: 1, talkBeat: 1 });
    for (const i of [0, 1]) {
      expect(talking.hand[i].x).toBeCloseTo(lying.hand[i].x, 6);
      expect(talking.hand[i].y).toBeCloseTo(lying.hand[i].y, 6);
    }
  });
});

describe("looks (owner 2026-12-22 20:17)", () => {
  // A canvas stand-in that counts every call: the drawing work of one frame.
  const countingCtx = () => {
    let calls = 0;
    const grad = { addColorStop: () => {} };
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, k) => {
        if (k in t) return t[k as string];
        return () => {
          calls++;
          return String(k).startsWith("create") ? grad : undefined;
        };
      },
      set: (t, k, v) => {
        t[k as string] = v;
        return true;
      },
    });
    return { ctx: ctx as unknown as CanvasRenderingContext2D, count: () => calls };
  };
  const memStore = () => {
    const m = new Map<string, string>();
    return {
      m,
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
  };

  it("a stored look is checked field by field; junk falls back to today's figure", () => {
    expect(readLooks(null)).toEqual(DEFAULT_LOOKS);
    expect(
      readLooks({ gender: "robot", hair: 3, detail: 7, clothes: "<script>", beard: "yes" }),
    ).toEqual(DEFAULT_LOOKS);
    expect(readLooks({ gender: "woman", hair: "bun", detail: 0, beard: true }).hair).toBe("bun");
  });
  it("save keeps only what differs from today's figure; today's look leaves nothing stored", () => {
    const st = memStore();
    saveLooks({ ...DEFAULT_LOOKS, hair: "long", glasses: false }, st);
    expect(JSON.parse(st.m.get(LOOKS_KEY) ?? "{}")).toEqual({ hair: "long", glasses: false });
    expect(loadLooks(st)).toEqual({ ...DEFAULT_LOOKS, hair: "long", glasses: false });
    saveLooks({ ...DEFAULT_LOOKS }, st);
    expect(st.m.has(LOOKS_KEY)).toBe(false);
    st.m.set(LOOKS_KEY, "{broken");
    expect(loadLooks(st)).toEqual(DEFAULT_LOOKS);
  });
  it("every look draws standing, sitting and asleep, with the same standing baseline", () => {
    const outfit = OUTFITS.butler;
    const base = drawBody(countingCtx().ctx, restPose(), outfit, 100, 200, 1, true, DEFAULT_LOOKS);
    for (const gender of GENDERS)
      for (const hair of HAIRS)
        for (const detail of DETAILS)
          for (const pose of [
            restPose(),
            { ...restPose(), sit: 1 },
            { ...restPose(), lie: 1, doze: 1 },
          ]) {
            const looks = { ...DEFAULT_LOOKS, gender, hair, detail, beard: true };
            const box = drawBody(countingCtx().ctx, pose, outfit, 100, 200, 1, true, looks);
            expect(Number.isFinite(box.w + box.h)).toBe(true);
            // His feet stay on the same line; only the top of the head moves with the hair (bun +0.65 px,
            // bald -2.1 px), so his click area and bubble stay where they are.
            if (pose.sit === 0 && pose.lie === 0) {
              expect(box.y + box.h).toBeCloseTo(base.y + base.h, 6);
              expect(Math.abs(box.h - base.h)).toBeLessThan(3);
            }
          }
  });
  it("narrows the foot track without moving a pointing hand or a ladder grip", () => {
    const walk = { ...restPose(), stride: 1, walk: 1.2 };
    expect(skeleton(walk, true).foot[0].x).toBeLessThan(skeleton(walk).foot[0].x);
    for (const pose of [
      walk,
      { ...restPose(), onLadder: 1, climb: 2.6 },
      { ...restPose(), point: { x: -7, y: 56, z: 35 } },
    ]) {
      expect(skeleton(pose, true).hand).toEqual(skeleton(pose).hand);
      if (pose.onLadder) expect(skeleton(pose, true).foot).toEqual(skeleton(pose).foot);
    }
  });
  it("draws every tailored uniform through the stride, the climb, a seated turn and a fall", () => {
    for (const outfit of Object.values(OUTFITS)) {
      for (const pose of [
        { stride: 1, walk: 1.55, yaw: 1.5 },
        { onLadder: 1, climb: 1.2, yaw: 2.8 },
        { sit: 1, yaw: -1.5 },
        { flail: 1, flailPhase: 4 },
      ]) {
        const c = countingCtx();
        const b = drawBody(c.ctx, { ...restPose(), ...pose }, outfit, 100, 200, 0.8, true, {
          ...DEFAULT_LOOKS,
          gender: "woman",
          hair: "long",
          mouth: 1,
        });
        expect([b.x, b.y, b.w, b.h].every(Number.isFinite)).toBe(true);
        expect(b.h).toBeGreaterThan(20);
      }
    }
  });
  it.each(GENDERS)("the simplest %s look is the lightest to draw", (gender) => {
    const n = (detail: 0 | 1 | 2) => {
      const c = countingCtx();
      drawBody(c.ctx, restPose(), OUTFITS.butler, 100, 200, 1, true, {
        ...DEFAULT_LOOKS,
        gender,
        detail,
      });
      return c.count();
    };
    expect(n(0)).toBeLessThan(n(1));
    expect(n(1)).toBeLessThanOrEqual(n(2));
  });
});

describe("looks follow him to every device (butler 2026-12-22 21:51)", () => {
  // One gateway shared by two browsers: it keeps `{ on, looks }` the way /tinker/api/butler does.
  const gateway = (start: { on: boolean; looks?: unknown }) => {
    const state: { on: boolean; looks?: unknown } = { ...start };
    const fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        if (typeof body.on === "boolean") state.on = body.on;
        if (body.looks && typeof body.looks === "object") state.looks = body.looks;
        return new Response(JSON.stringify({ on: state.on }));
      }
      return new Response(JSON.stringify({ on: state.on, looks: state.looks ?? {} }));
    }) as typeof globalThis.fetch;
    return { state, fetch };
  };
  const browser = (fetch: typeof globalThis.fetch) =>
    startButlerSwitch({
      fetch,
      headers: () => ({}),
      area: () => ({ id: "main", label: "Main" }) as never,
      changed: () => {},
    });
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("a look saved in one browser is read by a second one", async () => {
    const gw = gateway({ on: false }); // off, so no stage is drawn in the test
    const computer = browser(gw.fetch);
    computer.start();
    await settle();
    expect(await computer.setLooks({ ...DEFAULT_LOOKS, gender: "woman", glasses: false })).toBe(
      true,
    );
    expect(gw.state.looks).toEqual({ gender: "woman", glasses: false }); // only the changes are kept
    localStorage.removeItem(LOOKS_KEY); // the phone is another browser: it does not share the computer's storage
    const phone = browser(gw.fetch);
    expect(phone.looks()).toEqual(DEFAULT_LOOKS); // before the gateway answers
    phone.start();
    await settle();
    expect(phone.looks()).toEqual({ ...DEFAULT_LOOKS, gender: "woman", glasses: false });
  });

  it("a bad stored look falls back to today's look, and Today's look empties the store", async () => {
    const gw = gateway({ on: false, looks: { gender: "dragon", detail: 9, beard: true } });
    const phone = browser(gw.fetch);
    phone.start();
    await settle();
    expect(phone.looks()).toEqual({ ...DEFAULT_LOOKS, beard: true });
    await phone.setLooks({ ...DEFAULT_LOOKS });
    expect(gw.state.looks).toEqual({}); // nothing differs from today's look
  });

  it("a change made before the gateway answers keeps what another device set", async () => {
    const gw = gateway({ on: false, looks: { hair: "bun", beard: true } });
    const phone = browser(gw.fetch);
    phone.start(); // the answer is still on its way
    const saved = phone.setLooks({ ...phone.looks(), detail: 0 });
    expect(await saved).toBe(true);
    expect(phone.looks()).toEqual({ ...DEFAULT_LOOKS, hair: "bun", beard: true, detail: 0 });
    expect(gw.state.looks).toEqual({ hair: "bun", beard: true, detail: 0 });
  });

  it("two quick changes leave the newest on the gateway, even when the first reply is slow", async () => {
    const gw = gateway({ on: false });
    let posts = 0;
    const slowFirst = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && posts++ === 0) await new Promise((r) => setTimeout(r, 20));
      return gw.fetch(url, init);
    }) as typeof globalThis.fetch;
    const computer = browser(slowFirst);
    computer.start();
    await settle();
    const a = computer.setLooks({ ...DEFAULT_LOOKS, gender: "woman" });
    const b = computer.setLooks({ ...DEFAULT_LOOKS, gender: "woman", hair: "long" });
    expect(await Promise.all([a, b])).toEqual([true, true]);
    expect(gw.state.looks).toEqual({ gender: "woman", hair: "long" });
  });
});

describe("review fixes: a click, a sentence and the keep-away leave tools and shows in order", () => {
  it("a click during a broom trip does not cut it: the broom goes back and his hands come down", () => {
    const d = createDirector(rngOf(4), { x: 600, outfit: "engineer" });
    run(d, 1300, world());
    expect(d.perform("sweep")).toBe(true);
    run(d, 3000, world(), () => undefined);
    let poked = false;
    const ended = runAct(d, "sweep", 90_000, world(), () => {
      if (!poked && d.look.tool) {
        d.poke();
        poked = true;
      }
    });
    expect(poked).toBe(true);
    expect(ended).toBe(true);
    run(d, 2000, world());
    expect(d.look.tool).toBeNull();
    expect(d.look.pose.sweep).toBe(0);
  });
  it("a sentence that comes while a show waits for the typing pause does not push the show out", () => {
    const d = createDirector(rngOf(23), { x: 300, outfit: "engineer" });
    run(d, 1300, world());
    run(d, 1000, world({ typing: true }));
    d.show({ kind: "show", id: "t-1" }, "Here: Tasks");
    d.tell("Nothing waits for you here");
    run(d, 1000, world({ typing: true }));
    let showed = false;
    run(d, 15_000, world(), () => {
      if (d.look.act === "show") showed = true;
    });
    expect(showed).toBe(true);
  });
  it("no broom or lantern trip while he keeps away from the spot he was taken from", () => {
    for (const seed of [51, 52, 53]) {
      const d = createDirector(rngOf(seed), { x: 600, outfit: "engineer" });
      const w = world({ width: 1440, dark: true, idleMs: 120_000 });
      run(d, 1500, w);
      d.grab();
      d.drag(300, 700);
      run(d, 200, w);
      d.drop();
      run(d, 85_000, w, () => {
        expect(d.look.act).not.toBe("sweep");
        expect(d.look.act).not.toBe("lantern");
      });
    }
  });
});

describe("a click on him over a picture or chart is his (s10)", () => {
  it("only real controls take the click; an icon inside a button finds the button", () => {
    document.body.innerHTML =
      '<div id="chart"><svg id="s"></svg><canvas id="c"></canvas><img id="i"></div><button id="b"><svg id="bs"></svg></button><a id="a" href="#">x</a>';
    const take = (id: string) => document.getElementById(id)?.closest(CLICK_THROUGH)?.id ?? null;
    expect(take("s")).toBeNull();
    expect(take("c")).toBeNull();
    expect(take("i")).toBeNull();
    expect(take("chart")).toBeNull();
    expect(take("bs")).toBe("b");
    expect(take("a")).toBe("a");
    document.body.innerHTML = "";
  });
});

describe("a click is answered with the pointer still on him (s10, live 2026-12-23)", () => {
  it("he waves, then says the By the way, though the pointer rests on him", () => {
    const d = createDirector(rngOf(61), { x: 600, outfit: "engineer" });
    run(d, 1300, world());
    d.hold(true);
    run(d, 500, world());
    expect(d.look.act).toBe("held");
    d.poke();
    let waved = false;
    run(d, 600, world(), () => {
      if (d.look.act === "wave") waved = true;
    });
    expect(waved).toBe(true);
    d.tell("A decision waits for you here");
    expect(d.look.bubble?.text).toBe("A decision waits for you here");
    let told = false;
    run(d, 3000, world(), () => {
      if (d.look.act === "tell") told = true;
    });
    expect(told).toBe(true);
    run(d, 12_000, world());
    expect(d.look.act).toBe("held"); // later, the pointer on him holds him again
  });
  it("a sentence during a broom trip shows at once", () => {
    const d = createDirector(rngOf(4), { x: 600, outfit: "engineer" });
    run(d, 1300, world());
    expect(d.perform("sweep")).toBe(true);
    run(d, 4000, world());
    d.tell("Nothing waits for you here");
    expect(d.look.bubble?.text).toBe("Nothing waits for you here");
  });
  it("asleep under typing, a sentence waits and shows no bubble", () => {
    const d = createDirector(rngOf(62), { x: 600, outfit: "engineer" });
    run(d, 1300, world());
    run(d, 1500, world({ typing: true }));
    d.tell("Nothing waits for you here");
    expect(d.look.bubble).toBeNull();
  });
});
