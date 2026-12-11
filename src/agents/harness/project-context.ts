// FORK 2026-12-08 (offload v2, lane G) — persona parity for agent harnesses.
//
// A GPT turn on the codex app-server harness used to get the overlay, the extra system prompt and
// the skills, but none of the workspace bootstrap files (AGENTS.md, SOUL.md, TOOLS.md,
// IDENTITY.md, USER.md, MEMORY.md, …) that the embedded system prompt carries, so the same model
// answered as a different agent depending on the runtime. This renders those files through the SAME
// owners the embedded prompt uses: `resolveBootstrapContextForRun` (which files, hook overrides,
// per-file and total caps from config) and `buildProjectContextPromptSections` (order, headings,
// SOUL.md line). Nothing here picks files or caps of its own.

import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveBootstrapContextForRun,
  resolveContextInjectionMode,
  type BootstrapContextMode,
  type BootstrapContextRunKind,
} from "../bootstrap-files.js";
import { withoutBootstrapContextFile } from "../embedded-agent-runner/run/attempt-bootstrap-routing.js";
import { buildProjectContextPromptSections } from "../system-prompt.js";

export type HarnessProjectContextParams = {
  workspaceDir: string;
  config?: OpenClawConfig;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  contextMode?: BootstrapContextMode;
  runKind?: BootstrapContextRunKind;
  /** A provider probe (`modelRun`) or `promptMode: "none"`: no workspace context, as embedded. */
  rawModelRun?: boolean;
  warn?: (message: string) => void;
};

/**
 * The project context block for a harness's own instructions, or undefined when there is none.
 * `agents.defaults.contextInjection: "never"` and raw model runs get none, as on the embedded path.
 * Unlike the embedded path, `continuation-skip` still sends the files: the harness sends the
 * thread's developer instructions on every thread start and resume (thread-lifecycle.ts), so
 * skipping the files on later turns would send instructions without the persona rather than save
 * tokens.
 */
export async function buildHarnessProjectContextPrompt(
  params: HarnessProjectContextParams,
): Promise<string | undefined> {
  if (params.rawModelRun || resolveContextInjectionMode(params.config) === "never") {
    return undefined;
  }
  const { contextFiles } = await resolveBootstrapContextForRun({
    workspaceDir: params.workspaceDir,
    config: params.config,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.agentId,
    contextMode: params.contextMode,
    runKind: params.runKind,
    warn: params.warn,
  });
  const sections = buildProjectContextPromptSections(withoutBootstrapContextFile(contextFiles));
  // Joined as buildAgentSystemPrompt joins its lines (empty lines dropped), so the text is the same.
  const text = [...sections.stable, ...sections.dynamic].filter(Boolean).join("\n");
  return text || undefined;
}
