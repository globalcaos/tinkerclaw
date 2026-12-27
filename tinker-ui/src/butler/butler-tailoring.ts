// The same joints drive the stage and the settings preview. Paths below use body units, not screen pixels.
import type { Outfit, Pose } from "./butler-body.js";
import type { ButlerLooks } from "./butler-looks.js";

type Pen = CanvasRenderingContext2D;
type Point = { x: number; y: number };
const gold = "#ffd584";

function jewel(c: Pen, x: number, y: number, r: number) {
  c.fillStyle = gold;
  c.beginPath();
  c.moveTo(x, y - r);
  c.lineTo(x + r, y);
  c.lineTo(x, y + r);
  c.lineTo(x - r, y);
  c.fill();
}

/** One wrap cut, in the colours of the selected job. Keep the safety bands, lab lapels and uniform accents. */
export function dressColor(o: Outfit) {
  return o.id === "butler" ? "#a02349" : o.jacket;
}

export function tailoredDress(
  c: Pen,
  p: Pose,
  o: Outfit,
  detail: number,
  scale: number,
  hip: Point,
  neck: Point,
  skin: string,
  knees: [Point, Point],
) {
  const dx = hip.x - neck.x,
    dy = hip.y - neck.y;
  const length = Math.hypot(dx, dy) || 1;
  const sin = -dx / length,
    cos = dy / length;
  // Resolve both moving knees in the torso frame. The cloth fans out over the leading
  // knee on a stair, folds over the lap when seated and turns with the body in sleep.
  const kneeX = (q: Point) => ((q.x - hip.x) * cos + (q.y - hip.y) * sin) / scale;
  const kneeY = (q: Point) => ((q.y - hip.y) * cos - (q.x - hip.x) * sin) / scale;
  const x0 = kneeX(knees[0]),
    x1 = kneeX(knees[1]);
  const y0 = kneeY(knees[0]),
    y1 = kneeY(knees[1]);
  const front = Math.cos(p.yaw),
    width = 0.67 + 0.33 * Math.abs(front);
  const waist = 5.45 * width,
    shoulder = 8.5 * width;
  const top = -length / scale + 2.5;
  const flare = (o.id === "butler" ? 6.8 : 5.1) * width;
  const left = Math.min(-6 * width, x0, x1) - flare;
  const right = Math.max(6 * width, x0, x1) + flare;
  // Blend near a crossing so the hem cannot flip when the knees swap sides in profile.
  const blend = Math.min(1, Math.max(-1, (x1 - x0) / 4));
  const mid = (y0 + y1) / 2;
  const tilt = ((y0 - y1) / 2) * blend;
  const ly = Math.max(3, mid + tilt) + 1 + front * 1.6;
  const ry = Math.max(3, mid - tilt) + 1 - front * 1.6;
  const hem = Math.max(ly, ry) + 2;
  const color = dressColor(o);
  c.save();
  c.translate(hip.x, hip.y);
  c.transform(cos * scale, sin * scale, -sin * scale, cos * scale, 0, 0);
  c.fillStyle = front > 0 ? skin : color;
  c.beginPath();
  c.moveTo(-2, top - 3);
  c.lineTo(-shoulder + 0.6, top + 1.5);
  c.lineTo(0, top + 6.6);
  c.lineTo(shoulder - 0.6, top + 1.5);
  c.lineTo(2, top - 3);
  c.fill();
  c.beginPath();
  c.moveTo(-shoulder, top + 1);
  c.quadraticCurveTo(-shoulder + 0.6, -10, -waist, -5);
  c.bezierCurveTo(-waist - 1, -1, left + 2, ly - 3, left, ly);
  c.quadraticCurveTo((left + right) * 0.5, hem + 1, right, ry);
  c.bezierCurveTo(right - 2, ry - 3, waist + 1, -1, waist, -5);
  c.quadraticCurveTo(shoulder - 0.6, -10, shoulder, top + 1);
  c.lineTo(3 * width, top - 0.7);
  c.lineTo(0, top + 5.4);
  c.lineTo(-3 * width, top - 0.7);
  c.closePath();
  c.fillStyle = color;
  c.fill();
  if (detail === 2) {
    // Reflected light on the left fold and a darker return on the other side.
    const g = c.createLinearGradient(left, 0, right, 0);
    g.addColorStop(0, "#160a273d");
    g.addColorStop(0.26, "#fff5dc50");
    g.addColorStop(0.42, "#ffffff00");
    g.addColorStop(0.73, "#160a273d");
    g.addColorStop(1, "#13061b80");
    c.fillStyle = g;
    c.fill();
    c.beginPath();
    c.moveTo(-waist + 2, -4);
    c.quadraticCurveTo(-waist, ly * 0.5, left + 3, ly - 0.2);
    c.lineTo(left + 5, ly);
    c.fillStyle = "#fff6de39";
    c.fill();
  }
  if (detail > 0) {
    c.scale(width, 1);
    if (front > 0.15) {
      const offset = 4 * Math.sin(p.yaw);
      c.beginPath();
      c.moveTo(-6, top + 0.5);
      c.lineTo(-3, top - 0.75);
      c.lineTo(offset, top + 5);
      c.lineTo(3, top - 0.75);
      c.lineTo(6, top + 0.5);
      c.lineTo(-4 + offset * 0.5, -5);
      c.lineTo(offset, top + 7.5);
      c.closePath();
      c.fillStyle = o.id === "butler" ? "#f37989" : o.id === "scientist" ? "#6596bc" : "#fff2d6";
      c.fill();
      if (o.id === "courier") {
        c.strokeStyle = "#53321d";
        c.lineWidth = 1.6;
        c.beginPath();
        c.moveTo(-6, top + 1);
        c.lineTo(5, -4);
        c.stroke();
      }
      if (o.id === "engineer" || o.id === "mechanic") {
        c.fillStyle = o.id === "engineer" ? "#345170" : "#eff2eb";
        c.fillRect(2.4, top + 5, 3, 1.6);
      }
      if (o.id === "author" || o.id === "clerk") {
        c.fillStyle = "#a51a37";
        c.beginPath();
        c.moveTo(offset, top + 4);
        c.lineTo(-2, -6);
        c.lineTo(1, -8);
        c.fill();
      }
      jewel(c, offset, top + 5, 1.15);
    }
    c.fillStyle = o.hat === "hardhat" ? "#edf3fc" : gold;
    c.fillRect(-5.65, -5.9, 11.3, 1.4);
    if (o.hat === "hardhat") c.fillRect(-6.25, -9, 12.5, 1.3);
    if (front > 0.2) jewel(c, 3 * Math.sin(p.yaw), -5.2, 1.7);
  }
  c.restore();
}

/** Draw the nape behind the face and the swept part over the brow. The locks trail the stride, never a timer. */
export function coiffure(
  c: Pen,
  p: Pose,
  looks: ButlerLooks,
  center: Point,
  scale: number,
  turn: number,
  facing: number,
  hair: string,
  shade: string,
  crown: boolean,
  hat: boolean,
) {
  const long = looks.hair === "long",
    bun = looks.hair === "bun";
  const swing = p.stride * (1 - p.sit) * (1 - p.onLadder) * Math.sin(p.walk - 0.65);
  const end = (long ? 16 : bun ? 3.5 : 8) + (long ? 0.8 : 0.25) * swing;
  const flow = (long ? 2 : 0.55) * swing - turn * (long ? 4.8 : 2);
  const part = 1.6 + turn * 3;
  c.save();
  c.translate(center.x, center.y);
  c.rotate((p.lie * Math.PI) / 2);
  c.scale(scale, scale);
  if (!crown) {
    c.fillStyle = shade;
    if (bun) {
      c.beginPath();
      c.ellipse(-turn * 6 - 2, -6.1, 4, 3.8, 0, 0, Math.PI * 2);
      c.fill();
      if (looks.detail > 0) jewel(c, -turn * 7 - 3, -6.5, 1.15);
    }
    c.beginPath();
    c.moveTo(-7, 0);
    c.bezierCurveTo(-7.5, -11.4, 7.6, -11.6, 7, 0);
    c.bezierCurveTo(8, end * 0.44, flow + 5.5, end - 2, flow + 8.6, end);
    c.quadraticCurveTo(flow + 5, end + 1, flow + 3, end - 1.6);
    c.quadraticCurveTo(flow, end + 1, flow - 3, end - 0.4);
    c.quadraticCurveTo(flow - 5, end + 1, flow - 8.3, end - 0.2);
    c.bezierCurveTo(flow - 5.3, end - 3, -8, 4, -7, 0);
    c.fill();
  } else {
    const back = facing < -0.22;
    const fringe = hat ? -5.1 : -8.5;
    c.fillStyle = hair;
    if (looks.detail === 2) {
      const silk = c.createLinearGradient(-7, -3, 7, 0);
      silk.addColorStop(0, shade);
      silk.addColorStop(0.35, hair);
      silk.addColorStop(0.8, hair);
      silk.addColorStop(1, shade);
      c.fillStyle = silk;
    }
    c.beginPath();
    c.moveTo(-7, 1);
    c.bezierCurveTo(-8, fringe * 1.45, 6.8, fringe * 1.5, 7, 0.5);
    if (back) {
      c.bezierCurveTo(7.5, 5, flow + 4.8, end - 3, flow + 7.5, end);
      c.quadraticCurveTo(flow + 4, end + 0.5, flow + 2, end - 2);
      c.quadraticCurveTo(flow + 1, end, flow - 2, end + 0.2);
      c.quadraticCurveTo(flow - 4, end - 2.5, flow - 7, end);
      c.bezierCurveTo(flow - 5, end - 4, -8, 5, -7, 1);
    } else {
      // The near temple lock slips across the cheek in profile. The far one falls behind the face.
      const sweep = 4.1 * turn;
      const rightEnd = end * (1 - Math.max(0, turn));
      const leftEnd = end * (1 + Math.min(0, turn));
      const partY = -4 + Math.max(-1, p.headPitch * 3);
      c.bezierCurveTo(7.5, 3, flow + 6.8, rightEnd - 2, 7 + flow * 0.68, rightEnd);
      c.bezierCurveTo(4 + flow * 0.6, rightEnd - 3, 7 + Math.min(0, sweep), 0.2, part, partY);
      c.bezierCurveTo(
        part - 3,
        partY + 2,
        -5.5 + Math.max(0, sweep),
        -2,
        -5.8 + Math.max(0, sweep),
        3,
      );
      c.quadraticCurveTo(-5.3 + Math.max(0, sweep), leftEnd - 2, -7 + flow * 0.5, leftEnd);
      c.quadraticCurveTo(-7.8, 4, -7, 1);
    }
    c.fill();
    if (looks.detail > 0 && !hat) {
      c.beginPath();
      c.moveTo(-6.5, -1);
      c.quadraticCurveTo(-5.5, -7.2, part, -7.3);
      c.quadraticCurveTo(-3.3, -5.8, -6.5, -1);
      c.fillStyle = "#fff3d75c";
      c.fill();
      if (looks.detail === 2) {
        c.beginPath();
        c.moveTo(-7, -0.2);
        c.quadraticCurveTo(-5, -4, part, -6);
        c.moveTo(part + 0.45, -6.75);
        c.quadraticCurveTo(6, -6.3, 6.2, -1);
        c.moveTo(-6.6, 1);
        c.quadraticCurveTo(-7, end * 0.7, flow - 7, end - 1.5);
        c.strokeStyle = "#fff1d448";
        c.lineWidth = 0.55;
        c.stroke();
      }
    }
    if (looks.detail === 2 && long) {
      c.beginPath();
      for (const side of [-1, 1]) {
        if (!back && turn * side > 0.3) continue;
        const x = side * 6.4,
          tip = x + flow * 0.68;
        c.moveTo(x, 1);
        c.bezierCurveTo(x - side * 0.9, 6, tip + side, 10, tip, end - 1);
        if (back) {
          c.moveTo(side * 2, -5);
          c.bezierCurveTo(side * 5, 1, flow + side * 1.2, 8, flow + side * 3, end - 2);
        }
      }
      c.lineWidth = 0.52;
      c.strokeStyle = "#fff3db40";
      c.stroke();
    }
    if (looks.detail === 2 && !hat) {
      c.beginPath();
      c.moveTo(-5.4, -2.5);
      c.quadraticCurveTo(-2.7, -5.7, part, -6.8);
      c.quadraticCurveTo(-2.3, -4.7, -5.4, -2.5);
      c.fillStyle = shade;
      c.fill();
      c.beginPath();
      c.moveTo(-6.3, -3);
      c.quadraticCurveTo(-3.7, -7.3, part, -7.2);
      c.strokeStyle = "#fff6e67d";
      c.lineWidth = 0.35;
      c.stroke();
    }
    if (!back && looks.detail > 0 && !looks.beard) {
      if (turn > -0.35) jewel(c, -5.6 + turn * 4, 3.2, 0.85);
      if (turn < 0.35) jewel(c, 5.6 + turn * 4, 3.2, 0.85);
    }
  }
  c.restore();
}
