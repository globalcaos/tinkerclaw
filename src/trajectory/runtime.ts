import fs from "node:fs";
import path from "node:path";
import {
  finishDetectorPass,
  sanitizeDiagnosticPayload,
  sanitizeDiagnosticPayloadWithoutDetector,
  sanitizedPayloadBytesLowerBound,
} from "../agents/payload-redaction.js";
import { getQueuedFileWriter, type QueuedFileWriter } from "../agents/queued-file-writer.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerCache } from "../infra/cache-accounting.js";
import { runSyncSection } from "../infra/main-thread-scope.js";
import { parseBooleanValue } from "../utils/boolean.js";
import { safeJsonStringify } from "../utils/safe-json.js";
import { drainDeferredJobs, enqueueDeferred } from "./deferred-queue.js";
import {
  TRAJECTORY_RUNTIME_EVENT_MAX_BYTES,
  TRAJECTORY_RUNTIME_FILE_MAX_BYTES,
  resolveTrajectoryFilePath,
  resolveTrajectoryPointerFilePath,
  resolveTrajectoryPointerOpenFlags,
} from "./paths.js";
import type { TrajectoryEvent, TrajectoryToolDefinition } from "./types.js";

export {
  TRAJECTORY_RUNTIME_EVENT_MAX_BYTES,
  TRAJECTORY_RUNTIME_FILE_MAX_BYTES,
  resolveTrajectoryFilePath,
  resolveTrajectoryPointerFilePath,
  resolveTrajectoryPointerOpenFlags,
  safeTrajectorySessionFileName,
} from "./paths.js";

type TrajectoryRuntimeInit = {
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  runId?: string;
  sessionId: string;
  sessionKey?: string;
  sessionFile?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  workspaceDir?: string;
  writer?: QueuedFileWriter;
};

type TrajectoryRuntimeRecorder = {
  enabled: true;
  filePath: string;
  recordEvent: (type: string, data?: Record<string, unknown>) => void;
  flush: () => Promise<void>;
};

const writers = new Map<string, QueuedFileWriter>();
const MAX_TRAJECTORY_WRITERS = 100;

function writeTrajectoryPointerBestEffort(params: {
  filePath: string;
  sessionFile?: string;
  sessionId: string;
}): void {
  if (!params.sessionFile) {
    return;
  }
  const pointerPath = resolveTrajectoryPointerFilePath(params.sessionFile);
  try {
    const pointerDir = path.resolve(path.dirname(pointerPath));
    if (fs.lstatSync(pointerDir).isSymbolicLink()) {
      return;
    }
    try {
      if (fs.lstatSync(pointerPath).isSymbolicLink()) {
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return;
      }
    }
    const fd = fs.openSync(pointerPath, resolveTrajectoryPointerOpenFlags(), 0o600);
    try {
      fs.writeFileSync(
        fd,
        `${JSON.stringify(
          {
            traceSchema: "openclaw-trajectory-pointer",
            schemaVersion: 1,
            sessionId: params.sessionId,
            runtimeFile: params.filePath,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Pointer files are best-effort; the runtime sidecar itself is authoritative.
  }
}

function trimTrajectoryWriterCache(): void {
  while (writers.size >= MAX_TRAJECTORY_WRITERS) {
    const oldestKey = writers.keys().next().value;
    if (!oldestKey) {
      return;
    }
    writers.delete(oldestKey);
  }
}

function truncateOversizedTrajectoryEvent(
  event: TrajectoryEvent,
  line: string,
): string | undefined {
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes <= TRAJECTORY_RUNTIME_EVENT_MAX_BYTES) {
    return line;
  }
  const truncated = safeJsonStringify({
    ...event,
    data: {
      truncated: true,
      originalBytes: bytes,
      limitBytes: TRAJECTORY_RUNTIME_EVENT_MAX_BYTES,
      reason: "trajectory-event-size-limit",
    },
  });
  if (truncated && Buffer.byteLength(truncated, "utf8") <= TRAJECTORY_RUNTIME_EVENT_MAX_BYTES) {
    return truncated;
  }
  return undefined;
}

/**
 * FORK 2026-12-09 (gateway RAM, lane CHURN) — a tool's schema is run through the redaction and the
 * secret detector once, not on every run: the same few hundred schemas went through the full
 * detector pass at the start of every model run. Remembered by the schema object, and by its JSON
 * text for a tool set built afresh per run. The sanitized tree is shared and read-only: the
 * recorder copies event data before it changes anything (sanitizeDiagnosticPayloadWithoutDetector
 * returns a fresh tree). The set of distinct schemas is the set of tools installed; the entry
 * ceiling only guards against a schema that embeds something per run.
 */
const TOOL_SCHEMA_MEMO_MAX_ENTRIES = 1_000;
let toolSchemaByObject = new WeakMap<object, unknown>();
const toolSchemaByText = new Map<string, unknown>();
let toolSchemaTextBytes = 0;
const toolSchemaMemoStats = { hits: 0, misses: 0, evictions: 0 };

registerCache("trajectory.tool-schemas", () => ({
  entries: toolSchemaByText.size,
  bytes: toolSchemaTextBytes,
  bytesBasis: "utf8",
  limitBytes: null,
  limitEntries: TOOL_SCHEMA_MEMO_MAX_ENTRIES,
  ...toolSchemaMemoStats,
  note: "tool schema JSON → its sanitized copy, recorded in each run's trajectory",
}));

/** Test seam: forget the sanitized schemas. */
export function __resetToolSchemaMemoForTest(): void {
  toolSchemaByObject = new WeakMap();
  toolSchemaByText.clear();
  toolSchemaTextBytes = 0;
  toolSchemaMemoStats.hits = 0;
  toolSchemaMemoStats.misses = 0;
  toolSchemaMemoStats.evictions = 0;
}

/** Test seam: the memo's counters. */
export function __toolSchemaMemoStatsForTest(): Readonly<typeof toolSchemaMemoStats> {
  return { ...toolSchemaMemoStats };
}

function sanitizedToolSchema(parameters: unknown): unknown {
  if (!parameters || typeof parameters !== "object") {
    return sanitizeDiagnosticPayload(parameters);
  }
  if (toolSchemaByObject.has(parameters)) {
    toolSchemaMemoStats.hits += 1;
    return toolSchemaByObject.get(parameters);
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(parameters);
  } catch {
    text = undefined;
  }
  if (text !== undefined && toolSchemaByText.has(text)) {
    const hit = toolSchemaByText.get(text);
    toolSchemaByText.delete(text);
    toolSchemaByText.set(text, hit);
    toolSchemaByObject.set(parameters, hit);
    toolSchemaMemoStats.hits += 1;
    return hit;
  }
  toolSchemaMemoStats.misses += 1;
  const sanitized = sanitizeDiagnosticPayload(parameters);
  toolSchemaByObject.set(parameters, sanitized);
  if (text !== undefined) {
    toolSchemaByText.set(text, sanitized);
    toolSchemaTextBytes += Buffer.byteLength(text, "utf8");
    while (toolSchemaByText.size > TOOL_SCHEMA_MEMO_MAX_ENTRIES) {
      const oldest = toolSchemaByText.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      toolSchemaByText.delete(oldest);
      toolSchemaTextBytes -= Buffer.byteLength(oldest, "utf8");
      toolSchemaMemoStats.evictions += 1;
    }
  }
  return sanitized;
}

export function toTrajectoryToolDefinitions(
  tools: ReadonlyArray<{ name?: string; description?: string; parameters?: unknown }>,
): TrajectoryToolDefinition[] {
  return tools
    .flatMap((tool) => {
      const name = tool.name?.trim();
      if (!name) {
        return [];
      }
      return [
        {
          name,
          description: tool.description,
          parameters: sanitizedToolSchema(tool.parameters),
        },
      ];
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

export function createTrajectoryRuntimeRecorder(
  params: TrajectoryRuntimeInit,
): TrajectoryRuntimeRecorder | null {
  const env = params.env ?? process.env;
  // Trajectory capture is now default-on. The env var remains as an explicit
  // override so operators can still disable recording with OPENCLAW_TRAJECTORY=0.
  const enabled = parseBooleanValue(env.OPENCLAW_TRAJECTORY) ?? true;
  if (!enabled) {
    return null;
  }

  const filePath = resolveTrajectoryFilePath({
    env,
    sessionFile: params.sessionFile,
    sessionId: params.sessionId,
  });
  if (!params.writer) {
    trimTrajectoryWriterCache();
  }
  const writer =
    params.writer ??
    getQueuedFileWriter(writers, filePath, {
      maxFileBytes: TRAJECTORY_RUNTIME_FILE_MAX_BYTES,
    });
  writeTrajectoryPointerBestEffort({
    filePath,
    sessionFile: params.sessionFile,
    sessionId: params.sessionId,
  });
  let seq = 0;
  const traceId = params.sessionId;

  return {
    enabled: true,
    filePath,
    recordEvent: (type, data) => {
      // FORK 2026-12-25 (s20): an event whose data cannot fit under the byte limit, whatever masking does to its
      // strings, is replaced by the stub here, before any string is read. Before this, context.compiled and
      // prompt.submitted on a 3,600-message mega-chat masked 65 MB of text on the caller's tick, then ran the
      // detector and the serialiser over it, only to write this same stub (about 1.4 s per run on the Spark).
      // originalBytes is then a lower bound of the data, not the exact size of the line.
      const dataFloor = data ? sanitizedPayloadBytesLowerBound(data) : 0;
      const oversized = dataFloor > TRAJECTORY_RUNTIME_EVENT_MAX_BYTES;
      // The caller pays only for the structural part (a fresh copy without credential fields, image data and
      // Authorization/JWT/cookie values). The detector pass, the serialisation and the write run on a later tick,
      // in order (deferred-queue.ts). Nothing is written before the detector pass has run over the event.
      const event: TrajectoryEvent = {
        traceSchema: "openclaw-trajectory",
        schemaVersion: 1,
        traceId,
        source: "runtime",
        type,
        ts: new Date().toISOString(),
        seq: (seq += 1),
        sourceSeq: seq,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        runId: params.runId,
        workspaceDir: params.workspaceDir,
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.modelApi,
        data: oversized
          ? {
              truncated: true,
              originalBytes: dataFloor,
              originalBytesLowerBound: true,
              limitBytes: TRAJECTORY_RUNTIME_EVENT_MAX_BYTES,
              reason: "trajectory-event-size-limit",
            }
          : data
            ? (sanitizeDiagnosticPayloadWithoutDetector(data) as Record<string, unknown>)
            : undefined,
      };
      // FORK 2026-12-25 (s20): the deferred job is named for the stall watchdog (it runs on a later tick,
      // outside any RPC or stage).
      enqueueDeferred(() =>
        runSyncSection("stage", `trajectory-write ${type}`, () => {
          if (event.data && !oversized) {
            try {
              event.data = finishDetectorPass(event.data) as Record<string, unknown>;
            } catch (err) {
              console.error("trajectory: the secret-detector pass failed on an event", err);
              event.data = { redacted: "<redacted:detector-failed>" };
            }
          }
          const line = safeJsonStringify(event);
          if (!line) {
            return;
          }
          const boundedLine = truncateOversizedTrajectoryEvent(event, line);
          if (!boundedLine) {
            return;
          }
          writer.write(`${boundedLine}\n`);
        }),
      );
    },
    flush: async () => {
      drainDeferredJobs();
      await writer.flush();
      if (!params.writer) {
        writers.delete(filePath);
      }
    },
  };
}
