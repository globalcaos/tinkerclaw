// Jarvis's body (2026-12-22: the assistant is read and heard, and now also seen). A small 3D figure drawn
// by code on a 2D canvas, the way the Wenlow folk are procedural: a skeleton of joints in 3D, posed by a handful of
// numbers, turned by a yaw, seen by a camera that looks slightly down, and drawn back to front as lit volumes with a
// soft contact shadow. No mesh files, no WebGL, no library. Area uniforms and personal looks share the same rig.
//
// Units: one unit is about one pixel at scale 1; he stands ~70 units tall, feet at y = 0. Local frame: +z is the way
// he faces, +x his left, +y up. Everything above `drawBody` is pure, so tests can pose him without a canvas.

import { DEFAULT_LOOKS, hairColorOf, skinOf, type ButlerLooks } from "./butler-looks.js";
import { coiffure, dressColor, tailoredDress } from "./butler-tailoring.js";
export type V3 = { x: number; y: number; z: number };
const v = (x: number, y: number, z: number): V3 => ({ x, y, z });
const add = (a: V3, b: V3): V3 => v(a.x + b.x, a.y + b.y, a.z + b.z);
const sub = (a: V3, b: V3): V3 => v(a.x - b.x, a.y - b.y, a.z - b.z);
const mul = (a: V3, k: number): V3 => v(a.x * k, a.y * k, a.z * k);
const dot = (a: V3, b: V3) => a.x * b.x + a.y * b.y + a.z * b.z;
const len = (a: V3) => Math.hypot(a.x, a.y, a.z);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return mul(a, 1 / l);
};
const cross = (a: V3, b: V3): V3 =>
  v(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Two-bone reach: the middle joint (elbow, knee) for a root, a target and a pole the joint bends towards. */
export function reach(
  root: V3,
  target: V3,
  l1: number,
  l2: number,
  pole: V3,
): { mid: V3; end: V3 } {
  let d = sub(target, root);
  let dist = len(d);
  const max = l1 + l2 - 0.01;
  if (dist > max) {
    d = mul(norm(d), max);
    dist = max;
  }
  dist = Math.max(dist, Math.abs(l1 - l2) + 0.01);
  const dir = norm(d);
  const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
  let side = sub(pole, mul(dir, dot(pole, dir)));
  if (len(side) < 1e-6) side = cross(dir, v(1, 0, 0));
  const mid = add(add(root, mul(dir, a)), mul(norm(side), h));
  return { mid, end: add(root, d) };
}

/** Everything that poses him. Each field has a resting value, so a caller sets only what it animates. */
export type Pose = {
  /** Radians; 0 faces the viewer, +π/2 faces right on screen. */
  yaw: number;
  /** Walk cycle phase (radians) and how much of a walk it is (0 standing … 1 full stride). */
  walk: number;
  stride: number;
  /** 0..1 breathing cycle value (-1..1 works too). */
  breath: number;
  /** Weight on one leg: -1 left … +1 right. */
  shift: number;
  /** Head turn and nod relative to the body, radians. */
  headYaw: number;
  headPitch: number;
  /** 0 standing … 1 sitting on the floor. */
  sit: number;
  /** 0 awake … 1 asleep (eyes shut, head down). */
  doze: number;
  /** Eye lid 0 open … 1 shut (a blink). */
  blink: number;
  /** Mouth 0 shut … 1 open. */
  mouth: number;
  /** A book in both hands, 0..1. */
  read: number;
  /** Right hand points here (local body frame), or null. */
  point: V3 | null;
  /** Wave the right hand, 0..1 strength; `wavePhase` swings it. */
  wave: number;
  wavePhase: number;
  /** Hands carry something at hip height in front, 0..1. */
  carry: number;
  /** On a ladder: hands and feet follow the rungs. `climb` is the cycle phase, 0 when not on it. */
  onLadder: number;
  climb: number;
  /** Squash for a hop or a landing, 0 neutral. */
  bounce: number;
  /** Lying on the floor, 0 standing … 1 flat (asleep while the architect types). */
  lie: number;
  /** Held up by the architect or falling: arms up and swinging, legs kicking, 0..1; `flailPhase` drives the swing. */
  flail: number;
  flailPhase: number;
  /** Speaking with the hands, 0..1 (2026-12-22): free hands open in front of the chest and beat with `talkBeat`
   *  (the voice's loudness now, 0..1); `talkPhase` keeps the two hands out of step. */
  talk: number;
  talkBeat: number;
  talkPhase: number;
  /** Left hand raised forward at chest height (a lantern hangs from it), 0..1. */
  hold: number;
  /** Hands on a broom handle, low in front, swinging with `sweepPhase`, 0..1. */
  sweep: number;
  sweepPhase: number;
};

export const restPose = (): Pose => ({
  yaw: 0.35,
  walk: 0,
  stride: 0,
  breath: 0,
  shift: 0,
  headYaw: 0,
  headPitch: 0,
  sit: 0,
  doze: 0,
  blink: 0,
  mouth: 0,
  read: 0,
  point: null,
  wave: 0,
  wavePhase: 0,
  carry: 0,
  onLadder: 0,
  climb: 0,
  bounce: 0,
  lie: 0,
  flail: 0,
  flailPhase: 0,
  talk: 0,
  talkBeat: 0,
  talkPhase: 0,
  hold: 0,
  sweep: 0,
  sweepPhase: 0,
});

export type Skeleton = {
  pelvis: V3;
  chest: V3;
  neck: V3;
  head: V3;
  /** Head orientation: forward and up unit vectors, local frame. */
  face: V3;
  up: V3;
  shoulder: [V3, V3];
  elbow: [V3, V3];
  hand: [V3, V3];
  hip: [V3, V3];
  knee: [V3, V3];
  foot: [V3, V3];
};

const SIDES = [1, -1] as const; // 0 = his left (+x), 1 = his right
const THIGH = 17;
const SHIN = 16.5;
const UPPER = 12;
const FORE = 11;

/** The joints for a pose, in his local frame (before yaw). Pure. */
export function skeleton(p: Pose, tailored = false): Skeleton {
  const walkAmt = clamp(p.stride, 0, 1) * (1 - p.sit) * (1 - p.onLadder);
  const bob = walkAmt * 1.1 * Math.abs(Math.cos(p.walk)) - walkAmt * 0.6;
  const sitDrop = p.sit * 27;
  const breathe = Math.sin(p.breath * Math.PI * 2) * 0.45;
  const pelvis = v(p.shift * 1.4 * (1 - p.sit), 34 + bob - sitDrop - p.bounce * 2, -p.sit * 3);
  const slump = p.doze * 0.35 + p.read * 0.08;
  const chest = add(pelvis, v(0, 14 + breathe * 0.6 - p.bounce, 1.2 + slump * 4 - p.sit * 1.5));
  const neck = add(chest, v(0, 6 + breathe * 0.2, 0.4 + slump * 2));
  const yawH = clamp(p.headYaw, -1.1, 1.1);
  const pitchH = clamp(p.headPitch + p.doze * 0.55 + p.read * 0.35, -0.6, 0.8);
  const face = norm(
    v(Math.sin(yawH) * Math.cos(pitchH), -Math.sin(pitchH), Math.cos(yawH) * Math.cos(pitchH)),
  );
  const up = norm(v(-Math.sin(yawH) * Math.sin(pitchH) * 0.2, Math.cos(pitchH), Math.sin(pitchH)));
  const head = add(neck, add(mul(up, 6.2), mul(face, 0.6)));

  const hip: [V3, V3] = [add(pelvis, v(4.6, -1.5, 0)), add(pelvis, v(-4.6, -1.5, 0))];
  const shoulder: [V3, V3] = [add(chest, v(8.6, 3.2, -0.5)), add(chest, v(-8.6, 3.2, -0.5))];
  const knee: [V3, V3] = [v(0, 0, 0), v(0, 0, 0)];
  const foot: [V3, V3] = [v(0, 0, 0), v(0, 0, 0)];
  const elbow: [V3, V3] = [v(0, 0, 0), v(0, 0, 0)];
  const hand: [V3, V3] = [v(0, 0, 0), v(0, 0, 0)];

  SIDES.forEach((s, i) => {
    // Legs: a foot target per state, then the knee by two-bone reach, bending forward.
    const ph = p.walk + (i === 0 ? 0 : Math.PI);
    const standFoot = v(s * (tailored ? 2.85 : 4.4) + p.shift * 0.6, 0, 0.6);
    const walkFoot = v(
      s * (tailored ? 2.35 : 4),
      Math.max(0, Math.cos(ph)) * 3.2,
      Math.sin(ph) * 8.5,
    );
    const sitFoot = v(s * 5.5, 0, 15);
    const rung = 10 + ((p.climb / Math.PI + (i === 0 ? 0 : 1)) % 2) * 6;
    const ladderFoot = v(s * 3.2, pelvis.y - 30 + rung * 0.6, 4);
    let ft = mixV(standFoot, walkFoot, walkAmt);
    ft = mixV(ft, sitFoot, p.sit);
    ft = mixV(ft, ladderFoot, p.onLadder);
    if (p.flail > 0) {
      const k = p.flailPhase * 1.3 + (i === 0 ? 0 : Math.PI);
      const kick = v(
        s * (4.6 + Math.sin(k) * 2.2),
        3 + Math.max(0, Math.sin(k)) * 8,
        Math.cos(k) * 6,
      );
      ft = mixV(ft, kick, clamp(p.flail, 0, 1));
    }
    const kneePole = v(s * 0.15, p.sit * 1.2, 1);
    const leg = reach(hip[i], ft, THIGH, SHIN, kneePole);
    knee[i] = leg.mid;
    foot[i] = leg.end;

    // Arms: a hand target per state, then the elbow, bending back and out.
    const swing = -Math.sin(ph) * 6 * walkAmt;
    let ht = add(shoulder[i], v(s * 2.2, -21.5, swing + 1.2));
    if (p.sit > 0) ht = mixV(ht, add(knee[i], v(s * 1.5, 2, -1)), p.sit);
    if (p.read > 0) ht = mixV(ht, add(chest, v(s * 3.4, -5, 10)), p.read);
    if (p.carry > 0) ht = mixV(ht, add(pelvis, v(s * 6, 4, 8)), p.carry);
    if (p.sweep > 0) {
      const swing = Math.sin(p.sweepPhase) * 4;
      ht = mixV(ht, add(pelvis, v(s * 2.5, 6 + i * 5, 9 + swing)), p.sweep);
    }
    if (p.onLadder > 0) {
      const grip = add(chest, v(s * 6, 6 + ((p.climb / Math.PI + (i === 0 ? 1 : 0)) % 2) * 6, 7));
      ht = mixV(ht, grip, p.onLadder);
    }
    if (p.flail > 0) {
      const k = p.flailPhase * 1.7 + (i === 0 ? 0 : 2.1);
      const up = add(
        shoulder[i],
        v(s * (8 + Math.sin(k) * 3.5), 7 + Math.sin(k * 1.3) * 7, 3 + Math.cos(k) * 4),
      );
      ht = mixV(ht, up, clamp(p.flail, 0, 1));
    }
    if (i === 1 && p.point) {
      const dir = norm(sub(p.point, shoulder[1]));
      ht = add(shoulder[1], mul(dir, UPPER + FORE - 1.5));
    } else if (i === 1 && p.wave > 0) {
      const w = add(shoulder[1], v(-7 + Math.sin(p.wavePhase) * 4, 17, 3));
      ht = mixV(ht, w, p.wave);
    } else if (i === 0 && p.hold > 0) {
      ht = mixV(ht, add(shoulder[0], v(1.5, -5, 11)), p.hold);
    }
    // Speaking: a hand that is free opens in front of the chest and rises on the loud syllables.
    const busy =
      (i === 1 && (p.point || p.wave > 0)) ||
      (i === 0 && p.hold > 0) ||
      p.sweep > 0.5 ||
      p.read > 0.5;
    // Lying down or held up, only the lips speak (calm rule, drag 2026-12-23).
    const free = busy
      ? 0
      : p.talk *
        (1 - p.onLadder) *
        (1 - p.carry) *
        (1 - p.sit * 0.4) *
        (1 - clamp(p.flail, 0, 1)) *
        (1 - clamp(p.lie, 0, 1));
    if (free > 0) {
      const beat = clamp(p.talkBeat, 0, 1);
      const sway = Math.sin(p.talkPhase + i * 2.1);
      const g = add(chest, v(s * (5.5 + beat * 2.5), -9 + beat * 6 + sway * 1.5, 8 + beat * 2));
      ht = mixV(ht, g, free);
    }
    const elbowPole = v(s * 0.6, -0.4, -0.8);
    const arm = reach(shoulder[i], ht, UPPER, FORE, elbowPole);
    elbow[i] = arm.mid;
    hand[i] = arm.end;
  });
  const sk = { pelvis, chest, neck, head, face, up, shoulder, elbow, hand, hip, knee, foot };
  return p.lie > 0 ? laid(sk, clamp(p.lie, 0, 1)) : sk;
}

/** The whole body turned about the feet toward the floor: at 1 he lies flat along +x, centred on his spot, his
 *  back on the floor. Pure. */
function laid(sk: Skeleton, k: number): Skeleton {
  const a = (-k * Math.PI) / 2;
  const c = Math.cos(a);
  const sn = Math.sin(a);
  const turn = (q: V3): V3 => v(q.x * c - q.y * sn, q.x * sn + q.y * c, q.z);
  const place = (q: V3): V3 => add(turn(q), v(-k * 33, k * 9.5, 0));
  const both = (pair: [V3, V3]): [V3, V3] => [place(pair[0]), place(pair[1])];
  return {
    pelvis: place(sk.pelvis),
    chest: place(sk.chest),
    neck: place(sk.neck),
    head: place(sk.head),
    face: norm(turn(sk.face)),
    up: norm(turn(sk.up)),
    shoulder: both(sk.shoulder),
    elbow: both(sk.elbow),
    hand: both(sk.hand),
    hip: both(sk.hip),
    knee: both(sk.knee),
    foot: both(sk.foot),
  };
}
function mixV(a: V3, b: V3, t: number): V3 {
  return t <= 0 ? a : t >= 1 ? b : add(a, mul(sub(b, a), t));
}

// ── camera ──
export const CAMERA_PITCH = 0.2; // he is seen slightly from above, so brims are ellipses and the floor has depth

/** Local point → screen offset from his feet (y down) and depth (bigger = nearer the viewer). */
export function project(p: V3, yaw: number, scale: number): { x: number; y: number; d: number } {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const wx = p.x * c + p.z * s;
  const wz = -p.x * s + p.z * c;
  const cp = Math.cos(CAMERA_PITCH);
  const sp = Math.sin(CAMERA_PITCH);
  return { x: wx * scale, y: -(p.y * cp - wz * sp) * scale, d: wz * cp + p.y * sp };
}
/** World-space z of a local direction after yaw: > 0 means it faces the viewer. */
export function facing(dir: V3, yaw: number): number {
  return -dir.x * Math.sin(yaw) + dir.z * Math.cos(yaw);
}

// ── drawing ──

export type Outfit = {
  id: string;
  label: string;
  jacket: string;
  sleeve?: string;
  shirt: string;
  trousers: string;
  shoes: string;
  /** Drawn on the chest front: tie, vest, stripes, apron, lapels. */
  front: readonly FrontMark[];
  hat: "none" | "hardhat" | "cap" | "straw" | "visor" | "beret";
  hatColor?: string;
  /** Long coat tails or a lab coat hem below the waist. */
  coat?: string;
};
export type FrontMark =
  | { kind: "poly"; color: string; pts: readonly (readonly [number, number])[] }
  | {
      kind: "band";
      color: string;
      v: number;
      h: number;
    };

/** Who he is, whatever he wears. */
export const IDENTITY = {
  skin: "#e9c2a0",
  skinShade: "#c79a78",
  hair: "#56585e",
  glasses: "#2b3440",
  iris: "#20262e",
};

type Prim = { d: number; draw: (ctx: CanvasRenderingContext2D) => void };

/** Like shade, as a #rrggbb hex (shade's input must be hex). */
function shadeHex(hex: string, k: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const f = (c: number) => clamp(Math.round(k < 0 ? c * (1 + k) : c + (255 - c) * k), 0, 255);
  return `#${[(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => f(c).toString(16).padStart(2, "0")).join("")}`;
}

function shade(hex: string, k: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const f = (c: number) => clamp(Math.round(k < 0 ? c * (1 + k) : c + (255 - c) * k), 0, 255);
  return `rgb(${f((n >> 16) & 255)},${f((n >> 8) & 255)},${f(n & 255)})`;
}

/**
 * Draws him with his feet at (fx, fy) on the canvas. `scale` 1 ≈ 70 px tall. Returns his screen box (for the hit area
 * and to clear him next frame).
 */
export function drawBody(
  ctx: CanvasRenderingContext2D,
  pose: Pose,
  outfit: Outfit,
  fx: number,
  fy: number,
  scale: number,
  shadow = true,
  looks: ButlerLooks = DEFAULT_LOOKS,
): { x: number; y: number; w: number; h: number } {
  const woman = looks.gender === "woman";
  const sk = skeleton(pose, woman);
  // Narrow the foot track only. Hand targets, the head and the timing of each act stay fixed.
  const detail = looks.detail;
  const flat = detail < 2;
  const skin = skinOf(looks);
  const skinShade = shadeHex(skin, -0.15);
  const hairColor = hairColorOf(looks);
  const yaw = pose.yaw;
  const P = (p: V3) => {
    const q = project(p, yaw, scale);
    return { x: fx + q.x, y: fy + q.y, d: q.d };
  };
  const prims: Prim[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const grow = (x: number, y: number, r: number) => {
    minX = Math.min(minX, x - r);
    maxX = Math.max(maxX, x + r);
    minY = Math.min(minY, y - r);
    maxY = Math.max(maxY, y + r);
  };
  const capsule = (a: V3, b: V3, r: number, color: string, bias = 0) => {
    const pa = P(a);
    const pb = P(b);
    const R = r * scale;
    grow(pa.x, pa.y, R);
    grow(pb.x, pb.y, R);
    prims.push({
      d: (pa.d + pb.d) / 2 + bias,
      draw: (c) => {
        c.lineCap = "round";
        if (detail === 0) {
          c.strokeStyle = color;
          c.lineWidth = R * 2;
          line(c, pa, pb);
          return;
        }
        c.strokeStyle = shade(color, -0.22);
        c.lineWidth = R * 2;
        line(c, pa, pb);
        if (flat) return;
        c.strokeStyle = color;
        c.lineWidth = R * 1.45;
        line(c, off(pa, -R * 0.2), off(pb, -R * 0.2));
        c.strokeStyle = shade(color, 0.22);
        c.lineWidth = R * 0.5;
        line(c, off(pa, -R * 0.45), off(pb, -R * 0.45));
      },
    });
  };
  const blob = (
    c3: V3,
    rx: number,
    ry: number,
    rz: number,
    color: string,
    bias = 0,
    after?: (c: CanvasRenderingContext2D) => void,
  ) => {
    const pc = P(c3);
    const w = Math.hypot(rx * Math.cos(yaw), rz * Math.sin(yaw)) * scale;
    const h = ry * scale;
    grow(pc.x, pc.y, Math.max(w, h));
    prims.push({
      d: pc.d + bias,
      draw: (c) => {
        if (flat) {
          c.fillStyle = color;
          c.beginPath();
          c.ellipse(pc.x, pc.y, w, h, 0, 0, Math.PI * 2);
          c.fill();
          after?.(c);
          return;
        }
        const g = c.createRadialGradient(
          pc.x - w * 0.35,
          pc.y - h * 0.4,
          Math.min(w, h) * 0.1,
          pc.x,
          pc.y,
          Math.max(w, h) * 1.05,
        );
        g.addColorStop(0, shade(color, 0.28));
        g.addColorStop(0.55, color);
        g.addColorStop(1, shade(color, -0.3));
        c.fillStyle = g;
        c.beginPath();
        c.ellipse(pc.x, pc.y, w, h, 0, 0, Math.PI * 2);
        c.fill();
        after?.(c);
      },
    });
  };

  const sleeve = outfit.sleeve ?? (woman ? dressColor(outfit) : outfit.jacket);
  if (woman) {
    // The hem follows the knees. Draw the lower legs behind it, including in profile.
    const hip = P(sk.pelvis);
    const knees: [ReturnType<typeof P>, ReturnType<typeof P>] = [P(sk.knee[0]), P(sk.knee[1])];
    const neck = P(sk.neck);
    const back = hip.d - 2;
    SIDES.forEach((_, i) => {
      const knee = knees[i],
        foot = P(sk.foot[i]);
      grow(knee.x, knee.y, 7 * scale);
      grow(foot.x, foot.y, 2 * scale);
      const turn = Math.sin(yaw);
      prims.push({
        d: back + (foot.d > hip.d ? 0.25 : 0),
        draw: (c) => {
          c.save();
          c.translate(foot.x, foot.y);
          c.scale(scale, scale);
          // Turn the calf and heel together, including during the transition to sleep.
          const dx = knee.x - foot.x,
            dy = knee.y - foot.y;
          const y = -Math.hypot(dx, dy) / scale;
          const angle = Math.atan2(dx, -dy);
          c.rotate(angle);
          c.fillStyle = skinShade;
          c.beginPath();
          c.moveTo(-2.25, y - 1);
          c.quadraticCurveTo(-2.65, y * 0.65, -1.15, -2);
          c.lineTo(1.15, -2);
          c.quadraticCurveTo(2.65, y * 0.65, 2.25, y - 1);
          c.fill();
          c.rotate(-angle * (1 - pose.lie));
          c.fillStyle = outfit.shoes;
          c.beginPath();
          c.moveTo(-1.45, -3.25);
          c.lineTo(1.45, -3.25);
          c.quadraticCurveTo(2 + turn * 4.4, -1.7, 1.9 + turn * 4, 0.9);
          c.lineTo(-1.9 + turn * 4, 0.9);
          c.quadraticCurveTo(-2 + turn * 1.7, -1.8, -1.45, -3.25);
          c.fill();
          c.fillRect(-turn - 0.55, -3, 1.1, 4);
          c.restore();
        },
      });
    });
    prims.push({
      d: hip.d + 0.8,
      draw: (c) => tailoredDress(c, pose, outfit, detail, scale, hip, neck, skin, knees),
    });
  } else {
    // Legs and shoes.
    SIDES.forEach((s, i) => {
      capsule(sk.hip[i], sk.knee[i], 3.0, outfit.trousers);
      capsule(sk.knee[i], sk.foot[i], 2.6, outfit.trousers);
      const toe = add(sk.foot[i], v(0, 0.6, 3.4));
      capsule(add(sk.foot[i], v(0, 0.8, -0.6)), toe, 2.0, outfit.shoes, 0.5);
    });
    // Coat tails behind the hips.
    if (outfit.coat) {
      const hem = add(sk.pelvis, v(0, -11, -2.6));
      blob(mixV(sk.pelvis, hem, 0.55), 8.4, 9, 4.5, outfit.coat, -1.5);
    }
    // Original suit and area uniform.
    blob(add(sk.pelvis, v(0, 2, 0)), 7.6, 6.2, 5.2, outfit.trousers, -0.2);

    const chestC = add(mixV(sk.pelvis, sk.chest, 0.62), v(0, 1, 0));
    blob(chestC, 9.0, 10.5, 5.8, outfit.jacket, 0, (c) => {
      if (detail === 0 || facing(v(0, 0, 1), yaw) < 0.05) return;
      for (const m of outfit.front) frontMark(c, m, chestC, P, yaw);
    });
  }
  // Neck and head.
  capsule(sk.chest, add(sk.neck, v(0, 1, 0)), woman ? 2 : 2.4, skin, -0.3);
  const headR = woman ? 6.12 : 6.4;
  if (woman && looks.hair !== "bald") {
    const center = P(sk.head);
    const turn = sk.face.x * Math.cos(yaw) + sk.face.z * Math.sin(yaw);
    const front = facing(sk.face, yaw);
    const dark = shade(hairColor, -0.28);
    grow(center.x, center.y, scale * (looks.hair === "bun" ? 9.6 : 8.6));
    for (const crown of [false, true]) {
      prims.push({
        d: crown ? center.d + 0.6 : Math.min(center.d - 0.6, P(sk.pelvis).d - 0.6),
        draw: (c) =>
          coiffure(
            c,
            pose,
            looks,
            center,
            scale,
            turn,
            front,
            hairColor,
            dark,
            crown,
            outfit.hat !== "none" && detail > 0,
          ),
      });
    }
  } else if (!woman) {
    const hairC = add(sk.head, add(mul(sk.face, -1.2), mul(sk.up, 1.3)));
    const hairFront = facing(sk.face, yaw) < -0.1;
    const back = hairFront ? 0.6 : -0.6;
    if (looks.hair !== "bald") blob(hairC, headR + 0.6, headR + 0.45, headR + 0.6, hairColor, back);
    if (looks.hair === "long") {
      // Down the back to the shoulders.
      const fall = add(sk.head, add(mul(sk.face, -3.2), mul(sk.up, -4.6)));
      blob(fall, headR + 0.9, headR + 2.6, headR * 0.7, hairColor, hairFront ? 0.4 : -0.9);
    }
    if (looks.hair === "bun") {
      const bun = add(sk.head, add(mul(sk.face, -4.6), mul(sk.up, 5.4)));
      blob(bun, 3.0, 3.0, 3.0, hairColor, hairFront ? 0.8 : -1.0);
    }
  }
  blob(sk.head, headR * 0.93, headR, headR * 0.93, skin, 0, (c) =>
    face(c, sk, pose, P, yaw, headR, scale, { skinShade, glasses: looks.glasses, detail, woman }),
  );
  if (looks.beard && facing(sk.face, yaw) > -0.25) {
    const chin = add(sk.head, add(mul(sk.face, headR * 0.62), mul(sk.up, -headR * 0.55)));
    if (woman) {
      // Keep the speaking mouth in front of the beard.
      blob(add(chin, mul(sk.up, -1.1)), 4.2, 2.35, 2.4, hairColor, 0.3, (c) => {
        if (pose.mouth > 0.08) {
          const lip = P(add(sk.head, add(mul(sk.face, headR * 0.76), mul(sk.up, -headR * 0.45))));
          c.fillStyle = "#401722";
          c.beginPath();
          c.ellipse(
            lip.x,
            lip.y,
            1.3 * scale,
            (0.35 + pose.mouth * 1.2) * scale,
            0,
            0,
            Math.PI * 2,
          );
          c.fill();
        }
      });
    } else blob(chin, 4.4, 2.9, 2.4, hairColor, 0.3);
  }
  if (detail > 0) hat(outfit, sk, P, scale, prims, headR);
  // Arms last on the side that faces us, first on the far side: the depth sort does it.
  SIDES.forEach((_, i) => {
    capsule(sk.shoulder[i], sk.elbow[i], woman ? 1.95 : 2.5, sleeve, 0.2);
    capsule(
      sk.elbow[i],
      sk.hand[i],
      woman ? 1.48 : 2.2,
      woman && outfit.id === "butler" ? skin : sleeve,
      0.3,
    );
    const hp = sk.hand[i];
    blob(hp, 2.2, 2.2, 2.2, skin, 0.4);
  });
  // A book in both hands while reading.
  if (pose.read > 0.5) {
    const mid = mixV(sk.hand[0], sk.hand[1], 0.5);
    const pm = P(add(mid, v(0, 1.5, 1)));
    prims.push({
      d: pm.d + 2,
      draw: (c) => {
        c.fillStyle = "#7b3b2a";
        c.beginPath();
        c.ellipse(
          pm.x,
          pm.y,
          7 * scale * Math.abs(Math.cos(yaw)) + 2 * scale,
          4.5 * scale,
          0,
          0,
          Math.PI * 2,
        );
        c.fill();
        c.fillStyle = "#f4ecd8";
        c.beginPath();
        c.ellipse(
          pm.x,
          pm.y - 0.6 * scale,
          (6 * Math.abs(Math.cos(yaw)) + 1.4) * scale,
          3.6 * scale,
          0,
          0,
          Math.PI * 2,
        );
        c.fill();
      },
    });
  }

  if (shadow) {
    const sw = 13 * scale * (1 + pose.sit * 0.5);
    ctx.save();
    if (flat) ctx.fillStyle = "rgba(30,22,14,0.22)";
    else {
      const g = ctx.createRadialGradient(fx, fy, 0, fx, fy, sw);
      g.addColorStop(0, "rgba(30,22,14,0.38)");
      g.addColorStop(0.6, "rgba(30,22,14,0.16)");
      g.addColorStop(1, "rgba(30,22,14,0)");
      ctx.fillStyle = g;
    }
    ctx.beginPath();
    ctx.ellipse(fx, fy, sw, sw * 0.28, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    grow(fx, fy, sw);
  }
  prims.sort((a, b) => a.d - b.d);
  for (const p of prims) p.draw(ctx);
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function line(
  c: CanvasRenderingContext2D,
  a: { x: number; y: number },
  b: { x: number; y: number },
) {
  c.beginPath();
  c.moveTo(a.x, a.y);
  c.lineTo(b.x, b.y);
  c.stroke();
}
const off = (p: { x: number; y: number }, k: number) => ({ x: p.x + k, y: p.y + k });

function frontMark(
  c: CanvasRenderingContext2D,
  m: FrontMark,
  chest: V3,
  P: (p: V3) => { x: number; y: number },
  yaw: number,
) {
  // (u, v) on the chest front: u -1..1 across, v -1..1 down to up; z follows the ellipsoid so marks wrap with yaw.
  const at = (u: number, w: number) => {
    const x = u * 8.6;
    const y = w * 10;
    const z = 5.8 * Math.sqrt(Math.max(0.05, 1 - u * u * 0.9 - w * w * 0.6));
    return P(add(chest, v(x, y, z)));
  };
  c.fillStyle = m.color;
  if (m.kind === "band") {
    c.beginPath();
    const n = 8;
    for (let k = 0; k <= n; k++) {
      const p = at(-1 + (2 * k) / n, m.v + m.h / 2);
      if (k === 0) c.moveTo(p.x, p.y);
      else c.lineTo(p.x, p.y);
    }
    for (let k = n; k >= 0; k--) {
      const p = at(-1 + (2 * k) / n, m.v - m.h / 2);
      c.lineTo(p.x, p.y);
    }
    c.closePath();
    c.fill();
    return;
  }
  c.beginPath();
  m.pts.forEach(([u, w], k) => {
    const p = at(u, w);
    if (k === 0) c.moveTo(p.x, p.y);
    else c.lineTo(p.x, p.y);
  });
  c.closePath();
  c.fill();
  void yaw;
}

function face(
  c: CanvasRenderingContext2D,
  sk: Skeleton,
  pose: Pose,
  P: (p: V3) => { x: number; y: number; d: number },
  yaw: number,
  r: number,
  scale: number,
  look: { skinShade: string; glasses: boolean; detail: number; woman?: boolean } = {
    skinShade: IDENTITY.skinShade,
    glasses: true,
    detail: 2,
  },
) {
  const f = sk.face;
  if (facing(f, yaw) < -0.25) return;
  const right = norm(cross(sk.up, f)); // his left
  const onHead = (across: number, upward: number, fwd = 0.93) =>
    P(add(sk.head, add(add(mul(f, r * fwd), mul(right, r * across)), mul(sk.up, r * upward))));
  const shut = Math.max(pose.blink, pose.doze);
  const eyes = look.woman
    ? [onHead(0.39, 0.09, 0.72), onHead(-0.39, 0.09, 0.72)]
    : [onHead(0.36, 0.12), onHead(-0.36, 0.12)];
  const visible = (k: number) =>
    facing(add(mul(f, 0.93), mul(right, k === 0 ? 0.36 : -0.36)), yaw) > 0.05;
  c.lineCap = "round";
  eyes.forEach((e, k) => {
    if (!visible(k)) return;
    if (shut > 0.6) {
      c.strokeStyle = IDENTITY.iris;
      c.lineWidth = 0.7 * scale;
      c.beginPath();
      c.moveTo(e.x - 1.2 * scale, e.y);
      c.quadraticCurveTo(e.x, e.y + 0.8 * scale, e.x + 1.2 * scale, e.y);
      c.stroke();
    } else {
      c.fillStyle = IDENTITY.iris;
      c.beginPath();
      c.ellipse(e.x, e.y, 0.95 * scale, 1.15 * scale * (1 - shut), 0, 0, Math.PI * 2);
      c.fill();
      if (look.detail > 0) {
        c.fillStyle = "rgba(255,255,255,0.85)";
        c.beginPath();
        c.arc(e.x - 0.3 * scale, e.y - 0.4 * scale, 0.3 * scale, 0, Math.PI * 2);
        c.fill();
      }
    }
    // Round glasses (a look choice since 2026-12-22, on by default).
    if (!look.glasses) return;
    c.strokeStyle = IDENTITY.glasses;
    c.lineWidth = 0.55 * scale;
    c.beginPath();
    c.ellipse(e.x, e.y, 2.1 * scale, 1.9 * scale, 0, 0, Math.PI * 2);
    c.stroke();
  });
  if (look.glasses && visible(0) && visible(1)) {
    c.strokeStyle = IDENTITY.glasses;
    c.lineWidth = 0.55 * scale;
    c.beginPath();
    c.moveTo(eyes[0].x + (eyes[1].x > eyes[0].x ? 2.1 : -2.1) * scale, eyes[0].y);
    c.lineTo(eyes[1].x + (eyes[1].x > eyes[0].x ? -2.1 : 2.1) * scale, eyes[1].y);
    c.stroke();
  }
  // Brows and mouth.
  const m = onHead(0, -0.45, look.woman ? 0.76 : 0.9);
  c.strokeStyle = look.woman ? "#90263a" : shade(look.skinShade, -0.25);
  c.lineWidth = 0.6 * scale;
  if (pose.mouth > 0.08) {
    c.fillStyle = "#5a2a26";
    c.beginPath();
    c.ellipse(
      m.x,
      m.y,
      (1.1 + pose.mouth * 0.5) * scale,
      (0.35 + pose.mouth * 1.2) * scale,
      0,
      0,
      Math.PI * 2,
    );
    c.fill();
  } else {
    c.beginPath();
    c.moveTo(m.x - 1.4 * scale, m.y);
    c.quadraticCurveTo(m.x, m.y + 0.7 * scale, m.x + 1.4 * scale, m.y);
    c.stroke();
  }
  if (look.detail === 0) return;
  const nose = onHead(0, -0.12, 1.0);
  c.fillStyle = look.skinShade;
  c.beginPath();
  c.arc(nose.x, nose.y, 0.55 * scale, 0, Math.PI * 2);
  c.fill();
}

function hat(
  o: Outfit,
  sk: Skeleton,
  P: (p: V3) => { x: number; y: number; d: number },
  scale: number,
  prims: Prim[],
  r: number,
) {
  if (o.hat === "none") return;
  const color = o.hatColor ?? "#ffc928";
  const top = add(sk.head, mul(sk.up, r * 0.55));
  const pc = P(top);
  const brim = (rad: number, fwd: number, ry: number, col: string, bias: number) => {
    const bc = P(add(add(sk.head, mul(sk.up, r * 0.42)), mul(sk.face, fwd)));
    prims.push({
      d: bc.d + bias,
      draw: (c) => {
        c.fillStyle = col;
        c.beginPath();
        c.ellipse(bc.x, bc.y, rad * scale, rad * scale * ry, 0, 0, Math.PI * 2);
        c.fill();
      },
    });
  };
  const dome = (rx: number, ry: number, col: string, bias: number) =>
    prims.push({
      d: pc.d + bias,
      draw: (c) => {
        const g = c.createRadialGradient(
          pc.x - rx * scale * 0.4,
          pc.y - ry * scale * 0.5,
          0,
          pc.x,
          pc.y,
          rx * scale * 1.1,
        );
        g.addColorStop(0, shade(col, 0.35));
        g.addColorStop(0.6, col);
        g.addColorStop(1, shade(col, -0.25));
        c.fillStyle = g;
        c.beginPath();
        c.ellipse(pc.x, pc.y, rx * scale, ry * scale, 0, Math.PI, Math.PI * 2);
        c.lineTo(pc.x + rx * scale, pc.y);
        c.fill();
      },
    });
  switch (o.hat) {
    case "hardhat":
      brim(r * 1.15, 0.8, 0.22, shade(color, -0.12), 3);
      dome(r * 1.0, r * 0.85, color, 3.2);
      break;
    case "cap":
      brim(r * 0.75, r * 0.9, 0.25, shade(color, -0.15), 3);
      dome(r * 0.98, r * 0.72, color, 3.2);
      break;
    case "straw":
      brim(r * 1.9, 0, 0.24, shade(color, -0.08), 3);
      dome(r * 0.9, r * 0.75, color, 3.2);
      break;
    case "visor":
      brim(r * 0.8, r * 0.85, 0.22, color, 3.3);
      break;
    case "beret":
      dome(r * 1.05, r * 0.6, color, 3.2);
      break;
  }
}
