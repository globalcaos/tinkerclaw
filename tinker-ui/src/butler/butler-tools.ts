// The tools he pulls in from the margins of the window (2026-12-22). A tool is ONE entry here: how it is used (the
// director in butler-life.ts owns one choreography per use) and how it is drawn: the ladder (climb), the broom (sweep)
// and the lantern (hold, at dusk).

export type ToolUse = "climb" | "sweep" | "hold";

/** Where the tool is: its foot on the floor, how upright (0 lying, carried; 1 standing), how long it is now. */
export type ToolState = {
  x: number;
  y: number;
  upright: number;
  length: number;
  facing: 1 | -1;
  /** A running phase for what moves on the tool itself (dust under the broom, the lantern's flame). */
  phase?: number;
};

export type Tool = {
  id: string;
  use: ToolUse;
  /** Length when carried, in units (×scale = px). */
  carried: number;
  draw: (ctx: CanvasRenderingContext2D, s: ToolState, scale: number) => void;
  /** Drawn over his body (held in front of him), not behind it. */
  front?: boolean;
};

const RAIL = "#9a6b3f";
const RAIL_DARK = "#6e4a2a";
const RUNG = "#b98a55";

function drawLadder(ctx: CanvasRenderingContext2D, s: ToolState, scale: number): void {
  // Upright: rails go straight up from the foot. Lying: they point along the floor, carried at hand height.
  const a = (1 - s.upright) * (Math.PI / 2) * s.facing; // 0 = up
  const len = s.length;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const half = 4.2 * scale;
  const nx = -dy * half;
  const ny = dx * half;
  ctx.save();
  ctx.lineCap = "round";
  // Soft shadow where it stands.
  if (s.upright > 0.5) {
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, 14 * scale);
    g.addColorStop(0, "rgba(30,22,14,0.3)");
    g.addColorStop(1, "rgba(30,22,14,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(s.x, s.y, 14 * scale, 3.5 * scale, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  const tx = s.x + dx * len;
  const ty = s.y + dy * len;
  // Rungs every 9 units.
  ctx.strokeStyle = RUNG;
  ctx.lineWidth = 1.6 * scale;
  const step = 9 * scale;
  for (let d = step * 0.6; d < len - 2; d += step) {
    const px = s.x + dx * d;
    const py = s.y + dy * d;
    ctx.beginPath();
    ctx.moveTo(px - nx, py - ny);
    ctx.lineTo(px + nx, py + ny);
    ctx.stroke();
  }
  // Rails: a dark edge and a lit face, so they read as round wood.
  for (const k of [-1, 1]) {
    ctx.strokeStyle = RAIL_DARK;
    ctx.lineWidth = 2.4 * scale;
    ctx.beginPath();
    ctx.moveTo(s.x + nx * k, s.y + ny * k);
    ctx.lineTo(tx + nx * k, ty + ny * k);
    ctx.stroke();
    ctx.strokeStyle = RAIL;
    ctx.lineWidth = 1.3 * scale;
    ctx.beginPath();
    ctx.moveTo(s.x + nx * k - 0.4 * scale, s.y + ny * k - 0.4 * scale);
    ctx.lineTo(tx + nx * k - 0.4 * scale, ty + ny * k - 0.4 * scale);
    ctx.stroke();
  }
  ctx.restore();
}

/** The broom: (x, y) is where the bristles touch the floor; the handle rises along the tool's angle. */
function drawBroom(ctx: CanvasRenderingContext2D, s: ToolState, scale: number): void {
  const a = (1 - s.upright) * (Math.PI / 2) * s.facing;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const tx = s.x + dx * s.length;
  const ty = s.y + dy * s.length;
  ctx.save();
  ctx.lineCap = "round";
  ctx.strokeStyle = RAIL_DARK;
  ctx.lineWidth = 1.9 * scale;
  ctx.beginPath();
  ctx.moveTo(s.x + dx * 6 * scale, s.y + dy * 6 * scale);
  ctx.lineTo(tx, ty);
  ctx.stroke();
  ctx.strokeStyle = RAIL;
  ctx.lineWidth = 0.9 * scale;
  ctx.beginPath();
  ctx.moveTo(s.x + dx * 6 * scale - 0.4 * scale, s.y + dy * 6 * scale);
  ctx.lineTo(tx - 0.4 * scale, ty);
  ctx.stroke();
  // The head: a straw fan, across the handle, splayed at the floor.
  const nx = -dy;
  const ny = dx;
  ctx.fillStyle = "#c9a54e";
  ctx.strokeStyle = "#8f7232";
  ctx.lineWidth = 0.6 * scale;
  ctx.beginPath();
  ctx.moveTo(s.x + dx * 7 * scale + nx * 2.2 * scale, s.y + dy * 7 * scale + ny * 2.2 * scale);
  ctx.lineTo(s.x + dx * 7 * scale - nx * 2.2 * scale, s.y + dy * 7 * scale - ny * 2.2 * scale);
  ctx.lineTo(s.x - nx * 5 * scale, s.y - ny * 5 * scale);
  ctx.lineTo(s.x + nx * 5 * scale, s.y + ny * 5 * scale);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#a63a2c"; // the binding
  ctx.fillRect(
    s.x + dx * 6.5 * scale - 2.4 * scale,
    s.y + dy * 6.5 * scale - 0.8 * scale,
    4.8 * scale,
    1.6 * scale,
  );
  // Dust while it moves.
  if (s.upright > 0.2 && s.phase) {
    for (let i = 0; i < 4; i++) {
      const k = (s.phase / 2 + i * 0.25) % 1;
      ctx.fillStyle = `rgba(150,130,100,${(1 - k) * 0.45})`;
      ctx.beginPath();
      ctx.arc(
        s.x + (i - 1.5) * 3 * scale - s.facing * k * 6 * scale,
        s.y - k * 7 * scale,
        (0.8 + k * 1.6) * scale,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
  }
  ctx.restore();
}

/** The lantern: (x, y) is the hand it hangs from; carried lying, it is just held low. */
function drawLantern(ctx: CanvasRenderingContext2D, s: ToolState, scale: number): void {
  const flick = s.phase ? 0.85 + 0.15 * Math.sin(s.phase * 7.3) * Math.sin(s.phase * 3.1) : 1;
  const cx = s.x;
  const top = s.y + 1.5 * scale;
  const cy = top + 6 * scale;
  ctx.save();
  // Warm light on what is around it.
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, 46 * scale);
  g.addColorStop(0, `rgba(255,196,90,${0.34 * flick})`);
  g.addColorStop(1, "rgba(255,196,90,0)");
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(cx, cy, 46 * scale, 0, Math.PI * 2);
  ctx.fill();
  // Bail, cap, glass, flame, base.
  ctx.strokeStyle = "#3d3326";
  ctx.lineWidth = 0.8 * scale;
  ctx.beginPath();
  ctx.arc(cx, top + 0.5 * scale, 2 * scale, Math.PI, 0);
  ctx.stroke();
  ctx.fillStyle = "#4a3f30";
  ctx.fillRect(cx - 3 * scale, top + 0.5 * scale, 6 * scale, 1.6 * scale);
  ctx.fillStyle = `rgba(255,224,150,${0.75 * flick})`;
  ctx.fillRect(cx - 2.6 * scale, top + 2.1 * scale, 5.2 * scale, 6.8 * scale);
  ctx.fillStyle = "#ff9f2e";
  ctx.beginPath();
  ctx.ellipse(cx, cy, 1 * scale, 2 * flick * scale, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#4a3f30";
  ctx.lineWidth = 0.6 * scale;
  ctx.strokeRect(cx - 2.6 * scale, top + 2.1 * scale, 5.2 * scale, 6.8 * scale);
  ctx.fillStyle = "#4a3f30";
  ctx.fillRect(cx - 3.2 * scale, top + 8.9 * scale, 6.4 * scale, 1.5 * scale);
  ctx.restore();
}

export const TOOLS: Record<string, Tool> = {
  ladder: { id: "ladder", use: "climb", carried: 34, draw: drawLadder },
  broom: { id: "broom", use: "sweep", carried: 40, draw: drawBroom },
  lantern: { id: "lantern", use: "hold", carried: 12, draw: drawLantern, front: true },
};

export function toolById(id: string): Tool | null {
  return TOOLS[id] ?? null;
}
