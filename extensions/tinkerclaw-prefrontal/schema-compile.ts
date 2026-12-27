import AjvPkg, { type ValidateFunction } from "ajv";
import type { JsonSchema } from "./recipe-types.js";

const AjvCtor = AjvPkg as unknown as typeof import("ajv").default;

/**
 * Compiles one output schema on an Ajv instance of its own. Every run parses its schemas anew, and a shared instance
 * refuses a second one with the same `$id` and keeps all of them for the life of the gateway.
 */
export function compileSchema(schema: JsonSchema): ValidateFunction {
  return new AjvCtor({ allErrors: true }).compile(schema);
}
