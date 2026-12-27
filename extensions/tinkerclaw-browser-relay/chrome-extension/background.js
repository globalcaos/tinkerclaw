/**
 * FORK: Tinkerclaw Browser Relay — Chrome Extension background service worker.
 *
 * Adapted from upstream assets/chrome-extension/background.js with these changes:
 * - Tab group management: shared tabs grouped in "Tinker Shared" (orange color)
 * - Persistent tab sharing across service worker restarts (chrome.storage.local)
 * - Badge showing count of shared tabs (sandstone #c19a6b background)
 * - No new window/tab creation — only attaches to user-selected tabs
 * - Token-based auth to gateway relay on port 18792
 *
 * Protocol: connects to extension-relay.ts via WebSocket at ws://<host>:<port>/extension.
 * Host and port are configurable on the options page (default 127.0.0.1:18792) so the relay
 * can live on another machine, reached over the LAN or an SSH tunnel.
 * Relay sends forwardCDPCommand requests; extension forwards them via chrome.debugger API.
 * Extension sends forwardCDPEvent messages for debugger events back to relay.
 */
import { pageText } from "./messages.js";
import { guardSites } from "./site-guard.js";
import { startUpdates, watchDriving } from "./updates.js";

const DEFAULT_PORT = 18792;
const DEFAULT_HOST = "127.0.0.1";

const TAB_GROUP_NAME = "Tinker Shared";
// FORK 2026-06-04 (Browser Relay upgrade): make the shared/focused tab STAND OUT.
// Was "grey" (chosen as a muted earth tone); orange is a Chrome-allowed tabGroups
// color (grey/blue/red/yellow/green/pink/purple/cyan/orange) that is far more
// eye-catching so the user can spot the Jarvis-shared tab at a glance.
const TAB_GROUP_COLOR = "orange";

const BADGE = {
  on: { text: "ON", color: "#c19a6b" },
  off: { text: "", color: "#000000" },
  connecting: { text: "\u2026", color: "#F59E0B" },
  error: { text: "!", color: "#B91C1C" },
};

/** @type {WebSocket|null} */
let relayWs = null;

// FORK 2026-10-21 — extension log lines reach the gateway journal, closing the logging gap.
// Service-worker console output stays inside Chromium, so every log/warn/error is also kept
// in a ring buffer (persisted, so a worker recycle or a relay outage loses nothing) and sent to the
// relay as {method:"extLog"} whenever the socket is open. The gateway logs them as [relay-ext].
const EXT_LOG_MAX = 300;
let extLogBuf = [];
let extLogLoaded = false;
chrome.storage.local.get("tinkerExtLog").then(({ tinkerExtLog }) => {
  if (Array.isArray(tinkerExtLog)) extLogBuf = tinkerExtLog.concat(extLogBuf).slice(-EXT_LOG_MAX);
  extLogLoaded = true;
  flushExtLog();
});
for (const level of ["log", "warn", "error"]) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    orig(...args);
    const msg = args
      .map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ")
      .slice(0, 500);
    extLogBuf.push({ ts: Date.now(), level, msg });
    if (extLogBuf.length > EXT_LOG_MAX) extLogBuf.splice(0, extLogBuf.length - EXT_LOG_MAX);
    flushExtLog();
  };
}
function flushExtLog() {
  const ws = relayWs;
  if (!ws || ws.readyState !== WebSocket.OPEN || !extLogLoaded) {
    void chrome.storage.local.set({ tinkerExtLog: extLogBuf });
    return;
  }
  if (extLogBuf.length === 0) return;
  const lines = extLogBuf;
  extLogBuf = [];
  try {
    ws.send(JSON.stringify({ method: "extLog", params: { lines } }));
  } catch {
    extLogBuf = lines.concat(extLogBuf).slice(-EXT_LOG_MAX);
  }
  void chrome.storage.local.set({ tinkerExtLog: extLogBuf });
}
/** @type {Promise<void>|null} */
let relayConnectPromise = null;

let nextSession = 1;

/**
 * `home` is the first page of the share, kept while the debugger is off for a moment.
 * @type {Map<number, {state:'connecting'|'connected', sessionId?:string, targetId?:string, attachOrder?:number, home?:string}>}
 */
const tabs = new Map();
/** @type {Map<string, number>} */
const tabBySession = new Map();
/** @type {Map<string, number>} */
const childSessionToTab = new Map();

/** @type {Map<number, {resolve:(v:any)=>void, reject:(e:Error)=>void}>} */
const pending = new Map();

// FORK 2026-06-20: per-tab re-attach backoff timers. When chrome.debugger
// detaches for a TRANSIENT reason (MV3 service-worker recycle, a second CDP
// client bumping the debugger while Jarvis drives the tab, DevTools opened),
// we keep the share alive and auto-re-attach instead of silently unsharing.
/** @type {Map<number, {timer:any}>} */
const reattachTimers = new Map();

// ---------------------------------------------------------------------------
// Relay port + auth token
// ---------------------------------------------------------------------------

function isLoopbackHostName(host) {
  const h = String(host || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1" || /^127\./.test(h);
}

// The host as it goes into a URL, where an IPv6 address needs brackets. The options page writes them,
// but a host saved by an older version may lack them.
function relayHostOf(stored) {
  const host = String(stored.relayHost || "").trim() || DEFAULT_HOST;
  return host.split(":").length > 2 && !host.startsWith("[") ? `[${host}]` : host;
}

function relayPortOf(stored) {
  const n = Number.parseInt(String(stored.relayPort || ""), 10);
  if (!Number.isFinite(n) || n <= 0 || n > 65535) {
    return DEFAULT_PORT;
  }
  return n;
}

async function getRelayHost() {
  return relayHostOf(await chrome.storage.local.get(["relayHost"]));
}

async function getRelayBrowserId() {
  const stored = await chrome.storage.local.get(["relayBrowserId"]);
  const existing = String(stored.relayBrowserId || "").trim();
  if (existing) {
    return existing;
  }
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ relayBrowserId: id });
  return id;
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

function setBadge(tabId, kind) {
  const cfg = BADGE[kind];
  // FORK 2026-04-29 (Bible §5.81): each chrome.action.set* call rejects with
  // "No tab with id: <n>" when invoked against a tab that was closed mid-flight.
  // setBadge is called from many paths (attach error path, detachTab, etc.)
  // and the previous code only caught one of three promises — leaving two
  // unhandled rejections per stale call. Catch all three.
  void chrome.action.setBadgeText({ tabId, text: cfg.text }).catch(() => {});
  void chrome.action.setBadgeBackgroundColor({ tabId, color: cfg.color }).catch(() => {});
  void chrome.action.setBadgeTextColor({ tabId, color: "#FFFFFF" }).catch(() => {});
}

// A newer version of this extension waits for the user (updates.js): an arrow on the icon, and the
// tooltip says where to go. Tabs that are shared keep their own "ON" badge and tooltip.
let updateWaiting = false;

function showUpdateWaiting(waiting) {
  updateWaiting = waiting;
  updateGlobalBadge();
  void chrome.action.setTitle({
    title: waiting ? pageText().iconTitle : chrome.runtime.getManifest().action.default_title,
  });
}

function updateGlobalBadge() {
  const count = tabs.size;
  chrome.action.setBadgeText({ text: (updateWaiting ? "\u2191" : "") + (count > 0 ? count : "") });
  chrome.action.setBadgeBackgroundColor({ color: updateWaiting ? "#2563EB" : "#c19a6b" });
  void chrome.action.setBadgeTextColor({ color: "#FFFFFF" }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Tab group management
// ---------------------------------------------------------------------------

async function ensureTabGroup() {
  try {
    const groups = await chrome.tabGroups.query({ title: TAB_GROUP_NAME });
    if (groups.length > 0) {
      return groups[0].id;
    }
  } catch {
    // tabGroups API may not be available in all contexts
  }
  return null;
}

async function addTabToGroup(tabId) {
  try {
    let groupId = await ensureTabGroup();
    if (groupId) {
      await chrome.tabs.group({ tabIds: [tabId], groupId });
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, {
        title: TAB_GROUP_NAME,
        color: TAB_GROUP_COLOR,
      });
    }
    return groupId;
  } catch (err) {
    console.warn("Failed to add tab to group:", err);
    return null;
  }
}

async function removeTabFromGroup(tabId) {
  try {
    await chrome.tabs.ungroup(tabId);
  } catch {
    // Tab may already be ungrouped or closed
  }
}

// ---------------------------------------------------------------------------
// Persistence — shared tab IDs survive service worker restarts
// ---------------------------------------------------------------------------

// Tab ids are reused from one browser session to the next, so the saved ids live in
// chrome.storage.session (kept across worker restarts, wiped when the browser closes). A list left
// in storage.local by an older version could point at unrelated tabs now: it is dropped.
//
// The "Tinker Shared" group is how shares come back after the browser restarts (session restore
// brings the group back). It is read only in the first minute of a browser session: later, a tab in
// the group may be one the user dragged there, or one Chrome put there because it was opened from a
// link in a shared tab, and neither was shared with a click.
const GROUP_RESTORE_WINDOW_MS = 60_000;

async function saveSharedTabs() {
  const tabIds = Array.from(tabs.keys());
  await chrome.storage.session.set({ tinkerSharedTabs: tabIds });
}

async function groupRestoreAllowed() {
  const { tinkerGroupRestoreUntil } = await chrome.storage.session.get("tinkerGroupRestoreUntil");
  if (typeof tinkerGroupRestoreUntil === "number") {
    return Date.now() < tinkerGroupRestoreUntil;
  }
  await chrome.storage.session.set({
    tinkerGroupRestoreUntil: Date.now() + GROUP_RESTORE_WINDOW_MS,
  });
  return true;
}

async function restoreSharedTabs() {
  await chrome.storage.local.remove("tinkerSharedTabs");
  // Strategy 1: Try restoring by saved tab IDs (same browser session)
  const { tinkerSharedTabs } = await chrome.storage.session.get("tinkerSharedTabs");
  if (tinkerSharedTabs && Array.isArray(tinkerSharedTabs)) {
    for (const tabId of tinkerSharedTabs) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab && !tabs.has(tabId)) {
          await attachTab(tabId, { skipAttachedEvent: true });
          await addTabToGroup(tabId);
        }
      } catch {
        // Tab no longer exists — skip
      }
    }
  }

  // Strategy 2: Find tabs in existing "Tinker Shared" group (survives browser restart)
  if (await groupRestoreAllowed()) {
    try {
      const groups = await chrome.tabGroups.query({ title: TAB_GROUP_NAME });
      for (const group of groups) {
        const groupTabs = await chrome.tabs.query({ groupId: group.id });
        for (const tab of groupTabs) {
          if (tab.id && !tabs.has(tab.id)) {
            try {
              await attachTab(tab.id, { skipAttachedEvent: true });
            } catch {
              // Tab may not be attachable (chrome:// pages, etc.)
            }
          }
        }
      }
    } catch {
      // tabGroups API might not be available
    }
  }

  await saveSharedTabs(); // Clean up stale IDs
  updateGlobalBadge();
}

// ---------------------------------------------------------------------------
// WebSocket relay connection
// ---------------------------------------------------------------------------

/** Host, port and token of the relay set in the options. */
async function resolveRelay() {
  // One read for all three: a relay saved between two reads would pair one relay's host with the
  // other relay's token, and the token would go to the wrong host.
  const stored = await chrome.storage.local.get(["relayHost", "relayPort", "relayToken"]);
  const host = relayHostOf(stored);
  // The configured port only, even when nothing answers there: trying the ports next to it would send
  // the token to whatever program answers.
  const port = relayPortOf(stored);
  // The relay waives the token only for a chrome-extension:// origin arriving over loopback.
  const token = String(stored.relayToken || "");
  if (!token && !isLoopbackHostName(host)) {
    throw new Error(
      `Relay host ${host} is not loopback, so the relay requires a token. ` +
        "Open the extension options and paste the gateway token.",
    );
  }
  return { host, port, token };
}

async function ensureRelayConnection() {
  if (relayWs && relayWs.readyState === WebSocket.OPEN) {
    return;
  }
  if (relayConnectPromise) {
    return await relayConnectPromise;
  }

  relayConnectPromise = (async () => {
    const { host, port, token } = await resolveRelay();
    const httpBase = `http://${host}:${port}`;
    // The relay accepts several browsers at once; browserId lets it recognise this one when
    // the service worker reconnects, so the shared tabs keep their ids.
    const query = new URLSearchParams({ browserId: await getRelayBrowserId() });
    if (token) {
      query.set("token", token);
    }
    const wsUrl = `ws://${host}:${port}/extension?${query.toString()}`;

    // Fast preflight: is the relay server up?
    try {
      await fetch(`${httpBase}/`, {
        method: "HEAD",
        signal: AbortSignal.timeout(2000),
      });
    } catch (err) {
      throw new Error(`Relay server not reachable at ${httpBase} (${String(err)})`, { cause: err });
    }

    const ws = new WebSocket(wsUrl);
    relayWs = ws;

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WebSocket connect timeout")), 5000);
      ws.addEventListener("open", () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(t);
        reject(new Error("WebSocket connect failed"));
      });
      ws.addEventListener("close", (ev) => {
        clearTimeout(t);
        reject(new Error(`WebSocket closed (${ev.code} ${ev.reason || "no reason"})`));
      });
    }).catch((err) => {
      // A socket that opens after we gave up would have no message handler and would make the
      // next ensureRelayConnection() believe the relay is connected.
      if (relayWs === ws) {
        relayWs = null;
      }
      try {
        ws.close();
      } catch {
        // already closed
      }
      throw err;
    });

    ws.addEventListener("message", (event) => void onRelayMessage(String(event.data || "")));
    ws.addEventListener("close", (ev) => {
      console.warn(
        `[tinkerclaw-relay] relay socket closed code=${ev.code} reason=${ev.reason || "none"}`,
      );
      onRelayClosed("closed");
    });
    flushExtLog();
    ws.addEventListener("error", () => onRelayClosed("error"));

    // FORK 2026-04-30 (Bible §5.81f): on reconnect, re-announce every shared
    // tab to the new relay server. The gateway-side relay's connectedTargets
    // Map is per-process and gets wiped on every gateway restart. Without
    // re-announcement, the relay sees connected:true,count:1 but has no
    // targets to forward to — so the user thinks the share is broken when
    // really only the announce step is missing.
    for (const [tabId, tab] of tabs.entries()) {
      if (tab.state !== "connected" || !tab.sessionId || !tab.targetId) {
        continue;
      }
      try {
        // Re-fetch the targetInfo since the tab's URL/title may have changed.
        const info = /** @type {any} */ (
          await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo").catch(() => null)
        );
        const targetInfo = info?.targetInfo ?? {
          targetId: tab.targetId,
          type: "page",
          title: "",
          url: "",
        };
        sendToRelay({
          method: "forwardCDPEvent",
          params: {
            method: "Target.attachedToTarget",
            params: {
              sessionId: tab.sessionId,
              targetInfo: { ...targetInfo, attached: true },
              waitingForDebugger: false,
            },
          },
        });
      } catch (err) {
        console.warn(
          "[tinkerclaw-relay] re-announce failed for tab",
          tabId,
          ":",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  })();

  try {
    await relayConnectPromise;
  } finally {
    relayConnectPromise = null;
  }
}

let reconnectTimer = null;
let reconnectBackoffMs = 1000;

function onRelayClosed(reason) {
  relayWs = null;
  for (const [id, p] of pending.entries()) {
    pending.delete(id);
    p.reject(new Error(`Relay disconnected (${reason})`));
  }

  // Don't clear tabs — keep them attached for reconnect
  for (const tabId of tabs.keys()) {
    setBadge(tabId, "connecting");
  }
  updateGlobalBadge();

  // FORK 2026-04-30 (Bible §5.81f): aggressive auto-reconnect with exponential
  // backoff (1s → 2s → 4s → 8s → 15s cap). Without this, gateway restarts
  // require a manual click to re-share — defeating the "should stay shared
  // forever" requirement. We retry indefinitely while tabs.size > 0; the user
  // can stop it by explicitly unsharing each tab via the extension popup.
  if (tabs.size > 0 && !reconnectTimer) {
    console.log(
      `[tinkerclaw-relay] disconnected (${reason}), reconnecting in ${reconnectBackoffMs}ms...`,
    );
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      try {
        await ensureRelayConnection();
        console.log(`[tinkerclaw-relay] reconnected with ${tabs.size} tabs still attached`);
        reconnectBackoffMs = 1000; // reset backoff on success
      } catch (err) {
        console.warn(
          `[tinkerclaw-relay] reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        // Backoff: 1s → 2s → 4s → 8s → 15s cap
        reconnectBackoffMs = Math.min(reconnectBackoffMs * 2, 15000);
        onRelayClosed("reconnect_failed");
      }
    }, reconnectBackoffMs);
  }
}

function sendToRelay(payload) {
  const ws = relayWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("Relay not connected");
  }
  ws.send(JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// Relay message handling
// ---------------------------------------------------------------------------

async function onRelayMessage(text) {
  /** @type {any} */
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }

  // Ping/pong keepalive
  if (msg && msg.method === "ping") {
    try {
      sendToRelay({ method: "pong" });
    } catch {
      // ignore
    }
    return;
  }

  // Response to our request
  if (msg && typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
    const p = pending.get(msg.id);
    if (!p) {
      return;
    }
    pending.delete(msg.id);
    if (msg.error) {
      p.reject(new Error(String(msg.error)));
    } else {
      p.resolve(msg.result);
    }
    return;
  }

  // CDP command from relay to forward via chrome.debugger
  if (msg && typeof msg.id === "number" && msg.method === "forwardCDPCommand") {
    try {
      const result = await driving.during(msg.params?.method, () => handleForwardCdpCommand(msg));
      sendToRelay({ id: msg.id, result });
    } catch (err) {
      sendToRelay({ id: msg.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

const driving = watchDriving();

// ---------------------------------------------------------------------------
// Tab/session lookups
// ---------------------------------------------------------------------------

function getTabBySessionId(sessionId) {
  const direct = tabBySession.get(sessionId);
  if (direct) {
    return { tabId: direct, kind: "main" };
  }
  const child = childSessionToTab.get(sessionId);
  if (child) {
    return { tabId: child, kind: "child" };
  }
  return null;
}

function getTabByTargetId(targetId) {
  for (const [tabId, tab] of tabs.entries()) {
    if (tab.targetId === targetId) {
      return tabId;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Attach / detach tabs
// ---------------------------------------------------------------------------

/** Tabs an attachTab() is working on right now. @type {Set<number>} */
const attaching = new Set();

async function attachTab(tabId, opts = {}) {
  // FORK 2026-04-29 (Bible §5.81): tab may have been closed between caller's
  // tab-pick and this attach. Translate the stale-tab race into a clean
  // throw instead of an uncaught promise rejection.
  const exists = await chrome.tabs.get(tabId).catch(() => null);
  if (!exists) {
    throw new Error(`Tab ${tabId} no longer exists (closed before attach)`);
  }
  // Two restores can run at once. The second one must not take the debugger from the first.
  if (attaching.has(tabId) || tabs.get(tabId)?.state === "connected") {
    throw new Error(`Tab ${tabId} is already attached`);
  }
  attaching.add(tabId);
  try {
    return await attachDebugger(tabId, opts);
  } finally {
    attaching.delete(tabId);
  }
}

async function attachDebugger(tabId, opts) {
  const debuggee = { tabId };
  // A worker that Chrome restarted has forgotten its shares, but the debugger is still on their tabs,
  // and Chrome refuses to attach a second one.
  await chrome.debugger.detach(debuggee).catch(() => {});
  await chrome.debugger.attach(debuggee, "1.3");
  let targetInfo;
  let targetId;
  try {
    await guard.start(tabId, tabs.get(tabId)?.home);
    const info = /** @type {any} */ (
      await chrome.debugger.sendCommand(debuggee, "Target.getTargetInfo")
    );
    targetInfo = info?.targetInfo;
    targetId = String(targetInfo?.targetId || "").trim();
    if (!targetId) {
      throw new Error("Target.getTargetInfo returned no targetId");
    }
  } catch (err) {
    // Do not leave the debugger on a tab the extension no longer tracks.
    guard.stop(tabId);
    await chrome.debugger.detach(debuggee).catch(() => {});
    throw err;
  }

  const sessionId = `tc-tab-${nextSession++}`;
  const attachOrder = nextSession;

  tabs.set(tabId, { state: "connected", sessionId, targetId, attachOrder });
  tabBySession.set(sessionId, tabId);
  void chrome.action
    .setTitle({
      tabId,
      title: "Tinkerclaw Browser Relay: shared (click to unshare)",
    })
    .catch(() => {});

  if (!opts.skipAttachedEvent) {
    sendToRelay({
      method: "forwardCDPEvent",
      params: {
        method: "Target.attachedToTarget",
        params: {
          sessionId,
          targetInfo: { ...targetInfo, attached: true },
          waitingForDebugger: false,
        },
      },
    });
  }

  setBadge(tabId, "on");
  return { sessionId, targetId };
}

/** Tells the relay that the session under which it knows a tab is over. */
function tellDetached(tab, reason) {
  if (!tab?.sessionId) {
    return;
  }
  try {
    sendToRelay({
      method: "forwardCDPEvent",
      params: {
        method: "Target.detachedFromTarget",
        params: { sessionId: tab.sessionId, targetId: tab.targetId, reason },
      },
    });
  } catch {
    // ignore
  }
}

async function detachTab(tabId, reason) {
  // FORK 2026-06-20: cancel any pending auto-re-attach for this tab — an
  // intentional unshare/close must win over a transient-detach retry.
  const pendingReattach = reattachTimers.get(tabId);
  if (pendingReattach) {
    clearTimeout(pendingReattach.timer);
    reattachTimers.delete(tabId);
  }
  const tab = tabs.get(tabId);
  tellDetached(tab, reason);
  if (tab?.sessionId) {
    tabBySession.delete(tab.sessionId);
  }
  tabs.delete(tabId);
  guard.stop(tabId);

  for (const [childSessionId, parentTabId] of childSessionToTab.entries()) {
    if (parentTabId === tabId) {
      childSessionToTab.delete(childSessionId);
    }
  }

  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // ignore
  }

  setBadge(tabId, "off");
  void chrome.action
    .setTitle({
      tabId,
      title: "Tinkerclaw Browser Relay (click to share)",
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// CDP command handler — relay asks us to forward to chrome.debugger
// ---------------------------------------------------------------------------

// FORK 2026-05-24 — helpers for the Page.navigate cross-site guard above.
// Kept dependency-free (no public-suffix-list lookup) — the suffix-match
// heuristic covers the marketplace use cases (wallapop.com, es.wallapop.com,
// www.wallapop.com all match each other; milanuncios.com does NOT match any
// of those). Fails on weird ccTLDs like algo.com.es where "com.es" would
// look like a sibling; not a concern for the current cron targets.

function safeHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "(invalid-url)";
  }
}

function isBlankOrPrivilegedUrl(url) {
  if (!url) return true;
  if (url === "about:blank") return true;
  if (url.startsWith("chrome://")) return true;
  if (url.startsWith("chrome-extension://")) return true;
  if (url.startsWith("edge://")) return true;
  if (url.startsWith("about:newtab")) return true;
  return false;
}

// "www." goes only when a domain with a dot remains: www.com is a site of its own, not all of .com.
function siteHost(url) {
  return new URL(url).hostname.toLowerCase().replace(/^www\.(?=[^.]+\.[^.])/, "");
}

// A parent is a domain with a dot inside it. "com", or "com." with its closing dot, is the parent of
// every .com site, so sharing it makes nothing the same site.
function isSubdomainOf(host, parent) {
  return /\.[^.]/.test(parent) && host.endsWith("." + parent);
}

function isSameSiteUrl(currentUrl, targetUrl) {
  let curHost, tarHost;
  try {
    curHost = siteHost(currentUrl);
    tarHost = siteHost(targetUrl);
  } catch {
    return false;
  }
  if (!curHost || !tarHost) return false;
  if (curHost === tarHost) return true;
  // Subdomain navigation (e.g. wallapop.com → es.wallapop.com) is allowed.
  // Both directions of suffix match cover any combination of bare-host and
  // subdomain pairs without needing a public suffix list.
  return isSubdomainOf(curHost, tarHost) || isSubdomainOf(tarHost, curHost);
}

/** The error for a move that leaves the site of the page, or null when it may go on. */
function crossSiteError(currentUrl, targetUrl) {
  // Allow when the tab has no real URL yet (about:blank, chrome://newtab/,
  // etc.) — the user may share a blank tab expecting the first nav to
  // establish context. After that, the static-content URL pins the site.
  if (isBlankOrPrivilegedUrl(currentUrl) || isSameSiteUrl(currentUrl, targetUrl)) {
    return null;
  }
  const curHost = safeHostname(currentUrl);
  const tarHost = safeHostname(targetUrl);
  return new Error(
    `Tinkerclaw: cross-site navigation is disabled on shared tabs ` +
      `(current=${curHost}, requested=${tarHost}). Click a link within the page ` +
      `or have the user share a different tab.`,
  );
}

/**
 * Tabs on the way out of a warning page: where each one goes, and what to call once the debugger is off.
 * @type {Map<number, { url: string, isOff: () => void }>}
 */
const leavingWarning = new Map();

/**
 * Goes on with a page load in a tab that shows a warning of Chrome. The debugger may do nothing in such
 * a tab, not even leave it, so a load it holds is stuck. But Chrome takes the debugger off by itself
 * when a tab goes to one of Chrome's own pages. Right then the tab is sent on. That page may show for a
 * moment, and it stays in the history of the tab. An empty page would not do: opened from here it counts
 * as a page of this extension, with all its rights, and the relay could run scripts in it.
 */
async function leaveWarning(tabId, url) {
  const before = leavingWarning.get(tabId);
  if (before) {
    before.url = url; // the last address counts
    return;
  }
  const leaving = { url, isOff: () => {} };
  const isOff = new Promise((resolve) => {
    leaving.isOff = resolve;
  });
  leavingWarning.set(tabId, leaving);
  try {
    await chrome.tabs.update(tabId, { url: "chrome://version/" });
    // Should it stay on, that page is there by then, which ends the warning as well.
    await Promise.race([isOff, new Promise((r) => setTimeout(r, 1000))]);
  } catch {
    return; // the tab is closed
  } finally {
    leavingWarning.delete(tabId); // a load that is stuck after this starts all over
  }
  await chrome.tabs.update(tabId, { url: leaving.url }).catch(() => {});
}

const guard = guardSites({
  send: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
  crossSiteError,
  onWarning: (tabId, url) => void leaveWarning(tabId, url),
  onEscape: (tabId) =>
    void (async () => {
      console.warn(
        `[tinkerclaw-relay] tab ${tabId} got to another site: it is not shared any more`,
      );
      await removeTabFromGroup(tabId);
      await detachTab(tabId, "left_site");
      await saveSharedTabs();
      updateGlobalBadge();
    })(),
});

async function handleForwardCdpCommand(msg) {
  const method = String(msg?.params?.method || "").trim();
  const params = msg?.params?.params || undefined;
  const sessionId = typeof msg?.params?.sessionId === "string" ? msg.params.sessionId : undefined;

  // Map command to tab
  const bySession = sessionId ? getTabBySessionId(sessionId) : null;
  const targetId = typeof params?.targetId === "string" ? params.targetId : undefined;
  const tabId =
    bySession?.tabId ||
    (targetId ? getTabByTargetId(targetId) : null) ||
    (() => {
      // No sessionId: pick the first connected tab
      for (const [id, tab] of tabs.entries()) {
        if (tab.state === "connected") {
          return id;
        }
      }
      return null;
    })();

  if (!tabId) {
    throw new Error(`No attached tab for method ${method}`);
  }

  /** @type {chrome.debugger.DebuggerSession} */
  const debuggee = { tabId };

  // Runtime.enable: disable first to avoid stale contexts
  if (method === "Runtime.enable") {
    const send = (name, more) =>
      guard.command(tabId, name, more, () => chrome.debugger.sendCommand(debuggee, name, more));
    try {
      await send("Runtime.disable");
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      // ignore
    }
    return await send("Runtime.enable", params);
  }

  // FORK: Block new tab/window creation — only user-shared tabs are accessible
  if (method === "Target.createTarget") {
    throw new Error("Tinkerclaw: creating new tabs is disabled. Share an existing tab instead.");
  }

  // FORK 2026-05-24 — bug "Overnight cron uses browser to explore milanuncios
  // and wallapop" (task-mpie1ypb-1e8i6, part 2): block cross-site Page.navigate
  // on shared tabs. Jarvis must follow LINKS within the current shared site,
  // not switch sites via direct URL load (which loses the user's logged-in
  // context and is, more fundamentally, a violation of the shared-tab
  // contract — "this is my wallapop tab", not "any tab Jarvis decides to
  // visit"). Origin is checked at request time from the tab's CURRENT url
  // (chrome.tabs.get), not pinned on attach — the user remains free to
  // navigate their own tab; only CDP-initiated cross-site jumps are blocked.
  if (method === "Page.navigate") {
    const targetUrl = typeof params?.url === "string" ? params.url : "";
    if (!targetUrl) {
      throw new Error("Tinkerclaw: Page.navigate requires a url parameter.");
    }
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    // A script can empty the tab first. Then the page before that one counts.
    const currentUrl = isBlankOrPrivilegedUrl(tab?.url) ? guard.lastPage(tabId) : tab.url;
    const refusal = crossSiteError(currentUrl, targetUrl);
    if (refusal) {
      throw refusal;
    }
  }

  // Target.closeTarget — only close tabs we have attached
  if (method === "Target.closeTarget") {
    const target = typeof params?.targetId === "string" ? params.targetId : "";
    const toClose = target ? getTabByTargetId(target) : tabId;
    if (!toClose) {
      return { success: false };
    }
    if (!tabs.has(toClose)) {
      throw new Error("Tinkerclaw: cannot close a tab that is not shared.");
    }
    try {
      await removeTabFromGroup(toClose);
      await detachTab(toClose, "closed");
      await saveSharedTabs();
      updateGlobalBadge();
      await chrome.tabs.remove(toClose);
    } catch {
      return { success: false };
    }
    return { success: true };
  }

  // Target.activateTarget — focus the shared tab
  if (method === "Target.activateTarget") {
    const target = typeof params?.targetId === "string" ? params.targetId : "";
    const toActivate = target ? getTabByTargetId(target) : tabId;
    if (!toActivate) {
      return {};
    }
    const tab = await chrome.tabs.get(toActivate).catch(() => null);
    if (!tab) {
      return {};
    }
    if (tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    await chrome.tabs.update(toActivate, { active: true }).catch(() => {});
    return {};
  }

  // Default: forward to chrome.debugger
  const tabState = tabs.get(tabId);
  const mainSessionId = tabState?.sessionId;
  const debuggerSession =
    sessionId && mainSessionId && sessionId !== mainSessionId
      ? { ...debuggee, sessionId }
      : debuggee;

  const forward = () => chrome.debugger.sendCommand(debuggerSession, method, params);
  return debuggerSession === debuggee
    ? await guard.command(tabId, method, params, forward)
    : await forward();
}

// ---------------------------------------------------------------------------
// Debugger event listeners
// ---------------------------------------------------------------------------

// FORK 2026-04-30 (Bible §5.81f): events worth forwarding from chrome.debugger.
// Without this filter, Playwright sees Target.attachedToTarget events for every
// iframe/worker/isolated-world that chrome auto-attaches to, treats each as a
// separate page, runs full CRPage init on each, and the cumulative latency on
// pages like npmjs.com (50+ subframes) blows the gateway's 20s timeout. We
// only need top-level Page/Runtime/Network/DOM/etc. events for the user-shared
// root tab; child sessions are noise we synthesize past in the relay's
// routeCdpCommand.
function shouldForwardDebuggerEvent(source, method, params, tab) {
  // Always forward main-session events (no source.sessionId means root).
  if (!source.sessionId) {
    return true;
  }
  // For Target.* events, only forward if the targetInfo.targetId matches the
  // shared tab's known root target. This drops attachedToTarget events for
  // iframes/workers, which would otherwise cause Playwright to spawn 100+
  // child CRPages that all want full init.
  if (method === "Target.attachedToTarget" || method === "Target.targetCreated") {
    const targetId = params?.targetInfo?.targetId;
    return targetId === tab.targetId;
  }
  if (method === "Target.detachedFromTarget" || method === "Target.targetDestroyed") {
    return params?.targetId === tab.targetId;
  }
  // Drop child-session events for everything else — Playwright doesn't have a
  // session to route them to (we never advertised the child session).
  return false;
}

function onDebuggerEvent(source, method, params) {
  const tabId = source.tabId;
  if (!tabId) {
    return;
  }
  if (!source.sessionId && !guard.event(tabId, method, params)) {
    return;
  }
  const tab = tabs.get(tabId);
  if (!tab?.sessionId) {
    return;
  }

  if (!shouldForwardDebuggerEvent(source, method, params, tab)) {
    return;
  }

  if (method === "Target.attachedToTarget" && params?.sessionId) {
    childSessionToTab.set(String(params.sessionId), tabId);
  }

  if (method === "Target.detachedFromTarget" && params?.sessionId) {
    childSessionToTab.delete(String(params.sessionId));
  }

  try {
    sendToRelay({
      method: "forwardCDPEvent",
      params: {
        // FORK 2026-04-30: events forwarded from the root chrome.debugger
        // session always carry our advertised tab.sessionId, never chrome's
        // internal source.sessionId — Playwright uses the sessionId to route
        // to a child session, and we don't want it routing to sessions we
        // never advertised.
        sessionId: tab.sessionId,
        method,
        params,
      },
    });
  } catch {
    // ignore
  }
}

// FORK 2026-06-20: auto-re-attach a shared tab after a TRANSIENT debugger
// detach, with exponential backoff (1s → 2s → 4s → 8s → 15s cap). The share
// entry in `tabs` is preserved throughout — the badge shows "connecting" (…)
// while re-attaching and returns to "ON" on success. Mirrors the relay-WS
// reconnect resilience (onRelayClosed) for the debugger side. The user's
// explicit unshare goes through detachTab (which removes the tab from `tabs`
// first), so this path never fights an intentional unshare.
function reattachTabWithBackoff(tabId, backoffMs = 1000) {
  if (reattachTimers.has(tabId)) {
    return; // a retry is already scheduled for this tab
  }
  const timer = setTimeout(async () => {
    reattachTimers.delete(tabId);
    if (!tabs.has(tabId)) {
      return; // user unshared (or tab removed) while we waited
    }
    const exists = await chrome.tabs.get(tabId).catch(() => null);
    if (!exists) {
      // Tab is genuinely gone now → permanent, legitimate unshare.
      await removeTabFromGroup(tabId);
      await detachTab(tabId, "tab_closed");
      await saveSharedTabs();
      updateGlobalBadge();
      return;
    }
    try {
      await ensureRelayConnection();
      await attachTab(tabId); // sets state→connected, re-announces, badge→ON
      await addTabToGroup(tabId);
      await saveSharedTabs();
      updateGlobalBadge();
      console.log(`[tinkerclaw-relay] re-attached tab ${tabId} after transient detach`);
    } catch (err) {
      const next = Math.min(backoffMs * 2, 15000);
      console.warn(
        `[tinkerclaw-relay] re-attach failed for tab ${tabId} ` +
          `(${err instanceof Error ? err.message : String(err)}); retry in ${next}ms`,
      );
      setBadge(tabId, "connecting");
      reattachTabWithBackoff(tabId, next);
    }
  }, backoffMs);
  reattachTimers.set(tabId, { timer });
}

// Reasons that end the share for good: the tab is gone, or the user pressed Cancel on Chrome's
// "started debugging this browser" bar (canceled_by_user), which must not be undone by a re-attach.
// Everything else (replaced_with_devtools, or an undefined reason from a service-worker recycle)
// is treated as transient.
const PERMANENT_DETACH_REASONS = new Set(["target_closed", "tab_closed", "canceled_by_user"]);

function onDebuggerDetach(source, reason) {
  const tabId = source.tabId;
  if (!tabId) {
    return;
  }
  const leaving = leavingWarning.get(tabId);
  leaving?.isOff();
  const shared = tabs.get(tabId);
  if (!shared) {
    return; // not a shared tab, or our own intentional detach (tabs entry already removed)
  }
  // No command may run until attachTab has started the guard again. It is told where the share began.
  shared.home = guard.stop(tabId);
  void (async () => {
    const stillExists = await chrome.tabs.get(tabId).catch(() => null);
    // "target_closed" is also what Chrome says when it takes the debugger off for leaveWarning.
    const isOurs = leaving !== undefined && reason === "target_closed";
    if (!stillExists || (PERMANENT_DETACH_REASONS.has(reason) && !isOurs)) {
      // Tab really closed → legitimate, permanent unshare.
      await removeTabFromGroup(tabId);
      await detachTab(tabId, reason);
      await saveSharedTabs();
      updateGlobalBadge();
      return;
    }
    // Transient detach → KEEP the share, show "…", and auto-re-attach.
    // This is the fix for "shared tab flips ON → … and stops working after
    // Jarvis uses it": the tab stays shared until the user explicitly unshares.
    console.warn(
      `[tinkerclaw-relay] transient debugger detach (${reason || "no-reason"}) on tab ${tabId}; ` +
        `keeping share, auto-re-attaching`,
    );
    const tab = tabs.get(tabId);
    if (tab) {
      tellDetached(tab, reason); // the tab gets a new session, and the relay would keep both
      tab.state = "connecting";
    }
    setBadge(tabId, "connecting");
    await ensureKeepAlive(); // make sure the SW stays warm to run the retry
    reattachTabWithBackoff(tabId);
  })();
}

// From the start, not from the first relay connection on: a page load waits for the answer of the
// guard, also in a tab whose debugger an earlier worker left behind.
chrome.debugger.onEvent.addListener(onDebuggerEvent);
chrome.debugger.onDetach.addListener(onDebuggerDetach);

// ---------------------------------------------------------------------------
// Action click — toggle sharing for the active tab
// ---------------------------------------------------------------------------

// Chrome passes the tab whose icon was clicked; asking for the active tab later could pick another.
async function toggleTab(clicked) {
  const tabId = clicked?.id;
  if (!tabId) {
    return;
  }

  // A tab that is shared, being shared, or re-attaching ("…") is unshared by a click. Sharing it
  // again would attach the debugger twice and lose track of the first attach.
  const existing = tabs.get(tabId);
  if (existing) {
    existing.cancelled = true; // a share still in flight stops at its next step
    // Unshare
    await removeTabFromGroup(tabId);
    await detachTab(tabId, "toggle");
    await saveSharedTabs();
    updateGlobalBadge();
    await ensureKeepAlive();
    return;
  }

  // Share
  const claim = { state: "connecting" };
  tabs.set(tabId, claim);
  setBadge(tabId, "connecting");
  void chrome.action
    .setTitle({
      tabId,
      title: "Tinkerclaw Browser Relay: connecting to relay\u2026",
    })
    .catch(() => {});

  try {
    await ensureRelayConnection();
    if (claim.cancelled) {
      return; // clicked again (unshared) while connecting
    }
    await attachTab(tabId);
    if (claim.cancelled) {
      // Unshared while the debugger was attaching: that detach came too early to take effect.
      await detachTab(tabId, "toggle");
      await saveSharedTabs();
      updateGlobalBadge();
      return;
    }
    await addTabToGroup(tabId);
    await saveSharedTabs();
    updateGlobalBadge();
    await ensureKeepAlive();
  } catch (err) {
    if (claim.cancelled) {
      return; // unshared meanwhile; detachTab already cleaned up
    }
    // The debugger may be on the tab by now. Left there, it makes every later share of this tab fail.
    await detachTab(tabId, "attach-failed");
    setBadge(tabId, "error");
    void chrome.action
      .setTitle({
        tabId,
        title: "Tinkerclaw Browser Relay: relay not running",
      })
      .catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    console.warn("Tinkerclaw attach failed:", message);
    // A restore that ran meanwhile has saved this tab too; the next one would share it by itself.
    await saveSharedTabs();
    updateGlobalBadge();
  }
}

chrome.action.onClicked.addListener((tab) => void toggleTab(tab));

// ---------------------------------------------------------------------------
// Tab removal cleanup — if user closes a shared tab
// ---------------------------------------------------------------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  // FORK 2026-04-29 (Bible §5.81): scrub reverse mappings even when tab isn't
  // in the primary `tabs` Map. attachTab races can leave a stale entry in
  // tabBySession/childSessionToTab if the tab closed before tabs.set fully
  // resolved; without this scrub the next forwardCDPCommand referencing that
  // session would resolve to a dead tabId and throw "No tab with id".
  if (!tabs.has(tabId)) {
    for (const [sessionId, mapped] of tabBySession.entries()) {
      if (mapped === tabId) tabBySession.delete(sessionId);
    }
    for (const [childSessionId, parentTabId] of childSessionToTab.entries()) {
      if (parentTabId === tabId) childSessionToTab.delete(childSessionId);
    }
    return;
  }
  void (async () => {
    await detachTab(tabId, "tab_closed");
    await saveSharedTabs();
    updateGlobalBadge();
    await ensureKeepAlive();
  })();
});

// FORK 2026-04-29 (Bible §5.81): final defense-in-depth — swallow unhandled
// "No tab with id" rejections from any chrome API site we missed. The Map
// cleanup above is the real fix; this handler keeps a single missed catch
// from spamming the service-worker console and (in extreme cases) tearing
// down the worker.
self.addEventListener("unhandledrejection", (event) => {
  const message = String(event.reason?.message ?? event.reason ?? "unknown");
  if (message.startsWith("No tab with id:")) {
    event.preventDefault();
    console.debug("[tinkerclaw-relay] swallowed stale-tab race:", message);
    return;
  }
  console.warn("[tinkerclaw-relay] unhandled rejection:", message);
});

// ---------------------------------------------------------------------------
// Service worker keep-alive (Bible §5.81f)
// ---------------------------------------------------------------------------
// MV3 service workers idle out after 30 seconds of inactivity. If the relay
// is down for >30s, the worker sleeps and the reconnect timer never fires —
// leaving the user thinking sharing was lost. chrome.alarms with 25s period
// pokes the worker awake every cycle while there are shared tabs, so the
// reconnect loop keeps running across long gateway downtimes (full restarts,
// upstream merges, anything that takes minutes).

const KEEP_ALIVE_ALARM = "tinkerclaw-relay-keepalive";

async function ensureKeepAlive() {
  try {
    if (tabs.size === 0) {
      await chrome.alarms.clear(KEEP_ALIVE_ALARM);
      return;
    }
    const existing = await chrome.alarms.get(KEEP_ALIVE_ALARM);
    if (existing) {
      return;
    }
    await chrome.alarms.create(KEEP_ALIVE_ALARM, {
      periodInMinutes: 25 / 60, // 25 seconds, the longest interval that
      // reliably keeps the service worker warm under MV3.
    });
  } catch (err) {
    console.warn(
      "[tinkerclaw-relay] keep-alive setup failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEP_ALIVE_ALARM) {
    return;
  }
  // Cheap touch — keeps the worker awake AND nudges reconnect if we're down.
  if (relayWs && relayWs.readyState === WebSocket.OPEN) {
    return;
  }
  if (tabs.size > 0 && !reconnectTimer) {
    void ensureRelayConnection().catch((err) => {
      console.debug(
        "[tinkerclaw-relay] keep-alive reconnect attempt failed:",
        err instanceof Error ? err.message : String(err),
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Service worker startup — restore previously shared tabs
// ---------------------------------------------------------------------------

function restoreAndReconnect(source) {
  return restoreSharedTabs().then(() => {
    updateGlobalBadge();
    void ensureKeepAlive();
    console.log(`[tinkerclaw-relay] restore (${source}): ${tabs.size} shared tab(s)`);
    // Try to reconnect to relay if we have shared tabs
    if (tabs.size > 0) {
      ensureRelayConnection().catch((err) => {
        console.warn(
          "[tinkerclaw-relay] relay reconnect on startup failed:",
          err instanceof Error ? err.message : String(err),
        );
      });
    }
  });
}

restoreAndReconnect("startup");

// FORK 2026-10-21 — after a Chromium restart with session restore, the service worker can wake
// before the restored "Tinker Shared" group exists, so the startup pass found nothing and the shares
// were lost (a restarted Chromium must keep the same tabs shared). Retry when the group appears and a
// few times after startup; attachTab skips tabs already attached.
chrome.tabGroups.onCreated.addListener((g) => {
  if (g.title === TAB_GROUP_NAME) void restoreAndReconnect("group-created");
});
chrome.tabGroups.onUpdated.addListener((g) => {
  if (g.title === TAB_GROUP_NAME) void restoreAndReconnect("group-updated");
});
for (const ms of [3000, 10000, 30000]) {
  setTimeout(() => void restoreAndReconnect(`retry-${ms / 1000}s`), ms);
}

// FORK 2026-10-15 — Tinker page → local helper (see tinker-bridge.js). Only messages from this
// extension's own content script on a /tinker/ page reach the helper; only three actions pass.
const LOCAL_HELPER = "com.tinkerclaw.local";

// The content script runs on any site with /tinker/ in its path, so the page itself proves nothing.
// Only Tinker served from this machine (loopback) or from the gateway set as relay host may reach the
// helper, matched on the parsed host and path, never on a substring of the URL.
function isLoopbackPageHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

async function isTinkerPage(url) {
  let page;
  try {
    page = new URL(url || "");
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(page.protocol) || !page.pathname.startsWith("/tinker/")) {
    return false;
  }
  const host = page.hostname.toLowerCase();
  if (isLoopbackPageHost(host)) {
    return true;
  }
  const relayHost = (await getRelayHost()).toLowerCase().replace(/^\[|\]$/g, "");
  return host.replace(/^\[|\]$/g, "") === relayHost;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.tinkerLocal) return false;
  const msg = message.tinkerLocal;
  if (!["ping", "open", "play"].includes(msg && msg.action)) {
    sendResponse({ ok: false, error: "unknown action" });
    return false;
  }
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: "not from a Tinker page" });
    return false;
  }
  void isTinkerPage(sender.url).then((trusted) => {
    if (!trusted) {
      sendResponse({ ok: false, error: "not from a Tinker page" });
      return;
    }
    chrome.runtime.sendNativeMessage(LOCAL_HELPER, msg, (res) => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, error: err.message, noHelper: true } : res);
    });
  });
  return true; // answer comes asynchronously
});

// A new host, port or token saved on the options page only took effect after the extension
// was reloaded: the open socket stayed on the old relay. Drop it so the reconnect uses the new
// settings.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") {
    return;
  }
  if (!("relayHost" in changes || "relayPort" in changes || "relayToken" in changes)) {
    return;
  }
  const ws = relayWs;
  if (ws) {
    try {
      ws.close(1000, "relay settings changed");
    } catch {
      onRelayClosed("settings_changed");
    }
  }
});

startUpdates({ resolveRelay, isDriven: driving.isDriven, onWaiting: showUpdateWaiting });
