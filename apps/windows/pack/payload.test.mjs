import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import yaml from "yaml";
import { audit, project, verify, digest } from "./payload.mjs";

test("project only the Windows production importer without mutating Linux inputs", () => {
  const pkg = JSON.parse(readFileSync("package.json"));
  const source = yaml.parse(readFileSync("pnpm-lock.yaml", "utf8"));
  const { manifest, lock } = project(pkg, source);
  assert.ok(pkg.dependencies["@whatsmeow-node/linux-x64"]);
  assert.ok(source.importers["."].dependencies["@whatsmeow-node/linux-x64"]);
  assert.equal(manifest.dependencies["@whatsmeow-node/linux-x64"], undefined);
  assert.ok(manifest.dependencies["@whatsmeow-node/whatsmeow-node"]);
  assert.ok(manifest.dependencies["@openai/codex"]);
  assert.deepEqual(Object.keys(lock.importers), ["."]);
  assert.deepEqual(
    Object.keys(lock.importers["."].dependencies).sort(),
    Object.keys(manifest.dependencies).sort(),
  );
  assert.equal(manifest.devDependencies, undefined);
});
test("refuse tampering", () =>
  assert.throws(() => verify(Buffer.from("bad"), digest("good")), /SHA256/));
test("QuickJS side modules must be WebAssembly", (t) => {
  const root = mkdtempSync(join(tmpdir(), "win-wasm-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const dir = join(root, "node_modules/quickjs-wasi/extensions/base64");
  mkdirSync(dir, {recursive:true});
  const file = join(dir, "base64.so");
  writeFileSync(file, Buffer.from([0,97,115,109,1,0,0,0]));
  assert.equal(Object.keys(audit(root)).length, 1);
  writeFileSync(file, "unknown");
  assert.throws(() => audit(root), /shared library/);
});
test("audit rejects foreign machine code and private state", (t) => {
  const root = mkdtempSync(join(tmpdir(), "win-audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "node.exe");
  const pe = Buffer.alloc(100);
  pe.write("MZ");
  pe.writeUInt32LE(64, 60);
  pe.write("PE", 64);
  pe.writeUInt16LE(0x8664, 68);
  writeFileSync(file, pe);
  assert.deepEqual(audit(root), { "node.exe": digest(pe) });
  pe.writeUInt16LE(0xaa64, 68);
  writeFileSync(file, pe);
  assert.throws(() => audit(root), /PE x64/);
  writeFileSync(file, Buffer.from([127, 69, 76, 70]));
  assert.throws(() => audit(root), /ELF/);
  writeFileSync(join(root, ".env"), "");
  assert.throws(() => audit(root), /Unsafe path/);
});
