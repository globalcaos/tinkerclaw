/**
 * Relative cost per model — the SINGLE source for "what does one Mtok of output
 * from this model actually cost", shared by the gateway and the browser.
 *
 * WHY THIS FILE EXISTS: the number lived in exactly two places that could not see
 * each other — `cfg.agents.defaults.models[key].relCost` on the gateway side and
 * `EEG_COST_TABLE` in tinker-ui/src/panels/eeg-trace.ts in the browser. Two
 * sources for one number is drift with a delay fuse: re-price a model in one and
 * the other keeps arguing from last month's invoice. The table below is the
 * authority; every other surface reads it.
 *
 * Browser-safe and dependency-free ON PURPOSE, exactly like ./quota-window.ts:
 * `src/shared` is the proven client+server home (tinker-ui/vite.config.ts opens
 * server.fs.allow for it). No node:* imports, no gateway types, no hidden clock —
 * both sides must be able to import this module unchanged.
 *
 * ⚠ ORDER IS LOAD-BEARING — THE ROWS ARE A SEQUENCE, NOT A SET. `relCostFor`
 * walks REL_COST_TABLE top-down and returns the FIRST regex that matches, so a
 * specific row must always sit ABOVE the generic row that would also claim its
 * id. Sorting this array, or appending a broad pattern in the middle, silently
 * re-prices models with no test-free way to notice: `nex-n2-mini` under a
 * hoisted `/nex-n2/` draws 10x too thick, and `claude-opus-5-fast` under a
 * hoisted `/opus/` understates a CASH route by 224x. The rows below were moved
 * here VERBATIM from EEG_COST_TABLE, in their original order, comments included —
 * several of those comments ARE the record of an order bug already paid for once.
 *
 * UPDATE RULE, so the next editor does not have to re-derive it: a NEW row goes
 * ABOVE the generic family row that would otherwise claim its id — never appended
 * at the end, never sorted into place. Then pin it in rel-cost-table.test.ts with
 * its full ORDERED claimant list, not just its price. Several ids already have
 * two, three and four claimants (`github-copilot/gpt-5.5` has four, spanning
 * 187×), so "the value is right today" is not evidence the order is right.
 *
 * STILL SPLIT, ON PURPOSE — do not close the drift ticket on this file alone:
 *   1. DONE 2026-09-23: tinker-ui/src/panels/eeg-trace.ts's EEG_COST_TABLE is now a
 *      re-export of REL_COST_TABLE. By then the copy had drifted on 24 rows (it had
 *      no gpt-6-sol / gpt-6-luna seat row at all, so the chart drew them at 2.58).
 *   2. The ~54-line "Cost model" basis block above that table (eeg-trace.ts:192-245
 *      — the €0.0893 measured Anthropic unit, the Copilot ×0.5571 allowance factor,
 *      why prepaid amortizes and metered does not) is deliberately NOT copied here.
 *      Duplicating the derivation while eeg-trace.ts still holds it would recreate
 *      the very two-sources defect this module exists to end. The rewire wave must
 *      MOVE that block, not copy it.
 *   3. The gateway still reads cfg.agents.defaults.models[key].relCost, present on
 *      0 of 39 entries, so the 1.5× cost veto stays inert until it reads this.
 */
// ─── SUBSCRIPTION SEATS — MEASURED, ONE METHOD FOR EVERY VENDOR (2026-09-23) ───
// The owner reported that the token cost of the OpenAI models was miscalculated.
// The report was right. Until today EVERY prepaid row was `0.0893 × (sticker ÷ $10)`,
// where 0.0893 was the ANTHROPIC Max 20x unit — so the ChatGPT seat was priced as if it
// returned exactly as many tokens per euro as Max 20x. Nobody had measured it. And the
// Anthropic unit itself was measured with an `output + 0.2·input` blend that counts a
// CACHE READ at 20% of an output token, when the list price of a cache read is 10% of
// INPUT — i.e. ~2% of output. Cache reads are ~95% of our input, so the blend inflated
// the seat's list value ~3× and drew every Claude circle ~2.5× too far LEFT.
//
// THE METHOD, now identical for both seats (scripts/measure-seat-burn.py re-runs it):
//   1. Read the seat's own WEEKLY meter (`budget.usage`: Claude `seven_day`, ChatGPT
//      `Weekly`) and the window it covers (resets_at − 7 days).
//   2. Sum every turn that seat served inside that window — laptop AND Goku, which
//      shares both credentials — priced at each model's API LIST rate: input, cache
//      read = 0.05× or 0.1× input, cache write = 1.25× input (2× for 1-hour TTL), output.
//   3. list-$ burned ÷ meter % = the list value of ONE FULL WEEK of that seat.
// Step 2's weighting is the vendor's OWN drain rate, not our guess: OpenAI's Codex
// credit card prices Sol at 100 / 10 / 500 credits per Mtok input / cached / output —
// exactly the API ratio (learn.chatgpt.com, read 2026-09-23). Anthropic publishes no
// drain rate; list cost is the working assumption, and the one ccusage-style tools use.
//
// MEASURED 2026-09-23 ~13:00 UTC:
//   · Claude Max 20x — `seven_day` 59% since 2026-09-17 16:00 UTC; burn $1,594.79
//     (laptop $1,563.12 + Goku $31.67; ~96% Opus/Fable) → $2,703 of list value / week.
//   · ChatGPT Plus — `Weekly` 16% since 2026-09-21 10:00 UTC; burn $14.39 (151 Sol +
//     10 Luna turns, laptop only — Goku drew none) → $89.9 / week.
//   · RE-MEASURED 2026-10-10 ~16:48 UTC (full re-measure of every number): Claude Max 20x
//     seat — `seven_day` 67%; burn since the CLI moved to that account
//     (2026-10-09 10:45 UTC, so the meter's first ~19 h of window are NOT in the sum)
//     $2,109.78 (Opus 5.5 $1,829.60 · Sonnet 5.5 $244.63 · Haiku $28.17 · Fable $7.38),
//     laptop only → $3,149 / week. Replaces the 09-23 $2,703. Same direction as before:
//     a lower bound, so the multiple below is too.
// BOTH ARE LOWER BOUNDS ON THE CEILING, so the prices they imply are UPPER bounds:
// anything else on the same account (claude.ai chats; ChatGPT "Work" agent runs, which
// share the Codex pool) moved the meter without appearing in our transcripts. The
// ChatGPT figure also rests on $14 of burn and an integer 16% (±3%).
//
// WHAT THE NUMBERS SAY, at 100% of the weekly cap — € of list value per € of fee:
//   Claude Pro 34× · Max 5x 34× · Team Premium 27× · Max 20x 68×   (2026-10-10; was 29/29/23/59)
//   ChatGPT Plus 31× · Business 25× · Pro 5x 31× · Pro 10x 31× · Pro 25x 31×   (2026-12-26, measured
//   Pro 500 week; was 19/16/19/19/19 from the 09-23 Plus sample)
//   (until DevDay 2026-09-29 Pro 200 was 20× → 39×; now no OpenAI tier beats Plus per €)
// So the ChatGPT circles move RIGHT, not left: the Plus seat returns a third of what the
// table assumed per euro. Per the SAME measurement Claude also moves right (~2.5×) —
// the fix is to both bases at once, because mixing a corrected OpenAI rate with the
// uncorrected Anthropic one would re-create the 2026-08-12 43× inversion.
//
// TIER LADDERS are the vendors' published multiples of their base plan (claude.com/
// pricing and support.claude.com "What is the Max plan", chatgpt.com/codex/pricing,
// all read 2026-09-23). Anthropic states its multiples PER 5-HOUR SESSION; the weekly
// cap is only said to exist, so scaling the measured Max 20x week by 5/20 or 1/20 is an
// assumption, stated here once. Team Premium is "5× a Standard seat" and Standard is
// only "more than Pro" — taking Standard = Pro makes €125 the DEAREST reading of Team.
// Fees are the $ stickers read as € (the owner's own landmarks: 20 / 100 / 125 / 200), the
// same $/€ smear the metered rows already carry; VAT is not in them.

/** Weeks in a month, for turning a weekly quota into a month's worth of fee. */
export const WEEKS_PER_MONTH = 52 / 12;

/** The utilisation our OWN seats are drawn at (2026-08-13: assume an average of
 *  75% usage). The chart's plan-tier waypoints are drawn at 100%, by definition. */
export const PLAN_UTIL = 0.75;

export type SeatVendor = "anthropic" | "openai";

export interface SeatMeasurement {
  /** The plan we actually hold on this vendor. */
  plan: string;
  /** Its nominal monthly fee (the $ sticker read as €). */
  feeEur: number;
  /** Its published multiple of the vendor's base plan (Pro / Plus = 1). */
  quotaMult: number;
  /** $ of API list value one FULL week of this seat buys — measured, see above. */
  weeklyListUsd: number;
}

export const SEAT_MEASURED: Readonly<Record<SeatVendor, SeatMeasurement>> = {
  anthropic: { plan: "Max 20×", feeEur: 200, quotaMult: 20, weeklyListUsd: 2109.78 / 0.67 },
  // FORK 2026-12-11: the ChatGPT seat is Pro 500 since 2026-12-08 (meter plan "promax"). Its first Pro week is now
  // MEASURED, replacing the extrapolation (Plus week x 25 = $2,248). The meter read `Weekly` 100% (limit reached)
  // at 2026-12-11 09:31 UTC for the window 2026-12-08 15:07:40 UTC (resets_at 12-15 15:07:40 minus 7 d). Burn in
  // that window, at API list: Pi gateway transcripts $3,503.20 (Sol 6.2 $2,144.18, Astra 6.2 $1,059.42, Terra 6.1
  // $299.20, Luna 5.6 $0.40) + Pi Codex CLI $134.15 (Sol 6.2 $133.01, Sol 5.6 $1.14); Spark and Goku served none.
  // $3,637.35 / 1.00 = one full Pro week, 1.62x the extrapolation (Pro 500 returns ~40x Plus, not the published 25x,
  // or the 09-23 Plus sample was low). Still a lower bound: chatgpt.com use on the same account is not in the sum.
  // 2026-12-26 04:51:42 UTC. $746.90 at 21% since Dec 25 22:54:03 UTC, or $3,556.67/week.
  // At 04:28 the same window gave $727.06 / 20% = $3,635.30. Previous week sampled Dec 11: $3,637.35.
  // Astra 6.3 costs $8/$0.40/$40 per million fresh input, cached input and output tokens.
  openai: { plan: "Pro 25×", feeEur: 500, quotaMult: 25, weeklyListUsd: 746.9 / 0.21 },
};

export interface SeatTier {
  vendor: SeatVendor;
  /** The waypoint tag: plan name + monthly commitment, as short as it goes. */
  tag: string;
  feeEur: number;
  /** Published multiple of the vendor's base plan. */
  quotaMult: number;
  /** One line of provenance for the hover. */
  note: string;
}

export const SEAT_TIERS: readonly SeatTier[] = [
  { vendor: "anthropic", tag: "Pro €20", feeEur: 20, quotaMult: 1, note: "base plan" },
  {
    vendor: "anthropic",
    tag: "Max 5× €100",
    feeEur: 100,
    quotaMult: 5,
    note: "5× Pro per session",
  },
  {
    vendor: "anthropic",
    tag: "Team €125",
    feeEur: 125,
    quotaMult: 5,
    note: "Team Premium seat, monthly billing; 5× a Standard seat, Standard taken = Pro",
  },
  {
    vendor: "anthropic",
    tag: "Max 20× €200",
    feeEur: 200,
    quotaMult: 20,
    note: "20× Pro per session — our seat",
  },
  { vendor: "openai", tag: "Plus €20", feeEur: 20, quotaMult: 1, note: "base plan" },
  {
    vendor: "openai",
    tag: "Business €25",
    feeEur: 25,
    quotaMult: 1,
    note: "standard Business seat, monthly; same limits as Plus",
  },
  { vendor: "openai", tag: "Pro 5× €100", feeEur: 100, quotaMult: 5, note: "Pro 100: 5× Plus" },
  // FORK 2026-09-30: GPT models now come in several subscriptions, one at 500€ a month.
  // DevDay 2026-09-29: Pro 500 launched at 25× Plus, and Pro 200 fell from
  // 20× to 10× for new subscribers (existing ones keep 20× through 2026-10-29). Sources:
  // thenextweb.com, engadget.com, nerdschalk.com, read 2026-09-30 (chatgpt.com and
  // help.openai.com answer 403 to a fetcher). Every personal tier is now exactly 1× Plus's
  // allowance per €, so they all land on ONE waypoint; only Business is dearer per token.
  {
    vendor: "openai",
    tag: "Pro 10× €200",
    feeEur: 200,
    quotaMult: 10,
    note: "Pro 200: 10× Plus from 2026-10-30 (was 20×; existing subscribers keep 20× through 10-29)",
  },
  {
    vendor: "openai",
    tag: "Pro 25× €500",
    feeEur: 500,
    quotaMult: 25,
    note: "Pro 500 (DevDay 2026-09-29): 25× Plus, the only tier with Astra Ultrafast in Codex — our seat since 2026-12-08",
  },
];

/** € of API list value one € of fee buys on a tier of `vendor`, at utilisation `util`. */
export function seatValueMultiple(
  vendor: SeatVendor,
  tier: { feeEur: number; quotaMult: number },
  util = 1,
): number {
  const m = SEAT_MEASURED[vendor];
  const weekly = (m.weeklyListUsd / m.quotaMult) * tier.quotaMult;
  return (weekly * WEEKS_PER_MONTH * util) / tier.feeEur;
}

/** Effective €/Mtok output on OUR seat of `vendor`, at PLAN_UTIL, for a model whose list
 *  output price is `listOut` $/Mtok. Every prepaid row below is this, never a literal. */
export function seatRelCost(vendor: SeatVendor, listOut: number): number {
  return listOut / seatValueMultiple(vendor, SEAT_MEASURED[vendor], PLAN_UTIL);
}

export const REL_COST_TABLE: { modelMatch: RegExp; relCost: number }[] = [
  // ── GitHub Copilot Pro+ — PREPAID at a PUBLISHED allowance ──
  // FORK 2026-08-15: revise the models whose EEG trace is thicker than Fable's. On 2026-08-12 these rows were moved to RAW vendor sticker because Copilot
  // switched to token billing on 2026-06-01. That was half right: Copilot bills tokens,
  // but Pro+ is still a **subscription with an included allowance** — $39/mo carrying
  // **$70 of AI credits** (7,000 credits at $0.01; docs.github.com plans + billing).
  // Treating it as pure cash put the whole block at the 40px cap, implying Copilot was
  // the dearest thing we can run. It is not: inside the allowance you pay $39 for $70
  // of sticker value, an officially-stated conversion of **39/70 = 0.5571×**.
  // So: relCost = published sticker × 0.5571. No measurement, no invention — both
  // numbers come off GitHub's own pages. (Past the allowance you pay list; our Copilot
  // burn is ~3 turns in 30 days, i.e. deep inside it, so 0.5571 is the live factor.)
  //
  // ⚠ PROSPECTIVE ROWS — the owner 2026-08-15: **we do not hold a Copilot Pro+
  // subscription.** These models are on the panel to show management what buying one
  // would get us and whether it is worth it. So the number to draw is what a token
  // WOULD cost if we bought the plan (sticker × 0.5571), which is what these are — but
  // nothing here is live spend, and the EEG will never paint one of these traces
  // because the models are not routable today.
  //
  // AND THE THING MANAGEMENT WILL ASK: GitHub applies **NO MARKUP**. Its per-token
  // prices are IDENTICAL to each model's own vendor — verified 13 of 14 price triples
  // (input / cache-read / output) against Anthropic, OpenAI, Google and xAI on
  // 2026-08-15; the sole exception is Grok-4.5's cache-read, $0.50 on Copilot against
  // xAI's $0.30. Copilot rows draw thick NOT because GitHub overcharges but because our
  // baseline is a far deeper discount: Pro+ returns ~1.79x its fee in list value,
  // Anthropic Max 20x returns ~30x — an **18x gap in value-per-euro**. Same tokens,
  // same list price, very different plan.
  // DeepInfra bills these direct routes at its own rate, even when a cheaper
  // seller offers the same model on OpenRouter. Verified 2026-12-24.
  { modelMatch: /^deepinfra\/moonshotai\/kimi-k3$/i, relCost: 14.25 },
  { modelMatch: /^deepinfra\/moonshotai\/kimi-k2\.6$/i, relCost: 3.5 },
  { modelMatch: /^deepinfra\/moonshotai\/kimi-k2\.7-code$/i, relCost: 3.4 },
  { modelMatch: /^deepinfra\/qwen\/qwen3\.8-27b$/i, relCost: 1.875 },
  { modelMatch: /^deepinfra\/zai-org\/glm-5\.3$/i, relCost: 2.5 },
  { modelMatch: /^deepinfra\/zai-org\/glm-5\.3-flash$/i, relCost: 0.5 },
  { modelMatch: /^deepinfra\/zai-org\/glm-5\.2$/i, relCost: 1.8 },
  { modelMatch: /^deepinfra\/zai-org\/glm-5\.1$/i, relCost: 3.5 },
  { modelMatch: /^deepinfra\/deepseek-ai\/deepseek-v4-pro-0813$/i, relCost: 2.6 },
  { modelMatch: /^deepinfra\/deepseek-ai\/deepseek-v4-flash-0731$/i, relCost: 0.18 },
  { modelMatch: /^deepinfra\/deepseek-ai\/deepseek-v4\.1-flash$/i, relCost: 0.42 },
  { modelMatch: /^deepinfra\/deepseek-ai\/deepseek-v4\.1-flash-1017$/i, relCost: 0.294 },
  { modelMatch: /^deepinfra\/deepseek-ai\/deepseek-v4-flash-vision-exp$/i, relCost: 0.6468 },
  { modelMatch: /^deepinfra\/minimaxai\/minimax-m3$/i, relCost: 1.1 },
  { modelMatch: /^deepinfra\/tencent\/hy3$/i, relCost: 0.53 },
  { modelMatch: /^deepinfra\/xiaomimimo\/mimo-v2\.6-pro$/i, relCost: 0.783 },
  { modelMatch: /^deepinfra\/nvidia\/nvidia-nemotron-3\.5-super-vl$/i, relCost: 0.5 },
  { modelMatch: /^deepinfra\/ibm-granite\/granite-4\.2-8b$/i, relCost: 0.25 },
  { modelMatch: /^deepinfra\/tencent\/hy4$/i, relCost: 2.501 },
  { modelMatch: /^deepinfra\/thinkingmachines\/inkling-2-small$/i, relCost: 1 },
  { modelMatch: /^deepinfra\/thinkingmachines\/inkling-2-mini$/i, relCost: 0.3 },
  // Standard OpenAI output rates per million tokens, checked 2026-12-27
  // against developers.openai.com/api/docs/models/{o3,gpt-4.1,gpt-4o}.
  { modelMatch: /^openai\/o3$/i, relCost: 8 },
  { modelMatch: /^openai\/gpt-4\.1$/i, relCost: 8 },
  { modelMatch: /^openai\/gpt-4o$/i, relCost: 10 },
  // GPT-5.4 comparison at standard API rates. No change to the Codex subscription.
  { modelMatch: /^(?:openrouter\/)?openai\/gpt-5\.4$/i, relCost: 15 },
  { modelMatch: /^openrouter\/tencent\/hy4\.1-flash$/i, relCost: 0.1405 },
  // M365 Copilot Think Deeper — a SEAT ($30/user/month, company tenant), not metered. ESTIMATE
  // 2026-09-23: amortised like the ChatGPT seat on the GPT-5.6 Sol list it most likely runs
  // ($20 out short-ctx → 0.0893 × 2). Anchored `^copilot/` so no github-copilot row claims it.
  // 2026-09-23: follows the MEASURED ChatGPT seat now (was 0.1786 on the borrowed unit).
  { modelMatch: /^copilot\/copilot-think/i, relCost: seatRelCost("openai", 20) },
  { modelMatch: /github-copilot\/.*fable/i, relCost: 27.86 }, // $50
  { modelMatch: /github-copilot\/.*opus/i, relCost: 13.93 }, // $25
  { modelMatch: /github-copilot\/.*5\.6-sol/i, relCost: 5.57 }, // $10 promo through 2026-09-03 (GitHub docs 2026-08-28; was $30 / 16.71)
  { modelMatch: /github-copilot\/.*gpt-5\.5/i, relCost: 16.71 }, // $30
  { modelMatch: /github-copilot\/.*5\.6-terra/i, relCost: 6.69 }, // $12
  { modelMatch: /github-copilot\/.*gpt-5\.4(?!-mini|-nano)/i, relCost: 8.36 }, // $15
  { modelMatch: /github-copilot\/.*sonnet-5(?!\.)/i, relCost: 5.57 }, // $10
  { modelMatch: /github-copilot\/.*sonnet/i, relCost: 8.36 }, // $15
  { modelMatch: /github-copilot\/.*5\.6-luna/i, relCost: 0.67 }, // $1.20
  { modelMatch: /github-copilot\/.*gemini.*pro/i, relCost: 6.69 }, // $12
  // GitHub docs 2026-08-28: 3.6/3.7 Flash promo $0.75/$3.75 through 2026-12-31.
  // The $7.50 / $9 rows were last year's stickers. 3.75 × 0.5571 = 2.09.
  { modelMatch: /github-copilot\/.*gemini-3\.[678].*flash/i, relCost: 2.09 }, // $3.75 promo (3.6/3.7/3.8 through 2026-12-31)
  { modelMatch: /github-copilot\/.*gemini.*flash/i, relCost: 5.01 }, // 3.5 Flash $9
  { modelMatch: /github-copilot\/.*haiku/i, relCost: 2.79 }, // $5
  { modelMatch: /github-copilot\/.*gpt-5\.4-mini/i, relCost: 2.51 }, // $4.50
  { modelMatch: /github-copilot\/.*gpt-5-mini/i, relCost: 1.11 }, // $2
  { modelMatch: /github-copilot\/.*gpt-5\.3-codex/i, relCost: 7.8 }, // $14
  { modelMatch: /github-copilot\/.*gpt-5\.2/i, relCost: 7.8 }, // $14
  { modelMatch: /github-copilot\/.*gpt-5\.1/i, relCost: 5.57 }, // $10
  { modelMatch: /github-copilot\/.*gpt-5(?!\.)/i, relCost: 5.57 }, // $10
  { modelMatch: /github-copilot\/.*gpt-4\.1/i, relCost: 4.46 }, // $8
  { modelMatch: /github-copilot\/.*gpt-4o/i, relCost: 5.57 }, // $10
  { modelMatch: /github-copilot\/.*grok/i, relCost: 3.34 }, // $6
  { modelMatch: /github-copilot\//i, relCost: 6.69 }, // unknown copilot model ($12-class)

  // ── OpenRouter, METERED (2026-08-04) ──
  // These are the only models on the panel billed in REAL CASH per token — there
  // is no subscription to amortize, so relCost is the sticker output $/Mtok
  // verified against the live /v1/models endpoint on 2026-08-04, with NO ÷4.65.
  // That is why Kimi K3 draws THICKER than Opus: an Opus token is prepaid inside
  // the Max 20x plan, a Kimi token is money leaving the account. The widths are
  // telling the truth about spend, which is the whole point of the column.
  // Must precede the bare-family rules below so nothing generic claims them.
  // Prices re-read from the vendors' own pages 2026-08-12 (NOT from our telemetry).
  // FORK 2026-08-13 — RE-VERIFIED against the OpenRouter **API** (`/api/v1/models`),
  // not its web pages or a search summary. Three of five were wrong, including one I
  // introduced the day before by pricing a brokered model from the LAB's page:
  //   kimi-k3   14   → 15     (OR charges $3/$15, identical to Moonshot first-party;
  //                            the "$2.80/$14" read off the model page was not the
  //                            price actually billed)
  //   glm-5.2   4.4  → 1.98   (4.4 was Z.ai's OWN $1.40/$4.40 — we route through
  //                            OpenRouter, which charges $0.63/$1.98. 2.22× overstated)
  //   deepseek  0.144→ 0.18   (OR charges $0.08/$0.18, not the $0.072/$0.144 listed)
  // qwen3.8 and qwen3.7 verified EXACT. Re-verify with:
  //   curl -s https://openrouter.ai/api/v1/models | jq '.data[]|select(.id=="z-ai/glm-5.2").pricing'
  // RE-CHECKED 2026-08-15 against the same API. **Two of five moved in 48 hours** —
  // these are live marketplace prices, not stable literals:
  //   glm-5.2      1.98 → 1.452  (-27%)
  //   deepseek     0.18 → 0.28   (+56% — the rise DeepSeek's own docs warned about;
  //                               it now matches their first-party $0.14/$0.28)
  // qwen3.8, qwen3.7 and kimi unchanged. Anything frozen here is wrong within days;
  // re-run the curl above before trusting these.
  // RE-CHECKED 2026-08-17 → glm-5.2 1.452 → 2.42, deepseek-v4-pro 0.87 → 3.96.
  // RE-CHECKED 2026-08-18 → glm-5.2 2.42 → 3.15 (+30% out, while INPUT fell 0.76 →
  //   0.50). Three moves in four days on one model, in both directions: GLM's routed
  //   price is the most volatile figure on this panel. Everything else held exactly.
  // RE-CHECKED 2026-08-19 → glm-5.2 3.15 → 3.036 (−3.6% out; input 0.50 → 0.966).
  // ── OpenRouter catalog rows (FORK 2026-08-15: add all of them, as a
  //    benchmark of how well our routes do). Metered $/Mtok-OUTPUT, every figure
  //    read off the live /api/v1/models endpoint, never off a price page.
  //    SPECIFIC ROWS MUST STAY ABOVE the generic /kimi/, /glm/, /deepseek.*flash/
  //    rows below — regex order decides, and the generic rows misprice these by up
  //    to 6× (a K2.6 dot priced as a K3 dot is a lie the chart cannot walk back).
  // 2026-12-05 arrivals, OpenRouter live list $/Mtok in/out; above the generic /glm/ and /minimax/ rows.
  { modelMatch: /glm-5\.4/i, relCost: 2 }, // Thinking Machines fp4 $0.24/$2 on 2026-12-27, up from $1 output.
  { modelMatch: /minimax-m4/i, relCost: 3.1 }, // $0.80/$3.10 MiniMax, the only seat
  { modelMatch: /qwen4-max/i, relCost: 4.275 }, // $1.425/$4.275 Alibaba, the only seat
  { modelMatch: /qwen4-35b/i, relCost: 0.144 }, // re-checked 2026-12-09 live endpoints. $0.024/$0.144 Darkbloom int4 cheapest, 100% uptime (was PrimeIntellect $0.18, -20%; PrimeIntellect fp8 now second). Earlier: re-checked 2026-12-08 $0.03/$0.18 PrimeIntellect (was $0.36, -50%). Earlier: $0.06/$0.36
  { modelMatch: /ernie-5\.5-flash/i, relCost: 1.13 }, // $0.28/$1.13 Baidu, the only seat (2026-12-07)
  { modelMatch: /^deepinfra\/inclusionai\/ling-3\.3-flash$/i, relCost: 0.9 }, // DeepInfra $0.30/$0.90
  { modelMatch: /^openrouter\/moonshotai\/kimi-k3\.2-flash$/i, relCost: 1.2 }, // Moonshot AI, comparison only
  { modelMatch: /ling-3\.2-flash/i, relCost: 0.9 }, // $0.30/$0.90 DeepInfra, the only seat (2026-12-08)
  { modelMatch: /ling-3\.2-air/i, relCost: 1.0 }, // $0.50/$1.00 Featherless, the only seat
  { modelMatch: /qwen3\.8-2\.4t/i, relCost: 6.0 }, // $2.000/$6.000
  // FORK 2026-08-18: added with the model itself. No generic /qwen/ row exists, so
  // without this the 27B would have fallen through to EEG_DEFAULT_REL_COST (2.58)
  // and drawn 19% thin — the "dot with no cost row" failure the block above warns of.
  { modelMatch: /qwen3\.8-27b/i, relCost: 1.05 }, // re-checked 2026-11-19 live endpoints. $0.175/$1.05 StreamLake cheapest, 100% uptime (was Chutes $0.039/$1.25, -16%; Chutes $1.25 next). Earlier: re-checked 2026-10-26 live endpoints. $0.039/$1.25 Chutes fp8 cheapest healthy seat (was Tenstorrent $0.02/$0.50, +150%: Tenstorrent now reports status -5 and 0% uptime, so it is not buyable; Near AI $1.35 next). Earlier: re-checked 2026-10-16 live endpoints. $0.02/$0.50 Tenstorrent fp4 cheapest (was Chutes $0.039/$1.25, -60%). Earlier: re-checked 2026-10-14 live endpoints. $0.039/$1.25 Chutes cheapest (was Near AI $0.04/$1.35, -7%; DeepInfra, our route, unchanged at $1.875).
  { modelMatch: /deepseek-v4-pro-0813/i, relCost: 1.7424 }, // 2026-12-26 Alibaba $0.5808/$1.7424 for the same off-peak window. Peak output $3.4848. Previously: re-checked 2026-11-26 live endpoints. $0.66/$1.98 StreamLake and DeepSeek cheapest healthy seats: Baidu gone (was $0.396, +400%). Earlier: re-checked 2026-11-21 live endpoints. $0.132/$0.396 Baidu fp8 cheapest, 100% uptime (was StreamLake and DeepSeek $0.66/$1.98, -80%: Baidu lists the model again). Earlier: re-checked 2026-11-04 live endpoints. $0.66/$1.98 StreamLake and DeepSeek cheapest output seat (was Sail Research $0.45/$0.80, +147%: Sail Research now lists $1.35/$2.40; Ionstream $0.37/$2.93; Wafer $0.115/$4.60; DeepInfra, our route, $1.30/$2.60). Earlier: re-checked 2026-10-26 live endpoints. $0.45/$0.80 Sail Research fp4 cheapest (was Baidu $0.132/$0.396, +102%: Baidu is back at its $3.96 list; StreamLake and DeepSeek $1.98; DeepInfra, our route, $1.30/$2.60). Earlier: re-checked 2026-10-24 live endpoints. $0.132/$0.396 Baidu fp8 cheapest (was Sail Research $0.45/$0.80, -50%: Baidu is back on its promo, may revert; Sail Research unchanged; DeepSeek and StreamLake $1.98). Earlier: re-checked 2026-10-23 live endpoints. $0.45/$0.80 Sail Research fp4 cheapest (was Sail Research $0.896/$0.582, +37%; DeepInfra, our route, $1.30/$2.60). Earlier: re-checked 2026-10-19 live endpoints. $0.896/$0.582 Sail Research fp4 cheapest (was Baidu $0.133/$0.40, +45%: Baidu's promo ended and it is back at the $3.96 list; DeepInfra, our route, $1.30/$2.60). Earlier: re-checked 2026-10-18 live endpoints. $0.133/$0.40 Baidu fp8 cheapest (was Baidu $0.249/$0.748, -47%; Baidu promo deepened, may revert). Earlier: re-checked 2026-10-17 live endpoints. $0.249/$0.748 Baidu fp8 cheapest (was StreamLake $0.66/$1.98, -62%); Baidu is an 81% promotional discount off $3.96 list, healthy 100% uptime, so it may revert. Earlier: re-checked 2026-10-03 live endpoints. $0.66/$1.98 StreamLake and DeepSeek cheapest live seats (was $0.396 Baidu, which now charges $3.96; Ionstream lists $1.48 but reports status -2, down, so it is not a buyable price). OR list $0.66/$1.98.
  { modelMatch: /deepseek.*v4-pro/i, relCost: 1.5069 }, // 2026-12-26 Relace $0.89/$1.5069. Previously: re-checked 2026-10-26 live endpoints. $0.90/$1.50 Relace fp4 cheapest, 100% uptime (was Baidu $0.2079/$0.4157, +261%: Baidu promo ended, now $3.38; StreamLake $1.9105 next). Earlier: re-checked 2026-10-25 live endpoints. $0.2079/$0.4157 Baidu fp8 cheapest, 100% uptime (was StreamLake $0.9483/$1.8966, -78%: Baidu promo, may revert). Earlier: $0.9483/$1.8966 — re-checked 2026-10-10 live endpoints (StreamLake still cheapest, +126% vs $0.8376; GMICloud $1.914 next). Only the plain deepseek-v4-pro id; the -0813 row above is separate.
  { modelMatch: /minimax-m3\.1/i, relCost: 0.39 }, // 2026-12-22 Venice $0.0975/$0.39 flat. Inferact left. MiniMax itself offers $0.30 only from 15:00 to 01:00 UTC.
  { modelMatch: /minimax/i, relCost: 0.88 }, // re-checked 2026-10-27 live endpoints. $0.224/$0.88 DeepInfra, our route, fp8 cheapest (was CoreWeave $0.23/$0.96, -8%; DeepInfra's older listing $0.28/$1.10 unchanged; the new listing reports no uptime figure yet). Earlier: re-checked 2026-10-01 live endpoints. $0.23/$0.96 CoreWeave cheapest (was OR list $1.20, -20%).
  { modelMatch: /muse-wonder/i, relCost: 20.0 }, // $4.000/$20.000 OpenRouter list, 2026-10-13
  { modelMatch: /muse-spark/i, relCost: 4.25 }, // $1.250/$4.250
  { modelMatch: /subq-savant-1\.5/i, relCost: 0.25 }, // Subquadratic $0.05/$0.25, 2026-12-22
  { modelMatch: /muse-ember-1\.1/i, relCost: 0.35 }, // Meta $0.07/$0.35, 2026-12-22
  { modelMatch: /muse-ember/i, relCost: 0.5 }, // $0.10/$0.50 OpenRouter list, 2026-11-11 (new; Meta's smallest Muse)
  { modelMatch: /motif-3/i, relCost: 1.2 }, // $0.30/$1.20 OpenRouter list, 2026-11-11 (first seller; AA's motif-0714 is its dated twin)
  { modelMatch: /amazon\/ergo/i, relCost: 2.1 }, // 2026-12-26 InferenceNet $0.90/$2.10. Previously: re-checked 2026-12-21 live endpoints. $0.85/$2.65 Chutes cheapest, 100% uptime (was $2.385, +11%). Earlier: re-checked 2026-12-08 live endpoints. $0.765/$2.385 Chutes cheapest (was $3.0, -21%). Earlier: $1.00/$3.00 OpenRouter list, 2026-12-02 (new; Amazon first-party, open weights; DeepInfra does not list it)
  { modelMatch: /reflection\/beam/i, relCost: 0.4 }, // re-checked 2026-12-18 live endpoints. $0.125/$0.40 Reflection (the lab) cheapest, 100% uptime (was $1.00, -60%; Nebius fp4 $1.00 next). Earlier: re-checked 2026-10-23 live endpoints. $0.25/$1.00 Nebius cheapest (OR list now $0.25/$1.00, was $1.00/$3.00 on 2026-10-17, -67%). Earlier: $1.000/$3.000 OpenRouter list, 2026-10-17
  // PROVIDER-SCOPED ON PURPOSE. The native `google/*` rows further down sit on an
  // AMORTIZED scale (3.5 Flash = 0.0804 for a $9 sticker, i.e. ÷112), left over from
  // when Gemini was reachable on a free CLI tier. An unscoped /gemini-3.7.*flash/ here
  // would win by regex order and price a NATIVE google dot at raw metered rate — two
  // scales in one column, which is exactly the 43× lie of [eeg-cost-table-amortized].
  // Only the metered OpenRouter route gets the raw number.
  { modelMatch: /openrouter\/.*gemini-3\.8.*flash/i, relCost: 3.75 }, // $0.750/$3.750 OR
  { modelMatch: /openrouter\/.*gemini-3\.7.*flash/i, relCost: 1.875 }, // $0.375/$1.875 OR
  { modelMatch: /mimo.*flash/i, relCost: 0.28 }, // re-checked 2026-11-21 live endpoints. $0.14/$0.28 Darkbloom cheapest (was GMICloud $0.119/$0.238, +17.6%: GMICloud is no longer listed). Earlier: re-checked 2026-10-24 live endpoints. $0.119/$0.238 GMICloud bf16 cheapest healthy seat (was Darkbloom $0.10/$0.28, -15%; DeepInfra $0.182 reports status -5 and 13% uptime, held out). Earlier: re-checked 2026-10-06 live endpoints. $0.10/$0.28 Darkbloom cheapest (was GMICloud $0.133/$0.266, +5%).
  { modelMatch: /mimo/i, relCost: 0.7395 }, // re-checked 2026-10-28 live endpoints. pro: $0.36975/$0.7395 GMICloud bf16 cheapest (was DeepInfra $0.387/$0.783 via OR, -5.6%; DeepInfra's own API list, our route, still $0.43/$0.87). Earlier: re-checked 2026-10-20 live endpoints. pro: $0.387/$0.783 DeepInfra cheapest via OR (was $0.43/$0.87, -10%; DeepInfra API list unchanged). Earlier: re-checked 2026-10-06 live endpoints. pro: $0.43/$0.87 DeepInfra cheapest (was GMICloud $0.4133/$0.8265, +5%).
  // 2026-11-26: specific rows above /inkling/, which would price Inkling 2 at $4.05.
  { modelMatch: /inkling-2-small/i, relCost: 0.25 }, // live endpoints 2026-11-26: $0.075/$0.25 PrimeIntellect cheapest, 100% uptime (DeepInfra, our route, $0.30/$1.00 list)
  { modelMatch: /inkling-2-mini/i, relCost: 0.105 }, // live endpoints 2026-11-26: $0.02625/$0.105 Darkbloom cheapest, 100% uptime (DeepInfra, our route, $0.075/$0.30)
  // 2026-11-26: three configured DeepInfra models had no row and drew at the default.
  { modelMatch: /nemotron-3\.5-super-vl/i, relCost: 0.35 }, // live endpoints 2026-11-26: $0.06/$0.35 Darkbloom cheapest healthy seat (uptime unreported; Crusoe $0.40 next)
  { modelMatch: /granite-4\.2-8b/i, relCost: 0.15 }, // live endpoints 2026-11-26: $0.06/$0.15 CoreWeave cheapest, 100% uptime
  { modelMatch: /muse-glimmer/i, relCost: 1.2 }, // live endpoints 2026-11-26: $0.30/$1.20 DeepInfra, our route
  { modelMatch: /inkling-small/i, relCost: 1.2 }, // $0.450/$1.200
  { modelMatch: /inkling/i, relCost: 5.0 }, // re-checked 2026-12-18 live endpoints. $1.20/$5.00 Modal nvfp4, the only seat (was $4.05, +23.5%). Earlier: $0.950/$4.050
  { modelMatch: /^deepinfra\/tencent\/hy4-flash$/i, relCost: 0.281 }, // DeepInfra direct, 2026-12-22
  { modelMatch: /hy4-flash/i, relCost: 0.1405 }, // Fireworks $0.035/$0.1405 on OpenRouter, 2026-12-24.
  { modelMatch: /hy4-preview/i, relCost: 2.501 }, // $0.834/$2.501 DeepInfra list, re-checked 2026-11-05 (it used to fall through to the Hy3 row below, 4.7x too cheap)
  { modelMatch: /tencent\/hy4/i, relCost: 1.2505 }, // $0.417/$1.2505 Tencent, cheapest seat (re-checked 2026-11-26), listed 2026-11-04. DeepInfra serves the final since 11-21 at $0.834/$2.501
  { modelMatch: /tencent|hy3/i, relCost: 0.528 }, // $0.132/$0.528 — re-checked 2026-09-19 live endpoints (Tencent took cheapest back; DeepInfra $0.435 is gone). OR list still $0.132/$0.528 (weekday 00-16 UTC window).
  // FORK 2026-08-15 (regex-leak audit): `/nex-n2/i` also claimed `nex-n2-mini`
  // ($0.100), drawing it 10× too thick. Specific row first.
  { modelMatch: /nex-n2-mini/i, relCost: 0.1 }, // $0.025/$0.100
  { modelMatch: /nex-n2/i, relCost: 1.0 }, // nex-n2-pro $0.250/$1.000
  { modelMatch: /solar-pro/i, relCost: 0.6 }, // re-checked 2026-12-08 live endpoints. $0.15/$0.6 Upstage cheapest (was $0.12, +400%). Earlier: $0.030/$0.120
  { modelMatch: /glm-5\.3-flash/i, relCost: 0.125 }, // re-checked 2026-12-18 live endpoints. $0.0375/$0.125 Fireworks cheapest, 100% uptime (was $0.0784, +59%; Wafer $0.184 next). Earlier: re-checked 2026-11-20 live endpoints. $0.0399/$0.0784 Relace cheapest (was Relace $0.0513/$0.0701, +11.8%; Darkbloom $0.18 and Wafer $0.184 next). Earlier: re-checked 2026-10-27 live endpoints. $0.0513/$0.0701 Relace cheapest sane seat (was Relace $0.0413/$0.0758, -8%; OpenInference lists $0.0986 in / $0.0173 out, an output price below its input, held out again; DeepInfra, our route, $0.15/$0.50). Earlier: re-checked 2026-10-26 live endpoints. $0.0413/$0.0758 Relace cheapest sane seat (was OpenInference $0.0665/$0.0698, +9%; OpenInference now lists $0.0765 in / $0.0100 out, an output price below its input, read as a listing glitch and not used). Earlier: re-checked 2026-10-25 live endpoints. $0.0665/$0.0698 OpenInference cheapest (was Relace $0.0304/$0.0852, -18%). Earlier: re-checked 2026-10-24 live endpoints. $0.0304/$0.0852 Relace cheapest (was OpenInference $0.059/$0.16, -47%; Darkbloom $0.18 and Wafer $0.20 next; DeepInfra, our route, unchanged at $0.075/$0.25). Earlier: re-checked 2026-10-20 live endpoints. $0.059/$0.16 OpenInference cheapest (was OpenInference $0.048/$0.20, -20%; DeepInfra, our route, unchanged at $0.075/$0.25). Earlier: re-checked 2026-10-18 live endpoints. $0.048/$0.20 OpenInference cheapest (was StreamLake $0.075/$0.25, -20%). Earlier: re-checked 2026-10-17 live endpoints. $0.075/$0.25 StreamLake and DeepInfra (our route) cheapest (was StreamLake $0.0435/$0.145, +72%). Earlier: re-checked 2026-10-14 live endpoints. $0.0435/$0.145 StreamLake cheapest (was DeepInfra $0.075/$0.25, -42%; InferenceNet $0.15 next; DeepInfra, our route, unchanged).
  { modelMatch: /glm-5\.3/i, relCost: 1.1 }, // 2026-12-28 Fireworks $0.35/$1.10. Tenstorrent rose from $0.80 to $2.50 output. Previously: re-checked 2026-12-25 live endpoints. $0.40/$0.80 Tenstorrent fp8 cheapest, 100% uptime (was Fireworks $1.10, -27%; Fireworks spot/flex $1.10 next). Earlier: re-checked 2026-12-09 live endpoints. $0.35/$1.10 Fireworks cheapest, 100% uptime (was Wafer fp4 $1.40, -21%; Relace $1.32 next). Earlier: re-checked 2026-10-19 live endpoints. $0.079/$1.40 Wafer fp4 cheapest (was Sail Research $0.50/$1.505, -7%; Inceptron $0.55/$1.40 ties on output). Earlier: re-checked 2026-10-16 live endpoints. $0.50/$1.505 Sail Research cheapest (was Novita $0.70/$2.20, -32%; Inceptron $2.20 next; DeepInfra, our route, unchanged). Earlier: re-checked 2026-10-09 live endpoints. $0.70/$2.20 Novita cheapest (was $0.42/$1.32, +67%; DeepInfra, our route, unchanged at $0.5625/$2.50). OR list $0.07/$7.00 is a cheap-input seat, not the buy
  { modelMatch: /glm-5\.1/i, relCost: 3.036 }, // 2026-12-26 StreamLake $0.966/$3.036. Previously: re-checked 2026-10-27 live endpoints. $0.90/$2.90 Chutes fp8 cheapest (was StreamLake $0.966/$3.036, -4%; StreamLake unchanged). Earlier: $0.966/$3.036 — re-checked 2026-09-10 live endpoints (StreamLake still cheapest)
  { modelMatch: /glm-5\.2/i, relCost: 1.44 }, // re-checked 2026-11-26 live endpoints. $0.45/$1.44 DeepInfra, our route, fp4 cheapest healthy seat: Baidu promo gone (was $0.594, +142%). Earlier: re-checked 2026-11-22 live endpoints. $0.189/$0.594 Baidu fp8 cheapest, 100% uptime (was StreamLake $0.2376/$0.9504, -37%; StreamLake $0.88 next; Baidu's price comes and goes, see 2026-10-24 and 10-26 below). Earlier: re-checked 2026-11-21 live endpoints. $0.2376/$0.9504 StreamLake cheapest (was DeepInfra $0.45/$1.44, -34%). Earlier: re-checked 2026-10-26 live endpoints. $0.45/$1.44 DeepInfra, our route, fp4 cheapest, 100% uptime (was Baidu $0.189/$0.594, +142%: Baidu promo ended, now $4.40; StreamLake $1.93 next). Earlier: re-checked 2026-10-24 live endpoints. $0.189/$0.594 Baidu fp8 cheapest, 100% uptime (was DeepInfra, our route, $0.45/$1.44, -59%; StreamLake $0.88 next; DeepInfra unchanged). Earlier: re-checked 2026-10-23 live endpoints. $0.45/$1.44 DeepInfra (our route) cheapest, new fp4 listing (was DeepInfra $0.5625/$1.80, -20%). Earlier: re-checked 2026-10-16 live endpoints. $0.5625/$1.80 DeepInfra (our route) cheapest again (was Decart $0.273/$1.68, +7%). Earlier: re-checked 2026-10-10 live endpoints. $0.273/$1.68 Decart cheapest (was DeepInfra $0.5625/$1.80, -7%; DeepInfra, our route, unchanged). OR list $0.0112/$12 is a cheap-input seat.
  // FORK 2026-08-15: `/glm-5(?![.\d])/i` blocks a following digit or dot, but NOT a
  // letter or hyphen — so it also claimed `glm-5-turbo` and `glm-5v-turbo`, both
  // $4.000, and drew them at 1.92 (2.1× too thin). Both turbos get their own row.
  { modelMatch: /glm-5v?-turbo/i, relCost: 4.0 }, // $1.200/$4.000
  { modelMatch: /glm-5(?![.\d])/i, relCost: 1.92 }, // $0.600/$1.920
  { modelMatch: /kimi-k2\.6/i, relCost: 2.4 }, // 2026-12-26 DigitalOcean $0.57/$2.40. Previously: re-checked 2026-12-08 live endpoints. $0.54/$2.28 Chutes cheapest (was $1.8, +27%). Earlier: re-checked 2026-10-27 live endpoints. $0.39/$1.80 Chutes int4 cheapest (was Chutes $0.45/$1.95, -8%; DigitalOcean $2.40 next). Earlier: re-checked 2026-10-26 live endpoints. $0.45/$1.95 Chutes int4 cheapest (was Baidu $0.4493/$1.892, +3%: Baidu back at $4.00). Earlier: re-checked 2026-10-25 live endpoints. $0.4493/$1.892 Baidu cheapest (was Chutes $0.45/$1.95, -3%). Earlier: re-checked 2026-10-14 live endpoints. $0.45/$1.95 Chutes cheapest (was DigitalOcean $0.57/$2.40, -19%). OR list $0.95/$4.00.
  { modelMatch: /kimi-k2\.7/i, relCost: 3.0 }, // re-checked 2026-10-01 live endpoints. $0.7125/$3.00 StreamLake cheapest (was $3.50, -14%).
  { modelMatch: /qwen3\.6-max-preview/i, relCost: 6.162 }, // $1.027/$6.162 — added 2026-08-22
  { modelMatch: /qwen3\.6-plus/i, relCost: 1.95 }, // $0.325/$1.950
  // RE-CHECKED 2026-08-29 live endpoints: DeepSeek now serves deepseek-v4-flash-vision-exp-20260821
  // at $0.220/$0.660 — confirmed via /api/v1/models/deepseek/deepseek-v4-flash-vision-exp/endpoints.
  // The 2026-08-27 "correction" to $1.32 was wrong; the $0.66 this pass wrote is real.
  { modelMatch: /deepseek-v4-flash-vision/i, relCost: 0.5174 }, // $0.1725/$0.5174 — re-checked 2026-11-19 live endpoints (DeepInfra cheapest, uptime not reported; was DeepInfra $0.2156/$0.6468, -20%, which is still listed as the next seat). Earlier: 2026-09-12 (DeepInfra cheapest, −2% vs the $0.66 DeepSeek seat of 2026-08-29)
  { modelMatch: /deepseek-v4\.1-flash-1017/i, relCost: 0.23 }, // Relace $0.135/$0.23 on OpenRouter. DeepInfra direct is separate above.
  { modelMatch: /deepseek-v4\.1-flash/i, relCost: 0.2 }, // re-checked 2026-12-20 live endpoints. $0.15/$0.20 Relace cheapest healthy seat, 100% uptime, flat price (OpenRouter dropped the time windows; same $0.20 seen since 2026-12-15). Was DeepInfra $0.112/$0.336, -40%; DeepInfra, our route, still sells at $0.336. Earlier: re-checked 2026-11-26 live endpoints. $0.112/$0.336 DeepInfra, our route, cheapest healthy seat: Baidu gone (was $0.2028, +66%). Earlier: re-checked 2026-11-21 live endpoints. $0.0507/$0.2028 Baidu fp8 cheapest, 100% uptime (was DeepInfra $0.112/$0.336, -39.6%: Baidu is listed again, it left on 2026-11-20). Earlier: re-checked 2026-11-20 live endpoints. $0.112/$0.336 DeepInfra, our route, cheapest (was Baidu $0.0507/$0.2028, +66%: Baidu is no longer listed; Novita $0.48 next). Earlier: re-checked 2026-11-14 live endpoints. $0.0507/$0.2028 Baidu fp8 cheapest, 100% uptime (was Decart $0.09/$0.18, +13%; DeepInfra, our route, $0.112/$0.336).
  { modelMatch: /deepseek-v4-flash-0731/i, relCost: 0.14 }, // re-checked 2026-12-18 live endpoints. $0.14/$0.14 Relace fp4 cheapest, 100% uptime (was $0.18, -22%; DeepInfra $0.048/$0.144 next). Earlier: re-checked 2026-12-08 live endpoints. $0.06/$0.18 DeepInfra cheapest (was $0.132, +36%). Earlier: re-checked 2026-11-21 live endpoints. $0.0443/$0.132 Baidu cheapest (was Sail Research $0.15, -12%). Earlier: re-checked 2026-10-26 live endpoints. $0.15/$0.15 Sail Research fp4 cheapest (was Baidu $0.0444/$0.1333, +12%: Baidu seat gone from the list; DeepInfra, our route, $0.18). Earlier: re-checked 2026-10-24 live endpoints. $0.0444/$0.1333 Baidu fp8 cheapest (was Sail Research $0.15, -11%; Sail Research, Relace $0.1694 and DeepInfra, our route, $0.18 follow). Earlier: re-checked 2026-10-23 live endpoints. $0.15/$0.15 Sail Research fp4 cheapest (was DeepInfra, our route, $0.06/$0.18, -17%; DeepInfra unchanged; Relace $0.0475/$0.1568 next). Earlier: $0.06/$0.18 — re-checked 2026-10-10 live endpoints (DeepInfra, our route, now cheapest; StreamLake rose to $0.264, so +36% vs $0.132). No time-window overrides.
  { modelMatch: /deepseek-v4-flash(?!-)/i, relCost: 0.14 }, // re-checked 2026-12-08 live endpoints. $0.07/$0.14 Cohere cheapest (was $0.1652, -15%). Earlier: re-checked 2026-10-26 live endpoints. $0.0826/$0.1652 StreamLake fp8 cheapest, 100% uptime (was Baidu $0.0237/$0.0473, +249%: Baidu promo ended, now $0.14/$0.28; DeepInfra, our route, $0.09/$0.18). Earlier: re-checked 2026-10-25 live endpoints. $0.0237/$0.0473 Baidu fp8 cheapest, 100% uptime (was Baidu $0.0489/$0.0977, -52%: promo, may revert). Earlier: $0.0489/$0.0977 — re-checked 2026-09-25 live endpoints (Baidu still cheapest, +32% out vs $0.0742).
  // FORK 2026-08-23: openrouter/openai/gpt-5.3-codex is metered at $1.75/$14.00.
  // Without this row the generic /gpt-5/i catch-all (0.0893) would underprice it by
  // 157× against the actual metered rate. Must be scoped to the openrouter/ prefix so
  // the github-copilot/gpt-5.3-codex row above keeps its Copilot-adjusted price.
  { modelMatch: /openrouter\/openai\/gpt-5\.3-codex/i, relCost: 14.0 }, // $1.75/$14.00
  { modelMatch: /kimi-k3\.1/i, relCost: 4.01 }, // 2026-12-26 Ornn $0.66/$4.01. Previously: Ornn $0.95/$4.96, 100% uptime on OpenRouter, 2026-12-24.
  { modelMatch: /kimi/i, relCost: 7.5 }, // re-checked 2026-12-09 live endpoints. kimi-k3 cheapest live seat is Fireworks $1.50/$7.50, 100% uptime (was Chutes mxfp4 $9.50, -21%; Wafer $9.60 next). Earlier: re-checked 2026-11-05 live endpoints. kimi-k3 cheapest live seat is Chutes mxfp4 $1.85/$9.50 (was Decart $1.65/$8.25, +15%: Decart now lists $1.95/$9.75; Wafer $9.60 next). Earlier: re-checked 2026-10-27 live endpoints. kimi-k3 cheapest live seat is Decart mxfp4 $1.65/$8.25 (was Sail Research $1.20/$5.50, +50%: Sail Research now lists $0.25/$11; Relace $8.94 next). Earlier: re-checked 2026-10-23 live endpoints. kimi-k3 cheapest live seat is Sail Research fp4 $1.20/$5.50 (was Decart mxfp4 $1.65/$8.25, -33%; Decart now second at $8.25). Earlier: re-checked 2026-10-19 live endpoints. kimi-k3 cheapest live seat is Decart mxfp4 $1.65/$8.25 (was Sail Research $0.504/$8.10, +2%: Sail Research now lists $1.20/$9.00). Earlier: re-checked 2026-10-17 live endpoints. kimi-k3 cheapest live seat is Sail Research fp4 $0.504/$8.10 (was Chutes $1.85/$9.50, -15%). Earlier: re-checked 2026-10-14 live endpoints. kimi-k3 cheapest live seat is Chutes $1.85/$9.50 (Decart rose to $10.50 and reports status -2; was $9.90, -4%).
  { modelMatch: /qwen3\.8-max/i, relCost: 6.0 }, // $2/$6, cache read $0.25
  { modelMatch: /qwen3\.7-max/i, relCost: 4.425 }, // $1.475/$4.425, cache read $0.295
  { modelMatch: /glm/i, relCost: 3.036 }, // GLM generic fallback (glm-5.1/5.2/5.3 have specific rows above)
  { modelMatch: /deepseek.*flash/i, relCost: 0.168 }, // $0.0679/$0.168 — generic fallback (re-checked 2026-08-29; was 0.159)

  // ── FORK 2026-08-30: update with the newest models on the market ──
  // Every figure below read off the LIVE OpenRouter catalog this pass (http=200,
  // 396 models, 655,423 bytes) — id, price AND context window from /api/v1/models,
  // never a price page. That is the rule the Kimi K3 miss bought ($2.90/$14 on
  // every price page, $3.00/$15 actually billed).
  //
  // claude-opus-5-fast MUST STAY IN THIS BLOCK, above the native `/opus/i` row.
  // Anthropic's fast mode is sold METERED at $10/$50 — 2x regular Opus 5, per
  // OpenRouter's own description ("identical capabilities with higher output speed
  // at 2x pricing"). The native row prices an Opus token at the Max 20x amortized
  // €0.2232, so if `/opus/i` won here a CASH route would draw at a subscription
  // rate and understate it by 224x — the same regex-order failure class as the
  // glm-5-turbo and nex-n2-mini leaks above.
  { modelMatch: /claude-opus-5-fast/i, relCost: 50.0 }, // $10.000/$50.000 OR, ctx 1M
  // Opus 5.6 list price on OpenRouter, regardless of dotted or hyphenated version.
  { modelMatch: /^openrouter\/.*opus-5[.-]6(?!\d)/i, relCost: 20 },
  // A METERED Fable route must never fall through to the native `/fable/i` seat row.
  // Keyed on the provider prefix, not the dotted `fable-5.1` display name (that
  // punctuation accident hid a mis-probe once — see the 2026-08 history in git).
  // Lived only in eeg-trace.ts's duplicate table until the 2026-09-23 collapse.
  { modelMatch: /openrouter\/.*fable-5[.-]2/i, relCost: 40.0 }, // $8/$40 OR 2026-11-10, ctx 1M. Above the generic fable row.
  { modelMatch: /openrouter\/.*fable/i, relCost: 50.0 }, // $10.000/$50.000 OR, ctx 1M
  { modelMatch: /nemotron-3\.5-lightning/i, relCost: 0.096 }, // re-checked 2026-12-08 live endpoints. $0.02/$0.096 Darkbloom cheapest (was $0.2, -52%). Earlier: $0.080/$0.200 OR, ctx 262k
  { modelMatch: /ling-3\.0-flash/i, relCost: 0.063 }, // $0.021/$0.063 OR, ctx 262k
  { modelMatch: /ling-3\.1-flash/i, relCost: 0.225 }, // re-checked 2026-12-18 live endpoints. $0.075/$0.225 Ant Digital, the only seat (was $0.9, -75%). Earlier: re-checked 2026-12-08 live endpoints. $0.3/$0.9 Ant Digital cheapest (was $0.225, +300%). Earlier: re-checked 2026-11-26 live endpoints. $0.075/$0.225 Ant Digital, the only seat (was $0.18, +25%). Earlier: re-checked 2026-11-21 live endpoints. $0.06/$0.18 Novita (was $0.045/$0.135, +33%). Earlier: re-checked 2026-11-07 live endpoints. $0.045/$0.135 Novita cheapest (was DeepInfra $0.075/$0.225, -40%: Novita now undercuts it, may revert), ctx 262k. Earlier: $0.075/$0.225 OR (Novita, only seller), read live 2026-10-14; OR listed it at $0 until the day before
  { modelMatch: /longcat-2\.0/i, relCost: 1.2 }, // $0.300/$1.200 OR, ctx 1.05M
  { modelMatch: /step-5(?!-preview)/i, relCost: 2.7 }, // 2026-12-14 live OpenRouter Step 5: $1.00/$2.70
  { modelMatch: /step-5-preview/i, relCost: 2.7 }, // 2026-11-21 live endpoints. $1.00/$2.70 StepFun fp8 and Featherless fp4 (had no row, so it drew at the 2.58 default)
  { modelMatch: /mistral-5-flash/i, relCost: 0.24 }, // $0.084/$0.24 Mistral on OpenRouter, the only seller, live endpoints 2026-12-21
  { modelMatch: /mistral-5-nano/i, relCost: 0.12 }, // $0.042/$0.12 Mistral on OpenRouter, the only seller, live endpoints 2026-12-21
  { modelMatch: /mistral-large-4/i, relCost: 2.1 }, // 2026-11-21 live endpoints. $0.70/$2.10 Mistral, 100% uptime (had no row, so it drew at the 2.58 default)

  // ── Native / non-Copilot paths — SUBSCRIPTION, so relCost is amortized ──
  // Anthropic: Max 20x ÷ MEASURED trailing-30d burn, weighted with the renderer's own
  // blend (output + 0.2·input), then split by the PUBLIC sticker ratios (Haiku $5 /
  // Sonnet 5 $10 / Opus 5 $25 / Fable $50 → 0.5 / 1 / 2.5 / 5) — NOT the .3/1/5/10
  // frozen at the Opus-4.1 era ($75 out).
  //   measured 2026-08-12, trailing 30d: 6,291 Mtok in + 34.2 Mtok out over 23,354
  //   turns → 1,292 Mtok weighted → 3,323 Mtok-sonnet-eq.
  // FORK 2026-08-13: assume an average of 75% usage. The denominator is
  // no longer raw measured burn but the QUOTA CEILING × his stated utilisation, which
  // is the number he actually reasons with. Derived end to end from live data:
  //   · live `budget.usage` 2026-08-12 16:36 UTC: seven_day = **70%**, window opened
  //     2026-08-06 15:59 UTC.
  //   · our burn inside exactly that window, in the RENDERER's own blend
  //     (output + 0.2·input), split by public sticker ratios (.5/1/2.5/5):
  //     opus 204.6 + sonnet 11.2 = **522.7 Mtok-sonnet-eq** — which IS that 70%.
  //   · ceiling = 522.7 / 0.70 = 746.7 eq-Mtok/week; at 75% usage = 560.0 consumed.
  //   · €50/week (€200/mo ÷ ~4 weeks) / 560.0 = **€0.0893 per sonnet-eq Mtok**.
  // Every Anthropic row moves ×1.48 against the 2026-08-12 values, and sonnet comes
  // back OFF the floor (0.35 → 0.52px). Opus 1.30px against qwen3.8's 34.88px: 27×
  // the width for 27× the cash, which is the linear axis doing its job.
  //
  // READ THIS BEFORE TRUSTING THE NUMBER: it is an AVERAGE, not a MARGINAL price.
  // At 75% usage there is headroom, so the true cost of the next Anthropic token is
  // €0 until the cap. Dividing a flat fee by usage measures how well a seat is used,
  // not what a model costs — see the OpenAI rows below, where the same arithmetic
  // makes Sol look 48× Opus purely because that seat sits idle.
  //
  // ══ 2026-09-23 — SUPERSEDED BY THE MEASURED SEAT MODEL above REL_COST_TABLE. The
  // 0.0893 unit below the fold is history: it came from the `output + 0.2·input` blend,
  // which priced cache reads ~10× over list. Every prepaid row is now
  // `seatRelCost(vendor, list output $)` — Opus 5 draws at 0.569 (was 0.2232).
  // Fable 5.2 list is $8/$40 (live OpenRouter 2026-11-10). Must sit ABOVE /fable/i.
  { modelMatch: /fable-5[.-]2/i, relCost: seatRelCost("anthropic", 40) },
  { modelMatch: /fable/i, relCost: seatRelCost("anthropic", 50) },
  // Opus 5.5 and 5.6 list at $4/$20 (OpenRouter 2026-12-21), not Opus 5's $5/$25. Must sit ABOVE /opus/i.
  { modelMatch: /opus-5[.-][56]/i, relCost: seatRelCost("anthropic", 20) },
  { modelMatch: /opus/i, relCost: seatRelCost("anthropic", 25) },
  { modelMatch: /sonnet/i, relCost: seatRelCost("anthropic", 10) },
  // Haiku 5.5 list is $0.10/$0.50 (anthropic.com pricing 2026-10-08, prompts up to 100k; $0.50/$2.50 above). Must sit ABOVE /haiku/i.
  { modelMatch: /haiku-5[.-]5/i, relCost: seatRelCost("anthropic", 0.5) },
  { modelMatch: /haiku/i, relCost: seatRelCost("anthropic", 5) },
  // FORK 2026-09-09: GPT-6 Astra is on the ChatGPT seat (openai-codex). The 05:45
  // cron left it chart-only because it probed Codex CLI 0.150.1 ("upgrade required").
  // OpenClaw does not use that CLI — it POSTs to chatgpt.com/backend-api/codex.
  // Re-probed 2026-09-09 08:58: stream completed model=gpt-6-astra text=OK; control
  // gpt-6-astra-9-9 400s "not supported with a ChatGPT account". Same amortised
  // convention as Sol: MEASURED_UNIT × (sticker-out / $10) = 0.0893 × 5 = 0.4465.
  // The $50 list stays as the fallback row and as the SC_API_PRICE triangle.
  { modelMatch: /openai-codex\/.*gpt-6-astra/i, relCost: seatRelCost("openai", 50) }, // ChatGPT Plus seat, $50 out
  // FORK 2026-09-23: gpt-6-sol ($2 in / $10 out) and gpt-6-luna ($0.10 / $0.50) launched
  // 2026-09-22 — OpenAI halved the 5.6 promo prices. Same seat convention, measured seat.
  // FORK 2026-09-30: gpt-6.1-sol, same $2 in / $10 out (OpenRouter live catalog). Seat probe
  // on chatgpt.com/backend-api/codex: gpt-6.1-sol → OK; gpt-6.1-sol-9-9 → 400. The gpt-6-sol
  // rows below do NOT match the dotted 6.1 id, so it needs its own pair.
  { modelMatch: /openai-codex\/.*gpt-6\.1-sol/i, relCost: seatRelCost("openai", 10) }, // ChatGPT Plus seat, $10 out
  { modelMatch: /gpt-6\.1-sol/i, relCost: 10.0 }, // metered list fallback — $2 in / $10 out
  // FORK 2026-10-27: gpt-6.1-terra, shipped 2026-10-26, $1 in / $5 out (OpenRouter live catalog,
  // openai/gpt-6.1-terra). Seat probe on chatgpt.com/backend-api/codex: gpt-6.1-terra → OK;
  // gpt-6-1-terra and gpt-6.1-terra-9-9 → 400. Same measured seat unit as Sol.
  { modelMatch: /openai-codex\/.*gpt-6\.1-terra/i, relCost: seatRelCost("openai", 5) }, // ChatGPT Plus seat, $5 out
  { modelMatch: /gpt-6\.1-terra/i, relCost: 5.0 }, // metered list fallback — $1 in / $5 out
  // FORK 2026-11-18: gpt-6.2-astra ($8 in / $40 out) and gpt-6.2-sol ($2 in / $10 out), OpenRouter
  // live catalog. Seat probe on chatgpt.com/backend-api/codex: both → OK; -9-9 controls → 400.
  // The gpt-6-astra / gpt-6-sol rows below do NOT match the dotted 6.2 ids, so each needs its pair.
  // FORK 2026-12-12: gpt-6.3-astra, $8 in / $40 out (OpenRouter live catalog openai/gpt-6.3-astra, same as 6.2).
  { modelMatch: /openai-codex\/.*gpt-6\.3-astra/i, relCost: seatRelCost("openai", 40) }, // ChatGPT seat, $40 out
  { modelMatch: /gpt-6\.3-astra/i, relCost: 40.0 }, // metered list fallback — $8 in / $40 out
  { modelMatch: /openai-codex\/.*gpt-6\.2-astra/i, relCost: seatRelCost("openai", 40) }, // ChatGPT Plus seat, $40 out
  { modelMatch: /gpt-6\.2-astra/i, relCost: 40.0 }, // metered list fallback — $8 in / $40 out
  { modelMatch: /openai-codex\/.*gpt-6\.2-sol/i, relCost: seatRelCost("openai", 10) }, // ChatGPT Plus seat, $10 out
  { modelMatch: /gpt-6\.2-sol/i, relCost: 10.0 }, // metered list fallback — $2 in / $10 out
  { modelMatch: /openai-codex\/.*gpt-6-sol/i, relCost: seatRelCost("openai", 10) }, // ChatGPT Plus seat, $10 out
  { modelMatch: /openai-codex\/.*gpt-6-luna/i, relCost: seatRelCost("openai", 0.5) }, // ChatGPT Plus seat, $0.50 out
  { modelMatch: /gpt-6-astra/i, relCost: 50.0 }, // metered list fallback — $10 in / $50 out
  { modelMatch: /gpt-6-sol/i, relCost: 10.0 }, // metered list fallback — $2 in / $10 out
  { modelMatch: /gpt-6-luna/i, relCost: 0.5 }, // metered list fallback — $0.10 in / $0.50 out
  // OpenAI gpt-5.6 trio (ChatGPT Business seat, codex provider) — sticker out ÷ 4.65.
  // FORK 2026-08-12: Terra is $12 out (not $15) and Luna is $1.20 (not $6) per
  // developers.openai.com/api/docs/pricing. Luna being 5× wrong mattered most —
  // it was the pixel anchor for the whole scale.
  //
  // WHY THESE STAY ON THE ÷4.65 BLANKET WHILE ANTHROPIC IS MEASURED — the architect
  // asked why Sol draws so much dearer than Opus when the two feel comparable in use.
  // He is right about the models: at PUBLIC sticker Sol is $30 out against Opus 5's
  // $25 — **1.2×**. The panel says 43×, and measuring the OpenAI seat the same way we
  // measure Anthropic says **48×**, so the blanket is not the culprit. The culprit is
  // UTILISATION: over the same 30 days the Anthropic seat did 3,323 sonnet-eq Mtok
  // and the OpenAI seat did **3.6** sol-eq Mtok — 924× less work for a comparable
  // fee. Amortising a flat fee over a nearly idle seat is also numerically unstable:
  // one more Sol session moves that rate ~12%. So the measured value (€7.23) is NOT
  // adopted here — it would be a more precise answer to the wrong question. This
  // column is meant to say "how much cash does this token cost", and for any seat
  // with headroom the answer is ~zero regardless of provider.
  // OPEN, for the architect: either (a) leave the blanket and accept that the
  // subscription block encodes assumed-utilisation, (b) measure every seat and accept
  // that idle seats draw thick, or (c) split the channel so width = metered cash only
  // and prepaid models share one thin band ordered by sticker. Costed in bug-log
  // 2026-08-12 [panels]. Do NOT half-migrate this — mixing a measured Anthropic rate
  // with a blanket OpenAI one is exactly what produced the 43× the architect caught.
  //
  // AND THE FACT THAT UNDERMINES ANY per-token AMORTISATION HERE: **neither plan
  // meters tokens at all.** `memory/chatgpt-usage.json` (fetched 2026-08-12 10:01)
  // reports `limit_requests: 100` weekly with `limit_tokens: null` — a REQUEST quota,
  // and `utilization_pct: 2` with 98/100 remaining, i.e. the seat is close to idle.
  // `memory/claude-usage.json` reports five_hour / seven_day / seven_day_opus
  // UTILISATION WINDOWS, again no token quota (that file is stale — fetchedAt
  // 2026-04-03 — so it cannot confirm a current figure either). So "N% of my token
  // quota" is not a quantity either vendor defines; every per-token subscription rate
  // in this table divides by a denominator we invented. Treat these four values as an
  // ACCOUNTING CONVENTION, never as a price, and never compare them to a metered row
  // without saying which is which.
  // ══ FORK 2026-08-13 — THE ÷4.65 BLANKET IS GONE. Sol drew as costing far
  // more than Fable, which had to be a mistake. It was, and it was
  // an INVERSION, not a magnitude error. Claude Fable 5 is the dearest model we can
  // reach ($50/Mtok out) and drew at 2.60px; gpt-5.6-sol ($30) drew at 37.50px —
  // Sol **14.4× thicker than a model 1.67× its price**, an end-to-end error of 24×.
  //
  // Neither number was wrong on its own terms. Fable sat on the MEASURED Anthropic
  // basis; Sol sat on the INVENTED `÷ 4.65` blanket ("9.3× price→API-value quota at
  // 50% use" — a July guess with no source). Two units in one column, which is the
  // same defect that made this panel recommend the model behind a $146 bill.
  //
  // THE FIX: one basis for EVERY prepaid seat. relCost = MEASURED_UNIT × (public
  // sticker output ÷ Sonnet 5's $10), where MEASURED_UNIT = **€0.0893 per sonnet-eq
  // Mtok** — the same figure the Anthropic rows use, derived from the live 70%
  // `seven_day` reading, our burn inside that exact window, and 75% average usage.
  // Every prepaid model is now ranked by its OFFICIAL price, on a unit measured from
  // the one seat we can actually meter. Fable 2.60px > Sol 1.56px, ratio 1.67× —
  // exactly the sticker ratio. The last invented number in this table is gone.
  //
  // WHAT THIS DELIBERATELY DOES NOT ENCODE: that the OpenAI seat is barely used
  // (2% utilisation, 2026-08-12). That is a real fact and a real waste, but it answers
  // "is this subscription worth it?", not "what does this model cost" — and mixing the
  // two is what produced the inversion above. Seat efficiency belongs in its own view.
  // FORK 2026-08-30 — BASIS CORRECTION, not a price move. OpenAI publishes TWO
  // rates per gpt-5.6 model (developers.openai.com/api/docs/pricing, read today):
  // short-context and long-context. Sol carried the LONG rate ($30) while Terra
  // ($12) and Luna ($1.20) carried the SHORT one — three rows of ONE family on two
  // different bases, the same defect that made this table recommend the model
  // behind a $146 bill. All three now on the SHORT/standard rate:
  // Sol $4/$20 · Terra $2/$12 · Luna $0.20/$1.20. Long context doubles
  // ($30/$18/$1.80); relCost is a scalar and cannot say so — same caveat as grok.
  // LIVE PROMO, deliberately NOT baked here: OpenRouter bills Sol at $2/$10 today
  // and GitHub quotes $10 through 2026-09-03, while OpenAI's page says the promo
  // runs "at least through 2026-11-21". This row tracks the STANDARD list because
  // that is what the column claims to rank by; the promo is reported, not encoded.
  { modelMatch: /5\.6-sol/i, relCost: seatRelCost("openai", 20) }, // $20 out short-ctx
  { modelMatch: /5\.6-terra/i, relCost: seatRelCost("openai", 12) }, // $12 out
  { modelMatch: /5\.6-luna/i, relCost: seatRelCost("openai", 1.2) }, // $1.20 out
  // Google — METERED API KEY, NO SUBSCRIPTION (2026-09-23: there is no
  // Google subscription; every call is metered per use). The 2026-07-22 Google One
  // attribution ended with the 2026-08-15 re-base below. Prices re-verified 2026-09-23
  // against live OpenRouter /api/v1/models: 3.8/3.7/3.6 Flash $0.75/$3.75, 3.5 Flash
  // $1.50/$9, 3.1 Pro $2/$12. They draw far right of Claude because a metered token is
  // cash and a prepaid one is not — not because the price is wrong.
  // gemini rows BEFORE \bmini\b so "…e-mini…" never steals a gemini id.
  // 3.6-flash ($7.50 out) is cheaper than 3.5-flash ($9), so it needs its own row.
  // FORK 2026-08-15 — RE-BASED FROM AMORTIZED TO METERED, and this is a correction,
  // not a tuning. These three rows carried the ÷112 subscription divisor every other
  // native row uses (3.5 Flash read 0.0804 against a $9 sticker), because Gemini was
  // reachable on the free Gemini-CLI tier and a free seat genuinely amortizes to ~0.
  // That tier is GONE: `gemini -p` now returns IneligibleTierError ("no longer
  // supported for Gemini Code Assist for individuals"), and Google is reached with a
  // metered API key as of tonight. A metered model priced on a subscription divisor
  // understates its cost by two orders of magnitude — the same defect recorded in
  // [eeg-cost-table-amortized], pointing the other way.
  // Prices from ai.google.dev/gemini-api/docs/pricing, output $/Mtok. The 3.8/3.7/3.6
  // rate is promotional through 2026-12-31; re-check it in January.
  // 3.8 BEFORE 3.7 BEFORE 3.6 BEFORE the generic flash row — regex order decides.
  // FORK 2026-10-02: Gemini 4 Argon (announced 2026-09-30) — $2/$10 introductory, then
  // $4/$20; Google has published no end date for the intro price, so re-check monthly.
  // Not callable yet (Fairwind testers only): this row prices its catalog dot on the chart.
  // 2026-11-11: ai.google.dev/gemini-api/docs/pricing now dates it — $2/$10 THROUGH 2026-11-30, $4/$20 FROM
  // 2026-12-01 (Argon and Carbon both). Set both rows to 20.0 on 2026-12-01; nothing re-reads that page, so check it then.
  // 2026-12-19: the intro price ended 2026-12-01; OpenRouter sells Carbon at $4/$20 today, so both rows move to 20.0.
  { modelMatch: /gemini-4.*argon/i, relCost: 20.0 }, // $4/$20 since 2026-12-01
  // FORK 2026-11-11: Gemini 4 Carbon (AA 60.03, rank 2). Google lists the id on its own API and prices it like Argon;
  // OpenRouter sells google/gemini-4-carbon at the same $2/$10. (2026-11-11 the Google key answered 402, out of
  // prepaid credit; 2026-11-13 22:3x it answers again: the Hydrogen probe below returned OK on it.)
  { modelMatch: /gemini-4.*carbon/i, relCost: 20.0 }, // $4/$20 since 2026-12-01
  // 2026-11-13: Gemini 4 Hydrogen (AA 53.92, rank 7), shipped 2026-11-12. Google's own model list carries
  // models/gemini-4-hydrogen; probed on our GEMINI_API_KEY it answered OK and a made-up id 404'd. Google's pricing
  // page (read 2026-11-13) lists $1.50/$7.50 flat across its 1M context; OpenRouter sells it at the same price.
  { modelMatch: /gemini-4.*hydrogen/i, relCost: 7.5 }, // $1.50/$7.50
  // 2026-11-19: Gemini 4 Neon (AA 61.40 at xhigh, rank 2). Google's own model list carries models/gemini-4-neon; probed on
  // our GEMINI_API_KEY it answered OK and the made-up id gemini-4-neon-9-9 404'd. Google's pricing page (read 2026-11-19)
  // lists $3.00/$15.00, 1M context, no free tier; OpenRouter sells google/gemini-4-neon at the same price.
  { modelMatch: /gemini-4.*neon/i, relCost: 15.0 }, // $3/$15
  // 2026-12-19: Gemini Helium (AA v5.1 xhigh 54.76). Google's own model list carries models/gemini-helium; probed on our
  // GEMINI_API_KEY it answered OK and gemini-helium-9-9 404'd. OpenRouter sells google/gemini-helium at $1.50/$7.50 (listed 2026-12-18).
  { modelMatch: /gemini-helium/i, relCost: 7.5 }, // $1.50/$7.50
  { modelMatch: /gemini.*pro/i, relCost: 12.0 }, // 3.1 Pro $12 out ≤200k (doubles above)
  { modelMatch: /gemini-3\.8.*flash/i, relCost: 3.75 }, // $0.75/$3.75 (promo → 2026-12-31)
  { modelMatch: /gemini-3\.7.*flash/i, relCost: 3.75 }, // $0.75/$3.75 (promo → 2026-12-31)
  { modelMatch: /gemini-3\.6.*flash/i, relCost: 3.75 }, // $0.75/$3.75 (promo → 2026-12-31)
  { modelMatch: /gemini.*flash/i, relCost: 9.0 }, // 3.5 Flash $1.50/$9.00
  // Catch-all for an unrecognised "*-mini": assume the dearer current-generation
  // member (gpt-5.4-mini $4.50, not gpt-5-mini $2) so it is never under-drawn.
  { modelMatch: /\bmini\b/i, relCost: seatRelCost("openai", 4.5) },
  { modelMatch: /gpt-5\.5/i, relCost: seatRelCost("openai", 30) }, // $30 out
  { modelMatch: /gpt-5\.4(?!-mini|-nano)/i, relCost: seatRelCost("openai", 15) }, // $15 out
  { modelMatch: /gpt-5/i, relCost: seatRelCost("openai", 10) }, // $10 out
  // xAI grok-4.5 (SuperGrok) — $6 out BELOW 200k context. Above 200k xAI doubles
  // every rate ($4/$12); relCost is a scalar and cannot say that, so this row
  // UNDERSTATES any run with a long context. See bug-log 2026-08-12 [panels].
  // BORROWED, NOT MEASURED (2026-09-23): SuperGrok has its own meter but its window was
  // not measured in the re-base, so it keeps riding the Anthropic seat's value multiple
  // exactly as it did on the old 0.0893 unit — it moves with that unit, nothing more.
  { modelMatch: /grok|xai/i, relCost: seatRelCost("anthropic", 6) }, // $6 out
  // FORK 2026-06-25 (the owner scope C): local housekeeping tool calls (grep/read/edit/
  // plain bash) — effectively free, drawn as the thinnest possible gray hairline.
  // FORK 2026-08-04 (found while rescaling to Luna=1.5px): the anchor was
  // `^tool:local$`, but eegCostKey PREFIXES the provider — eegToolIdentity returns
  // {provider:"tool", model:"tool:local"}, so the key is "tool/tool:local" and the
  // anchored rule NEVER matched. Every grep/read/edit therefore fell through to
  // EEG_DEFAULT_REL_COST and drew as thick as a mid-tier model — the exact
  // "housekeeping out-shouts a provider call" failure the hairline exists to
  // prevent. Its test had been red since the rule was written. Allow the prefix.
  // FORK 2026-08-12: was 0.3, chosen to sit under everything on a LINEAR scale. Once
  // the Anthropic rows became honest (haiku 0.0401) that put local grep ABOVE opus,
  // and on the log axis it would have drawn thicker still. Local compute costs
  // nothing, so the value is now nominal-zero and it floors by arithmetic, not luck.
  { modelMatch: /(?:^|\/)tool:local$/i, relCost: 0.001 },
];
// Unknown model → assume it is METERED and mid-frontier (between glm-5.2's 1.98 and
// qwen3.7's 4.425). Since 2026-08-13 every PREPAID row sits below 0.45, so this value
// also guarantees an unrecognised model never masquerades as subscription-cheap.
export const DEFAULT_REL_COST = 2.58;

/**
 * Build the lookup key. Prefer full "provider/model" refs so provider-scoped rows
 * (github-copilot/*, openrouter/*) can fire; a bare name falls through to the
 * native/subscription rows.
 */
export function relCostKey(model: string, provider?: string): string {
  const m = (model || "").trim();
  if (!m) return m;
  if (m.includes("/")) return m;
  const p = (provider || "").trim();
  return p ? `${p}/${m}` : m;
}

/**
 * Effective EUR/Mtok-output for a model. FIRST MATCH WINS — see the order note in
 * the file header before touching REL_COST_TABLE.
 */
export function relCostFor(model: string, provider?: string): number {
  return relCostLookup(model, provider) ?? DEFAULT_REL_COST;
}

/**
 * The SAME table walk as `relCostFor`, but a MISS STAYS A MISS.
 *
 * FORK 2026-09-02 — added for the THALAMUS router, which places every reachable
 * (model, effort) pair on a smart x cost plane. `relCostFor` answers
 * DEFAULT_REL_COST (2.58) for a model no row claims, which is the right answer for
 * a THICKNESS (draw something rather than nothing) and the wrong one for a
 * ROUTING DECISION: a rung placed at an invented price would be ranked, could win
 * the bias pick, and could cost-veto a genuinely cheaper model — all on a number
 * nobody published. Against a live ceiling near 0.33 that invented 2.58 is a 7.7x
 * error in the direction that silently deletes a new frontier model from the
 * envelope. `thalamus-candidates.ts` already documents this exact trap on its
 * `relCostFor` parameter ("Wrap it so a miss stays a miss") and the chart's
 * `scThalamusRelCost` already does this walk in the browser; this is the gateway's
 * copy of that wrapper, living NEXT TO THE TABLE so there is one walk and not two.
 *
 * ORDER IS LOAD-BEARING here for the same reason it is in `relCostFor` — this IS
 * `relCostFor`'s body now, so read the header note before touching REL_COST_TABLE.
 */
export function relCostLookup(model: string, provider?: string): number | undefined {
  const key = relCostKey(model, provider);
  for (const row of REL_COST_TABLE) {
    if (row.modelMatch.test(key)) return row.relCost;
  }
  return undefined;
}

// Task costs are distinct from chart prices per million tokens. Dec 14–27, 2026:
// one single-model card step with a recorded proof = one accepted result. Include
// the spend on attributable unfinished steps in each class. Exclude mixed models,
// missing usage, and ambiguous timing. These are observational, not paired trials.
// For short work only, Dec 1–27 turns with <5 calls are a provisional proxy.
// Ending a turn says nothing about correctness. Never pool these two denominators.
export type TaskCostClass = "code" | "long" | "short" | "scan" | "helper";
type TaskCost = {
  basis: "proof" | "turn";
  finished: number;
  observed: number;
  /** Sum across observed attempts, including rework and unfinished work, divided by finished. */
  tokensPerFinished: number;
  /** Same denominator. Price fresh input, cache reads and writes, and output separately. */
  listUsdPerFinished: number;
  medianSeconds: number;
};

export const TASK_COST: Readonly<Record<TaskCostClass, Readonly<Record<string, TaskCost>>>> = {
  code: {
    "claude-code/claude-opus-5-5": {
      basis: "proof",
      finished: 40,
      observed: 46,
      tokensPerFinished: 11446840,
      listUsdPerFinished: 5.199975,
      medianSeconds: 527,
    },
    "openai-codex/gpt-6.3-astra": {
      basis: "proof",
      finished: 2,
      observed: 2,
      tokensPerFinished: 391363,
      listUsdPerFinished: 1.829951,
      medianSeconds: 155,
    },
  },
  long: {
    "claude-code/claude-opus-5-5": {
      basis: "proof",
      finished: 72,
      observed: 79,
      tokensPerFinished: 6763535,
      listUsdPerFinished: 3.389258,
      medianSeconds: 417,
    },
    "claude-code/claude-opus-5-6": {
      basis: "proof",
      finished: 3,
      observed: 3,
      tokensPerFinished: 7788886,
      listUsdPerFinished: 4.820601,
      medianSeconds: 1099,
    },
    "openai-codex/gpt-6.3-astra": {
      basis: "proof",
      finished: 5,
      observed: 6,
      tokensPerFinished: 2127569,
      listUsdPerFinished: 5.63757,
      medianSeconds: 79,
    },
  },
  short: {
    "claude-code/claude-sonnet-5-6": {
      basis: "turn",
      finished: 27,
      observed: 29,
      tokensPerFinished: 716588,
      listUsdPerFinished: 0.346809,
      medianSeconds: 19,
    },
    "openai-codex/gpt-6.3-astra": {
      basis: "turn",
      finished: 99,
      observed: 99,
      tokensPerFinished: 249870,
      listUsdPerFinished: 0.446807,
      medianSeconds: 17,
    },
  },
  scan: {
    "openai-codex/gpt-6-luna": {
      basis: "turn",
      finished: 38,
      observed: 38,
      tokensPerFinished: 12744,
      listUsdPerFinished: 0.000412,
      medianSeconds: 10,
    },
    "claude-code/claude-haiku-5-5": {
      basis: "turn",
      finished: 47,
      observed: 47,
      tokensPerFinished: 233313,
      listUsdPerFinished: 0.016323,
      medianSeconds: 3,
    },
  },
  // No comparable verified helper outcomes. Keep quota sharing in charge.
  helper: {},
};

/** Estimated fraction of a plan week. No inference about eligibility or cash charges. */
export function taskWeekShare(key: string, cost: TaskCost): number | undefined {
  const seat = key.startsWith("claude-code/")
    ? SEAT_MEASURED.anthropic
    : key.startsWith("openai-codex/")
      ? SEAT_MEASURED.openai
      : undefined;
  return seat && cost.listUsdPerFinished / seat.weeklyListUsd;
}

/** Only shift the existing head start. Never buy access, extend a pair or override quota scoring. */
export function taskCostLead(
  kind: TaskCostClass,
  pair: readonly string[],
  fallback: string,
): string {
  const rows = TASK_COST[kind];
  const incumbent = rows[fallback];
  const other = pair.find((key) => key !== fallback);
  if (!incumbent || !other) return fallback;
  const challenger = rows[other];
  // Small cohorts do not displace a trusted worker. Turn proxies are confined to bounded work.
  if (
    !challenger ||
    incumbent.basis !== challenger.basis ||
    Math.min(incumbent.finished, challenger.finished) < 10
  )
    return fallback;
  if (
    incumbent.basis === "proof" &&
    (challenger.finished / challenger.observed < incumbent.finished / incumbent.observed ||
      challenger.medianSeconds > incumbent.medianSeconds)
  )
    return fallback;
  const a = taskWeekShare(fallback, incumbent);
  const b = taskWeekShare(other, challenger);
  return a !== undefined && b !== undefined && b < a ? other : fallback;
}
