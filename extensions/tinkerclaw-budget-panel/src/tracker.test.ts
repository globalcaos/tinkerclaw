import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetTracker } from "./tracker.js";

let root: string;
let home: string;
let workspace: string;

function writeUsage(workspaceDir: string, name: string, data: unknown) {
  const dir = path.join(workspaceDir, "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), JSON.stringify(data));
}

function claudeRow(tracker: BudgetTracker) {
  const row = tracker.getStatus().providers.find((p) => p.name.startsWith("Claude"));
  if (!row) {
    throw new Error("no Claude row");
  }
  return row;
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "budget-tracker-"));
  home = path.join(root, "home");
  workspace = path.join(root, "custom-workspace");
  vi.stubEnv("HOME", home);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("Claude usage file", () => {
  it("reads the configured workspace before the default one", () => {
    writeUsage(path.join(home, ".openclaw", "workspace"), "claude-usage.json", {
      cost_used: 5,
      cost_budget: 200,
    });
    writeUsage(workspace, "claude-usage.json", { cost_used: 90, cost_budget: 200 });

    expect(claudeRow(new BudgetTracker(workspace)).used).toBe("$90.00");
  });

  it("falls back to the default workspace when the configured one has no file", () => {
    writeUsage(path.join(home, ".openclaw", "workspace"), "claude-usage.json", {
      cost_used: 5,
      cost_budget: 200,
    });

    expect(claudeRow(new BudgetTracker(workspace)).used).toBe("$5.00");
  });

  it("accepts costs written as strings", () => {
    writeUsage(workspace, "claude-usage.json", { cost_used: "12.5", cost_budget: "50" });

    expect(claudeRow(new BudgetTracker(workspace))).toMatchObject({
      used: "$12.50",
      remaining: "$37.50",
      pct: 25,
      budget: 50,
    });
  });

  it("treats a cost that is no number as not reported", () => {
    writeUsage(workspace, "claude-usage.json", { cost_used: "n/a", cost_budget: "n/a" });

    expect(claudeRow(new BudgetTracker(workspace))).toMatchObject({ used: "$0.00", budget: 200 });
  });
});

describe("Manus usage file", () => {
  const manusRow = () =>
    new BudgetTracker(workspace).getStatus().providers.find((p) => p.name === "Manus");

  it("does not carry the credits of last month into this one", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2027, 0, 1, 8, 0) });
    const file = { credits_used: 400, credits_budget: 4000 };
    writeUsage(workspace, "manus-usage.json", { ...file, last_updated: "2026-12-31T22:00:00" });
    expect(manusRow()).toMatchObject({ used: "0", remaining: "4000" });

    writeUsage(workspace, "manus-usage.json", { ...file, last_updated: "2027-01-01T07:00:00" });
    expect(manusRow()).toMatchObject({ used: "400", remaining: "3600" });
  });
});

describe("total", () => {
  it("stays a number when a usage file holds an amount that is none", () => {
    writeUsage(workspace, "claude-usage.json", { cost_used: 50, cost_budget: 100 });
    writeUsage(workspace, "manus-usage.json", { credits_used: "n/a", credits_budget: "n/a" });
    const tracker = new BudgetTracker(workspace);
    tracker.setProviderBudget("manus", 0);
    tracker.setProviderBudget("gemini", 0);

    expect(tracker.getStatus().totalPct).toBe(50);
  });

  it("does not count a flat subscription as money spent", () => {
    writeUsage(workspace, "claude-usage.json", {
      mode: "subscription",
      tier: "Max 20x",
      monthly_fee: 200,
    });
    writeUsage(workspace, "manus-usage.json", { credits_used: 0, credits_budget: 500 });

    const status = new BudgetTracker(workspace).getStatus();
    expect(status.providers[0]).toMatchObject({ used: "Flat", pct: null });
    expect(status.totalPct).toBe(0);
  });

  it("still counts what the metered providers spent beside a subscription", () => {
    writeUsage(workspace, "claude-usage.json", { mode: "subscription", monthly_fee: 200 });
    writeUsage(workspace, "manus-usage.json", { credits_used: 0, credits_budget: 0 });
    const tracker = new BudgetTracker(workspace);
    tracker.setProviderBudget("manus", 0);
    tracker.setProviderBudget("gemini", 20);
    tracker.updateUsage("gemini", 5);

    expect(tracker.getStatus().totalPct).toBe(25);
  });
});
