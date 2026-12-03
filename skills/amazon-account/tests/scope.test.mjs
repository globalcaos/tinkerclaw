// The write boundary: no code path for checkout, buying, addresses, payment, account security, subscriptions, Prime.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkPostBody, checkRequest, isAllowedPostPath } from "../scripts/guard.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Built from pieces so this file does not itself carry the strings it hunts for.
const FORBIDDEN = [
  ["/check", "out"],
  ["/gp/", "buy"],
  ["buy", "-now"],
  ["/a/", "addresses"],
  ["/c", "pe/"],
  ["/ax/", "account"],
  ["turbo-", "checkout"],
].map((p) => p.join(""));

function sources() {
  const files = readdirSync(join(ROOT, "scripts"))
    .filter((f) => f.endsWith(".mjs"))
    .map((f) => join(ROOT, "scripts", f));
  files.push(join(ROOT, "SKILL.md"));
  return files;
}

/** Remove the guard's deny-list region; everything else must be free of forbidden paths. */
function outsideDenyList(file, src) {
  if (!file.endsWith("guard.mjs")) return src;
  const a = src.indexOf("// BEGIN DENY-LIST");
  const b = src.indexOf("// END DENY-LIST");
  assert.ok(a >= 0 && b > a, "guard.mjs must keep its BEGIN/END DENY-LIST markers");
  return src.slice(0, a) + src.slice(b);
}

test("no forbidden path string appears in the source outside the deny-list", () => {
  const hits = [];
  for (const f of sources()) {
    const body = outsideDenyList(f, readFileSync(f, "utf8")).replace(/\\\//g, "/").toLowerCase();
    for (const s of FORBIDDEN)
      if (body.includes(s.toLowerCase())) hits.push(`${f.slice(ROOT.length + 1)}: ${s}`);
  }
  assert.deepEqual(hits, []);
});

test("the deny-list blocks every forbidden path, for GET and POST", () => {
  for (const s of FORBIDDEN) {
    for (const m of ["GET", "POST"])
      assert.throws(
        () => checkRequest(m, `https://www.amazon.es${s.startsWith("/") ? s : `/x/${s}`}/x`),
        { code: "SCOPE" },
        `${m} ${s}`,
      );
  }
});

test("POST only reaches the four measured basket/list endpoints", () => {
  for (const ok of [
    "/cart/add-to-cart/ref=dp_start-bbf_1_glance",
    "/cart/ref=ord_cart_shr?app-nav-type=none&dc=df",
    "/hz/wishlist/addasin",
    "/hz/wishlist/removeitem/form",
  ]) {
    assert.doesNotThrow(() => checkRequest("POST", ok), ok);
  }
  for (const bad of [
    "/gp/cart/view.html",
    "/hz/wishlist/create",
    "/hz/wishlist/removelist",
    "/gp/product/handle-buy-box/ref=x",
    "/cart/add-to-cart/ref=x/../../y",
    "/gp/your-account/order-history",
  ]) {
    assert.throws(() => checkRequest("POST", bad), { code: "SCOPE" }, bad);
  }
  assert.equal(isAllowedPostPath("/hz/wishlist/addasin/"), false);
});

test("only https://www.amazon.es, no other host, scheme, port or credentials", () => {
  for (const u of [
    "http://www.amazon.es/s?k=x",
    "https://amazon.es/s?k=x",
    "https://www.amazon.com/s",
    "https://www.amazon.es.evil.test/s",
    "https://www.amazon.es:8443/s",
    "https://u:p@www.amazon.es/s",
  ]) {
    assert.throws(() => checkRequest("GET", u), { code: "SCOPE" }, u);
  }
  assert.equal(checkRequest("GET", "/s?k=pilas"), "/s?k=pilas");
  assert.throws(() => checkRequest("DELETE", "/hz/wishlist/addasin"), { code: "SCOPE" });
});

test("a POST body that names a purchase action is refused", () => {
  assert.throws(() => checkPostBody("submit.buy" + "-now=1"), { code: "SCOPE" });
  assert.throws(() => checkPostBody("isBuyNow=1&x=2"), { code: "SCOPE" });
  assert.throws(() => checkPostBody(`next=${encodeURIComponent("/check" + "out/entry")}`), {
    code: "SCOPE",
  });
  assert.doesNotThrow(() =>
    checkPostBody("anti-csrftoken-a2z=x&items%5B0.base%5D%5Basin%5D=B000TEST01"),
  );
});
