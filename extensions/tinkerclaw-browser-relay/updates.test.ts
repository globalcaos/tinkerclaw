import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error: the extension is plain JavaScript without types.
import * as messages from "./chrome-extension/messages.js";
// @ts-expect-error: as above.
import * as panel from "./chrome-extension/update-panel.js";
// @ts-expect-error: as above.
import * as updates from "./chrome-extension/updates.js";
import { bytesOf, FakeFolder, fakeStore } from "./fake-folder.test-support.js";

const NAME = "Relay under test";
const ID = "abcdefghijklmnop";
const BASE = `chrome-extension://${ID}/`;
const RELAY = { host: "relay.example", port: 18792, token: "test-token" };
const OPTIONS = { id: ID, url: `${BASE}options.html`, tab: { id: 7 } };

const manifest = (version: string, permissions = ["tabs", "alarms"]) => ({
  manifest_version: 3,
  name: NAME,
  version,
  permissions,
});
const filesOf = (version: string, permissions?: string[]): Record<string, string> => ({
  "background.js": `background ${version}`,
  "manifest.json": JSON.stringify(manifest(version, permissions)),
});

type State = {
  available?: { version: string; added: string[] } | null;
  installError?: string | null;
  checkError?: string | null;
  installed?: { from: string; to: string } | null;
  installing?: boolean;
  tried?: string;
};

/** A second, the default, is too short on a machine that is busy with something else. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** One computer: a folder with 1.3.0, the relay that offers `offered`, and Chrome around them. */
function computer(offered: Record<string, string> | null = filesOf("1.4.0")) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const folder = new FakeFolder(filesOf("1.3.0"));
  const store = fakeStore({ folder });
  const storage: Record<string, unknown> = {};
  const alarms = new Map<string, object>();
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const self = {
    folder,
    store,
    alarms,
    requests,
    offered,
    driven: false,
    reloads: 0,
    waiting: [] as boolean[],
    optionsOpened: 0,
    optionsIsOpen: false,
    tabMoves: [] as Array<{ tabId: number; url: string }>,
    status: 200,
    state: () => (storage[updates.STATE_KEY] ?? {}) as State,
    boot,
  };

  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith(BASE)) {
      const bytes = folder.files.get(url.slice(BASE.length));
      if (!bytes) {
        throw new TypeError("Failed to fetch"); // Chrome does not answer 404 for the extension's own files.
      }
      return new Response(Buffer.from(bytes));
    }
    requests.push({ url, init });
    if (!self.offered) {
      throw new TypeError("Failed to fetch");
    }
    const root = `http://${RELAY.host}:${RELAY.port}/extension/update`;
    if (self.status !== 200 || !url.startsWith(root)) {
      return new Response("no", { status: self.status === 200 ? 404 : self.status });
    }
    if (url === root) {
      const files = Object.entries(self.offered).map(([path, text]) => ({
        path,
        size: bytesOf(text).length,
        sha256: crypto.createHash("sha256").update(text).digest("hex"),
      }));
      const { version } = JSON.parse(self.offered["manifest.json"]);
      return Response.json({ version, files, signature: "" });
    }
    return new Response(self.offered[url.slice(`${root}/files/`.length)]);
  });

  /** Chrome starts the extension's worker from what the folder holds at that moment. */
  function boot({ publicKey = "" } = {}) {
    const running = JSON.parse(folder.text()["manifest.json"]);
    const listeners: Record<string, (...args: unknown[]) => unknown> = {};
    const event = (name: string) => ({
      addListener: (listener: (...args: unknown[]) => unknown) => {
        listeners[name] = listener;
      },
    });
    vi.stubGlobal("chrome", {
      runtime: {
        id: ID,
        getManifest: () => running,
        getURL: (path: string) => BASE + path,
        getPlatformInfo: async () => ({}),
        reload: () => self.reloads++,
        openOptionsPage: async () => void self.optionsOpened++,
        getContexts: async () => (self.optionsIsOpen ? [{ contextType: "TAB" }] : []),
        onStartup: event("startup"),
        onInstalled: event("installed"),
        onMessage: event("message"),
      },
      storage: {
        local: {
          get: async (key: string) => structuredClone({ [key]: storage[key] }),
          set: async (values: object) => void Object.assign(storage, structuredClone(values)),
        },
      },
      alarms: {
        get: async (name: string) => alarms.get(name),
        create: async (name: string, info: object) => void alarms.set(name, info),
        onAlarm: event("alarm"),
      },
      tabs: {
        update: async (tabId: number, { url }: { url: string }) => {
          self.tabMoves.push({ tabId, url });
        },
        get: async () => ({ url: self.tabMoves.at(-1)?.url }),
      },
    });
    updates.startUpdates({
      resolveRelay: async () => RELAY,
      isDriven: () => self.driven,
      onWaiting: (waiting: boolean) => self.waiting.push(waiting),
      store,
      publicKey,
    });
    /** What the options page sends; resolves when the worker is done with it. */
    const ask = (
      request: { accepted?: string[]; comeBack?: boolean } = {},
      sender: object = OPTIONS,
    ) =>
      new Promise((resolve) => {
        listeners.message({ tinkerUpdate: request }, sender, resolve);
      });
    return {
      ask,
      alarm: (name: string) => listeners.alarm({ name }),
      startup: () => listeners.startup(),
      /** The jobs run one after the other, so a refused question is not enough: look at the state. */
      idle: () => until(() => expect(self.state().installing).toBe(false)),
    };
  }
  return self;
}

describe("a newer version on the relay", () => {
  it("installs itself when the folder is allowed and no tab is being driven", async () => {
    const pc = computer();
    pc.boot().startup();
    await until(() => expect(pc.reloads).toBe(1));
    expect(pc.folder.text()).toEqual(filesOf("1.4.0"));
    expect(pc.state().installed).toMatchObject({ from: "1.3.0", to: "1.4.0" });

    const after = pc.boot();
    await after.ask();
    expect(pc.state()).toMatchObject({ available: null, installError: null, checkError: null });
    expect(pc.waiting.at(-1)).toBe(false);
    expect(pc.reloads).toBe(1);
  });

  it("asks only the configured relay, with its token, and follows no redirect", async () => {
    const pc = computer();
    await pc.boot().ask();
    const root = `http://${RELAY.host}:${RELAY.port}/extension/update`;
    expect(pc.requests.map((request) => request.url)).toEqual([
      root,
      `${root}/files/manifest.json`,
      `${root}/files/background.js`,
      `${root}/files/manifest.json`,
    ]);
    for (const { init } of pc.requests) {
      expect(init).toMatchObject({
        headers: { "x-openclaw-relay-token": RELAY.token },
        redirect: "error",
      });
    }
  });

  it("waits while a tab is driven, and tries again by itself", async () => {
    const pc = computer();
    pc.driven = true;
    const worker = pc.boot();
    await worker.ask();
    expect(pc.reloads).toBe(0);
    expect(pc.folder.log).toEqual([]);
    expect(pc.waiting.at(-1), "nobody has to click, so no arrow on the icon").toBe(false);
    expect([...pc.alarms.keys()]).toEqual(["tinkerclaw-update-check", "tinkerclaw-update-retry"]);

    pc.driven = false;
    worker.alarm("tinkerclaw-update-retry");
    await until(() => expect(pc.reloads).toBe(1));
  });

  it("does not reload under a tab that is taken while the files are written, only once it is free", async () => {
    const pc = computer();
    pc.folder.beforeChange = (path) => {
      pc.driven ||= path === "background.js";
    };
    const worker = pc.boot();
    await worker.ask();
    expect(pc.reloads).toBe(0);
    expect(pc.state().installing).toBe(false);
    expect(pc.waiting.at(-1), "nobody has to click, so no arrow on the icon").toBe(false);
    expect([...pc.alarms.keys()]).toContain("tinkerclaw-update-retry");

    worker.alarm("tinkerclaw-update-retry"); // still in use
    await worker.ask();
    expect(pc.reloads).toBe(0);

    pc.driven = false;
    pc.folder.beforeChange = () => {};
    worker.alarm("tinkerclaw-update-retry");
    await until(() => expect(pc.reloads).toBe(1));
    expect(pc.folder.text()).toEqual(filesOf("1.4.0"));
    expect(pc.state().installed).toMatchObject({ from: "1.3.0", to: "1.4.0" });
  });

  it("counts a command as driving for five minutes, but not the question where a tab is", async () => {
    let now = 1_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const driving = updates.watchDriving();
    const list = async () => {
      expect(driving.isDriven()).toBe(false);
      return "tab";
    };
    expect(await driving.during("Target.getTargetInfo", list)).toBe("tab");
    expect(driving.isDriven()).toBe(false); // Somebody who lists the tabs every minute blocks nothing.

    const fail = async () => {
      expect(driving.isDriven()).toBe(true);
      throw new Error("no such node");
    };
    await expect(driving.during("DOM.focus", fail)).rejects.toThrow("no such node");
    now += 299_000;
    expect(driving.isDriven()).toBe(true);
    now += 1_000;
    expect(driving.isDriven()).toBe(false);
  });

  it("installs at once on a click, driven or not", async () => {
    const pc = computer();
    pc.driven = true;
    await pc.boot().ask({ accepted: [] });
    expect(pc.reloads).toBe(1);
  });

  it("brings the options page back after the reload, only if it was open", async () => {
    for (const open of [false, true]) {
      const pc = computer();
      pc.optionsIsOpen = open;
      pc.boot().startup(); // By itself, not on a click in that page.
      await until(() => expect(pc.reloads).toBe(1));
      await pc.boot().ask();
      expect(pc.optionsOpened, `open: ${open}`).toBe(open ? 1 : 0);
    }
  });

  it("keeps the arrow when the worker starts again, as long as a click is needed", async () => {
    const pc = computer();
    pc.folder.permission = "prompt";
    await pc.boot().ask();
    expect(pc.waiting.at(-1)).toBe(true);
    pc.waiting.length = 0;
    await pc.boot().idle();
    await until(() => expect(pc.waiting).toEqual([true]));
  });

  it("takes the options page away for a second and brings it back, without a look at the folder", async () => {
    const pc = computer();
    const worker = pc.boot();
    await worker.idle();
    const look = vi.spyOn(pc.folder, "queryPermission");
    await worker.ask({ comeBack: true });
    // Not about:blank: Chrome counts that as a page of the extension and forgets nothing.
    expect(pc.tabMoves).toEqual([
      { tabId: 7, url: `chrome://extensions/?id=${ID}` },
      { tabId: 7, url: OPTIONS.url },
    ]);
    // A look from here keeps the permission of the folder window alive, and Chrome then never offers
    // "Allow on every visit".
    expect(look).not.toHaveBeenCalled();
  });

  it("only shows itself when there is no folder, or when Chrome has to ask again", async () => {
    const pc = computer();
    pc.folder.permission = "prompt";
    await pc.boot().ask();
    expect(pc.state().available).toEqual({ version: "1.4.0", added: [] });
    expect(pc.waiting.at(-1)).toBe(true);

    await pc.store.delete("folder");
    await pc.boot().ask({ accepted: [] });
    expect(pc.reloads).toBe(0);
    expect(pc.folder.log).toEqual([]);
  });

  it("waits for a click when it wants a new permission, and only for the one that was shown", async () => {
    const pc = computer(filesOf("1.4.0", ["tabs", "alarms", "downloads"]));
    const worker = pc.boot();
    await worker.ask();
    expect(pc.state().available).toEqual({ version: "1.4.0", added: ["downloads"] });
    await worker.ask({ accepted: [] });
    expect(pc.reloads).toBe(0);
    await worker.ask({ accepted: ["downloads"] });
    expect(pc.reloads).toBe(1);
  });

  it("never installs the same or an older version, click or not", async () => {
    for (const version of ["1.3.0", "1.2.1"]) {
      const pc = computer(filesOf(version));
      await pc.boot().ask({ accepted: [] });
      expect(pc.state().available, version).toBeNull();
      expect(pc.folder.text(), version).toEqual(filesOf("1.3.0"));
      expect(pc.reloads, version).toBe(0);
    }
  });

  it("refuses an unsigned one when the extension holds a public key", async () => {
    const pc = computer();
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    await pc.boot({ publicKey: raw }).ask({ accepted: [] });
    expect(pc.state().checkError).toBe("bad-signature");
    expect(pc.reloads).toBe(0);
    expect(pc.folder.log).toEqual([]);
  });

  it("says why when the relay is away, refuses the token or is too old to offer updates", async () => {
    const pc = computer(null);
    const worker = pc.boot();
    await worker.ask();
    expect(pc.state().checkError).toBe("unreachable");
    pc.offered = filesOf("1.4.0");
    for (const [status, code] of [
      [401, "unauthorized"],
      [403, "unauthorized"],
      [404, "unsupported"],
      [500, "unreachable"],
    ] as const) {
      pc.status = status;
      await worker.ask();
      expect(pc.state().checkError).toBe(code);
    }
    expect(pc.reloads).toBe(0);
  });
});

describe("when something goes wrong", () => {
  it("puts the old files back and does not try again by itself, only on a click", async () => {
    const pc = computer();
    let broken = true;
    pc.folder.beforeChange = (path) => {
      if (broken && path === "manifest.json") {
        broken = false;
        throw new DOMException("Blocked by Safe Browsing.", "AbortError");
      }
    };
    const worker = pc.boot();
    await worker.ask();
    expect(pc.state()).toMatchObject({ installing: false, installError: "write" });
    expect(pc.folder.text()).toEqual(filesOf("1.3.0"));

    await worker.ask();
    expect(pc.reloads).toBe(0);
    await worker.ask({ accepted: [] });
    expect(pc.reloads).toBe(1);
    expect(pc.folder.text()).toEqual(filesOf("1.4.0"));
  });

  it("undoes an update Chrome was closed in the middle of, then reloads the old version", async () => {
    const pc = computer();
    const old = filesOf("1.3.0");
    await pc.store.set("backup", {
      to: "1.4.0",
      files: [
        { path: "background.js", bytes: bytesOf(old["background.js"]) },
        { path: "manifest.json", bytes: bytesOf(old["manifest.json"]) },
      ],
    });
    pc.folder.files.set("background.js", bytesOf("background 1.4.0"));
    pc.boot();
    await until(() => expect(pc.reloads).toBe(1));
    expect(pc.folder.text()).toEqual(old);
    expect(pc.state().installError).toBe("undone");
    expect(pc.store.values.has("backup")).toBe(false);
    // It does not try that version again by itself, so the arrow is there from the first moment.
    pc.boot();
    await until(() => expect(pc.waiting).toEqual([true]));
  });

  it("writes nothing new while it cannot undo, and undoes first once the folder is allowed", async () => {
    const pc = computer();
    await pc.store.set("backup", {
      to: "1.4.0",
      files: [{ path: "background.js", bytes: bytesOf("background 1.3.0") }],
    });
    pc.folder.files.set("background.js", bytesOf("background 1.4.0"));
    pc.folder.permission = "prompt";
    const worker = pc.boot();
    await worker.ask();
    expect(pc.state().installError).toBe("interrupted");
    expect(pc.waiting.at(-1)).toBe(true);
    expect(pc.folder.log).toEqual([]);

    pc.folder.permission = "granted";
    await worker.ask({ accepted: [] });
    expect(pc.folder.text()).toEqual(filesOf("1.3.0"));
    expect(pc.reloads).toBe(1);
  });

  it("keeps the new version when only the last step, forgetting the old files, was missing", async () => {
    const pc = computer(filesOf("1.3.0"));
    await pc.store.set("backup", {
      to: "1.3.0",
      files: [{ path: "background.js", bytes: bytesOf("background 1.2.9") }],
    });
    await pc.boot().ask();
    expect(pc.folder.text()).toEqual(filesOf("1.3.0"));
    expect(pc.store.values.has("backup")).toBe(false);
    expect(pc.reloads).toBe(0);
  });

  it("notices a reload that did not bring the new version", async () => {
    const pc = computer();
    await pc.boot().ask();
    expect(pc.reloads).toBe(1);
    // Chrome still runs 1.3.0, whatever the folder holds.
    for (const [path, text] of Object.entries(filesOf("1.3.0"))) {
      pc.folder.files.set(path, bytesOf(text));
    }
    await pc.boot().ask();
    expect(pc.state()).toMatchObject({ installed: null, installError: "not-reloaded" });
    expect(pc.reloads).toBe(1);
  });

  it("listens to the options page and to nobody else", async () => {
    const pc = computer();
    const worker = pc.boot();
    for (const sender of [
      { id: ID, url: "https://example.com/" },
      { id: ID },
      { id: "another-extension", url: `${BASE}options.html` },
    ]) {
      expect(await worker.ask({ accepted: ["downloads"] }, sender)).toEqual({ ok: false });
    }
    await worker.idle();
    expect(pc.requests).toEqual([]);
    expect(pc.reloads).toBe(0);
  });
});

describe("what the options page says", () => {
  const { en, es, ca } = messages.LANGUAGES;

  it("has the same texts in the three languages and falls back to English", () => {
    const shape = (table: object) =>
      Object.entries(table).map(([key, value]) => [
        key,
        typeof value === "object" ? Object.keys(value) : typeof value,
      ]);
    expect(shape(es)).toEqual(shape(en));
    expect(shape(ca)).toEqual(shape(en));
    expect(messages.pageText("es-419")).toBe(es);
    expect(messages.pageText("ca")).toBe(ca);
    expect(messages.pageText("de")).toBe(en);
  });

  it("offers the one button that fits the situation", () => {
    const newer = { version: "1.4.0", added: [] as string[] };
    const look = (state: object, folder: string, extra = {}) => {
      const view = panel.describeUpdate({ text: en, state, folder, checking: false, ...extra });
      expect(view.message, JSON.stringify({ state, folder, extra })).toEqual(expect.any(String));
      return [view.button?.label ?? null, view.button?.action ?? null];
    };
    expect(look({}, "none")).toEqual([en.choose, "choose"]);
    expect(look({ available: newer }, "none")).toEqual([en.choose, "choose"]);
    expect(look({ available: newer }, "prompt")).toEqual([en.update, "install"]);
    expect(look({ available: newer }, "granted")).toEqual([en.update, "install"]);
    expect(look({}, "prompt")).toEqual([en.allow, "install"]);
    expect(look({}, "granted")).toEqual([null, null]);
    expect(look({ installed: { to: "1.4.0", at: Date.now() } }, "prompt")).toEqual([
      en.allow,
      "install",
    ]);
    expect(look({ installing: true, available: newer }, "granted")).toEqual([null, null]);
    expect(look({ available: newer, installError: "write" }, "granted")).toEqual([
      en.update,
      "install",
    ]);
    expect(look({ available: newer, installError: "wrong-folder" }, "granted")).toEqual([
      en.choose,
      "choose",
    ]);
    expect(look({ installError: "interrupted" }, "prompt")).toEqual([en.update, "install"]);
    expect(look({}, "none", { pageError: "wrong-folder" })).toEqual([en.choose, "choose"]);
  });

  it("names the new permissions before the click", () => {
    const view = panel.describeUpdate({
      text: en,
      state: { available: { version: "1.4.0", added: ["downloads"] } },
      folder: "granted",
      checking: false,
    });
    expect(view.message).toContain("downloads");
    expect(view.message).toContain("chrome://extensions");
  });
});
