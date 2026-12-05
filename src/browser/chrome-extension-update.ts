import { createHash } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

/**
 * FORK: a relay serves the files of the Chrome extension it ships with, so a browser that loaded the
 * extension from a folder can update that folder itself (chrome-extension/updates.js). Two plugins can
 * own the relay's port and whichever binds first serves it, so both relays use this.
 */

export const EXTENSION_UPDATE_PATH = "/extension/update";
const EXTENSION_FILES_PREFIX = `${EXTENSION_UPDATE_PATH}/files/`;

// Same rule as the extension's own check (chrome-extension/update-core.js): plain names only, so no
// "..", no hidden file and no editor leftover is ever published.
const PATH_PART = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,80}$/;

export type ChromeExtensionUpdate = {
  version: string;
  files: Array<{ path: string; size: number; sha256: string }>;
  /** Detached signature over the list, when the release was signed (scripts/browser-extension-sign.mjs). */
  signature?: string;
};

type UpdateSnapshot = { update: ChromeExtensionUpdate; contents: Map<string, Buffer> };

function listFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!PATH_PART.test(entry.name)) {
      continue;
    }
    const name = prefix + entry.name;
    if (entry.isDirectory()) {
      out.push(...listFiles(path.join(dir, entry.name), `${name}/`));
    } else if (entry.isFile()) {
      out.push(name);
    }
  }
  return out.toSorted();
}

export function readChromeExtensionUpdate(dir: string): UpdateSnapshot {
  const contents = new Map(
    listFiles(dir).map((name) => [name, fs.readFileSync(path.join(dir, name))] as const),
  );
  const manifest = JSON.parse(contents.get("manifest.json")?.toString("utf8") ?? "null") as {
    version?: unknown;
  } | null;
  if (typeof manifest?.version !== "string") {
    throw new Error(`no extension manifest in ${dir}`);
  }
  const signatureFile = `${dir}.sig`;
  const signature = fs.existsSync(signatureFile)
    ? fs.readFileSync(signatureFile, "utf8").trim()
    : "";
  return {
    update: {
      version: manifest.version,
      files: Array.from(contents, ([name, data]) => ({
        path: name,
        size: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
      })),
      ...(signature ? { signature } : {}),
    },
    contents,
  };
}

/**
 * GET /extension/update lists the files of the extension this gateway ships; GET
 * /extension/update/files/<path> returns one of them. Everything is read once and kept, so the list
 * and the files always belong together, and a request path is only ever a key looked up in that list:
 * it never reaches the file system.
 *
 * Returns false when the path is not one of these. The caller has already checked the token.
 */
export function createChromeExtensionUpdateRoute(opts: {
  dir: string;
  warn: (message: string) => void;
}): (req: IncomingMessage, res: ServerResponse, pathname: string) => boolean {
  let snapshot: UpdateSnapshot | null = null;
  return (req, res, pathname) => {
    if (pathname !== EXTENSION_UPDATE_PATH && !pathname.startsWith(EXTENSION_FILES_PREFIX)) {
      return false;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" });
      res.end("Method Not Allowed");
      return true;
    }
    try {
      snapshot ??= readChromeExtensionUpdate(opts.dir);
    } catch (err) {
      opts.warn(`extension update not served: ${err instanceof Error ? err.message : String(err)}`);
      res.writeHead(404);
      res.end("not found");
      return true;
    }
    // The bytes are never meant to be opened as a page on the relay's own address.
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (pathname === EXTENSION_UPDATE_PATH) {
      res.writeHead(200, { ...headers, "Content-Type": "application/json" });
      res.end(JSON.stringify(snapshot.update));
      return true;
    }
    const file = snapshot.contents.get(pathname.slice(EXTENSION_FILES_PREFIX.length));
    if (!file) {
      res.writeHead(404);
      res.end("not found");
      return true;
    }
    res.writeHead(200, {
      ...headers,
      "Content-Type": "application/octet-stream",
      "Content-Length": file.length,
    });
    res.end(file);
    return true;
  };
}
