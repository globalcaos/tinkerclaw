import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  installWebAutoReplyTestHomeHooks,
  installWebAutoReplyUnitTestHooks,
  startWebAutoReplyMonitor,
} from "../auto-reply.test-harness.js";
import { waitForWaConnection } from "../session.js";

installWebAutoReplyTestHomeHooks();

describe("monitorWebChannel", () => {
  installWebAutoReplyUnitTestHooks();
  let monitorWebChannel: typeof import("./monitor.js").monitorWebChannel;

  beforeAll(async () => {
    ({ monitorWebChannel } = await import("./monitor.js"));
  });

  it("ends without an error when it is stopped while the socket is still opening", async () => {
    vi.mocked(waitForWaConnection).mockReturnValueOnce(new Promise(() => {}));
    const listenerFactory = vi.fn();
    const { controller, run } = startWebAutoReplyMonitor({
      monitorWebChannelFn: monitorWebChannel as never,
      listenerFactory,
      sleep: vi.fn(async () => undefined),
    });
    await vi.waitFor(() => expect(waitForWaConnection).toHaveBeenCalled());
    controller.abort();

    await expect(run).resolves.toBeUndefined();
    expect(listenerFactory).not.toHaveBeenCalled();
  }, 5_000);
});
