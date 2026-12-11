/**
 * FORK 2026-12-09 (gateway-memory lane ENGRAM): the snapshot fingerprint, alone in a module so the
 * FTS worker's disk index (fts-disk-index.ts) and its request handler (fts-worker-core.ts) share it
 * without importing each other. fts-worker-core.ts re-exports everything here, so existing imports
 * keep working.
 *
 * FNV-1a over each event's (id, content length), in order: the main thread folds it over its own
 * snapshot, the worker keeps it per indexed line, and a request is answered only when the two agree
 * on the requested prefix.
 */

import type { MemoryEvent } from "./event-types.js";

export const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function mix(h: number, value: number): number {
  return Math.imul(h ^ value, FNV_PRIME);
}

/** The content length the fingerprint folds in: the string length, or -1 for no string. */
export function contentLengthForFingerprint(event: MemoryEvent): number {
  return typeof event.content === "string" ? event.content.length : -1;
}

export function extendFingerprintParts(h: number, id: string, length: number): number {
  let out = mix(h, id.length);
  for (let i = 0; i < id.length; i++) {
    out = mix(out, id.charCodeAt(i));
  }
  out = mix(out, length & 0xffff);
  out = mix(out, length >>> 16);
  return out >>> 0;
}

/** FNV-1a over one event's id and content length, folded onto `h`. */
export function extendFingerprint(h: number, event: MemoryEvent): number {
  return extendFingerprintParts(h, String(event.id), contentLengthForFingerprint(event));
}

/** The fingerprint of an event sequence; order-sensitive. */
export function fingerprintEvents(events: readonly MemoryEvent[]): number {
  let h = FNV_OFFSET_BASIS;
  for (const event of events) {
    h = extendFingerprint(h, event);
  }
  return h;
}
