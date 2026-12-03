/**
 * FORK 2026-11-29 — lazy entry fields for the split session store.
 *
 * PROBLEM (live Pi store, 2026-11-29): sessions.json was 12.6 MB for 520 entries, and 94.6 % of
 * it was two fields almost no reader touches: `systemPromptReport` (4.74 MB) and
 * `skillsSnapshot` (1.81 MB). Every reload parsed them, every default load deep-cloned them, and
 * every save stringified and rewrote them.
 *
 * FIX: the store keeps those two fields in content-addressed sidecars and the entry holds a ref.
 * On load the field becomes an accessor property: enumerable and configurable like a plain field,
 * so `entry.systemPromptReport`, spreads, `Object.keys`, `JSON.stringify` and `structuredClone`
 * of one entry still see the value. The sidecar is read only when something reads the field.
 *
 * SEMANTICS kept from the plain field:
 * - Each accessor hands out its OWN deep copy of the sidecar value (made on first read, then the
 *   same object on every later read), so a caller may mutate it exactly as before. The parsed
 *   sidecar itself is shared and never handed out.
 * - A shallow copy (`copySessionEntry`) shares the accessor's cell, like `{ ...entry }` shares
 *   the field's object. A deep clone (`cloneSessionStore`) gets a fresh cell.
 * - Assigning the field replaces the accessor with a plain data property.
 *
 * Code in this module never reads a lazy field to copy or persist an entry: it moves the
 * accessor, or reads its ref. Code elsewhere that spreads an entry gets a correct value and pays
 * one sidecar read for that entry.
 */

export type LazySessionEntryField = "systemPromptReport" | "skillsSnapshot";

export const LAZY_SESSION_ENTRY_FIELDS: readonly LazySessionEntryField[] = [
  "systemPromptReport",
  "skillsSnapshot",
];

type LazyCell = { done: boolean; value: unknown };

export type LazyFieldState = {
  readonly field: LazySessionEntryField;
  /** Content address of the sidecar. */
  readonly ref: string;
  /** The SHARED parsed sidecar value, or undefined when the sidecar is unusable. Never mutated. */
  readonly load: () => unknown;
  /** Shared by shallow copies; replaced by deep clones. */
  readonly cell: LazyCell;
};

const STATE_BY_GETTER = new WeakMap<object, LazyFieldState>();

function isLazyField(key: string): key is LazySessionEntryField {
  return key === "systemPromptReport" || key === "skillsSnapshot";
}

/** Counts sidecar materialisations; read by tests and the bench, never by production code. */
export const lazyFieldStats = { materialized: 0 };

export function createLazyFieldState(params: {
  field: LazySessionEntryField;
  ref: string;
  load: () => unknown;
}): LazyFieldState {
  return { ...params, cell: { done: false, value: undefined } };
}

/** Define `state.field` on `target` as a lazy accessor, keeping the key's position if it exists. */
export function installLazyField(target: object, state: LazyFieldState): void {
  const field = state.field;
  const get = function lazySessionEntryFieldGet(): unknown {
    const cell = state.cell;
    if (!cell.done) {
      const shared = state.load();
      cell.value = shared === undefined ? undefined : structuredClone(shared);
      cell.done = true;
      lazyFieldStats.materialized += 1;
    }
    return cell.value;
  };
  const set = function lazySessionEntryFieldSet(this: object, value: unknown): void {
    Object.defineProperty(this, field, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  };
  STATE_BY_GETTER.set(get, state);
  Object.defineProperty(target, field, { get, set, enumerable: true, configurable: true });
}

/** The lazy state behind `entry[field]`, or undefined when the field is a plain value or absent. */
export function getLazyFieldState(
  entry: object | undefined,
  field: LazySessionEntryField,
): LazyFieldState | undefined {
  if (!entry) {
    return undefined;
  }
  // Typed as a plain object: the getter is only a WeakMap key here, never called.
  const descriptor = Object.getOwnPropertyDescriptor(entry, field) as { get?: object } | undefined;
  const getter = descriptor?.get;
  return getter ? STATE_BY_GETTER.get(getter) : undefined;
}

/** True when the entry carries at least one lazy field (materialised or not). */
export function hasLazyFields(entry: object | undefined): boolean {
  return (
    getLazyFieldState(entry, "systemPromptReport") !== undefined ||
    getLazyFieldState(entry, "skillsSnapshot") !== undefined
  );
}

function defineData(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * `Object.assign`-like copy of `source`'s own enumerable keys onto `target` with spread
 * semantics (data properties, existing keys keep their position), except that a lazy field moves
 * as an accessor sharing its cell instead of being read.
 */
export function assignSessionEntryFields(target: object, source: object | undefined): void {
  if (!source) {
    return;
  }
  for (const key of Object.keys(source)) {
    if (isLazyField(key)) {
      const state = getLazyFieldState(source, key);
      if (state) {
        installLazyField(target, state);
        continue;
      }
    }
    defineData(target, key, (source as Record<string, unknown>)[key]);
  }
}

/** `{ ...entry }` that keeps lazy fields lazy (the copy shares their cells). */
export function copySessionEntry<T extends object>(entry: T): T {
  const out = {} as T;
  assignSessionEntryFields(out, entry);
  return out;
}

/**
 * The entry as plain data for a deep copy: lazy fields that were never read are left out (the
 * caller re-installs them), lazy fields that were read contribute their current value (it may
 * have been mutated in place).
 */
function plainViewForClone(entry: object): {
  plain: Record<string, unknown>;
  pending: LazyFieldState[] | null;
} {
  const plain: Record<string, unknown> = {};
  let pending: LazyFieldState[] | null = null;
  for (const key of Object.keys(entry)) {
    if (isLazyField(key)) {
      const state = getLazyFieldState(entry, key);
      if (state) {
        if (state.cell.done) {
          defineData(plain, key, state.cell.value);
        } else {
          (pending ??= []).push(state);
          // Keep the key's position: the accessor is installed over this placeholder.
          defineData(plain, key, undefined);
        }
        continue;
      }
    }
    defineData(plain, key, (entry as Record<string, unknown>)[key]);
  }
  return { plain, pending };
}

function reinstallPending(target: object, pending: LazyFieldState[] | null): void {
  if (!pending) {
    return;
  }
  for (const state of pending) {
    installLazyField(
      target,
      createLazyFieldState({ field: state.field, ref: state.ref, load: state.load }),
    );
  }
}

/** `structuredClone(entry)` that keeps unread lazy fields lazy (with a fresh cell). */
export function cloneSessionEntry<T extends object>(entry: T): T {
  if (!hasLazyFields(entry)) {
    return structuredClone(entry);
  }
  const { plain, pending } = plainViewForClone(entry);
  const out = structuredClone(plain) as T;
  reinstallPending(out, pending);
  return out;
}

/**
 * `structuredClone(store)` that keeps unread lazy fields lazy. One structuredClone over plain
 * views, so objects shared between entries stay shared in the copy, as before.
 */
export function cloneSessionStore<T extends object>(store: Record<string, T>): Record<string, T> {
  if (!Object.keys(store).some((key) => hasLazyFields(store[key]))) {
    // A store with no lazy field (single-file layout) takes exactly the old path.
    return structuredClone(store);
  }
  let anyLazy = false;
  const plainStore: Record<string, unknown> = {};
  const pendingByKey = new Map<string, LazyFieldState[]>();
  for (const key of Object.keys(store)) {
    const entry = store[key];
    if (!entry || typeof entry !== "object") {
      defineData(plainStore, key, entry);
      continue;
    }
    const { plain, pending } = plainViewForClone(entry);
    if (pending) {
      anyLazy = true;
      pendingByKey.set(key, pending);
    }
    defineData(plainStore, key, plain);
  }
  const out = structuredClone(plainStore) as Record<string, T>;
  if (anyLazy) {
    for (const [key, pending] of pendingByKey) {
      const target = out[key];
      if (target) {
        reinstallPending(target, pending);
      }
    }
  }
  return out;
}

/**
 * The entry as plain data for MEASURING its size without reading sidecars: an unread lazy field
 * stands in as its ref string, about what the split layout puts on disk for it.
 */
export function measurableSessionEntry(entry: object): object {
  if (!hasLazyFields(entry)) {
    return entry;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(entry)) {
    const state = isLazyField(key) ? getLazyFieldState(entry, key) : undefined;
    if (state && !state.cell.done) {
      defineData(out, `${key}Ref`, state.ref);
      continue;
    }
    defineData(out, key, state ? state.cell.value : (entry as Record<string, unknown>)[key]);
  }
  return out;
}

export function measurableSessionStore(store: Record<string, object>): Record<string, object> {
  let out: Record<string, object> | null = null;
  for (const key of Object.keys(store)) {
    const entry = store[key];
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const view = measurableSessionEntry(entry);
    if (view !== entry) {
      out ??= { ...store };
      out[key] = view;
    }
  }
  return out ?? store;
}
