// guard.mjs — the write boundary. Every request this skill sends passes checkRequest() first, before any cookie is
// attached. Reads (GET) may go to any www.amazon.es path except the deny-list. Writes (POST) may only go to the
// allowlisted basket and list endpoints. There is no code path for checkout, buying, addresses, payment, account
// security, subscriptions or Prime settings, and the deny-list below is the ONLY place those paths may be named
// (tests/scope.test.mjs fails the build otherwise).

import { SESSION_HOST } from "./session.mjs";

export class ScopeError extends Error {
  constructor(message) {
    super(message);
    this.code = "SCOPE";
  }
}

// BEGIN DENY-LIST — the only file region allowed to name these paths.
export const DENY_PATTERNS = [
  /\/checkout/i,
  /\/gp\/buy/i,
  /buy-now/i,
  /turbo-checkout/i,
  /\/a\/addresses/i,
  /\/cpe\//i,
  /\/ax\/account/i,
  /\/gp\/css\/account\/address/i,
  /\/ap\/(?!signin)/i,
  /one-?click/i,
  /\/gp\/primecentral/i,
  /\/prime\//i,
  /\/auto-deliveries/i,
  /\/gp\/subscribe-and-save/i,
  /\/yourmembershipsandsubscriptions/i,
  /\/mc\/pi/i,
  /handle-buy-box/i,
];
// Form fields that would turn an allowed POST into a forbidden action.
export const BODY_DENY =
  /proceedToRetailCheckout|submit\.buy-now|isBuyNow|placeYourOrder|turbo-checkout|one-?click/i;
// END DENY-LIST

// The only paths a POST may target (measured on amazon.es 2026-11-21). Anything else throws before the request is built.
// The product page's own buy-box form is NOT used: it posts to a handler that also serves the instant-purchase button.
export const POST_ALLOWLIST = [
  /^\/cart\/add-to-cart\/ref=[\w.-]+$/, // basket add (the cart-only add-to-basket endpoint)
  /^\/cart\/ref=[\w.-]+$/, // basket page form: delete one line
  /^\/hz\/wishlist\/addasin$/, // list add
  /^\/hz\/wishlist\/removeitem\/form$/, // list remove
];

export function isAllowedPostPath(path) {
  return POST_ALLOWLIST.some((re) => re.test(path));
}

export function isDenied(pathAndQuery) {
  return DENY_PATTERNS.some((re) => re.test(pathAndQuery));
}

/**
 * Validate one request. `url` is absolute or site-relative. Returns the normalized site-relative path+query.
 * Throws ScopeError for another host, a non-https scheme, a denied path, or a POST outside the allowlist.
 */
export function checkRequest(method, url) {
  const m = String(method || "GET").toUpperCase();
  let u;
  try {
    u = new URL(url, `https://${SESSION_HOST}`);
  } catch {
    throw new ScopeError(`unparseable URL`);
  }
  if (u.protocol !== "https:" || u.host !== SESSION_HOST || u.username || u.password || u.port) {
    throw new ScopeError(
      `refusing request to ${u.protocol}//${u.host}: only https://${SESSION_HOST}`,
    );
  }
  const rel = `${u.pathname}${u.search}`;
  if (isDenied(rel))
    throw new ScopeError(`refusing ${m} ${u.pathname}: outside this skill's scope`);
  if (m === "GET") return rel;
  if (m !== "POST") throw new ScopeError(`refusing method ${m}`);
  if (!isAllowedPostPath(u.pathname))
    throw new ScopeError(`refusing POST ${u.pathname}: not on the write allowlist`);
  return rel;
}

/** Reject a POST body that carries a field naming a forbidden action (a form can be re-pointed by a hidden input). */
export function checkPostBody(body) {
  const text =
    typeof body === "string"
      ? body
      : body instanceof URLSearchParams
        ? body.toString()
        : JSON.stringify(body ?? "");
  let decoded = text;
  try {
    decoded = decodeURIComponent(text.replace(/\+/g, " "));
  } catch {}
  if (isDenied(decoded) || BODY_DENY.test(decoded)) {
    throw new ScopeError("refusing POST body that names a checkout or account action");
  }
}
