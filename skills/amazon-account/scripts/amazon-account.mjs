#!/usr/bin/env node
// amazon-account — the owner's own amazon.es account from the CLI: search, product, orders, lists, basket.
// Writes are limited to basket and list items (guard.mjs). JSON on stdout; diagnostics on stderr.
// Exit codes: 0 ok, 1 error, 2 usage, 3 SESSION_EXPIRED, 4 BLOCKED, 5 SCOPE, 6 no tab / relay.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { captureFromTab, fetchInTab } from "./cdp.mjs";
import { createClient } from "./client.mjs";
import { commands } from "./commands.mjs";
import { basketHtml } from "./render.mjs";
import { readSession, sessionPath, summarize, writeSession } from "./session.mjs";

const EXIT = {
  SESSION_EXPIRED: 3,
  BLOCKED: 4,
  SCOPE: 5,
  NO_TAB: 6,
  NO_RELAY: 6,
  WRONG_TAB: 6,
  NO_SESSION: 3,
  USAGE: 2,
};

const USAGE = `usage: amazon-account <command> [args]
  capture                         copy cookies + User-Agent from the shared amazon.es tab
  session                         show stored cookie names + expiry dates (never values)
  search <query> [--n 20]
  product <asin>
  orders [--months 3]
  order <id>                      every item of one order with quantity and price (Fresh orders too)
  lists [<list>]                  every list with its items, or one list
  list-add <list> <asin>          <list> = list id or exact list name
  list-remove <list> <asin>
  basket [--fresh] [--html]       basket lines (--fresh also lists the Amazon Fresh basket;
                                  --html prints one picture card for the chat instead of JSON)
  basket-add <asin> [--qty 1]
  basket-remove <asin>
options: --no-fallback (do not retry a dead-session request inside the tab)`;

// Optional owner-installed refresher (see SKILL.md "Session"): an executable beside the session file that writes fresh
// cookies into it, e.g. through a key keeper. When present, an expired session is refreshed and the command retried
// ONCE, and the in-tab fallback is skipped. Only a plain file owned by this user is run. It is looked for BESIDE the
// session file, so a session kept elsewhere (AMAZON_ACCOUNT_SESSION, the tests) never runs the owner's real one:
// on 2026-11-29 a test with a temporary session made a real token exchange through the home-folder path.
function refresherPath() {
  const p = join(dirname(sessionPath()), "amazon-es.refresh");
  try {
    const st = lstatSync(p);
    if (
      st.isFile() &&
      !st.isSymbolicLink() &&
      st.uid === process.getuid() &&
      st.mode & 0o100 &&
      !(st.mode & 0o022)
    )
      return p;
  } catch {}
  return null;
}

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 1)}\n`);
}

async function capture() {
  const s = await captureFromTab();
  const signedOutPage = s.tabSignedOut;
  delete s.tabSignedOut;
  writeSession(s);
  const sum = summarize(s);
  return { ok: true, stored: sessionPath(), tabOnSignInPage: signedOutPage, ...sum };
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      n: { type: "string" },
      months: { type: "string" },
      qty: { type: "string" },
      "no-fallback": { type: "boolean" },
      fresh: { type: "boolean" },
      html: { type: "boolean" },
      "dump-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...args] = positionals;
  if (!cmd || values.help) {
    process.stderr.write(`${USAGE}\n`);
    return values.help ? 0 : 2;
  }
  if (cmd === "capture") {
    out(await capture());
    return 0;
  }
  if (cmd === "session") {
    const s = readSession();
    if (!s) throw Object.assign(new Error("no stored session"), { code: "NO_SESSION" });
    out(summarize(s));
    return 0;
  }
  const run = commands[cmd];
  if (!run) {
    process.stderr.write(`unknown command ${cmd}\n${USAGE}\n`);
    return 2;
  }
  let fellBack = false;
  const client = createClient({
    inTab:
      values["no-fallback"] || refresherPath()
        ? null
        : async (req) => {
            fellBack = true;
            return fetchInTab(req);
          },
  });
  // --dump-dir keeps raw pages for fixture work; the directory is private (0700) and never inside the repo.
  if (values["dump-dir"]) {
    mkdirSync(values["dump-dir"], { recursive: true, mode: 0o700 });
    const get = client.get;
    let i = 0;
    client.get = async (url, o) => {
      const r = await get(url, o);
      const slug = String(url)
        .replace(/^https?:\/\/[^/]+/, "")
        .replace(/[^\w]+/g, "_")
        .slice(0, 60);
      writeFileSync(join(values["dump-dir"], `${cmd}-${++i}-${slug}.html`), r.body, {
        mode: 0o600,
      });
      return r;
    };
  }
  const t0 = Date.now();
  try {
    const result = await run(client, args, values);
    if (values.html && cmd === "basket") {
      process.stdout.write(`${basketHtml(result)}\n`);
      return 0;
    }
    out({
      ok: true,
      command: cmd,
      ms: Date.now() - t0,
      requests: client.requests,
      via: fellBack ? "tab" : "cookies",
      ...result,
    });
  } finally {
    client.save();
  }
  if (fellBack) {
    try {
      await capture();
      process.stderr.write("session recaptured from the tab after the in-tab fallback\n");
    } catch (e) {
      process.stderr.write(`recapture failed: ${e.message}\n`);
    }
  }
  return 0;
}

async function mainWithRefresh(argv) {
  try {
    return await main(argv);
  } catch (e) {
    const refresher = refresherPath();
    if (!refresher || (e.code !== "SESSION_EXPIRED" && e.code !== "NO_SESSION")) throw e;
    process.stderr.write("session expired: running the refresher, then retrying once\n");
    try {
      execFileSync(refresher, [], {
        stdio: ["ignore", "ignore", "inherit"],
        timeout: 120_000,
        env: { ...process.env, AMAZON_SESSION_FILE: sessionPath() }, // the file it must write: the one this run reads
      });
    } catch (re) {
      process.stderr.write(`refresher failed: ${re.message}\n`);
      throw e;
    }
    return await main(argv);
  }
}

mainWithRefresh(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    const code = e.code && EXIT[e.code] ? EXIT[e.code] : 1;
    out({
      ok: false,
      error: e.code || "ERROR",
      message: e.message,
      ...(e.fallback ? { fallback: e.fallback } : {}),
    });
    process.exit(code);
  },
);
