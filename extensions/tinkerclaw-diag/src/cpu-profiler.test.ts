import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ProfileBusyError,
  profileInFlight,
  pruneProfiles,
  takeCpuProfile,
} from "./cpu-profiler.js";

// A name nothing else in the process uses, so the profile can only find it here.
// The clock is read rarely: a clock call in the hot loop takes the self time instead.
function burnForDiagSmokeTest(ms: number): number {
  const until = Date.now() + ms;
  let x = 0;
  for (let i = 1; ; i++) {
    x += Math.sqrt(x + i);
    if (i % 10_000 === 0 && Date.now() >= until) {
      return x;
    }
  }
}

let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "diag-test-"));
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("takeCpuProfile (real inspector, no gateway)", () => {
  it("finds a CPU-burning function first and writes the profile", { timeout: 20_000 }, async () => {
    const pending = takeCpuProfile({ seconds: 2, top: 10, dir });
    // Burn in slices so the loop stays free for the profiler's own timer.
    const burner = setInterval(() => burnForDiagSmokeTest(40), 50);
    let result: Awaited<typeof pending>;
    try {
      result = await pending;
    } finally {
      clearInterval(burner);
    }

    const top = result.top_functions[0];
    console.log(
      `[smoke] ${result.samples} samples in ${result.duration_s}s; idle ${result.idle_pct}%, ` +
        `gc ${result.gc_pct}%, program ${result.program_pct}%; top: ${top.function} ` +
        `${top.self_ms} ms (${top.self_pct}%); file ${path.basename(result.file)}`,
    );
    expect(top.function).toBe("burnForDiagSmokeTest");
    expect(top.self_pct).toBeGreaterThan(30);
    expect(result.samples).toBeGreaterThan(500);
    expect(path.dirname(result.file)).toBe(dir);
    expect(path.basename(result.file)).toMatch(/^cpu-.+\.cpuprofile$/);
    const written = JSON.parse(await fs.readFile(result.file, "utf8"));
    expect(written.nodes.length).toBeGreaterThan(0);
    expect(written.samples.length).toBe(result.samples);
  });

  it("refuses a second profile while one runs", { timeout: 20_000 }, async () => {
    const first = takeCpuProfile({ seconds: 1, dir });
    expect(profileInFlight()).toBe(true);
    await expect(takeCpuProfile({ seconds: 1, dir })).rejects.toBeInstanceOf(ProfileBusyError);
    await expect(takeCpuProfile({ seconds: 1, dir })).rejects.toThrow(/already running/);
    await first;
    expect(profileInFlight()).toBe(false);
  });
});

describe("pruneProfiles", () => {
  it("keeps the newest five profiles and leaves other files alone", async () => {
    const pruneDir = await fs.mkdtemp(path.join(os.tmpdir(), "diag-prune-"));
    try {
      const names = Array.from(
        { length: 7 },
        (_, i) => `cpu-2026-11-28T10-0${i}-00-000Z.cpuprofile`,
      );
      for (const name of [...names, "notes.txt"]) {
        await fs.writeFile(path.join(pruneDir, name), "{}");
      }
      const removed = await pruneProfiles(pruneDir, 5);
      expect(removed.toSorted()).toEqual(names.slice(0, 2));
      expect((await fs.readdir(pruneDir)).toSorted()).toEqual(
        [...names.slice(2), "notes.txt"].toSorted(),
      );
    } finally {
      await fs.rm(pruneDir, { recursive: true, force: true });
    }
  });
});
