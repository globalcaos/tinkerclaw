/**
 * FORK: the extension updates itself, the part that runs in the service worker. When to ask the relay
 * for a newer version, when it may be installed without a click, and the reload. The checks and the
 * writing are in update-core.js; the options page (update-panel.js) asks for the folder and shows
 * the state kept here in chrome.storage.local.
 */
import {
  addedPermissions,
  applyUpdate,
  checkFolder,
  checkSignature,
  downloadFiles,
  downloadManifest,
  isNewerVersion,
  openStore,
  parseUpdate,
  undoUpdate,
  UpdateError,
} from "./update-core.js";
import { UPDATE_PUBLIC_KEY } from "./update-key.js";

export const STATE_KEY = "tinkerUpdate";
const CHECK_ALARM = "tinkerclaw-update-check";
const RETRY_ALARM = "tinkerclaw-update-retry";
const CHECK_EVERY_MINUTES = 240;
const RETRY_MINUTES = 10;
// An update reloads the extension and drops every attached tab for a moment, so by itself it waits
// until the agent has left the shared tabs alone for a while (it thinks between two commands).
const DRIVEN_QUIET_MS = 5 * 60 * 1000;

export async function readUpdateState() {
  return (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] ?? {};
}

async function patchState(patch) {
  const next = { ...(await readUpdateState()), ...patch };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A DOMException has a `code` too, a number that means nothing to the page. */
const codeOf = (err, otherwise) => (err instanceof UpdateError ? err.code : otherwise);

/** Read a file of the running extension through its own address; see checkFolder(). */
export async function readInstalled(path) {
  // For a file that is not there Chrome does not answer 404: the fetch itself fails.
  const res = await fetch(chrome.runtime.getURL(path), { cache: "no-store" }).catch(() => null);
  return res?.ok ? await res.text() : "";
}

/** Is the agent using a shared tab? Every command of the relay runs through during(). */
export function watchDriving() {
  let running = 0;
  let lastAt = 0;
  return {
    isDriven: () => running > 0 || Date.now() - lastAt < DRIVEN_QUIET_MS,
    async during(method, command) {
      if (method === "Target.getTargetInfo") {
        // The relay asks every shared tab where it is when somebody lists the tabs. That uses none.
        return await command();
      }
      running++;
      try {
        return await command();
      } finally {
        running--;
        lastAt = Date.now();
      }
    },
  };
}

async function fetchFromRelay(relay, path) {
  let res;
  try {
    res = await fetch(`http://${relay.host}:${relay.port}/extension/update${path}`, {
      headers: relay.token ? { "x-openclaw-relay-token": relay.token } : {},
      cache: "no-store",
      credentials: "omit",
      // The configured host answers itself or not at all.
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new UpdateError("unreachable", String(err));
  }
  if (res.status === 401 || res.status === 403) {
    throw new UpdateError("unauthorized");
  }
  if (!res.ok) {
    throw new UpdateError(res.status === 404 ? "unsupported" : "unreachable", `HTTP ${res.status}`);
  }
  return res;
}

/**
 * Call once while the service worker script is being evaluated: the listeners must exist before the
 * first event.
 *
 * - resolveRelay(): {host, port, token} of the relay set in the options; it throws when there is none.
 * - isDriven(): is the agent using a shared tab right now.
 * - onWaiting(bool): something waits for a click in the options; background.js draws it on the icon.
 */
export function startUpdates({
  resolveRelay,
  isDriven,
  onWaiting,
  store = openStore(),
  publicKey = UPDATE_PUBLIC_KEY,
}) {
  const running = chrome.runtime.getManifest();

  // One job at a time: a check, an install and an undo all touch the same folder and state. None
  // starts once a reload was asked for: Chrome would end this worker in the middle of it.
  let queue = Promise.resolve();
  let reloading = false;
  const enqueue = (job) => {
    queue = queue
      .then(() => (reloading ? undefined : job()))
      .catch((err) => console.warn("[tinkerclaw-update]", err));
    return queue;
  };
  /** It closes the options page when that is open, so the next start brings the page back. */
  const reload = async (patch) => {
    const pages = await chrome.runtime.getContexts({ contextTypes: ["TAB"] });
    await patchState({ ...patch, reopen: pages.length > 0 });
    reloading = true;
    chrome.runtime.reload();
  };

  async function lookForUpdate() {
    let relay;
    try {
      relay = await resolveRelay();
    } catch (err) {
      throw new UpdateError("unauthorized", String(err));
    }
    const fetchFile = async (path) =>
      new Uint8Array(await (await fetchFromRelay(relay, `/files/${path}`)).arrayBuffer());
    let raw;
    const res = await fetchFromRelay(relay, "");
    try {
      raw = await res.json();
    } catch (err) {
      throw new UpdateError("bad-files", String(err));
    }
    const update = parseUpdate(raw);
    if (!isNewerVersion(update.version, running.version)) {
      return null;
    }
    await checkSignature(update, publicKey);
    const manifest = await downloadManifest(update, fetchFile, running);
    return { update, fetchFile, added: addedPermissions(running, manifest) };
  }

  /** The folder, when Chrome still lets us write to it. Only a page can ask again after a lapse. */
  async function writableFolder() {
    const dir = await store.get("folder");
    return dir && (await dir.queryPermission({ mode: "readwrite" })) === "granted" ? dir : null;
  }

  /**
   * `accepted`: the new permissions the user saw when they pressed the button; null = no click.
   * Returns whether it takes a click to go on.
   */
  async function install({ update, fetchFile, added }, accepted) {
    const dir = await writableFolder();
    if (!dir || !added.every((permission) => accepted?.includes(permission))) {
      return true;
    }
    const mustWait = () => accepted === null && isDriven();
    const wait = () => chrome.alarms.create(RETRY_ALARM, { delayInMinutes: RETRY_MINUTES });
    if (accepted === null && (await readUpdateState()).tried === update.version) {
      return true; // Once by itself. After a failure, or a reload that changed nothing, it takes a click.
    }
    if (mustWait()) {
      await wait();
      return false;
    }
    await patchState({ installing: true, installError: null });
    // Chrome stops a worker after 30 seconds without extension calls, and writing files is not one.
    const awake = setInterval(() => void chrome.runtime.getPlatformInfo(), 20_000);
    try {
      await checkFolder(dir, { name: running.name, readInstalled });
      const files = await downloadFiles(update, fetchFile);
      if (mustWait()) {
        await patchState({ installing: false });
        await wait();
        return false;
      }
      await patchState({ tried: update.version });
      await applyUpdate({ dir, store, files, version: update.version });
      if (mustWait()) {
        // The agent took a tab while the files were written. They are in place, so the retry writes
        // nothing and only reloads; without `tried` cleared it would wait for a click instead.
        await patchState({ installing: false, tried: null });
        await wait();
        return false;
      }
    } catch (err) {
      console.warn("[tinkerclaw-update] not installed:", err);
      await patchState({ installing: false, installError: codeOf(err, "write") });
      return true;
    } finally {
      clearInterval(awake);
    }
    console.log(`[tinkerclaw-update] ${running.version} -> ${update.version}, reloading`);
    await reload({
      installing: false,
      installed: { from: running.version, to: update.version, at: Date.now() },
    });
    return false;
  }

  /** Also kept for the next start of the worker, which happens far more often than a check. */
  async function showWaiting(waiting) {
    onWaiting(waiting);
    await patchState({ waiting });
  }

  async function check({ olderThanMs = 0, accepted = null } = {}) {
    const whole = await undoInterrupted();
    if (reloading) {
      return;
    }
    const { checkedAt = 0 } = await readUpdateState();
    if (Math.abs(Date.now() - checkedAt) < olderThanMs) {
      return;
    }
    let found;
    try {
      found = await lookForUpdate();
    } catch (err) {
      console.log("[tinkerclaw-update] no check:", err);
      await patchState({ checkedAt: Date.now(), checkError: codeOf(err, "unreachable") });
      return;
    }
    await patchState({
      checkedAt: Date.now(),
      checkError: null,
      available: found && { version: found.update.version, added: found.added },
    });
    const waiting = !whole || (found !== null && (await install(found, accepted)));
    if (!reloading) {
      await showWaiting(waiting);
    }
  }

  /**
   * Take the options page away for a second and bring it back. With that, Chrome forgets a folder that
   * was allowed only for this visit, and offers "Allow on every visit" the next time it asks. What the
   * page finds then is also the only way to know for how long the folder was allowed.
   *
   * - Not about:blank: it counts as a page of the extension, so nothing is forgotten.
   * - Do not look at the folder in here. The worker would keep the permission of the folder window
   *   alive, and for that one Chrome never offers every visit.
   */
  async function comeBack(tabId) {
    const elsewhere = `chrome://extensions/?id=${chrome.runtime.id}`;
    await chrome.tabs.update(tabId, { url: elsewhere });
    for (let i = 0; i < 50 && (await chrome.tabs.get(tabId)).url !== elsewhere; i++) {
      await sleep(100);
    }
    await sleep(1000);
    await chrome.tabs.update(tabId, { url: chrome.runtime.getURL("options.html") });
  }

  /**
   * An update Chrome was closed in the middle of: put the old files back, then start from them.
   * Returns whether the folder is whole. While it is not, nothing new may be written to it.
   */
  async function undoInterrupted() {
    const backup = await store.get("backup");
    if (!backup) {
      return true;
    }
    if (backup.to === running.version) {
      await store.delete("backup"); // manifest.json is written last, so everything before it is there.
      return true;
    }
    const dir = await writableFolder();
    try {
      if (!dir) {
        throw new UpdateError("interrupted", "no access to the folder");
      }
      await undoUpdate({ dir, store });
    } catch (err) {
      console.warn("[tinkerclaw-update] cannot undo yet:", err);
      await patchState({ installError: "interrupted" });
      await showWaiting(true);
      return false;
    }
    console.warn("[tinkerclaw-update] an interrupted update was undone, reloading");
    await reload({ installError: "undone", waiting: true });
    return false;
  }

  async function start() {
    // First of all, and before anything that a half-written folder could break.
    const whole = await undoInterrupted();
    if (reloading) {
      return;
    }
    const state = await readUpdateState();
    const patch = { installing: false, reopen: false };
    if (state.available && !isNewerVersion(state.available.version, running.version)) {
      patch.available = null;
      patch.installError = null;
      patch.waiting = false;
    }
    if (state.installed && isNewerVersion(state.installed.to, running.version)) {
      patch.installed = null;
      patch.installError = "not-reloaded";
      patch.waiting = true;
    }
    const next = await patchState(patch);
    onWaiting(Boolean(next.waiting) || !whole);
    if (state.reopen) {
      await chrome.runtime.openOptionsPage();
    }
    if (!(await chrome.alarms.get(CHECK_ALARM))) {
      await chrome.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_EVERY_MINUTES });
    }
  }

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === CHECK_ALARM || alarm.name === RETRY_ALARM) {
      void enqueue(() => check());
    }
  });
  // Chrome opened, or the extension was (re)loaded. The worker itself starts far more often than that.
  const checkAtStart = () => void enqueue(() => check({ olderThanMs: 60_000 }));
  chrome.runtime.onStartup.addListener(checkAtStart);
  chrome.runtime.onInstalled.addListener(checkAtStart);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message?.tinkerUpdate) {
      return false;
    }
    // Only the options page. A content script runs under the address of the page it is in.
    if (
      sender.id !== chrome.runtime.id ||
      !sender.url?.startsWith(chrome.runtime.getURL("options.html"))
    ) {
      sendResponse({ ok: false });
      return false;
    }
    const { accepted = null, comeBack: leave = false } = message.tinkerUpdate;
    const job = leave ? () => comeBack(sender.tab.id) : () => check({ accepted });
    void enqueue(job).then(() => sendResponse({ ok: true }));
    return true; // Keeps the worker awake until the job is done.
  });

  void enqueue(start);
}
