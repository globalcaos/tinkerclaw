// FORK 2026-11-28: every log line built three Intl.DateTimeFormat objects (validity probe, default
// zone, the parts formatter): 1-3 % of the gateway's busy time on the Pi. Each is kept per zone.
const MAX_CACHED_ZONES = 64;
const timeZoneValidity = new Map<string, boolean>();
const partsFormatters = new Map<string, Intl.DateTimeFormat>();
let defaultZone: { tzEnv: string | undefined; zone: string } | undefined;

function remember<T>(map: Map<string, T>, key: string, value: T): T {
  if (map.size >= MAX_CACHED_ZONES) {
    map.clear();
  }
  map.set(key, value);
  return value;
}

export function isValidTimeZone(tz: string): boolean {
  const known = timeZoneValidity.get(tz);
  if (known !== undefined) {
    return known;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz }).format();
    return remember(timeZoneValidity, tz, true);
  } catch {
    return remember(timeZoneValidity, tz, false);
  }
}

export type TimestampStyle = "short" | "medium" | "long";

export type FormatTimestampOptions = {
  style?: TimestampStyle;
  timeZone?: string;
};

function resolveEffectiveTimeZone(timeZone?: string): string {
  const explicit = timeZone ?? process.env.TZ;
  if (explicit && isValidTimeZone(explicit)) {
    return explicit;
  }
  // The host's zone only changes for this process when TZ is assigned, which is part of the key.
  const tzEnv = process.env.TZ;
  if (!defaultZone || defaultZone.tzEnv !== tzEnv) {
    defaultZone = { tzEnv, zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  }
  return defaultZone.zone;
}

function formatOffset(offsetRaw: string): string {
  return offsetRaw === "GMT" ? "+00:00" : offsetRaw.slice(3);
}

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  return (
    partsFormatters.get(timeZone) ??
    remember(
      partsFormatters,
      timeZone,
      new Intl.DateTimeFormat("en", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
        fractionalSecondDigits: 3 as 1 | 2 | 3,
        timeZoneName: "longOffset",
      }),
    )
  );
}

function getTimestampParts(date: Date, timeZone?: string) {
  const fmt = partsFormatter(resolveEffectiveTimeZone(timeZone));
  const parts = Object.fromEntries(fmt.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
    fractionalSecond: parts.fractionalSecond,
    offset: formatOffset(parts.timeZoneName ?? "GMT"),
  };
}

export function formatTimestamp(date: Date, options?: FormatTimestampOptions): string {
  const style = options?.style ?? "medium";
  const parts = getTimestampParts(date, options?.timeZone);

  switch (style) {
    case "short":
      return `${parts.hour}:${parts.minute}:${parts.second}${parts.offset}`;
    case "medium":
      return `${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}${parts.offset}`;
    case "long":
      return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}${parts.offset}`;
  }
  throw new Error("Unsupported timestamp style");
}

/**
 * @deprecated Use formatTimestamp from "./timestamps.js" instead.
 * This function will be removed in a future version.
 */
export function formatLocalIsoWithOffset(now: Date, timeZone?: string): string {
  return formatTimestamp(now, { style: "long", timeZone });
}
