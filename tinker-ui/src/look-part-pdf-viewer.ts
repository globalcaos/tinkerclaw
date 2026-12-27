// Look part pdfViewer (2026-12-22, from Zen's page, INVENTORY row 29): a PDF opened from the chat shows on the right of
// the chat, in the same pdf-review viewer the phone opens (phone/pdf-reader.ts: comments, highlights, read-aloud). Its bar
// has the name, ⤢ to make it big, a link to the Reader in its own tab, and › to fold it; folded, the chat takes its width
// back and a small button brings it back. Each tab (an area, or a chat tab without areas) keeps its own document:
// switching tabs shows that tab's document, or folds the viewer empty. Nothing ever opens a PDF on its own: only a click
// on a link puts a document in a tab.
//
// Two ways in, both only on a computer (the phone keeps its own reader):
// - a backtick file link to a .pdf (slot pdfLinks, app.ts openResolvedPath);
// - a link to the viewer itself (/pdf/viewer/web/viewer.html?file=…) inside the chat, caught here while the part is on.
import { type Dispose, type LookApp, type LookMountCtx, lookSlots } from "./look-integrations.js";
import { onLookChange } from "./look-parts.js";
import { pdfViewerUrl, servePdf } from "./phone/pdf-reader.js";

/** Per tab key ("area:<id>" or "tab:<id>"): the viewer address, the file's name and whether it was open. */
export const PDF_DOCS_KEY = "tinker.look.pdfViewer.docs";
export type PdfDoc = { url: string; name: string; open: boolean };
/** Tabs kept in PDF_DOCS_KEY: the newest ones; an older tab's document is forgotten (review D #7). */
export const PDF_DOCS_MAX = 50;
const VIEWER_PATH = "/pdf/viewer/web/viewer.html";

function store(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
export function readDocs(): Record<string, PdfDoc> {
  try {
    const raw = JSON.parse(store()?.getItem(PDF_DOCS_KEY) ?? "{}") as unknown;
    return raw && typeof raw === "object" ? (raw as Record<string, PdfDoc>) : {};
  } catch {
    return {};
  }
}
function writeDocs(docs: Record<string, PdfDoc>): void {
  try {
    store()?.setItem(PDF_DOCS_KEY, JSON.stringify(docs));
  } catch {
    // storage full or closed: the viewer still works for this page
  }
}

/** The tab the reader is on: the area in area mode, else the chat tab drawn active. "" before any tab is drawn. */
export function tabKey(app: LookApp, doc: Document): string {
  if (app.areaMode()) {
    const area = app.activeArea();
    return area ? `area:${area}` : "";
  }
  const el = doc.querySelector<HTMLElement>("#tab-bar-scroll .tab-active[data-tab-id]");
  return el?.dataset.tabId ? `tab:${el.dataset.tabId}` : "";
}

/** The file's name from a viewer address, or "" when it is not one of ours. */
export function viewerLinkName(href: string, base: string): string {
  try {
    const url = new URL(href, base);
    if (url.origin !== new URL(base).origin || !url.pathname.endsWith(VIEWER_PATH)) return "";
    const file = url.searchParams.get("file") ?? "";
    const last = file.split("/").pop() ?? "";
    return (last ? decodeURIComponent(last) : "") || "PDF";
  } catch {
    return "";
  }
}

const FOLD_ICON =
  '<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M17 5v14 PATH"/></svg>';

type Viewer = {
  /** A file the reader opened from this tab's chat. */
  show: (key: string, url: string, name: string) => void;
  /** Draw the document of the tab now on screen, when the tab changed. */
  follow: () => void;
  /** A click on a file link: true when the viewer takes it. */
  openFile: (path: string, link: HTMLElement) => true | undefined;
};
let viewer: Viewer | null = null;

export function mountPdfViewer({ app, host }: LookMountCtx): Dispose {
  const doc = host.ownerDocument;
  const grid = doc.getElementById("app");
  if (!grid) return () => {};
  const t = (en: string) => app.text(en);
  const panel = doc.createElement("section");
  panel.id = "look-pdf";
  panel.innerHTML = `<div class="look-pdf-bar"><span class="look-pdf-name"></span><button type="button" class="look-pdf-big">⤢</button><a class="look-pdf-reader" target="_blank" rel="noopener"></a><button type="button" class="look-pdf-fold">${FOLD_ICON.replace("PATH", "m10 8 4 4-4 4")}</button></div><div class="look-pdf-body"></div>`;
  const reopen = doc.createElement("button");
  reopen.type = "button";
  reopen.id = "look-pdf-tab";
  reopen.innerHTML = FOLD_ICON.replace("PATH", "m14 8-4 4 4 4");
  reopen.hidden = true;
  const $ = <E extends Element>(sel: string) => panel.querySelector<E>(sel)!;
  const nameEl = $<HTMLElement>(".look-pdf-name");
  const big = $<HTMLButtonElement>(".look-pdf-big");
  const reader = $<HTMLAnchorElement>(".look-pdf-reader");
  const fold = $<HTMLButtonElement>(".look-pdf-fold");
  const body = $<HTMLElement>(".look-pdf-body");
  /** The viewer's own words in the reader's language now; again on a language switch (review D #3). */
  const relabel = () => {
    panel.setAttribute("aria-label", t("Document"));
    big.title = t("Make it big");
    big.setAttribute("aria-label", t("Make it big"));
    reader.textContent = t("Reader");
    reader.title = t("Open in the Reader, to comment");
    fold.title = t("Fold the document");
    fold.setAttribute("aria-label", t("Fold the document"));
    reopen.title = t("Show the document");
    reopen.setAttribute("aria-label", t("Show the document"));
  };
  relabel();
  grid.append(panel, reopen);

  let current: string | null = null;
  /** The frame's window while it listens for Escape: a click in the PDF keeps its keys inside the frame (review D #6). */
  let frameWin: Window | null = null;
  /** Bumped by every new click and by dispose: an answer for an older one is dropped. */
  let job = 0;

  const save = (key: string, change: Partial<PdfDoc> | null) => {
    const docs = readDocs();
    if (change === null) delete docs[key];
    else if (docs[key]) docs[key] = { ...docs[key], ...change };
    else return;
    writeDocs(docs);
  };
  const setOpen = (open: boolean) => {
    const has = current !== null && Boolean(readDocs()[current]);
    grid.classList.toggle("look-pdf-open", open && has);
    reopen.hidden = open || !has;
    if (!open) panel.classList.remove("look-pdf-big-on");
    if (current !== null && has) save(current, { open });
  };
  const empty = () => {
    body.textContent = "";
    const note = doc.createElement("div");
    note.className = "look-pdf-empty";
    note.textContent = t("Open a PDF link in this chat and it shows here.");
    body.append(note);
    nameEl.textContent = t("Document");
    reader.removeAttribute("href");
  };
  const unhookFrame = () => {
    frameWin?.removeEventListener("keydown", onKey);
    frameWin = null;
  };
  const onFrameLoad = (e: Event) => {
    unhookFrame();
    try {
      const win = (e.currentTarget as HTMLIFrameElement).contentWindow;
      win?.addEventListener("keydown", onKey);
      frameWin = win;
    } catch {
      // another origin: the ⤢ button still makes it small
    }
  };
  const load = (d: PdfDoc) => {
    nameEl.textContent = d.name;
    nameEl.title = d.name;
    reader.href = d.url;
    let frame = body.querySelector<HTMLIFrameElement>("iframe");
    if (!frame) {
      body.textContent = "";
      frame = doc.createElement("iframe");
      frame.className = "look-pdf-frame";
      frame.title = d.name;
      frame.addEventListener("load", onFrameLoad);
      body.append(frame);
    }
    if (frame.getAttribute("src") !== d.url) {
      unhookFrame();
      frame.setAttribute("src", d.url);
    }
  };
  const draw = (key: string) => {
    current = key;
    panel.classList.remove("look-pdf-big-on");
    const d = readDocs()[key];
    if (d) {
      load(d);
      setOpen(d.open);
    } else {
      unhookFrame();
      empty();
      setOpen(false);
    }
  };

  const onBig = () => panel.classList.toggle("look-pdf-big-on");
  const onFold = () => setOpen(false);
  const onReopen = () => setOpen(true);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && panel.classList.contains("look-pdf-big-on")) {
      panel.classList.remove("look-pdf-big-on");
    }
  };
  const onClick = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (doc.body.classList.contains("phone")) return;
    const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
    if (!a || !a.closest(".chat-area") || panel.contains(a)) return;
    const name = viewerLinkName(a.href, doc.location.href);
    if (!name) return;
    e.preventDefault();
    e.stopPropagation();
    api.show(tabKey(app, doc), a.href, name);
  };
  big.addEventListener("click", onBig);
  fold.addEventListener("click", onFold);
  reopen.addEventListener("click", onReopen);
  doc.addEventListener("keydown", onKey);
  doc.addEventListener("click", onClick, true);
  const stopLang = onLookChange((prev, next) => {
    if (prev.lang === next.lang) return;
    relabel();
    if (!body.querySelector("iframe")) empty();
  });

  const api: Viewer = {
    show(key, url, name) {
      if (!key) return;
      const docs = readDocs();
      delete docs[key]; // to the end: the newest tab
      docs[key] = { url, name, open: true };
      const keys = Object.keys(docs);
      for (const old of keys.slice(0, Math.max(0, keys.length - PDF_DOCS_MAX))) delete docs[old];
      writeDocs(docs);
      if (key === current) {
        load(docs[key]);
        setOpen(true);
      } else if (key === tabKey(app, doc)) {
        draw(key);
      }
    },
    follow() {
      const key = tabKey(app, doc);
      if (key !== current) draw(key);
    },
    openFile(path, link) {
      const key = tabKey(app, doc);
      if (doc.body.classList.contains("phone") || !key) return undefined;
      const mine = ++job;
      link.classList.add("fs-link-opening");
      servePdf(path)
        .then((where) => {
          if (mine !== job) return;
          api.show(key, pdfViewerUrl(where), path.split("/").pop() || path);
        })
        .catch((err: unknown) => {
          console.error("[look pdfViewer] the PDF did not open", path, err);
          if (mine !== job) return;
          link.classList.add("fs-link-error");
          link.title = err instanceof Error ? err.message : String(err);
          setTimeout(() => link.classList.remove("fs-link-error"), 4000);
        })
        .finally(() => link.classList.remove("fs-link-opening"));
      return true;
    },
  };
  viewer = api;
  draw(tabKey(app, doc));

  return () => {
    viewer = null;
    job++;
    stopLang();
    unhookFrame();
    body.querySelector("iframe")?.removeEventListener("load", onFrameLoad);
    big.removeEventListener("click", onBig);
    fold.removeEventListener("click", onFold);
    reopen.removeEventListener("click", onReopen);
    doc.removeEventListener("keydown", onKey);
    doc.removeEventListener("click", onClick, true);
    panel.remove();
    reopen.remove();
    grid.classList.remove("look-pdf-open");
  };
}

export function registerPdfViewer(): Dispose {
  const offs = [
    lookSlots.rightColumn.register("pdfViewer", mountPdfViewer),
    // A tab switch redraws the tab strip: the moment to show that tab's document.
    lookSlots.tabStrip.register("pdfViewer", () => viewer?.follow()),
    lookSlots.pdfLinks.register("pdfViewer", ({ path, link }) => viewer?.openFile(path, link)),
  ];
  return () => offs.forEach((off) => off());
}
