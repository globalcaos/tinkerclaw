import { getBillingRouteView } from "openclaw/plugin-sdk/fork-usage-metrics";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexBillingSeatService } from "./billing-seat.js";

const mock = vi.hoisted(() => ({
  getClient: vi.fn(),
  isCurrent: vi.fn(),
}));
vi.mock("./shared-client.js", () => ({
  getSharedCodexAppServerClient: mock.getClient,
  isCurrentSharedCodexAppServerClient: mock.isCurrent,
}));

const url = "ws://127.0.0.1:8765";
const service = createCodexBillingSeatService(() => ({
  appServer: { transport: "websocket", url },
}));

describe("Codex billing evidence", () => {
  it("publishes boot evidence for only the configured runtime and invalidates on auth change", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ account: { type: "chatgpt", email: "test@example.invalid" } })
      .mockResolvedValueOnce({
        rateLimits: {
          primary: { usedPercent: 12, resetsAt: Date.now() / 1000 + 3600 },
          credits: { hasCredits: false, unlimited: false, balance: "0" },
        },
      });
    const watch = vi.fn(() => () => {});
    mock.getClient.mockResolvedValue({ request, addNotificationHandler: watch });
    mock.isCurrent.mockReturnValue(true);
    await service.start();
    expect(mock.getClient).toHaveBeenCalledWith(
      expect.objectContaining({
        preserveExistingClient: true,
        startOptions: expect.objectContaining({ url }),
      }),
    );
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "account/read",
      "account/rateLimits/read",
    ]);
    expect(getBillingRouteView("codex", url)).toEqual({
      kind: "subscription",
      availability: "available",
      headroom: 0.88,
    });
    expect(getBillingRouteView("codex", url, Date.now() + 12 * 60_000).availability).toBe(
      "unverified",
    );
    expect(getBillingRouteView("codex").kind).toBe("unknown");
    mock.isCurrent.mockReturnValue(false);
    expect(getBillingRouteView("codex", url).kind).toBe("unknown");
    mock.isCurrent.mockReturnValue(true);
    const [[invalidate]] = watch.mock.calls as unknown as [[(event: { method: string }) => void]];
    invalidate({ method: "account/updated" });
    expect(getBillingRouteView("codex", url).kind).toBe("unknown");
  });
  afterEach(() => service.stop());
});
