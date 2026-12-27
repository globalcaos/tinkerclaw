import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classify, createClient } from "../scripts/client.mjs";
import {
  cookieHeader,
  mergeSetCookies,
  summarize,
  uaFamily,
  writeSession,
} from "../scripts/session.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const fx = (n) => readFileSync(join(HERE, "fixtures", n), "utf8");
const SECRET = "FAKECOOKIEVALUE-do-not-print";
const UA =
  "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
const future = Math.floor(Date.now() / 1000) + 86400 * 30;

function tmpSession(extra = []) {
  const dir = mkdtempSync(join(tmpdir(), "amazon-account-test-"));
  const path = join(dir, "cfg", "amazon-es.session.json");
  writeSession(
    {
      capturedAt: "2026-01-01T00:00:00.000Z",
      userAgent: UA,
      cookies: [
        {
          name: "session-id",
          value: SECRET,
          domain: ".amazon.es",
          path: "/",
          expires: future,
          httpOnly: false,
        },
        {
          name: "at-acbes",
          value: SECRET,
          domain: ".amazon.es",
          path: "/",
          expires: future,
          httpOnly: true,
        },
        ...extra,
      ],
    },
    path,
  );
  return path;
}

function res(status, body = "", headers = {}) {
  const h = new Headers(headers);
  return { status, headers: h, text: async () => body };
}

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error("unexpected request");
    return typeof r === "function" ? r(url, init) : r;
  };
  fn.calls = calls;
  return fn;
}

test("session file is 0600 inside a 0700 dir; summary and UA family never carry values", () => {
  const path = tmpSession();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  const s = JSON.parse(readFileSync(path, "utf8"));
  const out = JSON.stringify(summarize(s));
  assert.ok(!out.includes(SECRET));
  assert.ok(!out.includes(UA));
  assert.equal(uaFamily(UA), "Chrome 150 on Linux aarch64");
  assert.deepEqual(
    summarize(s).cookies.map((c) => c.name),
    ["at-acbes", "session-id"],
  );
});

test("cookie header: only amazon.es cookies that have not expired", () => {
  const s = {
    cookies: [
      { name: "a", value: "1", domain: ".amazon.es", expires: future },
      { name: "b", value: "2", domain: "www.amazon.es", expires: -1 },
      { name: "c", value: "3", domain: ".amazon.es", expires: 1000 },
      { name: "d", value: "4", domain: ".amazon.com", expires: future },
    ],
  };
  assert.equal(cookieHeader(s), "a=1; b=2");
});

test("Set-Cookie rotation is merged; a deletion removes the cookie", () => {
  const s = {
    cookies: [
      { name: "session-token", value: "old", domain: ".amazon.es", expires: future },
      { name: "gone", value: "x", domain: ".amazon.es", expires: future },
    ],
  };
  const n = mergeSetCookies(s, [
    "session-token=new; Domain=.amazon.es; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; Secure",
    "gone=; Domain=.amazon.es; Max-Age=0",
  ]);
  assert.equal(n, 2);
  assert.deepEqual(
    s.cookies.map((c) => [c.name, c.value]),
    [["session-token", "new"]],
  );
});

test("GET sends the captured UA and cookies, follows a same-site redirect, saves rotated cookies", async () => {
  const path = tmpSession();
  const f = fakeFetch([
    res(302, "", {
      location: "/s?k=x&ref=y",
      "set-cookie": "session-id=ROTATED; Domain=.amazon.es; Path=/",
    }),
    res(200, fx("search-en.html")),
  ]);
  const c = createClient({ path, fetchImpl: f, minGap: 0 });
  const r = await c.get("/s?k=x");
  assert.equal(r.status, 200);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].init.headers["User-Agent"], UA);
  assert.match(f.calls[0].init.headers.Cookie, /session-id=/);
  assert.equal(f.calls[0].init.redirect, "manual");
  c.save();
  assert.match(readFileSync(path, "utf8"), /ROTATED/);
});

test("a redirect to sign-in stops with SESSION_EXPIRED and sends nothing more", async () => {
  const f = fakeFetch([
    res(302, "", { location: "https://www.amazon.es/ap/signin?openid.return_to=x" }),
  ]);
  const c = createClient({ path: tmpSession(), fetchImpl: f, minGap: 0 });
  await assert.rejects(c.get("/your-orders/orders"), { code: "SESSION_EXPIRED" });
  assert.equal(f.calls.length, 1);
});

test("a sign-in form, a CAPTCHA page and a 503 are classified", async () => {
  assert.equal(classify(200, "https://www.amazon.es/x", fx("signin.html")), "SESSION_EXPIRED");
  assert.equal(classify(200, "https://www.amazon.es/x", fx("captcha.html")), "BLOCKED");
  assert.equal(classify(503, "https://www.amazon.es/x", ""), "BLOCKED");
  assert.equal(
    classify(200, "https://www.amazon.es/gp/cart/view.html", fx("signed-out-basket.html")),
    "SESSION_EXPIRED",
  );
  assert.equal(
    classify(
      200,
      "https://www.amazon.es/x",
      '<span id="nav-link-accountList-nav-line-1">Hello, sign in</span>',
    ),
    "SESSION_EXPIRED",
  );
  assert.equal(
    classify(200, "https://www.amazon.es/gp/cart/view.html", fx("basket-en.html")),
    null,
  );
  assert.equal(classify(200, "https://www.amazon.es/x", fx("orders-en.html")), null);
  const c = createClient({
    path: tmpSession(),
    fetchImpl: fakeFetch([res(200, fx("captcha.html"))]),
    minGap: 0,
  });
  await assert.rejects(c.get("/s?k=x"), { code: "BLOCKED" });
});

test("a forbidden POST throws before any request or cookie leaves", async () => {
  const f = fakeFetch([]);
  const c = createClient({
    path: tmpSession(),
    fetchImpl: f,
    minGap: 0,
    inTab: async () => assert.fail("tab must not be used"),
  });
  await assert.rejects(c.post("/gp/product/handle-buy-box/ref=x", "a=1"), { code: "SCOPE" });
  await assert.rejects(c.post("/hz/wishlist/create", "a=1"), { code: "SCOPE" });
  await assert.rejects(c.get("https://evil.test/x"), { code: "SCOPE" });
  assert.equal(f.calls.length, 0);
});

test("a redirect off amazon.es is refused", async () => {
  const f = fakeFetch([res(302, "", { location: "https://evil.test/collect" })]);
  const c = createClient({ path: tmpSession(), fetchImpl: f, minGap: 0 });
  await assert.rejects(c.get("/s?k=x"), { code: "SCOPE" });
  assert.equal(f.calls.length, 1);
});

test("requests are spaced at least minGap apart", async () => {
  const f = fakeFetch([res(200, "ok"), res(200, "ok"), res(200, "ok")]);
  const c = createClient({ path: tmpSession(), fetchImpl: f, minGap: 120 });
  const t0 = Date.now();
  await c.get("/a");
  await c.get("/b");
  await c.get("/c");
  assert.ok(Date.now() - t0 >= 240, `took ${Date.now() - t0} ms`);
});

test("dead session falls back to one in-tab fetch of the same guarded path", async () => {
  const seen = [];
  const c = createClient({
    path: tmpSession(),
    fetchImpl: fakeFetch([res(302, "", { location: "/ap/signin" })]),
    minGap: 0,
    inTab: async (req) => {
      seen.push(req);
      return { status: 200, url: "https://www.amazon.es/hz/wishlist/ls", body: fx("list-en.html") };
    },
  });
  const r = await c.get("/hz/wishlist/ls");
  assert.equal(r.via, "tab");
  assert.deepEqual(
    seen.map((s) => [s.method, s.path]),
    [["GET", "/hz/wishlist/ls"]],
  );
});

test("in-tab fallback that also lands on sign-in still reports SESSION_EXPIRED", async () => {
  const c = createClient({
    path: tmpSession(),
    fetchImpl: fakeFetch([res(302, "", { location: "/ap/signin" })]),
    minGap: 0,
    inTab: async () => ({
      status: 200,
      url: "https://www.amazon.es/ap/signin",
      body: fx("signin.html"),
    }),
  });
  await assert.rejects(
    c.get("/gp/cart/view.html"),
    (e) => e.code === "SESSION_EXPIRED" && /in-tab/.test(e.fallback),
  );
});

test("an in-tab request that a redirect took out of scope gives nothing back", async () => {
  // The browser follows redirects by itself there, so only the address it ends on can be checked.
  for (const url of ["https://evil.test/collect", "https://www.amazon.es/mc/pipelines"]) {
    const c = createClient({
      path: tmpSession(),
      fetchImpl: fakeFetch([res(302, "", { location: "/ap/signin" })]),
      minGap: 0,
      inTab: async () => ({ status: 200, url, body: "<html></html>" }),
    });
    await assert.rejects(c.get("/gp/cart/view.html"), { code: "SCOPE" }, url);
  }
});

test("CLI `session` prints names and expiry dates, never a value; missing session exits 3", () => {
  const path = tmpSession();
  const cli = join(HERE, "..", "scripts", "amazon-account.mjs");
  const r = spawnSync(process.execPath, [cli, "session"], {
    env: { ...process.env, AMAZON_ACCOUNT_SESSION: path },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
  assert.match(r.stdout, /"session-id"/);
  const none = spawnSync(process.execPath, [cli, "basket", "--no-fallback"], {
    env: { ...process.env, AMAZON_ACCOUNT_SESSION: join(dirname(path), "missing.json") },
    encoding: "utf8",
  });
  assert.equal(none.status, 3);
  assert.match(none.stdout, /NO_SESSION/);
});

test("a session kept elsewhere never runs the owner's refresher", () => {
  // 2026-11-29: this very spawn (a temporary, missing session) ran ~/.config/jarvis/amazon-es.refresh and made a real
  // token exchange. The refresher is looked for beside the session file, and there is none in a fresh folder.
  const cli = join(HERE, "..", "scripts", "amazon-account.mjs");
  const dir = mkdtempSync(join(tmpdir(), "amz-norefresh-"));
  const r = spawnSync(process.execPath, [cli, "session"], {
    env: { ...process.env, AMAZON_ACCOUNT_SESSION: join(dir, "missing.json") },
    encoding: "utf8",
  });
  assert.equal(r.status, 3);
  assert.doesNotMatch(r.stderr, /running the refresher/);
});

test("a refresher beside the session file runs once, is told the file, and the command is retried", () => {
  const cli = join(HERE, "..", "scripts", "amazon-account.mjs");
  const dir = mkdtempSync(join(tmpdir(), "amz-refresh-"));
  const session = join(dir, "s.json");
  const hook = join(dir, "amazon-es.refresh");
  const fake = JSON.stringify({
    capturedAt: "x",
    userAgent: "FAKE-agent/1.0",
    cookies: [
      { name: "session-id", value: "FAKE-refreshed", domain: ".amazon.es", path: "/", expires: 0 },
    ],
  });
  writeFileSync(
    hook,
    `#!/bin/sh\necho run >> "${dir}/runs"\nprintf '%s' '${fake}' > "$AMAZON_SESSION_FILE"\n`,
    { mode: 0o700 },
  );
  const env = { ...process.env, AMAZON_ACCOUNT_SESSION: session };
  const r = spawnSync(process.execPath, [cli, "session"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /running the refresher/);
  assert.match(r.stdout, /"session-id"/);
  assert.ok(!r.stdout.includes("FAKE-refreshed"), "names only, never a value");
  assert.equal(readFileSync(join(dir, "runs"), "utf8"), "run\n", "once");
  // a refresher others may write is not this user's alone: it is not run
  const dir2 = mkdtempSync(join(tmpdir(), "amz-refresh-open-"));
  const hook2 = join(dir2, "amazon-es.refresh");
  writeFileSync(hook2, `#!/bin/sh\necho run >> "${dir2}/runs"\n`, { mode: 0o700 });
  chmodSync(hook2, 0o777);
  const r2 = spawnSync(process.execPath, [cli, "session"], {
    env: { ...process.env, AMAZON_ACCOUNT_SESSION: join(dir2, "s.json") },
    encoding: "utf8",
  });
  assert.equal(r2.status, 3);
  assert.ok(!existsSync(join(dir2, "runs")));
});

test("a CAPTCHA stops the run even when the tab is shared (no fallback)", async () => {
  const c = createClient({
    path: tmpSession(),
    fetchImpl: fakeFetch([res(503, "")]),
    minGap: 0,
    inTab: async () => assert.fail("tab must not be used on BLOCKED"),
  });
  await assert.rejects(c.get("/s?k=x"), { code: "BLOCKED" });
});

test("after one fallback the run stays on the tab", async () => {
  const f = fakeFetch([res(302, "", { location: "/ap/signin" })]);
  const paths = [];
  const c = createClient({
    path: tmpSession(),
    fetchImpl: f,
    minGap: 0,
    inTab: async (req) => {
      paths.push(req.path);
      return { status: 200, url: `https://www.amazon.es${req.path}`, body: "<html></html>" };
    },
  });
  await c.get("/gp/cart/view.html");
  await c.get("/hz/wishlist/ls");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(paths, ["/gp/cart/view.html", "/hz/wishlist/ls"]);
});
