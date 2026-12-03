// session.mjs — the one credential this skill holds: the amazon.es cookies and the User-Agent of the browser they
// came from. Stored at ~/.config/jarvis/amazon-es.session.json (dir 0700, file 0600). Cookie VALUES never leave this
// module except as a Cookie request header; everything printable goes through summarize(), which keeps names and
// expiry dates only.

import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SESSION_HOST = "www.amazon.es";

export function sessionPath(env = process.env) {
  if (env.AMAZON_ACCOUNT_SESSION) return env.AMAZON_ACCOUNT_SESSION;
  return join(homedir(), ".config", "jarvis", "amazon-es.session.json");
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new Error(`refusing session dir that is not a plain directory`);
  chmodSync(dir, 0o700);
}

/** Write atomically: a temp file created 0600, then renamed over the target. A symlink target is refused. */
export function writeSession(session, path = sessionPath()) {
  ensurePrivateDir(dirname(path));
  try {
    if (lstatSync(path).isSymbolicLink())
      throw new Error("refusing to write through a symlinked session file");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(session, null, 1), { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function readSession(path = sessionPath()) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const s = JSON.parse(raw);
  if (!s || !Array.isArray(s.cookies) || typeof s.userAgent !== "string")
    throw new Error("session file is malformed");
  return s;
}

/** The Cookie header for www.amazon.es: domain-matching, unexpired cookies, path "/" ones only (all of Amazon's are). */
export function cookieHeader(session, now = Date.now()) {
  return session.cookies
    .filter((c) => domainMatches(c.domain, SESSION_HOST))
    .filter((c) => !c.expires || c.expires <= 0 || c.expires * 1000 > now)
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

function domainMatches(domain, host) {
  const d = String(domain || "").replace(/^\./, "");
  return host === d || host.endsWith(`.${d}`);
}

/**
 * Fold Set-Cookie headers from a response into the stored jar, so a rotated session-token is kept. Returns the
 * number of cookies that changed. A deletion (Max-Age=0 or a past Expires) removes the cookie.
 */
export function mergeSetCookies(session, setCookies, now = Date.now()) {
  let changed = 0;
  for (const line of setCookies || []) {
    const parts = String(line)
      .split(";")
      .map((p) => p.trim());
    const eq = parts[0].indexOf("=");
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq);
    const value = parts[0].slice(eq + 1);
    const attrs = {};
    for (const p of parts.slice(1)) {
      const i = p.indexOf("=");
      attrs[(i < 0 ? p : p.slice(0, i)).toLowerCase()] = i < 0 ? true : p.slice(i + 1);
    }
    const domain = attrs.domain ? `.${String(attrs.domain).replace(/^\./, "")}` : SESSION_HOST;
    let expires = -1;
    if (attrs["max-age"] !== undefined) expires = Math.floor(now / 1000) + Number(attrs["max-age"]);
    else if (attrs.expires) {
      const t = Date.parse(attrs.expires);
      if (Number.isFinite(t)) expires = Math.floor(t / 1000);
    }
    const idx = session.cookies.findIndex((c) => c.name === name && sameDomain(c.domain, domain));
    const dead = expires > 0 && expires * 1000 <= now;
    if (dead) {
      if (idx >= 0) {
        session.cookies.splice(idx, 1);
        changed++;
      }
      continue;
    }
    const next = {
      name,
      value,
      domain,
      path: attrs.path || "/",
      expires,
      httpOnly: !!attrs.httponly,
      secure: !!attrs.secure,
    };
    if (idx >= 0) {
      if (session.cookies[idx].value !== value || session.cookies[idx].expires !== expires)
        changed++;
      session.cookies[idx] = { ...session.cookies[idx], ...next };
    } else {
      session.cookies.push(next);
      changed++;
    }
  }
  return changed;
}

function sameDomain(a, b) {
  return String(a || "").replace(/^\./, "") === String(b || "").replace(/^\./, "");
}

/** "Chrome 131 on Linux aarch64" — the family only, never the full string. */
export function uaFamily(ua) {
  const s = String(ua || "");
  const browser =
    (s.match(/Edg\/(\d+)/) && `Edge ${s.match(/Edg\/(\d+)/)[1]}`) ||
    (s.match(/Firefox\/(\d+)/) && `Firefox ${s.match(/Firefox\/(\d+)/)[1]}`) ||
    (s.match(/Chrome\/(\d+)/) && `Chrome ${s.match(/Chrome\/(\d+)/)[1]}`) ||
    (s.match(/Version\/(\d+).*Safari/) && `Safari ${s.match(/Version\/(\d+)/)[1]}`) ||
    "unknown browser";
  const os = /Android/.test(s)
    ? "Android"
    : /Windows/.test(s)
      ? "Windows"
      : /Mac OS X/.test(s)
        ? "macOS"
        : /Linux/.test(s)
          ? "Linux"
          : "unknown OS";
  const arch = (s.match(/\b(x86_64|aarch64|armv\w+|arm64)\b/) || [])[1];
  return `${browser} on ${os}${arch ? ` ${arch}` : ""}`;
}

/** The only printable view of a session: names, expiry dates, flags. No value, ever. */
export function summarize(session) {
  return {
    capturedAt: session.capturedAt,
    userAgent: uaFamily(session.userAgent),
    cookies: session.cookies
      .map((c) => ({
        name: c.name,
        domain: c.domain,
        expires: c.expires > 0 ? new Date(c.expires * 1000).toISOString().slice(0, 10) : "session",
        httpOnly: !!c.httpOnly,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
