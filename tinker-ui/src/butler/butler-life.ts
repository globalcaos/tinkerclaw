// What he does from moment to moment (2026-12-22). Two sources of acts: the prepared script of the open area (played
// once per opening, butler-script.ts) and, between scripts, an idle life chosen at random with weights that follow how
// long the architect has been away: stand and breathe, shift weight, look at the pointer, stroll, read, sit, doze; wake when he
// comes back. Since the owner's orders of 2026-12-22 18:43 and 2026-12-23 07:53 he never climbs or points by himself:
// a prepared thought is said where he stands (tell), and the ladder only comes out when the architect asks to be shown
// something (show). While the architect types he lies down and sleeps (rest) and nothing else runs.
// Durations and places are random, so there is no loop to spot. Every act is a generator the director
// advances by the frame's dt; it changes `look`, which the stage draws. No DOM here: tests drive it with a fake world.
import { project, restPose, skeleton, type Pose, type V3 } from "./butler-body.js";
import { sentence, type Step, type Target } from "./butler-script.js";
import { toolById, type Tool, type ToolState } from "./butler-tools.js";

export type Rect = { left: number; right: number; top: number; bottom: number };
export type World = {
  /** Canvas px: the floor line (window bottom), the free stretch he lives in, his scale. */
  floor: number;
  span: readonly [number, number] | null;
  scale: number;
  /** Canvas px: the window width. A trip the architect asked for ("show me") may leave his stretch for it. */
  width?: number;
  pointer: { x: number; y: number } | null;
  /** Ms since the architect last moved the pointer, typed or scrolled. */
  idleMs: number;
  rectOf: (t: Target) => Rect | null;
  /** The outfit the open area wants, and the area itself (for sentences). */
  outfit: string;
  area: { name: string; icon: string };
  /** the architect is typing, or stopped only a moment ago: he lies down and sleeps, nothing else runs. */
  typing?: boolean;
  /** How loud Jarvis's voice is now, 0..1, or null when he is silent (voice-level.ts). */
  voice?: number | null;
  /** Dusk or night where the architect is: the lantern comes out. */
  dark?: boolean;
  /** Something urgent waits for the architect's click (s9, 2026-12-22): he hops now and then, never while the architect types. */
  urgent?: boolean;
};

export type Look = {
  x: number;
  /** Px above the floor (on the ladder). */
  lift: number;
  pose: Pose;
  outfit: string;
  tool: { id: string; state: ToolState } | null;
  bubble: { text: string; until: number } | null;
  hidden: boolean;
  /** 0..1: the Z of a doze; the puff of a change of clothes. */
  zzz: number;
  puff: number;
  /** The act on now, for tests and the page's data-act. */
  act: string;
  /** Px above the floor of an urgent hop. */
  hop: number;
  /** 0..1: the small red "!" over him while something urgent waits (kept while he sleeps). */
  alert: number;
};

type Act = Generator<void, void, number>;
type Rng = () => number;

/** A small fast seeded random source (mulberry32). */
export function rngOf(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ease = (t: number) => {
  const u = Math.min(1, Math.max(0, t));
  return u * u * (3 - 2 * u);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const SIDE_YAW = 1.2;
const WALK_PX_S = 42;
/** With a script to deliver he hurries. */
const HURRY_PX_S = 95;
/** Between two urgent hop bursts. */
export const ALERT_EVERY_MS = 40_000;
const CLIMB_PX_S = 110;

export type Director = {
  look: Look;
  tick: (dtMs: number, world: World) => Look;
  /** Play a checked script now (replaces the idle act). */
  play: (steps: readonly Step[]) => void;
  /** Pointer over his body: he stops and looks at it. */
  hold: (on: boolean) => void;
  /** A tap on him: he waves and shows his last sentence again. */
  poke: () => void;
  /** Say a sentence where he stands; no walk, no ladder, no pointing. Held while the architect types. */
  tell: (text: string) => void;
  /** the architect asked to be shown something: fetch the ladder and point at it. Held while he types. */
  show: (target: Target, text: string | null) => void;
  /** True while a script is playing. */
  busy: () => boolean;
  /** the architect picked him up (2026-12-23): whatever runs stops, he hangs from the pointer, arms and legs going. */
  grab: () => void;
  /** Where the architect holds him now: canvas px of his feet. */
  drag: (x: number, feetY: number) => void;
  /** Let go (or the pointer was lost): he falls to the floor, lands, gets his balance and walks on. */
  drop: () => void;
  /** Held or still falling. */
  dragging: () => boolean;
  /** The spot he was last taken from, while he still keeps away from it; else null. */
  awayFrom: () => number | null;
  /** Start one idle act now (the proof driver; never while a script plays). */
  perform: (name: "sweep" | "lantern") => boolean;
};

/** After a drag he keeps this far from the spot he was taken from, for this long: he was in the way there. */
export const AWAY_PX = 160;
export const AWAY_MS = 90_000;
const FALL_G = 2600;

/** How far in from each end of a free stretch his centre stands (px): half his width (40 x scale), plus half a 16 px
 *  sample column, because a stretch ends at a column's edge while the control can start at the column's middle
 *  (2026-12-24 review of s19). The stage narrows his stretch by this; a tool comes and goes this far further out. */
export function standIn(scale: number): number {
  return 40 * scale + 8;
}

export function createDirector(rng: Rng, start: { x: number; outfit: string }): Director {
  const look: Look = {
    x: start.x,
    lift: 0,
    pose: restPose(),
    outfit: start.outfit,
    tool: null,
    bubble: null,
    hidden: false,
    zzz: 0,
    puff: 0,
    act: "stand",
    hop: 0,
    alert: 0,
  };
  let w: World | null = null;
  let now = 0;
  let act: Act | null = null;
  let actName = "stand";
  let queue: Step[] = [];
  let scripted = false;
  let held = false;
  let lastSaid: string | null = null;
  let lastAct = "";
  let alertAt = -Infinity;
  /** Until then a pointer resting on him does not freeze him: he answers the click (wave, By the way). */
  let heardUntil = -Infinity;
  let away: { x: number; until: number } | null = null;
  let hand: { x: number; feetY: number } | null = null;
  let asked:
    | { kind: "tell"; text: string }
    | { kind: "show"; target: Target; text: string | null }
    | null = null;
  // Continuous life, independent of the act.
  let blinkIn = 1500 + rng() * 3000;
  let blinkT = 0;
  let talkUntil = 0;
  let lookFree = true;
  let yawTarget = look.pose.yaw;
  const noise = { a: rng() * 10, b: rng() * 10 };

  const W = () => w as World;
  const span = () => W().span ?? [look.x, look.x];
  const inSpan = (x: number, pad = 10) => {
    const [a, b] = span();
    // The span is already narrowed by half his width; a pad wider than what is left would push him back over the left control.
    if (b - a < 2 * pad) return (a + b) / 2;
    return Math.min(b - pad, Math.max(a + pad, x));
  };

  function* wait(ms: number): Act {
    let t = 0;
    while (t < ms) t += yield;
  }
  function* walkTo(x: number, carry = 0, free = false): Act {
    const tx = free ? x : inSpan(x);
    const speed = scripted ? HURRY_PX_S : WALK_PX_S;
    look.pose.carry = carry;
    while (Math.abs(look.x - tx) > 1.5) {
      const dt = yield;
      const dir = tx > look.x ? 1 : -1;
      yawTarget = dir * SIDE_YAW;
      const step = Math.min(Math.abs(tx - look.x), (speed * W().scale * dt) / 1000);
      look.x += dir * step;
      look.pose.stride = Math.min(1, look.pose.stride + dt / 250);
      look.pose.walk += (step / (16 * W().scale)) * Math.PI;
    }
    look.x = tx;
    while (look.pose.stride > 0) {
      const dt = yield;
      look.pose.stride = Math.max(0, look.pose.stride - dt / 200);
    }
  }
  function* tween(ms: number, f: (t: number) => void): Act {
    let t = 0;
    while (t < ms) {
      t += yield;
      f(ease(t / ms));
    }
  }
  function say(text: string, ms: number) {
    look.bubble = { text, until: now + ms };
    talkUntil = now + Math.min(ms, 300 + text.length * 55);
    lastSaid = text;
  }
  /** A local-frame point the right hand aims at, from a screen point (px). */
  function aimAt(sx: number, sy: number): V3 {
    const sc = W().scale;
    const yaw = look.pose.yaw;
    const sh = { x: look.x, y: W().floor - look.lift - 52 * sc };
    const wx = (sx - sh.x) / sc;
    const wy = -(sy - sh.y) / sc;
    return { x: wx * Math.cos(yaw) - 8.6, y: 52 + wy, z: wx * Math.sin(yaw) };
  }

  // ── acts ──
  function* stand(ms: number): Act {
    lookFree = true;
    yawTarget = (rng() - 0.5) * 0.9;
    yield* wait(ms);
  }
  /** A place in his stretch; for a while after a drag, on his own side of the spot he was taken from, clear of it. */
  function strollX(): number {
    const [a, b] = span();
    const free = lerp(a, b, 0.1 + rng() * 0.8);
    if (!away || now >= away.until) return free;
    const keep = AWAY_PX * W().scale;
    const lo = away.x - keep;
    const hi = away.x + keep;
    const roomL = lo - (a + 10);
    const roomR = b - 10 - hi;
    // In the zone: out on his own side when it has room. No room there: he walks on to the far end of his own side,
    // away from the spot, never back across it. Dropped on the spot itself (lifted straight up): out to the other side.
    const inZone = Math.abs(look.x - away.x) < keep;
    const mine = look.x >= away.x;
    let right = mine;
    if (inZone && (mine ? roomR : roomL) <= 0) {
      if (Math.abs(look.x - away.x) >= 4) return mine ? b - 10 : a + 10;
      right = !mine;
    }
    const room = right ? roomR : roomL;
    if (room <= 0) return inZone ? (right ? b - 10 : a + 10) : look.x;
    return right ? hi + rng() * room : lo - rng() * room;
  }
  function* stroll(): Act {
    yield* walkTo(strollX());
    yawTarget = (rng() - 0.5) * 0.8;
  }
  function* read(ms: number): Act {
    lookFree = false;
    yawTarget = (rng() < 0.5 ? -1 : 1) * 0.45;
    yield* tween(500, (t) => (look.pose.read = t));
    yield* wait(ms);
    yield* tween(450, (t) => (look.pose.read = 1 - t));
    lookFree = true;
  }
  function* sit(ms: number, mayDoze: boolean): Act {
    lookFree = true;
    yawTarget = (rng() - 0.5) * 0.6;
    yield* tween(900, (t) => (look.pose.sit = t));
    let t = 0;
    while (t < ms || (mayDoze && W().idleMs > 60_000)) {
      const dt = yield;
      t += dt;
      if (mayDoze && W().idleMs > 240_000 && look.pose.doze < 1 && W().voice == null) {
        lookFree = false;
        look.pose.doze = Math.min(1, look.pose.doze + dt / 1500);
        look.zzz = look.pose.doze;
      }
      if (look.pose.doze > 0.5 && W().idleMs < 2000) break; // he came back
      if (look.pose.doze > 0.2 && W().voice != null) break; // he speaks: he wakes
    }
    if (look.pose.doze > 0) {
      // Wake: lift the head, blink, then stand.
      yield* tween(700, (t) => {
        look.pose.doze = look.pose.doze * (1 - t);
        look.zzz = look.pose.doze;
      });
      look.pose.doze = 0;
      look.zzz = 0;
      lookFree = true;
      yield* wait(500);
    }
    yield* tween(800, (t) => (look.pose.sit = 1 - t));
  }
  function* wave(ms: number): Act {
    lookFree = true;
    yawTarget = 0.2;
    look.pose.wave = 1;
    let t = 0;
    while (t < ms) {
      const dt = yield;
      t += dt;
      look.pose.wavePhase += dt / 90;
    }
    look.pose.wave = 0;
  }
  function* think(ms: number): Act {
    lookFree = false;
    look.pose.headPitch = -0.35;
    look.pose.headYaw = (rng() - 0.5) * 1.2;
    look.bubble = { text: "…", until: now + ms };
    yield* wait(ms);
    look.pose.headPitch = 0;
    lookFree = true;
  }
  function* standUp(): Act {
    const from = { sit: look.pose.sit, read: look.pose.read, doze: look.pose.doze };
    if (from.sit || from.read || from.doze) {
      yield* tween(450, (t) => {
        look.pose.sit = from.sit * (1 - t);
        look.pose.read = from.read * (1 - t);
        look.pose.doze = from.doze * (1 - t);
        look.zzz = look.pose.doze;
      });
    }
  }
  function* change(outfit: string): Act {
    lookFree = false;
    look.pose.stride = 0;
    look.pose.point = null;
    look.pose.wave = 0;
    look.bubble = null;
    yield* standUp();
    const y0 = look.pose.yaw;
    let swapped = false;
    yield* tween(900, (t) => {
      look.pose.yaw = y0 + t * Math.PI * 2;
      look.pose.bounce = Math.sin(t * Math.PI) * 0.8;
      if (!swapped && t >= 0.5) {
        swapped = true;
        look.outfit = outfit;
        look.puff = 1;
      }
    });
    look.pose.yaw = y0;
    yawTarget = 0.3;
    look.pose.bounce = 0;
    lookFree = true;
  }
  // Asked to be shown something (2026-12-23): he stands beside it, his hand towards it, his body clear of it and its
  // label, wherever on the window that is; his own stretch of free floor does not hold him for this one trip.
  const BESIDE_PX = 26;
  function besideX(r: Rect): number {
    const sc = W().scale;
    const right = W().width ?? span()[1];
    const edge = 36 * sc;
    const left = r.left - BESIDE_PX * sc;
    const x = left >= edge ? left : r.right + BESIDE_PX * sc;
    return Math.min(right - edge, Math.max(edge, x));
  }
  function* pointAt(t: Target, text: string | null, fromFloor: boolean): Act {
    const r = W().rectOf(t);
    if (!r) return;
    const cx = (r.left + r.right) / 2;
    const cy = (r.top + r.bottom) / 2;
    if (fromFloor && t.kind === "show") yield* walkTo(besideX(r), 0, true);
    else if (fromFloor) yield* walkTo(cx);
    const dir = cx > look.x ? 1 : -1;
    yawTarget = dir * 0.9;
    lookFree = false;
    yield* wait(350);
    look.pose.point = aimAt(cx, cy);
    look.pose.headPitch = -0.3;
    look.pose.headYaw = 0;
    if (text) say(text, 4200);
    yield* wait(text ? 4200 : 1800);
    look.pose.point = null;
    look.pose.headPitch = 0;
    lookFree = true;
  }
  function* ladder(t: Target, text: string | null): Act {
    // A show request can interrupt sit() before its own rise. Stay put until the feet are under the body.
    if (t.kind === "show") yield* standUp();
    const r0 = W().rectOf(t);
    const tool = toolById("ladder");
    if (!r0 || !tool) return;
    const sc = W().scale;
    const [a, b] = span();
    const asked = t.kind === "show";
    const wantLeft = r0.left - 14 * sc;
    const wantRight = r0.right + 14 * sc;
    const want = wantLeft >= a + 14 ? wantLeft : wantRight;
    // Asked: right beside the thing, wherever it is. A script: far enough from a screen edge that he stays in sight
    // beside it (a phone card fills the width), on his own free floor.
    const base = asked ? besideX(r0) : inSpan(want, 36 * sc);
    const height = W().floor - (r0.top + r0.bottom) / 2;
    // The ladder stands on the nearest free floor, up to about 380 px from the card; he points across from the top.
    if ((!asked && Math.abs(base - want) > 320 * sc) || height < 40 * sc) {
      yield* pointAt(t, text, true);
      return;
    }
    // To the margin that makes the whole trip shortest, pull the ladder in.
    const edgeLeft = Math.abs(look.x - a) + (base - a) <= Math.abs(b - look.x) + (b - base);
    const edge = edgeLeft ? a + 8 : b - 8;
    yield* walkTo(edge);
    const out = edgeLeft ? -1 : 1;
    yawTarget = out * SIDE_YAW;
    const handY = () => W().floor - 20 * sc;
    const carried = tool.carried * sc;
    look.tool = {
      id: tool.id,
      state: {
        x: edge + out * (carried + standIn(sc)),
        y: handY(),
        upright: 0,
        length: carried,
        facing: -out as 1 | -1,
      },
    };
    yield* tween(650, (k) => {
      const s = look.tool!.state;
      s.x = edge + out * (carried + standIn(sc)) * (1 - k) + out * carried * 0.15;
      look.pose.carry = k;
    });
    // Carry it to the spot; it rides in his hands, pointing ahead.
    const carryTo = base - (base > look.x ? 1 : -1) * 8 * sc;
    const follow = () => {
      const s = look.tool!.state;
      const ahead = yawTarget > 0 ? 1 : -1;
      s.facing = ahead as 1 | -1;
      s.x = look.x - ahead * carried * 0.45;
      s.y = handY();
    };
    const walking = walkTo(carryTo, 1, asked);
    for (let dt = 0; !walking.next(dt).done; dt = yield) follow();
    // Stand it up next to the card, growing to reach it.
    const s = look.tool.state;
    const startX = s.x;
    const startY = s.y;
    const full = height + 12 * sc;
    yawTarget = (base > look.x ? 1 : -1) * 0.6;
    yield* tween(900, (k) => {
      s.upright = k;
      s.x = lerp(startX, base, k);
      s.y = lerp(startY, W().floor, k);
      s.length = lerp(carried, full, k);
      look.pose.carry = 1 - k;
    });
    s.upright = 1;
    // Climb.
    yield* walkTo(base, 0, asked);
    const side = (r0.left + r0.right) / 2 > base ? 1 : -1;
    yawTarget = Math.PI - side * 0.35;
    look.pose.onLadder = 1;
    const top = Math.max(0, height - 44 * sc);
    while (look.lift < top) {
      const dt = yield;
      look.lift = Math.min(top, look.lift + (CLIMB_PX_S * sc * dt) / 1000);
      look.pose.climb += dt / 150;
    }
    // At the top: turn to the card, point, speak.
    yawTarget = side * 1.25;
    yield* wait(400);
    // The card may have left the page while he climbed: then he neither points nor speaks about it.
    const r = W().rectOf(t);
    if (r) look.pose.point = aimAt((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    look.pose.headPitch = -0.15;
    if (text && r) say(text, 4400);
    yield* wait(text ? 4400 : 2200);
    look.pose.point = null;
    look.pose.headPitch = 0;
    yawTarget = Math.PI - side * 0.35;
    while (look.lift > 0) {
      const dt = yield;
      look.lift = Math.max(0, look.lift - (CLIMB_PX_S * 1.2 * sc * dt) / 1000);
      look.pose.climb -= dt / 130;
    }
    look.pose.onLadder = 0;
    look.pose.climb = 0;
    // Lay it down, carry it back, push it out.
    yawTarget = edgeLeft ? -SIDE_YAW : SIDE_YAW;
    yield* tween(800, (k) => {
      s.upright = 1 - k;
      s.length = lerp(full, carried, k);
      s.y = lerp(W().floor, handY(), k);
      s.x = lerp(base, look.x - (edgeLeft ? -1 : 1) * carried * 0.45, k);
      look.pose.carry = k;
    });
    const back = walkTo(edge, 1, asked);
    for (let dt = 0; !back.next(dt).done; dt = yield) follow();
    const x0 = look.tool.state.x;
    yield* tween(600, (k) => {
      look.tool!.state.x = x0 + out * (carried * 1.6 + standIn(W().scale)) * k;
      look.pose.carry = 1 - k;
    });
    look.tool = null;
    look.pose.carry = 0;
  }

  // ── the small tools: pulled in from the nearest margin, used, put back there ──
  function* fetchTool(tool: Tool): Generator<void, void, number> {
    const sc = W().scale;
    const [a, b] = span();
    const edgeLeft = look.x - a <= b - look.x;
    const edge = edgeLeft ? a + 8 : b - 8;
    yield* walkTo(edge);
    const out = edgeLeft ? -1 : 1;
    yawTarget = out * SIDE_YAW;
    const carried = tool.carried * sc;
    look.tool = {
      id: tool.id,
      state: {
        x: edge + out * (carried + standIn(sc)),
        y: W().floor - 20 * sc,
        upright: 0,
        length: carried,
        facing: -out as 1 | -1,
        phase: 0,
      },
    };
    yield* tween(650, (k) => {
      look.tool!.state.x = edge + out * (carried + standIn(sc)) * (1 - k) + out * carried * 0.15;
      look.pose.carry = k;
    });
  }
  /** Carried lying at hand height: the broom trails behind him, the lantern swings just ahead. */
  function carryState(s: ToolState, tool: Tool) {
    const ahead = yawTarget > 0 ? 1 : -1;
    const lag = tool.use === "hold" ? -0.6 : 0.45;
    s.facing = ahead as 1 | -1;
    s.upright = 0;
    s.length = tool.carried * W().scale;
    s.x = look.x - ahead * s.length * lag;
    s.y = W().floor - 20 * W().scale;
  }
  function* putBack(): Act {
    const held = look.tool;
    const tool = held ? toolById(held.id) : null;
    if (!held || !tool) return;
    const [a, b] = span();
    const edgeLeft = look.x - a <= b - look.x;
    const edge = edgeLeft ? a + 8 : b - 8;
    const out = edgeLeft ? -1 : 1;
    look.pose.carry = 1;
    const back = walkTo(edge, 1);
    for (let dt = 0; !back.next(dt).done; dt = yield) carryState(held.state, tool);
    yawTarget = out * SIDE_YAW;
    const x0 = held.state.x;
    const carried = tool.carried * W().scale;
    yield* tween(600, (k) => {
      held.state.x = x0 + out * (carried * 1.6 + standIn(W().scale)) * k;
      look.pose.carry = 1 - k;
    });
    look.tool = null;
    look.pose.carry = 0;
  }
  /** Screen point of one hand (0 = his left), from the pose he has now. */
  function handAt(i: 0 | 1): { x: number; y: number } {
    const q = project(skeleton(look.pose).hand[i], look.pose.yaw, W().scale);
    return { x: look.x + q.x, y: W().floor - look.lift + q.y };
  }
  function* sweep(): Act {
    const tool = toolById("broom");
    if (!tool) return;
    yield* fetchTool(tool);
    const s = look.tool!.state;
    const sc = W().scale;
    const [a, b] = span();
    const dir = look.x < (a + b) / 2 ? 1 : -1;
    const to = inSpan(look.x + dir * Math.min(240 * sc, (b - a) * 0.55), 30 * sc);
    lookFree = false;
    // Bristles on the floor ahead of him, the handle up to his hands.
    const place = (k: number) => {
      const hx = look.x + dir * 4 * sc;
      const hy = W().floor - 34 * sc;
      const fx = look.x + dir * (21 + Math.sin(look.pose.sweepPhase) * 5) * sc;
      const fy = W().floor;
      const dx = hx - fx;
      const dy = hy - fy;
      const ang = Math.atan2(dx, -dy);
      s.facing = dx >= 0 ? 1 : -1;
      s.upright = lerp(s.upright, 1 - Math.abs(ang) / (Math.PI / 2), k);
      s.length = lerp(s.length, Math.hypot(dx, dy), k);
      s.x = lerp(s.x, fx, k);
      s.y = lerp(s.y, fy, k);
    };
    yawTarget = dir * SIDE_YAW;
    yield* tween(500, (k) => {
      look.pose.carry = 1 - k;
      look.pose.sweep = k;
      place(k);
    });
    const brush = (dt: number) => {
      look.pose.sweepPhase += dt / 110;
      s.phase = (s.phase ?? 0) + dt / 1000;
      place(1);
    };
    const going = walkTo(to);
    for (let dt = 0; !going.next(dt).done; dt = yield) brush(dt);
    let t = 0;
    while (t < 1400) {
      const dt = yield;
      t += dt;
      brush(dt);
    }
    yield* tween(450, (k) => {
      look.pose.sweep = 1 - k;
      look.pose.carry = k;
    });
    s.phase = 0;
    lookFree = true;
    yield* putBack();
  }
  function* lantern(): Act {
    const tool = toolById("lantern");
    if (!tool) return;
    yield* fetchTool(tool);
    const s = look.tool!.state;
    yield* tween(500, (k) => {
      look.pose.carry = 1 - k;
      look.pose.hold = k;
      const h = handAt(0);
      s.x = lerp(s.x, h.x, k);
      s.y = lerp(s.y, h.y, k);
    });
    const light = (dt: number) => {
      s.phase = (s.phase ?? 0) + dt / 1000;
      const h = handAt(0);
      s.x = h.x;
      s.y = h.y;
    };
    const [a, b] = span();
    for (const f of [0.15 + rng() * 0.3, 0.55 + rng() * 0.3]) {
      const w = walkTo(lerp(a, b, f));
      for (let dt = 0; !w.next(dt).done; dt = yield) light(dt);
      yawTarget = (rng() - 0.5) * 0.8;
      let t = 0;
      const stay = 1500 + rng() * 2000;
      while (t < stay) {
        const dt = yield;
        t += dt;
        light(dt);
      }
    }
    yield* tween(450, (k) => {
      look.pose.hold = 1 - k;
      look.pose.carry = k;
      light(0);
    });
    yield* putBack();
  }

  function scriptAct(step: Step): Act {
    const text = step.say ? sentence(step.say, W().area) : null;
    switch (step.act) {
      case "ladder":
        return ladder(step.target!, text);
      case "point":
      case "say":
        return pointAt(step.target!, text, true);
      case "wave":
        return wave(1600);
      case "read":
        return read(4000);
      case "sit":
        return sit(5000, false);
      case "stroll":
        return stroll();
      case "think":
        return think(2200);
    }
  }

  function idleAct(): { name: string; act: Act } {
    const idle = W().idleMs;
    const weights: [string, number][] =
      idle > 240_000
        ? [
            ["sit", 70],
            ["read", 15],
            ["stand", 15],
          ]
        : idle > 90_000
          ? [
              ["sit", 35],
              ["read", 25],
              ["stand", 20],
              ["stroll", 20],
              ["sweep", 8],
            ]
          : [
              ["stand", 30],
              ["stroll", 30],
              ["read", 14],
              ["sit", 6],
              ["think", 8],
              ["look", 12],
              ["sweep", 7],
            ];
    if (W().dark && idle <= 240_000) weights.push(["lantern", 16]);
    // Keeping away from the spot he was taken from: no broom or lantern trip, they walk to a margin (any side).
    const keeping = away !== null && now < away.until;
    const pool = weights.filter(
      ([n]) => (n !== lastAct || n === "stand") && !(keeping && (n === "sweep" || n === "lantern")),
    );
    const total = pool.reduce((s, [, k]) => s + k, 0);
    let pick = rng() * total;
    let name = pool[0][0];
    for (const [n, k] of pool) {
      pick -= k;
      if (pick <= 0) {
        name = n;
        break;
      }
    }
    const ms = (lo: number, hi: number) => lo + rng() * (hi - lo);
    const act =
      name === "stroll"
        ? stroll()
        : name === "sweep"
          ? sweep()
          : name === "lantern"
            ? lantern()
            : name === "read"
              ? read(ms(6000, 16000))
              : name === "sit"
                ? sit(ms(9000, 28000), idle > 90_000)
                : name === "think"
                  ? think(ms(1800, 3200))
                  : stand(ms(name === "look" ? 2000 : 3000, name === "look" ? 4000 : 9000));
    return { name, act };
  }

  /** In the architect's hand: he follows it, a little behind, arms and legs going faster the faster he is moved. */
  function* heldAct(): Act {
    lookFree = false;
    for (;;) {
      const dt = yield;
      const p = look.pose;
      p.flail = Math.min(1, p.flail + dt / 160);
      if (!hand) continue;
      const floor = W().floor;
      const right = W().width ?? span()[1];
      const tx = Math.min(right - 4, Math.max(4, hand.x));
      const tl = Math.min(floor - 30 * W().scale, Math.max(0, floor - hand.feetY));
      const k = Math.min(1, dt / 45);
      const vx = (tx - look.x) / Math.max(dt, 1);
      look.x += (tx - look.x) * k;
      look.lift += (tl - look.lift) * k;
      p.flailPhase += (dt / 1000) * (7 + Math.min(14, Math.abs(vx) * 30));
      yawTarget = Math.max(-1, Math.min(1, vx * 4)) * 0.9;
    }
  }
  /** Let go: down to the floor under him, a squash on landing, a wobble to get his balance, then on his way. */
  function* fall(): Act {
    lookFree = false;
    const p = look.pose;
    let vy = 0;
    while (look.lift > 0) {
      const dt = yield;
      vy += FALL_G * W().scale * (dt / 1000);
      look.lift = Math.max(0, look.lift - vy * (dt / 1000));
      p.flail = 1;
      p.flailPhase += (dt / 1000) * 16;
    }
    const hard = Math.min(1, vy / (900 * W().scale));
    yield* tween(260, (t) => {
      p.flail = 1 - t;
      p.bounce = Math.sin(t * Math.PI) * (0.6 + hard * 0.8);
    });
    p.flail = 0;
    p.bounce = 0;
    yield* tween(700, (t) => {
      p.shift = Math.sin(t * Math.PI * 3) * (1 - t) * 1.2;
      yawTarget = Math.sin(t * Math.PI * 2) * 0.5;
    });
    lookFree = true;
    yield* wait(300);
    yield* walkTo(strollX());
  }
  /** While the architect types: lie down and sleep; get up only when the page says the typing is over. */
  function* rest(): Act {
    lookFree = false;
    yawTarget = 0.15;
    look.pose.headYaw = 0;
    look.pose.headPitch = 0;
    // Down, asleep while he writes, up again; writing that starts while he gets up lays him down again.
    for (;;) {
      yield* tween(900, (t) => {
        look.pose.lie = Math.max(look.pose.lie, t);
        look.pose.doze = Math.max(look.pose.doze, t);
        look.zzz = look.pose.doze;
      });
      while (W().typing) yield;
      let up = 0;
      while (up < 800 && !W().typing) {
        up += yield;
        const t = Math.min(1, up / 800);
        look.pose.lie = Math.min(look.pose.lie, 1 - t);
        look.pose.doze = Math.min(look.pose.doze, 1 - t);
        look.zzz = look.pose.doze;
      }
      if (!W().typing) break;
    }
    look.pose.lie = 0;
    look.pose.doze = 0;
    look.zzz = 0;
    lookFree = true;
    yield* wait(400);
  }
  /** A sentence said where he stands, with no movement. */
  /** Something urgent (s9): three hops facing the architect, and a short line that asks for a click. */
  function* hop(): Act {
    lookFree = true;
    yawTarget = 0;
    look.pose.sit = 0;
    look.pose.read = 0;
    look.pose.doze = 0;
    look.zzz = 0;
    const sc = W().scale;
    say("Something urgent · click me", 3200);
    for (let i = 0; i < 3; i++) {
      yield* tween(380, (t) => (look.hop = Math.sin(t * Math.PI) * 16 * sc));
      look.hop = 0;
      yield* wait(140);
    }
  }
  function* telling(text: string): Act {
    lookFree = true;
    say(text, 5200);
    yield* wait(5200);
  }
  /** Back onto his free floor, standing up first if he sat, read or dozed. */
  function* stepBack(): Act {
    look.pose.sit = 0;
    look.pose.doze = 0;
    look.pose.read = 0;
    look.zzz = 0;
    lookFree = true;
    const to = inSpan(look.x);
    // Far from it (the page filled the floor he stood on): not a long walk over the controls between; out of sight a
    // moment and back on his free floor with a puff, as when he changes clothes.
    if (Math.abs(to - look.x) > 100 * W().scale) {
      for (let t = 0; t < 250; t += yield) look.hidden = true;
      look.x = to;
      look.puff = 1;
      return;
    }
    yield* walkTo(look.x);
  }
  /** Stop every act at once: tools put away, off the ladder, arms down, no queue. */
  function calmDown() {
    act = null;
    talkUntil = 0;
    queue = [];
    scripted = false;
    look.tool = null;
    look.lift = 0;
    look.hop = 0;
    look.bubble = null;
    const p = look.pose;
    p.point = null;
    p.wave = 0;
    p.carry = 0;
    p.read = 0;
    p.onLadder = 0;
    p.climb = 0;
    p.stride = 0;
    p.sit = 0;
    p.bounce = 0;
    p.hold = 0;
    p.sweep = 0;
  }

  function nextAct() {
    if (look.outfit !== W().outfit) {
      actName = "change";
      act = change(W().outfit);
      return;
    }
    const step = queue.shift();
    if (step) {
      scripted = true;
      actName = step.act;
      act = scriptAct(step);
      return;
    }
    scripted = false;
    if (W().urgent && !W().typing && now - alertAt > ALERT_EVERY_MS) {
      alertAt = now;
      actName = "hop";
      lastAct = "hop";
      act = hop();
      return;
    }
    const i = idleAct();
    actName = i.name;
    lastAct = i.name;
    act = i.act;
  }

  function tick(dtMs: number, world: World): Look {
    w = world;
    const dt = Math.min(dtMs, 100);
    now += dt;
    // No free floor hides him, except in the middle of a show he was asked for, or with the ladder in hand or under
    // him: on a phone, chat text scrolling down to the box took his floor and he vanished halfway (2026-12-23).
    const inHand = (actName === "carried" || actName === "fall") && act !== null;
    if (!world.span && !(actName === "show" && act) && !inHand && !look.tool && look.lift === 0) {
      look.hidden = true;
      return look;
    }
    look.hidden = false;
    if (!act && !look.tool && look.lift === 0) look.x = inSpan(look.x, 8);
    // Continuous life.
    look.pose.breath = (look.pose.breath + dt / 4200) % 1;
    blinkIn -= dt;
    if (blinkIn <= 0) {
      blinkT = 140;
      blinkIn = 2200 + rng() * 4200;
    }
    blinkT = Math.max(0, blinkT - dt);
    look.pose.blink = blinkT > 0 ? 1 : 0;
    const t = now / 1000;
    const still =
      look.pose.stride === 0 &&
      look.pose.sit === 0 &&
      look.pose.onLadder === 0 &&
      look.pose.lie === 0;
    const shift = Math.sin(t * 0.37 + noise.a) * 0.6 + Math.sin(t * 0.13 + noise.b) * 0.4;
    look.pose.shift = still ? shift : look.pose.shift * 0.9;
    // Speaking: the lips follow the voice's loudness (fast to open, a little slower to close) and the free hands
    // beat with it. Silent: the mouth moves only while a bubble is new.
    const voice = world.voice ?? null;
    if (voice !== null) {
      const open = Math.min(1, voice * 1.15);
      look.pose.mouth +=
        (open - look.pose.mouth) * Math.min(1, dt / (open > look.pose.mouth ? 25 : 70));
      look.pose.talkBeat += (voice - look.pose.talkBeat) * Math.min(1, dt / 90);
      look.pose.talk = Math.min(1, look.pose.talk + dt / 300);
      look.pose.talkPhase += dt / 260;
      look.zzz = Math.min(look.zzz, look.pose.doze);
    } else {
      look.pose.talk = Math.max(0, look.pose.talk - dt / 400);
      look.pose.talkBeat *= 0.9;
      look.pose.mouth =
        now < talkUntil ? Math.abs(Math.sin(now / 85)) * 0.7 * (0.6 + 0.4 * Math.sin(now / 37)) : 0;
    }
    look.puff = Math.max(0, look.puff - dt / 700);
    look.alert = world.urgent ? 1 : 0;
    if (look.bubble && now > look.bubble.until) look.bubble = null;
    // The body turns smoothly toward where it means to face.
    const dy = yawTarget - look.pose.yaw;
    look.pose.yaw += dy * Math.min(1, dt / 160);
    // Look at the pointer when the act allows it.
    if ((lookFree || held) && world.pointer && look.pose.doze === 0) {
      const sc = world.scale;
      const hx = look.x;
      const hy = world.floor - look.lift - 62 * sc;
      const wantYaw = Math.max(-1, Math.min(1, (world.pointer.x - hx) / 320)) * 1.1;
      const wantPitch = -Math.max(-0.5, Math.min(0.5, (hy - world.pointer.y) / 500));
      const near = world.idleMs < 8000 || held ? 1 : 0.25;
      look.pose.headYaw +=
        (Math.max(-1.1, Math.min(1.1, wantYaw - look.pose.yaw)) * near - look.pose.headYaw) *
        Math.min(1, dt / 220);
      look.pose.headPitch += (wantPitch * near - look.pose.headPitch) * Math.min(1, dt / 260);
    }
    // the architect types: whatever runs stops where it is, the ladder and tools go, and he lies down. Nothing else starts
    // until the page says the typing is over.
    // In his hand or falling, nothing else runs, typing included; the rest comes after he lands.
    if (
      inHand &&
      act &&
      !(actName === "fall" && world.typing && look.lift === 0 && look.pose.flail === 0)
    ) {
      if (act.next(dt).done) act = null;
      look.act = actName;
      if (act) return look;
    }
    if (world.typing && actName !== "rest") {
      calmDown();
      actName = "rest";
      act = rest();
    }
    if (actName === "rest" && act) {
      // Asleep where the page is no longer free (it changed under him while the architect wrote, s19): out of sight, no
      // movement while he writes; when the writing stops he is put on his free floor unseen and gets up there.
      if (world.span && !inHand && (look.x < world.span[0] - 1 || look.x > world.span[1] + 1)) {
        if (!world.typing) look.x = inSpan(look.x);
        look.hidden = true;
        look.act = actName;
        return look;
      }
      if (act.next(dt).done) act = null;
      look.act = actName;
      if (act) return look;
    }
    // Off his free floor: an act began where the page is not free, or the page changed under him (a send, 2026-12-24,
    // s19: he woke on the message box). He walks back onto it before anything else, unless he is up the ladder, holds
    // a tool, is on a trip he was asked for (show), or is in the architect's hand. A sentence he was saying stays in its bubble.
    if (
      world.span &&
      look.lift === 0 &&
      !look.tool &&
      !inHand &&
      actName !== "show" &&
      actName !== "back" &&
      (look.x < world.span[0] - 1 || look.x > world.span[1] + 1)
    ) {
      act = stepBack();
      actName = "back";
    }
    // Speaking with nobody's pointer near: he turns his face to the viewer.
    if (voice !== null && lookFree && !(world.pointer && world.idleMs < 8000)) {
      const front = Math.max(-1.1, Math.min(1.1, -look.pose.yaw * 0.8));
      look.pose.headYaw += (front - look.pose.headYaw) * Math.min(1, dt / 300);
    }
    if (held && !scripted && now > heardUntil) {
      look.act = "held";
      return look;
    }
    if (!act && asked) {
      const a = asked;
      asked = null;
      act = a.kind === "tell" ? telling(a.text) : ladder(a.target, a.text);
      actName = a.kind;
      scripted = a.kind === "show";
    }
    // A new area: he changes at once, unless he is up the ladder or holding it (he finishes that first).
    if (
      act &&
      actName !== "change" &&
      look.outfit !== world.outfit &&
      look.lift === 0 &&
      !look.tool
    ) {
      act = null;
      lastSaid = null;
      look.bubble = null;
      look.pose.point = null;
      queue = [];
      scripted = false;
    }
    if (!act) nextAct();
    if (actName !== "hop") look.hop = 0;
    if (act && act.next(dt).done) {
      act = null;
      if (!queue.length) scripted = false;
    }
    look.act = actName;
    return look;
  }

  return {
    look,
    tick,
    play(steps) {
      queue = [...steps];
      act = null;
      look.pose = { ...restPose(), yaw: look.pose.yaw, breath: look.pose.breath };
      look.zzz = 0;
      if (look.tool) look.tool = null;
      look.lift = 0;
    },
    hold(on) {
      held = on;
    },
    poke() {
      if (actName === "carried" || actName === "fall") return;
      heardUntil = now + 6000;
      // The idle "…" (think) is not news: a click never leaves it standing.
      if (look.bubble?.text === "…") look.bubble = null;
      if (lastSaid) say(lastSaid, 3500);
      // A broom or lantern trip is not cut short: it puts its tool back first (an abandoned trip kept it in hand).
      if (!scripted && !look.tool) {
        look.pose.headPitch = 0;
        act = wave(1400);
        actName = "wave";
        look.pose.sit = 0;
        look.pose.doze = 0;
        look.zzz = 0;
        look.pose.read = 0;
      }
    },
    tell(text) {
      // A show he asked for and not yet started keeps its place; a sentence never pushes it out.
      if (asked?.kind === "show") return;
      asked = { kind: "tell", text };
      // Awake and free: the words show at once (a broom trip or the pointer on him does not hold them back).
      if (actName !== "rest" && actName !== "carried" && actName !== "fall") {
        say(text, 5200);
        heardUntil = Math.max(heardUntil, now + 6000);
      }
      if (
        actName !== "rest" &&
        actName !== "carried" &&
        actName !== "fall" &&
        !look.tool &&
        look.lift === 0
      )
        act = null;
    },
    show(target, text) {
      asked = { kind: "show", target, text };
      if (actName !== "rest" && actName !== "carried" && actName !== "fall") {
        act = null;
        queue = [];
        look.tool = null;
        look.lift = 0;
        look.pose.onLadder = 0;
        look.pose.climb = 0;
        look.pose.carry = 0;
        look.pose.hold = 0;
        look.pose.sweep = 0;
      }
    },
    busy: () => scripted,
    grab() {
      const from = look.x;
      calmDown();
      away = { x: from, until: now + AWAY_MS };
      hand = null;
      const p = look.pose;
      p.lie = 0;
      p.doze = 0;
      p.headPitch = 0;
      look.zzz = 0;
      lastAct = "";
      actName = "carried";
      act = heldAct();
    },
    drag(x, feetY) {
      if (actName === "carried") hand = { x, feetY };
    },
    drop() {
      if (actName !== "carried") return;
      hand = null;
      actName = "fall";
      act = fall();
    },
    dragging: () => (actName === "carried" || actName === "fall") && act !== null,
    awayFrom: () => (away && now < away.until ? away.x : null),
    perform(name) {
      if (scripted || look.tool || look.lift > 0 || !w) return false;
      act = name === "sweep" ? sweep() : lantern();
      actName = name;
      look.pose.sit = 0;
      look.pose.doze = 0;
      look.pose.read = 0;
      look.zzz = 0;
      return true;
    },
  };
}
