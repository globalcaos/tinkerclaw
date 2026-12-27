// The greeting by the hour (look part `hourGreeting`, 2026-12-22, from Zen's page, INVENTORY row 33). An empty chat greets
// by the time of day, in the reader's language, in place of the install's fixed greeting. look.ts asks the `welcome` slot
// at each paint of the chat, so a greeting left on screen turns with the clock at the next paint.
import { lookSlots, type Dispose } from "./look-integrations.js";
import { lookChoicesNow } from "./look-parts.js";
import { type LookLang, lookText } from "./look-settings.js";

/** In English; look-settings.ts SPANISH has each one. */
export const HOUR_GREETINGS = {
  night: "It's late. What shall we wrap up?",
  morning: "Good morning. Where shall we start?",
  afternoon: "Good afternoon. What shall we carry on with?",
  evening: "Good evening. What shall we wrap up?",
} as const;

/** The greeting for an hour of the day (0–23): before 6 night, before 13 morning, before 21 afternoon, then evening. */
export function hourGreeting(hour: number, lang: LookLang): string {
  const key = hour < 6 ? "night" : hour < 13 ? "morning" : hour < 21 ? "afternoon" : "evening";
  return lookText(lang, HOUR_GREETINGS[key]);
}

export function registerHourGreeting(now: () => Date = () => new Date()): Dispose {
  return lookSlots.welcome.register("hourGreeting", () =>
    hourGreeting(now().getHours(), lookChoicesNow()?.lang ?? "en"),
  );
}

registerHourGreeting();
