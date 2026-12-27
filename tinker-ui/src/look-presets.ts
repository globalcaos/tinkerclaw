// "Whose look: Mine · Zen" (2026-12-22): the install offers whole looks by name (plugin config `look.presets`), and a
// reader moves between their own look and one of those in one press, and back. What this file keeps, per person:
// - `mine`: the reader's own choices, taken only at the moment they LEAVE Mine. Moving from one preset to another, or
//   changing a control while a preset is on, never overwrites it, so Mine always gives back exactly what they had
//   (only the notice, which no preset sets, stays as the reader left it).
// - `active`: the preset on now, null for Mine. Kept apart from the choices, so "(changed)" can be told.
// look.ts keeps the choices themselves and calls these when the "Whose look" row is pressed.
import {
  type LookChoices,
  type LookPreset,
  overlayChoices,
  readLookChoices,
  sameChoices,
  saveLookChoices,
} from "./look-settings.js";

export type PresetState = { active: string | null; mine: LookChoices | null };

export const NO_PRESET: PresetState = Object.freeze({ active: null, mine: null });

/** What a preset gives: its choices laid over the reader's own. The reader's notice choice stays theirs. */
export function presetChoices(mine: LookChoices, preset: LookPreset): LookChoices {
  return overlayChoices(mine, preset.choices, false);
}

/**
 * The press of one entry of the row: `id` a preset's id, or null for Mine. Pressing the preset that is on puts it back
 * as it came (the reader's changes inside it go); pressing Mine while on Mine changes nothing.
 */
export function choosePreset(p: {
  state: PresetState;
  current: LookChoices;
  id: string | null;
  presets: readonly LookPreset[];
}): { state: PresetState; choices: LookChoices } {
  const { state, current, id, presets } = p;
  if (id === null) {
    if (state.active === null) {
      return { state, choices: current };
    }
    if (!state.mine) {
      return { state: { active: null, mine: null }, choices: current };
    }
    // A preset never sets the notice (presetChoices), so one the reader switched while it was on stays as they left it.
    const back = { ...state.mine, notify: current.notify };
    return { state: { active: null, mine: back }, choices: back };
  }
  const preset = presets.find((x) => x.id === id);
  if (!preset) {
    return { state, choices: current };
  }
  const mine = state.active === null ? current : (state.mine ?? current);
  return { state: { active: id, mine }, choices: presetChoices(mine, preset) };
}

/**
 * What the row shows: the entry that is on, and whether a control was changed since. A preset the install no longer
 * offers reads as Mine, changed.
 */
export function whoseLook(
  state: PresetState,
  current: LookChoices,
  presets: readonly LookPreset[],
): { id: string | null; changed: boolean } {
  const preset = state.active === null ? null : presets.find((x) => x.id === state.active);
  if (preset) {
    return {
      id: preset.id,
      changed: !sameChoices(current, presetChoices(state.mine ?? current, preset)),
    };
  }
  if (state.active !== null) {
    return { id: null, changed: true };
  }
  return { id: null, changed: state.mine !== null && !sameChoices(current, state.mine) };
}

/** Where the snapshot and the preset on now are kept, beside the reader's own choices. */
export const presetKeys = (key: string) => ({ mine: `${key}.mine`, active: `${key}.preset` });

export function readPresetState(
  defaults: LookChoices,
  store: Pick<Storage, "getItem">,
  key: string | null,
): PresetState {
  if (key === null) {
    return NO_PRESET;
  }
  try {
    const keys = presetKeys(key);
    const active = store.getItem(keys.active);
    const mine =
      store.getItem(keys.mine) === null ? null : readLookChoices(defaults, store, keys.mine);
    return { active: active && /^[a-z0-9_-]{1,40}$/i.test(active) ? active : null, mine };
  } catch {
    return NO_PRESET;
  }
}

export function savePresetState(
  state: PresetState,
  defaults: LookChoices,
  store: Pick<Storage, "setItem" | "removeItem">,
  key: string | null,
): void {
  if (key === null) {
    return;
  }
  const keys = presetKeys(key);
  try {
    if (state.mine) {
      saveLookChoices(state.mine, defaults, store, keys.mine);
    } else {
      store.removeItem(keys.mine);
    }
    if (state.active) {
      store.setItem(keys.active, state.active);
    } else {
      store.removeItem(keys.active);
    }
  } catch {
    // Private window or full storage: it lasts until the page closes.
  }
}
