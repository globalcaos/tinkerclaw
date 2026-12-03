import type { SessionEntry, SessionSkillSnapshot, SessionSystemPromptReport } from "./types.js";

/**
 * Synthetic session stores with the live Pi store's shape (2026-11-29,
 * `evidence/session-store-shape.txt`): 520 entries, `systemPromptReport` ~9.1 KB each,
 * `skillsSnapshot` shared by many entries, 390 entries marked deleted of which 328 were not updated
 * for over 30 days, key kinds tinker 450 / whatsapp 24 / dashboard 17 / fractal 15 / subagent 7 /
 * other 7. All content is invented.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function word(next: () => number, length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += alphabet[Math.floor(next() * alphabet.length)];
  }
  return out;
}

export function makePromptReport(seed: number, sessionKey: string): SessionSystemPromptReport {
  const next = rng(seed);
  return {
    source: "run",
    generatedAt: 1_760_000_000_000 + seed * 1000,
    sessionId: `s-${seed}`,
    sessionKey,
    provider: "claude-cli",
    model: "claude-sonnet-4-6",
    workspaceDir: "/home/user/workspace",
    bootstrapMaxChars: 60_000,
    bootstrapTotalMaxChars: 60_000,
    bootstrapTruncation: {
      warningMode: "once",
      warningShown: seed % 3 === 0,
      warningSignaturesSeen: [`sig-${seed % 7}`],
      truncatedFiles: 0,
      nearLimitFiles: seed % 2,
      totalNearLimit: false,
    },
    sandbox: { mode: "off", sandboxed: false },
    systemPrompt: {
      chars: 40_000 + seed,
      projectContextChars: 30_000,
      nonProjectContextChars: 10_000,
    },
    injectedWorkspaceFiles: Array.from({ length: 8 }, (_, i) => ({
      name: `${word(next, 8).toUpperCase()}.md`,
      path: `/home/user/workspace/${word(next, 10)}/${word(next, 8)}.md`,
      missing: false,
      rawChars: Math.floor(next() * 20_000),
      injectedChars: Math.floor(next() * 20_000),
      truncated: i === 0 && seed % 5 === 0,
    })),
    skills: {
      promptChars: 8_000,
      entries: Array.from({ length: 80 }, () => ({
        name: `${word(next, 6)}-${word(next, 7)}`,
        blockChars: Math.floor(next() * 900),
      })),
    },
    tools: {
      listChars: 0,
      schemaChars: 50_000,
      entries: Array.from({ length: 50 }, () => ({
        name: `${word(next, 5)}_${word(next, 8)}`,
        summaryChars: Math.floor(next() * 300),
        schemaChars: Math.floor(next() * 3000),
        propertiesCount: Math.floor(next() * 9),
      })),
    },
  };
}

export function makeSkillsSnapshot(variant: number): SessionSkillSnapshot {
  const next = rng(10_000 + variant);
  const names = Array.from({ length: 90 }, () => `${word(next, 6)}-${word(next, 6)}`);
  return {
    prompt: names.map((name) => `<skill name="${name}">${word(next, 70)}</skill>`).join("\n"),
    skills: names.map((name, i) =>
      i % 4 === 0 ? { name, primaryEnv: `${name.toUpperCase().replace("-", "_")}_KEY` } : { name },
    ),
    skillFilter: variant % 2 === 0 ? undefined : names.slice(0, 20),
    resolvedSkills: names.map((name) => ({
      name,
      description: word(next, 120),
      filePath: `/home/user/skills/${name}/SKILL.md`,
      baseDir: `/home/user/skills/${name}`,
      source: "user",
      disableModelInvocation: false,
    })) as unknown as SessionSkillSnapshot["resolvedSkills"],
    version: 1_000 + variant,
  };
}

const KIND_PLAN: Array<[string, number]> = [
  ["tinker", 450],
  ["whatsapp", 24],
  ["dashboard", 17],
  ["fractal", 15],
  ["subagent", 7],
  ["fractal-reflection", 3],
  ["explicit", 3],
  ["main", 1],
];

function keyFor(kind: string, i: number): string {
  if (kind === "main") {
    return "agent:main:main";
  }
  return `agent:main:${kind}:${i.toString(16).padStart(8, "0")}-c0de-4a11-9b0e-${i
    .toString(16)
    .padStart(12, "0")}`;
}

export type PiShapedStoreOptions = {
  entries?: number;
  /** Entries marked deleted and idle > 30 days. */
  idleDeleted?: number;
  /** Entries marked deleted within the last 30 days. */
  recentDeleted?: number;
  distinctSnapshots?: number;
  nowMs?: number;
};

/** An in-memory store (plain values, as the base code holds it) with the Pi's shape. */
export function buildPiShapedStore(opts: PiShapedStoreOptions = {}): Record<string, SessionEntry> {
  const total = opts.entries ?? 520;
  const idleDeleted = opts.idleDeleted ?? 328;
  const recentDeleted = opts.recentDeleted ?? 62;
  const distinct = opts.distinctSnapshots ?? 26;
  const nowMs = opts.nowMs ?? Date.now();
  const snapshots = Array.from({ length: distinct }, (_, i) => makeSkillsSnapshot(i));
  const kinds: string[] = [];
  for (const [kind, count] of KIND_PLAN) {
    for (let i = 0; i < count; i += 1) {
      kinds.push(kind);
    }
  }
  const store: Record<string, SessionEntry> = {};
  for (let i = 0; i < total; i += 1) {
    const next = rng(i + 1);
    const kind = kinds[(i * 7) % kinds.length] ?? "tinker";
    const key = kind === "main" && store["agent:main:main"] ? keyFor("tinker", i) : keyFor(kind, i);
    let updatedAt: number;
    let deletedAt: number | undefined;
    if (i < idleDeleted) {
      updatedAt = nowMs - (31 + Math.floor(next() * 300)) * DAY_MS;
      deletedAt = updatedAt + 60_000;
    } else if (i < idleDeleted + recentDeleted) {
      updatedAt = nowMs - (1 + Math.floor(next() * 28)) * DAY_MS;
      deletedAt = updatedAt + 300_000;
    } else {
      updatedAt = nowMs - Math.floor(next() * 29 * DAY_MS);
    }
    const sessionId = `${i.toString(16).padStart(8, "0")}-5e55-4d00-8000-${i.toString(16).padStart(12, "0")}`;
    const entry: SessionEntry = {
      sessionId,
      updatedAt,
      sessionStartedAt: updatedAt - 3_600_000,
      sessionFile: `/home/user/.openclaw/agents/main/sessions/${sessionId}.jsonl`,
      cookiePhrase: `${word(next, 6)} ${word(next, 5)} ${word(next, 7)}`,
      cookiePhraseUserSet: i % 3 === 0,
      chatType: "direct",
      model: "claude-sonnet-4-6",
      modelProvider: "claude-cli",
      contextTokens: 200_000,
      totalTokens: Math.floor(next() * 150_000),
      inputTokens: Math.floor(next() * 100_000),
      outputTokens: Math.floor(next() * 20_000),
      origin: { label: `chat ${i}`, provider: "webchat", surface: "tinker", chatType: "direct" },
      deliveryContext: { channel: "webchat", to: `tab-${i}` },
      lastChannel: "webchat",
      lastTo: `tab-${i}`,
      ...(i % 9 === 0
        ? {
            compactionCheckpoints: [
              {
                checkpointId: `cp-${i}`,
                sessionKey: key,
                sessionId,
                createdAt: updatedAt - 1000,
                reason: "manual",
                tokensBefore: 120_000,
                tokensAfter: 30_000,
                summary: word(next, 900),
                firstKeptEntryId: `e-${i}`,
                preCompaction: { sessionId, leafId: `l-${i}` },
                postCompaction: { sessionId },
              },
            ],
          }
        : {}),
      skillsSnapshot: snapshots[i % distinct],
      systemPromptReport: makePromptReport(i + 1, key),
      ...(deletedAt !== undefined ? { deletedAt } : {}),
    } as SessionEntry;
    store[key] = entry;
  }
  return store;
}
