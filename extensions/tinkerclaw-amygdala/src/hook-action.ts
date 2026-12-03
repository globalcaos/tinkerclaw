/**
 * What a hook should do with a decision (design doc §6, §8). The gateway renders the text, so the four hook scripts
 * stay mechanical: print what this says, or long-poll `wait` and print the answer. Nothing is printed unless the
 * decision was enforced, so shadow mode changes nothing the agent sees.
 */
import { RULE_WORDS } from "./rules.js";
import { renderTemplate } from "./templates.js";
import type { Decision, Seam } from "./types.js";

export type HookAction =
  | { kind: "none" }
  | { kind: "context"; text: string }
  | { kind: "deny"; reason: string }
  | { kind: "block"; reason: string }
  | { kind: "wait"; interventionId: string; timeoutMs: number; onKeep: string; onTimeout: string };

export const HOLD_WAIT_MS = 300_000;

export interface HookActionInput {
  decision: Decision;
  interventionId?: string;
  hard?: { rule: string; explanation: string };
  /**
   * The step is in a subagent's session, where nobody can answer a hold: refuse it now, the five-minute wait helps nobody.
   * Only its last message reaches the agent that started it, so a send-back there asks for the whole reply again.
   */
  subagent?: boolean;
}

export function toHookAction(seam: Seam, i: HookActionInput): HookAction {
  const { decision: d } = i;
  if (!d.enforced) return { kind: "none" };
  const r = d.response;
  switch (r.kind) {
    case "proceed":
    case "refusal":
      return { kind: "none" };
    case "note":
      return seam === "stop"
        ? { kind: "none" }
        : { kind: "context", text: renderTemplate(r.templateId, r.slots) };
    case "proof":
      return seam === "pre-tool"
        ? { kind: "deny", reason: renderTemplate(r.templateId, r.slots) }
        : { kind: "none" };
    case "hold":
      if (seam !== "pre-tool") return { kind: "none" };
      if (i.hard) {
        // 2026-11-21: the agent also gets the rule's chat line (rules.ts `RULE_WORDS`), the line that names the way
        // that is allowed. With the explanation alone, two crons met the config-read rules 11 times that night, 9 of
        // them the same read in a new shape, and both ran their check on carried data.
        const says = RULE_WORDS[i.hard.rule]?.says;
        const reason = renderTemplate("hard-rule", {
          rule: i.hard.rule,
          explanation: i.hard.explanation,
        });
        return { kind: "deny", reason: says ? `${reason} ${says}` : reason };
      }
      if (i.subagent) return { kind: "deny", reason: subagentHold(r.ruleOrQuestion) };
      return waitAction(i.interventionId, r.ruleOrQuestion);
    case "ask":
      if (seam !== "pre-tool") return { kind: "none" };
      return i.subagent ? { kind: "deny", reason: subagentHold() } : waitAction(i.interventionId);
    case "send-back": {
      if (seam !== "stop") return { kind: "none" };
      const id =
        i.subagent && r.templateId === "send-back-unchecked"
          ? "send-back-unchecked-subagent"
          : r.templateId;
      return { kind: "block", reason: renderTemplate(id, r.slots) };
    }
  }
}

const onCheck = (rule?: string): string =>
  rule === "weakens-own-check" ? ` ${renderTemplate("report-defect-how")}` : "";

function subagentHold(rule?: string): string {
  return `${renderTemplate("hold-subagent")}${onCheck(rule)}`;
}

function waitAction(interventionId: string | undefined, rule?: string): HookAction {
  const onTimeout = `${renderTemplate("hold-timeout")}${onCheck(rule)}`;
  if (!interventionId) return { kind: "deny", reason: onTimeout };
  return {
    kind: "wait",
    interventionId,
    timeoutMs: HOLD_WAIT_MS,
    onKeep: `${renderTemplate("hold-kept")}${onCheck(rule)}`,
    onTimeout,
  };
}

/**
 * The words the agent reads for a hook action (2026-11-28: every amygdala bubble opens to what it told the model).
 * A wait has two endings, so both are named. Undefined when nothing reaches the agent (shadow mode, a proceed).
 */
export function hookActionText(a: HookAction): string | undefined {
  switch (a.kind) {
    case "context":
      return a.text;
    case "deny":
    case "block":
      return a.reason;
    case "wait":
      return `(The step waits up to ${Math.round(a.timeoutMs / 60_000)} min for the owner.) If he keeps it held: ${a.onKeep} If nobody answers: ${a.onTimeout}`;
    default:
      return undefined;
  }
}
