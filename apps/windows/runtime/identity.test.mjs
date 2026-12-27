import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { identity, secret } from "./bridge.mjs";

test("desktop proof binds the webchat v3 hello to the gateway challenge", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const token = secret();
  const nonce = secret();
  const proof = identity(privateKey, publicKey)(token, nonce);
  const raw = publicKey.export({ format: "jwk" }).x;
  assert.equal(proof.publicKey, raw);
  assert.equal(proof.id, createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex"));
  assert.equal(proof.nonce, nonce);
  const check = (challenge) => {
    const hello = `v3|${proof.id}|webchat-ui|webchat|operator|operator.admin|${proof.signedAt}|${token}|${challenge}|web|`;
    return verify(null, Buffer.from(hello), publicKey, Buffer.from(proof.signature, "base64url"));
  };
  assert.equal(check(nonce), true);
  assert.equal(check(secret()), false);
});
