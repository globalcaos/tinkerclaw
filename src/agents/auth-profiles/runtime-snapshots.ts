import { resolveAuthStorePath } from "./path-resolve.js";
import type { AuthProfileStore } from "./types.js";

const runtimeAuthStoreSnapshots = new Map<string, AuthProfileStore>();
let knownStorePaths: string[] = [];
/**
 * FORK 2026-12-22 (bug-log `secret-ref-login-loses-key`): what each reference to a secret store was resolved to when the
 * gateway last read its secrets. A login file holds only the reference, so a store that is read from its file again
 * takes the value from here. Without it every request asks the secret store, and fails while that is locked or away.
 */
const resolvedSecretRefs = new Map<string, string>();

function resolveRuntimeStoreKey(agentDir?: string): string {
  return resolveAuthStorePath(agentDir);
}

function cloneAuthProfileStore(store: AuthProfileStore): AuthProfileStore {
  return structuredClone(store);
}

export function getRuntimeAuthProfileStoreSnapshot(
  agentDir?: string,
): AuthProfileStore | undefined {
  const store = runtimeAuthStoreSnapshots.get(resolveRuntimeStoreKey(agentDir));
  return store ? cloneAuthProfileStore(store) : undefined;
}

export function hasRuntimeAuthProfileStoreSnapshot(agentDir?: string): boolean {
  return runtimeAuthStoreSnapshots.has(resolveRuntimeStoreKey(agentDir));
}

/**
 * FORK 2026-12-23: the login files that the gateway knows. At its start, and when the settings change, it reads those of
 * every agent in them. The copies above are dropped at each change of a login, this list is not.
 */
export function listRuntimeAuthProfileStorePaths(): string[] {
  return knownStorePaths;
}

export function hasAnyRuntimeAuthProfileStoreSource(agentDir?: string): boolean {
  const requestedStore = getRuntimeAuthProfileStoreSnapshot(agentDir);
  if (requestedStore && Object.keys(requestedStore.profiles).length > 0) {
    return true;
  }
  if (!agentDir) {
    return false;
  }
  const mainStore = getRuntimeAuthProfileStoreSnapshot();
  return Boolean(mainStore && Object.keys(mainStore.profiles).length > 0);
}

export function replaceRuntimeAuthProfileStoreSnapshots(
  entries: Array<{ agentDir?: string; store: AuthProfileStore }>,
): void {
  runtimeAuthStoreSnapshots.clear();
  for (const entry of entries) {
    runtimeAuthStoreSnapshots.set(
      resolveRuntimeStoreKey(entry.agentDir),
      cloneAuthProfileStore(entry.store),
    );
  }
  knownStorePaths = [...runtimeAuthStoreSnapshots.keys()];
}

export function clearRuntimeAuthProfileStoreSnapshots(): void {
  runtimeAuthStoreSnapshots.clear();
}

/** Called when a secrets snapshot is activated or dropped: its values take the place of the ones before. */
export function rememberResolvedSecretRefs(stores: AuthProfileStore[]): void {
  resolvedSecretRefs.clear();
  for (const credential of stores.flatMap((store) => Object.values(store.profiles))) {
    if (credential.type === "api_key" && credential.keyRef && credential.key) {
      resolvedSecretRefs.set(JSON.stringify(credential.keyRef), credential.key);
    }
    if (credential.type === "token" && credential.tokenRef && credential.token) {
      resolvedSecretRefs.set(JSON.stringify(credential.tokenRef), credential.token);
    }
  }
}

/** Puts the remembered values into a store that was read from its file; a new reference is resolved when it is used. */
export function fillResolvedSecretRefs(store: AuthProfileStore): AuthProfileStore {
  for (const credential of Object.values(store.profiles)) {
    if (credential.type !== "api_key" && credential.type !== "token") {
      continue;
    }
    const ref = credential.type === "api_key" ? credential.keyRef : credential.tokenRef;
    const value = ref && resolvedSecretRefs.get(JSON.stringify(ref));
    if (value) {
      Object.assign(credential, credential.type === "api_key" ? { key: value } : { token: value });
    }
  }
  return store;
}

export function setRuntimeAuthProfileStoreSnapshot(
  store: AuthProfileStore,
  agentDir?: string,
): void {
  runtimeAuthStoreSnapshots.set(resolveRuntimeStoreKey(agentDir), cloneAuthProfileStore(store));
}
