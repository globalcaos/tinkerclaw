// FORK 2026-12-01 — the master-slave contract, injected every turn of a chained chat.
//
// WHY (2026-12-01). The loop should run without the owner restating its rules each time: a chat with a
// slave loads the master-slave skill by itself. A chain is drawn on the page (right-click
// "Set conversation slave", or `slave-chat.py create`), and the page mirrors it to the desk file
// (~/.openclaw/data/tinker-ui-state.json, choice `loop:chains`). This reads that file on each turn of an
// interactive chat and returns one short block:
//   - the MASTER is told it has a slave and to load skill master-slave before it acts;
//   - the SLAVE is told who its master is and to run the independent parts of each order in parallel.
// Wake turns ("turn finished, continue") get it too: that is when a master reviews and sends.
//
// FAIL OPEN. No file, a corrupt file, no chain, no skill file: no block.
// The chain resolution mirrors src/gateway/tab-chain-contract.ts `resolveChains` (a tab's live key wins
// over the key snapshotted on link); a plugin cannot import the gateway's module.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ChainRole = { role: "master" | "slave"; partnerKey: string };

const fullKey = (key: string): string => (key.startsWith("agent:") ? key : `agent:main:${key}`);
const isKey = (key: unknown): key is string => typeof key === "string" && key.trim() !== "";

/** The chain this session is in, from the parsed desk state. Undefined when it is in none. */
export function chainRoleOf(state: unknown, sessionKey: string): ChainRole | undefined {
  if (!sessionKey) return undefined;
  const me = fullKey(sessionKey);
  const s = (state ?? {}) as { tabs?: unknown; choices?: Record<string, unknown> };
  const keyOfTab = new Map<string, string>();
  for (const t of Array.isArray(s.tabs) ? (s.tabs as Array<Record<string, unknown>>) : []) {
    if (typeof t?.id === "string" && isKey(t.sessionKey)) {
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
    const m = keyOfTab.get(c.master) ?? (isKey(c.masterKey) ? fullKey(c.masterKey) : "");
    const sl = keyOfTab.get(c.slave) ?? (isKey(c.slaveKey) ? fullKey(c.slaveKey) : "");
    if (m && sl && m === me) return { role: "master", partnerKey: sl };
    if (m && sl && sl === me) return { role: "slave", partnerKey: m };
  }
  return undefined;
}

export function defaultSkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.OPENCLAW_MASTER_SLAVE_SKILL ||
    path.join(os.homedir(), ".openclaw", "workspace", "skills", "master-slave", "SKILL.md")
  );
}

/** The block for this turn, or "" when the chat is in no chain. */
export function slaveContractBlock(role: ChainRole | undefined, skillPath: string): string {
  if (!role) return "";
  if (role.role === "master") {
    return [
      '<slave_contract role="master">',
      `This chat is the MASTER of a chained slave chat: ${role.partnerKey}.`,
      `Before you act on this turn, Read ${skillPath} (skill master-slave) and follow it: the slave runs one`,
      "tier below you, Thalamus sets its effort per order, every order is designed for parallel work, and you",
      "talk to it only through slave-chat.py. Do not ask the owner how to run the loop; the skill says.",
      "</slave_contract>",
    ].join("\n");
  }
  return [
    '<slave_contract role="slave">',
    `This chat is the SLAVE of the master chat ${role.partnerKey}. Each order from it is your task.`,
    "Run the independent parts of every order IN PARALLEL (Workflow fan-out, ORCA for disjoint files,",
    "background jobs), never one after another when they do not depend on each other. End with the report",
    "the order asks for, in the file it names. Questions go back to the master in that report, not to the owner.",
    "</slave_contract>",
  ].join("\n");
}

/** Read the desk file and build the block. Never throws. */
export function slaveContractFor(
  sessionKey: string,
  statePath: string = path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json"),
  skillPath: string = defaultSkillPath(),
): string {
  try {
    if (!fs.existsSync(skillPath)) return "";
    const role = chainRoleOf(JSON.parse(fs.readFileSync(statePath, "utf8")), sessionKey);
    return slaveContractBlock(role, skillPath);
  } catch {
    return "";
  }
}
