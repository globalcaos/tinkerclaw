/**
 * SS0 / capability-parity A2 (2026-06-04): typed self-correcting agent output.
 *
 * agent(prompt,{schema}) must return a VALIDATED object, re-asking the subagent a
 * bounded number of times on mismatch. Rather than re-implement extraction /
 * validation / a retry cap, this REUSES the SS1 value-flow primitives:
 *   - extractTypedOutput + validateTypedNote (recipe-types.ts)
 *   - deriveRedispatchBudget (redispatch-budget.ts) — the J16 derived bound,
 *     NOT a frozen MAX_SCHEMA_RETRIES (the capability-parity plan's Task 4
 *     predates SS1; SS1's J16 derivation supersedes its "default 2").
 */

import {
  correctionTask,
  validateTypedNote,
  withSchemaInstruction,
  type JsonSchema,
} from "./recipe-types.js";
import { deriveRedispatchBudget } from "./redispatch-budget.js";
import { compileSchema } from "./schema-compile.js";

/**
 * Spawn an agent whose output must satisfy `schema`; extract + Ajv-validate it. On a
 * mismatch, ask a J16-derived number of times (deriveRedispatchBudget) for the same reply
 * in the right form (correctionTask). Returns the validated object; throws a classified
 * error if it never validates within the budget.
 */
export async function agentWithSchema(
  spawn: (prompt: string) => Promise<{ finalText: string }>,
  prompt: string,
  schema: JsonSchema,
): Promise<unknown> {
  // A new instance each time: a shared one refuses the second schema that has the same `$id`.
  const validate = compileSchema(schema);
  const requiredFieldCount = Array.isArray((schema as { required?: unknown }).required)
    ? (schema as { required: unknown[] }).required.length
    : 0;
  const maxRedispatch = deriveRedispatchBudget({ requiredFieldCount });

  const { finalText: reply } = await spawn(withSchemaInstruction(prompt, schema));
  let v = validateTypedNote(reply, validate);
  let attempt = 0;
  while (!v.ok && attempt < maxRedispatch) {
    attempt++;
    const corrected = await spawn(correctionTask(reply, v.errorText, schema));
    v = validateTypedNote(corrected.finalText, validate);
  }
  if (!v.ok) {
    throw new Error(
      `agent output never satisfied its schema after ${maxRedispatch} re-dispatch(es): ${v.errorText}`,
    );
  }
  return v.value;
}
