/**
 * Budget Tracker - Tracks usage across multiple AI providers
 * Wired to real data sources
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { stamp } from "./claude-accounts.js";

export type ProviderStatus = {
  name: string;
  /** null: there is no share to give: nobody could read it, or the plan is a flat fee. */
  pct: number | null;
  used: string;
  remaining: string;
  unit: string;
  budget: number;
};

/** What is read here of the `budget.usage` reply. */
export type UsageReply = {
  claude?: {
    limits?: Partial<Record<"five_hour" | "seven_day", { utilization: number }>>;
    /** When it was read; or, when each figure has a time of its own, `notes` ("as of Fri 23:34"). */
    fetchedAt?: string;
    notes?: Partial<Record<"five_hour" | "seven_day", string>>;
  };
  gemini?: { rpd_used: number; rpd_limit: number } | null;
};

type Spent = { used: number; budget: number };

type ManusUsageFile = {
  credits_used: unknown;
  credits_budget: unknown;
  /** The month the use belongs to, "2026-12". */
  month?: unknown;
  /** When the fetch script wrote the file, "2026-12-23T18:00:00" in local time. */
  last_updated?: unknown;
  tasks: Array<{ id: string; credits: number; date: string }>;
};

/** The usage files are written by other programs: an amount may come as "12.50" or as no number. */
function reportedAmount(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/** Whether the use in a file is of a month before this one: the count starts at 0 every month. */
function isOfPastMonth(data: ManusUsageFile): boolean {
  const month = /^\d{4}-\d{2}/.exec(String(data.last_updated ?? data.month ?? ""))?.[0];
  const now = new Date();
  const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  return month !== undefined && month < thisMonth;
}

export class BudgetTracker {
  private claudeBudget = 200; // Max plan
  private manusBudget = 500;
  private geminiBudget = 20;

  // Undefined until somebody sets one (`updateUsage`): 0 is a reading.
  private claudeUsed?: number;
  private manusUsed?: number;
  private geminiUsed?: number;

  private workspaceDir: string;
  private gatewayClient: any = null;

  constructor(workspaceDir?: string) {
    this.workspaceDir =
      workspaceDir ||
      process.env.OPENCLAW_WORKSPACE ||
      path.join(process.env.HOME || "", ".openclaw", "workspace");
  }

  setProviderBudget(id: string, budget: number): void {
    if (id === "claude") {
      this.claudeBudget = budget;
    }
    if (id === "manus") {
      this.manusBudget = budget;
    }
    if (id === "gemini") {
      this.geminiBudget = budget;
    }
  }

  /** Answers whether the number counts: a provider's usage file wins over it. */
  updateUsage(id: string, used: number): boolean {
    if (id === "claude") {
      this.claudeUsed = used;
      const claude = this.loadClaudeUsage();
      return claude !== undefined && !claude.isSubscription && claude.used === used;
    }
    if (id === "manus") {
      this.manusUsed = used;
      return this.loadManusUsage()?.used === used;
    }
    if (id === "gemini") {
      this.geminiUsed = used;
      return true;
    }
    return false;
  }

  setGatewayClient(client: any): void {
    this.gatewayClient = client;
  }

  private loadManusUsage(): Spent | undefined {
    // Try multiple paths
    const paths = [
      path.join(this.workspaceDir, "memory", "manus-usage.json"),
      path.join(process.env.HOME || "", ".openclaw", "workspace", "memory", "manus-usage.json"),
    ];

    for (const filePath of paths) {
      try {
        if (fs.existsSync(filePath)) {
          const data = JSON.parse(fs.readFileSync(filePath, "utf-8")) as ManusUsageFile;

          return {
            // A file of a past month counts 0 for this one, unless a number was set by hand since.
            used: isOfPastMonth(data)
              ? (this.manusUsed ?? 0)
              : (reportedAmount(data.credits_used) ?? 0),
            budget: reportedAmount(data.credits_budget) || this.manusBudget,
          };
        }
      } catch (e) {
        console.error(`[budget-panel] Error reading ${filePath}:`, e);
      }
    }

    return this.manusUsed === undefined
      ? undefined
      : { used: this.manusUsed, budget: this.manusBudget };
  }

  private loadClaudeUsage(): (Spent & { isSubscription: boolean; tier?: string }) | undefined {
    // The configured workspace first, as for Manus: the default one may hold another agent's file.
    const paths = [
      path.join(this.workspaceDir, "memory", "claude-usage.json"),
      path.join(process.env.HOME || "", ".openclaw", "workspace", "memory", "claude-usage.json"),
    ];

    for (const filePath of paths) {
      try {
        if (fs.existsSync(filePath)) {
          const raw = fs.readFileSync(filePath, "utf-8");
          const data = JSON.parse(raw);

          // Check if it's a subscription (no billing)
          if (data.mode === "subscription") {
            const fee = reportedAmount(data.monthly_fee) || 100;
            return {
              used: fee,
              budget: fee,
              isSubscription: true,
              tier: data.tier,
            };
          }
          return {
            used: reportedAmount(data.cost_used) ?? 0,
            budget: reportedAmount(data.cost_budget) || this.claudeBudget,
            isSubscription: false,
          };
        }
      } catch (e) {
        console.error(`[budget-panel] Claude file error: ${filePath}`, e);
      }
    }

    return this.claudeUsed === undefined
      ? undefined
      : { used: this.claudeUsed, budget: this.claudeBudget, isSubscription: false };
  }

  /**
   * FORK 2026-12-22: `usage` is what `budget.usage` answers, so that the agents' tool and the page /budget
   * say what the panel shows. They said Claude and Gemini 0 % whatever the truth was. A provider nobody
   * could read says `no data`.
   */
  getStatus(usage?: UsageReply | null): { providers: ProviderStatus[]; totalPct: number | null } {
    const claude = this.loadClaudeUsage();
    const manus = this.loadManusUsage();
    const gemini =
      this.geminiUsed === undefined
        ? undefined
        : { used: this.geminiUsed, budget: this.geminiBudget };

    const { limits, fetchedAt, notes } = usage?.claude ?? {};
    const week = limits?.seven_day?.utilization;
    const fiveHours = limits?.five_hour?.utilization;
    // The number of five days ago can be the last one there is. An agent that asks what is left must see that.
    const now = Date.now();
    const readAt = Date.parse(fetchedAt ?? "");
    const age = now - readAt > 3_600_000 ? `as of ${stamp(readAt, now)}` : undefined;
    const share = (label: string, pct: number, note = age): string =>
      `${label} ${Math.round(pct)}%${note ? ` (${note})` : ""}`;
    let claudeProvider = spentStatus("Claude", claude, this.claudeBudget);
    if (week !== undefined || fiveHours !== undefined) {
      const pct = Math.max(week ?? 0, fiveHours ?? 0);
      claudeProvider = {
        name: "Claude",
        pct,
        used: [
          week === undefined ? "7d no data" : share("7d", week, notes?.seven_day),
          ...(fiveHours === undefined ? [] : [share("5h", fiveHours, notes?.five_hour)]),
        ].join(", "),
        remaining: `${Math.max(0, 100 - Math.round(pct))}%`,
        unit: "",
        budget: 100,
      };
    } else if (claude?.isSubscription) {
      claudeProvider = {
        name: `Claude (${claude.tier || "Max"})`,
        pct: null, // Subscription = no percentage tracking
        used: "Flat",
        remaining: `$${claude.budget}/mo`,
        unit: "",
        budget: claude.budget,
      };
    }

    let manusProvider = noData("Manus", this.manusBudget);
    if (manus) {
      manusProvider = {
        name: "Manus",
        pct: manus.budget > 0 ? (manus.used / manus.budget) * 100 : 0,
        used: String(Math.round(manus.used)),
        remaining: String(Math.round(Math.max(0, manus.budget - manus.used))),
        unit: "credits",
        budget: manus.budget,
      };
    }

    let geminiProvider = spentStatus("Gemini", gemini, this.geminiBudget);
    const day = usage?.gemini;
    if (day && day.rpd_limit > 0) {
      geminiProvider = {
        name: "Gemini",
        pct: (day.rpd_used / day.rpd_limit) * 100,
        used: String(day.rpd_used),
        remaining: String(Math.max(0, day.rpd_limit - day.rpd_used)),
        unit: "requests",
        budget: day.rpd_limit,
      };
    }

    // Total of what is paid by use (normalize to dollars, 1 credit ≈ $0.01). A flat fee is not: it stood
    // on both sides and made a total of 80 % on its own.
    const paid = [
      claude?.isSubscription ? undefined : claude,
      manus && { used: manus.used * 0.01, budget: manus.budget * 0.01 },
      gemini,
    ].filter((p) => p !== undefined);
    const totalUsed = paid.reduce((sum, p) => sum + p.used, 0);
    const totalBudget = paid.reduce((sum, p) => sum + p.budget, 0);
    const totalPct = totalBudget > 0 ? (totalUsed / totalBudget) * 100 : null;

    return { providers: [claudeProvider, manusProvider, geminiProvider], totalPct };
  }
}

const noData = (name: string, budget: number): ProviderStatus => ({
  name,
  pct: null,
  used: "no data",
  remaining: "",
  unit: "",
  budget,
});

/** A provider counted in dollars. */
function spentStatus(name: string, spent: Spent | undefined, budget: number): ProviderStatus {
  if (!spent) {
    return noData(name, budget);
  }
  return {
    name,
    pct: spent.budget > 0 ? (spent.used / spent.budget) * 100 : 0,
    used: `$${spent.used.toFixed(2)}`,
    remaining: `$${Math.max(0, spent.budget - spent.used).toFixed(2)}`,
    unit: "$",
    budget: spent.budget,
  };
}
