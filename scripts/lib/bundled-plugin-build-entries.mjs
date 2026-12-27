import fs from "node:fs";
import path from "node:path";
import {
  BUNDLED_PLUGIN_ROOT_DIR,
  bundledDistPluginFile,
  bundledPluginFile,
} from "./bundled-plugin-paths.mjs";
import { shouldBuildBundledCluster } from "./optional-bundled-clusters.mjs";

const TOP_LEVEL_PUBLIC_SURFACE_EXTENSIONS = new Set([".ts", ".js", ".mts", ".cts", ".mjs", ".cjs"]);
export const NON_PACKAGED_BUNDLED_PLUGIN_DIRS = new Set(["qa-channel", "qa-lab", "qa-matrix"]);
// FORK 2026-06-02 (S5b): upstream's `extensions/whatsapp` is kept on disk as a
// DORMANT overlay so future `git merge upstream/main` stops re-conflicting on
// its ~260 files, but it is NEVER built or shipped — our active channel is
// `extensions/tinkerclaw-whatsapp`. The dormant dir imports SDK exports that
// our fork has dropped (e.g. text-chunking.ts `convertMarkdownTables`,
// string-coerce-runtime.ts `normalizeStringEntries`), so building it crashes
// tsdown with MISSING_EXPORT. Excluding it here keeps the dir present-but-inert.
// To resurrect it, remove its name from this set and reconcile the SDK surface.
// Re-add after every upstream merge (apply-fork-wiring), like the neverBundle list.
//
// FORK 2026-06-02 (S5a): same overlay-not-delete strategy applied to the ~14
// upstream extension dirs our fork had deleted (they kept re-conflicting on
// every `git merge upstream/main` as add/delete churn). They are restored from
// upstream/main onto disk so merges stop conflicting, but stay DORMANT: NOT in
// plugins.allow, NOT enabled, and build-excluded here (tsdown otherwise compiles
// every bundled extension and the SDK divergence trips MISSING_EXPORT). To
// resurrect any of them, remove its name from this set and reconcile the SDK
// surface. Re-add after every upstream merge (apply-fork-wiring).
export const DORMANT_OVERLAY_PLUGIN_DIRS = new Set([
  "whatsapp",
  // S5a overlay-not-delete restores (dormant):
  "admin-http-rpc",
  "canvas",
  "clickclack",
  "codex-supervisor",
  "copilot",
  "diffs-language-pack",
  "file-transfer",
  "gmi",
  "novita",
  "oc-path",
  "pixverse",
  "policy",
  "sms",
  "workboard",
]);
const toPosixPath = (value) => value.replaceAll("\\", "/");

function readBundledPluginPackageJson(packageJsonPath) {
  if (!fs.existsSync(packageJsonPath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  } catch {
    return null;
  }
}

function isManifestlessBundledRuntimeSupportPackage(params) {
  const packageName = typeof params.packageJson?.name === "string" ? params.packageJson.name : "";
  if (packageName !== `@openclaw/${params.dirName}`) {
    return false;
  }
  return params.topLevelPublicSurfaceEntries.length > 0;
}

function collectPluginSourceEntries(packageJson) {
  let packageEntries = Array.isArray(packageJson?.openclaw?.extensions)
    ? packageJson.openclaw.extensions.filter(
        (entry) => typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  const setupEntry =
    typeof packageJson?.openclaw?.setupEntry === "string" &&
    packageJson.openclaw.setupEntry.trim().length > 0
      ? packageJson.openclaw.setupEntry
      : undefined;
  if (setupEntry) {
    packageEntries = Array.from(new Set([...packageEntries, setupEntry]));
  }
  return packageEntries.length > 0 ? packageEntries : ["./index.ts"];
}

function shouldStageBundledPluginRuntimeDependencies(packageJson) {
  return packageJson?.openclaw?.bundle?.stageRuntimeDependencies === true;
}

function collectTopLevelPublicSurfaceEntries(pluginDir) {
  if (!fs.existsSync(pluginDir)) {
    return [];
  }

  return fs
    .readdirSync(pluginDir, { withFileTypes: true })
    .flatMap((dirent) => {
      if (!dirent.isFile()) {
        return [];
      }

      const ext = path.extname(dirent.name);
      if (!TOP_LEVEL_PUBLIC_SURFACE_EXTENSIONS.has(ext)) {
        return [];
      }

      const normalizedName = dirent.name.toLowerCase();
      if (
        /\.d\.[cm]?ts$/u.test(normalizedName) ||
        /^config-api\.(?:[cm]?[jt]s)$/u.test(normalizedName) ||
        normalizedName.includes(".test.") ||
        normalizedName.includes(".spec.") ||
        normalizedName.includes(".fixture.") ||
        normalizedName.includes(".snap")
      ) {
        return [];
      }

      return [`./${dirent.name}`];
    })
    .toSorted((left, right) => left.localeCompare(right));
}

export function collectBundledPluginBuildEntries(params = {}) {
  const cwd = params.cwd ?? process.cwd();
  const env = params.env ?? process.env;
  const extensionsRoot = path.join(cwd, BUNDLED_PLUGIN_ROOT_DIR);
  const entries = [];

  for (const dirent of fs.readdirSync(extensionsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) {
      continue;
    }
    // Dormant upstream overlays live on disk for merge de-confliction but are
    // never compiled, packed, or staged. See DORMANT_OVERLAY_PLUGIN_DIRS.
    if (DORMANT_OVERLAY_PLUGIN_DIRS.has(dirent.name)) {
      continue;
    }
    // `.disabled*` overlays (e.g. *.disabled-hostver) are host-disabled variants
    // kept on disk for merge de-confliction, same as dormant overlays — never
    // compiled. Skipping them keeps a stale disabled extension (e.g. an SDK
    // export it no longer resolves) from breaking the whole build.
    if (dirent.name.includes(".disabled")) {
      continue;
    }

    const pluginDir = path.join(extensionsRoot, dirent.name);
    const manifestPath = path.join(pluginDir, "openclaw.plugin.json");
    const hasManifest = fs.existsSync(manifestPath);
    const packageJsonPath = path.join(pluginDir, "package.json");
    const packageJson = readBundledPluginPackageJson(packageJsonPath);
    const topLevelPublicSurfaceEntries = collectTopLevelPublicSurfaceEntries(pluginDir);
    if (
      !hasManifest &&
      !isManifestlessBundledRuntimeSupportPackage({
        dirName: dirent.name,
        packageJson,
        topLevelPublicSurfaceEntries,
      })
    ) {
      continue;
    }
    if (!shouldBuildBundledCluster(dirent.name, env, { packageJson })) {
      continue;
    }

    entries.push({
      id: dirent.name,
      hasManifest,
      hasPackageJson: packageJson !== null,
      packageJson,
      sourceEntries: Array.from(
        new Set([
          ...(hasManifest ? collectPluginSourceEntries(packageJson) : []),
          ...topLevelPublicSurfaceEntries,
        ]),
      ),
    });
  }

  return entries;
}

export function listBundledPluginBuildEntries(params = {}) {
  return Object.fromEntries(
    collectBundledPluginBuildEntries(params).flatMap(({ id, sourceEntries }) =>
      sourceEntries.map((entry) => {
        const normalizedEntry = entry.replace(/^\.\//, "");
        const entryKey = bundledPluginFile(id, normalizedEntry.replace(/\.[^.]+$/u, ""));
        return [entryKey, toPosixPath(path.join(BUNDLED_PLUGIN_ROOT_DIR, id, normalizedEntry))];
      }),
    ),
  );
}

export function listBundledPluginPackArtifacts(params = {}) {
  const entries = collectBundledPluginBuildEntries(params).filter(
    ({ id }) => !NON_PACKAGED_BUNDLED_PLUGIN_DIRS.has(id),
  );
  const artifacts = new Set();

  for (const { id, hasManifest, hasPackageJson, sourceEntries } of entries) {
    if (hasManifest) {
      artifacts.add(bundledDistPluginFile(id, "openclaw.plugin.json"));
    }
    if (hasPackageJson) {
      artifacts.add(bundledDistPluginFile(id, "package.json"));
    }
    for (const entry of sourceEntries) {
      const normalizedEntry = entry.replace(/^\.\//, "").replace(/\.[^.]+$/u, "");
      artifacts.add(bundledDistPluginFile(id, `${normalizedEntry}.js`));
    }
  }

  return [...artifacts].toSorted((left, right) => left.localeCompare(right));
}

export function listBundledPluginRuntimeDependencies(params = {}) {
  const runtimeDependencies = new Set();

  for (const { packageJson } of collectBundledPluginBuildEntries(params)) {
    if (!shouldStageBundledPluginRuntimeDependencies(packageJson)) {
      continue;
    }

    for (const dependencyName of Object.keys(packageJson?.dependencies ?? {})) {
      runtimeDependencies.add(dependencyName);
    }

    for (const dependencyName of Object.keys(packageJson?.optionalDependencies ?? {})) {
      runtimeDependencies.add(dependencyName);
    }
  }

  return [...runtimeDependencies].toSorted((left, right) => left.localeCompare(right));
}
