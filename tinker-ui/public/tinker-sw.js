// FORK 2026-12-24 (ticket phone-offline: the app must stay useful when the Pi cannot be reached). The Tinker page's service worker, for the PHONE APP only: registered by app.ts
// when the page runs inside the Jarvis app on its local door (http://127.0.0.1:18795), scope /tinker/.
// Same pattern as apps/pdf-review/sw.js, which lives on the same origin under /pdf/.
//   - The page itself (a navigation to /tinker/): network first, the kept copy when the network fails,
//     redirects (a captive portal) or takes over NET_WAIT_MS. Online, a new build therefore always
//     wins, and the page's own /api/ui-build check reloads it if a slow link served the old one.
//   - /tinker/assets/*: the kept copy first (hashed names, immutable), else the network.
//   - The reads behind the Tasks board, the panel and the Gantt views (DATA_PATHS): network first; a good
//     answer is kept in DATA, stamped with the time in an `x-tinker-saved` header. With no door, or no
//     answer within 2 x NET_WAIT_MS, the kept copy is served, header included, so the page can say how old
//     it is (offline-cache.ts savedCopyTime). An answer from the door (even a 403) is never replaced.
//   - Everything else (other API, WebSocket, other paths): not touched.
// A build is kept whole: every file in its offline-manifest.json goes into `tinker-shell-<build>`
// first, and only then do the page and the pointer move to it. Older tinker-shell-* caches are then
// deleted; pdfreview-* caches are never touched. The page data (chats) is in IndexedDB, written by
// the page (offline-cache.ts), not here.
const SCOPE = new URL(self.registration.scope).pathname; // "/tinker/"
const PREFIX = "tinker-shell-";
const META = "tinker-shell-meta";
const NET_WAIT_MS = 4000;
const DATA = "tinker-data"; // not under PREFIX: a new build keeps it
const DATA_MAX = 40; // answers kept; the oldest goes first
const DATA_PATHS = [
  "/api/tasks",
  "/api/pending",
  "/api/gantt/boards",
  "/api/gantt/view",
  "/api/gantt/chart",
];
const isData = (path) => DATA_PATHS.includes(path) || path.startsWith("/api/gantt/area/");
let filling = null; // the build being cached now

async function currentBuild() {
  const meta = await caches.open(META);
  const r = await meta.match("current");
  return r ? r.text() : null;
}

// Caches a whole build, then makes it current. `page` is a fresh copy of the page for it, if one is at hand.
async function fill(page) {
  const m = await fetch(`${SCOPE}offline-manifest.json`, { cache: "no-store" }).then((r) =>
    r.ok ? r.json() : null,
  );
  if (!m || !m.build || !Array.isArray(m.files)) return;
  if (m.build === (await currentBuild()) || filling === m.build) return;
  filling = m.build;
  try {
    const name = PREFIX + m.build.replace(/[^A-Za-z0-9_.-]/g, "_");
    const cache = await caches.open(name);
    const queue = [...m.files];
    let missing = 0;
    const worker = async () => {
      for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
        const url = SCOPE + f;
        if (await cache.match(url)) continue;
        // Hashed names: a file the last build already kept is the same file. Copy it, do not download it
        // again (a new build every few hours on mobile data; one background picture is 7 MB).
        const kept = await caches.match(url);
        if (kept) {
          await cache.put(url, kept);
          continue;
        }
        try {
          // The browser's own cache is allowed here: these files never change under their name.
          const res = await fetch(url);
          if (res.ok && !res.redirected) await cache.put(url, res);
          else missing++;
        } catch {
          missing++;
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    if (missing > 0) return; // the next page load tries again; the old build stays current
    const index = page || (await fetch(SCOPE, { cache: "no-store" }));
    if (!index.ok || index.redirected) return;
    // The copy must belong to this build: its entry file is named in it.
    const html = await index.clone().text();
    if (!html.includes(m.build)) return;
    await cache.put(SCOPE, index);
    await (await caches.open(META)).put("current", new Response(m.build));
    for (const k of await caches.keys()) {
      if (k.startsWith(PREFIX) && k !== META && k !== name) await caches.delete(k);
    }
  } finally {
    filling = null;
  }
}

self.addEventListener("install", (e) => {
  e.waitUntil(
    fill(null)
      .catch((err) => console.error("[tinker-sw] install fill failed", err))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

async function keptPage() {
  const build = await currentBuild();
  if (!build) return null;
  const cache = await caches.open(PREFIX + build.replace(/[^A-Za-z0-9_.-]/g, "_"));
  return cache.match(SCOPE);
}

// The door refused this device (phone-door door.mjs sends a page navigation to /door/login): that is
// the phone's sign-out. Empty everything private this origin keeps for Tinker: the kept pages (they
// hold the page config) and the chat cache. The PDF reader's caches are its own.
async function signedOut() {
  for (const k of await caches.keys()) {
    if (k.startsWith(PREFIX) || k === DATA) await caches.delete(k);
  }
  await new Promise((r) => {
    const req = indexedDB.deleteDatabase("tinker-offline");
    req.onsuccess = req.onerror = req.onblocked = () => r();
  });
}

async function page(e) {
  const net = fetch(e.request);
  net.catch(() => {});
  const timeout = new Promise((r) => setTimeout(r, NET_WAIT_MS, null));
  let first = null;
  try {
    first = await Promise.race([net, timeout]);
  } catch {
    first = null; // the connection dropped: no door (the relay closes it)
  }
  if (first) {
    // Navigation fetches may hide the redirect target. Confirm a device refusal before a wipe.
    if (first.type === "opaqueredirect") {
      const auth = await fetch("/door/whoami", { cache: "no-store", redirect: "manual" }).catch(
        () => null,
      );
      if (auth?.status === 401) await signedOut();
      return first;
    }
    const to = first.redirected ? new URL(first.url) : null;
    if (to && to.origin === self.location.origin && to.pathname === "/door/login") {
      e.waitUntil(signedOut().catch(() => {}));
      return first;
    }
    if (!to) {
      // Online: an answer from the door always wins. Keep this build for later, without holding the page up.
      if (first.ok) e.waitUntil(fill(first.clone()).catch(() => {}));
      return first;
    }
    // Redirected elsewhere (a captive Wi-Fi portal answering for the door): no answer from the door.
  }
  const kept = await keptPage();
  if (kept) return kept;
  return first || net;
}

async function keepData(url, res) {
  const headers = new Headers(res.headers);
  headers.set("x-tinker-saved", String(Date.now()));
  const copy = new Response(await res.blob(), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
  const cache = await caches.open(DATA);
  await cache.put(url, copy);
  const keys = await cache.keys(); // oldest first
  for (const k of keys.slice(0, Math.max(0, keys.length - DATA_MAX))) await cache.delete(k);
}

async function data(e) {
  const req = e.request;
  const net = fetch(req);
  net.catch(() => {});
  let res = null;
  try {
    res = await Promise.race([net, new Promise((r) => setTimeout(r, 2 * NET_WAIT_MS, null))]);
  } catch {
    res = null; // no door
  }
  if (res && !res.redirected) {
    if (res.ok) {
      e.waitUntil(keepData(req.url, res.clone()).catch(() => {}));
      return res;
    }
    if (res.status < 500) return res; // the door answered (signed out, not found): no old copy over it
  }
  const kept = await (await caches.open(DATA)).match(req.url);
  return kept || res || net;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin && isData(url.pathname)) {
    e.respondWith(data(e));
    return;
  }
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE)) return;
  const rest = url.pathname.slice(SCOPE.length);
  if (req.mode === "navigate" && (rest === "" || rest === "index.html")) {
    e.respondWith(page(e));
    return;
  }
  if (rest.startsWith("assets/")) {
    e.respondWith(caches.match(url.pathname).then((hit) => hit || fetch(req)));
  }
});
