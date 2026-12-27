import { BASE, served, viewerUrl } from "./base.js";

export function installRecent(current, isKept) {
  // ---- 🕘 Recent: every PDF opened with this viewer that still exists, newest first (2026-10-21) ----
  const recentBtn = document.createElement("button");
  recentBtn.id = "recentFiles";
  recentBtn.className = "toolbarButton readerBtn";
  recentBtn.textContent = "🕘 Recent";
  recentBtn.title = "Recent files and books";
  document.getElementById("toolbarViewerRight").prepend(recentBtn);

  const ago = (ms) => {
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return "just now";
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h} h ago`;
    return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  };
  const escHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  // 2026-11-19, need: every PDF of the books at hand, opened or not, the book files by name. Beside Recent, the book
  // tabs from /api/books (the current PDFs under the book folders; the Pi leaves old copies out). With no book folder set
  // up (~/.config/pdf-review/books) the dialog has no tabs: Recent alone. It opens on the tab used last.
  // 2026-12-22, need: Recent shows nothing of the book; Chapter 0 goes to Notes (server.py book_kind); Marked lists only
  // files with marks not applied yet; Earlier and Backups are gone, and a new tab must be a small change. A tab is ONE row here: id, label, tooltip, the list it reads (Recent's or the books'), which of its files
  // it shows, its order while its switch was never touched, and what it says when it has none.
  const TABS = [
    { id: "recent", label: "Recent", tip: "Files opened with this viewer, outside the books", from: "recent",
      has: (f) => !f.book, sort: "date", empty: "No document opened yet." },
    { id: "chapters", label: "Chapters", tip: "The chapters of the books", from: "books",
      has: (f) => f.kind === "chapters", sort: "name", empty: "No chapter." },
    { id: "notes", label: "Notes", tip: "How the book is written and what is planned for the next books, each at its current version",
      from: "books", has: (f) => f.kind === "notes", sort: "name", empty: "No notes." },
    { id: "marked", label: "Marked", tip: "Files whose latest version has marks not applied yet, or an Apply still running",
      from: "books", has: (f) => f.marks > 0 || f.applying > 0, sort: "name", empty: "No marks waiting: every mark has been applied." },
  ];
  const tabOf = (id) => TABS.find((t) => t.id === id);
  const TAB_KEY = "pdfreview.recentTab";
  // 2026-11-20 (need: one switch in the file dialog that sorts by name instead of by the date a file was last opened).
  // On: by name, numbers by value (server.py by_name: ch2 before ch10). Off: by the date each file was last opened here,
  // newest first; files never opened go after them, by name. 2026-12-22, need: the switch is remembered per tab (Recent
  // kept by date while Chapters stays by name). Each tab keeps its own choice on this device; never touched, its `sort`.
  const sortKey = (id) => `pdfreview.sort.${id}`; // "name" | "date"
  function nameKey(name) {
    const s = String(name).toLowerCase(), dot = s.lastIndexOf(".");
    const stem = dot >= 0 ? s.slice(0, dot) : "", ext = dot >= 0 ? s.slice(dot + 1) : s;
    return [(stem || ext).split(/(\d+)/).map((p, i) => (i % 2 ? Number(p) : p)), ext];
  }
  function byName(a, b) {
    const [pa, ea] = nameKey(a), [pb, eb] = nameKey(b);
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    if (pa.length !== pb.length) return pa.length - pb.length;
    return ea < eb ? -1 : ea > eb ? 1 : 0;
  }
  // When a file was last opened: a Recent row's own date; a book file's from the Pi (`opened`, none if never).
  const openedAt = (f, from) => (from === "recent" ? f.at : typeof f.opened === "number" ? f.opened : null);
  function sortFiles(files, how, from) {
    const rows = files.map((f, i) => ({ f, i, at: openedAt(f, from) }));
    const name = (x, y) => byName(x.f.name, y.f.name) || x.i - y.i; // ties keep the Pi's order
    if (how === "name") rows.sort(name);
    else rows.sort((x, y) => (x.at === null) - (y.at === null) || (y.at ?? 0) - (x.at ?? 0) || name(x, y));
    return rows.map((x) => x.f);
  }

  async function showRecent() {
    document.getElementById("recentDialog")?.remove();
    const dlg = document.createElement("dialog");
    dlg.id = "recentDialog";
    dlg.innerHTML = `<div class="recentHead"><b>Recent files</b>` +
      `<label class="recentSort" title="On: this tab by name, ch2 before ch10. Off: by the date each file was last opened, newest first. Each tab remembers its own.">` +
      `<input type="checkbox" role="switch"><span class="recentSortKnob" aria-hidden="true"></span>By name</label>` +
      `<button type="button" class="recentClose" aria-label="Close">✕</button></div>` +
      `<div class="recentTabs" role="tablist" hidden></div><div class="recentList"><div class="recentEmpty">Loading…</div></div>`;
    document.body.append(dlg);
    dlg.querySelector(".recentClose").onclick = () => dlg.close();
    dlg.addEventListener("close", () => dlg.remove());
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
    dlg.showModal();
    const list = dlg.querySelector(".recentList"), tabs = dlg.querySelector(".recentTabs");
    const url = current();
    const open = url ? decodeURIComponent(served(url)) : "";
    let tab = "recent";
    try { tab = localStorage.getItem(TAB_KEY) || "recent"; } catch {}
    if (!tabOf(tab)) tab = "recent"; // a tab that is gone (Earlier, Backups)
    const got = { recent: null, books: null }; // each answer as it comes: its files, or the Error
    const sortSw = dlg.querySelector(".recentSort input");
    const sortBy = () => {
      let how = null;
      try { how = localStorage.getItem(sortKey(tab)); } catch {}
      return how === "name" || how === "date" ? how : tabOf(tab).sort;
    };
    // A tab's files: its list (Recent's or the books'), filtered by the tab; null while loading, or the Error.
    const filesOf = (t) => {
      const all = got[t.from];
      return Array.isArray(all) ? all.filter(t.has) : all;
    };
    const hasBooks = () => Array.isArray(got.books) && got.books.length > 0;
    const drawTabs = () => {
      const shown = TABS.filter((t) => t.from !== "books" || hasBooks()); // a book tab with no file still shows (Marked: 0)
      tabs.hidden = shown.length < 2;
      const mixed = /\.html?$/i.test(open) || Object.values(got).some((files) =>
        Array.isArray(files) && files.some((f) => /\.html?$/i.test(f.path || f.file || "")));
      dlg.querySelector(".recentHead b").textContent = shown.length < 2
        ? (mixed ? "Recent files" : "Recent PDFs") : (mixed ? "Files" : "PDFs");
      tabs.innerHTML = shown.map((t) => {
        const files = filesOf(t), n = Array.isArray(files) ? files.length : "";
        return `<button type="button" role="tab" class="recentTab${t.id === tab ? " on" : ""}" data-tab="${t.id}" aria-selected="${t.id === tab}" ` +
          `title="${escHtml(t.tip)}">${t.label}<span class="n">${n}</span></button>`;
      }).join("");
    };
    const drawList = () => {
      const t = tabOf(tab), files = filesOf(t);
      if (files === null) list.innerHTML = emptyLine("Loading…");
      else if (files instanceof Error) list.innerHTML = emptyLine(`The list could not be loaded: ${files.message}`);
      else if (t.from === "recent") drawRecent(list, sortFiles(files, sortBy(), t.from), open, dlg, t.empty);
      else drawBook(list, sortFiles(files, sortBy(), t.from), open, tab, t.empty);
      sortSw.checked = sortBy() === "name";
    };
    sortSw.checked = sortBy() === "name";
    sortSw.addEventListener("change", () => {
      try { localStorage.setItem(sortKey(tab), sortSw.checked ? "name" : "date"); } catch {}
      window.__clientLog?.("recent-sort", { by: sortSw.checked ? "name" : "date", tab });
      list.scrollTop = 0;
      drawList();
    });
    tabs.addEventListener("click", (e) => {
      const b = e.target.closest(".recentTab");
      if (!b || b.dataset.tab === tab) return;
      tab = b.dataset.tab;
      try { localStorage.setItem(TAB_KEY, tab); } catch {}
      list.scrollTop = 0;
      drawTabs();
      drawList();
      sortSw.checked = sortBy() === "name";
    });
    drawTabs();
    const get = async (p) => {
      const r = await fetch(BASE + p, { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()).files || [];
    };
    get("/api/history").catch((err) => { console.error("[recent] the list failed", err); return err; }).then((files) => {
      got.recent = files;
      drawTabs();
      if (tab === "recent") drawList();
    });
    // No book list (offline with no copy kept, a server older than /api/books): Recent alone, never an error.
    get("/api/books").catch((err) => { console.warn("[recent] the book list failed; Recent only", err); return []; }).then((files) => {
      got.books = files;
      const was = tab;
      if (tabOf(tab).from === "books" && !hasBooks()) tab = "recent";
      drawTabs();
      if (was !== "recent") drawList();
    });
  }

  // A list with no rows (empty tab, loading, error) says so on one line padded like a row, never as bare text at the edge.
  const emptyLine = (text) => `<div class="recentEmpty">${escHtml(text)}</div>`;

  function drawRecent(list, files, open, dlg, empty) {
    list.innerHTML = files.length
      ? files.map((f) => `<a class="recentRow${f.path === open ? " current" : ""}" href="${escHtml(viewerUrl(f.path))}">` +
          `<span class="recentName">${escHtml(f.name)}</span>` +
          `<span class="recentMeta">${escHtml(ago(f.at))} · ${escHtml(f.dir)}</span></a>`).join("")
      : emptyLine(empty);
    list.querySelectorAll(".recentRow").forEach((row, i) => holdForMenu(row, files[i], dlg));
    if (isKept) list.querySelectorAll(".recentRow").forEach((row, i) => row.classList.toggle("kept", isKept(files[i].path)));
    blueNames(list, files);
  }

  // A book tab: its files in the Pi's order. A file never opened has no link yet (path null): a tap links it (/api/open,
  // as a file link tapped in Tinker does) and opens it. In Marked a row says how many marks wait, or that an Apply runs.
  function drawBook(list, files, open, kind, empty) {
    const meta = (f) => kind === "marked"
      ? `${f.applying > 0 ? "Apply running" : `${f.marks} mark${f.marks === 1 ? "" : "s"} waiting`} · ${f.dir}`
      : `${f.dir} · changed ${ago(f.at)}`;
    list.innerHTML = files.length ? files.map((f) => `<a class="recentRow${f.path && f.path === open ? " current" : ""}" ` +
      `href="${f.path ? escHtml(viewerUrl(f.path)) : "#"}"><span class="recentName">${escHtml(f.name)}</span>` +
      `<span class="recentMeta">${escHtml(meta(f))}</span></a>`).join("") : emptyLine(empty);
    list.querySelectorAll(".recentRow").forEach((row, i) => {
      const f = files[i];
      if (!f.path) row.addEventListener("click", (e) => { e.preventDefault(); openBookFile(f, row); });
      else if (isKept) row.classList.toggle("kept", isKept(f.path));
    });
    list.querySelector(".recentRow.current")?.scrollIntoView({ block: "center" });
    blueNames(list, files);
  }

  async function openBookFile(f, row) {
    const meta = row.querySelector(".recentMeta");
    meta.textContent = "Opening…";
    try {
      const r = await fetch(`${BASE}/api/open`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: f.file }) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || !body.path) throw new Error(body.error || `HTTP ${r.status}`);
      location.href = viewerUrl(body.path);
    } catch (err) {
      console.error(`[recent] opening ${f.file} failed`, err);
      meta.textContent = `Could not open it: ${err.message}`;
    }
  }

  // 2026-11-18, need: see at a glance which files still hold unapproved new text. A name is blue while its
  // PDF has paragraphs waiting for ✓ Approve, the count in its tooltip. The count is the Pi's ✓ Approve scan
  // (server.py approve_scan, the one the page's buttons come from), so the list and the open page agree. The list
  // draws first with the counts the Pi already knew (/api/history `blue`); /api/blue then scans the rest. With no
  // answer (offline, a failed scan) the names keep the last counts this device saw, or stay as they are.
  const BLUE_SEEN = "pdfreview.blue"; // url path -> paragraphs waiting, the last the Pi said
  async function blueNames(list, files) {
    const rows = [...list.querySelectorAll(".recentRow")];
    const paint = (counts) => rows.forEach((row, i) => {
      const n = counts[files[i].path];
      if (n === undefined) return;
      const name = row.querySelector(".recentName");
      name.classList.toggle("toApprove", n > 0);
      if (n > 0) row.title = `${n} blue paragraph${n === 1 ? "" : "s"} to approve`;
      else row.removeAttribute("title");
      row.dataset.blue = String(n);
    });
    let seen = {};
    try { seen = JSON.parse(localStorage.getItem(BLUE_SEEN) || "{}") || {}; } catch {}
    const known = Object.fromEntries(files.filter((f) => typeof f.blue === "number").map((f) => [f.path, f.blue]));
    paint(known);
    const asked = files.filter((f) => f.path); // a book file never opened has no link to ask about
    if (!asked.length) return;
    try {
      const q = asked.map((f) => `path=${encodeURIComponent(f.path)}`).join("&");
      const r = await fetch(`${BASE}/api/blue?${q}`, { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { blue } = await r.json();
      paint(blue);
      try { localStorage.setItem(BLUE_SEEN, JSON.stringify({ ...seen, ...known, ...blue })); } catch {}
    } catch (err) {
      console.warn("[recent] the blue names could not be checked; the last ones known stay", err);
      paint(Object.fromEntries(files.filter((f) => !(f.path in known) && typeof seen[f.path] === "number").map((f) => [f.path, seen[f.path]])));
    }
  }

  // hold a row (right-click on a desktop) for its menu: take it off this list, or move the PDF to the trash, where a
  // file manager can put it back. The trash asks for a second tap inside the menu (the phone app's WebView may not
  // show a confirm() box). After a hold, the tap that ends it does not open the file.
  const HOLD_MS = 550;

  function holdForMenu(row, f, dlg) {
    let timer = 0, x = 0, y = 0, held = false;
    const clear = () => { clearTimeout(timer); timer = 0; };
    row.addEventListener("pointerdown", (e) => {
      held = false; x = e.clientX; y = e.clientY;
      timer = setTimeout(() => { held = true; rowMenu(row, f, dlg); }, HOLD_MS);
    });
    row.addEventListener("pointermove", (e) => { if (Math.abs(e.clientX - x) + Math.abs(e.clientY - y) > 12) clear(); });
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) row.addEventListener(ev, clear);
    row.addEventListener("contextmenu", (e) => { e.preventDefault(); clear(); if (!held) { held = true; rowMenu(row, f, dlg); } });
    row.addEventListener("click", (e) => { if (held) { e.preventDefault(); held = false; } });
  }

  function rowMenu(row, f, dlg) {
    dlg.querySelector(".rowMenu")?.remove();
    const m = document.createElement("div");
    m.className = "rowMenu";
    m.innerHTML = `<button type="button" data-a="hide">Remove from this list</button>` +
      `<button type="button" data-a="trash" class="danger">Move this file to the trash</button>` +
      `<button type="button" data-a="cancel">Cancel</button><div class="rowMenuNote"></div>`;
    // The existing trash operation is restricted to linked PDFs.
    if (/\.html?$/i.test(f.path)) m.querySelector('[data-a="trash"]').remove();
    row.after(m);
    m.scrollIntoView({ block: "nearest" });
    const note = m.querySelector(".rowMenuNote");
    let armed = false;
    m.addEventListener("click", async (e) => {
      const a = e.target.closest("button")?.dataset.a;
      if (!a) return;
      if (a === "cancel") return m.remove();
      if (a === "trash" && !armed) {
        armed = true;
        e.target.textContent = `Tap again to delete ${f.name}`;
        setTimeout(() => { armed = false; e.target.textContent = "Move this file to the trash"; }, 4000);
        return;
      }
      m.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        const r = await fetch(`${BASE}/api/${a}?path=${encodeURIComponent(f.path)}`, { method: "POST" });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
        showRecent();
      } catch (err) {
        console.error(`[recent] ${a} failed for ${f.path}`, err);
        note.textContent = `That did not work: ${err.message}`;
        m.querySelectorAll("button").forEach((b) => (b.disabled = false));
      }
    });
  }
  recentBtn.addEventListener("click", showRecent);
  if (new URLSearchParams(location.search).has("recent")) showRecent();

}
