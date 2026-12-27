import crypto from "node:crypto";
import { estimateBase64DecodedBytes } from "../media/base64.js";
import { redactText } from "../secret-keeper/api.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";

export const REDACTED_IMAGE_DATA = "<redacted>";

const NON_CREDENTIAL_FIELD_NAMES = new Set([
  "passwordfile",
  "tokenbudget",
  "tokencount",
  "tokenfield",
  "tokenlimit",
  "tokens",
]);

const AUTHORIZATION_VALUE_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9+/._~=-]{8,}/giu;
const JWT_VALUE_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu;
const COOKIE_PAIR_RE = /\b([A-Za-z][A-Za-z0-9_.-]{1,64})=([A-Za-z0-9+/._~%=-]{16,})(?=;|\s|$)/gu;

function normalizeFieldName(value: string): string {
  return normalizeLowercaseStringOrEmpty(value.replaceAll(/[^a-z0-9]/gi, ""));
}

function isCredentialFieldName(key: string): boolean {
  const normalized = normalizeFieldName(key);
  if (!normalized || NON_CREDENTIAL_FIELD_NAMES.has(normalized)) {
    return false;
  }
  if (normalized === "authorization" || normalized === "proxyauthorization") {
    return true;
  }
  return (
    normalized.endsWith("apikey") ||
    normalized.endsWith("password") ||
    normalized.endsWith("passwd") ||
    normalized.endsWith("passphrase") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("secretkey") ||
    normalized.endsWith("token")
  );
}

let detectorFailures = 0;

// The three patterns above know Authorization headers, JWTs and cookie pairs only. This second pass looks for
// provider key formats and context ("password: ...") through the Secret Keeper detector, so a key that reaches a
// trajectory event, a cache trace or an export is masked whatever field it sits in (the config snapshot leak of
// 2026-11-21 and the 18 trace hits of the Phase 0 census). A failure leaves a marker, never the raw string.
function maskSecretValues(value: string): string {
  try {
    return redactText(value);
  } catch (err) {
    if (detectorFailures++ % 100 === 0) {
      console.error("payload redaction: the secret-detector pass failed", err);
    }
    return "<redacted:detector-failed>";
  }
}

function redactStructuredSecrets(value: string): string {
  return value
    .replace(AUTHORIZATION_VALUE_RE, "$1 <redacted>")
    .replace(JWT_VALUE_RE, "<redacted-jwt>")
    .replace(COOKIE_PAIR_RE, "$1=<redacted>");
}

/** Redacts one string of a diagnostic payload. Exported for harness plugins through plugin-sdk/agent-harness. */
export function redactSensitivePayloadString(value: string): string {
  return maskSecretValues(redactStructuredSecrets(value));
}

function hasSensitiveNameValuePair(record: Record<string, unknown>): boolean {
  const rawName = typeof record.name === "string" ? record.name : record.key;
  return typeof rawName === "string" && isCredentialFieldName(rawName);
}

function hasImageMime(record: Record<string, unknown>): boolean {
  const candidates = [
    normalizeLowercaseStringOrEmpty(record.mimeType),
    normalizeLowercaseStringOrEmpty(record.media_type),
    normalizeLowercaseStringOrEmpty(record.mime_type),
  ];
  return candidates.some((value) => value.startsWith("image/"));
}

function shouldRedactImageData(record: Record<string, unknown>): record is Record<string, string> {
  if (typeof record.data !== "string") {
    return false;
  }
  const type = normalizeLowercaseStringOrEmpty(record.type);
  return type === "image" || hasImageMime(record);
}

function digestBase64Payload(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function visitDiagnosticPayload(
  value: unknown,
  opts: { omitField?: (key: string) => boolean; maskString: (value: string) => string },
): unknown {
  const seen = new WeakSet<object>();

  const visit = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map((entry) => visit(entry));
    }
    if (typeof input === "string") {
      return opts.maskString(input);
    }
    if (!input || typeof input !== "object") {
      return input;
    }
    if (seen.has(input)) {
      return "[Circular]";
    }
    seen.add(input);

    const record = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const redactValueField = hasSensitiveNameValuePair(record);
    for (const [key, val] of Object.entries(record)) {
      if (opts.omitField?.(key)) {
        continue;
      }
      out[key] = redactValueField && key === "value" ? "<redacted>" : visit(val);
    }

    if (shouldRedactImageData(record)) {
      out.data = REDACTED_IMAGE_DATA;
      out.bytes = estimateBase64DecodedBytes(record.data);
      out.sha256 = digestBase64Payload(record.data);
    }
    return out;
  };

  return visit(value);
}

/**
 * Removes credential-like fields and image/base64 payload data from diagnostic
 * objects before persistence.
 */
export function sanitizeDiagnosticPayload(value: unknown): unknown {
  return visitDiagnosticPayload(value, {
    omitField: isCredentialFieldName,
    maskString: redactSensitivePayloadString,
  });
}

/**
 * The synchronous half of sanitizeDiagnosticPayload: credential fields dropped, image data replaced, Authorization
 * headers, JWTs and cookie pairs masked. It returns a fresh tree, so a caller that changes its object afterwards
 * does not change the result. It does NOT run the secret-detector pass; the tree may still hold a provider key and
 * must not be written anywhere until finishDetectorPass() has run over it (the trajectory recorder does that on a
 * later tick, in order, so a large event does not stall the caller).
 */
export function sanitizeDiagnosticPayloadWithoutDetector(value: unknown): unknown {
  return visitDiagnosticPayload(value, {
    omitField: isCredentialFieldName,
    maskString: redactStructuredSecrets,
  });
}

/** The shortest text a masked span becomes: "<redacted>" (the other markers are longer). */
const MIN_MASKED_STRING_CHARS = 10;
const ENCODED_FUNCTION_BYTES = '"[Function]"'.length;
const ENCODED_CIRCULAR_BYTES = '"[Circular]"'.length;
const ENCODED_REDACTED_BYTES = '"<redacted>"'.length;

/**
 * FORK 2026-12-25 (s20, Tinker page stuck): a lower bound, in UTF-8 bytes, of
 * safeJsonStringify(sanitizeDiagnosticPayload(value)), found without reading the text of any string.
 *
 * The trajectory recorder drops any event over its byte limit and writes a stub instead. The context.compiled and
 * prompt.submitted events carry the whole message list: 3,600 messages and 65 MB of text on a big mega-chat. The
 * recorder masked every string of that list (about 0.45 s of regular expressions on the caller's tick, twice per
 * run, on a fast machine) and then ran the detector and the serialiser over it on later ticks, only to throw the
 * result away. With this bound it can see first that the event will be dropped.
 *
 * The walk follows visitDiagnosticPayload rule for rule: credential fields are left out, a sensitive name/value
 * pair counts "<redacted>", image data and the fields that replace it are not counted, a repeated object counts
 * "[Circular]". A string counts its quotes plus at most 10 characters: masking may shorten a string, but a string
 * either keeps all its characters or holds at least one marker, and the shortest marker is 10 characters. Keys,
 * punctuation, numbers and literals count in full. The result is never more than the real size; a test checks that
 * on mixed payloads.
 */
export function sanitizedPayloadBytesLowerBound(value: unknown): number {
  const seen = new WeakSet<object>();
  let total = 0;
  const visit = (input: unknown, inArray: boolean): void => {
    if (Array.isArray(input)) {
      // visitDiagnosticPayload does not track arrays in `seen`; JSON writes a hole or undefined entry as null.
      total += 2 + Math.max(0, input.length - 1);
      for (const entry of input) {
        visit(entry, true);
      }
      return;
    }
    switch (typeof input) {
      case "string":
        total += 2 + Math.min(input.length, MIN_MASKED_STRING_CHARS);
        return;
      case "number":
        total += Number.isFinite(input) ? String(input).length : 4;
        return;
      case "boolean":
        total += input ? 4 : 5;
        return;
      case "bigint":
        total += 2 + input.toString().length;
        return;
      case "function":
        total += ENCODED_FUNCTION_BYTES;
        return;
      case "undefined":
      case "symbol":
        total += inArray ? 4 : 0;
        return;
    }
    if (input === null) {
      total += 4;
      return;
    }
    const record = input as Record<string, unknown>;
    if (seen.has(record)) {
      total += ENCODED_CIRCULAR_BYTES;
      return;
    }
    seen.add(record);
    // An own toJSON function survives the copy and decides the output by itself: count nothing for this object.
    if (
      Object.prototype.propertyIsEnumerable.call(record, "toJSON") &&
      typeof record.toJSON === "function"
    ) {
      return;
    }
    const redactValueField = hasSensitiveNameValuePair(record);
    const imageData = shouldRedactImageData(record);
    let members = 0;
    total += 2;
    for (const [key, val] of Object.entries(record)) {
      // An own "__proto__" (JSON.parse makes one) hits the prototype setter in the sanitizer's `out[key] = …`
      // and is not in the output.
      if (key === "__proto__" || isCredentialFieldName(key)) {
        continue;
      }
      if (imageData && (key === "data" || key === "bytes" || key === "sha256")) {
        continue;
      }
      if (redactValueField && key === "value") {
        members += 1;
        total += key.length + 3 + ENCODED_REDACTED_BYTES;
        continue;
      }
      if (val === undefined || typeof val === "symbol") {
        continue;
      }
      members += 1;
      total += key.length + 3;
      visit(val, false);
    }
    total += Math.max(0, members - 1);
  };
  visit(value, false);
  return total;
}

/**
 * The detector half. Takes a tree made by sanitizeDiagnosticPayloadWithoutDetector (plain objects, arrays and
 * strings, no cycles) and masks every string. finishDetectorPass(sanitizeDiagnosticPayloadWithoutDetector(x)) equals
 * sanitizeDiagnosticPayload(x); a test holds that. A string the detector cannot handle becomes
 * "<redacted:detector-failed>", never the raw text.
 */
export function finishDetectorPass(value: unknown): unknown {
  if (typeof value === "string") {
    return maskSecretValues(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => finishDetectorPass(entry));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = finishDetectorPass(val);
  }
  return out;
}
