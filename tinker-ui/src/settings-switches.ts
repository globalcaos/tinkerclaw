// The two on/off switches of the ⚙ card (settings-button.ts): the voice and the fractal reflection. Until 2026-12-05
// they were the 🔊 and 🌿 of the top bar, and the 🔊 held the voice's state as its own `tb-active` class, which the
// voice queue read. Both moved into the card (bible §5.88), so their state lives here and every reader asks this module.
import { getFlag, setFlag } from "./panels/ui-state.js";
import type { SettingsSwitch } from "./settings-button.js";

// ── the voice (bible §5.36): whether Jarvis reads the chats aloud ──
// The gateway keeps it (/tinker/api/jarvis-mute, `{ muted }`), so it outlives a reload and every open page reads the
// same answer.

export const VOICE_MUTE_API = "/tinker/api/jarvis-mute";

export type VoiceSwitch = {
  on: () => boolean;
  /** Resolves false when the gateway did not keep it; the page still does as it was told, as the 🔊 did. */
  set: (on: boolean) => Promise<boolean>;
};

export function startVoiceSwitch(deps: {
  fetch: typeof fetch;
  headers: () => Record<string, string>;
  /** Off means quiet now, not after the line being read (2026-12-01). */
  silence: () => void;
  /** After every change of state, so whatever shows it can show it again. */
  changed: () => void;
}): VoiceSwitch {
  // On until the gateway answers, as the 🔊 shipped.
  let on = true;
  const take = (next: boolean) => {
    on = next;
    deps.changed();
  };
  const read = (r: Response) =>
    r.ok ? (r.json() as Promise<{ muted: boolean }>) : Promise.reject(new Error(`${r.status}`));
  void deps
    .fetch(VOICE_MUTE_API, { headers: deps.headers() })
    .then(read)
    .then((d) => take(!d.muted))
    .catch(() => {});
  return {
    on: () => on,
    set: (next) => {
      take(next);
      if (!next) {
        deps.silence();
      }
      return deps
        .fetch(VOICE_MUTE_API, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...deps.headers() },
          body: JSON.stringify({ muted: !next }),
        })
        .then(read)
        .then((d) => {
          take(!d.muted);
          return true;
        })
        .catch(() => false);
    },
  };
}

export function voiceSettingsSwitch(voice: VoiceSwitch): SettingsSwitch {
  return { id: "settings-voice", icon: "🔊", label: "Voice", on: voice.on, set: voice.set };
}

// ── the fractal reflection: whether a reflection turn follows each answer (fractal-turn.ts) ──
// The ui-state flag the 🌿 wrote, default on, so the choice already made carries over. It loads where even reaching
// localStorage can throw (SecurityError), hence the catches.

const FRACTAL_FLAG = "topbar:fractal";
/** The choice made while storage refused it: it holds until the page closes. */
let fractalUnkept: boolean | null = null;

export function fractalOn(): boolean {
  try {
    return getFlag(FRACTAL_FLAG, true);
  } catch {
    return fractalUnkept ?? true;
  }
}

export function setFractalOn(on: boolean): void {
  try {
    setFlag(FRACTAL_FLAG, on, true);
  } catch {
    fractalUnkept = on;
  }
}

export const FRACTAL_SETTINGS_SWITCH: SettingsSwitch = {
  id: "settings-fractal",
  icon: "🌿",
  label: "Fractal reflection",
  on: fractalOn,
  set: setFractalOn,
};

// ── the area tabs (bible §5.88, mega-chat phase 2): one two-line tab per area of focus instead of one per chat ──
// The state is the area book's `on` (areas.ts), kept in the desk file like the rest of the book; the page owns it and
// passes its reader and writer in.

export function areaTabsSettingsSwitch(book: {
  on: () => boolean;
  set: (on: boolean) => void;
}): SettingsSwitch {
  return { id: "settings-areas", icon: "🗂️", label: "Area tabs", on: book.on, set: book.set };
}
