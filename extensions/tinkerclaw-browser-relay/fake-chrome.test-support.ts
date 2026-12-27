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
  /** A message from the relay. */
  receive(message: unknown) {
    this.emit("message", { data: JSON.stringify(message) });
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

/** A page load, told to the debugger client in the order and with the ids of Chrome 157. */
export type PageLoad = {
  to: string;
  /** The address as the page asks for it, when Chrome changes it on the way: https, no fragment. */
  askedAs?: string;
  /** Who asks for it, e.g. "scriptInitiated"; left out when nobody in the page does (a typed address). */
  reason?: string;
  /** Addresses of the functions that led to it, the last one called first; "" is code without one. */
  stack?: string[];
  /** Where the server sends it on to. */
  redirectTo?: string;
  /** Set for a frame inside the page. */
  frameId?: string;
  /** Time from asking to the start: a form leaves in a later task. */
  startsAfterMs?: number;
  /**
   * Only a page from the network can be held. The others take `takesMs`; a stop in time ends them. The
   * page of a service worker comes from the network too if service workers are bypassed from before the
   * page asks for it until the load begins. Chrome 157 often begins before it hears an answer to the ask.
   */
  from?: "network" | "service worker" | "history" | "history cache" | "earlier session";
  /** 20 when left out; a page from the network is there at once then. */
  takesMs?: number;
  /** Chrome shows a warning in place of the page. Until the next page the debugger may do nothing. */
  warning?: boolean;
};

/** How Chrome calls a move through history. "restore": the entry is older than the browser session. */
const BY_HISTORY = new Map([
  ["history", "historyDifferentDocument"],
  ["history cache", "historyDifferentDocument"],
  ["earlier session", "restore"],
]);

type FetchPattern = { urlPattern?: string; resourceType?: string };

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
  /** Address of a tab, when the default https://site.example/<id> will not do. */
  urls: Map<number, string>;
  /** Commands passed to chrome.debugger.sendCommand, in order. */
  commands: Array<{ tabId: number; method: string; params?: unknown }>;
  /** Tabs the debugger is on right now. Like Chrome, the stand-in refuses to attach it twice. */
  debugged: Set<number>;
  /** Tabs it was attached to / detached from, in order. */
  attached: number[];
  detached: number[];
  /** What a script of the relay does in the page, by its text. It may return the answer. */
  scripts: Map<string, () => unknown>;
  /** The page of a tab loads another one. Done when the tab shows it, or when it was refused. */
  load(tabId: number, load: PageLoad): Promise<void>;
  /** Started with --extensions-on-chrome-urls: Chrome takes the debugger off its own pages later. */
  seesChromePages: boolean;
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

/** A request as Chrome reports it. */
function requestOf(address: string) {
  const [url, fragment] = address.split("#");
  return fragment === undefined ? { url } : { url, urlFragment: `#${fragment}` };
}

const pass = (ms = 0) => (ms > 0 ? new Promise((done) => setTimeout(done, ms)) : undefined);

/** The part of Chrome that loads pages: which events it sends, and what holds or stops a load. */
function fakePageLoads(
  urls: Map<number, string>,
  send: (tabId: number, method: string, params: object) => void,
  /** One of Chrome's own pages starts to load, or is there. */
  onChromePage: (tabId: number, isThere: boolean) => void,
) {
  const enabled = new Map<number, Set<string>>();
  const patterns = new Map<number, FetchPattern[]>();
  const held = new Map<string, { tabId: number; decide: (goesOn: boolean) => void }>();
  const stops = new Map<number, () => void>();
  const bypassed = new Set<number>();
  const warned = new Set<number>();
  const loading = new Map<number, Promise<void>>();
  let count = 0;

  const tell = (tabId: number, method: string, params: object) => {
    if (enabled.get(tabId)?.has(method.split(".")[0])) {
      send(tabId, method, params);
    }
  };
  const letAllGo = (tabId: number) => {
    patterns.delete(tabId);
    for (const [requestId, hold] of held) {
      if (hold.tabId === tabId) {
        held.delete(requestId);
        hold.decide(true);
      }
    }
  };

  /** Resolves to whether the load goes on. Pages of Chrome or of an extension are never held. */
  function hold(tabId: number, networkId: string, frameId: string, url: string) {
    const isHeld = patterns
      .get(tabId)
      ?.some(
        ({ urlPattern = "*", resourceType = "Document" }) =>
          resourceType === "Document" &&
          new RegExp(`^${urlPattern.replaceAll(".", "\\.").replaceAll("*", ".*")}$`).test(url),
      );
    if (!isHeld || !/^(https?|file):/.test(url)) {
      return Promise.resolve(true);
    }
    const requestId = `interception-${++count}`;
    return new Promise<boolean>((decide) => {
      held.set(requestId, { tabId, decide });
      send(tabId, "Fetch.requestPaused", {
        requestId,
        networkId,
        frameId,
        resourceType: "Document",
        request: requestOf(url),
      });
    });
  }

  /** What the browser does and reports once a load begins. */
  async function browse(tabId: number, load: PageLoad, mainFrame: string, wasBypassed: boolean) {
    const { to, stack, redirectTo, frameId = mainFrame, takesMs = 20 } = load;
    const loaderId = `load-${++count}`;
    const isBypassed = load.from === "service worker" && wasBypassed && bypassed.has(tabId);
    const from = isBypassed ? "network" : (load.from ?? "network");
    let stopped = false;
    if (frameId === mainFrame) {
      stops.get(tabId)?.(); // a new load takes the place of the one before
    }
    stops.set(tabId, () => {
      stopped = true;
    });
    tell(tabId, "Page.frameStartedNavigating", {
      frameId,
      url: to,
      loaderId,
      navigationType: BY_HISTORY.get(from) ?? "differentDocument",
    });
    const hops = redirectTo ? [to, redirectTo] : [to];
    const initiator = stack
      ? { type: "script", stack: { callFrames: stack.map((url) => ({ functionName: "", url })) } }
      : { type: "other" };
    for (const url of from === "history cache" || to === "about:blank" ? [] : hops) {
      if (url.startsWith("chrome:")) {
        onChromePage(tabId, false);
      }
      tell(tabId, "Network.requestWillBeSent", {
        requestId: loaderId,
        loaderId,
        type: "Document",
        frameId,
        initiator,
        request: requestOf(url),
        ...(url === to ? {} : { redirectResponse: { status: 302 } }),
      });
      if (from !== "service worker" && !(await hold(tabId, loaderId, frameId, url))) {
        return;
      }
    }
    if (from === "service worker" || from === "history cache" || load.takesMs) {
      await pass(takesMs);
    }
    if (stopped) {
      return;
    }
    const url = hops.at(-1)!;
    const inside = frameId === mainFrame ? {} : { parentId: mainFrame };
    if (frameId === mainFrame) {
      urls.set(tabId, url);
      warned[load.warning ? "add" : "delete"](tabId);
      if (url.startsWith("chrome:")) {
        onChromePage(tabId, true);
      }
    }
    const shown = load.warning
      ? { url: "chrome-error://chromewebdata/", unreachableUrl: url }
      : { url };
    tell(tabId, "Page.frameNavigated", {
      type: from === "history cache" ? "BackForwardCacheRestore" : "Navigation",
      // A page from the cache keeps the id of the load that once brought it.
      frame: {
        id: frameId,
        loaderId: from === "history cache" ? "" : loaderId,
        ...shown,
        ...inside,
      },
    });
  }

  return {
    /** Done when the page that loads is there. Chrome keeps scripts back until then. */
    loading: (tabId: number) => loading.get(tabId),

    /** Whether the tab shows a warning. Then Chrome refuses whatever the debugger wants. */
    warns: (tabId: number) => warned.has(tabId),

    detach(tabId: number) {
      enabled.delete(tabId);
      bypassed.delete(tabId);
      letAllGo(tabId);
    },

    command(tabId: number, method: string, params: unknown): Promise<object> {
      const [domain, action] = method.split(".");
      const { requestId = "", ...rest } = (params ?? {}) as {
        requestId?: string;
        patterns?: FetchPattern[];
        bypass?: boolean;
      };
      if (method === "Fetch.enable") {
        patterns.set(tabId, rest.patterns ?? [{}]);
      } else if (method === "Fetch.disable") {
        letAllGo(tabId);
      } else if (domain === "Fetch") {
        const hold = held.get(requestId);
        if (!hold) {
          return Promise.reject(new Error("Invalid InterceptionId."));
        }
        held.delete(requestId);
        hold.decide(action !== "failRequest");
      } else if (method === "Page.stopLoading") {
        stops.get(tabId)?.();
      } else if (method === "Network.setBypassServiceWorker") {
        bypassed[rest.bypass ? "add" : "delete"](tabId);
      } else if (action === "enable") {
        enabled.set(tabId, new Set([...(enabled.get(tabId) ?? []), domain]));
        if (domain === "Runtime") {
          tell(tabId, "Runtime.executionContextCreated", { context: { id: 1 } });
        }
      } else if (action === "disable") {
        enabled.get(tabId)?.delete(domain);
      }
      return Promise.resolve({});
    },

    async load(tabId: number, load: PageLoad) {
      const mainFrame = `target-${tabId}`;
      const { to, askedAs: url = to, reason, frameId = mainFrame } = load;
      const wasBypassed = bypassed.has(tabId);
      if (reason) {
        const disposition = "currentTab";
        tell(tabId, "Page.frameRequestedNavigation", { frameId, reason, url, disposition });
      }
      await pass(load.startsAfterMs);
      const page = browse(tabId, load, mainFrame, wasBypassed);
      if (frameId === mainFrame) {
        loading.set(tabId, page);
      }
      await page;
      if (loading.get(tabId) === page) {
        loading.delete(tabId);
      }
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
  const urls = new Map<number, string>();
  const commands: FakeChrome["commands"] = [];
  const debugged = new Set<number>();
  const attached: number[] = [];
  const detached: number[] = [];
  const scripts = new Map<string, () => unknown>();
  const urlOf = (tabId: number) => urls.get(tabId) ?? `https://site.example/${tabId}`;
  const pages = fakePageLoads(
    urls,
    (tabId, method, params) => fake.fire("debugger.onEvent", { tabId }, method, params),
    (tabId, isThere) => {
      if (debugged.has(tabId) && isThere === fake.seesChromePages) {
        fake.fire("debugger.onDetach", { tabId }, "target_closed");
      }
    },
  );
  const notAttached = (tabId: number) =>
    Promise.reject(new Error(`Debugger is not attached to the tab with id: ${tabId}.`));
  const refusedOnWarning = () => Promise.reject(new Error("Cannot attach to this target."));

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
      ? Promise.resolve({ id, url: urlOf(id as number) })
      : Promise.reject(new Error(`No tab with id: ${String(id)}`)),
  );
  answers.set("tabs.group", () => Promise.resolve(1));
  answers.set("tabs.update", (id, change) => {
    const { url } = change as { url?: string };
    if (url) {
      void pages.load(id as number, { to: url, takesMs: 5 });
    }
    return Promise.resolve({ id });
  });
  answers.set("debugger.attach", (debuggee) => {
    const { tabId } = debuggee as { tabId: number };
    if (pages.warns(tabId)) {
      return refusedOnWarning();
    }
    if (debugged.has(tabId)) {
      return Promise.reject(
        new Error(`Another debugger is already attached to the tab with id: ${tabId}.`),
      );
    }
    debugged.add(tabId);
    attached.push(tabId);
    return Promise.resolve();
  });
  answers.set("debugger.detach", (debuggee) => {
    const { tabId } = debuggee as { tabId: number };
    if (pages.warns(tabId)) {
      return refusedOnWarning();
    }
    if (!debugged.delete(tabId)) {
      return notAttached(tabId);
    }
    pages.detach(tabId);
    detached.push(tabId);
    return Promise.resolve();
  });
  answers.set("debugger.sendCommand", (debuggee, method, params) => {
    const { tabId } = debuggee as { tabId: number };
    if (pages.warns(tabId)) {
      return refusedOnWarning();
    }
    if (!debugged.has(tabId)) {
      return notAttached(tabId);
    }
    commands.push({ tabId, method: method as string, params });
    if (method === "Target.getTargetInfo") {
      return Promise.resolve({
        targetInfo: { targetId: `target-${tabId}`, type: "page", title: "", url: "" },
      });
    }
    if (method === "Page.getFrameTree") {
      return Promise.resolve({
        frameTree: { frame: { id: `target-${tabId}`, url: urlOf(tabId) } },
      });
    }
    if (
      /^(Runtime\.(evaluate|callFunctionOn|runScript)|Debugger\.evaluateOnCallFrame|Page\.setDocumentContent)$/.test(
        String(method),
      )
    ) {
      type Code = Record<"expression" | "functionDeclaration" | "scriptId" | "html", string>;
      const { expression, functionDeclaration, scriptId, html } = params as Partial<Code>;
      const text = expression ?? functionDeclaration ?? scriptId ?? html ?? "";
      const run = () => scripts.get(text)?.() ?? { result: { type: "undefined" } };
      const page = pages.loading(tabId);
      return page ? page.then(run) : Promise.resolve(run());
    }
    return pages.command(tabId, method as string, params);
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
  const fake: FakeChrome = {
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
    urls,
    commands,
    debugged,
    attached,
    detached,
    scripts,
    load: pages.load,
    seesChromePages: false,
    fire(event, ...args) {
      if (event === "debugger.onDetach") {
        const { tabId } = args[0] as { tabId: number };
        debugged.delete(tabId); // Chrome tells after the fact.
        pages.detach(tabId);
      }
      return (listeners.get(event) ?? []).map((fn) => fn(...args));
    },
  };
  return fake;
}

/** The relay answers every HTTP probe and accepts every socket. */
export function online(fake: FakeChrome) {
  fake.fetch = () => Promise.resolve(new Response("ok"));
  fake.autoOpen = true;
}

/** A click on the icon while `tabId` is the active tab, as Chrome normally sees it. */
export function click(fake: FakeChrome, tabId: number) {
  fake.tabIds.add(tabId);
  fake.answers.set("tabs.query", () => Promise.resolve([{ id: tabId }]));
  fake.fire("action.onClicked", { id: tabId, active: true });
}

/** Share `tabId` by clicking the icon on it, with the relay online. */
export async function share(fake: FakeChrome, tabId: number) {
  click(fake, tabId);
  await settle();
}

let nextCommandId = 1;

/** Send one CDP command as the relay does, and return what the worker answers. */
export async function command(
  fake: FakeChrome,
  method: string,
  params: object = {},
  sessionId?: string,
) {
  const socket = fake.sockets.at(-1)!;
  const id = nextCommandId++;
  socket.receive({ id, method: "forwardCDPCommand", params: { method, params, sessionId } });
  await settle();
  return socket.sent.find((message) => (message as { id?: number }).id === id) as
    | { result?: unknown; error?: string }
    | undefined;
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
