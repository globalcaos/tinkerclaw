// cdp.mjs — talk to the amazon.es tab the owner shared through the OpenClaw browser relay.
// Two jobs: capture (Network.getCookies + navigator.userAgent) and the fallback in-tab fetch.
// The relay can route a session to the wrong tab, so every evaluate first checks location.host.

import { SESSION_HOST } from "./session.mjs";

export const RELAY = process.env.AMAZON_ACCOUNT_RELAY || "http://127.0.0.1:18792";

export class CdpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// --- resolveConfigRef: begin (keep identical in every copy) ---
function resolveConfigRef(v) {
  const m = typeof v === "string" ? /^\$\{([A-Z_][A-Z0-9_]*)\}$/.exec(v) : null;
  if (!m) return v;
  if (process.env[m[1]]) return process.env[m[1]];
  try {
    const fs = process.getBuiltinModule("node:fs");
    const p = process
      .getBuiltinModule("node:path")
      .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", ".env");
    for (const line of fs.readFileSync(p, "utf8").split("\n")) {
      const k = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (k && k[1] === m[1] && k[2]) return k[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  return undefined;
}
// --- resolveConfigRef: end ---
// --- relayHeaders: begin (keep identical in every copy) ---
// The header for a browser relay on this machine; {} for any other address or when no gateway token is found. What is
// sent is a key derived for this one port, so the gateway token itself never leaves this process.
function relayHeaders(relayUrl) {
  try {
    const { hostname, port } = new URL(relayUrl);
    if (!/^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(hostname)) {
      return {};
    }
    let token = process.env.OPENCLAW_GATEWAY_TOKEN;
    if (!token) {
      const p = process
        .getBuiltinModule("node:path")
        .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", "openclaw.json");
      const config = JSON.parse(process.getBuiltinModule("node:fs").readFileSync(p, "utf8"));
      token = resolveConfigRef(config?.gateway?.auth?.token);
    }
    if (!token) {
      return {};
    }
    const key = process
      .getBuiltinModule("node:crypto")
      .createHmac("sha256", token)
      .update(`openclaw-extension-relay-v1:${port}`)
      .digest("hex");
    return { "x-openclaw-relay-token": key };
  } catch {
    return {};
  }
}
// --- relayHeaders: end ---

/** The shared amazon.es tab, preferring one that is not parked on a sign-in page. */
export async function findTab(relay = RELAY) {
  let list;
  try {
    const r = await fetch(`${relay}/json/list`, {
      signal: AbortSignal.timeout(15000),
      headers: relayHeaders(relay),
    });
    if (!r.ok) throw new Error(`/json/list answered ${r.status}`);
    list = await r.json();
  } catch (e) {
    throw new CdpError("NO_RELAY", `browser relay not reachable at ${relay}: ${e.message}`);
  }
  const tabs = (Array.isArray(list) ? list : []).filter((t) => {
    try {
      return t.type === "page" && new URL(t.url).host === SESSION_HOST;
    } catch {
      return false;
    }
  });
  if (!tabs.length) throw new CdpError("NO_TAB", "no amazon.es tab is shared through the relay");
  return tabs.find((t) => !/\/ap\/signin/.test(t.url)) || tabs[0];
}

/** Attach to the tab and return a small command sender bound to its session. Close it when done. */
export async function connect(tab, timeoutMs = 30000) {
  const ws = new WebSocket(tab.webSocketDebuggerUrl, {
    headers: relayHeaders(tab.webSocketDebuggerUrl),
  });
  const pending = new Map();
  let nextId = 1;
  let sessionId;
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new CdpError("NO_RELAY", "relay websocket failed to open"));
  });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    clearTimeout(p.timer);
    if (d.error)
      p.reject(new CdpError("CDP", `${p.method}: ${d.error.message || JSON.stringify(d.error)}`));
    else p.resolve(d.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CdpError("TIMEOUT", `${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      ws.send(
        JSON.stringify(sessionId ? { id, sessionId, method, params } : { id, method, params }),
      );
    });
  const att = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  sessionId = att?.sessionId;
  if (!sessionId) throw new CdpError("CDP", "attach to the amazon.es tab failed");
  return {
    send,
    async evaluate(expression) {
      const r = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r?.exceptionDetails)
        throw new CdpError("CDP", `evaluate threw: ${r.exceptionDetails.text}`);
      return r?.result?.value;
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
  };
}

async function assertAmazonTab(conn) {
  const host = await conn.evaluate("location.host");
  if (host !== SESSION_HOST) {
    throw new CdpError(
      "WRONG_TAB",
      `relay routed to ${host}, not ${SESSION_HOST}: unshare and share the amazon.es tab again`,
    );
  }
}

/** Cookies for https://www.amazon.es plus the tab's User-Agent. The caller stores them; nothing here prints them. */
export async function captureFromTab(relay = RELAY) {
  const tab = await findTab(relay);
  const conn = await connect(tab);
  try {
    await assertAmazonTab(conn);
    const userAgent = await conn.evaluate("navigator.userAgent");
    const { cookies } = await conn.send("Network.getCookies", {
      urls: [`https://${SESSION_HOST}/`],
    });
    if (!Array.isArray(cookies) || !cookies.length)
      throw new CdpError("NO_COOKIES", "the tab returned no amazon.es cookies");
    return {
      capturedAt: new Date().toISOString(),
      userAgent,
      cookies: cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        expires: typeof c.expires === "number" ? Math.floor(c.expires) : -1,
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
      })),
      tabSignedOut: /\/ap\/signin/.test(tab.url),
    };
  } finally {
    conn.close();
  }
}

/**
 * Run one request as fetch() inside the shared tab (fallback when the stored cookies are dead). The request has
 * already passed the guard; this function re-checks that it is same-origin and relative.
 * Returns { status, url, body }.
 */
export async function fetchInTab(req, relay = RELAY) {
  if (!req.path.startsWith("/") || req.path.startsWith("//"))
    throw new CdpError("SCOPE", "in-tab fetch takes a site-relative path only");
  const tab = await findTab(relay);
  const conn = await connect(tab, 60000);
  try {
    await assertAmazonTab(conn);
    const init = {
      method: req.method,
      credentials: "include",
      redirect: "follow",
      headers: req.headers || {},
    };
    if (req.body != null) init.body = req.body;
    const expr = `(async () => { const r = await fetch(${JSON.stringify(req.path)}, ${JSON.stringify(init)});
      return { status: r.status, url: r.url, body: await r.text() }; })()`;
    return await conn.evaluate(expr);
  } finally {
    conn.close();
  }
}
