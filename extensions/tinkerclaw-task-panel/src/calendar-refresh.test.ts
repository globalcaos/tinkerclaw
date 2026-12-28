import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { registerTaskPanelMethods } from "./gateway.js";
import { syncGoogleCalendarRange } from "./store/calendar-sync.js";
import { upsertCalendarEvent } from "./store/calendar.js";
import { setupInMemoryConfig } from "./store/test-helpers.js";

vi.mock("./store/calendar-sync.js", () => ({ syncGoogleCalendarRange: vi.fn() }));

const sync = vi.mocked(syncGoogleCalendarRange);
const success = { ok: true, synced: 1, skipped: 0 };
const day = "2026-12-27";
const other = "2026-12-28";
const methods = new Map<string, (arg: unknown) => Promise<void>>();
let cfg: ReturnType<typeof setupInMemoryConfig>;

function save(title: string, date = day) {
  upsertCalendarEvent(cfg, {
    source: "google.primary",
    event_id: date,
    date,
    start_ts: new Date(date + "T12:00:00").getTime(),
    end_ts: null,
    all_day: false,
    title,
  });
}

async function list(date = day, alias = "taskpanel", refresh = true, scope = "operator.write") {
  const respond = vi.fn();
  await methods.get(alias + ".calendar.list")!({
    params: { from: date, to: date, refresh },
    client: { connect: { scopes: [scope] } },
    respond,
  });
  expect(respond).toHaveBeenCalledWith(true, expect.anything());
  return respond.mock.calls[0][1] as {
    sync?: { ok: boolean; error?: string };
    events: { title: string }[];
  };
}

describe("calendar refresh across both RPC names", () => {
  beforeEach(() => {
    cfg = setupInMemoryConfig();
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    sync.mockReset().mockResolvedValue(success);
    registerTaskPanelMethods({
      api: {
        logger: { info: () => {} },
        registerGatewayMethod: (name: string, handler: (arg: unknown) => Promise<void>) =>
          methods.set(name, handler),
      } as unknown as OpenClawPluginApi,
      cfg,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    methods.clear();
    cfg.cleanup();
  });

  it("shares one pull, keeps other ranges cached and serves plain reads immediately", async () => {
    save("old");
    save("other", other);
    let finish!: () => void;
    sync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            save("fresh");
            resolve(success);
          };
        }),
    );
    const first = list();
    const second = list(day, "control-panel");
    await vi.advanceTimersByTimeAsync(20_000);
    const cached = await list(other);
    expect(cached.events[0].title).toBe("other");
    expect(cached.sync?.ok).toBe(false);
    expect((await list(day, "taskpanel", false)).events[0].title).toBe("old");
    expect((await list(day, "taskpanel", true, "operator.read")).sync?.ok).toBe(false);
    finish();
    for (const result of await Promise.all([first, second])) {
      expect(result.events[0].title).toBe("fresh");
      expect(result.sync?.ok).toBe(true);
    }
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("spaces manual pulls and still shows a change made just after the previous pull", async () => {
    await list();
    sync.mockImplementationOnce(async () => {
      save("changed");
      return success;
    });
    const afterEdit = list();
    const manual = list(day, "control-panel", true, "operator.admin");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    for (const result of await Promise.all([afterEdit, manual])) {
      expect(result.events[0].title).toBe("changed");
    }
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it.each(["result", "throw"])(
    "backs off after failure (%s) with no automatic retry",
    async (mode) => {
      save("last");
      if (mode === "throw") sync.mockRejectedValueOnce(new Error("offline"));
      else sync.mockResolvedValueOnce({ ok: false, error: "offline", synced: 0, skipped: 0 });
      const failed = await list();
      expect(failed.sync?.ok).toBe(false);
      expect(failed.events[0].title).toBe("last");
      await vi.advanceTimersByTimeAsync(29_999);
      expect((await list(other)).sync?.ok).toBe(false);
      expect((await list()).events[0].title).toBe("last");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sync).toHaveBeenCalledTimes(1);
      expect((await list()).sync?.ok).toBe(true);
      expect(sync).toHaveBeenCalledTimes(2);
    },
  );
});
