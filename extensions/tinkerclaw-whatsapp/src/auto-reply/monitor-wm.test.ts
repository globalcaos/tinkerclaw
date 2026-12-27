import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const createWmMonitorSocket = vi.hoisted(() => vi.fn());
vi.mock("../inbound/monitor-wm.js", () => ({ createWmMonitorSocket }));
vi.mock("../session-wm.js", () => ({ disconnectWmClient: vi.fn(async () => {}) }));
vi.mock("./config.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config.runtime.js")>()),
  getRuntimeConfig: () => ({ channels: { whatsapp: { allowFrom: ["*"] } } }),
}));

const { monitorWebChannelWm } = await import("./monitor-wm.js");

describe("monitorWebChannelWm", () => {
  it("backs off and gives up when the inbox keeps failing to attach", async () => {
    createWmMonitorSocket.mockImplementation(async () => ({
      adapter: { ev: new EventEmitter() },
      client: {},
    }));
    const attach = vi.fn(async () => {
      throw new Error("attach failed");
    });
    const delays: number[] = [];
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

    await monitorWebChannelWm(
      false,
      attach as never,
      true,
      (async () => undefined) as never,
      runtime as never,
      undefined,
      {
        reconnect: { initialMs: 250, maxMs: 10_000, factor: 2, jitter: 0, maxAttempts: 4 },
        sleep: async (ms) => {
          delays.push(ms);
          if (delays.length > 6) {
            throw new Error("still retrying"); // ends the loop when it never gives up
          }
        },
      },
    );

    expect(delays).toEqual([250, 500, 1000]);
    expect(attach).toHaveBeenCalledTimes(4);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("max attempts reached"));
  });
});
