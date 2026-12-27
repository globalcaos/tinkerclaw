import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFcmRegistration } from "../../infra/push-fcm.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { nodeHandlers } from "./nodes.js";
import type { GatewayRequestContext } from "./shared-types.js";

// The real logger, the real handler and the real registration file. "node.event" builds the context
// of handleNodeEvent itself; a hand-written context here would hide what it leaves out
// (bug-log `fcm-register-log-throws`).
describe("node.event push.fcm.register", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "node-event-logger-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it("answers ok, saves the token and writes the log line", async () => {
    const logGateway = createSubsystemLogger("gateway");
    const info = vi.spyOn(logGateway, "info");
    const respond = vi.fn();

    await nodeHandlers["node.event"]({
      params: { event: "push.fcm.register", payloadJSON: JSON.stringify({ token: "tok-1" }) },
      respond,
      context: { logGateway } as GatewayRequestContext,
      client: { connect: { device: { id: "phone-1" } } } as never,
      req: { type: "req", id: "r1", method: "node.event" },
      isWebchatConnect: () => false,
    });

    expect(respond.mock.calls).toEqual([[true, { ok: true }, undefined]]);
    expect((await loadFcmRegistration("phone-1"))?.token).toBe("tok-1");
    expect(info).toHaveBeenCalledWith("push fcm register node=phone-1 ok=true");
  });
});
