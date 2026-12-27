import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { rawDataToString } from "../infra/ws.js";
import {
  ensureChromeExtensionRelayServer,
  getChromeExtensionRelayAuthHeaders,
} from "./extension-relay.js";

// A Playwright connection to the relay's root socket attaches every shared tab (13.4 s for 5
// tabs on the Pi, 2026-12-17). The per-tab socket `/cdp/page/<targetId>` must show its client
// one tab only, or a per-tab connection costs the same.

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function open(url: string, headers: Record<string, string>): Promise<WebSocket> {
  const ws = new WebSocket(url, { headers });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

function shareTab(ext: WebSocket, sessionId: string, targetId: string): void {
  ext.send(
    JSON.stringify({
      method: "forwardCDPEvent",
      params: {
        method: "Target.attachedToTarget",
        params: {
          sessionId,
          targetInfo: {
            targetId,
            type: "page",
            title: targetId,
            url: `https://example.com/${targetId}`,
          },
          waitingForDebugger: false,
        },
      },
    }),
  );
}

type Msg = {
  id?: number;
  method?: string;
  result?: { targetInfos?: Array<{ targetId: string }> };
  params?: { targetInfo?: { targetId?: string } };
};

function collect(ws: WebSocket): Msg[] {
  const seen: Msg[] = [];
  ws.on("message", (raw) => seen.push(JSON.parse(rawDataToString(raw)) as Msg));
  return seen;
}

const announced = (seen: Msg[], method: string) =>
  seen.filter((m) => m.method === method).map((m) => m.params?.targetInfo?.targetId);

describe("the relay's per-tab socket", () => {
  const cleanup: Array<() => unknown> = [];

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "relay-owner-test-token");
  });

  afterEach(async () => {
    for (const step of cleanup.splice(0).toReversed()) {
      await step();
    }
    vi.unstubAllEnvs();
  });

  it("shows its client only the tab it is bound to; the root socket still sees all", async () => {
    const port = await getFreePort();
    const relay = await ensureChromeExtensionRelayServer({ cdpUrl: `http://127.0.0.1:${port}` });
    cleanup.push(() => relay.stop());
    const ext = await open(`ws://127.0.0.1:${port}/extension`, {
      origin: "chrome-extension://relay-test",
    });
    cleanup.push(() => ext.close());
    shareTab(ext, "tc-tab-1", "tab-a");
    shareTab(ext, "tc-tab-2", "tab-b");

    const auth = getChromeExtensionRelayAuthHeaders(`http://127.0.0.1:${port}`);
    await vi.waitFor(async () => {
      const list = (await (
        await fetch(`http://127.0.0.1:${port}/json/list`, { headers: auth })
      ).json()) as unknown[];
      expect(list).toHaveLength(2);
    });

    const tab = await open(`ws://127.0.0.1:${port}/cdp/page/tab-a`, auth);
    cleanup.push(() => tab.close());
    const root = await open(`ws://127.0.0.1:${port}/cdp`, auth);
    cleanup.push(() => root.close());
    const tabSeen = collect(tab);
    const rootSeen = collect(root);

    const autoAttach = {
      method: "Target.setAutoAttach",
      params: { autoAttach: true, flatten: true },
    };
    tab.send(JSON.stringify({ id: 1, ...autoAttach }));
    root.send(JSON.stringify({ id: 1, ...autoAttach }));
    tab.send(JSON.stringify({ id: 2, method: "Target.getTargets" }));

    await vi.waitFor(() => {
      expect(announced(tabSeen, "Target.attachedToTarget")).toEqual(["tab-a"]);
      expect(announced(rootSeen, "Target.attachedToTarget")).toEqual(["tab-a", "tab-b"]);
      expect(tabSeen.find((m) => m.id === 2)?.result?.targetInfos?.map((t) => t.targetId)).toEqual([
        "tab-a",
      ]);
    });

    // A tab shared later reaches the root client, never the socket bound to another tab.
    shareTab(ext, "tc-tab-3", "tab-c");
    await vi.waitFor(() => {
      expect(announced(rootSeen, "Target.attachedToTarget")).toContain("tab-c");
    });
    expect(announced(tabSeen, "Target.attachedToTarget")).not.toContain("tab-c");
    expect(announced(tabSeen, "Target.targetCreated")).toEqual(["tab-a"]);
  });
});
