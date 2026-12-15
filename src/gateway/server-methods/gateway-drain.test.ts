import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isRestartDrainActive, releaseRestartDrain } from "../../infra/restart-drain.js";
import { clearGatewayShutdownState, markGatewayShuttingDown } from "../gateway-shutdown-state.js";
import { gatewayDrainHandlers } from "./gateway-drain.js";

// FORK 2026-12-11: a drain that no stop follows releases itself after the hold maximum.
const warn = vi.fn();
const call = async (method: "gateway.drain" | "gateway.drainRelease") => {
  const handler = gatewayDrainHandlers[method];
  await handler({
    params: { budgetMs: 0 },
    respond: () => {},
    context: { logGateway: { warn } },
  } as never);
};

describe("gateway.drain auto-release", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    warn.mockClear();
    delete process.env.OPENCLAW_RESTART_DRAIN_HOLD_MAX_MS;
  });
  afterEach(async () => {
    await call("gateway.drainRelease");
    await releaseRestartDrain();
    delete process.env.OPENCLAW_RESTART_DRAIN_HOLD_MAX_MS;
    vi.useRealTimers();
  });

  test("releases after 300 s and warns once", async () => {
    await call("gateway.drain");
    expect(isRestartDrainActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(isRestartDrainActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isRestartDrainActive()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(
      "restart drain released: no stop came within 300 s of gateway.drain; held turns go on",
    );
  });

  test("does not release while the gateway is already closing", async () => {
    await call("gateway.drain");
    markGatewayShuttingDown();
    try {
      await vi.advanceTimersByTimeAsync(301_000);
      expect(isRestartDrainActive()).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      clearGatewayShutdownState();
    }
  });

  test("drainRelease before the delay cancels the timer", async () => {
    await call("gateway.drain");
    await call("gateway.drainRelease");
    await vi.advanceTimersByTimeAsync(301_000);
    expect(warn).not.toHaveBeenCalled();
  });

  test("a second drain moves the release", async () => {
    await call("gateway.drain");
    await vi.advanceTimersByTimeAsync(200_000);
    await call("gateway.drain");
    await vi.advanceTimersByTimeAsync(299_000);
    expect(isRestartDrainActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isRestartDrainActive()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("the env var sets the delay", async () => {
    process.env.OPENCLAW_RESTART_DRAIN_HOLD_MAX_MS = "10000";
    await call("gateway.drain");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(isRestartDrainActive()).toBe(false);
    expect(warn.mock.calls[0]?.[0]).toContain("within 10 s");
  });
});
