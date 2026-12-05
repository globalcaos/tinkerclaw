import { createHash } from "node:crypto";
import fs from "node:fs";
import http, { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  createChromeExtensionUpdateRoute,
  readChromeExtensionUpdate,
  type ChromeExtensionUpdate,
} from "openclaw/plugin-sdk/fork-browser-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundledChromeExtensionDir } from "./chrome-extension-files.js";

const BUNDLED = path.resolve(
  import.meta.dirname,
  "../../../tinkerclaw-browser-relay/chrome-extension",
);

/** fetch() tidies a path before it leaves; this sends exactly what it is given. */
async function rawGet(port: number, rawPath: string, method = "GET") {
  return await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("bundledChromeExtensionDir", () => {
  it("finds the source tree from src/browser and src/cli", () => {
    expect(bundledChromeExtensionDir()).toBe(BUNDLED);
    expect(bundledChromeExtensionDir(path.resolve(import.meta.dirname, "../cli"))).toBe(BUNDLED);
  });

  it("finds the copy beside the built plugins when the code runs from the root of dist", () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ext-dist-"));
    const built = path.join(dist, "extensions/tinkerclaw-browser-relay/chrome-extension");
    fs.mkdirSync(built, { recursive: true });
    fs.writeFileSync(path.join(built, "manifest.json"), "{}");
    expect(bundledChromeExtensionDir(dist)).toBe(built);
    fs.rmSync(dist, { recursive: true });
  });
});

describe("extension update route", () => {
  let root = "";
  let dir = "";
  let port = 0;
  let server: http.Server;
  const warn = vi.fn();

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ext-update-"));
    dir = path.join(root, "chrome-extension");
    fs.mkdirSync(path.join(dir, "icons"), { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version: "9.1.0" }));
    fs.writeFileSync(path.join(dir, "background.js"), "// new code\n");
    fs.writeFileSync(path.join(dir, "icons/icon.png"), Buffer.from([0, 255, 1, 254]));
    fs.writeFileSync(path.join(dir, ".hidden"), "never");
    fs.writeFileSync(path.join(root, "outside.txt"), "outside");
    fs.symlinkSync(path.join(root, "outside.txt"), path.join(dir, "link.txt"));
    warn.mockReset();
    const route = createChromeExtensionUpdateRoute({ dir, warn });
    server = createServer((req, res) => {
      const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!route(req, res, pathname)) {
        res.writeHead(418);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true });
  });

  it("lists version, path, size and sha256 of every file, and serves exactly those bytes", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/extension/update`);
    const update = (await res.json()) as ChromeExtensionUpdate;
    expect(update.version).toBe("9.1.0");
    expect(update.files.map((file) => file.path)).toEqual([
      "background.js",
      "icons/icon.png",
      "manifest.json",
    ]);
    expect(update.signature).toBeUndefined();
    for (const file of update.files) {
      const got = await fetch(`http://127.0.0.1:${port}/extension/update/files/${file.path}`);
      const bytes = Buffer.from(await got.arrayBuffer());
      expect(bytes.equals(fs.readFileSync(path.join(dir, file.path)))).toBe(true);
      expect(bytes.length).toBe(file.size);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
      expect(got.headers.get("content-type")).toBe("application/octet-stream");
    }
  });

  it("never reaches a file that is not in its list", async () => {
    for (const name of [
      "../outside.txt",
      "..%2foutside.txt",
      "%2e%2e/outside.txt",
      "%2e%2e%2foutside.txt",
      "icons/../../outside.txt",
      "icons/..%5c..%5coutside.txt",
      "//etc/hosts",
      "%2fetc%2fhosts",
      "link.txt",
      ".hidden",
      "icons",
      "",
      "constructor",
    ]) {
      const { status, body } = await rawGet(port, `/extension/update/files/${name}`);
      expect([404, 418], name).toContain(status);
      expect(body, name).not.toContain("outside");
    }
  });

  it("answers only GET and leaves other paths to the relay", async () => {
    expect((await rawGet(port, "/extension/update", "POST")).status).toBe(405);
    expect((await rawGet(port, "/extension/status")).status).toBe(418);
    expect((await rawGet(port, "/extension/updates")).status).toBe(418);
  });

  it("keeps the files it first read, so a list and its files always match", async () => {
    await rawGet(port, "/extension/update");
    fs.writeFileSync(path.join(dir, "background.js"), "// edited later\n");
    expect((await rawGet(port, "/extension/update/files/background.js")).body).toBe(
      "// new code\n",
    );
  });

  it("passes on the detached signature of a signed release", () => {
    fs.writeFileSync(`${dir}.sig`, "c2lnbmF0dXJl\n");
    expect(readChromeExtensionUpdate(dir).update.signature).toBe("c2lnbmF0dXJl");
  });

  it("answers 404 and says why when this install has no extension files", async () => {
    fs.rmSync(path.join(dir, "manifest.json"));
    expect((await rawGet(port, "/extension/update")).status).toBe(404);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no extension manifest"));
  });
});

describe("the extension in this repo", () => {
  it("is published whole: every file its manifest and pages load is in the list", () => {
    const { update, contents } = readChromeExtensionUpdate(BUNDLED);
    const listed = new Set(update.files.map((file) => file.path));
    const manifest = JSON.parse(contents.get("manifest.json")!.toString("utf8")) as {
      background: { service_worker: string };
      options_page: string;
      icons: Record<string, string>;
      content_scripts: Array<{ js: string[] }>;
    };
    const wanted = [
      manifest.background.service_worker,
      manifest.options_page,
      ...Object.values(manifest.icons),
      ...manifest.content_scripts.flatMap((script) => script.js),
    ];
    for (const [name, data] of contents) {
      if (/\.(js|html)$/.test(name)) {
        const loads = data.toString("utf8").matchAll(/(?:from "\.\/|<script[^>]* src=")([^"]+)"/g);
        wanted.push(...Array.from(loads, (match) => match[1]));
      }
    }
    expect(wanted).toContain("updates.js");
    expect(wanted.filter((name) => !listed.has(name))).toEqual([]);
    expect(readdirNames(BUNDLED)).toEqual(Array.from(listed).toSorted());
  });
});

function readdirNames(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .toSorted();
}
