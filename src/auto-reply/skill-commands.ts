import fs from "node:fs";
import {
  listAgentIds,
  resolveAgentSkillsFilter,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope.js";
import { canExecRequestNode } from "../agents/exec-defaults.js";
import { buildWorkspaceSkillCommandSpecs, type SkillCommandSpec } from "../agents/skills.js";
import { getSkillsSnapshotVersion } from "../agents/skills/refresh-state.js";
import { isSkillsWatcherActive } from "../agents/skills/refresh.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logVerbose } from "../globals.js";
import { getRemoteSkillEligibility } from "../infra/skills-remote.js";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "../shared/string-coerce.js";
import { listReservedChatSlashCommandNames } from "./skill-commands-base.js";
export {
  listReservedChatSlashCommandNames,
  resolveSkillCommandInvocation,
} from "./skill-commands-base.js";

/**
 * FORK 2026-11-29 (perf/preflight): the list is kept between messages, as the session's skills
 * snapshot already is, instead of being rebuilt for every message that contains a "/".
 *
 * Building it reads and parses every SKILL.md of the workspace: 470 of the 502 ms of synchronous
 * work `resolveReplyDirectives` did in a Pi CPU profile (130 skills), and get-reply-directives
 * builds it for any message with a slash once model aliases are configured. A kept list is served
 * only while everything it was built from is unchanged: the same config object (a reload swaps
 * it), agent, skill filter and reserved command names, and the same skills snapshot version, which
 * the workspace's skills watcher bumps on any SKILL.md change under the skill roots, a config
 * change bumps, and a remote node change bumps. It is kept only when that watcher was already
 * running before the build, so no change can fall between the build and the watch. The one input
 * the version does not cover, a binary appearing on PATH that a skill requires, is the same blind
 * spot the skills snapshot has; it is picked up at the next bump.
 */
type SkillCommandsMemo = {
  cfg: OpenClawConfig;
  reserved: string;
  version: number;
  commands: SkillCommandSpec[];
};
const SKILL_COMMANDS_MEMO_MAX = 16;
const skillCommandsMemo = new Map<string, SkillCommandsMemo>();

export function listSkillCommandsForWorkspace(params: {
  workspaceDir: string;
  cfg: OpenClawConfig;
  agentId?: string;
  skillFilter?: string[];
}): SkillCommandSpec[] {
  const reservedNames = listReservedChatSlashCommandNames();
  const reserved = [...reservedNames].join("\u0000");
  const memoKey = JSON.stringify([
    params.workspaceDir.trim(),
    params.agentId ?? null,
    params.skillFilter ?? null,
  ]);
  const watched = isSkillsWatcherActive(params.workspaceDir);
  const version = getSkillsSnapshotVersion(params.workspaceDir.trim());
  const kept = watched ? skillCommandsMemo.get(memoKey) : undefined;
  if (kept && kept.cfg === params.cfg && kept.reserved === reserved && kept.version === version) {
    return [...kept.commands];
  }
  const commands = buildWorkspaceSkillCommandSpecs(params.workspaceDir, {
    config: params.cfg,
    agentId: params.agentId,
    skillFilter: params.skillFilter,
    eligibility: {
      remote: getRemoteSkillEligibility({
        advertiseExecNode: canExecRequestNode({
          cfg: params.cfg,
          agentId: params.agentId,
        }),
      }),
    },
    reservedNames,
  });
  if (watched) {
    skillCommandsMemo.delete(memoKey);
    skillCommandsMemo.set(memoKey, { cfg: params.cfg, reserved, version, commands });
    if (skillCommandsMemo.size > SKILL_COMMANDS_MEMO_MAX) {
      const oldest = skillCommandsMemo.keys().next().value;
      if (oldest !== undefined) {
        skillCommandsMemo.delete(oldest);
      }
    }
  }
  return [...commands];
}

/** Test-only: forget the kept skill command lists. */
export function resetSkillCommandsMemoForTest(): void {
  skillCommandsMemo.clear();
}

function dedupeBySkillName(commands: SkillCommandSpec[]): SkillCommandSpec[] {
  const seen = new Set<string>();
  const out: SkillCommandSpec[] = [];
  for (const cmd of commands) {
    const key = normalizeOptionalLowercaseString(cmd.skillName);
    if (key && seen.has(key)) {
      continue;
    }
    if (key) {
      seen.add(key);
    }
    out.push(cmd);
  }
  return out;
}

export function listSkillCommandsForAgents(params: {
  cfg: OpenClawConfig;
  agentIds?: string[];
}): SkillCommandSpec[] {
  const mergeSkillFilters = (existing?: string[], incoming?: string[]): string[] | undefined => {
    // undefined = no allowlist (unrestricted); [] = explicit empty allowlist (no skills).
    // If any agent is unrestricted for this workspace, keep command discovery unrestricted.
    if (existing === undefined || incoming === undefined) {
      return undefined;
    }
    // An empty allowlist contributes no skills but does not widen the merge to unrestricted.
    if (existing.length === 0) {
      return Array.from(new Set(incoming));
    }
    if (incoming.length === 0) {
      return Array.from(new Set(existing));
    }
    return Array.from(new Set([...existing, ...incoming]));
  };

  const agentIds = params.agentIds ?? listAgentIds(params.cfg);
  const used = listReservedChatSlashCommandNames();
  const entries: SkillCommandSpec[] = [];
  // Group by canonical workspace to avoid duplicate registration when multiple
  // agents share the same directory (#5717), while still honoring per-agent filters.
  const workspaceFilters = new Map<string, { workspaceDir: string; skillFilter?: string[] }>();
  for (const agentId of agentIds) {
    const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
    if (!fs.existsSync(workspaceDir)) {
      logVerbose(`Skipping agent "${agentId}": workspace does not exist: ${workspaceDir}`);
      continue;
    }
    let canonicalDir: string;
    try {
      canonicalDir = fs.realpathSync(workspaceDir);
    } catch {
      logVerbose(`Skipping agent "${agentId}": cannot resolve workspace: ${workspaceDir}`);
      continue;
    }
    const skillFilter = resolveAgentSkillsFilter(params.cfg, agentId);
    const existing = workspaceFilters.get(canonicalDir);
    if (existing) {
      existing.skillFilter = mergeSkillFilters(existing.skillFilter, skillFilter);
      continue;
    }
    workspaceFilters.set(canonicalDir, {
      workspaceDir,
      skillFilter,
    });
  }

  for (const { workspaceDir, skillFilter } of workspaceFilters.values()) {
    const commands = buildWorkspaceSkillCommandSpecs(workspaceDir, {
      config: params.cfg,
      skillFilter,
      eligibility: {
        remote: getRemoteSkillEligibility({
          advertiseExecNode: canExecRequestNode({
            cfg: params.cfg,
          }),
        }),
      },
      reservedNames: used,
    });
    for (const command of commands) {
      used.add(normalizeLowercaseStringOrEmpty(command.name));
      entries.push(command);
    }
  }
  return dedupeBySkillName(entries);
}

export const __testing = {
  dedupeBySkillName,
};
