/**
 * The two lights at the window's bottom-left corner (2026-12-05, mega-chat phase 2). They replaced the top bar's
 * "● Connected" and the Jev chip: two circles and no words, each one's sentence in its hover.
 *
 * - The gateway lamp, the one that matters: a lit lamp in a small bezel. Green and steady while connected, amber and
 *   slowly pulsing while it connects or reconnects, red and unlit-looking once the outage has lasted past the fast
 *   re-dial minute.
 * - Jev's ring (jev-chip.ts), the extra: a thin hollow ring, so the two read as different kinds of thing.
 *
 * On the phone the host sits at the foot of the left drawer (phone/phone-mode.ts) and a tap shows a light's sentence
 * for a few seconds, since a phone has no hover.
 */

export type GatewayLampState = "connected" | "connecting" | "reconnecting" | "down";

export type GatewayFacts = {
  connected: boolean;
  /** This page load has completed a hello before: a dial now is a reconnect. */
  everConnected: boolean;
  /** When the current outage began; 0 while connected and before any dial has failed. */
  downSince: number;
  /** Dials made since the outage began. */
  tries: number;
  /** When the current connection's hello landed; 0 when unknown. */
  connectedSince: number;
  now: number;
};

/** app.ts re-dials every 0.5 s for the first minute of an outage (GW_FAST_REDIAL_WINDOW_MS); past it the lamp says down. */
export const GW_RECONNECT_WINDOW_MS = 60_000;

export type GatewayLamp = { state: GatewayLampState; hint: string };

/** HH:MM in the page's local time. */
export function clockOf(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) =>
    key in values ? String(values[key]) : whole,
  );

/** What the lamp shows for what the page knows about its socket. `t` puts the English in the page's language. */
export function gatewayLamp(
  f: GatewayFacts,
  t: (english: string) => string = (english) => english,
): GatewayLamp {
  if (f.connected) {
    return {
      state: "connected",
      hint:
        f.connectedSince > 0
          ? fill(t("Gateway: connected since {time}"), { time: clockOf(f.connectedSince) })
          : t("Gateway: connected"),
    };
  }
  if (f.downSince <= 0) {
    return { state: "connecting", hint: t("Gateway: connecting…") };
  }
  const n = Math.max(1, f.tries);
  if (f.now - f.downSince < GW_RECONNECT_WINDOW_MS) {
    return {
      state: "reconnecting",
      hint: fill(
        t(f.everConnected ? "Gateway: reconnecting, try {n}" : "Gateway: connecting, try {n}"),
        { n },
      ),
    };
  }
  return {
    state: "down",
    hint: `${fill(t("Gateway: no connection since {time}"), { time: clockOf(f.downSince) })}\n${t("Trying again every 2 s.")}`,
  };
}

export type StatusLights = {
  setGateway(lamp: GatewayLamp): void;
  /** The Jev ring's markup (jev-chip.ts renderJevRing); empty on a gateway without `jev.status`. */
  setJev(ringHtml: string): void;
};

/** How long a tapped light's sentence stays on the phone. */
export const SAY_MS = 3000;

export function mountStatusLights(
  host: HTMLElement,
  opts: {
    /** A tap shows the sentence only where there is no hover; default: the phone layout. */
    tapSays?: () => boolean;
    /** After each change, so an open tooltip follows (app.ts reanchorOpenHint + repaintOpenHint). */
    changed?: () => void;
  } = {},
): StatusLights {
  const doc = host.ownerDocument;
  const tapSays = opts.tapSays ?? (() => doc.body.classList.contains("phone"));
  host.innerHTML =
    '<span class="gw-lamp" id="gw-lamp" role="img"></span>' +
    '<span class="jev-ring-slot" id="jev-ring-slot"></span>' +
    '<span class="status-say" id="status-say" role="status" hidden></span>';
  const lamp = host.querySelector<HTMLElement>("#gw-lamp")!;
  const slot = host.querySelector<HTMLElement>("#jev-ring-slot")!;
  const say = host.querySelector<HTMLElement>("#status-say")!;
  let sayTimer: ReturnType<typeof setTimeout> | undefined;

  host.addEventListener("click", (ev) => {
    if (!tapSays()) {
      return;
    }
    const light = (ev.target as Element | null)?.closest<HTMLElement>("[data-hint]");
    if (!light || !host.contains(light) || !light.dataset.hint) {
      return;
    }
    say.textContent = light.dataset.hint;
    say.hidden = false;
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => {
      say.hidden = true;
    }, SAY_MS);
  });

  const lights: StatusLights = {
    setGateway(next) {
      lamp.dataset.gwState = next.state;
      lamp.dataset.hint = next.hint;
      lamp.setAttribute("aria-label", next.hint);
      opts.changed?.();
    },
    setJev(ringHtml) {
      if (slot.innerHTML === ringHtml) {
        return;
      }
      slot.innerHTML = ringHtml;
      opts.changed?.();
    },
  };
  lights.setGateway(
    gatewayLamp({
      connected: false,
      everConnected: false,
      downSince: 0,
      tries: 0,
      connectedSince: 0,
      now: Date.now(),
    }),
  );
  return lights;
}
