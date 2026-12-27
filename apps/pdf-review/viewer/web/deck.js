import { BASE, served, TOUCH } from "./base.js";
import { connect } from "./deck-channel.js";
import { installRecent } from "./recent.js";

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const container = $("viewerContainer");
const frame = document.createElement("iframe");
frame.id = "deckFrame";
frame.title = "Presentation";
frame.sandbox = "allow-scripts";
frame.referrerPolicy = "no-referrer";
const { api: view, reset } = connect(frame, container);
window.deckView = view;
const { send, on } = view;
const note = document.createElement("div");
note.id = "deckNotice";
note.setAttribute("role", "status");
container.replaceChildren(note);
let file, picked, filename, framePath, fixed, titles, timeout;
// Only the trusted shell knows which served file owns the sidecar. A local
// file-picker preview has no server path, even if the address bar still has one.
export function deckPath() {
  return file && decodeURIComponent(served(file));
}
function notice(message) {
  note.textContent = message;
  note.hidden = !message;
}
function loading() {
  reset();
  notice("Opening presentation…");
  clearTimeout(timeout);
  timeout = setTimeout(() => notice("This presentation could not start. Check the file and its local resources."), 15000);
}
on("error", (m) => { clearTimeout(timeout); notice(m.message); });
function label(el, text) {
  el.title = text;
  el.setAttribute("aria-label", text);
  if (el.classList.contains("labeled")) el.querySelector("span").textContent = text;
}
function button(id, title, action) {
  const b = document.createElement("button");
  b.type = "button";
  b.id = id;
  b.className = "toolbarButton readerBtn";
  label(b, title);
  b.addEventListener("click", action);
  $("toolbarViewerRight").prepend(b);
  return b;
}
function disable(el, title) {
  el.disabled = true;
  el.title = title;
}
function toggle(id, open) {
  $(id).setAttribute("aria-expanded", String(open));
  $(id).classList.toggle("toggled", open);
}

// PDF.js normally supplies these names and option labels via Fluent.
for (const [id, text] of Object.entries({
  previous: "Previous step or slide", next: "Next step or slide", pageNumber: "Slide number",
  viewsManagerToggleButton: "Slides", viewsManagerSelectorButton: "Choose slides or outline", viewFindButton: "Find in presentation", findPreviousButton: "Previous match",
  findNextButton: "Next match", zoomOutButton: "Zoom out", zoomInButton: "Zoom in", scaleSelect: "Zoom",
  printButton: "Print", downloadButton: "Download original", secondaryToolbarToggleButton: "More tools",
  secondaryOpenFile: "Open file", secondaryPrint: "Print", secondaryDownload: "Download original",
  presentationMode: "Presentation mode", firstPage: "First slide", lastPage: "Last slide",
  viewBookmark: "Current slide link", documentProperties: "Document properties",
  pageRotateCw: "Rotate clockwise", pageRotateCcw: "Rotate counterclockwise",
  cursorSelectTool: "Text selection", cursorHandTool: "Hand tool", scrollPage: "Page scrolling",
  scrollVertical: "Vertical scrolling", scrollHorizontal: "Horizontal scrolling", scrollWrapped: "Wrapped scrolling",
  spreadNone: "No spreads", spreadOdd: "Odd spreads", spreadEven: "Even spreads",
  editorHighlightButton: "Highlight", editorFreeTextButton: "Free text", editorInkButton: "Draw",
  editorStampButton: "Add image", editorSignatureButton: "Signature", imageAltTextSettings: "Image alt text",
})) label($(id), text);
$("editorSignature").hidden = false;
$("imageAltTextSettings").classList.remove("hidden");
for (const el of document.querySelectorAll("#editorModeButtons > div:not(#editorComment):not(#editorHighlight) button, #imageAltTextSettings")) {
  disable(el, (el.title || "Edit") + " requires PDF annotations. HTML slides have no PDF annotation layer.");
}
for (const el of document.querySelectorAll("#scrollHorizontal, #scrollWrapped, #spreadModeButtons button, #pageRotateCw, #pageRotateCcw")) {
  disable(el, "The presentation defines its own layout. This tool is available for PDFs.");
}
$("loadingBar").hidden = true;
const menu = $("secondaryToolbar");
function more(open) {
  menu.classList.toggle("hidden", !open);
  toggle("secondaryToolbarToggleButton", open);
}
$("secondaryToolbarToggleButton").onclick = () => more(menu.classList.contains("hidden"));
menu.addEventListener("click", (e) => { if (e.target.closest("button,a")) more(false); });
document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#secondaryToolbarToggle")) more(false); });
window.addEventListener("blur", () => more(false));
$("previous").onclick = view.prev;
$("next").onclick = view.next;
$("firstPage").onclick = () => send({ t: "first" });
$("lastPage").onclick = () => send({ t: "last" });
const page = $("pageNumber");
function jump() {
  const i = page.valueAsNumber - 1;
  page.value = view.index + 1;
  if (Number.isInteger(i) && i >= 0 && i < view.count) view.go(i);
}
page.onchange = jump;
page.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); jump(); page.select(); } };
function position() {
  page.value = view.index + 1;
  $("viewBookmark").href = "#slide=" + page.value;
  for (const b of document.querySelectorAll(".deckSlide")) {
    if (+b.dataset.index === view.index) {
      b.setAttribute("aria-current", "page");
      if (!sidebar.hidden) b.scrollIntoView({ block: "nearest" });
    } else b.removeAttribute("aria-current");
  }
}
function hashSlide() {
  const n = new URLSearchParams(location.hash.slice(1)).get("slide");
  if (n) view.go(Number(n) - 1);
}
addEventListener("hashchange", hashSlide);
on("at", position);

// Move the actual sidebar into a grid column so opening it also refits the frame.
const sidebar = $("viewsManager");
$("mainContainer").append(sidebar);
$("viewsManagerHeaderLabel").textContent = "Slides";
const selector = $("viewsManagerSelectorOptions");
selector.hidden = true;
$("viewsManagerSelectorButton").onclick = () => {
  selector.hidden = !selector.hidden;
  toggle("viewsManagerSelectorButton", !selector.hidden);
};
for (const [id, name] of [["thumbnailsViewMenu", "Slides"], ["outlinesViewMenu", "Outline"], ["attachmentsViewMenu", "Attachments"], ["layersViewMenu", "Layers"]]) {
  const b = $(id);
  b.querySelector("span").textContent = name;
  if (id === "attachmentsViewMenu" || id === "layersViewMenu") disable(b, name + " require a PDF.");
  else b.onclick = () => {
    $("viewsManagerHeaderLabel").textContent = name;
    selector.hidden = true;
    toggle("viewsManagerSelectorButton", false);
    showList(true);
  };
}
function showList(open) {
  sidebar.hidden = !open;
  toggle("viewsManagerToggleButton", open);
  if (open) position();
}
$("viewsManagerToggleButton").onclick = () => showList(sidebar.hidden);
function listSlides() {
  const list = $("viewsManagerContent");
  list.replaceChildren(...titles.map(({ title }, index) => {
    const b = document.createElement("button");
    b.className = "deckSlide";
    b.dataset.index = index;
    b.textContent = (index + 1) + ". " + title;
    b.onclick = () => { view.go(index); if (narrow.matches) showList(false); };
    return b;
  }));
}

const findbar = $("findbar"), input = $("findInput");
input.maxLength = 512;
input.placeholder = "Find in slides";
for (const [id, text] of Object.entries({
  findHighlightAll: "Highlight all", findMatchCase: "Match case",
  findMatchDiacritics: "Match diacritics", findEntireWord: "Whole words",
})) document.querySelector('label[for="' + id + '"]').textContent = text;
let hits = [], hit = 0, total = 0, waiting = 0;
function search() {
  hits = [];
  hit = total = 0;
  $("findResultsCount").textContent = $("findMsg").textContent = "";
  if (!input.value.trim()) { send({ t: "findClear" }); return; }
  if (send({ t: "find", q: input.value, caseSensitive: $("findMatchCase").checked,
    wholeWord: $("findEntireWord").checked, highlightAll: $("findHighlightAll").checked,
    matchDiacritics: $("findMatchDiacritics").checked })) waiting++;
}
function moveHit(delta) {
  if (!total) return;
  hit = (hit + total + delta) % total;
  let local = hit;
  for (const group of hits) {
    if (local < group.n) {
      send({ t: "go", index: group.index, hit: local });
      break;
    }
    local -= group.n;
  }
  $("findResultsCount").textContent = (hit + 1) + " of " + total;
}
on("found", (m) => {
  if (!waiting || --waiting || findbar.classList.contains("hidden") || !input.value.trim()) return;
  hits = m.hits;
  total = hits.reduce((n, h) => n + h.n, 0);
  if (!total) $("findMsg").textContent = "No matches";
  else moveHit(0);
});
function find(open) {
  findbar.classList.toggle("hidden", !open);
  toggle("viewFindButton", open);
  if (open) { input.focus(); input.select(); search(); }
  else send({ t: "findClear" });
}
$("viewFindButton").onclick = () => find(findbar.classList.contains("hidden"));
findbar.oninput = search;
input.onkeydown = (e) => { if (e.key === "Enter") moveHit(e.shiftKey ? -1 : 1); };
$("findPreviousButton").onclick = () => moveHit(-1);
$("findNextButton").onclick = () => moveHit(1);

const scale = $("scaleSelect");
const scaleLabels = { auto: "Automatic", "page-actual": "Actual size", "page-fit": "Page fit", "page-width": "Page width" };
for (const option of scale.options) option.textContent = scaleLabels[option.value] || Math.round(+option.value * 100) + "%";
function zoom(k) {
  if (typeof k === "number") {
    k = Math.min(10, Math.max(0.01, k));
    $("customScaleOption").textContent = Math.round(k * 100) + "%";
    scale.value = [...scale.options].some((o) => o.value === String(k)) ? String(k) : "custom";
    scale.dataset.value = k;
  } else scale.value = k;
  const width = fixed ? frame.clientWidth / fixed.w : 1;
  const value = scale.value === "page-width" ? width : scale.value === "page-actual" ? 1 :
    scale.value === "custom" ? +scale.dataset.value : Number(scale.value) || "fit";
  send({ t: "zoom", scale: value, mode: mode.dataset.mode });
}
function changeZoom(factor) {
  let k = +scale.value || 1;
  if (scale.value === "custom") k = +scale.dataset.value;
  else if (fixed && scale.value !== "page-actual" && !+scale.value) {
    k = frame.clientWidth / fixed.w;
    if (scale.value !== "page-width") k = Math.min(k, frame.clientHeight / fixed.h);
  }
  zoom(Math.round(k * factor * 1000) / 1000);
}
$("zoomInButton").onclick = () => changeZoom(1.2);
$("zoomOutButton").onclick = () => changeZoom(1 / 1.2);
scale.onchange = () => zoom(scale.value);
new ResizeObserver(() => { if (scale.value === "page-width") zoom(scale.value); }).observe(container);

$("presentationMode").onclick = async () => {
  try {
    await frame.requestFullscreen();
    frame.focus();
    zoom("page-fit");
  } catch { notice("Fullscreen is unavailable in this browser window."); }
};
// Do not reload underneath a draft, a running slideshow or the speech player.
let openedVersion;
const latest = button("deckLatest", "Open updated slides at this slide", () => {
  if (document.querySelector("dialog[open]") || $("saveState").dataset.state !== "ok") {
    notice("Finish saving your comment before opening the new version.");
    return;
  }
  history.replaceState(null, "", "#slide=" + (view.index + 1));
  location.reload();
});
latest.hidden = true;
latest.textContent = "New version";
latest.classList.remove("readerBtn");
export async function checkVersion() {
  const path = deckPath();
  if (!path || !navigator.onLine || cachedPreview) return;
  try {
    const response = await fetch(BASE + "/api/watch?wait=0&path=" + encodeURIComponent(path), { cache: "no-store" });
    if (!response.ok) return;
    const { sig } = await response.json();
    if (!sig || path !== deckPath()) return;
    openedVersion ??= sig;
    latest.hidden = sig === openedVersion;
    $("versionField").textContent = openedVersion.split("|")[0];
  } catch (error) {
    console.error("[deck] checking presentation version", error);
  }
}
on("reset", () => {
  openedVersion = null;
  latest.hidden = true;
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && view.count) checkVersion();
});
$("documentProperties").onclick = () => {
  $("versionLabel").textContent = "Opened version";
  $("versionField").textContent = picked ? "Local preview" : openedVersion?.split("|")[0] || "Unavailable";
  checkVersion();
  $("titleLabel").textContent = "Title";
  $("titleField").textContent = document.title;
  $("pageCountLabel").textContent = "Slides";
  $("pageCountField").textContent = view.count;
  $("documentPropertiesClose").textContent = "Close";
  $("documentPropertiesDialog").showModal();
};
$("documentPropertiesClose").onclick = () => $("documentPropertiesDialog").close();
function download() {
  const a = document.createElement("a");
  a.download = filename;
  a.href = picked ? URL.createObjectURL(picked) : file;
  a.click();
  if (picked) setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
$("downloadButton").onclick = $("secondaryDownload").onclick = download;
function printDeck() {
  if (picked || cachedPreview) return window.print();
  if (framePath) window.open(framePath + "?print=1", "_blank", "noopener,noreferrer");
}
$("printButton").onclick = $("secondaryPrint").onclick = printDeck;
function shortcut(key) {
  if (key === "Ctrl+F") find(true);
  if (key === "Escape") { more(false); find(false); showList(false); }
  if (key === "Ctrl+P") printDeck();
}
on("key", (m) => {
  // A port message may focus a control, never open a window or invoke a desktop action.
  if (m.key === "Ctrl+P") $("printButton").focus();
  else shortcut(m.key);
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape") return shortcut(e.key);
  if ((e.ctrlKey || e.metaKey) && ["f", "p"].includes(e.key.toLowerCase())) {
    e.preventDefault();
    shortcut("Ctrl+" + e.key.toUpperCase());
  } else if (!e.target.closest("input,textarea,select,dialog,[contenteditable=true]")) {
    const t = { ArrowRight: "next", PageDown: "next", ArrowLeft: "prev", PageUp: "prev", Home: "first", End: "last" }[e.key];
    if (t) { e.preventDefault(); send({ t }); }
  }
});

const narrow = matchMedia("(max-width: 700px), (pointer: coarse) and (max-height: 500px)");
const landscape = matchMedia("(pointer: coarse) and (orientation: landscape) and (max-height: 500px)");
const mode = button("viewMode", "View mode", () => switchMode(mode.dataset.mode === "page" ? "scroll" : "page"));
function switchMode(value) {
  setMode(value);
  localStorage.setItem("reader.deckMode", value);
  zoom(value === "page" ? "page-fit" : "page-width");
}
$("scrollPage").onclick = () => switchMode("page");
$("scrollVertical").onclick = () => switchMode("scroll");
label($("scrollPage"), "Fit slide");
label($("scrollVertical"), "Scroll at slide width");
function setMode(value) {
  mode.dataset.mode = value;
  for (const [id, active] of [["scrollPage", value === "page"], ["scrollVertical", value === "scroll"]]) {
    $(id).classList.toggle("toggled", active);
    $(id).setAttribute("aria-checked", String(active));
  }
  label(mode, value === "page" ? "Fitted slides. Swipe to turn. Switch to scrolling" : "Scroll at page width. Switch to fitted slides");
}
setMode(localStorage.getItem("reader.deckMode") || "page");
const close = button("closeReader", "Close the reader", () => {
  try {
    const layer = window.frameElement?.closest("#pdf-reader-layer");
    if (layer && layer.contains(window.frameElement)) {
      layer.remove();
      if (!parent.document.querySelector("#pdf-reader-layer")) parent.document.body.classList.remove("pdf-reader-open");
      return;
    }
  } catch {}
  history.back();
});
function layout() {
  document.body.classList.toggle("tbRows", narrow.matches);
  document.body.classList.toggle("tbWide", landscape.matches);
  mode.hidden = !narrow.matches;
  close.hidden = !(narrow.matches && parent !== window);
}
narrow.onchange = landscape.onchange = layout;
layout();
new ResizeObserver(([entry]) => {
  document.body.style.setProperty("--tbh", entry.target.offsetHeight + "px");
  document.body.style.setProperty("--tbr", entry.target.offsetWidth + "px");
}).observe($("toolbarContainer"));

installRecent(() => file);
for (const after of ["mark", "navigation"]) {
  const br = document.createElement("span");
  br.className = "tbBreak";
  br.dataset.after = after;
  $("toolbarViewer").append(br);
}
async function desktop(action) {
  try {
    const response = await fetch(BASE + "/api/" + action + "?path=" + encodeURIComponent(served(file)), { method: "POST" });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      if (body?.error) return notice(body.error);
      throw new Error();
    }
    notice("");
  } catch { notice("The desktop could not open the " + (action === "edit" ? "source." : "folder.")); }
}
const edit = button("editSource", "Edit source in the desktop text editor", () => desktop("edit"));
const folder = button("showInFolder", "Show in folder", () => desktop("reveal"));
const saved = document.createElement("span");
saved.id = "saveState";
saved.className = "readerBtn toolbarButton";
saved.dataset.state = "ok";
saved.setAttribute("role", "status");
label(saved, "Original HTML unchanged. Comments are saved separately.");
$("toolbarViewerRight").prepend(saved);
const sync = button("syncState", "Offline copy", offline);
sync.classList.remove("readerBtn");
const cacheEnabled = isSecureContext && "serviceWorker" in navigator && "caches" in window &&
  (location.protocol === "https:" || BASE === "/pdf" || localStorage.getItem("pdfreview.offline") === "1");
let cachedPreview = false;
async function offline() {
  if (!file || !cacheEnabled) {
    sync.textContent = "Online only";
    disable(sync, picked ? "Local previews stay in this tab." : "Offline storage needs the reader service worker on a secure connection.");
    return;
  }
  sync.disabled = false;
  sync.textContent = "Checking…";
  const path = file;
  try {
    const cache = await caches.open("pdfreview-docs-v1");
    if (navigator.onLine) {
      await navigator.serviceWorker.register(BASE + "/sw.js", { scope: BASE + "/" });
      // First visit, before the worker controls this tab. The download stays an
      // attachment in Cache Storage and never becomes a same-origin HTML page.
      const response = await fetch(path);
      if (response.ok && response.headers.get("content-disposition") === "attachment") await cache.put(path, response);
    }
    if (file !== path) return;
    if (!await cache.match(path)) throw new Error();
    sync.textContent = navigator.onLine ? "Online" : "Offline";
    label(sync, "Original saved on this device. Offline viewing requires self-contained HTML. Check again.");
  } catch {
    if (file !== path) return;
    sync.textContent = "Online only";
    label(sync, "Could not cache this presentation. Try again.");
  }
}
async function fromCache() {
  if (!file || !cacheEnabled || cachedPreview) return false;
  const path = file;
  const response = await (await caches.open("pdfreview-docs-v1")).match(path);
  if (!response || response.headers.get("content-disposition") !== "attachment") return false;
  const html = await preview(await response.text());
  if (file !== path || view.count) return false;
  cachedPreview = true;
  showPreview(html);
  return true;
}
addEventListener("online", offline);
addEventListener("offline", offline);

async function preview(source) {
  const response = await fetch(new URL("deck-shim.js", import.meta.url));
  if (!response.ok) throw new Error();
  const shim = await response.text();
  // Parse in an inert document. No upload, no local file paths, and no subresource
  // access from the preview. srcdoc also inherits the reader's script nonce.
  const doc = document.implementation.createHTMLDocument("");
  doc.documentElement.innerHTML = source;
  const nonce = document.querySelector("script[nonce]").nonce;
  const policy = doc.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
  const script = doc.createElement("script");
  script.textContent = shim;
  doc.head.prepend(policy, script);
  for (const s of doc.querySelectorAll("script:not([src])")) s.setAttribute("nonce", nonce);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}
function showPreview(html) {
  frame.srcdoc = html;
  if (!frame.isConnected) container.append(frame);
}
const picker = document.createElement("input");
picker.id = "fileInput";
picker.type = "file";
picker.hidden = true;
picker.accept = ".pdf,.html,.htm,application/pdf,text/html";
document.body.append(picker);
$("secondaryOpenFile").onclick = () => picker.click();
picker.onchange = async () => {
  const selected = picker.files[0];
  picker.value = "";
  if (!selected) return;
  if (/\.pdf$/i.test(selected.name)) {
    const url = URL.createObjectURL(selected);
    window.open(BASE + "/viewer/web/viewer.html?file=" + encodeURIComponent(url), "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return;
  }
  if (!/\.html?$/i.test(selected.name)) return notice("Choose a PDF or HTML presentation.");
  try {
    const source = await selected.text();
    const html = await preview(source);
    loading();
    file = framePath = null;
    picked = selected;
    filename = picked.name;
    showPreview(html);
  } catch { notice("Could not open the selected presentation."); }
};

on("hello", (m) => {
  clearTimeout(timeout);
  notice("");
  checkVersion();
  fixed = m.fixed;
  titles = m.slides;
  waiting = 0;
  document.title = frame.title = m.title || filename;
  frame.dataset.kind = m.kind;
  page.max = view.count;
  $("numPages").textContent = "of " + view.count;
  listSlides();
  position();
  if (!picked) hashSlide();
  zoom(mode.dataset.mode === "scroll" ? "page-width" : "auto");
  if (picked || cachedPreview) {
    for (const b of [$("printButton"), $("secondaryPrint")]) label(b, "Print the current preview");
    $("viewBookmark").hidden = !!picked;
  }
  for (const b of [edit, folder]) {
    if (picked || TOUCH) disable(b, picked ? "A local preview has no server file." : "Available on the desktop.");
  }
  if (file && !cachedPreview && !served(file).startsWith("/papers/open/jarvistest/")) {
    const path = served(file);
    try { localStorage.setItem("pdfreview.last", decodeURIComponent(path)); } catch {}
    fetch(BASE + "/api/opened?path=" + encodeURIComponent(path), { method: "POST" }).catch(() => {});
  }
  offline();
});
try {
  // open-pdf's door links decode once, including a literal '#' in a filename.
  const path = query.get("file") || "";
  const url = new URL(path.replaceAll("#", "%23").replaceAll("?", "%3F"), location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith(BASE + "/papers/") ||
      !/\.html?$/i.test(url.pathname) || /[\\\0]/.test(decodeURIComponent(url.pathname))) throw new Error();
  file = url.pathname;
  filename = decodeURIComponent(file.split("/").pop());
  framePath = BASE + "/deck-frame/" + served(file).slice("/papers/".length);
  loading();
  async function openFrame() {
    if (!navigator.onLine && await fromCache().catch(() => false)) return;
    frame.addEventListener("load", () => {
      // A local relay may be reachable even while its upstream server is down.
      if (!view.count && !picked && !cachedPreview) setTimeout(() => {
        if (!view.count && !picked) fromCache().catch(() => {});
      }, 2500);
    });
    frame.src = framePath;
    container.append(frame);
  }
  openFrame();
} catch { notice("Choose an HTML presentation from the papers folder."); }
