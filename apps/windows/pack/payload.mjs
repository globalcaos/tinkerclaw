import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const plugins = [
  "tinkerclaw-tinker",
  "tinkerclaw-budget-panel",
  "tinkerclaw-tinker-bridge",
  "openai",
  "anthropic",
  "codex",
  "memory-core",
];
export function project(pkg, lock) {
  const dependencies = { ...pkg.dependencies };
  const refs = { ...lock.importers["."].dependencies };
  delete dependencies["@whatsmeow-node/linux-x64"];
  delete refs["@whatsmeow-node/linux-x64"];
  for (const id of plugins) {
    for (const [name, ref] of Object.entries(
      lock.importers[`extensions/${id}`]?.dependencies ?? {},
    )) {
      if (refs[name] && refs[name].version.split("(")[0] !== ref.version.split("(")[0])
        throw Error(`Conflicting ${name} in ${id}`);
      dependencies[name] ??= ref.specifier;
      refs[name] ??= ref;
    }
  }
  if (refs["better-sqlite3"].version !== "12.8.0") throw Error("Review SQLite prebuild pin");
  const { name, version, type, main, exports, imports, packageManager, pnpm } = pkg;
  return {
    manifest: { name, version, type, main, exports, imports, dependencies },
    installer: {
      private: true,
      packageManager,
      dependencies,
      pnpm: { overrides: pnpm.overrides, packageExtensions: pnpm.packageExtensions },
    },
    lock: { ...lock, patchedDependencies: undefined, importers: { ".": { dependencies: refs } } },
  };
}
export function digest(data) {
  return createHash("sha256").update(data).digest("hex");
}
export function verify(data, expected) {
  if (digest(data) !== expected) throw Error("SHA256 mismatch");
  return data;
}
export function audit(root) {
  const files = {};
  const seen = new Set();
  function walk(dir) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      const path = dir ? `${dir}/${name}` : name;
      const file = join(root, path);
      const stat = lstatSync(file);
      if (
        seen.has(path.toLowerCase()) ||
        /[<>:"\\|?*]|[. ]$/.test(name) ||
        /^(\.env(?:\..*)?|\.npmrc|\.git|\.openclaw|auth-profiles\.json|openclaw\.json|credentials\.json|sessions\.json|.*\.(?:pem|key|sqlite|db|dylib))$/i.test(
          name,
        )
      )
        throw Error(`Unsafe path ${path}`);
      seen.add(path.toLowerCase());
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      if (!stat.isFile()) throw Error(`Not regular: ${path}`);
      const data = readFileSync(file);
      // QuickJS names its portable WebAssembly side modules .so.
      if (/\.so(?:\.\d+)*$/i.test(name) &&
          !(path.startsWith("node_modules/quickjs-wasi/extensions/") &&
            data.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))))
        throw Error(`Unexpected shared library: ${path}`);
      if (data.subarray(0, 4).toString() === "\x7fELF") throw Error(`ELF: ${path}`);
      if (/\.(node|dll|exe)$/i.test(name) || data.subarray(0, 2).toString() === "MZ") {
        const pe = data.length >= 64 ? data.readUInt32LE(60) : 0;
        if (
          !pe ||
          pe + 6 > data.length ||
          data.readUInt16LE(0) !== 0x5a4d ||
          data.readUInt32LE(pe) !== 0x4550 ||
          data.readUInt16LE(pe + 4) !== 0x8664
        )
          throw Error(`Not PE x64: ${path}`);
      }
      files[path] = digest(data);
    }
  }
  walk("");
  return files;
}
