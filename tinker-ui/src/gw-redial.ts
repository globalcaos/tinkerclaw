// FORK 2026-12-24 (phone offline ticket): how long the page waits before it dials the gateway again.
//
// Desktop: 0.5 s for the first minute of an outage (a restarting gateway listens again within seconds),
// then every 2 s, as since 2026-10-06. In the phone app that same rule dialled about 1,900 times an hour
// while the phone had no Tailscale, for hours on end. There the fast dials stop after 15 s (still longer
// than a gateway restart), and after that the wait is a quarter of the outage so far, from 2 s up to 60 s.
// A touch on the page, the network coming back and the app's own door check dial at once (app.ts).
export const GW_FAST_REDIAL_MS = 500;
export const GW_FAST_REDIAL_WINDOW_MS = 60_000;
export const GW_SLOW_REDIAL_MS = 2_000;
export const PHONE_FAST_REDIAL_WINDOW_MS = 15_000;
export const PHONE_MAX_REDIAL_MS = 60_000;

export function gwRedialDelayMs(downForMs: number, inPhoneApp: boolean): number {
  const down = Math.max(0, downForMs);
  if (!inPhoneApp) return down < GW_FAST_REDIAL_WINDOW_MS ? GW_FAST_REDIAL_MS : GW_SLOW_REDIAL_MS;
  if (down < PHONE_FAST_REDIAL_WINDOW_MS) return GW_FAST_REDIAL_MS;
  return Math.min(PHONE_MAX_REDIAL_MS, Math.max(GW_SLOW_REDIAL_MS, Math.round(down / 4)));
}
