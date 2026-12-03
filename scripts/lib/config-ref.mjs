// Secret Keeper (plan unit 1.1, turn 06): openclaw.json may hold "${NAME}" where a value used to be, because the
// values moved to ~/.openclaw/.env (install/move-config-keys.py). Scripts that read openclaw.json raw resolve such a
// reference the way the gateway's loader does: the process environment first, then ~/.openclaw/.env. A plain value
// passes through unchanged; an unresolved reference gives undefined (never the "${NAME}" text), so a caller reports
// "no token" instead of sending the literal. The block between the markers is copied VERBATIM into scripts that
// cannot import this file (live copies, published skills); test/scripts/config-ref.test.ts checks every copy.
// --- resolveConfigRef: begin (keep identical in every copy) ---
function resolveConfigRef(v) {
  const m = typeof v === "string" ? /^\$\{([A-Z_][A-Z0-9_]*)\}$/.exec(v) : null;
  if (!m) return v;
  if (process.env[m[1]]) return process.env[m[1]];
  try {
    const fs = process.getBuiltinModule("node:fs");
    const p = process
      .getBuiltinModule("node:path")
      .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", ".env");
    for (const line of fs.readFileSync(p, "utf8").split("\n")) {
      const k = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (k && k[1] === m[1] && k[2]) return k[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  return undefined;
}
// --- resolveConfigRef: end ---
export { resolveConfigRef };
