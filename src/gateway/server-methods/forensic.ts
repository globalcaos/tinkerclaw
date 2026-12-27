/* oxlint-disable typescript/no-explicit-any -- forensic introspection uses dynamic JSON structures */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STATE_DIR } from "../../config/paths.js";
import { dumpBaseName, isDumpFilename, readDumpByName } from "../../forensic/dump-file.js";
import {
  getLatestDump,
  getLatestResponses,
  getLatestRun,
  getDumpByIndex,
  getRunForSession,
  getDumpForSession,
  getDumpByIndexForSession,
  getResponseForSession,
} from "../../forensic/dump-writer.js";
import type { ForensicRunSummary } from "../../forensic/dump-writer.js";
import { withLedgerCompletion } from "../../forensic/llm-ledger.js";
import { isForensicMode, setForensicMode } from "../../forensic/mode.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

const DUMP_DIR = path.join(STATE_DIR, "forensic-dumps");

// ─── Model pricing (per 1M tokens, USD) ───
const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  "claude-opus-4": { input: 15, output: 75 },
  "claude-opus-4-5": { input: 15, output: 75 },
  "claude-sonnet-4": { input: 3, output: 15 },
  "claude-3-5-sonnet": { input: 3, output: 15 },
  "claude-3-5-haiku": { input: 0.8, output: 4 },
  "gemini-3-pro": { input: 1.25, output: 5 },
  "gemini-3.1-pro": { input: 1.25, output: 5 },
  "gemini-2-flash": { input: 0.1, output: 0.4 },
  "gemini-2-flash-lite": { input: 0.02, output: 0.08 },
  default: { input: 3, output: 15 },
};

function getModelPricing(model: string): { input: number; output: number } {
  const norm = (model ?? "").toLowerCase();
  for (const [key, p] of Object.entries(MODEL_PRICING)) {
    if (key !== "default" && norm.includes(key)) {
      return p;
    }
  }
  return MODEL_PRICING.default;
}

// ─── Anthropic API key (from auth-profiles) ───
function getAnthropicApiKey(): string | null {
  try {
    const authPath = path.join(
      os.homedir(),
      ".openclaw",
      "agents",
      "main",
      "agent",
      "auth-profiles.json",
    );
    const data = JSON.parse(fs.readFileSync(authPath, "utf-8"));
    const profile = data?.profiles?.["anthropic:api"];
    if (profile?.key) {
      return profile.key;
    }
  } catch {
    /* ignore */
  }
  return null;
}

// ─── Extract text from dump (promise-based wrapper around extractDetail) ───
function extractText(dump: any, component: string, key: string | undefined): string | null {
  let result: string | null = null;
  const fakeRespond: RespondFn = (ok, payload) => {
    if (ok && payload) {
      result = (payload as any).text ?? JSON.stringify(payload, null, 2);
    }
  };
  extractDetail(dump, component, key, fakeRespond);
  return result;
}

// ─── Call Anthropic Haiku for summarization (cheap + reliable) ───
// FORK 2026-05-31: was Gemini 2.0 Flash on the free `google:default` key, which
// exhausts its daily free-tier quota (HTTP 429) and silently kills every
// summarize button + double-click summary. Routed to Anthropic Haiku via the
// `anthropic:api` key — restores this handler's original "via Anthropic Haiku"
// intent and rides the same paid provider as the main session (~$0.001/call).
async function summarizeText(text: string): Promise<string> {
  const apiKey = getAnthropicApiKey();
  if (!apiKey) {
    throw new Error("No anthropic:api key in auth-profiles.json — summarize needs one");
  }

  // Truncate to ~60k chars (Haiku has a large context window)
  const truncated = text.length > 60_000 ? text.slice(0, 60_000) + "\n…[truncated]" : text;

  const requestBody = {
    model: "claude-haiku-4-5",
    max_tokens: 300,
    system:
      "Summarize the following content in 2-3 concise sentences. Focus on what it does and why it matters.",
    messages: [{ role: "user", content: truncated }],
  };
  const data = await withLedgerCompletion(
    {
      source: "completion:forensic-summarize",
      provider: "anthropic",
      model: requestBody.model,
      api: "anthropic-messages",
    },
    requestBody,
    async () => {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(requestBody),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Anthropic API ${res.status}: ${body.slice(0, 200)}`);
      }
      return (await res.json()) as any;
    },
  );
  const candidate = data?.content?.find(
    (b: { type?: string; text?: string }) => b?.type === "text",
  )?.text;
  return candidate ?? "(no summary returned)";
}

function safeDumpFilename(filename: unknown): string | null {
  if (typeof filename !== "string") {
    return null;
  }
  if (filename.includes("/") || filename.includes("..") || !isDumpFilename(filename)) {
    return null;
  }
  return filename;
}

// ─── Shared detail extraction (works on any dump object) ───
function extractDetail(dump: any, component: string, key: string | undefined, respond: Function) {
  if (component === "system_prompt") {
    if (key) {
      const section = (dump.system_prompt?.sections ?? []).find((s: any) => s.name === key);
      if (!section) {
        respond(false, undefined, { code: "NOT_FOUND", message: `Section "${key}" not found` });
        return;
      }
      respond(true, { name: section.name, text: section.text, chars: section.chars });
    } else {
      respond(true, {
        text: dump.system_prompt?.full_text ?? "",
        chars: dump.system_prompt?.chars ?? 0,
      });
    }
  } else if (component === "tools") {
    if (key) {
      const defs = dump.tools?.definitions ?? [];
      const tool = defs.find((t: any) => t.name === key);
      if (!tool) {
        respond(false, undefined, { code: "NOT_FOUND", message: `Tool "${key}" not found` });
        return;
      }
      const text = tool.schema_text || JSON.stringify(tool, null, 2);
      respond(true, { name: tool.name, text, chars: tool.schema_chars ?? 0 });
    } else {
      respond(true, {
        definitions: dump.tools?.definitions ?? [],
        count: dump.tools?.count ?? 0,
        chars: dump.tools?.chars ?? 0,
      });
    }
  } else if (component === "conversation_history") {
    const msgs = dump.conversation_history?.messages ?? [];
    if (key) {
      // key may be a numeric index or a role name
      const idx = parseInt(key, 10);
      if (!isNaN(idx) && idx >= 0 && idx < msgs.length) {
        const m = msgs[idx];
        const content = Array.isArray(m.content)
          ? m.content
              .map((b: any) => {
                if (b.type === "text") {
                  return b.text ?? "";
                }
                if (b.type === "tool_use") {
                  return `[tool_use: ${b.name ?? "?"}]\n${JSON.stringify(b.input ?? {}, null, 2)}`;
                }
                if (b.type === "tool_result") {
                  return `[tool_result: ${b.tool_use_id ?? "?"}]\n${typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "", null, 2)}`;
                }
                if (b.type === "thinking") {
                  return `[thinking]\n${b.thinking ?? b.text ?? ""}`;
                }
                return JSON.stringify(b, null, 2);
              })
              .join("\n\n")
          : typeof m.content === "string"
            ? m.content
            : JSON.stringify(m.content ?? "", null, 2);
        const chars = JSON.stringify(m).length;
        respond(true, { name: `${m.role ?? "?"}[${idx}]`, text: content, chars });
        return;
      }
      // Treat as role name
      const roleMsgs = msgs.filter((m: any) => m.role === key);
      if (roleMsgs.length === 0) {
        respond(false, undefined, { code: "NOT_FOUND", message: `No messages for role "${key}"` });
        return;
      }
      const parts = roleMsgs.map((m: any, i: number) => {
        const content = Array.isArray(m.content)
          ? m.content
              .map((b: any) => {
                if (b.type === "text") {
                  return b.text ?? "";
                }
                if (b.type === "tool_use") {
                  return `[tool_use: ${b.name ?? "?"}]\n${JSON.stringify(b.input ?? {}, null, 2)}`;
                }
                if (b.type === "tool_result") {
                  return `[tool_result: ${b.tool_use_id ?? "?"}]\n${typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "", null, 2)}`;
                }
                return JSON.stringify(b, null, 2);
              })
              .join("\n")
          : typeof m.content === "string"
            ? m.content
            : JSON.stringify(m.content ?? "", null, 2);
        return `── message ${i + 1} ──\n${content}`;
      });
      const text = parts.join("\n\n");
      const chars = dump.conversation_history?.by_role?.[key]?.chars ?? text.length;
      respond(true, { name: key, text, chars });
    } else {
      const byRole = dump.conversation_history?.by_role ?? {};
      const first = msgs[0] ?? null;
      const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
      const summary: any = {
        message_count: msgs.length,
        chars: dump.conversation_history?.chars ?? 0,
        by_role: byRole,
      };
      if (first) {
        const fc = Array.isArray(first.content) ? first.content : [];
        const ft = fc.find((b: any) => b.type === "text");
        summary.first_message = { role: first.role, preview: (ft?.text ?? "").slice(0, 200) };
      }
      if (last) {
        const lc = Array.isArray(last.content) ? last.content : [];
        const lt = lc.find((b: any) => b.type === "text");
        summary.last_message = { role: last.role, preview: (lt?.text ?? "").slice(0, 200) };
      }
      respond(true, summary);
    }
  } else if (component === "current_prompt") {
    respond(true, {
      text: dump.current_prompt?.text ?? "",
      chars: dump.current_prompt?.chars ?? 0,
    });
  } else {
    respond(false, undefined, {
      code: "INVALID_COMPONENT",
      message: `Unknown component "${component}"`,
    });
  }
}

// ─── Build slim version (strips large text fields for treemap layout) ───
function toSlim(dump: any): any {
  return {
    meta: dump.meta,
    system_prompt: {
      chars: dump.system_prompt?.chars ?? 0,
      sections: (dump.system_prompt?.sections ?? []).map((s: any) => ({
        name: s.name,
        chars: s.chars,
      })),
    },
    tools: {
      count: dump.tools?.count ?? 0,
      chars: dump.tools?.chars ?? 0,
      definitions: (dump.tools?.definitions ?? []).map((d: any) => ({
        name: d.name,
        schema_chars: d.schema_chars,
      })),
    },
    conversation_history: {
      message_count: dump.conversation_history?.message_count ?? 0,
      chars: dump.conversation_history?.chars ?? 0,
      by_role: dump.conversation_history?.by_role ?? {},
      messages_slim: (dump.conversation_history?.messages ?? []).map((m: any, i: number) => {
        const content = Array.isArray(m.content) ? m.content : [];
        const blocks = content.map((b: any) => b.type ?? "unknown");
        const chars = JSON.stringify(m).length;
        return { index: i, role: m.role ?? "unknown", blocks, chars };
      }),
    },
    current_prompt: {
      chars: dump.current_prompt?.chars ?? 0,
    },
    totals: dump.totals ?? {},
  };
}

// ─── Build slim run overview (for L0 treemap) ───
// FORK 2026-12-09 (bug id `forensic-run-whole-reads`): from the run's index alone; no call is read for it.
function toSlimRun(run: ForensicRunSummary): any {
  const firstTs = run.calls[0]?.timestamp ? new Date(run.calls[0].timestamp).getTime() : 0;
  return {
    runId: run.runId,
    callCount: run.calls.length,
    totalChars: run.calls.reduce((s, c) => s + c.chars, 0),
    estimatedTokens: run.calls.reduce((s, c) => s + c.tokens, 0),
    startedAt: run.startedAt,
    calls: run.calls.map((c, i) => {
      const ts = c.timestamp ? new Date(c.timestamp).getTime() : 0;
      return {
        index: i,
        model: c.model,
        provider: c.provider,
        timestamp: c.timestamp,
        totalChars: c.chars,
        estimatedTokens: c.tokens,
        deltaMsFromFirst: ts && firstTs ? ts - firstTs : 0,
      };
    }),
  };
}

/** The call nearest to `timestamp` (ms), within a minute; -1 for none. */
function callNear(run: ForensicRunSummary | null, timestamp: number): number {
  if (!run) {
    return -1;
  }
  let bestIdx = -1,
    bestDelta = Infinity;
  for (let i = 0; i < run.calls.length; i++) {
    const ts = new Date(run.calls[i]?.timestamp ?? "").getTime();
    const delta = Math.abs(ts - timestamp);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestIdx = i;
    }
  }
  return bestIdx >= 0 && bestDelta < 60_000 ? bestIdx : -1;
}

// ─── Build slim response data for treemap (groups content blocks by type) ───
function buildResponseSlim(content: any[]): any {
  const categories: { key: string; label: string; chars: number; count: number }[] = [];
  const buckets: Record<string, { label: string; chars: number; count: number }> = {};

  for (const block of content) {
    const type = block?.type ?? "unknown";
    let chars = 0;
    if (type === "text") {
      chars = (block.text ?? "").length;
    } else if (type === "thinking") {
      chars = (block.thinking ?? block.text ?? "").length;
    } else if (type === "tool_use") {
      const input = JSON.stringify(block.input ?? {}, null, 2);
      chars = (block.name ?? "").length + input.length;
    } else if (type === "tool_result") {
      const rt =
        typeof block.content === "string"
          ? block.content
          : JSON.stringify(block.content ?? "", null, 2);
      chars = rt.length;
    } else if (type === "redacted_thinking") {
      // Redacted thinking blocks contain large base64 data blobs — skip entirely.
      // The actual thinking content was captured pre-redaction in dumps when available.
      continue;
    } else {
      chars = JSON.stringify(block).length;
    }

    const label =
      type === "tool_use" ? "tool calls" : type === "tool_result" ? "tool results" : type;
    if (!buckets[type]) {
      buckets[type] = { label, chars: 0, count: 0 };
    }
    buckets[type].chars += chars;
    buckets[type].count++;
  }

  for (const [key, val] of Object.entries(buckets)) {
    categories.push({ key, ...val });
  }

  const totalChars = categories.reduce((s, c) => s + c.chars, 0);
  return { totalChars, categories };
}

export const forensicHandlers: GatewayRequestHandlers = {
  "forensic.setMode": async ({ params, respond }) => {
    const enabled = params?.enabled === true;
    setForensicMode(enabled);
    respond(true, { enabled: isForensicMode() });
  },
  "forensic.getMode": async ({ respond }) => {
    respond(true, { enabled: isForensicMode() });
  },

  // ─── Live (session-scoped) endpoints ───
  // FORK 2026-08-28 — this banner used to read "Live (in-memory) endpoints — no disk
  // I/O", sitting directly above a handler that triggered 0.97 GB of synchronous fs
  // calls. It was FALSE: `getRunForSession`/`getLatestRun` swept the entire
  // `forensic-sessions/` directory (3,269 files) on the first touch after every gateway
  // start — 11,658 / 11,172 / 11,132 / 14,612 ms of blocking, measured on four separate
  // starts. dump-writer.ts now reads at most ONE session file, lazily, for the key
  // actually requested; `getLatestRun()` touches no disk at all and returns null on a
  // cold LRU, which surfaces below as NO_DATA. Accurate statement: in-memory LRU, plus a
  // single-file read on a miss — never a directory scan.
  // FORK 2026-12-09: the LRU holds an index per chat log, and a call is read from the file by range when it is asked
  // for (bug id `forensic-run-whole-reads`); the run overview comes from the index alone.
  "forensic.getLive": async ({ params, respond }) => {
    const sk = typeof params?.sessionKey === "string" ? params.sessionKey : undefined;
    const dump = sk ? getDumpForSession(sk) : getLatestDump();
    if (!dump) {
      respond(false, undefined, {
        code: "NO_DATA",
        message: "No context captured yet. Send a message first.",
      });
      return;
    }
    const run = sk ? getRunForSession(sk) : getLatestRun();
    const result = toSlim(dump);
    if (run) {
      result._run = toSlimRun(run);
    }
    // Include pricing so the client can compute per-block costs
    const model = dump.meta?.model ?? "";
    result._pricing = getModelPricing(model);
    respond(true, result);
  },

  "forensic.getLiveDetail": async ({ params, respond }) => {
    const sk = typeof params?.sessionKey === "string" ? params.sessionKey : undefined;
    const callIndex = typeof params?.callIndex === "number" ? params.callIndex : undefined;
    const timestamp = typeof params?.timestamp === "number" ? params.timestamp : undefined;
    let dump: any;
    if (callIndex !== undefined) {
      dump = sk ? getDumpByIndexForSession(sk, callIndex) : getDumpByIndex(callIndex);
    } else if (timestamp !== undefined) {
      // Fuzzy match by timestamp — find the dump closest to the given ms
      const bestIdx = callNear(sk ? getRunForSession(sk) : getLatestRun(), timestamp);
      if (bestIdx >= 0) {
        dump = sk ? getDumpByIndexForSession(sk, bestIdx) : getDumpByIndex(bestIdx);
      }
    } else {
      dump = sk ? getDumpForSession(sk) : getLatestDump();
    }
    if (!dump) {
      respond(false, undefined, {
        code: "NO_DATA",
        message:
          callIndex !== undefined
            ? `No dump at call index ${callIndex}.`
            : "No context captured yet.",
      });
      return;
    }
    extractDetail(dump, params?.component as string, params?.key as string | undefined, respond);
  },

  // ─── Disk-based endpoints (for forensic mode archival browsing) ───
  "forensic.listDumps": async ({ respond }) => {
    try {
      if (!fs.existsSync(DUMP_DIR)) {
        respond(true, { dumps: [] });
        return;
      }
      // Plain `.json` or packed `.json.zst` (2026-12-24); while an old file is being packed both forms of one name
      // exist for a moment, so a name is listed once.
      const seen = new Set<string>();
      const files = fs
        .readdirSync(DUMP_DIR)
        .filter(isDumpFilename)
        .toSorted()
        .toReversed()
        .filter((f) => {
          const base = dumpBaseName(f);
          if (seen.has(base)) {
            return false;
          }
          seen.add(base);
          return true;
        })
        .slice(0, 20);

      const dumps = files.map((f) => {
        const base = dumpBaseName(f);
        const parts = base.split("_");
        const timestamp = parts[0] ?? "";
        const known = new Set(["anthropic", "google", "openai", "ollama"]);
        let providerIdx = -1;
        for (let i = parts.length - 1; i >= 1; i--) {
          if (known.has(parts[i])) {
            providerIdx = i;
            break;
          }
        }
        const provider = providerIdx >= 0 ? parts[providerIdx] : "";
        const model = providerIdx >= 0 ? parts.slice(providerIdx + 1).join("_") : "";
        const sessionKey = providerIdx >= 2 ? parts.slice(1, providerIdx).join("_") : "";
        return { filename: f, timestamp, sessionKey, provider, model };
      });

      respond(true, { dumps });
    } catch (e: any) {
      respond(false, undefined, { code: "READ_ERROR", message: e.message });
    }
  },

  "forensic.getDump": async ({ params, respond }) => {
    const filename = safeDumpFilename(params?.filename);
    if (!filename) {
      respond(false, undefined, { code: "INVALID_FILENAME", message: "Invalid filename" });
      return;
    }
    try {
      const raw = await readDumpByName(DUMP_DIR, filename);
      const dump = JSON.parse(raw);
      respond(true, toSlim(dump));
    } catch (e: any) {
      respond(false, undefined, { code: "READ_ERROR", message: e.message });
    }
  },

  "forensic.getDumpDetail": async ({ params, respond }) => {
    const filename = safeDumpFilename(params?.filename);
    if (!filename) {
      respond(false, undefined, { code: "INVALID_FILENAME", message: "Invalid filename" });
      return;
    }
    try {
      const raw = await readDumpByName(DUMP_DIR, filename);
      const dump = JSON.parse(raw);
      extractDetail(dump, params?.component as string, params?.key as string | undefined, respond);
    } catch (e: any) {
      respond(false, undefined, { code: "READ_ERROR", message: e.message });
    }
  },

  // ─── Get a specific call's slim dump ───
  "forensic.getCallLive": async ({ params, respond }) => {
    const sk = typeof params?.sessionKey === "string" ? params.sessionKey : undefined;
    const index = typeof params?.index === "number" ? params.index : -1;
    const dump = sk ? getDumpByIndexForSession(sk, index) : getDumpByIndex(index);
    if (!dump) {
      respond(false, undefined, { code: "NOT_FOUND", message: `No dump at call index ${index}.` });
      return;
    }
    const result = toSlim(dump);
    result._pricing = getModelPricing(dump.meta?.model ?? "");
    respond(true, result);
  },

  // ─── Summarize a context component or response via Anthropic Haiku ───
  "forensic.summarize": async ({ params, respond }) => {
    const sk = typeof params?.sessionKey === "string" ? params.sessionKey : undefined;
    const callIndex = typeof params?.callIndex === "number" ? params.callIndex : undefined;
    const timestamp = typeof params?.timestamp === "number" ? params.timestamp : undefined;
    const component = params?.component as string;

    // Resolve the run and dump index
    const run = sk ? getRunForSession(sk) : getLatestRun();
    let dumpIdx: number | undefined;
    if (callIndex !== undefined) {
      dumpIdx = callIndex;
    } else if (timestamp !== undefined && run) {
      const bestIdx = callNear(run, timestamp);
      if (bestIdx >= 0) {
        dumpIdx = bestIdx;
      }
    }

    // Handle response summarization
    if (component === "response") {
      const responses: any[] | null = sk ? getResponseForSession(sk) : getLatestResponses();
      if (!responses?.length) {
        respond(false, undefined, { code: "NO_DATA", message: "No response data for this call." });
        return;
      }
      const idx = dumpIdx ?? responses.length - 1;
      const content = responses[idx];
      if (!content || !Array.isArray(content) || content.length === 0) {
        respond(false, undefined, { code: "NO_DATA", message: "No response data at this index." });
        return;
      }
      const texts = content
        .map((b: any) => {
          if (b.type === "text") {
            return b.text ?? "";
          }
          if (b.type === "thinking") {
            return `[thinking] ${(b.thinking ?? b.text ?? "").slice(0, 2000)}`;
          }
          if (b.type === "tool_use") {
            return `[tool: ${b.name}] ${JSON.stringify(b.input ?? {}).slice(0, 1000)}`;
          }
          if (b.type === "tool_result") {
            const rt = typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "");
            return `[result] ${rt.slice(0, 1000)}`;
          }
          return "";
        })
        .filter(Boolean);
      const responseText = texts.join("\n\n");
      if (!responseText) {
        respond(false, undefined, { code: "EMPTY", message: "Response is empty." });
        return;
      }
      try {
        const summary = await summarizeText(responseText);
        respond(true, { summary });
      } catch (e: any) {
        respond(false, undefined, { code: "SUMMARIZE_ERROR", message: e.message });
      }
      return;
    }

    // Context component summarization
    const dump =
      dumpIdx !== undefined
        ? run
          ? sk
            ? getDumpByIndexForSession(sk, dumpIdx)
            : getDumpByIndex(dumpIdx)
          : undefined
        : sk
          ? getDumpForSession(sk)
          : getLatestDump();
    if (!dump) {
      respond(false, undefined, { code: "NO_DATA", message: "No context captured yet." });
      return;
    }
    const key = params?.key as string | undefined;
    const text = extractText(dump, component, key);
    if (text == null) {
      respond(false, undefined, {
        code: "NOT_FOUND",
        message: `Could not extract text for ${component}/${key ?? ""}`,
      });
      return;
    }
    try {
      const summary = await summarizeText(text);
      respond(true, { summary });
    } catch (e: any) {
      respond(false, undefined, { code: "SUMMARIZE_ERROR", message: e.message });
    }
  },

  // ─── Response treemap: per-call response data ───
  "forensic.getResponseLive": async ({ params, respond }) => {
    const sk = typeof params?.sessionKey === "string" ? params.sessionKey : undefined;
    const run = sk ? getRunForSession(sk) : getLatestRun();
    const responses: any[] | null = run
      ? sk
        ? getResponseForSession(sk)
        : getLatestResponses()
      : null;
    if (!run || !responses?.length) {
      respond(false, undefined, { code: "NO_DATA", message: "No response data yet." });
      return;
    }
    const calls = responses.map((content: any[], i: number) => {
      const slim = buildResponseSlim(content);
      const callModel = run.calls[i]?.model ?? "";
      return { index: i, model: callModel, ...slim };
    });
    // Use the LAST dump's model (most recent — reflects failover if any)
    const model = run.calls.at(-1)?.model || run.calls[0]?.model || "";
    respond(true, {
      runId: run.runId,
      callCount: calls.length,
      totalChars: calls.reduce((s: number, c: any) => s + c.totalChars, 0),
      calls,
      model,
      pricing: getModelPricing(model),
    });
  },

  "forensic.getResponseDetail": async ({ params, respond }) => {
    const sk = typeof params?.sessionKey === "string" ? params.sessionKey : undefined;
    const callIndex = typeof params?.callIndex === "number" ? params.callIndex : undefined;
    const responses: any[] | null = sk ? getResponseForSession(sk) : getLatestResponses();
    if (!responses?.length) {
      respond(false, undefined, { code: "NO_DATA", message: "No response data yet." });
      return;
    }
    const content = callIndex != null ? responses[callIndex] : responses[responses.length - 1];
    if (!content) {
      respond(false, undefined, {
        code: "NOT_FOUND",
        message: `No response at call index ${callIndex}.`,
      });
      return;
    }
    const totalChars = (content as any[]).reduce((s: number, b: any) => {
      if (b.type === "text") {
        return s + (b.text ?? "").length;
      }
      if (b.type === "thinking") {
        return s + (b.thinking ?? b.text ?? "").length;
      }
      if (b.type === "redacted_thinking") {
        return s;
      } // skip base64 data blobs
      if (b.type === "tool_use") {
        const input = JSON.stringify(b.input ?? {}, null, 2);
        return s + (b.name ?? "").length + input.length;
      }
      if (b.type === "tool_result") {
        const rt =
          typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "", null, 2);
        return s + rt.length;
      }
      return s + JSON.stringify(b).length;
    }, 0);
    respond(true, { content, totalChars });
  },
};
