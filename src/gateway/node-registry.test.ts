import { describe, expect, it, vi } from "vitest";
import { NodeRegistry } from "./node-registry.js";
import type { GatewayWsClient } from "./server/ws-types.js";

const NODE_ID = "phone-1";

function connectNode(registry: NodeRegistry, connId: string) {
  const send = vi.fn<(frame: string) => void>();
  const session = registry.register(
    {
      connId,
      socket: { send },
      connect: {
        client: { id: "openclaw-android", version: "1.0.0", platform: "android", mode: "node" },
        device: { id: NODE_ID },
        commands: ["device.status"],
      },
      usesSharedGatewayAuth: false,
    } as unknown as GatewayWsClient,
    {},
  );
  const invoke = () => {
    const answer = registry.invoke({ nodeId: NODE_ID, command: "device.status" });
    const frame = JSON.parse(send.mock.lastCall?.[0] ?? "{}") as { payload: { id: string } };
    return { answer, id: frame.payload.id };
  };
  return { session, invoke };
}

describe("NodeRegistry.unregister", () => {
  it("keeps a node that has reconnected when its earlier connection closes", () => {
    const registry = new NodeRegistry();
    connectNode(registry, "conn-old");
    const { session } = connectNode(registry, "conn-new");

    const wentOffline = registry.unregister("conn-old");

    expect(registry.get(NODE_ID)).toBe(session);
    expect(registry.listConnected()).toEqual([session]);
    // No node id: the close handler must not drop the subscriptions of a node that is still connected.
    expect(wentOffline).toBeNull();
  });

  it("still delivers the answer to a command sent on the new connection", async () => {
    const registry = new NodeRegistry();
    connectNode(registry, "conn-old");
    const { answer, id } = connectNode(registry, "conn-new").invoke();

    registry.unregister("conn-old");

    registry.handleInvokeResult({ id, nodeId: NODE_ID, ok: true, payload: { battery: 80 } });
    await expect(answer).resolves.toMatchObject({ ok: true, payload: { battery: 80 } });
  });

  it("removes the node and rejects its commands when the connection in use closes", async () => {
    const registry = new NodeRegistry();
    connectNode(registry, "conn-old");
    const { answer } = connectNode(registry, "conn-new").invoke();
    registry.unregister("conn-old");

    expect(registry.unregister("conn-new")).toBe(NODE_ID);

    expect(registry.get(NODE_ID)).toBeUndefined();
    await expect(answer).rejects.toThrow("node disconnected (device.status)");
  });
});
