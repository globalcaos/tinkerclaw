// node --test tests/splice-draft-body.test.mjs
// --keep-signature must keep the writer's own signature and the quoted thread, and must never
// mistake the quoted sender's signature for the writer's own. No network, no token.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spliceDraftBody } from "../scripts/outlook-mail-fetch.mjs";

const NEW = "<p>Hello Sam,</p>";
const QUOTE =
  '<hr><div id="divRplyFwdMsg">From: Sam</div><div>The licence is ready<div id="Signature">Sam Example</div></div>';

test("no signature of your own: the text goes after <body> and the quoted thread stays whole", () => {
  const out = spliceDraftBody(`<html><head></head><body dir="ltr">${QUOTE}</body></html>`, NEW);
  assert.ok(out.includes(QUOTE));
  assert.ok(out.indexOf(NEW) < out.indexOf("divRplyFwdMsg"));
});

test("your signature above the quote: the text goes before it, both stay", () => {
  const out = spliceDraftBody(
    `<html><body dir="ltr"><p>old text</p><div id="Signature">Alex Writer</div>${QUOTE}</body></html>`,
    NEW,
  );
  assert.ok(out.indexOf(NEW) < out.indexOf("Alex Writer"));
  assert.ok(!out.includes("old text"));
  assert.ok(out.includes(QUOTE));
});

test("a <body> with other attributes is still found", () => {
  const out = spliceDraftBody(`<html><body class="x">${QUOTE}</body></html>`, NEW);
  assert.ok(out.startsWith(`<html><body class="x">${NEW}`));
});

test("no <body> tag: refuse and change nothing", () => {
  assert.throws(() => spliceDraftBody("<div>x</div>", NEW), /no <body> tag/);
});
