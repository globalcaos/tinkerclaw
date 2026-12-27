// client.mjs — one request at a time to www.amazon.es with the captured cookies and User-Agent.
// - every request passes guard.checkRequest() (and checkPostBody() for writes) BEFORE the cookie header exists;
// - requests are spaced >= 2 s apart, across processes too (a timestamp file next to the session);
// - redirects are followed by hand so each hop is guarded and a /ap/signin hop is seen;
// - the first CAPTCHA, sign-in redirect or 503 stops the run with SESSION_EXPIRED or BLOCKED;
// - Set-Cookie headers are folded back into the stored session (a rotated session-token is kept).

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkPostBody, checkRequest } from "./guard.mjs";
import {
  cookieHeader,
  mergeSetCookies,
  readSession,
  sessionPath,
  SESSION_HOST,
  writeSession,
} from "./session.mjs";

export const MIN_GAP_MS = 2000;

export class AmazonError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Classify a final response. Returns null when it is a usable page. */
export function classify(status, url, body) {
  const u = String(url || "");
  if (/\/ap\/signin|\/ap\/mfa|\/ap\/cvf/.test(u)) return "SESSION_EXPIRED";
  if (status === 503 || status === 429) return "BLOCKED";
  const b = String(body || "").slice(0, 200000);
  if (/\/errors\/validateCaptcha|captchacharacters|api-services-support@amazon\.com/i.test(b))
    return "BLOCKED";
  if (/<form[^>]+name="signIn"|id="ap_email"|id="ap_password"/i.test(b)) return "SESSION_EXPIRED";
  // A dead session does not always redirect: the basket page, for one, just renders an anonymous empty basket.
  // The header greeting says "Hello, sign in" / "Hola, identifícate" only when nobody is signed in.
  const nav = b.match(/id="nav-link-accountList-nav-line-1"[^>]*>([^<]*)/);
  if (nav && /sign in|identif[ií]cate/i.test(nav[1])) return "SESSION_EXPIRED";
  return null;
}

function gapFile(path) {
  return join(dirname(path), "amazon-es.last-request");
}

async function waitForGap(path, minGap) {
  let last = 0;
  try {
    last = Number(readFileSync(gapFile(path), "utf8")) || 0;
  } catch {}
  const wait = last + minGap - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  try {
    writeFileSync(gapFile(path), String(Date.now()), { mode: 0o600 });
  } catch {}
}

export function createClient({
  path = sessionPath(),
  fetchImpl = fetch,
  minGap = MIN_GAP_MS,
  inTab = null,
} = {}) {
  let session = readSession(path);
  let dirty = false;
  let requests = 0;

  async function raw(method, rel, { body, headers = {} } = {}) {
    if (!session)
      throw new AmazonError(
        "NO_SESSION",
        "no stored session: share the amazon.es tab and run `capture`",
      );
    await waitForGap(path, minGap);
    requests++;
    const h = {
      "User-Agent": session.userAgent,
      Accept: headers.Accept || "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "es-ES,es;q=0.9",
      ...headers,
      Cookie: cookieHeader(session),
    };
    if (method === "POST") {
      h.Origin = `https://${SESSION_HOST}`;
      h.Referer = headers.Referer || `https://${SESSION_HOST}/`;
    }
    const res = await fetchImpl(`https://${SESSION_HOST}${rel}`, {
      method,
      headers: h,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    const set = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    if (set.length && mergeSetCookies(session, set)) dirty = true;
    return res;
  }

  /** One logical request: guarded, redirects followed (max 5, GET only after the first hop), classified. */
  async function request(method, url, opts = {}) {
    let m = method.toUpperCase();
    let rel = checkRequest(m, url);
    if (m === "POST") checkPostBody(opts.body);
    let body = opts.body;
    for (let hop = 0; hop < 6; hop++) {
      const res = await raw(m, rel, { ...opts, body });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        const loc = new URL(res.headers.get("location"), `https://${SESSION_HOST}${rel}`);
        if (/\/ap\/signin/.test(loc.pathname)) throw expired(loc.pathname);
        rel = checkRequest("GET", loc.href);
        m = "GET";
        body = undefined;
        continue;
      }
      const text = await res.text();
      const verdict = classify(res.status, `https://${SESSION_HOST}${rel}`, text);
      if (verdict === "SESSION_EXPIRED") throw expired(rel);
      if (verdict === "BLOCKED")
        throw new AmazonError(
          "BLOCKED",
          `amazon.es answered ${res.status} with a block or CAPTCHA page`,
          { status: res.status },
        );
      return {
        status: res.status,
        url: `https://${SESSION_HOST}${rel}`,
        body: text,
        via: "cookies",
      };
    }
    throw new AmazonError("BLOCKED", "too many redirects");
  }

  function expired(where) {
    return new AmazonError(
      "SESSION_EXPIRED",
      `amazon.es sent the request to sign-in (${String(where).split("?")[0]})`,
    );
  }

  /**
   * request(), and when the stored cookies are dead (a sign-in page, never a CAPTCHA or 503: those stop the run),
   * the same guarded request as fetch() inside the shared tab. After one fallback the rest of the run stays on the
   * tab instead of spending a dead-cookie request each time. The CLI recaptures the session afterwards.
   */
  let viaTab = false;
  async function requestWithFallback(method, url, opts = {}) {
    let cookieFailure = null;
    if (!viaTab) {
      try {
        return await request(method, url, opts);
      } catch (e) {
        if (!inTab || e.code !== "SESSION_EXPIRED") throw e;
        cookieFailure = e;
      }
    }
    const m = method.toUpperCase();
    const rel = checkRequest(m, url);
    if (m === "POST") checkPostBody(opts.body);
    const fail = cookieFailure || new AmazonError("SESSION_EXPIRED", "stored session is dead");
    await waitForGap(path, minGap);
    requests++;
    let r;
    try {
      r = await inTab({
        method: m,
        path: rel,
        body: opts.body ?? null,
        headers: opts.headers || {},
      });
    } catch (tabErr) {
      fail.fallback = `in-tab fetch failed: ${tabErr.code || ""} ${tabErr.message}`.trim();
      throw fail;
    }
    const verdict = classify(r.status, r.url, r.body);
    if (verdict) {
      fail.fallback = `in-tab fetch also returned ${verdict}`;
      fail.code = verdict;
      throw fail;
    }
    checkRequest("GET", r.url); // the browser followed any redirect by itself: where it ended must be in scope too
    viaTab = true;
    return { ...r, via: "tab" };
  }

  return {
    get: (url, opts) => requestWithFallback("GET", url, opts),
    post: (url, body, opts = {}) => requestWithFallback("POST", url, { ...opts, body }),
    get requests() {
      return requests;
    },
    save() {
      if (dirty && session) writeSession(session, path);
      dirty = false;
    },
    reload() {
      session = readSession(path);
    },
  };
}
