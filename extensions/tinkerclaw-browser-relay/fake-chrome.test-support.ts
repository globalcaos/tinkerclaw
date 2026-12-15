/**
 * Loads the real chrome-extension/background.js against a stand-in `chrome`, so a test can fire the
 * events Chrome would fire (a message from a page, a click on the icon, a debugger detach) and see
 * what the worker does. Nothing reaches the network: `fetch` and `WebSocket` are stand-ins too. By
 * default fetch rejects and no socket opens; `online()` makes the relay answer.
 */
import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";

type Listener = (...args: unknown[]) => unknown;

/** A relay socket. It opens when the test calls `open()`, or at once when the relay is online. */
export class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
  private handlers = new Map<string, Listener[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, fn: Listener) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  private emit(type: string, ev: unknown) {
    for (const fn of this.handlers.get(type) ?? []) {
      fn(ev);
    }
  }
  open() {
    this.readyState = 1;
    this.emit("open", {});
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000, reason = "") {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
}

export type FakeChrome = {
  chrome: Record<string, unknown>;
  storage: Record<string, unknown>;
  session: Record<string, unknown>;
  /** Listeners by event path, e.g. "runtime.onMessage". */
  listeners: Map<string, Listener[]>;
  /** Every call to an API the stand-in has no answer for: [path, args]. */
  calls: Array<[string, unknown[]]>;
  fire(event: string, ...args: unknown[]): unknown[];
  /** Answers for specific APIs, by path. */
  answers: Map<string, (...args: unknown[]) => unknown>;
  /** Sockets the worker opened, in order. */
  sockets: FakeSocket[];
  /** URLs fetch was asked for, in order. */
  fetched: string[];
  /** Replaces fetch; the default rejects. */
  fetch: (url: string) => Promise<Response>;
  /** Whether a new socket opens by itself on the next tick. */
  autoOpen: boolean;
  /** Tabs that exist; tabs.get answers for these only. */
  tabIds: Set<number>;
  /** Tab ids passed to chrome.debugger.attach / detach, in order. */
  attached: number[];
  detached: number[];
};

const MANIFEST = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "chrome-extension/manifest.json"), "utf8"),
);

export const EXTENSION_ID = "relayextensionid";

function area(data: Record<string, unknown>) {
  return {
    get: (keys: unknown) => {
      const list = keys == null ? Object.keys(data) : Array.isArray(keys) ? keys : [keys];
      return Promise.resolve(
        Object.fromEntries(
          list.filter((k) => k in data).map((k) => [k, structuredClone(data[k as string])]),
        ),
      );
    },
    set: (patch: unknown) => {
      Object.assign(data, structuredClone(patch));
      return Promise.resolve();
    },
    remove: (keys: unknown) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        delete data[k as string];
      }
      return Promise.resolve();
    },
  };
}

export function makeFakeChrome(
  storage: Record<string, unknown> = {},
  session: Record<string, unknown> = {},
): FakeChrome {
  const listeners = new Map<string, Listener[]>();
  const calls: Array<[string, unknown[]]> = [];
  const answers = new Map<string, (...args: unknown[]) => unknown>();
  const tabIds = new Set<number>();
  const attached: number[] = [];
  const detached: number[] = [];

  for (const [name, data] of [
    ["local", storage],
    ["session", session],
  ] as const) {
    const a = area(data);
    answers.set(`storage.${name}.get`, a.get);
    answers.set(`storage.${name}.set`, a.set);
    answers.set(`storage.${name}.remove`, a.remove);
  }
  answers.set("runtime.getManifest", () => MANIFEST);
  answers.set("runtime.getURL", (p) => `chrome-extension://${EXTENSION_ID}/${String(p)}`);
  answers.set("i18n.getUILanguage", () => "en");
  answers.set("tabs.get", (id) =>
    tabIds.has(id as number)
      ? Promise.resolve({ id, url: `https://site.example/${String(id)}` })
      : Promise.reject(new Error(`No tab with id: ${String(id)}`)),
  );
  answers.set("tabs.group", () => Promise.resolve(1));
  answers.set("debugger.attach", (debuggee) => {
    attached.push((debuggee as { tabId: number }).tabId);
    return Promise.resolve();
  });
  answers.set("debugger.detach", (debuggee) => {
    detached.push((debuggee as { tabId: number }).tabId);
    return Promise.resolve();
  });
  answers.set("debugger.sendCommand", (debuggee, method) => {
    const tabId = (debuggee as { tabId: number }).tabId;
    if (method === "Target.getTargetInfo") {
      return Promise.resolve({
        targetInfo: { targetId: `target-${tabId}`, type: "page", title: "", url: "" },
      });
    }
    return Promise.resolve({});
  });

  const node = (prefix: string): unknown =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") {
          return undefined;
        }
        const at = prefix ? `${prefix}.${prop}` : prop;
        if (at === "runtime.id") {
          return EXTENSION_ID;
        }
        if (at === "runtime.lastError") {
          return undefined;
        }
        if (prop === "addListener") {
          return (fn: Listener) => {
            listeners.set(prefix, [...(listeners.get(prefix) ?? []), fn]);
          };
        }
        return node(at);
      },
      apply(_t, _this, args) {
        const answer = answers.get(prefix);
        if (answer) {
          return answer(...args);
        }
        calls.push([prefix, args]);
        return Promise.resolve([]);
      },
    });

  const chrome = node("") as Record<string, unknown>;
  return {
    chrome,
    storage,
    session,
    listeners,
    calls,
    answers,
    sockets: [],
    fetched: [],
    fetch: () => Promise.reject(new Error("no network in tests")),
    autoOpen: false,
    tabIds,
    attached,
    detached,
    fire(event, ...args) {
      return (listeners.get(event) ?? []).map((fn) => fn(...args));
    },
  };
}

/** The relay answers every HTTP probe and accepts every socket. */
export function online(fake: FakeChrome) {
  fake.fetch = () => Promise.resolve(new Response("ok"));
  fake.autoOpen = true;
}

/** Import a fresh copy of background.js wired to `fake`. Call `unload` afterwards. */
export async function loadBackground(fake: FakeChrome) {
  const consoleBefore = { log: console.log, warn: console.warn, error: console.error };
  vi.useFakeTimers({
    toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"],
  });
  vi.stubGlobal("chrome", fake.chrome);
  vi.stubGlobal("self", { addEventListener() {} });
  vi.stubGlobal("fetch", (url: string) => {
    fake.fetched.push(url);
    return fake.fetch(url);
  });
  vi.stubGlobal(
    "WebSocket",
    class extends FakeSocket {
      constructor(url: string) {
        super(url);
        fake.sockets.push(this);
        if (fake.autoOpen) {
          queueMicrotask(() => this.open());
        }
      }
    },
  );
  vi.resetModules();
  // @ts-expect-error: the extension is plain JavaScript without types.
  await import("./chrome-extension/background.js");
  return {
    unload() {
      Object.assign(console, consoleBefore);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

/** Let every pending promise chain run, and timers due within `ms`. */
export async function settle(ms = 0) {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
}
