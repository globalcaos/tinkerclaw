import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest } from "./look-integrations.js";
import {
  PDF_DOCS_KEY,
  PDF_DOCS_MAX,
  readDocs,
  registerPdfViewer,
  viewerLinkName,
} from "./look-part-pdf-viewer.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";
import { pdfViewerUrl } from "./phone/pdf-reader.js";

// Look part pdfViewer (row 29, from Zen's page): a PDF of the chat opens on the right, folds, grows, links to the
// Reader; each tab keeps its own document; nothing opens on its own; the phone keeps its own reader.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, false);
}

const VIEWER = "/pdf/viewer/web/viewer.html?file=%2Fpdf%2Fpapers%2Fopen%2Fab%2Fx.pdf";
const PAGE = `<div id="app"><div id="tab-bar-scroll"><div class="tab tab-active" data-tab-id="t1"></div><div class="tab" data-tab-id="t2"></div></div><div class="chat-area"><a id="vl" href="${VIEWER}">x</a><span id="fl">\`/home/me/y.pdf\`</span></div><div class="right-panels"></div></div>`;
const app = {
  text: (s: string) => lookText(now.lang, s),
  areaMode: () => false,
  activeArea: () => "",
} as unknown as LookApp;
const grid = () => document.getElementById("app")!;
const isOpen = () => grid().classList.contains("look-pdf-open");
const frame = () => document.querySelector<HTMLIFrameElement>("#look-pdf iframe");
const fold = () => document.querySelector<HTMLButtonElement>("#look-pdf .look-pdf-fold")!;
const reopen = () => document.getElementById("look-pdf-tab") as HTMLButtonElement;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Clicks the viewer link in the chat; true when the page's own handling still got the click. */
let reachedPage: boolean[] = [];
const toPage = (e: Event) => {
  // Only link clicks: the fold and reopen buttons also bubble to the window.
  if (!(e.target instanceof Element) || !e.target.closest("a[href]")) return;
  reachedPage.push(!e.defaultPrevented);
  e.preventDefault(); // jsdom does not navigate
};
function clickViewerLink(): void {
  document.getElementById("vl")!.click();
}
function selectTab(id: string): void {
  for (const el of document.querySelectorAll<HTMLElement>("#tab-bar-scroll .tab")) {
    el.classList.toggle("tab-active", el.dataset.tabId === id);
  }
  lookSlots.tabStrip.paint({
    bar: grid(),
    scroll: document.getElementById("tab-bar-scroll")!,
    areaMode: false,
  });
}

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  localStorage.clear();
  now = base;
  publishLook(now, true);
  reachedPage = [];
  document.body.className = "";
  document.body.innerHTML = PAGE;
  window.addEventListener("click", toPage);
  registerPdfViewer();
  lookSlots.tabStrip.ready(vi.fn());
  lookSlots.rightColumn.ready({ app, host: document.querySelector<HTMLElement>(".right-panels")! });
});
afterEach(() => {
  window.removeEventListener("click", toPage);
  resetLookPartsForTest();
  resetLookSlotsForTest();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("viewerLinkName", () => {
  it("names our viewer's file and refuses anything else", () => {
    expect(viewerLinkName(VIEWER, "http://h/tinker/")).toBe("x.pdf");
    expect(viewerLinkName(`http://other${VIEWER}`, "http://h/tinker/")).toBe("");
    expect(viewerLinkName("/tinker/api/x.pdf", "http://h/tinker/")).toBe("");
  });
});

describe("look part pdfViewer", () => {
  it("while off: no viewer, links go to the page, file links are not taken", () => {
    clickViewerLink();
    expect(reachedPage).toEqual([true]);
    expect(document.getElementById("look-pdf")).toBeNull();
    expect(
      lookSlots.pdfLinks.decide({ path: "/home/me/y.pdf", link: document.getElementById("fl")! }),
    ).toBeUndefined();
    expect(document.body.innerHTML).toBe(PAGE);
  });

  it("ON with nothing clicked opens nothing: folded, empty, no request", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    setParts({ pdfViewer: true });
    expect(document.getElementById("look-pdf")).not.toBeNull();
    expect(isOpen()).toBe(false);
    expect(frame()).toBeNull();
    expect(reopen().hidden).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ON -> OFF -> ON: a viewer link opens beside the chat; fold and reopen answer once per press each time", () => {
    setParts({ pdfViewer: true });
    clickViewerLink();
    expect(reachedPage).toEqual([]);
    expect(isOpen()).toBe(true);
    expect(frame()!.src).toBe(new URL(VIEWER, document.baseURI).href);
    expect(document.querySelector("#look-pdf .look-pdf-name")!.textContent).toBe("x.pdf");
    expect(document.querySelector<HTMLAnchorElement>("#look-pdf .look-pdf-reader")!.href).toContain(
      VIEWER,
    );
    fold().click();
    expect(isOpen()).toBe(false);
    expect(reopen().hidden).toBe(false);
    reopen().click();
    expect(isOpen()).toBe(true);

    setParts({});
    expect(document.body.innerHTML).toBe(PAGE.replace('<div id="app">', '<div id="app" class="">'));
    clickViewerLink();
    expect(reachedPage).toEqual([true]);

    setParts({ pdfViewer: true });
    // The tab kept its document, open as it was left.
    expect(isOpen()).toBe(true);
    expect(frame()!.src).toBe(new URL(VIEWER, document.baseURI).href);
    fold().click();
    expect(isOpen()).toBe(false);
    reopen().click();
    expect(isOpen()).toBe(true);
  });

  it("each tab keeps its own document; a tab with none folds the viewer empty", () => {
    setParts({ pdfViewer: true });
    clickViewerLink();
    selectTab("t2");
    expect(isOpen()).toBe(false);
    expect(frame()).toBeNull();
    expect(reopen().hidden).toBe(true);
    selectTab("t1");
    expect(isOpen()).toBe(true);
    expect(frame()!.src).toBe(new URL(VIEWER, document.baseURI).href);
    expect(Object.keys(readDocs())).toEqual(["tab:t1"]);
  });

  it("a folded document stays folded when its tab comes back", () => {
    setParts({ pdfViewer: true });
    clickViewerLink();
    fold().click();
    selectTab("t2");
    selectTab("t1");
    expect(isOpen()).toBe(false);
    expect(reopen().hidden).toBe(false);
  });

  it("a backtick file link to a PDF is served by the PDF reader and shown beside the chat", async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ path: "/papers/open/zz/y.pdf" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    setParts({ pdfViewer: true });
    const link = document.getElementById("fl")!;
    expect(lookSlots.pdfLinks.decide({ path: "/home/me/y.pdf", link })).toBe(true);
    await flush();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(frame()!.getAttribute("src")).toBe(pdfViewerUrl("/papers/open/zz/y.pdf"));
    expect(document.querySelector("#look-pdf .look-pdf-name")!.textContent).toBe("y.pdf");
    expect(link.classList.contains("fs-link-opening")).toBe(false);
  });

  it("a file the server refuses marks the link and opens nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "outside" }), { status: 403 })),
    );
    setParts({ pdfViewer: true });
    const link = document.getElementById("fl")!;
    lookSlots.pdfLinks.decide({ path: "/etc/z.pdf", link });
    await flush();
    await flush();
    expect(link.classList.contains("fs-link-error")).toBe(true);
    expect(link.title).toBe("outside");
    expect(isOpen()).toBe(false);
  });

  it("the phone keeps its own reader", () => {
    document.body.classList.add("phone");
    setParts({ pdfViewer: true });
    expect(
      lookSlots.pdfLinks.decide({ path: "/home/me/y.pdf", link: document.getElementById("fl")! }),
    ).toBeUndefined();
    clickViewerLink();
    expect(reachedPage).toEqual([true]);
  });

  it("⤢ makes it big and Escape makes it small again", () => {
    setParts({ pdfViewer: true });
    clickViewerLink();
    const panel = document.getElementById("look-pdf")!;
    document.querySelector<HTMLButtonElement>("#look-pdf .look-pdf-big")!.click();
    expect(panel.classList.contains("look-pdf-big-on")).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(panel.classList.contains("look-pdf-big-on")).toBe(false);
  });

  it("Escape makes it small again after a click moved the keys into the PDF's frame (review D #6)", () => {
    setParts({ pdfViewer: true });
    clickViewerLink();
    const panel = document.getElementById("look-pdf")!;
    const f = frame()!;
    f.dispatchEvent(new Event("load"));
    const win = f.contentWindow!;
    document.querySelector<HTMLButtonElement>("#look-pdf .look-pdf-big")!.click();
    expect(panel.classList.contains("look-pdf-big-on")).toBe(true);
    const FrameKey = (win as unknown as typeof globalThis).KeyboardEvent;
    win.dispatchEvent(new FrameKey("keydown", { key: "Escape" }));
    expect(panel.classList.contains("look-pdf-big-on")).toBe(false);
    const off = vi.spyOn(win, "removeEventListener");
    setParts({});
    expect(off).toHaveBeenCalledWith("keydown", expect.any(Function));
  });

  it("puts its words in the new language at once when the reader switches it (review D #3)", () => {
    setParts({ pdfViewer: true });
    const reader = () => document.querySelector("#look-pdf .look-pdf-reader")!;
    const big = () => document.querySelector<HTMLElement>("#look-pdf .look-pdf-big")!;
    const note = () => document.querySelector("#look-pdf .look-pdf-empty")?.textContent;
    expect(reader().textContent).toBe("Reader");
    now = { ...now, lang: "es" };
    publishLook(now, false);
    expect(reader().textContent).toBe(lookText("es", "Reader"));
    expect(big().title).toBe(lookText("es", "Make it big"));
    expect(reopen().title).toBe(lookText("es", "Show the document"));
    expect(note()).toBe(lookText("es", "Open a PDF link in this chat and it shows here."));
    expect(document.querySelector("#look-pdf .look-pdf-name")!.textContent).toBe(
      lookText("es", "Document"),
    );
    // A document on screen keeps its own name and frame.
    clickViewerLink();
    now = { ...now, lang: "en" };
    publishLook(now, false);
    expect(reader().textContent).toBe("Reader");
    expect(document.querySelector("#look-pdf .look-pdf-name")!.textContent).toBe("x.pdf");
    expect(frame()!.src).toBe(new URL(VIEWER, document.baseURI).href);
  });

  it("keeps the documents of the newest tabs only", () => {
    const old: Record<string, unknown> = {};
    for (let i = 0; i < PDF_DOCS_MAX; i++)
      old[`tab:old${i}`] = { url: VIEWER, name: "a.pdf", open: false };
    localStorage.setItem(PDF_DOCS_KEY, JSON.stringify(old));
    setParts({ pdfViewer: true });
    clickViewerLink();
    const keys = Object.keys(readDocs());
    expect(keys).toHaveLength(PDF_DOCS_MAX);
    expect(keys.at(-1)).toBe("tab:t1");
    expect(keys).not.toContain("tab:old0");
  });

  it("ignores a broken store and still mounts whole (review D #5)", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    localStorage.setItem(PDF_DOCS_KEY, "{not json");
    setParts({ pdfViewer: true });
    expect(isOpen()).toBe(false);
    expect(lookSlots.rightColumn.mounted()).toContain("pdfViewer");
    expect(document.getElementById("look-pdf")).not.toBeNull();
    expect(document.querySelector("#look-pdf .look-pdf-empty")).not.toBeNull();
    expect(errors.mock.calls.some((c) => String(c[0]).startsWith("[look] slot rightColumn"))).toBe(
      false,
    );
  });
});
