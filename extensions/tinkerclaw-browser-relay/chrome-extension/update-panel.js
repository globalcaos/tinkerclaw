/**
 * FORK: the "Updates" card of the options page. It asks for the folder once, shows what updates.js
 * found and has one button. The worker does the work; only a page can show Chrome's folder picker and
 * its permission question.
 */
import { pageText } from "./messages.js";
import { checkFolder, openStore } from "./update-core.js";
import { readInstalled, readUpdateState, STATE_KEY } from "./updates.js";

const JUST_INSTALLED_MS = 10 * 60 * 1000;

/**
 * The one sentence and the one button for a situation.
 * folder: "none", "prompt" (Chrome has to ask again) or "granted". pageError: what went wrong in this
 * page just now, "denied" or an UpdateError code.
 */
export function describeUpdate({ text, state, folder, checking, pageError, now = Date.now() }) {
  const say = (tone, message, action, label) => ({
    tone,
    message,
    button: action ? { action, label } : null,
  });
  const { available, installError, installed, checkError } = state;
  const next = (label = available ? text.update : text.allow) =>
    folder === "none" ? ["choose", text.choose] : ["install", label];

  if (state.installing) {
    return say("info", text.installing);
  }
  if (installError === "interrupted") {
    return say("err", text.error.interrupted, ...next(text.update));
  }
  if (pageError) {
    const message = pageError === "denied" ? text.denied : text.error[pageError];
    const pickAgain = pageError === "wrong-folder";
    return say("err", message, ...(pickAgain ? ["choose", text.choose] : next()));
  }
  if (available && installError) {
    const pickAgain = installError === "wrong-folder";
    return say(
      "err",
      text.error[installError] ?? text.error.write,
      ...(pickAgain ? ["choose", text.choose] : next()),
    );
  }
  if (available) {
    if (folder === "none") {
      return say("info", text.noFolderNew(available.version), ...next());
    }
    if (available.added.length > 0) {
      const list = available.added.join(", ");
      return say("info", text.readyPermissions(available.version, list), ...next());
    }
    const message = folder === "granted" ? text.readyAlone : text.ready;
    return say("info", message(available.version), ...next());
  }
  if (folder === "none") {
    return say("info", text.noFolder, ...next());
  }
  if (checking) {
    return say("info", text.checking);
  }
  if (checkError) {
    return say("info", text.error[checkError] ?? text.error.unreachable);
  }
  if (folder === "prompt") {
    return say("info", text.lapsed, ...next());
  }
  if (installed && now - installed.at < JUST_INSTALLED_MS) {
    return say("ok", text.installed(installed.to));
  }
  return say("ok", text.upToDate);
}

export function mountUpdatePanel({ store = openStore() } = {}) {
  const text = pageText();
  const running = chrome.runtime.getManifest();
  const el = (id) => document.getElementById(id);
  const button = el("update-btn");
  const access = { mode: "readwrite" };
  let checking = false;
  let pageError = null;
  let shownPermissions = [];

  el("update-title").textContent = text.title;
  el("update-version").textContent = text.version(running.version);
  el("update-which").textContent = text.which;
  el("update-which-hint").textContent = text.whichHint;

  async function render() {
    const dir = await store.get("folder");
    const folder = !dir
      ? "none"
      : (await dir.queryPermission(access)) === "granted"
        ? "granted"
        : "prompt";
    const state = await readUpdateState();
    const view = describeUpdate({ text, state, folder, checking, pageError });
    shownPermissions = state.available?.added ?? [];
    el("update-status").className = `status ${view.tone}`;
    el("update-status").textContent = view.message;
    button.hidden = !view.button;
    button.textContent = view.button?.label ?? "";
    button.dataset.action = view.button?.action ?? "";
    el("update-folder-help").hidden = view.button?.action !== "choose";
  }

  /** The worker looks for a newer version and installs it if it may. */
  async function askWorker(request) {
    checking = true;
    await render();
    try {
      await chrome.runtime.sendMessage({ tinkerUpdate: request });
    } finally {
      checking = false;
      await render();
    }
  }

  async function chooseFolder() {
    const dir = await window.showDirectoryPicker({ id: "tinkerclaw-relay", ...access });
    await checkFolder(dir, { name: running.name, readInstalled });
    await store.set("folder", dir);
    await comeBack();
  }

  /** The worker takes this page away and brings it back: see comeBack() in updates.js. */
  const comeBack = () => chrome.runtime.sendMessage({ tinkerUpdate: { comeBack: true } });

  async function install() {
    const accepted = shownPermissions; // As they were on the screen at the click.
    // First thing after the click: Chrome only asks while the click is fresh.
    const dir = await store.get("folder");
    const before = await dir.queryPermission(access);
    if ((await dir.requestPermission(access)) !== "granted") {
      pageError = "denied";
      return;
    }
    await askWorker({ accepted });
    if (before !== "granted") {
      await comeBack();
    }
  }

  button.addEventListener("click", async () => {
    pageError = null;
    button.disabled = true;
    try {
      await (button.dataset.action === "choose" ? chooseFolder() : install());
    } catch (err) {
      // AbortError: the folder window was closed without choosing.
      if (err?.name !== "AbortError") {
        console.warn("[tinkerclaw-update]", err);
        pageError = err?.code in text.error ? err.code : "denied";
      }
    }
    button.disabled = false;
    await render();
  });

  el("update-which").addEventListener("click", () => {
    void chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && STATE_KEY in changes) {
      void render();
    }
  });

  return askWorker({});
}
