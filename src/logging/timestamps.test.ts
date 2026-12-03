import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatLocalIsoWithOffset, formatTimestamp, isValidTimeZone } from "./timestamps.js";

describe("formatLocalIsoWithOffset", () => {
  const testDate = new Date("2025-01-01T04:00:00.000Z");

  it("produces +00:00 offset for UTC", () => {
    const result = formatLocalIsoWithOffset(testDate, "UTC");
    expect(result).toBe("2025-01-01T04:00:00.000+00:00");
  });

  it("produces +08:00 offset for Asia/Shanghai", () => {
    const result = formatLocalIsoWithOffset(testDate, "Asia/Shanghai");
    expect(result).toBe("2025-01-01T12:00:00.000+08:00");
  });

  it("produces correct offset for America/New_York", () => {
    const result = formatLocalIsoWithOffset(testDate, "America/New_York");
    // January is EST = UTC-5
    expect(result).toBe("2024-12-31T23:00:00.000-05:00");
  });

  it("produces correct offset for America/New_York in summer (EDT)", () => {
    const summerDate = new Date("2025-07-01T12:00:00.000Z");
    const result = formatLocalIsoWithOffset(summerDate, "America/New_York");
    // July is EDT = UTC-4
    expect(result).toBe("2025-07-01T08:00:00.000-04:00");
  });

  it("outputs a valid ISO 8601 string with offset", () => {
    const result = formatLocalIsoWithOffset(testDate, "Asia/Shanghai");
    // ISO 8601 with offset: YYYY-MM-DDTHH:MM:SS.mmm±HH:MM
    const iso8601WithOffset = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;
    expect(result).toMatch(iso8601WithOffset);
  });

  it("falls back gracefully for an invalid timezone", () => {
    const result = formatLocalIsoWithOffset(testDate, "not-a-tz");
    const iso8601WithOffset = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;
    expect(result).toMatch(iso8601WithOffset);
  });

  it("does NOT use getHours, getMinutes, getTimezoneOffset in the implementation", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "timestamps.ts"), "utf-8");
    expect(source).not.toMatch(/\.getHours\s*\(/);
    expect(source).not.toMatch(/\.getMinutes\s*\(/);
    expect(source).not.toMatch(/\.getTimezoneOffset\s*\(/);
  });
});

describe("formatTimestamp", () => {
  const testDate = new Date("2024-01-15T14:30:45.123Z");

  it("formats short style with explicit UTC offset", () => {
    expect(formatTimestamp(testDate, { style: "short", timeZone: "UTC" })).toBe("14:30:45+00:00");
  });

  it("formats medium style with milliseconds and offset", () => {
    expect(formatTimestamp(testDate, { style: "medium", timeZone: "UTC" })).toBe(
      "14:30:45.123+00:00",
    );
  });

  it.each(["UTC", "America/New_York", "Europe/Paris"])(
    "matches formatLocalIsoWithOffset for long style in %s",
    (timeZone) => {
      expect(formatTimestamp(testDate, { style: "long", timeZone })).toBe(
        formatLocalIsoWithOffset(testDate, timeZone),
      );
    },
  );

  it("falls back to a valid offset when the timezone is invalid", () => {
    expect(formatTimestamp(testDate, { style: "short", timeZone: "not-a-tz" })).toMatch(
      /^\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/,
    );
  });
});

describe("isValidTimeZone", () => {
  it("returns true for valid IANA timezones", () => {
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("Asia/Shanghai")).toBe(true);
  });

  it("returns false for invalid timezone strings", () => {
    expect(isValidTimeZone("not-a-tz")).toBe(false);
    expect(isValidTimeZone("yo agent's")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

// FORK 2026-11-28: formatters are kept per zone; the output must not change.
describe("formatTimestamp with kept formatters", () => {
  it("answers as a fresh formatter does, across zones and a changed TZ", () => {
    const dates = [new Date("2025-01-01T04:00:00.123Z"), new Date("2025-07-01T12:34:56.789Z")];
    const zones = ["UTC", "Asia/Shanghai", "America/New_York", "Europe/Madrid"];
    const savedTz = process.env.TZ;
    try {
      for (const tz of [undefined, "Asia/Tokyo", "Not/AZone"]) {
        if (tz === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = tz;
        }
        for (const d of dates) {
          for (const zone of [...zones, undefined]) {
            const effective =
              zone ??
              (tz && tz !== "Not/AZone" ? tz : Intl.DateTimeFormat().resolvedOptions().timeZone);
            const parts = Object.fromEntries(
              new Intl.DateTimeFormat("en", {
                timeZone: effective,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                hour12: false,
                fractionalSecondDigits: 3,
                timeZoneName: "longOffset",
              })
                .formatToParts(d)
                .map((p) => [p.type, p.value]),
            );
            const offset = parts.timeZoneName === "GMT" ? "+00:00" : parts.timeZoneName.slice(3);
            expect(formatTimestamp(d, { style: "long", timeZone: zone })).toBe(
              `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}${offset}`,
            );
          }
        }
      }
    } finally {
      if (savedTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = savedTz;
      }
    }
  });

  it("builds no new formatter for a zone it has seen", () => {
    formatTimestamp(new Date(), { timeZone: "Europe/Madrid" });
    const spy = vi.spyOn(Intl, "DateTimeFormat");
    try {
      for (let i = 0; i < 50; i++) {
        formatTimestamp(new Date(1_700_000_000_000 + i), { timeZone: "Europe/Madrid" });
      }
      expect(spy).not.toHaveBeenCalled();
      expect(isValidTimeZone("Europe/Madrid")).toBe(true);
      expect(isValidTimeZone("Not/AZone")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
