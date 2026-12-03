/**
 * FORK 2026-11-29 (perf/preflight): reads shared by every check inside ONE synchronous tool build.
 *
 * `createOpenClawTools` asks "does provider X have credentials?" once per candidate provider of each
 * media tool (image, video and music generation, image and PDF understanding): about a hundred
 * questions per turn. Each answer rebuilt the same two things from scratch:
 *   - the auth profile store with every plugin's external profiles overlaid (ensureAuthProfileStore),
 *   - the provider -> env-var candidate map, read from the plugin manifest registry (resolveEnvApiKey).
 * On a 12-call bench of the real factory with the fork's 34 plugins, those two were 69% of the build
 * (650 + 247 of 1,347 ms), and `wrap-openclaw-tools`, which is this call, is 1.2 s of every turn on
 * the Pi.
 *
 * Inside a scope each is computed once per distinct input and shared. A scope lives for the
 * synchronous call that opened it and nothing else: it is cleared in `finally` before control returns,
 * so no answer outlives the build, and no other code can run while it is open (a synchronous call
 * cannot interleave). If the callback were async, only its synchronous prefix would see the scope.
 * Outside a scope every lookup computes as before.
 *
 * What would change this: a caller that MUTATES the store or map it gets back during a build would
 * now be seen by later checks in the same build. None does today (the readers only list profiles and
 * look up env names); the base auth store is already a shared cached object.
 */
type Scope = Map<string, Array<{ inputs: readonly unknown[]; value: unknown }>>;

// On globalThis, not in a module variable: plugins reach these lookups through the plugin SDK, which a
// build can place in another chunk and a dev loader (jiti) in another module instance. A module-local
// scope was invisible to them (measured: 125 -> 108 ms instead of the expected cut). Same pattern as
// plugin-snapshot-generation.ts and the active plugin registry.
const SCOPE_KEY = Symbol.for("openclaw.toolBuildReadScope");
type ScopeHolder = typeof globalThis & { [SCOPE_KEY]?: Scope };
const holder = globalThis as ScopeHolder;

/** Runs `fn` with a read scope; a nested call reuses the scope that is already open. */
export function withToolBuildReadScope<T>(fn: () => T): T {
  if (holder[SCOPE_KEY]) {
    return fn();
  }
  holder[SCOPE_KEY] = new Map();
  try {
    return fn();
  } finally {
    holder[SCOPE_KEY] = undefined;
  }
}

/**
 * `compute()` once per scope for the same `namespace` and inputs (compared by identity, `Object.is`);
 * with no scope open, always `compute()`.
 */
export function scopedToolBuildRead<T>(
  namespace: string,
  inputs: readonly unknown[],
  compute: () => T,
): T {
  const scope = holder[SCOPE_KEY];
  if (!scope) {
    return compute();
  }
  let entries = scope.get(namespace);
  if (!entries) {
    entries = [];
    scope.set(namespace, entries);
  }
  for (const entry of entries) {
    if (
      entry.inputs.length === inputs.length &&
      entry.inputs.every((value, index) => Object.is(value, inputs[index]))
    ) {
      return entry.value as T;
    }
  }
  const value = compute();
  entries.push({ inputs, value });
  return value;
}

/** Test-only: whether a scope is open. */
export function isToolBuildReadScopeOpenForTest(): boolean {
  return holder[SCOPE_KEY] !== undefined;
}
