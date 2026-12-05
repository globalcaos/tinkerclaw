#!/usr/bin/env node
/**
 * Sign a release of the Chrome extension (extensions/tinkerclaw-browser-relay/chrome-extension), the
 * way scripts/phone-door/pack.mjs signs the phone's content pack: ed25519, the private key only on
 * the signer's machine, the public key inside the extension.
 *
 *   node scripts/browser-extension-sign.mjs keygen   # once: private.pem (600) and public.b64
 *   node scripts/browser-extension-sign.mjs sign     # after every version bump: chrome-extension.sig
 *
 * The signature covers the version and the path, size and sha256 of every file. The relay serves it
 * beside the list of files, and an extension that carries the public key (update-key.js) refuses an
 * update without it. Any later edit of a file makes it invalid: sign last, then commit the .sig.
 *
 * Env: OPENCLAW_EXTENSION_KEY_DIR (default ~/.config/tinkerclaw-extension). Keep that folder off the
 * machine the gateway runs on: the signature protects the browsers when that machine is taken over.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isPlainPath,
  signedBytes,
} from "../extensions/tinkerclaw-browser-relay/chrome-extension/update-core.js";

export const EXTENSION_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../extensions/tinkerclaw-browser-relay/chrome-extension",
);

function keyDir() {
  return (
    process.env.OPENCLAW_EXTENSION_KEY_DIR ||
    path.join(os.homedir(), ".config", "tinkerclaw-extension")
  );
}

/** The raw 32-byte key, as update-key.js holds it. */
export function publicKeyText(key) {
  return crypto
    .createPublicKey(key)
    .export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("base64");
}

/** The same list the relay publishes (src/browser/chrome-extension-update.ts). */
export function releaseOf(dir) {
  const files = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      const data = fs.readFileSync(full);
      return {
        path: path.relative(dir, full).split(path.sep).join("/"),
        size: data.length,
        sha256: crypto.createHash("sha256").update(data).digest("hex"),
      };
    })
    .filter((file) => isPlainPath(file.path));
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  return { version, files };
}

export function signRelease(dir, privateKey) {
  return crypto.sign(null, signedBytes(releaseOf(dir)), privateKey).toString("base64");
}

function keygen() {
  const dir = keyDir();
  const privateFile = path.join(dir, "private.pem");
  if (fs.existsSync(privateFile)) {
    throw new Error(
      `${privateFile} exists; a new key would lock out every extension that has the old one`,
    );
  }
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(privateFile, privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
  });
  fs.writeFileSync(path.join(dir, "public.b64"), `${publicKeyText(privateKey)}\n`);
  console.log(`private key: ${privateFile}`);
  console.log(`public key, for update-key.js: ${publicKeyText(privateKey)}`);
}

async function sign() {
  const privateKey = crypto.createPrivateKey(fs.readFileSync(path.join(keyDir(), "private.pem")));
  const { UPDATE_PUBLIC_KEY } = await import(
    pathToFileURL(path.join(EXTENSION_DIR, "update-key.js")).href
  );
  if (UPDATE_PUBLIC_KEY !== publicKeyText(privateKey)) {
    throw new Error("update-key.js does not hold the public half of this key; put it there first");
  }
  fs.writeFileSync(`${EXTENSION_DIR}.sig`, `${signRelease(EXTENSION_DIR, privateKey)}\n`);
  console.log(`signed version ${releaseOf(EXTENSION_DIR).version}: ${EXTENSION_DIR}.sig`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = { keygen, sign }[process.argv[2] ?? ""];
  if (!command) {
    console.error("usage: browser-extension-sign.mjs keygen|sign");
    process.exit(2);
  }
  await command();
}
