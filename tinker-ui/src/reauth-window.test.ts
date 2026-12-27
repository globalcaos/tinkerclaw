// The login window of the models panel. app.ts cannot be imported, so the real functions are lifted out of its source
// (as in chat-xss-escape.test.ts) and run against jsdom with a made-up gateway and window.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const srcRoot = ["tinker-ui/src", "src"]
  .map((p) => join(process.cwd(), p))
  .find((p) => existsSync(join(p, "app.ts")))!;
const APP = readFileSync(join(srcRoot, "app.ts"), "utf8");

function lift(signature: string): string {
  const start = APP.indexOf(signature);
  if (start < 0) {
    throw new Error(`not found in app.ts: ${signature}`);
  }
  return APP.slice(start, APP.indexOf("\n}\n", start) + 3);
}

type Page = {
  start: (profileId: string) => Promise<void>;
  /** What onEvent does with `auth.profiles.updated`: it calls every listener. */
  gatewaySays: (data: Record<string, unknown>) => void;
};

function loadPage(req: (method: string, params: unknown) => Promise<unknown>): Page {
  const source = [
    lift("function esc(s: string)"),
    "const authProfileListeners = new Set<(evt: unknown) => void>();",
    lift("function showToast("),
    lift("async function startOAuthReauthFlow("),
    lift("function showPasteModal("),
    `return {
      start: startOAuthReauthFlow,
      gatewaySays: (data) => { for (const l of authProfileListeners) l({ payload: data }); },
    };`,
  ].join("\n");
  const js = ts.transpileModule(`function page(req) {\n${source}\n}`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;
  return new Function(`${js}\nreturn page;`)()(req) as Page;
}

const toasts = () => [...document.querySelectorAll(".toast")].map((t) => t.textContent);
const pasteBox = () => document.querySelector(".auth-paste-modal");

describe("the login window", () => {
  let windows: Record<string, { closed: boolean; close: () => void }>;
  let page: Page;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    windows = {};
    // As in a browser: a second open() under the same name uses the same window again.
    vi.spyOn(window, "open").mockImplementation((_url, name) => {
      const opened = { closed: false, close: () => void (opened.closed = true) };
      return (windows[String(name)] ??= opened) as never;
    });
    page = loadPage(async (method, params) => {
      const { profileId, sessionId } = params as { profileId?: string; sessionId?: string };
      if (method === "auth.reauth.exchange") {
        page.gatewaySays({ source: "oauth-reauth", profileId: sessionId });
        return { ok: true };
      }
      return { sessionId: profileId, authUrl: "https://a", fallbackAuthUrl: "https://b" };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const open = () => Object.values(windows).map((w) => !w.closed);
  const cameBack = (profileId: string) => page.gatewaySays({ source: "oauth-reauth", profileId });

  it("closes and says so when the login came back", async () => {
    await page.start("anthropic:work");
    cameBack("anthropic:work");
    expect(toasts()).toEqual(["Credentials refreshed for work"]);
    expect(open()).toEqual([false]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pasteBox()).toBeNull();
  });

  it("stays open beside the paste box while a person still types, and a late login closes both", async () => {
    await page.start("anthropic:work");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(open()).toEqual([true]);
    expect(pasteBox()).not.toBeNull();

    cameBack("anthropic:work");
    expect(toasts()).toEqual(["Credentials refreshed for work"]);
    expect(open()).toEqual([false]);
    expect(pasteBox()).toBeNull();
  });

  // Without a style the box was appended below the window's edge, where nobody saw it.
  it("lays the paste box over the page", async () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(srcRoot, "styles/base.css"), "utf8");
    document.head.append(style);
    try {
      await page.start("anthropic:work");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(getComputedStyle(pasteBox()!.parentElement!).position).toBe("fixed");
    } finally {
      style.remove();
    }
  });

  it("goes on waiting for the login when the paste box is put away", async () => {
    await page.start("anthropic:work");
    await vi.advanceTimersByTimeAsync(20_000);
    document.querySelector<HTMLButtonElement>(".auth-paste-cancel")!.click();
    expect(pasteBox()).toBeNull();

    cameBack("anthropic:work");
    expect(toasts()).toEqual(["Credentials refreshed for work"]);
  });

  it("offers the paste box at once when the window is closed, and says 'refreshed' once for a pasted code", async () => {
    await page.start("anthropic:work");
    Object.values(windows)[0].close();
    await vi.advanceTimersByTimeAsync(500);
    document.querySelector<HTMLInputElement>(".auth-paste-input")!.value = "C1";
    document.querySelector<HTMLButtonElement>(".auth-paste-submit")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(toasts()).toEqual(["Credentials refreshed for work"]);
    expect(pasteBox()).toBeNull();
  });

  it("keeps two logins apart: when one came back, the other goes on with its paste box", async () => {
    await page.start("anthropic:work");
    await page.start("anthropic:home");
    cameBack("anthropic:home");
    expect(toasts()).toEqual(["Credentials refreshed for home"]);
    // Both use one window, which is closed now.
    await vi.advanceTimersByTimeAsync(500);
    expect(pasteBox()?.textContent).toContain("Re-authenticate work");
  });
});
