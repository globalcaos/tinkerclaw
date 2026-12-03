/**
 * FORK 2026-11-29 (secret keeper turn 22): value-level redaction, as a declared plugin-SDK surface.
 *
 * WHY THIS EXISTS
 * ---------------
 * A plugin that writes a log line must not write a pasted key (amygdala-decisions.jsonl held an Amazon code in
 * clear, 2026-11-29). The redactor is core code (src/secret-keeper); a plugin may not import core by path, and
 * learned-intuition had reached it through another bundled plugin, an edge the boundary inventory refuses
 * (`check-extension-plugin-sdk-boundary.mjs`, relative-outside-package). This file is the one door.
 *
 * Nothing here holds a secret: both functions replace a secret-shaped value with `<redacted:RULE>`.
 */

export { redactDeep, redactText } from "../secret-keeper/api.js";
