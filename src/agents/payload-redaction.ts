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
