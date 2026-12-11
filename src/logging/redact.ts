import { compileConfigRegex } from "../security/config-regex.js";
import { getLoggingConfigSnapshot, type LoggingConfig } from "./config-snapshot.js";
import { readLoggingConfig } from "./config.js";
import { replacePatternBounded } from "./redact-bounded.js";
import { loggingState } from "./state.js";

export type RedactSensitiveMode = "off" | "tools";
type RedactPattern = string | RegExp;

const DEFAULT_REDACT_MODE: RedactSensitiveMode = "tools";
const DEFAULT_REDACT_MIN_LENGTH = 18;
const DEFAULT_REDACT_KEEP_START = 6;
const DEFAULT_REDACT_KEEP_END = 4;

const DEFAULT_REDACT_PATTERNS: string[] = [
  // ENV-style assignments. Keep this case-sensitive so diagnostics like
  // `Unrecognized key: "llm"` do not lose the actual config key.
  String.raw`/\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)\b\s*[=:]\s*(["']?)([^\s"'\\]+)\1/g`,
  // URL query parameters. Keep this separate from ENV-style assignments so
  // lower-case URL secrets stay redacted without hiding config-key diagnostics.
  String.raw`/[?&](?:access[-_]?token|auth[-_]?token|hook[-_]?token|refresh[-_]?token|api[-_]?key|client[-_]?secret|token|key|secret|password|pass|passwd|auth|signature)=([^&\s"'<>]+)/gi`,
  // JSON fields.
  String.raw`"(?:apiKey|token|secret|password|passwd|accessToken|refreshToken)"\s*:\s*"([^"]+)"`,
  // CLI flags.
  String.raw`--(?:api[-_]?key|hook[-_]?token|token|secret|password|passwd)\s+(["']?)([^\s"']+)\1`,
  // Authorization headers.
  String.raw`Authorization\s*[:=]\s*Bearer\s+([A-Za-z0-9._\-+=]+)`,
  String.raw`\bBearer\s+([A-Za-z0-9._\-+=]{18,})\b`,
  // Standalone token assignments in CLI or HTTP diagnostics. URL query params
  // are handled above so non-secret params survive and long values stay hinted.
  String.raw`(^|[\s,;])(?:access_token|refresh_token|api[-_]?key|token|secret|password|passwd)=([^\s&#]+)`,
  // PEM blocks.
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----`,
  // Common token prefixes.
  String.raw`\b(sk-[A-Za-z0-9_-]{8,})\b`,
  String.raw`\b(ghp_[A-Za-z0-9]{20,})\b`,
  String.raw`\b(github_pat_[A-Za-z0-9_]{20,})\b`,
  String.raw`\b(xox[baprs]-[A-Za-z0-9-]{10,})\b`,
  String.raw`\b(xapp-[A-Za-z0-9-]{10,})\b`,
  String.raw`\b(gsk_[A-Za-z0-9_-]{10,})\b`,
  String.raw`\b(AIza[0-9A-Za-z\-_]{20,})\b`,
  String.raw`\b(pplx-[A-Za-z0-9_-]{10,})\b`,
  String.raw`\b(npm_[A-Za-z0-9]{10,})\b`,
  // Telegram Bot API URLs embed the token as `/bot<token>/...` (no word-boundary before digits).
  String.raw`\bbot(\d{6,}:[A-Za-z0-9_-]{20,})\b`,
  String.raw`\b(\d{6,}:[A-Za-z0-9_-]{20,})\b`,
];

type RedactOptions = {
  mode?: RedactSensitiveMode;
  patterns?: RedactPattern[];
};

export type ResolvedRedactOptions = {
  mode: RedactSensitiveMode;
  patterns: RegExp[];
};

function normalizeMode(value?: string): RedactSensitiveMode {
  return value === "off" ? "off" : DEFAULT_REDACT_MODE;
}

function parsePattern(raw: RedactPattern): RegExp | null {
  if (raw instanceof RegExp) {
    if (raw.flags.includes("g")) {
      return raw;
    }
    return new RegExp(raw.source, `${raw.flags}g`);
  }
  if (!raw.trim()) {
    return null;
  }
  const match = raw.match(/^\/(.+)\/([gimsuy]*)$/);
  if (match) {
    const flags = match[2].includes("g") ? match[2] : `${match[2]}g`;
    return compileConfigRegex(match[1], flags)?.regex ?? null;
  }
  return compileConfigRegex(raw, "gi")?.regex ?? null;
}

function compilePatterns(source: readonly RedactPattern[]): RegExp[] {
  return Object.freeze(
    source.map(parsePattern).filter((re): re is RegExp => Boolean(re)),
  ) as RegExp[];
}

// FORK 2026-12-08 (offload v2, R3): compiling the pattern list ran 20 parsePattern calls (a regex
// match plus a cache lookup each) on every redaction, several times per log line. The compiled
// lists are kept: the defaults once, a caller's own array by identity, checked element by element
// so an array changed in place is compiled again. The lists are frozen because they are shared.
let compiledDefaultPatterns: RegExp[] | undefined;
const compiledCallerPatterns = new WeakMap<
  readonly RedactPattern[],
  { source: RedactPattern[]; compiled: RegExp[] }
>();

function resolvePatterns(value?: RedactPattern[]): RegExp[] {
  if (!value?.length) {
    compiledDefaultPatterns ??= compilePatterns(DEFAULT_REDACT_PATTERNS);
    return compiledDefaultPatterns;
  }
  const cached = compiledCallerPatterns.get(value);
  if (
    cached &&
    cached.source.length === value.length &&
    cached.source.every((entry, index) => entry === value[index])
  ) {
    return cached.compiled;
  }
  const compiled = compilePatterns(value);
  compiledCallerPatterns.set(value, { source: [...value], compiled });
  return compiled;
}

function maskToken(token: string): string {
  if (token.length < DEFAULT_REDACT_MIN_LENGTH) {
    return "***";
  }
  const start = token.slice(0, DEFAULT_REDACT_KEEP_START);
  const end = token.slice(-DEFAULT_REDACT_KEEP_END);
  return `${start}…${end}`;
}

function redactPemBlock(block: string): string {
  const lines = block.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) {
    return "***";
  }
  return `${lines[0]}\n…redacted…\n${lines[lines.length - 1]}`;
}

function redactMatch(match: string, groups: string[]): string {
  if (match.includes("PRIVATE KEY-----")) {
    return redactPemBlock(match);
  }
  const token = groups.findLast((value) => typeof value === "string" && value.length > 0) ?? match;
  const masked = maskToken(token);
  if (token === match) {
    return masked;
  }
  return match.replace(token, masked);
}

function redactText(text: string, patterns: RegExp[]): string {
  let next = text;
  for (const pattern of patterns) {
    next = replacePatternBounded(next, pattern, (...args: string[]) =>
      redactMatch(args[0], args.slice(1, -2)),
    );
  }
  return next;
}

function currentLoggingConfig(): LoggingConfig {
  return getLoggingConfigSnapshot(loggingState.overrideSettings).config(readLoggingConfig);
}

function resolveConfigRedaction(): RedactOptions {
  const cfg = currentLoggingConfig();
  return {
    mode: normalizeMode(cfg?.redactSensitive),
    patterns: cfg?.redactPatterns,
  };
}

const REDACT_OFF: ResolvedRedactOptions = Object.freeze({
  mode: "off",
  patterns: Object.freeze([]) as unknown as RegExp[],
}) as ResolvedRedactOptions;

function resolveGivenRedactOptions(options: RedactOptions): ResolvedRedactOptions {
  const mode = normalizeMode(options.mode);
  if (mode === "off") {
    return REDACT_OFF;
  }
  return {
    mode,
    patterns: resolvePatterns(options.patterns),
  };
}

// The options the logging config asks for, rebuilt only when the config snapshot hands back a
// different `logging` block (readLoggingConfig keeps one object per config path).
let configRedactOptions: {
  config: LoggingConfig;
  resolved: ResolvedRedactOptions;
} | null = null;

function resolveConfigRedactOptions(): ResolvedRedactOptions {
  const config = currentLoggingConfig();
  if (configRedactOptions && configRedactOptions.config === config) {
    return configRedactOptions.resolved;
  }
  const resolved = Object.freeze(
    resolveGivenRedactOptions({
      mode: normalizeMode(config?.redactSensitive),
      patterns: config?.redactPatterns,
    }),
  ) as ResolvedRedactOptions;
  configRedactOptions = { config, resolved };
  return resolved;
}

export function resolveRedactOptions(options?: RedactOptions): ResolvedRedactOptions {
  return options ? resolveGivenRedactOptions(options) : resolveConfigRedactOptions();
}

// FORK 2026-12-08 (offload v2, R3): one log line reached redaction up to ten times with the same
// few strings (the message for the diagnostic record and again for the console, the same
// attribute keys and logger names on every line), each a full pass of every pattern. Redaction is
// a pure function of (text, resolved options), so recent results are reused while the resolved
// options object is the same one. Short strings go in a small map, a longer one in a single slot
// (the message, redacted for the diagnostic record and then for the console line).
const REDACT_MEMO_SHORT_MAX_CHARS = 256;
const REDACT_MEMO_MAX_ENTRIES = 512;
let redactMemoFor: ResolvedRedactOptions | null = null;
const redactMemoShort = new Map<string, string>();
let redactMemoLongText: string | null = null;
let redactMemoLongResult = "";

function redactWithMemo(text: string, resolved: ResolvedRedactOptions): string {
  if (redactMemoFor !== resolved) {
    redactMemoFor = resolved;
    redactMemoShort.clear();
    redactMemoLongText = null;
  }
  if (text.length <= REDACT_MEMO_SHORT_MAX_CHARS) {
    const hit = redactMemoShort.get(text);
    if (hit !== undefined) {
      return hit;
    }
    const result = redactText(text, resolved.patterns);
    if (redactMemoShort.size >= REDACT_MEMO_MAX_ENTRIES) {
      redactMemoShort.clear();
    }
    redactMemoShort.set(text, result);
    return result;
  }
  if (redactMemoLongText === text) {
    return redactMemoLongResult;
  }
  const result = redactText(text, resolved.patterns);
  redactMemoLongText = text;
  redactMemoLongResult = result;
  return result;
}

export function redactSensitiveText(text: string, options?: RedactOptions): string {
  if (!text) {
    return text;
  }
  const resolved = resolveRedactOptions(options);
  if (resolved.mode === "off") {
    return text;
  }
  if (!resolved.patterns.length) {
    return text;
  }
  return options ? redactText(text, resolved.patterns) : redactWithMemo(text, resolved);
}

export function redactToolDetail(detail: string): string {
  const resolved = resolveConfigRedaction();
  if (normalizeMode(resolved.mode) !== "tools") {
    return detail;
  }
  return redactSensitiveText(detail, resolved);
}

// The merged pattern list for redactToolPayloadText, kept per `logging` block so the compiled
// list is reused (a fresh array per call would miss the compiled-pattern cache every time).
let toolPayloadPatterns: {
  config: LoggingConfig;
  patterns: RedactPattern[] | undefined;
} | null = null;

// Forces tools-mode regardless of `logging.redactSensitive` (which governs log
// output, not UI surfaces), and merges user `logging.redactPatterns` with the
// built-in defaults so both apply.
export function redactToolPayloadText(text: string): string {
  if (!text) {
    return text;
  }
  const cfg = currentLoggingConfig();
  if (!toolPayloadPatterns || toolPayloadPatterns.config !== cfg) {
    const userPatterns = cfg?.redactPatterns;
    toolPayloadPatterns = {
      config: cfg,
      patterns:
        userPatterns && userPatterns.length > 0
          ? [...userPatterns, ...DEFAULT_REDACT_PATTERNS]
          : undefined,
    };
  }
  return redactSensitiveText(text, { mode: "tools", patterns: toolPayloadPatterns.patterns });
}

export function getDefaultRedactPatterns(): string[] {
  return [...DEFAULT_REDACT_PATTERNS];
}

// Applies already-resolved redaction to a batch of lines without re-resolving options.
// Lines are joined before redacting so multiline patterns (e.g. PEM blocks) can match across
// line boundaries, then split back. Use this instead of mapping redactSensitiveText when
// options are resolved once per request.
export function redactSensitiveLines(lines: string[], resolved: ResolvedRedactOptions): string[] {
  if (resolved.mode === "off" || !resolved.patterns.length || lines.length === 0) {
    return lines;
  }
  return redactText(lines.join("\n"), resolved.patterns).split("\n");
}
