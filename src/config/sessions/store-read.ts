import fs from "node:fs";
import { z } from "zod";
import { safeParseJsonWithSchema } from "../../utils/zod-parse.js";
import {
  installSessionStoreLazyFields,
  markSessionStoreUnion,
  resolveColdStorePath,
} from "./store-layout.js";
import type { SessionEntry } from "./types.js";

const SessionStoreSchema = z.record(z.string(), z.unknown()) as z.ZodType<
  Record<string, SessionEntry | undefined>
>;

function readRecord(filePath: string): Record<string, SessionEntry | undefined> {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    if (!raw.trim()) {
      return {};
    }
    return safeParseJsonWithSchema(SessionStoreSchema, raw) ?? {};
  } catch {
    return {};
  }
}

/**
 * The store as persisted, without the loader's cache, migrations or maintenance.
 *
 * FORK 2026-11-29 — split layout (store-layout.ts): hot entries, then the cold file's entries
 * the hot file does not hold, with the report and skills-snapshot refs as lazy fields, so a
 * read-only caller sees every entry and the same field names as before the split.
 */
export function readSessionStoreReadOnly(
  storePath: string,
): Record<string, SessionEntry | undefined> {
  const hot = readRecord(storePath);
  const cold = readRecord(resolveColdStorePath(storePath));
  installSessionStoreLazyFields({
    storePath,
    store: hot as Record<string, unknown>,
    hydrateSkills: false,
  });
  if (Object.keys(cold).length === 0) {
    return markSessionStoreUnion(hot);
  }
  installSessionStoreLazyFields({
    storePath,
    store: cold as Record<string, unknown>,
    hydrateSkills: false,
  });
  for (const key of Object.keys(cold)) {
    if (!Object.hasOwn(hot, key)) {
      Object.defineProperty(hot, key, {
        value: cold[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return markSessionStoreUnion(hot);
}
