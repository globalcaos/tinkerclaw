import { BASE, TOUCH } from "./base.js";

// Reading choices kept per device (2026-11-21, need: the play speed and the view mode, continuous or
// not, remembered for the phone and the laptop separately). A touch screen is the phone, anything with a mouse is the laptop. Each choice is kept in this browser and on the server
// (server.py /api/prefs, state/prefs.json), so the Tinker frame, the tailnet door and the phone app,
// which each have their own browser storage, all start from the last choice made on that device.
export const DEVICE = TOUCH ? "phone" : "laptop";
const key = (k) => `reader.${DEVICE}.${k}`;
// Before 2026-11-21 the speed was one key for every device and the mode was kept on the phone only.
const OLD = { speed: "reader.speed", mode: TOUCH ? "reader.phoneMode" : null };

export function pref(k, fallback) {
  const v = localStorage.getItem(key(k)) ?? (OLD[k] && localStorage.getItem(OLD[k]));
  return v ?? fallback;
}

export function setPref(k, v) {
  v = String(v);
  if (pref(k) === v) return;
  try { localStorage.setItem(key(k), v); } catch (err) { console.error("[prefs] keeping", k, err); }
  fetch(BASE + `/api/prefs?device=${DEVICE}`, { method: "PUT", body: JSON.stringify({ [k]: v }) })
    .catch((err) => console.error("[prefs] saving", k, "on the server failed", err));
}

// The server's copy wins: it holds the last choice made on this device through any door.
export const prefsReady = fetch(BASE + `/api/prefs?device=${DEVICE}`)
  .then((r) => (r.ok ? r.json() : {}))
  .then((p) => { for (const [k, v] of Object.entries(p)) localStorage.setItem(key(k), String(v)); })
  .catch((err) => console.error("[prefs] loading from the server failed", err));
