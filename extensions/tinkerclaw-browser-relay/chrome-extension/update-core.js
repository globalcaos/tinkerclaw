/**
 * FORK: the extension updates its own folder. This file is the part without any chrome.* call, so
 * the tests run it as it is: read the list of files the relay offers, check it, check the folder,
 * write the files and put the old ones back when something goes wrong.
 *
 * Chrome forbids running downloaded code, so nothing here runs what it downloads: the files go to
 * the folder Chrome loaded the extension from and chrome.runtime.reload() reads them from there.
 *
 * Do not rename or remove an export of this file, updates.js, update-key.js or messages.js. If Chrome
 * is closed in the middle of an update, the folder holds files of two versions, and each must still
 * find the names it imports from the others: that is what lets the extension start and undo it.
 */

const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const VERSION = /^\d{1,5}(\.\d{1,5}){0,3}$/;
const PATH_PART = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,80}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FOLDER_CHECK_FILE = "update-check.txt";
const MANIFEST = "manifest.json";

/** `code` is one of the keys under "error" in messages.js. */
export class UpdateError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

/** Chrome's version rule: up to four numbers, compared one by one, missing ones are 0. */
export function isNewerVersion(candidate, current) {
  if (!VERSION.test(candidate) || !VERSION.test(current)) {
    return false;
  }
  const a = candidate.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < 4; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) {
      return (a[i] ?? 0) > (b[i] ?? 0);
    }
  }
  return false;
}

/** The only paths an update may hold: up to four plain names, no "..", nothing hidden. */
export function isPlainPath(path) {
  const parts = typeof path === "string" ? path.split("/") : [];
  return parts.length >= 1 && parts.length <= 4 && parts.every((part) => PATH_PART.test(part));
}

/** The relay's answer, or an UpdateError when it is not exactly what we expect. */
export function parseUpdate(raw) {
  const bad = (detail) => new UpdateError("bad-files", detail);
  if (!raw || typeof raw !== "object" || !VERSION.test(raw.version) || !Array.isArray(raw.files)) {
    throw bad("not an update list");
  }
  if (raw.files.length > MAX_FILES) {
    throw bad("too many files");
  }
  const seen = new Set();
  let total = 0;
  const files = raw.files.map((file) => {
    if (!file || !isPlainPath(file.path) || !SHA256.test(file.sha256)) {
      throw bad("unexpected file entry");
    }
    if (!Number.isSafeInteger(file.size) || file.size < 0) {
      throw bad(`size of ${file.path}`);
    }
    // macOS and Windows folders ignore case: two names that differ only in case are one file there.
    const key = file.path.toLowerCase();
    if (seen.has(key)) {
      throw bad(`${file.path} is listed twice`);
    }
    seen.add(key);
    total += file.size;
    return { path: file.path, size: file.size, sha256: file.sha256 };
  });
  if (total > MAX_TOTAL_BYTES) {
    throw bad("too large");
  }
  if (!files.some((file) => file.path === MANIFEST)) {
    throw bad("no manifest.json");
  }
  return {
    version: raw.version,
    files,
    signature: typeof raw.signature === "string" ? raw.signature : "",
  };
}

/** The bytes a release signature covers: version and every file. The signer builds them here too. */
export function signedBytes({ version, files }) {
  const lines = files
    .map((file) => `${file.sha256} ${file.size} ${file.path}`)
    .toSorted((a, b) => (a < b ? -1 : 1));
  return new TextEncoder().encode(
    ["tinkerclaw-extension-update-v1", version, ...lines, ""].join("\n"),
  );
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** With a public key in the extension, an update without its valid signature is refused. */
export async function checkSignature(update, publicKey) {
  if (!publicKey) {
    return;
  }
  let valid = false;
  try {
    const algorithm = { name: "Ed25519" };
    const key = await crypto.subtle.importKey("raw", fromBase64(publicKey), algorithm, false, [
      "verify",
    ]);
    valid = await crypto.subtle.verify(
      algorithm,
      key,
      fromBase64(update.signature),
      signedBytes(update),
    );
  } catch (err) {
    throw new UpdateError("bad-signature", String(err));
  }
  if (!valid) {
    throw new UpdateError("bad-signature");
  }
}

/**
 * What the new manifest may do that the running one may not. Chrome can turn an extension off when
 * this grows, so such an update waits for a click.
 */
export function addedPermissions(current, next) {
  const reach = (manifest) => [
    ...(manifest.permissions ?? []),
    ...(manifest.host_permissions ?? []),
    ...(manifest.content_scripts ?? []).flatMap((script) => script.matches ?? []),
  ];
  const had = new Set(reach(current));
  const everySite = had.has("<all_urls>");
  return [...new Set(reach(next))].filter(
    (entry) => !had.has(entry) && !(everySite && entry.includes("://")),
  );
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function fetchChecked(file, fetchFile) {
  const bytes = await fetchFile(file.path);
  if (bytes.length !== file.size || (await sha256Hex(bytes)) !== file.sha256) {
    throw new UpdateError("bad-files", `${file.path} does not match its hash`);
  }
  return bytes;
}

/** The new version's manifest.json, checked against the list and against the running extension. */
export async function downloadManifest(update, fetchFile, running) {
  const entry = update.files.find((file) => file.path === MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(await fetchChecked(entry, fetchFile)));
  } catch (err) {
    throw err instanceof UpdateError ? err : new UpdateError("bad-files", "manifest.json");
  }
  if (
    manifest?.manifest_version !== 3 ||
    manifest.name !== running.name ||
    manifest.version !== update.version
  ) {
    throw new UpdateError("bad-files", "manifest.json is for something else");
  }
  return manifest;
}

/** Every file of the update, each one checked. Nothing has been written when this returns. */
export async function downloadFiles(update, fetchFile) {
  const files = new Map();
  for (const file of update.files) {
    files.set(file.path, await fetchChecked(file, fetchFile));
  }
  return files;
}

// --- The folder -----------------------------------------------------------------------------------
// `dir` is a FileSystemDirectoryHandle. A file written through it is swapped into place when its
// stream closes, so one file is never half old and half new; only the set of files can be.

async function parentOf(dir, path, create) {
  const parts = path.split("/");
  const name = parts.pop();
  let parent = dir;
  for (const part of parts) {
    parent = await parent.getDirectoryHandle(part, { create });
  }
  return { parent, name };
}

async function readFile(dir, path) {
  try {
    const { parent, name } = await parentOf(dir, path, false);
    const file = await (await parent.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch (err) {
    if (err?.name === "NotFoundError") {
      return null;
    }
    throw err;
  }
}

function sameBytes(a, b) {
  return a !== null && a.length === b.length && a.every((byte, i) => byte === b[i]);
}

async function writeFile(dir, path, bytes) {
  const { parent, name } = await parentOf(dir, path, true);
  const stream = await (await parent.getFileHandle(name, { create: true })).createWritable();
  await stream.write(bytes);
  await stream.close();
  if (!sameBytes(await readFile(dir, path), bytes)) {
    throw new Error(`${path} was not written`);
  }
}

async function removeFile(dir, path) {
  const { parent, name } = await parentOf(dir, path, false);
  await parent.removeEntry(name);
}

/**
 * Is this the folder Chrome runs the extension from? The name in its manifest.json rules out a wrong
 * folder before anything is written to it. Then a random text is written there and read back through
 * the extension's own address, which only works in the real one, not in a second copy.
 */
export async function checkFolder(dir, { name, readInstalled }) {
  let found;
  try {
    found = JSON.parse(new TextDecoder().decode(await readFile(dir, MANIFEST))).name;
  } catch {
    found = undefined;
  }
  if (found !== name) {
    throw new UpdateError("wrong-folder");
  }
  const nonce = crypto.randomUUID();
  let seen;
  try {
    await writeFile(dir, FOLDER_CHECK_FILE, new TextEncoder().encode(nonce));
    seen = await readInstalled(FOLDER_CHECK_FILE);
  } catch (err) {
    throw new UpdateError("write", String(err));
  } finally {
    await removeFile(dir, FOLDER_CHECK_FILE).catch(() => {});
  }
  if (seen !== nonce) {
    throw new UpdateError("wrong-folder", "another copy of the extension");
  }
}

/**
 * Write the files that changed, manifest.json last. The files they replace go to the store first, so
 * an update that stops half-way is undone: here when a write fails, by undoUpdate() at the next start
 * when Chrome was closed. Files the new version no longer has are left where they are; nothing loads
 * them.
 */
export async function applyUpdate({ dir, store, files, version }) {
  const replaced = [];
  for (const [path, bytes] of files) {
    const old = await readFile(dir, path);
    if (!sameBytes(old, bytes)) {
      replaced.push({ path, bytes: old });
    }
  }
  // New files first, so whatever is written next can already import them.
  const rank = (file) => (file.path === MANIFEST ? 2 : file.bytes === null ? 0 : 1);
  replaced.sort((a, b) => rank(a) - rank(b));
  importsFirst(replaced, files);
  if (replaced.length === 0) {
    return;
  }
  await store.set("backup", { to: version, files: replaced });
  try {
    for (const { path } of replaced) {
      await writeFile(dir, path, files.get(path));
    }
  } catch (err) {
    await undoUpdate({ dir, store });
    throw new UpdateError("write", String(err));
  }
  await store.delete("backup");
}

/** The relative modules a new file imports, as paths in the extension folder. */
function importsOf(path, bytes) {
  const text = new TextDecoder().decode(bytes);
  const base = path.split("/").slice(0, -1);
  const found = [];
  for (const [, spec] of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    const parts = [...base];
    for (const part of spec.split("/")) {
      if (part === "..") {
        parts.pop();
      } else if (part !== ".") {
        parts.push(part);
      }
    }
    found.push(parts.join("/"));
  }
  return found;
}

/**
 * Reorder changed files, in place, so a module is written after every changed module it imports.
 * Chrome closed half-way then leaves new modules under old importers, which still find the exports
 * they use (README: exports are never renamed or removed), and never a new importer over an old
 * module that lacks an export it needs: such a worker cannot start, and with it the undo.
 * Keeps the given order otherwise; manifest.json stays last.
 */
function importsFirst(replaced, files) {
  const pending = new Map(replaced.map((file) => [file.path, file]));
  const ordered = [];
  const visit = (file, trail) => {
    if (!pending.has(file.path) || trail.has(file.path)) {
      return; // already placed, or an import cycle: keep the given order there
    }
    trail.add(file.path);
    if (file.path !== MANIFEST) {
      for (const dep of importsOf(file.path, files.get(file.path))) {
        const target = pending.get(dep);
        if (target && target.path !== MANIFEST) {
          visit(target, trail);
        }
      }
    }
    pending.delete(file.path);
    ordered.push(file);
  };
  for (const file of replaced) {
    visit(file, new Set());
  }
  replaced.splice(0, replaced.length, ...ordered);
}

/** Put back the files an unfinished update replaced. Returns whether there was one. */
export async function undoUpdate({ dir, store }) {
  const backup = await store.get("backup");
  if (!backup) {
    return false;
  }
  let failed = null;
  for (const { path, bytes } of backup.files.toReversed()) {
    try {
      const now = await readFile(dir, path);
      if (bytes === null) {
        if (now !== null) {
          await removeFile(dir, path);
        }
      } else if (!sameBytes(now, bytes)) {
        await writeFile(dir, path, bytes);
      }
    } catch (err) {
      failed = err;
    }
  }
  if (failed) {
    throw new UpdateError("interrupted", String(failed));
  }
  await store.delete("backup");
  return true;
}

/** What has to outlive a reload and is not plain text: the folder handle and the replaced files. */
export function openStore() {
  const run = async (mode, action) => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("tinkerclaw-update", 1);
      open.addEventListener("upgradeneeded", () => open.result.createObjectStore("values"));
      open.addEventListener("success", () => resolve(open.result));
      open.addEventListener("error", () => reject(open.error));
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("values", mode);
        const request = action(tx.objectStore("values"));
        tx.addEventListener("complete", () => resolve(request.result));
        tx.addEventListener("abort", () => reject(tx.error));
      });
    } finally {
      db.close();
    }
  };
  return {
    get: (key) => run("readonly", (values) => values.get(key)),
    set: (key, value) => run("readwrite", (values) => values.put(value, key)),
    delete: (key) => run("readwrite", (values) => values.delete(key)),
  };
}
