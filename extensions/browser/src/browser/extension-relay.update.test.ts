import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import {
  ensureChromeExtensionRelayServer as ensureSdkRelay,
  type ChromeExtensionUpdate,
} from "openclaw/plugin-sdk/fork-browser-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error: a build script, plain JavaScript without types.
import * as signer from "../../../../scripts/browser-extension-sign.mjs";
// @ts-expect-error: the extension is plain JavaScript without types.
import * as extension from "../../../tinkerclaw-browser-relay/chrome-extension/update-core.js";
import { bundledChromeExtensionDir } from "./chrome-extension-files.js";
import { ensureChromeExtensionRelayServer } from "./extension-relay.js";

const TOKEN = "relay-update-test-token";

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

// An address of this machine that is not loopback: the relay sees such a caller as remote.
const outsideAddress = Object.values(os.networkInterfaces())
  .flatMap((list) => list ?? [])
  .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;

// Two plugins know the same port, and whichever binds first serves the browsers: both must offer updates.
const relays = [
  { owner: "the browser plugin", ensure: ensureChromeExtensionRelayServer },
  {
    owner: "the relay plugin",
    ensure: (opts: { cdpUrl: string; bindHost?: string }) =>
      ensureSdkRelay({
        ...opts,
        extensionFiles: { dir: bundledChromeExtensionDir(), warn: () => {} },
      }),
  },
];

describe.each(relays)("extension updates through the relay of $owner", ({ ensure }) => {
  let stop: (() => Promise<void>) | null = null;

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", TOKEN);
  });

  afterEach(async () => {
    await stop?.();
    stop = null;
    vi.unstubAllEnvs();
  });

  async function startRelay(bindHost?: string) {
    const port = await getFreePort();
    const relay = await ensure({
      cdpUrl: `http://127.0.0.1:${port}`,
      bindHost,
    });
    stop = relay.stop;
    return `http://${bindHost ?? "127.0.0.1"}:${port}/extension/update`;
  }

  it("serves the bundled extension to this machine without a token", async () => {
    const url = await startRelay();
    const update = (await (await fetch(url)).json()) as ChromeExtensionUpdate;
    expect(update.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(update.files.map((file) => file.path)).toContain("manifest.json");
    const manifest = (await (await fetch(`${url}/files/manifest.json`)).json()) as {
      version: string;
    };
    expect(manifest.version).toBe(update.version);
  });

  it("offers what the extension's own checks accept, file by file", async () => {
    const url = await startRelay();
    const update = extension.parseUpdate(await (await fetch(url)).json());
    const fetchFile = async (name: string) =>
      new Uint8Array(await (await fetch(`${url}/files/${name}`)).arrayBuffer());
    const files = await extension.downloadFiles(update, fetchFile);
    expect([...files.keys()]).toEqual(update.files.map((file: { path: string }) => file.path));
    expect(files.size).toBeGreaterThan(5);
  });

  it("lists exactly what the release signature covers", async () => {
    const url = await startRelay();
    const update = (await (await fetch(url)).json()) as ChromeExtensionUpdate;
    const signed = signer.releaseOf(signer.EXTENSION_DIR) as ChromeExtensionUpdate;
    const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);
    expect(update.version).toBe(signed.version);
    expect(update.files.toSorted(byPath)).toEqual(signed.files.toSorted(byPath));
  });

  it("refuses a web page, and lets the extension's origin read the answer", async () => {
    const url = await startRelay();
    const page = await fetch(url, { headers: { Origin: "https://example.com" } });
    expect(page.status).toBe(403);
    const origin = "chrome-extension://relay-test";
    const extension = await fetch(url, { headers: { Origin: origin } });
    expect(extension.status).toBe(200);
    expect(extension.headers.get("access-control-allow-origin")).toBe(origin);
  });

  it.skipIf(!outsideAddress)("asks any other machine for the token, list and files", async () => {
    const url = await startRelay(outsideAddress);
    for (const target of [url, `${url}/files/manifest.json`, `${url}/files/nothing.js`]) {
      expect((await fetch(target)).status, target).toBe(401);
      const wrong = await fetch(target, { headers: { "x-openclaw-relay-token": "wrong" } });
      expect(wrong.status, target).toBe(401);
    }
    const right = await fetch(url, { headers: { "x-openclaw-relay-token": TOKEN } });
    expect(right.status).toBe(200);
  });
});
