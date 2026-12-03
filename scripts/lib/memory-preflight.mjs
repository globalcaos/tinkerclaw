// FORK 2026-11-21 — memory preflight for fan-outs.
//
// A fan-out runs every unit as a worker of the gateway. On a small host whose swap is already full,
// starting one pushes the kernel's out-of-memory killer onto the largest process, which is the
// gateway: every chat and every unit in flight dies with it. 2026-11-21 on a 16 GB host with 6 GB
// swap full: two detached fan-outs were launched minutes apart and the gateway was killed twice
// (17:34, 17:42), each time ending the fan-out with "gateway connection closed".
//
// judgeMemory() is pure (it reads /proc/meminfo text) so it can be tested; readMeminfo() reads the
// host. A host without swap is judged on available RAM alone. Non-Linux hosts are never refused.

import fs from "node:fs";

export const DEFAULT_SWAP_MAX_FRACTION = 0.8;
export const DEFAULT_MIN_AVAILABLE_MB = 1536;

function field(text, name) {
  const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
  return m ? Number(m[1]) / 1024 : null;
}

/**
 * @returns {{ok: boolean, reason: string, availableMb: number|null, swapUsedFraction: number|null}}
 * Refuses only when BOTH hold: swap is above swapMaxFraction full (or there is no swap) AND
 * available RAM is under minAvailableMb. Either one alone is normal life on a busy host.
 */
export function judgeMemory(
  meminfoText,
  { swapMaxFraction = DEFAULT_SWAP_MAX_FRACTION, minAvailableMb = DEFAULT_MIN_AVAILABLE_MB } = {},
) {
  const availableMb = field(meminfoText, "MemAvailable");
  const swapTotal = field(meminfoText, "SwapTotal");
  const swapFree = field(meminfoText, "SwapFree");
  if (availableMb == null) {
    return { ok: true, reason: "no MemAvailable line", availableMb: null, swapUsedFraction: null };
  }
  const swapUsedFraction =
    swapTotal && swapTotal > 0 && swapFree != null ? (swapTotal - swapFree) / swapTotal : null;
  const swapFull = swapUsedFraction == null || swapUsedFraction > swapMaxFraction;
  const ramLow = availableMb < minAvailableMb;
  const swapText =
    swapUsedFraction == null ? "no swap" : `swap ${Math.round(swapUsedFraction * 100)} % used`;
  const reason = `${Math.round(availableMb)} MB RAM available, ${swapText}`;
  return { ok: !(swapFull && ramLow), reason, availableMb, swapUsedFraction };
}

export function readMeminfo(file = "/proc/meminfo") {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}
