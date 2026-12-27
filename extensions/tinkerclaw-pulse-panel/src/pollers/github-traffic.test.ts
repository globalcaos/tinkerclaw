/**
 * FORK 2026-12-22 (bug-log `pulse-old-day-counted-again`): the page adds up one count per UTC day, so a poll may only
 * hand it a day that is over, and each day once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configurePollerCredentials } from "./credentials.js";
import { githubTrafficDaily } from "./github-traffic.js";

const day = (date: string, count: number) => ({ timestamp: `${date}T00:00:00Z`, count });
let answer: unknown;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 9, 30) });
  configurePollerCredentials({ githubToken: "fake-token" });
  vi.stubGlobal("fetch", async () => Response.json(answer));
});
afterEach(() => {
  configurePollerCredentials({});
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("githubTrafficDaily", () => {
  it("counts the last day that is over, not the hours of today", async () => {
    answer = { clones: [day("2026-12-20", 5), day("2026-12-21", 30), day("2026-12-22", 4)] };
    expect(await githubTrafficDaily("clones:example/repo")).toBe(30);
  });

  it("does not count a day of last week once more", async () => {
    answer = { views: [day("2026-12-16", 4), day("2026-12-17", 30)] };
    expect(await githubTrafficDaily("views:example/repo")).toBe(0);
    answer = { views: [] };
    expect(await githubTrafficDaily("views:example/repo")).toBe(0);
  });
});
