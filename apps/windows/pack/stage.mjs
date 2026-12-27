import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { extract } from "tar";
import yaml from "yaml";
import { audit, digest, plugins, project, verify } from "./payload.mjs";

const nodeUrl = "https://nodejs.org/dist/v24.14.0/win-x64/node.exe";
const nodeHash = "63c259c81e5d472b5f11c8d506070130cb04a1ecf84b80377a34ed6ec9048088";
const sqliteUrl =
  "https://github.com/WiseLibs/better-sqlite3/releases/download/v12.8.0/better-sqlite3-v12.8.0-node-v137-win32-x64.tar.gz";
const sqliteHash = "cf91c2200c721b717a0562ecb399f60575566c5507e72426c96fb85ad2dd3d57";
async function download(url, hash, file, cached) {
  if (cached) {
    writeFileSync(file, verify(readFileSync(cached), hash));
    return;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!res.ok || !res.url.startsWith("https:")) throw Error(`${url}: ${res.status}`);
  writeFileSync(file, verify(Buffer.from(await res.arrayBuffer()), hash));
}
function copy(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    filter(path) {
      const name = basename(path);
      // Git tracks this alias as a symlink. The gateway reads AGENTS.md directly.
      if (resolve(path) === resolve("docs/reference/templates/CLAUDE.md")) return false;
      if (
        [
          "diagrams",
          "node_modules",
          ".bin",
          ".pnpm",
          ".modules.yaml",
          ".pnpm-workspace-state-v1.json",
        ].includes(name) ||
        /\.(map|bak)$/.test(name)
      )
        return false;
      if (lstatSync(path).isSymbolicLink()) throw Error(`Unexpected symlink ${path}`);
      return true;
    },
  });
}
if (process.argv.length !== 3)
  throw Error("Usage: node apps/windows/pack/stage.mjs NEW_OUTPUT_DIRECTORY");
const out = resolve(process.argv[2]);
if (
  existsSync(out) ||
  [resolve("dist"), resolve("tinker-ui/dist"), resolve("apps/windows/runtime")].some((p) =>
    out.startsWith(p + "/"),
  )
)
  throw Error("Use a new directory outside the build inputs");
const lockBytes = readFileSync("pnpm-lock.yaml");
const { manifest, installer, lock } = project(
  JSON.parse(readFileSync("package.json")),
  yaml.parse(lockBytes.toString()),
);
const work = mkdtempSync(join(dirname(out), ".win-pack-"));
const root = join(work, "payload");
try {
  mkdirSync(root);
  for (const path of ["openclaw.mjs", "LICENSE", "docs/reference/templates", "tinker-ui/dist"])
    copy(path, join(root, path));
  mkdirSync(join(root, "runtime"));
  for (const name of ["start.mjs", "bridge.mjs", "owned.mjs"])
    copy(join("apps/windows/runtime", name), join(root, "runtime", name));
  cpSync("dist", join(root, "dist"), {
    recursive: true,
    filter(path) {
      if (
        resolve(path) === resolve("dist/extensions") ||
        basename(path) === "node_modules" ||
        path.endsWith(".map")
      )
        return false;
      if (lstatSync(path).isSymbolicLink()) throw Error(`Unexpected symlink ${path}`);
      return true;
    },
  });
  for (const id of plugins) copy(`dist/extensions/${id}`, join(root, "dist/extensions", id));
  for (const file of [
    "dist/entry.js",
    "tinker-ui/dist/index.html",
    "runtime/start.mjs",
    ...plugins.map((id) => `dist/extensions/${id}/index.js`),
  ])
    if (!lstatSync(join(root, file)).isFile()) throw Error(`Missing ${file}`);
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(work, "package.json"), JSON.stringify(installer));
  writeFileSync(join(work, "pnpm-lock.yaml"), yaml.stringify(lock, { lineWidth: 0 }));
  writeFileSync(
    join(work, "pnpm-workspace.yaml"),
    `packages: ['.']\nsupportedArchitectures:\n  os: [win32]\n  cpu: [x64]\n`,
  );
  writeFileSync(join(work, ".npmrc"), "node-linker=hoisted\npackage-import-method=copy\n");
  if (
    `pnpm@${execFileSync("pnpm", ["--version"], { cwd: work, encoding: "utf8" }).trim()}` !==
    installer.packageManager
  )
    throw Error(`Requires ${installer.packageManager}`);
  execFileSync(
    "pnpm",
    ["install", "--prod", "--frozen-lockfile", "--ignore-scripts", "--os=win32", "--cpu=x64"],
    { cwd: work, stdio: "inherit" },
  );
  const mods = join(root, "node_modules");
  // Only the newly installed tree, never the build host's modules.
  cpSync(join(work, "node_modules"), mods, {
    recursive: true,
    filter(path) {
      const name = basename(path);
      // A Linux-only direct dependency in the source lock is also transitive.
      // pnpm can keep it on a Linux build host even with --os=win32.
      if (path === join(work, "node_modules/@whatsmeow-node/linux-x64")) return false;
      // Koffi ships bindings for several operating systems in a single package.
      if (
        dirname(path) === join(work, "node_modules/koffi/build/koffi") &&
        name !== "win32_x64" && lstatSync(path).isDirectory()
      ) return false;
      return (
        ![".bin", ".pnpm", ".modules.yaml", ".pnpm-workspace-state-v1.json"].includes(name) &&
        !name.endsWith(".map")
      );
    },
  });
  await download(nodeUrl, nodeHash, join(root, "node.exe"), process.env.TC_NODE_EXE);
  const archive = join(work, "sqlite.tgz");
  await download(sqliteUrl, sqliteHash, archive, process.env.TC_SQLITE_TGZ);
  const binding = "build/Release/better_sqlite3.node";
  await extract({
    file: archive,
    cwd: join(mods, "better-sqlite3"),
    strict: true,
    filter: (path) => path === binding,
  });
  const files = audit(root);
  for (const name of [
    `better-sqlite3/${binding}`,
    "sqlite-vec-windows-x64/vec0.dll",
    "@whatsmeow-node/win32-x64/package.json",
    "@lydell/node-pty-win32-x64/package.json",
    "@openai/codex-win32-x64/package.json",
    ...Object.keys(manifest.dependencies).map((n) => `${n}/package.json`),
  ])
    if (!files[`node_modules/${name}`]) throw Error(`Missing ${name}`);
  const report = JSON.stringify(
    {
      platform: "win32-x64",
      nodeUrl,
      nodeHash,
      sqliteUrl,
      sqliteHash,
      lockHash: digest(lockBytes),
      files,
    },
    null,
    2,
  );
  writeFileSync(join(root, "payload-manifest.json"), report);
  renameSync(root, out);
  console.log(
    `${Object.keys(files).length} files; payload-manifest.json SHA256: ${digest(report)}`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
