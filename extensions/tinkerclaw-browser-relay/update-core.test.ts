import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a build script, plain JavaScript without types.
import * as signer from "../../scripts/browser-extension-sign.mjs";
// @ts-expect-error: the extension is plain JavaScript without types.
import * as core from "./chrome-extension/update-core.js";
// @ts-expect-error: as above.
import * as updateKey from "./chrome-extension/update-key.js";
import { bytesOf, FakeFolder, fakeStore } from "./fake-folder.test-support.js";

const EXTENSION = path.resolve(import.meta.dirname, "chrome-extension");
const NAME = "Relay under test";
const sha256 = (bytes: Uint8Array) => crypto.createHash("sha256").update(bytes).digest("hex");

const manifestText = (version: string, extra = {}) =>
  JSON.stringify({ manifest_version: 3, name: NAME, version, ...extra });

const OLD = {
  "README.md": "read me",
  "background.js": "old background",
  "icons/icon.png": "icon",
  "manifest.json": manifestText("1.3.0"),
  "options.js": "old options",
};
const NEW = {
  "README.md": "read me",
  "background.js": "new background",
  "icons/icon.png": "icon",
  "lib/extra.js": "new module",
  "manifest.json": manifestText("1.4.0"),
  "options.js": "new options",
};

function release(files: Record<string, string>, version = "1.4.0") {
  const contents = new Map(Object.entries(files).map(([name, text]) => [name, bytesOf(text)]));
  return {
    contents,
    update: {
      version,
      files: Array.from(contents, ([name, bytes]) => ({
        path: name,
        size: bytes.length,
        sha256: sha256(bytes),
      })),
      signature: "",
    },
    fetchFile: async (name: string) => contents.get(name)!,
  };
}

const codeOf = async (job: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof job === "function" ? job() : job);
    return "ok";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
};

describe("isNewerVersion", () => {
  it("compares number by number, not as text", () => {
    expect(core.isNewerVersion("1.10.0", "1.9.9")).toBe(true);
    expect(core.isNewerVersion("1.3.0", "1.2.1")).toBe(true);
    expect(core.isNewerVersion("2", "1.99.99.99")).toBe(true);
    expect(core.isNewerVersion("1.3.0.1", "1.3")).toBe(true);
  });

  it("is never true for the same or an older version, or for something that is no version", () => {
    for (const other of [
      "1.3.0",
      "1.3",
      "1.2.9",
      "0.9",
      "",
      "v2",
      "2.0.0-beta",
      "1.2.3.4.5",
      "NaN",
    ]) {
      expect(core.isNewerVersion(other, "1.3.0"), other).toBe(false);
    }
  });
});

describe("parseUpdate", () => {
  const good = release(NEW).update;

  it("accepts what the relay sends", () => {
    expect(core.parseUpdate(JSON.parse(JSON.stringify(good)))).toEqual(good);
  });

  it("refuses every path that could leave the folder or hide in it", () => {
    for (const bad of [
      "../evil.js",
      "a/../../evil.js",
      "/etc/hosts",
      "C:\\evil.js",
      "a\\b.js",
      ".hidden",
      "a//b.js",
      "a/",
      "",
      "a/b/c/d/e.js",
      "caf\u00e9.js",
      null,
    ]) {
      const files = [...good.files, { path: bad, size: 1, sha256: "0".repeat(64) }];
      expect(() => core.parseUpdate({ ...good, files }), String(bad)).toThrow("bad-files");
    }
  });

  it("refuses wrong hashes, sizes, doubles, a missing manifest and answers of another shape", () => {
    const [first] = good.files;
    const withFile = (file: object) => ({ ...good, files: [...good.files, file] });
    for (const bad of [
      null,
      "OK",
      {},
      { ...good, version: "latest" },
      { ...good, files: "none" },
      { ...good, files: good.files.filter((file) => file.path !== "manifest.json") },
      withFile({ path: "x.js", size: 1, sha256: "short" }),
      withFile({ path: "x.js", size: -1, sha256: first.sha256 }),
      withFile({ path: "x.js", size: 11 * 1024 * 1024, sha256: first.sha256 }),
      withFile({ ...first, path: first.path.toLowerCase() }),
      { ...good, files: Array.from({ length: 201 }, (_, i) => ({ ...first, path: `f${i}.js` })) },
    ]) {
      expect(() => core.parseUpdate(bad), JSON.stringify(bad)?.slice(0, 80)).toThrow("bad-files");
    }
  });
});

describe("download", () => {
  it("returns every file only when all of them match", async () => {
    const { update, fetchFile, contents } = release(NEW);
    expect(await core.downloadFiles(update, fetchFile)).toEqual(contents);

    const altered = async (name: string) =>
      name === "options.js" ? bytesOf("evl options") : contents.get(name)!;
    expect(await codeOf(core.downloadFiles(update, altered))).toBe("bad-files");
    const cut = async (name: string) =>
      name === "options.js" ? bytesOf("new") : contents.get(name)!;
    expect(await codeOf(core.downloadFiles(update, cut))).toBe("bad-files");
  });

  it("refuses a manifest of another extension, of another version or of no extension", async () => {
    const running = { name: NAME, version: "1.3.0" };
    const tryManifest = async (text: string) => {
      const { update, fetchFile } = release({ ...NEW, "manifest.json": text });
      return await codeOf(core.downloadManifest(update, fetchFile, running));
    };
    expect(await tryManifest(manifestText("1.4.0"))).toBe("ok");
    expect(await tryManifest(manifestText("1.5.0"))).toBe("bad-files");
    expect(await tryManifest(manifestText("1.4.0", { name: "Another one" }))).toBe("bad-files");
    expect(await tryManifest(manifestText("1.4.0", { manifest_version: 2 }))).toBe("bad-files");
    expect(await tryManifest("{ not json")).toBe("bad-files");
    expect(await tryManifest("null")).toBe("bad-files");
  });
});

describe("addedPermissions", () => {
  it("names what is new and ignores what is gone", () => {
    const current = { permissions: ["tabs", "alarms"], host_permissions: ["http://127.0.0.1/*"] };
    const next = {
      permissions: ["tabs", "downloads"],
      host_permissions: ["http://127.0.0.1/*", "<all_urls>"],
      content_scripts: [{ matches: ["https://example.com/*"] }],
    };
    expect(core.addedPermissions(current, next)).toEqual([
      "downloads",
      "<all_urls>",
      "https://example.com/*",
    ]);
    expect(core.addedPermissions({ ...next, permissions: ["tabs", "alarms"] }, current)).toEqual(
      [],
    );
  });

  it("does not call one more site new for an extension that already reaches every site", () => {
    const current = { permissions: ["tabs"], host_permissions: ["<all_urls>"] };
    const next = { ...current, content_scripts: [{ matches: ["https://example.com/*"] }] };
    expect(core.addedPermissions(current, next)).toEqual([]);
  });
});

describe("checkSignature", () => {
  // Made for this run only and never written anywhere.
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKey = signer.publicKeyText(privateKey);
  const signed = {
    ...signer.releaseOf(EXTENSION),
    signature: signer.signRelease(EXTENSION, privateKey),
  };

  it("accepts the signer's own signature over the real extension", async () => {
    expect(await codeOf(core.checkSignature(signed, publicKey))).toBe("ok");
  });

  it("with a key, refuses no signature, another key, a changed file and another version", async () => {
    const other = signer.publicKeyText(crypto.generateKeyPairSync("ed25519").privateKey);
    const [first, ...rest] = signed.files;
    for (const [update, key] of [
      [{ ...signed, signature: "" }, publicKey],
      [{ ...signed, signature: "not base64 !" }, publicKey],
      [signed, other],
      [{ ...signed, version: "99.0.0" }, publicKey],
      [{ ...signed, files: [{ ...first, sha256: "0".repeat(64) }, ...rest] }, publicKey],
      [{ ...signed, files: rest }, publicKey],
    ] as const) {
      expect(await codeOf(core.checkSignature(update, key))).toBe("bad-signature");
    }
  });

  it("without a key there is nothing to check", async () => {
    expect(await codeOf(core.checkSignature({ ...signed, signature: "" }, ""))).toBe("ok");
  });

  it("ships with no key, or with a key that signed exactly these files", async () => {
    const signatureFile = `${EXTENSION}.sig`;
    const signature = fs.existsSync(signatureFile)
      ? fs.readFileSync(signatureFile, "utf8").trim()
      : "";
    const update = { ...signer.releaseOf(EXTENSION), signature };
    expect(await codeOf(core.checkSignature(update, updateKey.UPDATE_PUBLIC_KEY))).toBe("ok");
  });
});

describe("checkFolder", () => {
  const readFrom = (folder: FakeFolder) => async (name: string) =>
    new TextDecoder().decode(folder.files.get(name) ?? new Uint8Array());

  it("accepts the folder Chrome reads the extension from, and leaves nothing behind", async () => {
    const folder = new FakeFolder(OLD);
    await core.checkFolder(folder, { name: NAME, readInstalled: readFrom(folder) });
    expect(folder.text()).toEqual(OLD);
  });

  it("refuses a folder without this extension before writing anything to it", async () => {
    const others: Array<Record<string, string>> = [
      {},
      { "photo.jpg": "holiday" },
      { "manifest.json": "{ not json" },
      { "manifest.json": JSON.stringify({ name: "Another extension" }) },
    ];
    for (const files of others) {
      const folder = new FakeFolder(files);
      const check = core.checkFolder(folder, { name: NAME, readInstalled: readFrom(folder) });
      expect(await codeOf(check)).toBe("wrong-folder");
      expect(folder.log).toEqual([]);
      expect(folder.text()).toEqual(files);
    }
  });

  it("refuses a second copy of the extension that Chrome does not run", async () => {
    const copy = new FakeFolder(OLD);
    const installed = new FakeFolder(OLD);
    const check = core.checkFolder(copy, { name: NAME, readInstalled: readFrom(installed) });
    expect(await codeOf(check)).toBe("wrong-folder");
    expect(copy.text()).toEqual(OLD);
  });
});

describe("applyUpdate and undoUpdate", () => {
  const apply = (dir: FakeFolder, store = fakeStore(), files = NEW) =>
    core.applyUpdate({ dir, store, files: release(files).contents, version: "1.4.0" });

  it("writes only what changed, new files first and manifest.json last", async () => {
    const folder = new FakeFolder(OLD);
    const store = fakeStore();
    await apply(folder, store);
    expect(folder.log).toEqual([
      "write lib/extra.js",
      "write background.js",
      "write options.js",
      "write manifest.json",
    ]);
    expect(folder.text()).toEqual(NEW);
    expect(store.values.size).toBe(0);
  });

  it("writes a changed module before the changed modules that import it", async () => {
    // The relay lists files sorted, so background.js comes before updates.js. If Chrome closes after
    // background.js is written, the new worker imports an export the old updates.js lacks; it
    // cannot start, and with it the code that would undo the update.
    const before = {
      "background.js": 'import { check } from "./updates.js";',
      "lib/deep.js": "export const a = 1;",
      "manifest.json": manifestText("1.3.0"),
      "updates.js": 'import { a } from "./lib/deep.js";\nexport const check = 1;',
    };
    const after = {
      "background.js": 'import { check, retry } from "./updates.js";',
      "lib/deep.js": "export const a = 1;\nexport const b = 2;",
      "manifest.json": manifestText("1.4.0"),
      "updates.js":
        'import { a, b } from "./lib/deep.js";\nexport const check = 1;\nexport const retry = 2;',
    };
    const folder = new FakeFolder(before);
    const files = release(after).contents;
    await core.applyUpdate({ dir: folder, store: fakeStore(), files, version: "1.4.0" });
    expect(folder.log).toEqual([
      "write lib/deep.js",
      "write updates.js",
      "write background.js",
      "write manifest.json",
    ]);
  });

  it("has the replaced files in the store before the first write", async () => {
    const folder = new FakeFolder(OLD);
    const store = fakeStore();
    folder.beforeChange = () => {
      const backup = store.values.get("backup") as { to: string; files: Array<{ path: string }> };
      expect(backup.to).toBe("1.4.0");
      expect(backup.files.map((file) => file.path)).toContain("manifest.json");
    };
    await apply(folder, store);
    expect(folder.log).toHaveLength(4);
  });

  it("puts everything back, whichever write fails", async () => {
    for (const broken of ["lib/extra.js", "background.js", "options.js", "manifest.json"]) {
      const folder = new FakeFolder(OLD);
      const store = fakeStore();
      let failed = false;
      folder.beforeChange = (name) => {
        if (name === broken && !failed) {
          failed = true;
          throw new DOMException("Blocked by Safe Browsing.", "AbortError");
        }
      };
      expect(await codeOf(apply(folder, store)), broken).toBe("write");
      expect(folder.text(), broken).toEqual(OLD);
      expect(store.values.size, broken).toBe(0);
    }
  });

  it("notices a file that did not arrive as written", async () => {
    const folder = new FakeFolder(OLD);
    const original = folder.files.set.bind(folder.files);
    let cut = false;
    folder.files.set = (name, bytes) => {
      const short = name === "options.js" && bytes.length > 0 && !cut;
      cut ||= short;
      return original(name, short ? bytes.slice(0, 3) : bytes);
    };
    expect(await codeOf(apply(folder))).toBe("write");
    expect(folder.text()).toEqual(OLD);
  });

  it("keeps the old files in the store when it cannot put them back yet, and can do it later", async () => {
    const folder = new FakeFolder(OLD);
    const store = fakeStore();
    let writes = 0;
    folder.beforeChange = () => {
      if (++writes > 2) {
        throw new DOMException("permission gone", "NotAllowedError");
      }
    };
    expect(await codeOf(apply(folder, store))).toBe("interrupted");
    expect(folder.text()["background.js"]).toBe("new background");
    expect(folder.text()["manifest.json"]).toBe(OLD["manifest.json"]);

    // Chrome starts again, or the user allows the folder again.
    folder.beforeChange = () => {};
    expect(await core.undoUpdate({ dir: folder, store })).toBe(true);
    expect(folder.text()).toEqual(OLD);
    expect(await core.undoUpdate({ dir: folder, store })).toBe(false);
  });

  it("writes nothing when the folder already holds the new version", async () => {
    const folder = new FakeFolder(NEW);
    await apply(folder);
    expect(folder.log).toEqual([]);
  });
});
