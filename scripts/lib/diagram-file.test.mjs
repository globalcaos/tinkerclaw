import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pickDiagramFile } from "./diagram-file.mjs";

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "diagram-file-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dist = path.join(home, "dist");
  const own = path.join(home, "own");
  fs.mkdirSync(path.join(dist, "diagrams", "page"), { recursive: true });
  fs.mkdirSync(path.join(own, "page"), { recursive: true });
  const put = (file, text, ageS) => {
    fs.writeFileSync(file, text);
    const t0 = Date.now() / 1000 - ageS;
    fs.utimesSync(file, t0, t0);
  };
  return { home, dist, own, put };
}

test("a picture saved only in the own folder is found (it was a 404)", (t) => {
  const { dist, own, put } = setup(t);
  assert.equal(pickDiagramFile("/diagrams/a-chat.jpg", dist, [own]), null);
  put(path.join(own, "a-chat.jpg"), "new", 0);
  assert.equal(
    fs.readFileSync(pickDiagramFile("/diagrams/a-chat.jpg", dist, [own]).file, "utf8"),
    "new",
  );
});

test("the newest copy wins, in either folder", (t) => {
  const { dist, own, put } = setup(t);
  put(path.join(dist, "diagrams", "b.jpg"), "old-dist", 60);
  put(path.join(own, "b.jpg"), "new-own", 0);
  assert.equal(
    fs.readFileSync(pickDiagramFile("/diagrams/b.jpg", dist, [own]).file, "utf8"),
    "new-own",
  );
  put(path.join(dist, "diagrams", "b.jpg"), "newer-dist", 0);
  put(path.join(own, "b.jpg"), "old-own", 60);
  assert.equal(
    fs.readFileSync(pickDiagramFile("/diagrams/b.jpg", dist, [own]).file, "utf8"),
    "newer-dist",
  );
});

test("page folders keep the dist-only rule", (t) => {
  const { dist, own, put } = setup(t);
  put(path.join(own, "page", "index.html"), "draft", 0);
  assert.equal(pickDiagramFile("/diagrams/page/index.html", dist, [own]), null);
  assert.equal(pickDiagramFile("/diagrams/page", dist, [own]), null);
  assert.equal(pickDiagramFile("/assets/x.js", dist, [own]), null);
});

test("dot names and links out of the own folder are refused", (t) => {
  const { home, dist, own, put } = setup(t);
  assert.equal(pickDiagramFile("/diagrams/..", dist, [own]), null);
  put(path.join(home, "secret.txt"), "secret", 0);
  fs.symlinkSync(path.join(home, "secret.txt"), path.join(own, "leak.jpg"));
  assert.equal(pickDiagramFile("/diagrams/leak.jpg", dist, [own]), null);
});

test("a dist copy stamped by a build does not beat a newer own picture", (t) => {
  const { home, dist, own, put } = setup(t);
  fs.mkdirSync(path.join(home, "public", "diagrams"), { recursive: true });
  put(path.join(home, "public", "diagrams", "c.jpg"), "published", 120);
  put(path.join(dist, "diagrams", "c.jpg"), "published", 0);
  put(path.join(own, "c.jpg"), "worker", 60);
  assert.equal(
    fs.readFileSync(pickDiagramFile("/diagrams/c.jpg", dist, [own]).file, "utf8"),
    "worker",
  );
  put(path.join(home, "public", "diagrams", "c.jpg"), "republished", 0);
  assert.equal(
    fs.readFileSync(pickDiagramFile("/diagrams/c.jpg", dist, [own]).file, "utf8"),
    "republished",
  );
});
