// commands.mjs — one function per CLI command. Each takes (client, positionalArgs, options) and returns plain JSON.
// Every write re-reads the page afterwards and reports `verified` from what amazon.es shows, not from the POST status.

import {
  parseOrderDetails,
  addToCartFields,
  parseBasket,
  parseListIndex,
  parseListPage,
  parseOrders,
  parseProduct,
  parseSearch,
} from "./parse.mjs";

const ASIN_RE = /^[A-Z0-9]{10}$/;
const ADD_TO_CART = "/cart/add-to-cart/ref=dp_start-bbf_1_glance";
const MAX_LIST_PAGES = 10;
const LIST_PAGE_SIZE = 10;
const MAX_ORDER_PAGES = 20;

function usage(msg) {
  return Object.assign(new Error(msg), { code: "USAGE" });
}

function asinArg(v) {
  const a = String(v || "")
    .trim()
    .toUpperCase();
  if (!ASIN_RE.test(a)) throw usage(`not an ASIN: ${v}`);
  return a;
}

function form(fields) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) p.append(k, v);
  return p.toString();
}

const FORM_HEADERS = { "Content-Type": "application/x-www-form-urlencoded" };

// ── read ──────────────────────────────────────────────────────────────────────────────────────────────────────────

async function search(client, args, opts) {
  const q = args.join(" ").trim();
  if (!q) throw usage("search needs a query");
  const n = Math.max(1, Math.min(100, Number(opts.n) || 20));
  const results = [];
  for (let page = 1; page <= 3 && results.length < n; page++) {
    const r = await client.get(`/s?k=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ""}`);
    const got = parseSearch(r.body, { n: 100 }).filter(
      (x) => !results.some((y) => y.asin === x.asin),
    );
    if (!got.length) break;
    results.push(...got);
  }
  return { query: q, count: Math.min(n, results.length), results: results.slice(0, n) };
}

async function product(client, [asin]) {
  const a = asinArg(asin);
  const r = await client.get(`/dp/${a}`);
  return { product: parseProduct(r.body, a) };
}

/** amazon.es offers last30, months-3 and year-YYYY filters; anything else is read by year and cut by date. */
function orderFilters(months, today) {
  if (months <= 1) return ["last30"];
  if (months <= 3) return ["months-3"];
  const from = new Date(`${today}T12:00:00Z`);
  from.setUTCMonth(from.getUTCMonth() - months);
  const years = [];
  for (let y = Number(today.slice(0, 4)); y >= from.getUTCFullYear(); y--) years.push(`year-${y}`);
  return years;
}

async function orders(client, _args, opts) {
  const months = Math.max(1, Math.min(24, Number(opts.months) || 3));
  const today = new Date().toISOString().slice(0, 10);
  const cutoffD = new Date(`${today}T12:00:00Z`);
  cutoffD.setUTCMonth(cutoffD.getUTCMonth() - months);
  const cutoff = cutoffD.toISOString().slice(0, 10);
  const all = [];
  let pages = 0;
  for (const filter of orderFilters(months, today)) {
    for (let page = 0; page < MAX_ORDER_PAGES; page++) {
      const r = await client.get(
        `/your-orders/orders?orderFilter=${filter}${page ? `&page=${page}` : ""}`,
      );
      pages++;
      const { orders: got, hasNext } = parseOrders(r.body, { today });
      for (const o of got) if (!all.some((x) => x.id === o.id)) all.push(o);
      const oldest = got
        .map((o) => o.date)
        .filter(Boolean)
        .sort()[0];
      if (!hasNext || !got.length || (oldest && oldest < cutoff)) break;
    }
  }
  const inRange = all.filter((o) => !o.date || o.date >= cutoff);
  return {
    months,
    since: cutoff,
    pages,
    count: inRange.length,
    delayed: inRange.filter((o) => o.delayed).length,
    orders: inRange,
  };
}

async function listIndex(client) {
  const r = await client.get("/hz/wishlist/ls");
  return { lists: parseListIndex(r.body), first: r.body };
}

/** Every item of one list, following the "show more" pages. Returns the parsed first page too (token, sid). */
async function listItems(client, id, firstBody) {
  const body = firstBody ?? (await client.get(`/hz/wishlist/ls/${id}`)).body;
  const first = parseListPage(body);
  const items = [...first.items];
  // amazon.es serves 10 items per list page; a shorter first page is the whole list.
  let more = first.items.length >= LIST_PAGE_SIZE ? first.moreUrl : null;
  const seen = new Set();
  for (let i = 0; more && i < MAX_LIST_PAGES && !seen.has(more); i++) {
    seen.add(more);
    const p = parseListPage((await client.get(more)).body);
    const fresh = p.items.filter((x) => !items.some((y) => y.itemId === x.itemId));
    if (!fresh.length) break; // the page repeats what we have: the end of the list
    items.push(...fresh);
    more = p.moreUrl;
  }
  return { items, page: first };
}

function resolveList(lists, ref) {
  const want = String(ref || "").trim();
  const hit =
    lists.find((l) => l.id === want) ||
    lists.find((l) => l.name.toLowerCase() === want.toLowerCase()) ||
    null;
  if (!hit) throw usage(`no list "${want}". Lists: ${lists.map((l) => l.name).join(", ")}`);
  return hit;
}

async function lists(client, args) {
  const { lists: index, first } = await listIndex(client);
  const only = args.length ? resolveList(index, args.join(" ")) : null;
  const firstId = parseListPage(first).items[0]
    ? (first.match(/"listId"\s*:\s*"([A-Z0-9]+)"/) || [])[1]
    : null;
  const out = [];
  for (const l of only ? [only] : index) {
    const { items } = await listItems(client, l.id, l.id === firstId ? first : undefined);
    out.push({
      ...l,
      count: items.length,
      items: items.map(({ asin, title, price }) => ({ asin, title, price })),
    });
  }
  return { count: out.length, lists: out };
}

async function basket(client, _args, opts) {
  const r = await client.get("/gp/cart/view.html");
  const b = parseBasket(r.body);
  const out = {
    count: b.count,
    subtotal: b.subtotal,
    items: b.items,
    savedForLater: b.savedForLater,
    fresh: b.fresh,
  };
  if (opts.fresh && b.fresh?.count) {
    const f = parseBasket((await client.get("/cart/localmarket?almBrandId=QW1hem9uIEZyZXNo")).body);
    out.fresh = { count: f.count, subtotal: f.subtotal, items: f.items };
  }
  return out;
}

// ── write (basket and list items only) ────────────────────────────────────────────────────────────────────────────

async function basketAdd(client, [asin], opts) {
  const a = asinArg(asin);
  const qty = Math.max(1, Math.min(10, Number(opts.qty) || 1));
  const before = parseBasket((await client.get("/gp/cart/view.html")).body);
  const page = await client.get(`/dp/${a}`);
  const fields = addToCartFields(page.body);
  if (!fields)
    throw Object.assign(
      new Error(
        `no one-time-purchase offer on /dp/${a} (unavailable, or a subscription-only listing)`,
      ),
      { code: "NO_OFFER" },
    );
  await client.post(
    ADD_TO_CART,
    form({
      "anti-csrftoken-a2z": fields.token,
      clientName: "OffersX_OfferDisplay_DetailPage",
      "items[0.base][asin]": a,
      "items[0.base][offerListingId]": fields.offerListingId,
      "items[0.base][quantity]": String(qty),
      "submit.add-to-cart": "Add to basket",
    }),
    { headers: { ...FORM_HEADERS, Referer: `https://www.amazon.es/dp/${a}` } },
  );
  const after = parseBasket((await client.get("/gp/cart/view.html")).body);
  const q = (b) => b.items.filter((i) => i.asin === a).reduce((s, i) => s + i.quantity, 0);
  return {
    asin: a,
    added: qty,
    verified: q(after) === q(before) + qty,
    quantityBefore: q(before),
    quantityAfter: q(after),
    basketCount: after.count,
  };
}

async function basketRemove(client, [asin]) {
  const a = asinArg(asin);
  const before = parseBasket((await client.get("/gp/cart/view.html")).body);
  const lines = before.items.filter((i) => i.asin === a);
  if (!lines.length) {
    const fresh = before.fresh?.count
      ? " (Amazon Fresh lines are not covered by basket-remove)"
      : "";
    throw Object.assign(new Error(`${a} is not in the basket${fresh}`), { code: "NOT_FOUND" });
  }
  if (!before.form)
    throw Object.assign(new Error("basket page has no edit form"), { code: "PARSE" });
  for (const line of lines) {
    await client.post(
      before.form.action,
      form({
        "anti-csrftoken-a2z": before.form.token,
        [`submit.delete-active.${line.itemId}`]: "Delete",
      }),
      { headers: { ...FORM_HEADERS, Referer: "https://www.amazon.es/gp/cart/view.html" } },
    );
  }
  const after = parseBasket((await client.get("/gp/cart/view.html")).body);
  return {
    asin: a,
    removedLines: lines.length,
    verified: !after.items.some((i) => i.asin === a),
    basketCount: after.count,
  };
}

async function listAdd(client, [list, asin]) {
  const a = asinArg(asin);
  const { lists: index } = await listIndex(client);
  const l = resolveList(index, list);
  const { items: before, page } = await listItems(client, l.id);
  if (before.some((i) => i.asin === a))
    return { list: l.name, asin: a, added: false, verified: true, note: "already on the list" };
  if (!page.token || !page.sid)
    throw Object.assign(new Error("list page has no CSRF token or session id"), { code: "PARSE" });
  await client.post(
    "/hz/wishlist/addasin",
    form({ listId: l.id, listType: "WishList", asin: a, sid: page.sid, ref: "wl_add_asin" }),
    {
      headers: {
        ...FORM_HEADERS,
        "anti-csrftoken-a2z": page.token,
        "X-Requested-With": "XMLHttpRequest",
        Referer: `https://www.amazon.es/hz/wishlist/ls/${l.id}`,
        Accept: "application/json, text/javascript, */*; q=0.01",
      },
    },
  );
  const { items: after } = await listItems(client, l.id);
  return {
    list: l.name,
    asin: a,
    added: true,
    verified: after.some((i) => i.asin === a),
    countBefore: before.length,
    countAfter: after.length,
  };
}

async function listRemove(client, [list, asin]) {
  const a = asinArg(asin);
  const { lists: index } = await listIndex(client);
  const l = resolveList(index, list);
  const { items, page } = await listItems(client, l.id);
  const hits = items.filter((i) => i.asin === a);
  if (!hits.length)
    throw Object.assign(new Error(`${a} is not on "${l.name}"`), { code: "NOT_FOUND" });
  if (!page.token || !page.sid)
    throw Object.assign(new Error("list page has no CSRF token or session id"), { code: "PARSE" });
  for (const it of hits) {
    await client.post(
      "/hz/wishlist/removeitem/form",
      form({
        "anti-csrftoken-a2z": page.token,
        listExternalId: l.id,
        itemExternalId: it.itemExternalId || `ASIN:${a}`,
        itemId: it.itemId,
        sort: "date-added",
        filter: "unpurchased",
        listType: "WishList",
        sid: page.sid,
        "submit.deleteItem": "Delete",
      }),
      { headers: { ...FORM_HEADERS, Referer: `https://www.amazon.es/hz/wishlist/ls/${l.id}` } },
    );
  }
  const { items: after } = await listItems(client, l.id);
  return {
    list: l.name,
    asin: a,
    removed: hits.length,
    verified: !after.some((i) => i.asin === a),
    countBefore: items.length,
    countAfter: after.length,
  };
}

async function order(client, [id]) {
  if (!/^\d{3}-\d{7}-\d{7}$/.test(String(id || "")))
    throw Object.assign(new Error("usage: order <order id like 402-1234567-1234567>"), {
      code: "USAGE",
    });
  const r = await client.get(`/gp/your-account/order-details?orderID=${id}`);
  return { id, ...parseOrderDetails(r.body) };
}

export const commands = {
  search,
  product,
  orders,
  order,
  lists,
  basket,
  "basket-add": basketAdd,
  "basket-remove": basketRemove,
  "list-add": listAdd,
  "list-remove": listRemove,
};
