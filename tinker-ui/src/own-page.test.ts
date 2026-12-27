import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimTab, openInNewTab, showInTab } from "./own-page";
import { closePdfReader, pdfReaderOpen, showPageOver, showPdfReader } from "./phone/pdf-reader";

const layers = () =>
  [...document.querySelectorAll("#pdf-reader-layer iframe")].map((f) => f.getAttribute("src"));
const app = () =>
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android 17; wv JarvisApp/2026.4.27");

afterEach(() => {
  vi.restoreAllMocks();
  while (closePdfReader());
});

describe("a page of ours, opened by code", () => {
  it("in the app opens over the chat and never touches the page's only window", () => {
    app();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    openInNewTab("/zen/?card=work:aa11");
    expect(layers()).toEqual(["/zen/?card=work:aa11"]);
    closePdfReader();
    const tab = claimTab();
    expect(tab).toBeNull();
    showInTab(tab, `blob:${location.origin}/5b1c`);
    expect(layers()).toEqual([`blob:${location.origin}/5b1c`]);
    expect(open).not.toHaveBeenCalled();
  });
  it("in the app another site still goes to the phone's browser", () => {
    app();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    openInNewTab("https://example.com/");
    expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener");
    expect(layers()).toEqual([]);
  });
  it("in a browser opens a new tab, and a file goes to the tab claimed for it", () => {
    const tab = { opener: window, location: { href: "" } } as unknown as Window;
    const open = vi.spyOn(window, "open").mockReturnValue(tab);
    openInNewTab("/zen/");
    expect(open).toHaveBeenLastCalledWith("/zen/", "_blank", "noopener");
    const claimed = claimTab();
    expect(claimed?.opener).toBeNull();
    showInTab(claimed, "blob:x");
    expect(tab.location.href).toBe("blob:x");
    expect(layers()).toEqual([]);
  });
});

describe("the layer", () => {
  it("a page opened from inside Zen Mail lies over it; one Back closes one", () => {
    showPdfReader("/zen/");
    showPageOver("/pdf/x");
    expect(layers()).toEqual(["/zen/", "/pdf/x"]);
    expect(closePdfReader()).toBe(true);
    expect(layers()).toEqual(["/zen/"]);
    expect(document.body.classList.contains("pdf-reader-open")).toBe(true);
    closePdfReader();
    expect(pdfReaderOpen()).toBe(false);
    expect(document.body.classList.contains("pdf-reader-open")).toBe(false);
  });
  it("📄 and Zen Mail from the menu still replace what is open", () => {
    showPdfReader("/zen/");
    showPageOver("/pdf/x");
    showPdfReader("/biz/");
    expect(layers()).toEqual(["/biz/"]);
  });
});

it("no page code opens a window itself: in the app it would be the chat's own window", () => {
  const root = path.resolve(__dirname);
  const raw = (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "own-page.ts")
    .flatMap((f) =>
      fs
        .readFileSync(path.join(root, f), "utf8")
        .split("\n")
        .filter((l) => /\bwindow\.open\(/.test(l) && !/^\s*(\/\/|\*)/.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
  // The sign-in page of a provider is another site: the app hands it to the phone's browser.
  expect(raw).toEqual([
    'app.ts: const popup = window.open(authUrl, "openclaw-reauth", "width=500,height=700");',
  ]);
});
