/**
 * Jev's light: a thin ring at the window's bottom-left corner, beside the gateway lamp (status-lights.ts).
 * 2026-12-05 (mega-chat phase 2): the text chip of the top bar ("Jev: on", moved there from the composer 2026-10-22)
 * became this ring, with the words in its hover and in its accessible name.
 * It draws what the gateway's `jev.status` answers and follows its `jev.status` event; on a gateway without the method it
 * draws nothing, so an older gateway and this page stay exactly as they were. The status never carries the token.
 */
import { esc as escapeHtml } from "./amygdala-html.js";
import { clockOf } from "./status-lights.js";

/** Another judge stands in while Jev does not answer, so a held step neither waits forever nor goes unchecked. */
export type JevFallback = { active: boolean; judge?: string; since?: number };

export type JevView = {
  state: "dormant" | "unverified" | "armed" | "rejected";
  on: boolean;
  breakerOpen: boolean;
  line: string;
  tokenFile: string;
  tokenHelpUrl?: string;
  /** Optional on the wire: an older gateway never sends it, and then there is no stand-in. */
  fallback?: JevFallback;
};

const STATES = new Set(["dormant", "unverified", "armed", "rejected"]);

function parseFallback(raw: unknown): JevFallback | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.active !== "boolean") {
    return undefined;
  }
  return {
    active: r.active,
    ...(typeof r.judge === "string" && r.judge.trim() ? { judge: r.judge.trim() } : {}),
    ...(typeof r.since === "number" && Number.isFinite(r.since) && r.since > 0
      ? { since: r.since }
      : {}),
  };
}

export function parseJevStatus(raw: unknown): JevView | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== "string" || !STATES.has(r.state)) {
    return null;
  }
  if (typeof r.line !== "string" || r.line === "") {
    return null;
  }
  const fallback = parseFallback(r.fallback);
  return {
    state: r.state as JevView["state"],
    on: r.on === true,
    breakerOpen: r.breakerOpen === true,
    line: r.line,
    tokenFile: typeof r.tokenFile === "string" ? r.tokenFile : "",
    ...(typeof r.tokenHelpUrl === "string" ? { tokenHelpUrl: r.tokenHelpUrl } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

/** The ring's colour class and the short words the old chip showed (now its accessible name). */
export type JevRingLook = {
  cls: "on" | "checking" | "paused" | "off" | "refused";
  label: string;
};

export function jevRingLook(s: JevView): JevRingLook {
  if (s.state === "dormant") {
    return { cls: "off", label: "Jev: off — no token" };
  }
  if (s.state === "rejected") {
    return { cls: "refused", label: "Jev: off — token refused" };
  }
  if (s.breakerOpen) {
    return { cls: "paused", label: "Jev: on — paused" };
  }
  if (s.state === "unverified") {
    return { cls: "checking", label: "Jev: on — checking" };
  }
  return { cls: "on", label: "Jev: on" };
}

/** The hover: the stand-in first when there is one, then the gateway's line and where a token goes. */
export function jevHint(s: JevView): string {
  const fb = s.fallback?.active ? s.fallback : undefined;
  return [
    fb
      ? `Jev is not answering. ${fb.judge ?? "Sonnet"} judges in its place${fb.since ? ` since ${clockOf(fb.since)}` : ""}.`
      : "",
    s.line,
    s.state === "dormant" || s.state === "rejected"
      ? `Put the token in ${s.tokenFile} (no restart), or set TYPESAFE_API_KEY (needs a restart).`
      : "",
    s.tokenHelpUrl ? `Get a token: ${s.tokenHelpUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// An 8 px ring, 1.5 px stroke, drawn in an 8x8 box; the lower half-disc under it is the stand-in judge's colour.
const RING = '<circle class="jev-ring-line" cx="4" cy="4" r="3.25"/>';
const LOWER_HALF = '<path class="jev-ring-fill" d="M0.75 4A3.25 3.25 0 0 0 7.25 4Z"/>';

export function renderJevRing(s: JevView | null): string {
  if (!s) {
    return "";
  }
  const { cls, label } = jevRingLook(s);
  const fallback = s.fallback?.active === true;
  const hint = jevHint(s);
  const name = fallback ? `${label} — ${s.fallback?.judge ?? "Sonnet"} judges in its place` : label;
  return (
    `<span class="jev-ring jev-ring--${cls}${fallback ? " jev-ring--fallback" : ""}" id="jev-ring"` +
    ` data-jev-state="${s.state}" role="img" tabindex="0" aria-label="${escapeHtml(name)}"` +
    ` data-hint="${escapeHtml(hint)}">` +
    `<svg viewBox="0 0 8 8" aria-hidden="true">${fallback ? LOWER_HALF : ""}${RING}</svg></span>`
  );
}

export function createJevChip(deps: {
  req: (method: string) => Promise<unknown>;
  repaint: () => void;
}) {
  let view: JevView | null = null;
  return {
    html: () => renderJevRing(view),
    async onConnected(): Promise<void> {
      try {
        view = parseJevStatus(await deps.req("jev.status"));
      } catch {
        view = null; // a gateway without the method: the page stays as it was
      }
      deps.repaint();
    },
    onEvent(payload: unknown): void {
      const next = parseJevStatus(payload);
      if (!next) {
        return;
      }
      view = next;
      deps.repaint();
    },
  };
}
