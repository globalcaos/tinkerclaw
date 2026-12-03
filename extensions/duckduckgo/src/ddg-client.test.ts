import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({ pages: [] as string[], calls: 0 }));
const warn = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/logging-core", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}));

vi.mock("openclaw/plugin-sdk/provider-web-search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-web-search")>();
  return {
    ...actual,
    readCache: () => undefined,
    writeCache: () => {},
    withTrustedWebSearchEndpoint: async (
      _params: unknown,
      run: (response: Response) => Promise<unknown>,
    ) => {
      network.calls += 1;
      return run(new Response(network.pages.shift() ?? "", { status: 200 }));
    },
  };
});

import { runDuckDuckGoSearch } from "./ddg-client.js";

const CHALLENGE_PAGE = '<form id="challenge-form"><div class="g-recaptcha"></div></form>';
const RESULT_PAGE =
  '<a class="result__a" href="https://example.com/clip">CH341A clip</a>' +
  '<a class="result__snippet">Programmer and SOIC8 clip</a>';

// Each test starts ten minutes after the last, so no test inherits the
// "challenged less than a minute ago" state of the one before it.
let clock = Date.UTC(2026, 10, 29, 14, 0, 0);

describe("runDuckDuckGoSearch on a bot-detection challenge", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clock += 10 * 60_000;
    vi.setSystemTime(clock);
    network.pages = [];
    network.calls = 0;
    warn.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 2026-11-29: one challenge reached the agent as a bare error and it told the owner that web
  // search was out of service; the same search answered a minute later.
  it("asks once more after a pause and returns the second page's results", async () => {
    network.pages = [CHALLENGE_PAGE, RESULT_PAGE];
    const search = runDuckDuckGoSearch({ query: "ch341a clip", count: 5 });
    await vi.advanceTimersByTimeAsync(5_000);
    const payload = await search;
    expect(network.calls).toBe(2);
    expect(payload.count).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("second try answered"));
  });

  it("tells the agent a repeated challenge is rate limiting, not an outage", async () => {
    network.pages = [CHALLENGE_PAGE, CHALLENGE_PAGE];
    const search = expect(runDuckDuckGoSearch({ query: "ch341a clip", count: 5 })).rejects.toThrow(
      /bot-detection challenge[\s\S]*not a network outage/,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await search;
    expect(network.calls).toBe(2);
  });

  // 2026-11-21: a burst of parallel searches kept the home line behind the challenge for hours.
  // A second request per challenged search would double such a burst.
  it("adds no second request when the last challenge came less than a minute ago", async () => {
    network.pages = [CHALLENGE_PAGE, CHALLENGE_PAGE];
    const first = expect(runDuckDuckGoSearch({ query: "first", count: 5 })).rejects.toThrow(
      /bot-detection challenge/,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await first;

    network.calls = 0;
    network.pages = [CHALLENGE_PAGE, RESULT_PAGE];
    await expect(runDuckDuckGoSearch({ query: "second", count: 5 })).rejects.toThrow(
      /not a network outage/,
    );
    expect(network.calls).toBe(1);
  });

  it("makes one request and logs nothing when the first page has results", async () => {
    network.pages = [RESULT_PAGE];
    const payload = await runDuckDuckGoSearch({ query: "plain", count: 5 });
    expect(network.calls).toBe(1);
    expect(payload.count).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
