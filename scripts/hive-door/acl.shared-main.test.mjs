// node --test scripts/hive-door/acl.shared-main.test.mjs
// DOOR_SHARED_MAIN (2026-11-24): one chat is everyone's Main, and "*" in visibleTo lets every seat see it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { EVERYONE, createAcl, isVisible } from "./acl.mjs";

const alice = { operatorId: "alice", admin: false };
const bob = { operatorId: "bob", admin: true };

it("gives every person the shared Main when one is set", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acl-shared-"));
  const shared = createAcl({ file: path.join(dir, "a.json"), sharedMain: "hive:carol:main" });
  assert.equal(shared.mainKeyFor("alice"), "agent:main:hive:carol:main");
  assert.equal(shared.mainKeyFor("bob"), "agent:main:hive:carol:main");
  const own = createAcl({ file: path.join(dir, "b.json") });
  assert.equal(own.mainKeyFor("alice"), "agent:main:hive:alice:main");
});

it("lets everyone see a chat whose visibleTo holds *, unless they hid it", () => {
  assert.equal(isVisible({ visibleTo: [EVERYONE] }, alice), true);
  assert.equal(isVisible({ visibleTo: [EVERYONE] }, bob), true);
  assert.equal(isVisible({ visibleTo: [EVERYONE], hiddenFor: ["alice"] }, alice), false);
  assert.equal(isVisible({ visibleTo: ["bob"] }, alice), false);
});

it("shows the shared Main to every seat without a * in its entry", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acl-shared-"));
  const file = path.join(dir, "a.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sessions: {
        "agent:main:hive:bob:main": { owner: "bob", visibleTo: ["bob"] },
        "agent:main:tinker:x": { owner: "bob", visibleTo: ["bob"] },
      },
    }),
  );
  const acl = createAcl({ file, sharedMain: "hive:bob:main" });
  assert.equal(acl.canSee(alice, "agent:main:hive:bob:main"), true);
  assert.equal(acl.authorize(alice, "agent:main:hive:bob:main").ok, true);
  assert.equal(acl.canSee(alice, "agent:main:tinker:x"), false);
});
