// FORK 2026-12-03: the Secrets button in the left sidebar. It opens the keeper's own registry page in a new window,
// on the keeper's origin. Tinker never asks for a password, never shows a secret's name or value, never frames that
// page and passes nothing to it: no query, no session, no referrer, no opener.
//
// The address comes from the keeper at run time: `keeper.status` with `door: true` answers `keeperUp` and the Door's
// url (src/secret-keeper/door-address.ts on the gateway). The page is `<door url>/registry`. While the address is
// known the button is a real link, so hovering shows the address; when the keeper is down or has no page, the button
// says so in its hint and opens nothing.
//
// Pure module apart from applySecretsButton, which only sets attributes on the element it is given.

/** A lucide-style key, on the 24-unit line grid of the sidebar icons. */
const KEY_ICON =
  '<svg viewBox="0 0 24 24" style="stroke:#2dd4bf" aria-hidden="true">' +
  '<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/>' +
  '<path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></svg>';

export const SECRETS_HINT = "Secrets";
export const SECRETS_CHECKING = "Secrets — checking the keeper";
export const SECRETS_UNREACHABLE = "Secrets — keeper unreachable";
export const SECRETS_NO_PAGE = "Secrets — the keeper has no page";

/**
 * The button as it ships: no href, so it opens nothing until the keeper has answered. No data-tab, so the sidebar's
 * tab switcher ignores it. target and rel never change.
 */
export const SECRETS_BUTTON_HTML =
  `<a class="nav-btn" id="nav-secrets" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"` +
  ` role="link" aria-disabled="true" aria-label="${SECRETS_CHECKING}" data-hint="${SECRETS_CHECKING}">${KEY_ICON}</a>`;

export type SecretsButtonState =
  | { kind: "link"; href: string; hint: string }
  | { kind: "off"; hint: string };

const MAX_URL_LENGTH = 2048;
const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

/**
 * `<door url>/registry`, or null when the door url is not acceptable: https with no user name or password, plain http
 * only on 127.0.0.1 or localhost, and no query or fragment (nothing may ride along to the keeper's page).
 */
export function secretsPageUrl(door: unknown): string | null {
  if (typeof door !== "string" || !door.trim() || door.length > MAX_URL_LENGTH) {
    return null;
  }
  let u: URL;
  try {
    u = new URL(door.trim());
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || door.includes("?") || door.includes("#")) {
    return null;
  }
  const ok = u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(u.hostname));
  if (!ok) {
    return null;
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}/registry`;
}

/** The button's state from a `keeper.status` answer; null, an error or an older gateway mean "keeper unreachable". */
export function secretsButtonState(answer: unknown): SecretsButtonState {
  const a =
    answer && typeof answer === "object"
      ? (answer as { keeperUp?: unknown; door?: unknown })
      : null;
  if (!a || a.keeperUp !== true) {
    return { kind: "off", hint: SECRETS_UNREACHABLE };
  }
  const href = secretsPageUrl(a.door);
  return href ? { kind: "link", href, hint: SECRETS_HINT } : { kind: "off", hint: SECRETS_NO_PAGE };
}

/** Paints the state on the button: a real link, or no href at all (an anchor without href opens nothing). */
export function applySecretsButton(el: HTMLAnchorElement | null, state: SecretsButtonState): void {
  if (!el) {
    return;
  }
  el.target = "_blank";
  el.rel = "noopener noreferrer";
  el.setAttribute("referrerpolicy", "no-referrer");
  el.dataset.hint = state.hint;
  el.setAttribute("aria-label", state.hint);
  if (state.kind === "link") {
    el.href = state.href;
    el.removeAttribute("aria-disabled");
    el.style.opacity = "";
  } else {
    el.removeAttribute("href");
    el.setAttribute("aria-disabled", "true");
    el.style.opacity = "0.45";
  }
}
