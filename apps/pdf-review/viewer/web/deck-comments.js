import { BASE } from "./base.js";
import { dialog } from "./comment-box.js";
import { checkVersion, deckPath } from "./deck.js";
import { installApply } from "./reader-apply.js";

const view = window.deckView;
const $ = (id) => document.getElementById(id);
const toggle = $("editorCommentButton");
const panel = $("editorCommentParamsToolbar");
const list = $("editorCommentsSidebarList");
const field = $("commentManagerTextInput");
const done = $("commentManagerSaveButton");
const cancel = $("commentManagerCancelButton");
const saved = $("saveState");
let doc, selection, editing;
function label(el, text) {
  el.title = text;
  el.setAttribute("aria-label", text);
}
function report(state, text) {
  saved.dataset.state = state;
  label(saved, text);
  saved.textContent = text;
}
function note(text) {
  document.querySelector(".deckCommentNote")?.remove();
  const el = document.createElement("div");
  el.className = "wrNote deckCommentNote";
  el.setAttribute("role", "status");
  el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), 6000);
}

const apply = installApply({
  deck: true,
  path: () => doc?.path,
  edits: () => doc?.rev,
  note,
  async save() {
    // The dialog's Apply clicks Done first. Wait for that exact write, including
    // any revision retry. A failed write must never send a job for older notes.
    const current = doc;
    if (!current || !(await current.pending) || current !== doc) {
      if (current === doc && !dialog.open) note("Apply is waiting for the comments. Reopen Comments to retry.");
      return false;
    }
    const notes = current.comments.filter((item) => item.note.trim());
    if (!notes.length && current.comments.length) {
      note("Add a comment to a highlight before applying it.");
      return false;
    }
    current.sending = new Set(notes.map((item) => item.id));
    return true;
  },
  onSent() {
    doc.sent = doc.sending;
    doc.undo.length = doc.redo.length = 0;
    renderList();
  },
  status(count) {
    if (!doc) return;
    const current = doc;
    if (count < current.rounds) {
      checkVersion();
      // Polling saw a rewrite or a timeout. Let any in-flight save settle first.
      current.pending.then(() => {
        if (doc === current) syncComments();
      });
    }
    current.rounds = count;
    renderList();
  },
});
const applyHere = $("commentManagerApplyButton");

$("editorComment").hidden = false;
$("editorCommentsSidebarTitle").textContent = "Comments";
label($("editorCommentsSidebarCloseButton"), "Close comments");
view.container.append(panel);
function sidebar(open) {
  panel.classList.toggle("hidden", !open);
  toggle.classList.toggle("toggled", open);
  toggle.setAttribute("aria-expanded", String(open));
}
toggle.onclick = () => {
  const opening = panel.classList.contains("hidden");
  sidebar(opening);
  if (opening && saved.dataset.state === "warn") syncComments();
};
$("editorCommentsSidebarCloseButton").onclick = () => sidebar(false);

function button(text, action) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.onclick = action;
  return b;
}
function toolbarButton(id, title, action) {
  const b = button("", action);
  b.className = "toolbarButton readerBtn";
  b.id = id;
  label(b, title);
  return b;
}
const select = toolbarButton("selectTool", "Select text on a slide", () => changeTool("select"));
const tap = toolbarButton("tapComment", "Tap a word to comment on it", () => changeTool("comment"));
const highlight = $("editorHighlightButton");
const undo = toolbarButton("editUndo", "Undo last highlight or comment", () => restore("undo"));
const redo = toolbarButton("editRedo", "Redo highlight or comment", () => restore("redo"));
$("toolbarViewerLeft").prepend(select, tap, $("editorHighlight"), undo, redo);
let tool = "";
$("cursorSelectTool").onclick = () => changeTool("");
$("cursorHandTool").onclick = () => {
  if (tool !== "hand") changeTool("hand");
};
function changeTool(mode) {
  tool = mode === tool ? "" : mode;
  for (const [b, name] of [
    [select, "select"],
    [tap, "comment"],
  ]) {
    b.setAttribute("aria-pressed", String(tool === name));
    b.classList.toggle("on", tool === name);
  }
  for (const [id, active] of [
    ["cursorHandTool", tool === "hand"],
    ["cursorSelectTool", tool !== "hand"],
  ]) {
    $(id).classList.toggle("toggled", active);
    $(id).setAttribute("aria-checked", String(active));
  }
  if (tool === "hand") clearSelection();
  view.send({ t: "tool", mode: tool });
}
function restore(direction) {
  if (!doc || doc.busy || !doc[direction].length) return;
  doc.pending = sync(doc, { comments: doc[direction].at(-1) }, direction);
}
function row(item, applied = false) {
  const li = document.createElement("li");
  li.className = "sidebarComment";
  li.dataset.uid = item.id;
  const jump = button("", () => {
    view.go(item.index);
    if (document.body.classList.contains("tbRows")) sidebar(false);
  });
  jump.className = "deckCommentJump";
  jump.disabled = item.index >= view.count;
  const number = document.createElement("b");
  number.textContent = "Slide " + (item.index + 1) + (applied ? " · Applied" : "");
  const quote = document.createElement("q");
  quote.textContent = item.quote;
  const text = document.createElement("span");
  text.className = "sidebarCommentText";
  text.textContent = item.note || "Highlight";
  jump.append(number, quote, text);
  li.append(jump);
  if (applied) li.classList.add("deckApplied");
  else if (doc.sent.has(item.id)) li.classList.add("applyLocked");
  else {
    const actions = document.createElement("div");
    actions.className = "deckCommentActions";
    const edit = button("Edit", () => openBox(item));
    const remove = button("Delete", () => syncComments({ op: "delete", id: item.id }));
    edit.className = "commentPopupEdit";
    remove.className = "commentPopupDelete";
    edit.disabled = remove.disabled = doc.busy;
    actions.append(edit, remove);
    li.append(actions);
  }
  return li;
}
function renderList() {
  undo.disabled = doc.busy || !doc.undo.length;
  redo.disabled = doc.busy || !doc.redo.length;
  const items = [...doc.comments].sort((a, b) => a.index - b.index);
  $("editorCommentsSidebarCount").textContent = items.length;
  list.replaceChildren(...items.map((item) => row(item)), ...doc.applied.map((item) => row(item, true)));
  if (!items.length && !doc.applied.length) {
    const empty = document.createElement("li");
    empty.className = "sidebarComment noComments";
    empty.textContent =
      doc.rev == null
        ? doc.busy
          ? "Loading comments…"
          : "Could not load comments. Reopen to retry."
        : "Select text on a slide and choose Comment to add a note.";
    list.append(empty);
  }
  apply.paintWhere();
}

function paintPins() {
  // The untrusted deck gets anchors only. Never send it notes, author or path.
  const pins = doc.comments
    .filter((item) => item.index < view.count && item.quote)
    .map(({ id, index, quote, before, after }) => ({ id, index, quote, before, after }));
  // Split on the channel's actual size limit. Each accepted message still
  // goes through the normal anchor validation and byte budget.
  function send(batch, append) {
    if (view.send({ t: "pins", pins: batch, append })) return true;
    if (batch.length <= 1) return false;
    const half = Math.floor(batch.length / 2);
    return send(batch.slice(0, half), append) && send(batch.slice(half), true);
  }
  if (!send(pins, false)) note("Some saved highlights could not be displayed.");
}

async function request(current, operation) {
  const options = operation
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...operation, rev: current.rev }),
      }
    : { cache: "no-store" };
  const response = await fetch(BASE + "/api/deck-comments?path=" + encodeURIComponent(current.path), options);
  if (response.status === 409 && operation) return false;
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "HTTP " + response.status);
  if (!operation && current.rev !== body.rev) current.undo.length = current.redo.length = 0;
  current.rev = body.rev;
  current.comments = body.comments;
  current.applied = body.applied || [];
  current.sent = new Set((body.pending || []).flatMap((press) => press.ids));
  return true;
}

async function sync(current, op, direction) {
  current.busy = true;
  report("saving", op ? "Saving comment…" : "Loading comments…");
  renderList();
  try {
    if (!op || current.rev == null) await request(current);
    if (current !== doc) return false;
    let previous = current.comments;
    if (op && !(await request(current, op))) {
      // Rebase just this operation on the latest revision, never the whole list.
      await request(current);
      if (current !== doc) return false;
      if (direction) {
        note("Comments changed elsewhere. The latest comments are shown.");
        report("ok", "Latest comments loaded.");
        return true;
      }
      previous = current.comments;
      if (!(await request(current, op))) throw new Error("Comments changed again. Try saving once more.");
    }
    if (current !== doc) return false;
    if (op) {
      if (direction) current[direction].pop();
      else current.redo.length = 0;
      const stack = direction === "undo" ? current.redo : current.undo;
      stack.push(previous);
      if (stack.length > 50) stack.shift();
    }
    report("ok", "Comments saved separately. Original HTML unchanged.");
    if (op && dialog.open) {
      problem.textContent = "";
      dialog.close();
    }
    return true;
  } catch (error) {
    if (current !== doc) return false;
    console.error("[deck] comment sync failed", error);
    const message = (op ? "Comment not saved. " : "Comments unavailable. ") + error.message;
    report("warn", message);
    if (dialog.open) problem.textContent = message;
    else if (op) note(message);
    return false;
  } finally {
    current.busy = false;
    if (current === doc) {
      paintPins();
      renderList();
      formState();
    }
  }
}
function syncComments(op) {
  if (!doc || doc.busy) return;
  doc.pending = sync(doc, op);
}

// Reuse the shipped dialog, mobile dictation and Done/Apply button group.
const problem = document.createElement("div");
problem.className = "deckCommentError";
problem.setAttribute("role", "alert");
field.after(problem);
field.placeholder = "Add a comment";
label(field, "Comment");
cancel.querySelector("span").textContent = "Cancel";
cancel.onclick = () => dialog.close();
function formState() {
  field.readOnly = cancel.disabled = Boolean(doc?.busy);
  done.disabled = applyHere.disabled = !field.value.trim() || field.readOnly || !doc;
}
function openBox(item) {
  if (!doc || dialog.open) return;
  editing = item;
  $("commentManagerTitle").textContent = (item.id ? "Edit comment" : "Add comment") + " · Slide " + (item.index + 1);
  problem.textContent = "";
  field.value = item.note || "";
  formState();
  dialog.showModal();
  field.focus();
}
dialog.addEventListener("cancel", (e) => {
  if (doc?.busy) e.preventDefault();
});
dialog.addEventListener("close", () => {
  editing = null;
  field.value = "";
  if (problem.textContent && doc) syncComments();
});
field.oninput = formState;
done.onclick = () => {
  const note = field.value.trim();
  if (!editing || !note) return;
  syncComments(
    editing.id ? { op: "edit", id: editing.id, comment: { note } } : { op: "add", comment: { ...editing, note } },
  );
};

const bar = document.createElement("div");
bar.className = "selBar";
bar.id = "selBar";
bar.hidden = true;
document.body.append(bar);
function clearSelection() {
  selection = null;
  bar.hidden = true;
  view.send({ t: "selClear" });
}
function selectionButton(id, title, action) {
  const b = button("", action);
  b.className = "selBtn";
  b.id = id;
  label(b, title);
  b.onpointerdown = (e) => e.preventDefault();
  bar.append(b);
}
function markSelection() {
  if (!doc || doc.busy) return;
  if (!selection) {
    if (tool !== "select") changeTool("select");
    note("Select the words on the slide, then choose Highlight.");
    return;
  }
  syncComments({ op: "add", comment: { ...selection, note: "" } });
  clearSelection();
}
highlight.onpointerdown = (e) => e.preventDefault();
highlight.onclick = markSelection;
selectionButton("selHighlight", "Highlight", markSelection);
selectionButton("selComment", "Comment", () => {
  if (!selection) return;
  const anchor = selection;
  clearSelection();
  openBox(anchor);
});
selectionButton("selCopy", "Copy selected text", async () => {
  if (!selection) return;
  const text = selection.quote;
  const copy = (event) => {
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  };
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(text);
    else {
      document.addEventListener("copy", copy, { once: true });
      if (!document.execCommand("copy")) throw new Error("Copy is unavailable in this browser.");
    }
    $("selCopy").classList.add("done");
    setTimeout(() => $("selCopy").classList.remove("done"), 900);
  } catch (error) {
    console.error("[deck] copy selection", error);
    note(error.message);
  } finally {
    document.removeEventListener("copy", copy);
  }
});
selectionButton("selRead", "Read aloud from this sentence", () => $("readerPlay")?.click());
selectionButton("selClear", "Clear selection", clearSelection);
view.on("sel", ({ index, quote, before, after, rect, tap }) => {
  if (dialog.open) return;
  if (!quote.trim()) {
    selection = null;
    bar.hidden = true;
    return;
  }
  $("selHighlight").hidden = $("selComment").hidden = !doc;
  selection = { index, quote, before, after };
  if (tap && tool === "comment" && view.index === index) {
    const anchor = selection;
    clearSelection();
    openBox(anchor);
    return;
  }
  const frame = view.frame.getBoundingClientRect();
  bar.hidden = false;
  const x = frame.left + rect.x + (rect.width - bar.offsetWidth) / 2;
  const bottom = frame.top + rect.y + rect.height + 8;
  const y = bottom + bar.offsetHeight <= frame.bottom ? bottom : frame.top + rect.y - bar.offsetHeight - 8;
  bar.style.left = Math.max(frame.left, Math.min(x, frame.right - bar.offsetWidth)) + "px";
  bar.style.top = Math.max(frame.top, Math.min(y, frame.bottom - bar.offsetHeight)) + "px";
});
view.on("selClear", () => {
  selection = null;
  bar.hidden = true;
});
view.on("at", ({ index }) => {
  if (selection && selection.index !== index) clearSelection();
});
function escape() {
  if (dialog.open) return;
  clearSelection();
  sidebar(false);
}
view.on("key", ({ key }) => {
  if (key === "Escape") escape();
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape") escape();
});

function reset() {
  doc = null;
  if (dialog.open) dialog.close();
  sidebar(false);
  clearSelection();
  list.replaceChildren();
  changeTool("");
  undo.disabled = redo.disabled = tap.disabled = highlight.disabled = toggle.disabled = true;
  label(tap, "Comments need a presentation saved on the server.");
  label(highlight, "Highlights need a presentation saved on the server.");
  label(toggle, "Comments need a presentation saved on the server.");
  apply.reset();
}
function start() {
  const path = deckPath();
  if (!path) {
    report("ok", "Local preview. Comments need a server file.");
    return;
  }
  doc = { path, comments: [], applied: [], rev: null, rounds: 0, sent: new Set(), undo: [], redo: [] };
  tap.disabled = highlight.disabled = false;
  label(tap, "Tap a word to comment on it");
  label(highlight, "Highlight selected text");
  toggle.disabled = false;
  label(toggle, "Comments");
  syncComments();
  apply.show();
}
reset();
view.on("reset", reset);
view.on("hello", start);
if (view.count) start();
