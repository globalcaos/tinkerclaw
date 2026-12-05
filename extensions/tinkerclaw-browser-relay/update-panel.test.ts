// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error: the extension is plain JavaScript without types.
import * as messages from "./chrome-extension/messages.js";
// @ts-expect-error: as above.
import * as panel from "./chrome-extension/update-panel.js";
import { FakeFolder, fakeStore } from "./fake-folder.test-support.js";

const NAME = "Relay under test";
const { en } = messages.LANGUAGES;
const page = fs.readFileSync(
  path.resolve(import.meta.dirname, "chrome-extension/options.html"),
  "utf8",
);

const byId = (id: string) => document.getElementById(id) as HTMLButtonElement;

describe("the Updates card of the real options page", () => {
  let installed: FakeFolder;
  let store: ReturnType<typeof fakeStore>;
  let state: object;
  let asked: object[];
  let storageChanged: (changes: object, area: string) => void;

  beforeEach(() => {
    document.documentElement.innerHTML = page.replace(/<script[^>]*><\/script>/g, "");
    installed = new FakeFolder({ "manifest.json": JSON.stringify({ name: NAME }) });
    store = fakeStore();
    state = {};
    asked = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("chrome", {
      i18n: { getUILanguage: () => "en-GB" },
      runtime: {
        id: "id",
        getManifest: () => ({ name: NAME, version: "1.3.0" }),
        getURL: (file: string) => `chrome-extension://id/${file}`,
        sendMessage: async (message: { tinkerUpdate: object }) =>
          void asked.push(message.tinkerUpdate),
      },
      storage: {
        local: { get: async () => ({ tinkerUpdate: state }) },
        onChanged: {
          addListener: (listener: typeof storageChanged) => {
            storageChanged = listener;
          },
        },
      },
      tabs: { create: vi.fn() },
    });
    vi.stubGlobal("fetch", async (url: string) => {
      const bytes = installed.files.get(url.replace("chrome-extension://id/", ""));
      if (!bytes) {
        throw new TypeError("Failed to fetch"); // Chrome does not answer 404 for the extension's own files.
      }
      return { ok: true, text: async () => new TextDecoder().decode(bytes) };
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function click() {
    byId("update-btn").click();
    expect(byId("update-btn").disabled).toBe(true);
    await vi.waitFor(() => expect(byId("update-btn").disabled).toBe(false));
    await vi.waitFor(() => expect(byId("update-status").textContent).not.toBe(en.checking));
  }

  it("asks for the folder once, keeps it, and only then tells the worker to look", async () => {
    await panel.mountUpdatePanel({ store });
    expect(byId("update-version").textContent).toBe(en.version("1.3.0"));
    expect(byId("update-status").textContent).toBe(en.noFolder);
    expect(byId("update-btn").textContent).toBe(en.choose);
    expect(byId("update-folder-help").hidden).toBe(false);

    const picker = vi.fn(async (_options: object) => installed);
    vi.stubGlobal("showDirectoryPicker", picker);
    await click();
    expect(picker).toHaveBeenCalledWith(expect.objectContaining({ mode: "readwrite" }));
    expect(store.values.get("folder")).toBe(installed);
    // Not the last step: the worker brings the page back, so that Chrome offers "every visit".
    expect(asked).toEqual([{}, { comeBack: true }]);
    expect(byId("update-folder-help").hidden).toBe(true);
  });

  it("asks for the last step when the page is back, and goes away once more to see how it was allowed", async () => {
    installed.permission = "prompt";
    await store.set("folder", installed);
    await panel.mountUpdatePanel({ store });
    expect(byId("update-status").textContent).toBe(en.lapsed);
    expect(byId("update-btn").textContent).toBe(en.allow);

    Object.assign(installed, { requestPermission: async () => "denied" });
    await click();
    expect(byId("update-status").textContent).toBe(en.denied);
    expect(byId("update-btn").textContent).toBe(en.allow); // There is nothing to update to.

    // Chrome answers "granted" for "this time" and for "every visit" alike.
    Object.assign(installed, {
      requestPermission: async () => (installed.permission = "granted"),
    });
    await click();
    expect(asked).toEqual([{}, { accepted: [] }, { comeBack: true }]);

    installed.permission = "prompt"; // It was "this time".
    await panel.mountUpdatePanel({ store });
    expect(byId("update-status").textContent).toBe(en.lapsed);
    installed.permission = "granted"; // It was "every visit".
    await panel.mountUpdatePanel({ store });
    expect(byId("update-status").textContent).toBe(en.upToDate);
    expect(byId("update-btn").hidden).toBe(true);
  });

  it("is read as UTF-8: without the charset Chrome showed the title's icon as four wrong letters", () => {
    expect(page).toMatch(/<head>\s*<meta charset="utf-8" \/>/);
  });

  it("does not keep a wrong folder, and closing the folder window changes nothing", async () => {
    await panel.mountUpdatePanel({ store });
    vi.stubGlobal("showDirectoryPicker", async () => new FakeFolder({ "photo.jpg": "holiday" }));
    await click();
    expect(byId("update-status").textContent).toBe(en.error["wrong-folder"]);
    expect(byId("update-btn").textContent).toBe(en.choose);

    const copy = new FakeFolder(installed.text());
    vi.stubGlobal("showDirectoryPicker", async () => copy);
    await click();
    expect(byId("update-status").textContent).toBe(en.error["wrong-folder"]);
    expect(copy.text()).toEqual(installed.text());

    vi.stubGlobal("showDirectoryPicker", async () => {
      throw new DOMException("closed", "AbortError");
    });
    await click();
    expect(byId("update-status").textContent).toBe(en.noFolder);
    expect(store.values.size).toBe(0);
    expect(asked).toEqual([{}]);
  });

  it("asks Chrome again after a lapse, and passes on the permissions that were on screen", async () => {
    installed.permission = "prompt";
    await store.set("folder", installed);
    state = { available: { version: "1.4.0", added: ["downloads"] } };
    await panel.mountUpdatePanel({ store });
    expect(byId("update-status").textContent).toContain("downloads");

    const requestPermission = vi.fn(async () => "denied");
    Object.assign(installed, { requestPermission });
    await click();
    expect(byId("update-status").textContent).toBe(en.denied);
    expect(asked).toEqual([{}]);

    // A check that ends while Chrome is asking must not widen what the click accepted.
    requestPermission.mockImplementation(async () => {
      state = { available: { version: "1.5.0", added: ["downloads", "cookies"] } };
      return "granted";
    });
    await click();
    expect(asked).toEqual([{}, { accepted: ["downloads"] }, { comeBack: true }]);
  });

  it("follows the worker while the page is open", async () => {
    installed.permission = "granted";
    await store.set("folder", installed);
    await panel.mountUpdatePanel({ store });
    state = { installing: true };
    storageChanged({ tinkerUpdate: {} }, "local");
    await vi.waitFor(() => expect(byId("update-status").textContent).toBe(en.installing));
    expect(byId("update-btn").hidden).toBe(true);
  });
});
