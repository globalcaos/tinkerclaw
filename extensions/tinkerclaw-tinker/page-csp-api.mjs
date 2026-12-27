// FORK 2026-12-23 — the Content-Security-Policy of the Tinker chat page, for the two servers that send the page:
// scripts/tinker-prod-ui.mjs and the gateway plugin (extensions/tinkerclaw-tinker/index.ts).
//
// WHAT IT IS FOR: a script injected into the chat page reads every chat. The policy tells the browser what the page may
// run and where it may connect. It goes out in two parts:
//   BASE_CSP        enforced, on every answer under /tinker: only what nothing on the page uses. Cards (`srcdoc` frames)
//                   and opened files (`blob:` pages) inherit the page's policy, so what they could trip is not in it.
//   fullCsp(nonce)  the whole policy. The browser only reports, until the plugin setting `csp` says "enforce".
// WHY A NONCE, NOT A HASH: the hive door and the Windows bridge rewrite the token inside the page's inline config script,
//   so a hash made here would never match what the browser gets.
// HOW IT WAS DERIVED: every load, frame, worker and connection in tinker-ui/ on 2026-12-23, then tried in Chrome.
// WHAT WOULD CHANGE IT: the page loading from, or connecting to, a new place. Add it in fullCsp.

import { randomBytes } from "node:crypto";

export const BASE_CSP =
  "object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'; manifest-src 'none'";

export const CSP_REPORT_PATH = "/tinker/api/csp-report";
export const MAX_CSP_REPORT_BODY = 16 * 1024;

export function fullCsp(nonce) {
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'`,
    // The page writes `style="…"` in hundreds of places and adds a few <style> elements.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self' blob:",
    // No font today; an install's own theme file for a person (themes/<id>.css) may bring one.
    "font-src 'self'",
    // 'self' covers the WebSocket too. blob: is the voice's own audio; 18804 is Zen Mail on this machine (pin-dock.ts).
    "connect-src 'self' blob: http://127.0.0.1:18804",
    "frame-src 'self' blob:",
    "worker-src 'self'",
    BASE_CSP,
    `report-uri ${CSP_REPORT_PATH}`,
  ].join("; ");
}

/** Puts the page's policy on `res`. Gives back the nonce that the page's inline config script must carry. */
export function applyPageCsp(res, setting) {
  const nonce = randomBytes(16).toString("base64");
  const enforce = setting === "enforce";
  res.setHeader("Content-Security-Policy", enforce ? fullCsp(nonce) : BASE_CSP);
  if (!enforce) {
    res.setHeader("Content-Security-Policy-Report-Only", fullCsp(nonce));
  }
  return nonce;
}

/**
 * The log line for one browser report, or null when it is not one. An address can carry a secret (a token in a query, a
 * webhook's path), so this page's own addresses are cut to their path, any other site's to its origin, and one without a
 * host (`data:`, `blob:`) to its scheme.
 */
export function cspReportText(body) {
  const r = body?.["csp-report"];
  if (typeof r !== "object" || r === null) {
    return null;
  }
  const word = (v) => (typeof v === "string" ? v.replace(/[^\w.:/-]+/g, "?").slice(0, 160) : "");
  const url = (v) => (URL.canParse(v) ? new URL(v) : null);
  const page = url(r["document-uri"]);
  const place = (v) => {
    const u = url(v);
    if (!u?.host) {
      return word(u ? u.protocol.slice(0, -1) : v);
    }
    return word(u.host === page?.host ? u.pathname : `${u.protocol}//${u.host}`);
  };
  const directive = word(r["effective-directive"] || String(r["violated-directive"]).split(" ")[0]);
  // Only the full policy names a report address, also for the part that BASE_CSP enforces beside it.
  const blocked = r.disposition === "enforce" || BASE_CSP.split(/;? /).includes(directive);
  const where = { about: "a sandboxed frame", blob: "an opened file" }[r["document-uri"]];
  const file = place(r["source-file"]);
  const line = Number(r["line-number"]) || 0;
  return (
    `[csp] ${blocked ? "blocked" : "would block"} ${directive}: ` +
    `${place(r["blocked-uri"]) || "?"} in ${where ?? (place(r["document-uri"]) || "?")}` +
    (file ? ` (${file}:${line}:${Number(r["column-number"]) || 0})` : "")
  );
}

/** The request's text, or null when it is longer than `max`. The rest is still read, unkept, so the refusal arrives. */
function readUpTo(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= max) {
        chunks.push(chunk);
      } else {
        resolve(null);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Answers POST CSP_REPORT_PATH: writes the report to the log and nothing else. A page with twenty cards sends the same
 * reports at every load, so one line is written once an hour; and no more than `perMinute` lines a minute, whoever sends.
 */
export function createCspReportHandler(log, { perMinute = 20, now = Date.now } = {}) {
  const written = new Map(); // line -> when
  let minute = 0;
  let count = 0;
  const write = (line) => {
    const t = now();
    if (t - (written.get(line) ?? -Infinity) < 3_600_000) {
      return;
    }
    if (t - minute >= 60_000) {
      minute = t;
      count = 0;
    }
    count += 1;
    if (count > perMinute) {
      if (count === perMinute + 1) {
        log(`[csp] more than ${perMinute} new reports in a minute; the rest are dropped`);
      }
      return;
    }
    if (written.size >= 500) {
      written.clear();
    }
    written.set(line, t);
    log(line);
  };
  return async (req, res) => {
    const answer = (status) => {
      res.statusCode = status;
      res.end();
    };
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return answer(405);
    }
    let line = null;
    try {
      const text = await readUpTo(req, MAX_CSP_REPORT_BODY);
      if (text === null) {
        return answer(413);
      }
      line = cspReportText(JSON.parse(text));
    } catch {
      // Not JSON, or the sender went away: answered as what it is, no report.
    }
    if (!line) {
      return answer(400);
    }
    write(line);
    return answer(204);
  };
}
