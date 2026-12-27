// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const page = fs.readFileSync(
  path.resolve(import.meta.dirname, "chrome-extension/options.html"),
  "utf8",
);

const field = (id: string) => document.getElementById(id) as HTMLInputElement;

describe("the relay host on the real options page", () => {
  let stored: Record<string, unknown>;
  let fetched: string[];

  beforeEach(() => {
    document.documentElement.innerHTML = page.replace(/<script[^>]*><\/script>/g, "");
    stored = { relayToken: "token-A" };
    fetched = [];
    vi.stubGlobal("chrome", {
      i18n: { getUILanguage: () => "en" },
      runtime: { getManifest: () => ({ name: "Relay under test", version: "1.3.0" }) },
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async () => ({ ...stored }),
          set: async (values: object) => void Object.assign(stored, values),
        },
        onChanged: { addListener() {} },
      },
    });
    // The Updates card has its own tests (update-panel.test.ts). Here its database never answers.
    vi.stubGlobal("indexedDB", { open: () => new EventTarget() });
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return { ok: true };
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Open the page, and wait until it has shown the saved host and asked for it. */
  async function open() {
    vi.resetModules();
    // @ts-expect-error: the extension is plain JavaScript without types.
    await import("./chrome-extension/options.js");
    await vi.waitFor(() => expect(fetched).toHaveLength(1));
  }

  it.each([
    ["2001:db8::7", "[2001:db8::7]"],
    [" ::1 ", "[::1]"],
    ["[2001:db8::7]", "[2001:db8::7]"],
    ["192.0.2.10", "192.0.2.10"],
    ["relay.example", "relay.example"],
    ["", "127.0.0.1"],
  ])("typed as '%s' is saved and tested as %s", async (typed, host) => {
    await open();
    field("host").value = typed;
    field("save-btn").click();
    await vi.waitFor(() => expect(fetched).toHaveLength(2));
    expect(stored.relayHost).toBe(host);
    expect(fetched[1]).toBe(`http://${host}:18792/`);
  });

  it("saved without brackets by an older version is still reached", async () => {
    stored.relayHost = "2001:db8::7";
    await open();
    expect(fetched).toEqual(["http://[2001:db8::7]:18792/"]);
  });
});
