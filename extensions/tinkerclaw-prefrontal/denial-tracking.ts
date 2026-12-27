// extensions/prefrontal/denial-tracking.ts
// FORK: Denial tracking — prevents infinite tool denial loops by escalating
// to user after N consecutive denials of the same tool type in one session.

export interface DenialTrackerConfig {
  limit: number;
}

// FORK 2026-12-22: counted per session. With one count per tool, denials in other chats made up a chat's three in a row,
// and an approval in another chat wiped them.
/** Counts are per chat and tool: one tracker serves every session of the gateway. */
export interface DenialTracker {
  recordDenial(toolName: string, sessionKey?: string): void;
  recordApproval(toolName: string, sessionKey?: string): void;
  shouldEscalate(toolName: string, sessionKey?: string): boolean;
  getEscalationMessage(toolName: string, sessionKey?: string): string;
  getCount(toolName: string, sessionKey?: string): number;
  /** Drops the counts of a session that has ended. */
  forgetSession(sessionKey: string): void;
}

/** Sessions remembered at once: a scheduled run never reports its end. The one denied least recently goes first. */
const MAX_TRACKED_SESSIONS = 512;

export function createDenialTracker(config: DenialTrackerConfig): DenialTracker {
  /** Session key, then tool name, to the denials in a row. */
  const counts = new Map<string, Map<string, number>>();

  function getCount(toolName: string, sessionKey = ""): number {
    return counts.get(sessionKey)?.get(toolName) ?? 0;
  }

  return {
    recordDenial(toolName: string, sessionKey = ""): void {
      const tools = counts.get(sessionKey) ?? new Map<string, number>();
      tools.set(toolName, (tools.get(toolName) ?? 0) + 1);
      // Re-insert so the map's order runs from least to most recently denied.
      counts.delete(sessionKey);
      counts.set(sessionKey, tools);
      if (counts.size > MAX_TRACKED_SESSIONS) {
        const oldest = counts.keys().next().value;
        if (oldest !== undefined) {
          counts.delete(oldest);
        }
      }
    },
    recordApproval(toolName: string, sessionKey = ""): void {
      counts.get(sessionKey)?.delete(toolName);
    },
    shouldEscalate(toolName: string, sessionKey?: string): boolean {
      return getCount(toolName, sessionKey) >= config.limit;
    },
    getEscalationMessage(toolName: string, sessionKey?: string): string {
      const count = getCount(toolName, sessionKey);
      return `Tool "${toolName}" has been denied ${count} consecutive times. Please ask the user for guidance before retrying.`;
    },
    getCount,
    forgetSession(sessionKey: string): void {
      counts.delete(sessionKey);
    },
  };
}
