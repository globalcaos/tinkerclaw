import { createRequire } from "node:module";
import path from "node:path";
import { notePluginModuleRequired } from "./plugin-module-prewarm.js";

const nodeRequire = createRequire(import.meta.url);

export function isJavaScriptModulePath(modulePath: string): boolean {
  return [".js", ".mjs", ".cjs"].includes(path.extname(modulePath).toLowerCase());
}

export function tryNativeRequireJavaScriptModule(
  modulePath: string,
  options: { allowWindows?: boolean } = {},
): { ok: true; moduleExport: unknown } | { ok: false } {
  if (process.platform === "win32" && options.allowWindows !== true) {
    return { ok: false };
  }
  if (!isJavaScriptModulePath(modulePath)) {
    return { ok: false };
  }
  try {
    const moduleExport = nodeRequire(modulePath);
    // FORK 2026-11-29: recorded so the next gateway start can import it ahead of the first run.
    notePluginModuleRequired(modulePath);
    return { ok: true, moduleExport };
  } catch {
    return { ok: false };
  }
}
