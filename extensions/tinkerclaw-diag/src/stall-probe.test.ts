import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { startStallProbe } from "./stall-probe.js";

it.runIf(process.platform === "linux")(
  "samples only a stopped tick, bounds the queue and can stop",
  async () => {
    const lines: string[] = [];
    const probe = startStallProbe((line) => lines.push(line), 20);
    if (!probe) {
      throw new Error("Linux observer did not start");
    }
    try {
      probe.tick();
      await vi.waitFor(() => expect(lines.length).toBeGreaterThanOrEqual(5), { timeout: 5000 });
      await delay(120);
      const rows = lines.map((line) => JSON.parse(line.slice("[diag] main-thread wait ".length)));
      expect(rows.map((r) => r.missed)).toEqual([2, 5, 10, 15, 30]);
      expect(rows[0]).toMatchObject({
        pid: process.pid,
        state: expect.any(String),
        wchan: expect.any(String),
      });
      expect(rows[0].majorFaults).toMatch(/^\d+$/);
      expect(rows[0].tick).toBeGreaterThan(0);
      expect(rows[0].syscall === undefined || Number.isInteger(rows[0].syscall)).toBe(true);
      probe.tick();
      await vi.waitFor(() => expect(lines.length).toBeGreaterThan(5), { timeout: 3000 });
      expect(JSON.parse(lines[5].slice("[diag] main-thread wait ".length)).missed).toBe(2);
    } finally {
      probe.stop();
    }
    const stopped = lines.length;
    await delay(80);
    expect(lines).toHaveLength(stopped);
  },
  10000,
);
