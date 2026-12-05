import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ensureChromeExtensionRelayServer as ensureSdkRelay } from "openclaw/plugin-sdk/fork-browser-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { rawDataToString } from "../infra/ws.js";
import {
  ensureChromeExtensionRelayServer,
  getChromeExtensionRelayAuthHeaders,
} from "./extension-relay.js";
import { createBrowserRouteContext } from "./server-context.js";
import { makeState } from "./server-context.remote-tab-ops.harness.js";

// Two relays know the same port: the browser plugin's own and the one the relay plugin starts
// through the plugin SDK. Whichever binds first serves both, and the SDK one wants the relay
// token from every caller, the gateway itself included.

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

async function connectExtension(port: number): Promise<WebSocket> {
  const ext = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
    headers: { origin: "chrome-extension://relay-test" },
  });
  await new Promise((resolve, reject) => {
    ext.once("open", resolve);
    ext.once("error", reject);
  });
  return ext;
}

function shareTab(ext: WebSocket, sessionId: string, targetId: string, url: string): void {
  ext.send(
    JSON.stringify({
      method: "forwardCDPEvent",
      params: {
        method: "Target.attachedToTarget",
        params: {
          sessionId,
          targetInfo: { targetId, type: "page", title: "Shared", url },
          waitingForDebugger: false,
        },
      },
    }),
  );
}

describe("the tab list of the extension relay", () => {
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

  it("reaches a relay another plugin started, and lists its tabs", async () => {
    const port = await getFreePort();
    const cdpUrl = `http://127.0.0.1:${port}`;
    const owner = await ensureSdkRelay({ cdpUrl });
    cleanup.push(() => owner.stop());
    const second = await ensureChromeExtensionRelayServer({ cdpUrl });
    cleanup.push(() => second.stop());

    const ext = await connectExtension(port);
    cleanup.push(() => ext.close());
    shareTab(ext, "tc-tab-1", "shared-tab", "https://example.com/");

    const state = makeState("openclaw");
    state.resolved.profiles["chrome-relay"] = {
      driver: "existing-session",
      cdpUrl,
      color: "#00AA00",
    };
    const profile = createBrowserRouteContext({ getState: () => state }).forProfile("chrome-relay");

    expect(await profile.isReachable(2_000)).toBe(true);
    await vi.waitFor(async () => {
      expect((await profile.listTabs()).map((tab) => tab.targetId)).toEqual(["shared-tab"]);
    });
  });

  it.each([
    ["the browser plugin's relay", ensureChromeExtensionRelayServer],
    ["the SDK relay", ensureSdkRelay],
  ])("lists a tab at its current address (%s)", async (_name, startRelay) => {
    const port = await getFreePort();
    const relay = await startRelay({ cdpUrl: `http://127.0.0.1:${port}` });
    cleanup.push(() => relay.stop());
    const ext = await connectExtension(port);
    cleanup.push(() => ext.close());
    shareTab(ext, "tc-tab-1", "moved", "https://example.com/first");
    shareTab(ext, "tc-tab-2", "silent", "https://example.com/stays");

    // Chrome tells a tab's own debugger session nothing when the tab moves on; it answers when
    // asked. The second tab never answers, and must not hold the list up.
    const asked: string[] = [];
    ext.on("message", (raw) => {
      const msg = JSON.parse(rawDataToString(raw)) as {
        id?: number;
        params?: { method?: string; sessionId?: string };
      };
      if (msg.params?.method !== "Target.getTargetInfo") {
        return;
      }
      asked.push(msg.params.sessionId ?? "");
      if (msg.params.sessionId === "tc-tab-1") {
        ext.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfo: { targetId: "moved", url: "https://example.com/second", title: "Second" },
            },
          }),
        );
      }
    });

    const list = async () =>
      (await (
        await fetch(`http://127.0.0.1:${port}/json/list`, {
          headers: { "x-openclaw-relay-token": "relay-owner-test-token" },
        })
      ).json()) as Array<{ id: string; url: string; title: string }>;
    await vi.waitFor(async () => {
      expect((await list()).map(({ id, url, title }) => ({ id, url, title }))).toEqual([
        { id: "moved", url: "https://example.com/second", title: "Second" },
        { id: "silent", url: "https://example.com/stays", title: "Shared" },
      ]);
    }, 5_000);
    expect(new Set(asked)).toEqual(new Set(["tc-tab-1", "tc-tab-2"]));
  });

  it("sends the relay token to that relay only, and only while it is known", async () => {
    const port = await getFreePort();
    const relay = await ensureChromeExtensionRelayServer({ cdpUrl: `http://127.0.0.1:${port}` });
    cleanup.push(() => relay.stop());

    expect(
      Object.keys(getChromeExtensionRelayAuthHeaders(`http://127.0.0.1:${port}/json`)),
    ).toEqual(["x-openclaw-relay-token"]);
    expect(getChromeExtensionRelayAuthHeaders(`http://127.0.0.1:${port + 1}/json`)).toEqual({});
    expect(getChromeExtensionRelayAuthHeaders(`http://relay.example:${port}/json`)).toEqual({});
    await relay.stop();
    expect(getChromeExtensionRelayAuthHeaders(`http://127.0.0.1:${port}/json`)).toEqual({});
  });
});
