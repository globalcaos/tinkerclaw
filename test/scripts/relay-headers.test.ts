// The skills that read a shared tab through the browser relay, against the real relay of this repo (the one that wants
// its token from every caller). Only the browser is a stand-in: a socket that plays the extension with one shared tab.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
// @ts-expect-error plain .mjs helper without types
import { relayHeaders } from "../../scripts/lib/relay-headers.mjs";
import { ensureChromeExtensionRelayServer } from "../../src/browser/extension-relay.js";
import { rawDataToString } from "../../src/infra/ws.js";

const ROOT = path.resolve(__dirname, "../..");
const CANONICAL = "scripts/lib/relay-headers.mjs";
const BEGIN = "// --- relayHeaders: begin (keep identical in every copy) ---";
const END = "// --- relayHeaders: end ---";
const GATEWAY_TOKEN = "FAKE-gateway-token";

const SKILLS = [
  {
    script: "skills/linkedin-hack/scripts/linkedin.mjs",
    args: () => ["me"],
    env: (port: number) => ({
      LINKEDIN_RELAY_HTTP: `http://127.0.0.1:${port}`,
      LINKEDIN_CDP_URL: `ws://127.0.0.1:${port}/cdp`,
    }),
    tab: "https://www.linkedin.com/feed/",
    reaches: "Runtime.evaluate",
  },
  {
    script: "skills/amazon-account/scripts/amazon-account.mjs",
    copy: "skills/amazon-account/scripts/cdp.mjs",
    args: () => ["capture"],
    env: (port: number) => ({ AMAZON_ACCOUNT_RELAY: `http://127.0.0.1:${port}` }),
    tab: "https://www.amazon.es/",
    reaches: "Runtime.evaluate",
  },
  {
    script: "skills/obramat/scripts/refresh_cookies.js",
    args: (port: number) => [String(port)],
    env: () => ({}),
    tab: "https://www.obramat.es/",
    reaches: "Network.getAllCookies",
  },
];

function block(file: string): string {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  return a >= 0 && b > a ? text.slice(a, b + END.length) : `no block in ${file}`;
}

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

describe("relayHeaders", () => {
  const cleanup: Array<() => unknown> = [];
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-headers-"));
    fs.mkdirSync(path.join(home, ".openclaw"));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", GATEWAY_TOKEN);
  });

  afterEach(async () => {
    for (const step of cleanup.splice(0).toReversed()) {
      await step();
    }
    vi.unstubAllEnvs();
  });

  /** The real relay with one shared tab; `commands` fills with what reaches the browser. */
  async function relayWithTab(url: string): Promise<{ port: number; commands: string[] }> {
    const port = await getFreePort();
    const relay = await ensureChromeExtensionRelayServer({ cdpUrl: `http://127.0.0.1:${port}` });
    cleanup.push(() => relay.stop());
    const ext = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
      headers: { origin: "chrome-extension://relay-test" },
    });
    cleanup.push(() => ext.close());
    await new Promise((resolve, reject) => {
      ext.once("open", resolve);
      ext.once("error", reject);
    });
    const commands: string[] = [];
    ext.on("message", (raw) => {
      const msg = JSON.parse(rawDataToString(raw)) as { id?: number; params?: { method?: string } };
      const method = msg.params?.method;
      if (!method) {
        return;
      }
      commands.push(method);
      const result =
        method === "Target.getTargetInfo"
          ? { targetInfo: { targetId: "shared", url, title: "Shared" } }
          : {};
      ext.send(JSON.stringify({ id: msg.id, result }));
    });
    ext.send(
      JSON.stringify({
        method: "forwardCDPEvent",
        params: {
          method: "Target.attachedToTarget",
          params: {
            sessionId: "tc-tab-1",
            targetInfo: { targetId: "shared", type: "page", title: "Shared", url },
            waitingForDebugger: false,
          },
        },
      }),
    );
    return { port, commands };
  }

  it("opens the relay's tab list, which is closed without it", async () => {
    const { port } = await relayWithTab("https://example.com/");
    const list = `http://127.0.0.1:${port}/json/list`;
    expect((await fetch(list)).status).toBe(401);
    expect((await fetch(list, { headers: relayHeaders(list) })).status).toBe(200);
  });

  it("reads the gateway token from openclaw.json when the environment has none", () => {
    const fromEnv = relayHeaders("http://127.0.0.1:18792");
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", undefined);
    expect(relayHeaders("http://127.0.0.1:18792")).toEqual({});
    fs.writeFileSync(
      path.join(home, ".openclaw", "openclaw.json"),
      JSON.stringify({ gateway: { auth: { token: GATEWAY_TOKEN } } }),
    );
    expect(relayHeaders("http://127.0.0.1:18792")).toEqual(fromEnv);
  });

  it("sends nothing to another machine, and never the gateway token itself", () => {
    expect(relayHeaders("http://relay.example:18792")).toEqual({});
    expect(relayHeaders("http://127.0.0.1.evil.example:18792")).toEqual({});
    expect(relayHeaders("not a url")).toEqual({});
    expect(JSON.stringify(relayHeaders("ws://127.0.0.1:18792/cdp"))).not.toContain(GATEWAY_TOKEN);
  });

  it.each(SKILLS)(
    "$script reaches a tab behind the token",
    async (skill) => {
      const { port, commands } = await relayWithTab(skill.tab);
      const child = spawn(process.execPath, [path.join(ROOT, skill.script), ...skill.args(port)], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          OPENCLAW_GATEWAY_TOKEN: GATEWAY_TOKEN,
          ...skill.env(port),
        },
      });
      cleanup.push(() => child.kill("SIGKILL"));
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      // The stand-in browser answers nothing useful, so the script gives up after its first question.
      await new Promise((resolve) => child.once("close", resolve));
      expect(commands, output).toContain(skill.reaches);
      expect(block(skill.copy ?? skill.script)).toBe(block(CANONICAL));
    },
    30_000,
  );
});
