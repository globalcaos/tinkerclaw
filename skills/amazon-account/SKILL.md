---
name: amazon-account
version: 1.0.0
description: "Your own amazon.es account from the command line: search, product details, orders with late-delivery flags, lists and the basket. It can add and remove basket and list items. It has no code path for buying, checkout, addresses, payment methods, account security, subscriptions or Prime settings. The session is copied once from an amazon.es tab you share through the OpenClaw browser relay and stored in a 0600 file; cookie values are never printed."
metadata:
  openclaw:
    emoji: "📦"
    os: ["linux", "darwin"]
    requires:
      capabilities: ["network", "file_write"]
    permissions:
      network: "Credentialed HTTPS only to www.amazon.es, checked per request and per redirect hop (in the in-tab fallback the browser follows redirects itself: the request and the page it ends on are checked); the browser relay on 127.0.0.1 for capture and fallback, opened with a key derived from your gateway token (OPENCLAW_GATEWAY_TOKEN, else ~/.openclaw/openclaw.json); the token itself is never sent."
      file_write: "One session file, ~/.config/jarvis/amazon-es.session.json (dir 0700, file 0600), plus a request-timestamp file beside it."
      account_write: "Basket add/remove and list item add/remove only, through a four-endpoint POST allowlist. No purchase, address, payment or account-settings endpoint exists in the code."
---

> Part of **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)**.

# amazon-account

Reads your own amazon.es account and edits two things in it: the basket and your lists. It never buys.

The sister skill `amazon-shopper` is anonymous on purpose and stays that way. Use this one when the answer depends on _your_ account: "where is my order", "is anything late", "what is on my Garage list", "put two of these in the basket".

## When to use it

- Order status, late deliveries, what was bought when: `orders`. "What did I just buy / what exactly is in that order": `orders --months 1` for the ids, then `order <id>` for each one (the order list shows only some items, and none for Amazon Fresh orders).
- What is in the basket, or add/remove a line: `basket`, `basket-add`, `basket-remove`.
- What is on a list, or add/remove an item: `lists`, `list-add`, `list-remove`.
- **"Find me X on Amazon" / compare options → NOT this skill's `search` first.** One call to `node ~/.openclaw/workspace/skills/amazon-shopper/scripts/fast-search.mjs --query … --sweep … --pages 1 --out /tmp/jarvis/<task>/x.json` gives full titles, prices and `image_url` for the photo chart (recipe product-comparison-chart). This `search` often returns the title as just the brand and no picture, so one comparison (2026-12-01) needed 4 extra calls and a second ask for photos. Use `product` here only for seller and delivery. fast-search's `list_price_eur` can be a per-unit figure (1.74 for a 39.99 set): ignore it when it is below the price.
- A quick signed-in search or product check (prices you see logged in, delivery to your address): `search`, `product`.

Cheapest per kilo/litre: pipe one or more `search` runs into `python3 -I scripts/rank-per-kg.py [--must RE] [--skip RE]` (dedupes, reads "4 x 5 kg" as 20 kg). Check the top rows are the right kind of product. For deeper deal hunting, use `amazon-shopper`.

## Commands

All output is JSON on stdout, except `basket --html`. Run from the skill folder or give the full path.

```bash
node scripts/amazon-account.mjs capture                    # copy the session from the shared tab
node scripts/amazon-account.mjs session                    # cookie names + expiry dates, never values
node scripts/amazon-account.mjs search "pilas aa" --n 20   # asin, title, price, rating, reviews, prime, delivery
node scripts/amazon-account.mjs product B000TEST01         # title, price, availability, seller, delivery, specs
node scripts/amazon-account.mjs orders --months 3          # id, date, total, items, status, promised/delivered, delayed
node scripts/amazon-account.mjs order 402-1234567-1234567  # EVERY item of one order: title, quantity, line price, totals (Fresh too)
node scripts/amazon-account.mjs lists                      # every list with its items, 110 a list at most (slow: one page per 10 items)
node scripts/amazon-account.mjs lists "Garage"           # one list
# list names only (~50 s): `lists > /tmp/jarvis/<t>/l.json`, then `.lists[].name` — stdout is one JSON object; messages go to stderr, so keep `2>&1` out
# "add X to my (shopping) list" with no list named: there may be no shopping list. Add to the catch-all list the owner uses, say which one it was, offer a move (2026-11-26)
node scripts/amazon-account.mjs list-add "Garage" B000TEST01
node scripts/amazon-account.mjs list-remove "Garage" B000TEST01
node scripts/amazon-account.mjs basket [--fresh]           # basket lines; --fresh also lists the Amazon Fresh basket
node scripts/amazon-account.mjs basket --html             # the basket as one picture card (HTML), for the chat
node scripts/amazon-account.mjs basket-add B000TEST01 --qty 2
node scripts/amazon-account.mjs basket-remove B000TEST01
```

A list is named by its id or its exact name (case does not matter). Every write re-reads the page afterwards and reports `verified` from what amazon.es shows.

`orders` flags `delayed: true` when a shipment's promised date has passed without a delivery, or when the page itself says it is late (`retrasado`, `delayed`, `running late`). Delivered shipments carry the delivery date; the order list page does not show what was promised for them.

Exit codes: `0` ok, `1` error, `2` usage, `3` SESSION_EXPIRED (or no session yet), `4` BLOCKED (CAPTCHA, 503, 429), `5` SCOPE (a request the guard refused), `6` no relay or no amazon.es tab.

## Showing results to the owner

**The basket is always shown as a picture card, never as a text table** (owner's order, 2026-11-21). In a chat that
renders HTML (the Tinker web chat), run `basket --html` and paste its output, unchanged, inside a ` ```html-render `
block. Each line carries its product picture, a link to the product, the quantity, the unit price and the line total.
On WhatsApp or another plain-text channel, send short lines instead (no HTML).

Orders and lists follow the same rule: when the owner asks what was bought or what is on a list, answer with a picture
card in the same style (cream card, one row per item, quantity pill, prices on the right, total at the bottom). Build it
from the command's JSON. Never answer with raw JSON or a markdown table.

### Where the product pictures are (measured 2026-11-21)

Until `orders --html` exists, an order card with photos is built from these paths (one request each):

- **Basket:** `parseBasket` returns `image` per line (`img.sc-product-image`). `basket --html` draws it.
- **Amazon Fresh order:** `/gp/your-account/order-details?orderID=<id>`. After the text "Items in your order", each
  item is `<img alt="<exact item name>" src="https://m.media-amazon.com/images/...">`, so map alt → src. In the page
  text each item is: name line, quantity line, `Qty:`, then the line total (`€x,xx`) a few lines later. The line
  totals add up to the grand total.
- **Regular order:** the same detail page lists names and prices but has NO item pictures in its HTML (lazy-loaded).
  Take the first `<img class="s-image">` from `/s?k=<ASIN or title>` (the `search` JSON has no `image` field yet).
  A title search can return a multipack picture: search by ASIN when the order JSON gives one.
- Shorten any picture URL to `https://m.media-amazon.com/images/I/<id>._SS120_.jpg` (drop the `/images/W/…/` part).

## Scope

Allowed writes, and nothing else:

| action               | endpoint                                                                                |
| -------------------- | --------------------------------------------------------------------------------------- |
| add to basket        | `/cart/add-to-cart/ref=…` (the cart-only endpoint, not the product page's buy box)      |
| remove a basket line | the basket page's own form, `/cart/ref=…`, with one `submit.delete-active.<line>` field |
| add to a list        | `/hz/wishlist/addasin`                                                                  |
| remove from a list   | `/hz/wishlist/removeitem/form`                                                          |

`scripts/guard.mjs` holds that allowlist and a deny-list. Every request, every redirect hop and every POST body passes it before a cookie is attached; anything outside throws. The in-tab fallback (see Session) is looser: the browser follows redirects by itself there, so the request, its body and the page it ends on are checked, not the hops between. `tests/scope.test.mjs` fails if a purchase, address, payment or account-security path appears anywhere in the source outside the deny-list.

## Session

The skill replays the cookies of a browser where you are signed in. One file, one owner:

1. Open amazon.es in the browser that runs the OpenClaw relay, sign in, and share the tab.
2. `capture`. It reads the tab's cookies and User-Agent over the relay, writes `~/.config/jarvis/amazon-es.session.json` (0600), and prints the cookie names with their expiry dates.
3. Done. Every request reuses that User-Agent, one at a time, at least 2 s apart (also across separate runs).

When amazon.es answers with a CAPTCHA, a 503 or a 429, the run stops at that first response. When it answers with a sign-in page and the tab is still shared, the same request is tried once as `fetch()` inside the tab and, if that works, the session is captured again automatically. Pass `--no-fallback` to skip that.

**Refresh, automatic (preferred):** if an executable named `amazon-es.refresh` sits beside the session file (default `~/.config/jarvis/amazon-es.refresh`; a plain file you own, not group/world-writable), an expired session runs it and the command is retried once; the in-tab fallback is skipped. It gets the session file's path in `AMAZON_SESSION_FILE` and its job is to write fresh cookies into that file. A session kept elsewhere (`AMAZON_ACCOUNT_SESSION`) looks beside itself, so it never runs your real refresher. The one in use asks the TinkerClaw key keeper (extension `tinkerclaw-secret-keeper`, service `amazon-device`) to exchange an app-device refresh token for cookies: the token lives in the keeper's vault and neither the refresher nor this skill ever holds it. See "Lost access" below.

**Refresh, by hand:** re-share the amazon.es tab and run `capture`.

Amazon rotates `session-token` on normal traffic; the skill folds every `Set-Cookie` it receives back into the file, so a session in regular use tends to stay alive.

## Safety notes

- Cookie values are never printed, logged or put in test output. `session` and `capture` show names, domains, expiry dates, the HttpOnly flag, the capture time and the browser family; `capture` adds the file's path and whether the tab was on a sign-in page.
- The cookies are a live login. Anyone who can read the file can see your orders and addresses and, with the same file, use the site as you. Keep the file private. Changing your Amazon password, or "sign out everywhere" in Amazon's security settings, invalidates it.
- Raw pages are only written to disk when you pass `--dump-dir <dir>` (0700 dir, 0600 files). Never point it inside a repository.

## Tests

```bash
node --test tests/*.test.mjs
```

The fixtures in `tests/fixtures/` are invented pages that copy the markup amazon.es used on 2026-11-21, in English and Spanish.

## Failures Overcome

- 2026-11-21: "what did I buy today" took five improvised calls, because `orders` shows only part of each order's items and none of a Fresh order's 44 lines. Added `order <id>` (both page layouts, totals checked against the grand total). Next time: 2 calls.
- 2026-11-29: the skill's own test run made a real token exchange and rewrote the live session file. The refresher was looked for in the home folder, while a test keeps its session in a temporary folder. It is now looked for beside the session file and told which file to write (two tests). After any test run, the live session file's time must not have moved.

## Lost access — the procedure (2026-11-29)

Use this whenever a command ends in `SESSION_EXPIRED` even after the automatic refresh, or the refresher reports a failed token (password changed, device removed in "Your devices", "sign out everywhere"). The login survives months: the browser session expires fast, the app-device token does not.

The tooling is owner-installed and private, outside this repo: `~/.local/share/jarvis/amazon-device/` (0700; venv with the `audible` library, `step1.py`, `step2.py`, `refresh-keeper.py`, `vault-import.sh`, `README.md`). The refresher at `~/.config/jarvis/amazon-es.refresh` calls `refresh-keeper.py`, a copy of the keeper extension's `install/amazon-device-refresh.py`.

1. `./venv/bin/python -I step1.py` prints the Amazon sign-in link and saves its one-time secret in `state.json` next to it. Hand the link to the owner PASTED from the output, never retyped (a retyped link broke on 2026-11-29). Never keep `state.json` in `/tmp`: on the Pi it is RAM and was cleared between the link and the paste (2026-11-29).
2. The owner signs in (password + 2FA, in their own browser; the password never passes through the agent) and lands on "Lo sentimos… no es una página activa". That page is the success page. They paste its full address (`https://www.amazon.es/ap/maplanding?…authorization_code=…`).
3. AT ONCE (the code lasts minutes): `./venv/bin/python -I step2.py '<address>'` registers the device and writes `~/.config/jarvis/amazon-es.device.json` (0600). It shows in Amazon "Your devices" as an Audible iOS device; removing it there revokes access.
4. `./vault-import.sh` (same folder, one call, no arguments): it moves the new token into the key keeper's vault and points service `amazon-device` at it, proves one refresh through the keeper, then seals and shreds the plain file. If any check fails it stops and KEEPS the plain file. Its first real run is the next re-login (written 2026-11-29 from the steps run by hand that day).
5. `orders --months 1`: a green `"ok": true` proves the path. Never print a token or cookie value at any step.

If the key keeper itself is down, no refresh is possible: the command ends in `SESSION_EXPIRED` until the keeper answers again (`bash scripts/keeper-status.sh` in the repo root). That is not lost access: do not start a re-login for it.

What this does NOT change: the guard. A longer login is more time, not more power. Purchase, checkout, one-click, addresses, payment, account security, subscriptions and Prime stay unreachable (deny-list + four-endpoint POST allowlist, enforced per request and per redirect hop, in the in-tab fallback on the request and the final page; `tests/scope.test.mjs`). An "order this" from someone means: add it to the basket or a list and say that the owner completes the purchase.
