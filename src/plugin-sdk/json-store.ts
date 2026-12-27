import fs from "node:fs";
import { loadJsonFile, saveJsonFile } from "../infra/json-file.js";
import { JsonFileReadError, writeJsonAtomic } from "../infra/json-files.js";

/** Read small JSON blobs synchronously for token/state caches. */
export { loadJsonFile };

/** Persist small JSON blobs synchronously with restrictive permissions. */
export { saveJsonFile };

// FORK 2026-12-23: a damaged file rejects; when it read as the fallback, it was saved back empty.
/** Read JSON from disk. The fallback stands in for a missing file only. */
export async function readJsonFileWithFallback<T>(
  filePath: string,
  fallback: T,
): Promise<{ value: T; exists: boolean }> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return { value: fallback, exists: false };
    }
    throw new JsonFileReadError(filePath, "read", err);
  }
  try {
    return { value: (JSON.parse(raw) as T | null) ?? fallback, exists: true };
  } catch (err) {
    throw new JsonFileReadError(filePath, "parse", err);
  }
}

/** Write JSON with secure file permissions and atomic replacement semantics. */
export async function writeJsonFileAtomically(filePath: string, value: unknown): Promise<void> {
  await writeJsonAtomic(filePath, value, {
    mode: 0o600,
    trailingNewline: true,
    ensureDirMode: 0o700,
  });
}
