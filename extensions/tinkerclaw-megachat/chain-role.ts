// Which end of a master-slave chain a session is, read from the parsed desk state (ui-state).
// Copied 2026-12-11 from extensions/tinkerclaw-prefrontal/slave-contract.ts (chainRoleOf), which stays the owner
// of the chain contract: the mega-chat plugin only needs this reading to warn when an area's root is also an end
// of a chain, and a plugin cannot import another plugin. Keep the two in step.

export type ChainRole = { role: "master" | "slave"; partnerKey: string };

const fullKey = (key: string): string => (key.startsWith("agent:") ? key : `agent:main:${key}`);

/** The chain this session is in, from the parsed desk state. Undefined when it is in none. */
export function chainRoleOf(state: unknown, sessionKey: string): ChainRole | undefined {
  if (!sessionKey) return undefined;
  const me = fullKey(sessionKey);
  const s = (state ?? {}) as { tabs?: unknown; choices?: Record<string, unknown> };
  const keyOfTab = new Map<string, string>();
  for (const t of Array.isArray(s.tabs) ? (s.tabs as Array<Record<string, unknown>>) : []) {
    if (typeof t?.id === "string" && typeof t.sessionKey === "string") {
      keyOfTab.set(t.id, fullKey(t.sessionKey));
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(String(s.choices?.["loop:chains"] ?? "[]"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw)) return undefined;
  for (const c of raw as Array<Record<string, unknown>>) {
    if (typeof c?.master !== "string" || typeof c?.slave !== "string") continue;
    const m =
      keyOfTab.get(c.master) ?? (typeof c.masterKey === "string" ? fullKey(c.masterKey) : "");
    const sl = keyOfTab.get(c.slave) ?? (typeof c.slaveKey === "string" ? fullKey(c.slaveKey) : "");
    if (m && sl && m === me) return { role: "master", partnerKey: sl };
    if (m && sl && sl === me) return { role: "slave", partnerKey: m };
  }
  return undefined;
}
