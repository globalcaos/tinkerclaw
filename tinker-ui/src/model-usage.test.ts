import { readFileSync } from "node:fs";
import path from "node:path";
import { runInThisContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  aggregateModelTokenUsage,
  canonicalWindowLabel,
  foldRateLimitHeaders,
  formatResetCountdown,
  formatUsageTooltip,
  getModelUsage,
  pickResetIso,
  refreshTooltipReset,
  refreshTooltipResets,
} from "./model-usage";
import type { ModelUsageInfo } from "./model-usage";

const NOW = Date.parse("2026-07-26T12:00:00.000Z");

describe("unified usage tooltip", () => {
  it("renders the owner's three-line block when every field is available", () => {
    const tip = formatUsageTooltip(
      [
        { label: "5h", pct: 20 },
        { label: "7d", pct: 34 },
      ],
      "2026-07-30T00:34:00.000Z",
      NOW,
    );
    const [first, second, third] = tip.split("\n");
    expect(first).toBe("5h: 20%");
    expect(second).toBe("7d: 34%");
    expect(third).toMatch(/^reset: 3d 12h 34m/);
  });

  it("drops the reset row rather than inventing one the provider never sent", () => {
    expect(formatUsageTooltip([{ label: "rpd", pct: 4, suffix: "60/1500" }])).toBe(
      "rpd: 4% (60/1500)",
    );
  });

  it("formats a countdown down to the unit that still matters", () => {
    const at = (ms: number) => formatResetCountdown(new Date(NOW + ms).toISOString(), NOW);
    expect(at(3 * 86400000 + 12 * 3600000 + 34 * 60000)).toBe("3d 12h 34m");
    expect(at(12 * 3600000 + 34 * 60000)).toBe("12h 34m");
    expect(at(34 * 60000)).toBe("34m");
    expect(at(30 * 1000)).toBe("<1m");
    expect(at(-1000)).toBe("now");
  });

  it("quotes the LONGEST window's reset while there is still headroom", () => {
    expect(
      pickResetIso([
        { pct: 70, iso: "2026-07-26T15:00:00.000Z" },
        { pct: 40, iso: "2026-07-30T12:00:00.000Z" },
      ]),
    ).toBe("2026-07-30T12:00:00.000Z");
  });

  it("switches to the exhausted short window's reset once it is full", () => {
    // The question a full window asks is "when can I send again", and the weekly
    // reset is a week away while capacity is 100 minutes away.
    expect(
      pickResetIso([
        { pct: 100, iso: "2026-07-26T13:40:00.000Z" },
        { pct: 16, iso: "2026-09-04T09:00:00.000Z" },
      ]),
    ).toBe("2026-07-26T13:40:00.000Z");
  });

  it("prefers the SHORTEST exhausted window when both are full", () => {
    expect(
      pickResetIso([
        { pct: 100, iso: "2026-07-26T13:40:00.000Z" },
        { pct: 100, iso: "2026-09-04T09:00:00.000Z" },
      ]),
    ).toBe("2026-07-26T13:40:00.000Z");
  });

  it("falls back down the ladder rather than dropping the row on a missing timestamp", () => {
    // A capped window with no timestamp cannot answer anything; a shorter window
    // with one still can.
    expect(
      pickResetIso([
        { pct: 30, iso: "2026-07-26T15:00:00.000Z" },
        { pct: 100, iso: null },
      ]),
    ).toBe("2026-07-26T15:00:00.000Z");
    expect(pickResetIso([{ pct: 100, iso: null }])).toBeNull();
  });

  it("re-stamps only the reset row, leaving the window percentages alone", () => {
    const iso = "2026-07-26T13:40:00.000Z";
    const tip = formatUsageTooltip(
      [
        { label: "5h", pct: 100 },
        { label: "7d", pct: 16 },
      ],
      iso,
      NOW,
    );
    expect(tip.split("\n")[2]).toMatch(/^reset: 1h 40m/);

    const later = refreshTooltipReset(tip, iso, NOW + 60_000);
    expect(later.split("\n").slice(0, 2)).toEqual(["5h: 100%", "7d: 16%"]);
    expect(later.split("\n")[2]).toMatch(/^reset: 1h 39m/);
  });

  it("leaves a hover that never carried a reset row untouched", () => {
    // Refreshing a row is not licence to invent one — Gemini and Copilot publish no
    // reset at all, and their hovers pass through this tick too.
    expect(refreshTooltipReset("rpd: 4% (60/1500)", "2026-07-26T13:40:00.000Z", NOW)).toBe(
      "rpd: 4% (60/1500)",
    );
    // Nor does an absent instant blank out a row that IS there.
    expect(refreshTooltipReset("5h: 20%\nreset: 3d 12h 34m", null, NOW)).toBe(
      "5h: 20%\nreset: 3d 12h 34m",
    );
  });

  it("collapses vendor window names onto the shared vocabulary", () => {
    expect(canonicalWindowLabel("Weekly")).toBe("7d");
    expect(canonicalWindowLabel("Five hour")).toBe("5h");
    expect(canonicalWindowLabel("5h")).toBe("5h");
    expect(canonicalWindowLabel("Monthly")).toBe("30d");
    // Unrecognised names still render, lowercased, rather than disappearing.
    expect(canonicalWindowLabel("Bursty")).toBe("bursty");
  });
});

const session = (key: string, totalTokens: number) => ({
  key,
  usage: {
    modelUsage: [
      {
        provider: "codex",
        model: "gpt-5.6-sol",
        totals: { totalTokens },
      },
    ],
  },
});

describe("aggregateModelTokenUsage", () => {
  it("keeps the explicitly fetched viewed session when it is absent from the general list", () => {
    const result = aggregateModelTokenUsage(
      [session("agent:main:tinker:other", 10)],
      [session("agent:main:tinker:ms0apjk9", 87_303)],
    );

    expect(result.bySession["agent:main:tinker:ms0apjk9"]).toEqual({
      "codex/gpt-5.6-sol": 87_303,
    });
    expect(result.all["codex/gpt-5.6-sol"]).toBe(87_313);
  });

  it("does not double-count a viewed session also present in the general list", () => {
    const duplicate = session("agent:main:tinker:ms0apjk9", 87_303);
    const result = aggregateModelTokenUsage([duplicate], [duplicate]);

    expect(result.all["codex/gpt-5.6-sol"]).toBe(87_303);
    expect(result.bySession["agent:main:tinker:ms0apjk9"]["codex/gpt-5.6-sol"]).toBe(87_303);
  });
});

describe("getModelUsage", () => {
  const chatgptBudget = {
    chatgpt: {
      api_key_status: "Team",
      models: {
        Weekly: {
          utilization_pct: 2,
          status: "active",
          reset_at: "2026-07-27T12:00:00.000Z",
        },
        "Five hour": { utilization_pct: 12.5 },
        Ignored: { utilization_pct: 90 },
      },
    },
  };

  it.each(["codex", "openai-codex"])("%s reads ChatGPT subscription windows", (provider) => {
    const usage = getModelUsage(
      provider,
      `${provider}/gpt-5.6-sol`,
      undefined,
      chatgptBudget,
      null,
      NOW,
    );

    // Vendor window names collapse onto the shared vocabulary, so this row can be
    // compared at a glance with the Anthropic row directly above it in the panel —
    // including the BARS: top is always the short window, bottom the long one,
    // regardless of the order the vendor serialised them in.
    expect(usage).toMatchObject({ topPct: 12.5, bottomPct: 2 });
    expect(usage?.tooltip).toContain("7d: 2%");
    expect(usage?.tooltip).toContain("5h: 13%");
    // The reset is the point of the third row (2026-07-31: for
    // sol-terra-luna, show the reset time and drop the plan).
    expect(usage?.tooltip).toContain("reset: ");
    expect(usage?.tooltip).not.toContain("plan:");
    expect(usage?.tooltip).not.toContain("Ignored");
    expect(usage?.tooltip).not.toContain("Weekly");
  });

  // 2026-07-31: OpenAI shows no 5h window. Correct, and it is not
  // us hiding it: chatgpt.com/backend-api/wham/usage returns `secondary_window:
  // null` with a single 604800s primary, because OpenAI suspended the 5-hour limit
  // on 2026-07-12 and began restoring it on 2026-07-30. Nothing needs changing when
  // it comes back — the refresher labels any sub-24h window `${h}h` and this maps it
  // onto the 5h row — so this test pins that path shut rather than leaving us to
  // rediscover it the day the window reappears.
  it("shows the 5h row automatically if OpenAI restores the short window", () => {
    const usage = getModelUsage(
      "codex",
      "codex/gpt-5.6-sol",
      undefined,
      {
        chatgpt: {
          models: {
            Weekly: { utilization_pct: 40, resets_at: "2026-07-30T12:00:00.000Z" },
            "5h": { utilization_pct: 70, resets_at: "2026-07-26T15:00:00.000Z" },
          },
        },
      },
      null,
      NOW,
    );

    // Short window on top, long below, reset from the LONG one — identical to the
    // Anthropic row, which is the whole point of the shared shape.
    expect(usage).toMatchObject({ topPct: 70, bottomPct: 40 });
    expect(usage?.tooltip.split("\n")).toEqual([
      "5h: 70%",
      "7d: 40%",
      expect.stringContaining("reset: 4d"),
    ]);
  });

  // 2026-08-28, with codex/sol at 0 of 100 requests: once a model hits its 5-hour
  // window limit, the reset message must name the 5-hour window's reset time. The
  // payload has the shape of a real usage snapshot, with the dates shifted onto
  // this file's NOW.
  it("quotes the 5h reset, not the weekly one, once codex/sol has spent the 5h window", () => {
    const usage = getModelUsage(
      "openai-codex",
      "openai-codex/gpt-5.6-sol",
      undefined,
      {
        chatgpt: {
          models: {
            "5h": {
              status: "active",
              utilization_pct: 100,
              requests: { used: 100, limit: 100, remaining: 0 },
              resets_at: "2026-07-26T13:40:00.000Z",
            },
            Weekly: {
              status: "active",
              utilization_pct: 16,
              resets_at: "2026-08-02T09:00:00.000Z",
            },
          },
        },
      },
      null,
      NOW,
    );

    expect(usage).toMatchObject({ topPct: 100, bottomPct: 16 });
    // 1h 40m — the 5h window. The weekly reset is 6d 21h out and would have been
    // the answer to a question nobody asked.
    expect(usage?.tooltip.split("\n")).toEqual([
      "5h: 100%",
      "7d: 16%",
      expect.stringMatching(/^reset: 1h 40m/),
    ]);
    // The instant travels with the row so the minute tick can re-stamp it.
    expect(usage?.resetIso).toBe("2026-07-26T13:40:00.000Z");
  });

  it("applies the same rule to an exhausted Anthropic 5h pool", () => {
    const usage = getModelUsage(
      "claude-code",
      "claude-code/claude-opus-5",
      undefined,
      {
        claude: {
          limits: {
            five_hour: { utilization: 100, resets_at: "2026-07-26T13:40:00.000Z" },
            seven_day: { utilization: 44, resets_at: "2026-08-01T09:00:00.000Z" },
          },
        },
      },
      null,
      NOW,
    );

    expect(usage).toMatchObject({ topPct: 100, bottomPct: 44 });
    expect(usage?.tooltip).toMatch(/reset: 1h 40m/);
    expect(usage?.resetIso).toBe("2026-07-26T13:40:00.000Z");
  });

  it("crosses Fable when its own weekly cap is spent, and leaves Opus on the same seat alone", () => {
    const usage = (model: string) =>
      getModelUsage(
        "claude-code",
        model,
        undefined,
        {
          claude: {
            limits: {
              seven_day: { utilization: 62, resets_at: "2026-08-01T09:00:00.000Z" },
              scoped: { fable: { utilization: 100, resets_at: "2026-08-01T09:00:00.000Z" } },
            },
          },
        },
        null,
        NOW,
      );
    expect(usage("claude-code/claude-fable-5-2")).toMatchObject({ exhausted: true });
    expect(usage("claude-code/claude-fable-5-2")?.tooltip).toMatch(/7d fable: 100%/);
    expect(usage("claude-code/claude-opus-5-5")?.exhausted).not.toBe(true);
  });

  it("leaves the 5h row out when Anthropic reports no 5h window, instead of showing 0%", () => {
    const usage = getModelUsage(
      "claude-code",
      "claude-code/claude-opus-5",
      undefined,
      {
        claude: {
          limits: {
            seven_day: { utilization: 67, resets_at: "2026-08-01T09:00:00.000Z" },
          },
        },
      },
      null,
      NOW,
    );

    expect(usage).toMatchObject({ topPct: 0, bottomPct: 67 });
    expect(usage?.tooltip).not.toMatch(/5h/);
    expect(usage?.tooltip?.split("\n")[0]).toBe("7d: 67%");
    expect(usage?.resetIso).toBe("2026-08-01T09:00:00.000Z");
  });

  it("keeps the Anthropic reset on the weekly window while the 5h pool has room", () => {
    const usage = getModelUsage(
      "claude-code",
      "claude-code/claude-opus-5",
      undefined,
      {
        claude: {
          limits: {
            five_hour: { utilization: 20, resets_at: "2026-07-26T13:40:00.000Z" },
            seven_day: { utilization: 44, resets_at: "2026-08-01T09:00:00.000Z" },
          },
        },
      },
      null,
      NOW,
    );

    expect(usage?.resetIso).toBe("2026-08-01T09:00:00.000Z");
    expect(usage?.tooltip).toMatch(/reset: 5d 21h 0m/);
  });

  it("puts a Weekly-only ChatGPT meter in the orange bar and leaves the 5h bar empty (2026-12-13)", () => {
    const usage = getModelUsage(
      "codex",
      "codex/gpt-5.6-terra",
      undefined,
      { chatgpt: { models: { Weekly: { utilization_pct: 2 } } } },
      null,
      NOW,
    );

    expect(usage).toMatchObject({ topPct: 0, bottomPct: 2 });
  });

  it("heads the ChatGPT hover with the plan the meter read (2026-12-08, Pro 500)", () => {
    const at = (plan: string) =>
      getModelUsage(
        "openai-codex",
        "openai-codex/gpt-6.2-sol",
        undefined,
        { chatgpt: { models: { Weekly: { utilization_pct: 0 } }, plus_limits: { plan } } },
        null,
        NOW,
      )?.tooltip ?? "";
    expect(at("promax").split("\n")[0]).toBe("ChatGPT Pro 500 (25× Plus)");
    expect(at("newtier").split("\n")[0]).toBe("ChatGPT newtier");
  });

  it("keeps regular OpenAI on API spend rather than ChatGPT subscription usage", () => {
    const usage = getModelUsage(
      "openai",
      "openai/gpt-5.4",
      undefined,
      {
        ...chatgptBudget,
        openaiCosts: {
          monthSpend: 10,
          dailyBreakdown: [{ date: "2026-07-26", amount: 5 }],
        },
      },
      null,
      NOW,
    );

    expect(usage).toMatchObject({ topPct: 10, bottomPct: 20 });
    expect(usage?.tooltip).toContain("today: 10% ($5.00)");
    expect(usage?.tooltip).toContain("month: 20% ($10.00/$50)");
    expect(usage?.tooltip).not.toContain("Weekly");
  });

  it.each(["codex", "openai-codex"])("%s returns null without ChatGPT data", (provider) => {
    expect(
      getModelUsage(provider, `${provider}/gpt-5.6-luna`, undefined, {}, null, NOW),
    ).toBeNull();
  });

  it("xai renders the weekly pool with no 5h row, because Grok has no short window", () => {
    const usage = getModelUsage(
      "xai",
      "xai/grok-4.5",
      undefined,
      {
        xai: {
          usage_pct: 79,
          period_type: "weekly",
          period_end: "2026-07-29T18:00:00.000Z",
          products: [{ product: "GrokBuild", usage_pct: 79 }],
        },
      },
      null,
      NOW,
    );

    expect(usage).toMatchObject({ topPct: 0, bottomPct: 79 });
    // Three lines since b6c6eb959e46 (2026-12-09): the weekly row, the reset row and the
    // on-demand cap row ("unverified" here, the fixture reports no cap). Still no 5h row:
    // the absent 5h window must not render as "5h: 0%".
    // The wall-clock half is locale-formatted, so match its shape, not its digits.
    expect(usage?.tooltip.split("\n")).toHaveLength(3);
    expect(usage?.tooltip).toContain("On-demand cap: unverified");
    expect(usage?.tooltip).toContain("7d: 79%");
    expect(usage?.tooltip).toMatch(/reset: 3d 6h 0m \(.+\)/);
    expect(usage?.tooltip).not.toContain("5h");
  });

  it("xai surfaces a product only when it disagrees with the headline", () => {
    const usage = getModelUsage(
      "xai",
      "xai/grok-4.5",
      undefined,
      {
        xai: {
          usage_pct: 40,
          period_type: "monthly",
          products: [
            { product: "GrokBuild", usage_pct: 40 },
            { product: "Imagine", usage_pct: 90 },
          ],
        },
      },
      null,
      NOW,
    );

    expect(usage?.tooltip).toContain("30d: 40%");
    expect(usage?.tooltip).toContain("Imagine: 90%");
    expect(usage?.tooltip).not.toContain("GrokBuild");
  });

  // FORK 2026-12-22: GitHub sends no figure for a pool the plan does not have.
  it("github-copilot says which pool nobody could read", () => {
    const row = (premium_used_pct: number | null, chat_used_pct: number | null) =>
      getModelUsage(
        "github-copilot",
        "github-copilot/gpt-5.5",
        undefined,
        { copilot: { premium_used_pct, chat_used_pct, plan: null } },
        null,
        NOW,
      );
    expect(row(null, 20)).toEqual({
      topPct: 0,
      bottomPct: 20,
      unknown: "top",
      tooltip: "premium: no data\nchat: 20%",
    });
    expect(row(30, null)).toMatchObject({ topPct: 30, unknown: "week" });
    expect(row(null, null)).toMatchObject({ unknown: "both" });
    expect(row(30, 20)).not.toHaveProperty("unknown");
  });

  it("github-copilot uses the third line for the plan, having no reset to show", () => {
    const usage = getModelUsage(
      "github-copilot",
      "github-copilot/gpt-5.5",
      undefined,
      {
        copilot: {
          premium_used_pct: 100,
          chat_used_pct: 0,
          plan: "Pro (individual)",
          plan_price_usd: 10,
        },
      },
      null,
      NOW,
    );

    expect(usage).toMatchObject({ topPct: 100, bottomPct: 0 });
    expect(usage?.tooltip).toBe("premium: 100%\nchat: 0%\nplan: Pro (individual) · $10/mo");
    expect(usage?.tooltip).not.toContain("reset:");
  });

  // The picker crosses a model out when a row says it cannot serve. `disconnected`
  // already said that for a dead auth profile; these say it for a spent quota.
  describe("exhaustion", () => {
    const claudeAt = (utilization: number, resetsAt: string) =>
      getModelUsage(
        "claude-code",
        "claude-code/claude-opus-5",
        undefined,
        {
          claude: {
            limits: {
              five_hour: { utilization, resets_at: resetsAt },
              seven_day: { utilization: 44, resets_at: "2026-08-01T09:00:00.000Z" },
            },
          },
        },
        null,
        NOW,
      );

    it("marks a full 5h pool exhausted until the instant it rolls over", () => {
      const usage = claudeAt(100, "2026-07-26T13:40:00.000Z");

      expect(usage?.exhausted).toBe(true);
      // The BINDING window's reset — 1h40m out — not the weekly one 5d away that
      // the row would otherwise plan around.
      expect(usage?.resetAtMs).toBe(Date.parse("2026-07-26T13:40:00.000Z"));
    });

    it("stops calling it exhausted once that reset is in the past", () => {
      // The pool rolled over 20 minutes ago; the utilization number is just stale,
      // and treating stale-and-past as exhausted would cross out a model that can
      // serve right now.
      const usage = claudeAt(100, "2026-07-26T11:40:00.000Z");

      expect(usage?.exhausted).toBeFalsy();
      expect(usage?.resetAtMs).toBeUndefined();
      // Still a live row. The ended window's share is not the new window's (2026-12-22).
      expect(usage).toMatchObject({ topPct: 0, bottomPct: 44 });
    });

    it("stamps the codex row from its own exhausted 5h window", () => {
      // Same rule through the ChatGPT branch, whose windows come from the vendor
      // payload (utilization_pct + resets_at) rather than the claude limits block.
      const usage = getModelUsage(
        "codex",
        "codex/gpt-5.6-sol",
        undefined,
        {
          chatgpt: {
            models: {
              "5h": { utilization_pct: 100, resets_at: "2026-07-26T13:40:00.000Z" },
              Weekly: { utilization_pct: 16, resets_at: "2026-08-02T09:00:00.000Z" },
            },
          },
        },
        null,
        NOW,
      );

      expect(usage?.exhausted).toBe(true);
      expect(usage?.resetAtMs).toBe(Date.parse("2026-07-26T13:40:00.000Z"));
    });

    it("keeps a copilot pool exhausted with no reset to wait for", () => {
      // Deliberate: Copilot's quota rolls on a billing date the payload never
      // carries, so "100% used, no idea when it rolls over" reads as exhausted.
      // Reading a missing timestamp the other way would route traffic to a
      // provider that will reject it.
      const usage = getModelUsage(
        "github-copilot",
        "github-copilot/gpt-5.5",
        undefined,
        { copilot: { premium_used_pct: 100, chat_used_pct: 0, plan: "Pro (individual)" } },
        null,
        NOW,
      );

      expect(usage?.exhausted).toBe(true);
      expect(usage?.resetAtMs).toBeUndefined();
    });

    it("shows only the copilot pools the account reports", () => {
      const row = (copilot: Record<string, unknown>) =>
        getModelUsage(
          "github-copilot",
          "github-copilot/gpt-5.5",
          undefined,
          { copilot: { plan: "Free limited", ...copilot } },
          null,
          NOW,
        );
      // A pool the account does not report is never drawn as 0 % used: it is marked unknown.
      expect(row({})).toMatchObject({ unknown: "both" });
      const chatOnly = row({ chat_used_pct: 30 });
      expect(chatOnly).toMatchObject({ topPct: 0, bottomPct: 30, unknown: "top" });
      expect(chatOnly?.tooltip).toMatch(/^premium: no data\nchat: 30%/);
    });

    it("does not claim capacity it never measured for openrouter", () => {
      // Not "there is room" — no quota signal AT ALL. Every openrouter model in the
      // picker lands here, so a falsy exhausted on this path means nothing.
      expect(
        getModelUsage(
          "openrouter",
          "openrouter/moonshotai/kimi-k2.5",
          undefined,
          { claude: { limits: { five_hour: { utilization: 100 } } } },
          null,
          NOW,
        ),
      ).toBeNull();
    });

    it("leaves openai alone while local spend is under the cap", () => {
      const usage = getModelUsage(
        "openai",
        "openai/gpt-5.4",
        undefined,
        { openaiCosts: { monthSpend: 10, dailyBreakdown: [{ date: "2026-07-26", amount: 5 }] } },
        null,
        NOW,
      );

      expect(usage?.exhausted).toBeFalsy();
      expect(usage?.resetAtMs).toBeUndefined();
    });

    it("adds NOTHING to a row with headroom — not even a false", () => {
      // The extension contract, pinned: below 100% the two new fields are ABSENT,
      // not false/undefined-valued, so a row with headroom is byte-identical to
      // what it was before `exhausted` existed and no consumer can observe it.
      const usage = claudeAt(20, "2026-07-26T13:40:00.000Z");

      expect(usage).not.toBeNull();
      expect(usage && "exhausted" in usage).toBe(false);
      expect(usage && "resetAtMs" in usage).toBe(false);
    });
  });

  it("xai and github-copilot return null without their budget blocks", () => {
    expect(getModelUsage("xai", "xai/grok-4.5", undefined, {}, null, NOW)).toBeNull();
    expect(
      getModelUsage("github-copilot", "github-copilot/gpt-5.5", undefined, {}, null, NOW),
    ).toBeNull();
  });
});

// FORK 2026-11-14: the second Claude subscription has its own line (2026-12-02),
// and the hover names both. Shaped on the night it was asked for: the Pi on the work seat (week
// 50 %, Fable's own cap 67 %), gmail in reserve (week 66 %, Fable spent until Thursday).
describe("getModelUsage with a reserve Claude account", () => {
  const LIVE_RESET = "2026-07-27T06:00:00.000Z";
  const RESERVE_RESET = "2026-07-31T16:00:00.000Z";
  const twoAccounts = {
    claude: {
      account: "o.orbis@example.ai",
      accountLabel: "orbisvision",
      limits: {
        seven_day: { utilization: 50, resets_at: LIVE_RESET },
        scoped: { fable: { utilization: 67, resets_at: LIVE_RESET } },
      },
    },
    claudeReserve: {
      account: "personal@example.com",
      label: "gmail",
      limits: {
        seven_day: { utilization: 66, resets_at: RESERVE_RESET },
        scoped: { fable: { utilization: 100, resets_at: RESERVE_RESET } },
      },
      notes: { seven_day: "read 23:34", scoped: { fable: "limit hit 20:45" } },
    },
  };
  const usage = (model: string, budget: unknown = twoAccounts) =>
    getModelUsage("claude-code", model, undefined, budget, null, NOW);

  it("CONTROL: with no reserve in the payload the row is exactly what it was before", () => {
    const one = { claude: twoAccounts.claude };
    const row = usage("claude-code/claude-fable-5-2", one);
    expect(row?.reserve).toBeUndefined();
    expect(row?.tooltip).not.toMatch(/reserve|in use/);
    expect(row).toMatchObject({ topPct: 0, bottomPct: 67 });
  });

  it("draws Fable's own cap for each account: in use 67 %, reserve spent", () => {
    const row = usage("claude-code/claude-fable-5-2");
    expect(row).toMatchObject({ topPct: 0, bottomPct: 67 });
    expect(row?.reserve).toMatchObject({ topPct: 0, bottomPct: 100, exhausted: true });
    // the picker's cross answers for the account in use only
    expect(row?.exhausted).not.toBe(true);
  });

  it("names both subscriptions on the hover, each with its own reset row", () => {
    const tip = usage("claude-code/claude-fable-5-2")?.tooltip ?? "";
    const lines = tip.split("\n");
    expect(lines[0]).toBe("orbisvision · in use");
    expect(lines[1]).toBe("7d fable: 67%");
    expect(lines[2]).toMatch(/^reset: /);
    expect(lines[3]).toBe("gmail · reserve");
    expect(lines[4]).toBe("7d fable: 100% (limit hit 20:45)");
    expect(lines[5]).toMatch(/^reset: /);
    expect(usage("claude-code/claude-fable-5-2")?.reserve?.resetIso).toBe(RESERVE_RESET);
  });

  it("an Opus row shows each account's week, with the reserve reading's age", () => {
    const row = usage("claude-code/claude-opus-5-5");
    expect(row).toMatchObject({ topPct: 0, bottomPct: 50 });
    expect(row?.reserve).toMatchObject({ topPct: 0, bottomPct: 66 });
    expect(row?.reserve?.exhausted).toBeUndefined();
    expect(row?.tooltip).toMatch(/^orbisvision · in use\n7d: 50%\n/);
    expect(row?.tooltip).toMatch(/\ngmail · reserve\n7d: 66% \(read 23:34\)\n/);
  });

  it("a Sonnet row shows Sonnet's own week of the account in reserve, and how old that is", () => {
    const limits = { seven_day_sonnet: { utilization: 88, resets_at: RESERVE_RESET } };
    const row = usage("claude-code/claude-sonnet-5-6", {
      claude: twoAccounts.claude,
      claudeReserves: [{ label: "gmail", limits, notes: { seven_day_sonnet: "as of 21:02" } }],
    });
    expect(row?.tooltip).toContain("gmail · reserve\n7d sonnet: 88% (as of 21:02)\n");
  });

  it("a reserve 5-hour window fills the top half of its own line", () => {
    const budget = {
      ...twoAccounts,
      claudeReserve: {
        ...twoAccounts.claudeReserve,
        limits: {
          ...twoAccounts.claudeReserve.limits,
          five_hour: { utilization: 40, resets_at: "2026-07-26T14:00:00.000Z" },
        },
      },
    };
    const row = usage("claude-code/claude-opus-5-5", budget);
    expect(row?.reserve).toMatchObject({ topPct: 40, bottomPct: 66 });
  });

  it("gives every reserve its own line and hover block (2026-12-02)", () => {
    const first = twoAccounts.claudeReserve;
    const row = usage("claude-code/claude-opus-5-5", {
      ...twoAccounts,
      claudeReserves: [
        first,
        {
          label: "third",
          limits: { seven_day: { utilization: 99, resets_at: "2026-08-01T06:00:00.000Z" } },
        },
      ],
    });
    expect(row?.tooltip).toMatch(
      /\ngmail · reserve\n7d: 66%[^]*\nthird · reserve\n7d: 99%\nreset: /,
    );
    expect(row?.reserve).toMatchObject({ topPct: 0, bottomPct: 66 });
    expect(row?.reserve?.resetIsos).toEqual([RESERVE_RESET, "2026-08-01T06:00:00.000Z"]);
    expect(row?.reserve?.lines).toEqual([
      { topPct: 0, bottomPct: 66 },
      { topPct: 0, bottomPct: 99 },
    ]);
  });

  it("a reserve with only a Sonnet reading shows no data on Opus, never 0 % used", () => {
    const sonnetOnly = {
      ...twoAccounts,
      claudeReserves: [
        {
          label: "gmail",
          limits: { seven_day_sonnet: { utilization: 35, resets_at: RESERVE_RESET } },
        },
      ],
    };
    const sonnet = usage("claude-code/claude-sonnet-5-5", sonnetOnly);
    expect(sonnet?.reserve).toMatchObject({ topPct: 0, bottomPct: 35 });
    expect(sonnet?.tooltip).toMatch(/\ngmail · reserve\n7d sonnet: 35%\n/);
    const opus = usage("claude-code/claude-opus-5-5", sonnetOnly);
    expect(opus).toMatchObject({ topPct: 0, bottomPct: 50 });
    expect(opus?.reserve?.lines).toEqual([{ topPct: 0, bottomPct: 0, unknown: "both" }]);
    expect(opus?.tooltip).toMatch(/\ngmail · reserve\n7d: no data$/);
  });

  it("without a known account name the top block still reads as the one in use", () => {
    const budget = {
      ...twoAccounts,
      claude: { limits: twoAccounts.claude.limits },
    };
    expect(usage("claude-code/claude-opus-5-5", budget)?.tooltip).toMatch(
      /^this account · in use\n/,
    );
  });

  it("re-stamps both reset rows on the minute tick", () => {
    const tip = "a · in use\n7d: 1%\nreset: old\nb · reserve\n7d: 2%\nreset: old";
    const next = refreshTooltipResets(tip, [LIVE_RESET, RESERVE_RESET], NOW);
    const rows = next.split("\n").filter((l) => l.startsWith("reset: "));
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toBe("reset: old");
    expect(rows[1]).not.toBe("reset: old");
    expect(rows[0]).not.toBe(rows[1]);
    // an instant with no countdown leaves its row as painted
    expect(refreshTooltipResets(tip, [LIVE_RESET], NOW).split("\n")[5]).toBe("reset: old");
  });
});

// 2026-11-18 (the owner: a red cross on every model we cannot route). The shape is the live
// report of that morning: the sign-in died on 10 November, the producer kept the last windows,
// and both had rolled over, so Terra read as a live row for eight days.
describe("a ChatGPT report that cannot read the account", () => {
  const AFTER_RESETS = Date.parse("2026-11-18T08:00:00.000Z");
  const report = (extra: Record<string, unknown>) => ({
    chatgpt: {
      fetchedAt: "2026-11-18T07:54:56.831Z",
      models: {
        "5h": { utilization_pct: 100, resets_at: "2026-11-08T22:53:06.000Z" },
        Weekly: { utilization_pct: 17, resets_at: "2026-11-14T02:16:05.000Z" },
      },
      ...extra,
    },
  });
  const usageOf = (budget: unknown) =>
    getModelUsage(
      "openai-codex",
      "openai-codex/gpt-6-terra",
      undefined,
      budget,
      null,
      AFTER_RESETS,
    );

  it("a dead sign-in cannot serve: disconnected, with the re-login in the hover", () => {
    const usage = usageOf(
      report({
        api_key_status: "error",
        error:
          "token expired and refresh failed: oauth refresh HTTP 401 (refresh_token_invalidated)",
      }),
    );
    expect(usage?.disconnected).toBe(true);
    expect(usage?.tooltip).toContain("refresh_token_invalidated");
    expect(usage?.tooltip).toContain("openclaw models auth login --provider openai-codex");
  });

  it("a passing network failure keeps the last windows, until they end", () => {
    const failed = { api_key_status: "error", error: "fetch failed: getaddrinfo EAI_AGAIN" };
    const open = { "5h": { utilization_pct: 100, resets_at: "2026-11-18T09:00:00.000Z" } };
    const usage = usageOf(report({ ...failed, models: open }));
    expect(usage?.disconnected).toBeUndefined();
    expect(usage?.topPct).toBe(100);
    const ended = usageOf(report(failed));
    expect(ended?.disconnected).toBeUndefined();
    expect(ended).toMatchObject({ topPct: 0, unknown: "both" });
  });

  it("a gateway that sends no reason still crosses the row", () => {
    expect(usageOf(report({ api_key_status: "error" }))?.disconnected).toBe(true);
  });

  it("a healthy report is untouched", () => {
    expect(usageOf(report({ api_key_status: "oauth:plus" }))?.disconnected).toBeUndefined();
  });
});

it("clears the spent Claude CLI chip while extra usage is usable and keeps real model cooling", () => {
  const now = Date.parse("2026-12-16T18:30:00Z");
  const budget = {
    claude: { limits: { seven_day: { utilization: 100, resets_at: "2026-12-17T16:00:00Z" } } },
    billingRoutes: { "claude-code": { kind: "subscription", extraUsageUntilMs: now + 60_000 } },
    claudeExtraCooling: ["model:fable"],
  };
  const usage = (provider: string, model: string, at = now) =>
    getModelUsage(provider, `${provider}/${model}`, undefined, budget, null, at);
  expect(usage("claude-code", "claude-opus-5-5")?.exhausted).toBeUndefined();
  expect(usage("claude-code", "claude-fable-5-2")?.exhausted).toBe(true);
  expect(usage("claude-code", "claude-opus-5-5", now + 60_000)?.exhausted).toBe(true);
  expect(usage("anthropic", "claude-opus-5-5")?.exhausted).toBe(true);
});

// FORK 2026-12-22: a Claude window nobody could read was drawn, and told on the hover, as 0 %: a dead
// login read as an account with all its room.
describe("a Claude window nobody could read", () => {
  const WEEK_RESET = "2026-07-30T06:00:00.000Z";
  const FIVE_RESET = "2026-07-26T13:40:00.000Z";
  const usage = (budget: unknown, model = "claude-code/claude-opus-5-5", keyId?: string) =>
    getModelUsage("claude-code", model, keyId, budget, null, NOW);

  it("says no data for a reply without limits, and does not cross the model out", () => {
    const row = usage({ claude: { mode: "subscription", plan: "max" } });
    expect(row).toMatchObject({ unknown: "both", tooltip: "7d: no data" });
    expect(row?.disconnected).toBeUndefined();
    expect(row?.exhausted).toBeUndefined();
  });

  it("keeps the 5-hour reading and says no data for the missing week", () => {
    const row = usage({
      claude: { limits: { five_hour: { utilization: 20, resets_at: FIVE_RESET } } },
    });
    expect(row).toMatchObject({ topPct: 20, unknown: "week", resetIso: FIVE_RESET });
    expect(row?.tooltip.split("\n").slice(0, 2)).toEqual(["5h: 20%", "7d: no data"]);
  });

  it("uses a model's own cap when only the account's week is missing", () => {
    const limits = { scoped: { fable: { utilization: 67, resets_at: WEEK_RESET } } };
    const row = usage({ claude: { limits } }, "claude-code/claude-fable-5-2");
    expect(row).toMatchObject({ bottomPct: 67 });
    expect(row?.unknown).toBeUndefined();
    expect(usage({ claude: { limits } })).toMatchObject({ unknown: "both" });
  });

  it("still shows the account in reserve, and marks only the line without a reading", () => {
    const week = { seven_day: { utilization: 66, resets_at: WEEK_RESET } };
    const row = usage({
      claude: { mode: "subscription" },
      claudeReserves: [
        { label: "second", limits: week },
        { label: "third", limits: { scoped: { fable: { utilization: 100 } } } },
      ],
    });
    expect(row?.unknown).toBe("both");
    expect(row?.reserve?.lines).toEqual([
      { topPct: 0, bottomPct: 66 },
      { topPct: 0, bottomPct: 0, unknown: "both" },
    ]);
    expect(row?.tooltip).toMatch(/in use\n7d: no data\nsecond · reserve\n7d: 66%\n/);
    expect(row?.tooltip).toMatch(/third · reserve\n7d: no data$/);
  });

  it("CONTROL: a week read as 0 % stays 0 %, and a named profile without data stays disconnected", () => {
    const row = usage({ claude: { limits: { seven_day: { utilization: 0 } } } });
    expect(row?.tooltip).toBe("7d: 0%");
    expect(row?.unknown).toBeUndefined();
    expect(usage({ claude: {} }, undefined, "anthropic:work")).toMatchObject({
      disconnected: true,
    });
  });
});

// FORK 2026-12-22: after its reset a full 5-hour window went on reading `5h: 100%`.
describe("a window that has ended since it was read", () => {
  const PAST = "2026-07-26T11:40:00.000Z";
  const NEXT_WEEK = "2026-08-01T09:00:00.000Z";
  const claude = (limits: Record<string, unknown>, model = "claude-code/claude-opus-5-5") =>
    getModelUsage("claude-code", model, undefined, { claude: { limits } }, null, NOW);
  const chatgpt = (models: Record<string, unknown>) =>
    getModelUsage("codex", "codex/gpt-5.6-sol", undefined, { chatgpt: { models } }, null, NOW);

  it("is no 5-hour row any more, and a week with no data", () => {
    const five = { utilization: 100, resets_at: PAST };
    const week = { utilization: 44, resets_at: NEXT_WEEK };
    expect(claude({ five_hour: five, seven_day: week })?.tooltip).toMatch(/^7d: 44%\nreset: /);
    const row = claude({ five_hour: five, seven_day: { ...week, resets_at: PAST } });
    expect(row).toMatchObject({ topPct: 0, bottomPct: 0, unknown: "both" });
    expect(row?.tooltip).toBe("7d: no data");
  });

  it("does not hold a model's own cap against it", () => {
    const limits = {
      seven_day: { utilization: 44, resets_at: NEXT_WEEK },
      scoped: { fable: { utilization: 100, resets_at: PAST } },
    };
    const row = claude(limits, "claude-code/claude-fable-5-2");
    expect(row).toMatchObject({ bottomPct: 44 });
    expect(row?.tooltip).toMatch(/^7d: 44%/);
  });

  it("goes the same way on the ChatGPT row", () => {
    const five = { utilization_pct: 100, resets_at: PAST };
    const week = { utilization_pct: 16, resets_at: NEXT_WEEK };
    const row = chatgpt({ Weekly: week, "5h": five });
    expect(row).toMatchObject({ topPct: 0, bottomPct: 16 });
    expect(row?.tooltip).toMatch(/^7d: 16%\nreset: /);
    const open = { utilization_pct: 9, resets_at: "2026-07-26T13:40:00.000Z" };
    const noWeek = chatgpt({ Weekly: { ...week, resets_at: PAST }, "5h": open });
    expect(noWeek).toMatchObject({ topPct: 9, bottomPct: 0, unknown: "week" });
    expect(noWeek?.tooltip).toMatch(/^5h: 9%\n7d: no data\nreset: 1h 40m/);
  });
});

// FORK 2026-12-22: the numbers of a source that had stopped read as if they were of now.
describe("a figure that was read over an hour ago", () => {
  const RESET = "2026-07-30T06:00:00Z";
  const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
  const rows = (model: string, usage: Record<string, unknown>) =>
    getModelUsage(model.split("/")[0], model, undefined, usage, null, NOW)?.tooltip.split("\n");
  const chatgpt = (fetchedAt: string) => {
    const models = { Weekly: { utilization_pct: 80, resets_at: RESET } };
    return rows("codex/gpt-5.6-sol", { chatgpt: { fetchedAt, models } })?.[0];
  };

  it("says from when it is on the ChatGPT row", () => {
    expect(chatgpt(ago(0.9))).toBe("7d: 80%");
    expect(chatgpt(ago(2))).toMatch(/^7d: 80% \(as of \d\d:\d\d.*\)$/);
    // The page writes the day in the language of the browser.
    expect(chatgpt(ago(30))).toMatch(/^7d: 80% \(as of \D+ \d\d:\d\d.*\)$/);
    // A weekday alone is no date for something three weeks old: 5 July.
    expect(chatgpt(ago(21 * 24))).toMatch(/^7d: 80% \(as of .*\b5\b.* \d\d:\d\d.*\)$/);
  });

  it("says so on the row of the Claude account in use, and takes the gateway's note first", () => {
    const limits = {
      five_hour: { utilization: 20, resets_at: "2026-07-26T13:40:00Z" },
      seven_day: { utilization: 60, resets_at: RESET },
      scoped: { fable: { utilization: 90, resets_at: RESET } },
    };
    const claude = (extra: Record<string, unknown>, model = "claude-code/claude-opus-5") =>
      rows(model, { claude: { limits, ...extra } })?.slice(0, 2);
    expect(claude({ fetchedAt: ago(0.9) })).toEqual(["5h: 20%", "7d: 60%"]);
    const asOf = [
      expect.stringMatching(/^5h: 20% \(as of \d\d:\d\d.*\)$/),
      expect.stringMatching(/^7d: 60% \(as of \d\d:\d\d.*\)$/),
    ];
    expect(claude({ fetchedAt: ago(2) })).toEqual(asOf);
    expect(claude({ fetchedAt: ago(2) }, "claude-code/claude-fable-5-2")?.[1]).toMatch(
      /^7d fable: 90% \(as of /,
    );
    const notes = { five_hour: "read 09:10", seven_day: "read 09:10" };
    expect(claude({ notes })).toEqual(["5h: 20% (read 09:10)", "7d: 60% (read 09:10)"]);
  });
});

describe("app.ts and a window nobody could read", () => {
  // app.ts is a browser entry with no exports: its code is lifted from the source and run.
  const APP = readFileSync(path.join(__dirname, "app.ts"), "utf8");
  const run = (source: string, scope: Record<string, unknown>): unknown => {
    const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
    const fn = runInThisContext(`(function (${Object.keys(scope).join(", ")}) {\n${js}\n})`);
    return (fn as (...args: unknown[]) => unknown)(...Object.values(scope));
  };
  const lift = (from: string, to: string): string => {
    const at = APP.indexOf(from);
    expect(at, `${from} moved or was renamed`).toBeGreaterThan(0);
    return APP.slice(at, APP.indexOf(to, at) + to.length);
  };
  const fills = (usage: ModelUsageInfo): string[] => {
    const source = lift("function renderUsageBarsOnly(", "\n}\n");
    const draw = run(`${source}\nreturn renderUsageBarsOnly;`, { esc: (s: string) => s }) as (
      u: ModelUsageInfo,
    ) => string;
    return [...draw(usage).matchAll(/usage-bar-fill" style="([^"]*)"/g)].map((m) => m[1]);
  };
  const DASHES = /^width:100%;background:repeating-linear-gradient\(/;

  it("draws an unknown bar as dashes, not as an empty 0 % bar", () => {
    const base = { topPct: 20, bottomPct: 0, tooltip: "" };
    const [top, week] = fills({ ...base, unknown: "week" });
    expect(top).toBe("width:20%;background:#4ade80");
    expect(week).toMatch(DASHES);
    expect(fills({ ...base, topPct: 0, unknown: "both" })).toEqual([
      expect.stringMatching(DASHES),
      expect.stringMatching(DASHES),
    ]);
    expect(fills(base)[1]).toBe("width:0%;background:#f59e0b");
    const [premium, chat] = fills({ ...base, topPct: 0, bottomPct: 20, unknown: "top" });
    expect(premium).toMatch(DASHES);
    expect(chat).toBe("width:20%;background:#f59e0b");
  });

  it("draws the unknown line of one subscription and the bars of the other", () => {
    const lines = [{ topPct: 0, bottomPct: 66 }];
    const drawn = fills({
      topPct: 0,
      bottomPct: 0,
      tooltip: "",
      unknown: "both",
      reserve: { topPct: 0, bottomPct: 66, resetIsos: [null], lines },
    });
    expect(drawn.slice(0, 2)).toEqual([
      expect.stringMatching(DASHES),
      expect.stringMatching(DASHES),
    ]);
    expect(drawn.slice(2)).toEqual(["width:0%;background:#4ade80", "width:66%;background:#f59e0b"]);
  });

  describe("the rate-limit headers of an answer", () => {
    const week = { utilization: 80, resets_at: "2026-07-30T06:00:00Z" };
    const fold = (claude: Record<string, unknown>, rateLimit: Record<string, number>) => {
      const source = lift("if (p.data.rateLimit && budgetUsageData?.claude) {", "\n        }\n");
      run(source, {
        p: { data: { rateLimit } },
        budgetUsageData: { claude },
        bpDebug: vi.fn(),
        updateBudgetPanel: vi.fn(),
        foldRateLimitHeaders: (c: Record<string, unknown>, r: unknown) =>
          foldRateLimitHeaders(c, r, NOW),
      });
      return claude.limits;
    };

    it("change the windows they name and no other", () => {
      const five = { utilization: 12, resets_at: null };
      expect(fold({}, { h5: 12 })).toEqual({ five_hour: five });
      expect(fold({ limits: { seven_day: week } }, { h5: 12 })).toEqual({
        five_hour: five,
        seven_day: week,
      });
      expect(fold({ limits: { seven_day: week } }, { d7: 81 })).toEqual({
        seven_day: { ...week, utilization: 81 },
      });
      // The first hours of a new week: 0 is a reading.
      expect(fold({ limits: { seven_day: week } }, { d7: 0 })).toEqual({
        seven_day: { ...week, utilization: 0 },
      });
    });

    it("do not get the reset of a window that has ended", () => {
      const ended = { utilization: 100, resets_at: "2026-07-26T11:40:00Z" };
      expect(fold({ limits: { five_hour: ended } }, { h5: 3 })).toEqual({
        five_hour: { utilization: 3, resets_at: null },
      });
    });

    it("are of now, whatever the time of the report they are laid over", () => {
      const claude = {
        fetchedAt: "2026-07-26T09:00:00Z",
        limits: { five_hour: { utilization: 10, resets_at: null }, seven_day: week },
        notes: { five_hour: "read 09:10" },
      };
      fold(claude, { h5: 12, ts: NOW });
      const model = "claude-code/claude-opus-5";
      const row = getModelUsage("claude-code", model, undefined, { claude }, null, NOW);
      expect(row?.tooltip).toMatch(/^5h: 12%\n7d: 80% \(as of /);
    });

    it("do not go over a report that was read after them", () => {
      const claude = { fetchedAt: "2026-07-26T12:00:00Z", limits: { seven_day: week } };
      expect(fold(claude, { d7: 30, ts: NOW - 60_000 })).toEqual({ seven_day: week });
      expect(fold(claude, { d7: 81, ts: NOW + 60_000 })).toMatchObject({
        seven_day: { utilization: 81 },
      });
    });
  });
});
