import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  addToCartFields,
  parseBasket,
  parseDate,
  parseListIndex,
  parseListPage,
  parseOrders,
  parsePrice,
  parseProduct,
  parseSearch,
  shipmentState,
} from "../scripts/parse.mjs";

const fx = (n) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", n), "utf8");
const TODAY = "2026-11-21";

test("parsePrice reads English and Spanish formats", () => {
  assert.equal(parsePrice("€13.17"), 13.17);
  assert.equal(parsePrice("13,17 €"), 13.17);
  assert.equal(parsePrice("1.234,50 €"), 1234.5);
  assert.equal(parsePrice("€1,019.00"), 1019);
  assert.equal(parsePrice("€1,019"), 1019);
  assert.equal(parsePrice(""), null);
});

test("parseDate handles both languages, yearless dates and relative words", () => {
  assert.equal(parseDate("16 November 2026"), "2026-11-16");
  assert.equal(parseDate("3 de noviembre de 2026"), "2026-11-03");
  assert.equal(
    parseDate("Delivered 18 November", { ref: "2026-11-16", today: TODAY }),
    "2026-11-18",
  );
  assert.equal(
    parseDate("Entregado el 4 de noviembre", { ref: "2026-11-01", today: TODAY }),
    "2026-11-04",
  );
  assert.equal(
    parseDate("Arriving by 18 March", { ref: "2026-09-08", today: TODAY }),
    "2027-03-18",
  );
  assert.equal(parseDate("Arriving tomorrow", { today: TODAY }), "2026-11-22");
  assert.equal(parseDate("Llega hoy", { today: TODAY }), TODAY);
  assert.equal(parseDate("Feb 6, 2027"), "2027-02-06");
});

test("search: English page, sponsored flag stripped, duplicates dropped", () => {
  const r = parseSearch(fx("search-en.html"));
  assert.equal(r.length, 2);
  assert.deepEqual(
    { ...r[0], url: undefined },
    {
      asin: "B000TEST01",
      title: "Acme AA Batteries, pack of 12",
      price: 5.49,
      rating: 4.5,
      reviews: 1234,
      prime: true,
      delivery: "FREE delivery Tomorrow, 22 Nov",
      sponsored: true,
      url: undefined,
    },
  );
  assert.equal(r[1].price, 1019);
  assert.equal(r[1].sponsored, false);
  assert.equal(parseSearch(fx("search-en.html"), { n: 1 }).length, 1);
});

test("search: Spanish page", () => {
  const [p] = parseSearch(fx("search-es.html"));
  assert.equal(p.asin, "B000TEST03");
  assert.equal(p.price, 3.99);
  assert.equal(p.rating, 4.3);
  assert.equal(p.reviews, 2345);
  assert.match(p.delivery, /Entrega GRATIS el martes/);
});

test("product: title, price, availability, seller, delivery, specs", () => {
  const p = parseProduct(fx("product-en.html"), "B000TEST01");
  assert.equal(p.title, "Acme AA Batteries, pack of 12");
  assert.equal(p.price, 5.49);
  assert.equal(p.availability, "In stock");
  assert.equal(p.seller, "Example Store");
  assert.equal(p.delivery, "FREE · Tomorrow, 22 November");
  assert.deepEqual(p.specs, { Brand: "Acme", "Battery cell composition": "Alkaline" });
  assert.deepEqual(p.bullets, ["Long shelf life", "Leak resistant"]);
});

test("product: add fields come from the one-time offer, not the subscription form", () => {
  assert.deepEqual(addToCartFields(fx("product-en.html")), {
    token: "FAKE-TOKEN-2",
    offerListingId: "FAKE-OFFER-2",
  });
  assert.equal(addToCartFields("<html></html>"), null);
});

test("basket: active lines, saved count, retail subtotal, Fresh summary, edit form", () => {
  const b = parseBasket(fx("basket-en.html"));
  assert.deepEqual(
    b.items.map((i) => [i.asin, i.itemId, i.quantity]),
    [
      ["B000TEST01", "item-0001", 1],
      ["B000TEST04", "item-0002", 2],
    ],
  );
  assert.equal(b.count, 3);
  assert.equal(b.subtotal, 16.47);
  assert.equal(b.savedForLater, 1);
  assert.deepEqual(b.fresh, { count: 7, subtotal: 42.1 });
  assert.deepEqual(b.form, {
    action: "/cart/ref=ord_cart_shr?app-nav-type=none&dc=df",
    token: "FAKE-CART-TOKEN",
  });
});

test("lists: index names, items with ASIN and item id, token, sid, next page", () => {
  assert.deepEqual(parseListIndex(fx("list-en.html")), [
    { id: "LISTAAAA1", name: "Test list one" },
    { id: "LISTBBBB2", name: "Kitchen & home" },
  ]);
  const p = parseListPage(fx("list-en.html"));
  assert.deepEqual(
    p.items.map((i) => [i.asin, i.itemId, i.title, i.price]),
    [
      ["B000TEST01", "ITEMX1", "Acme AA Batteries, pack of 12", 5.49],
      ["B000TEST06", "ITEMX2", "Example Kettle", 12],
    ],
  );
  assert.equal(p.items[0].itemExternalId, "ASIN:B000TEST01|AFAKEMERCHANT");
  assert.equal(p.token, "FAKE-LIST-TOKEN");
  assert.equal(p.sid, "000-0000000-0000000");
  assert.equal(p.moreUrl, "/hz/wishlist/slv/items?filter=unpurchased&paginationToken=FAKE");
});

test("orders (English): ids, totals, items, delivered vs promised, delayed when a promise passed", () => {
  const { orders, hasNext } = parseOrders(fx("orders-en.html"), { today: TODAY });
  assert.equal(hasNext, true);
  assert.equal(orders.length, 3);
  const [a, b, c] = orders;
  assert.deepEqual(
    [a.id, a.date, a.total, a.delayed],
    ["000-0000001-0000001", "2026-11-16", 24.98, false],
  );
  assert.equal(a.shipments[0].delivered, "2026-11-18");
  assert.deepEqual(a.items, [{ asin: "B000TEST01", title: "Acme AA Batteries, pack of 12" }]);
  assert.equal(b.delayed, true, "a 15 Nov promise is past on 21 Nov");
  assert.deepEqual(
    b.shipments.map((s) => [s.promised, s.delayed]),
    [
      ["2026-11-15", true],
      ["2026-11-30", false],
    ],
  );
  assert.deepEqual(
    b.items.map((i) => i.asin),
    ["B000TEST06", "B000TEST07"],
  );
  assert.equal(c.shipments[0].promised, "2027-03-18");
  assert.equal(c.delayed, false);
});

test("orders (Spanish): retrasada is flagged, Spanish totals and dates parse, last page detected", () => {
  const { orders, hasNext } = parseOrders(fx("orders-es.html"), { today: TODAY });
  assert.equal(hasNext, false);
  assert.deepEqual(
    orders.map((o) => [o.id, o.date, o.total, o.delayed]),
    [
      ["000-0000004-0000004", "2026-11-03", 1234.5, true],
      ["000-0000005-0000005", "2026-11-01", 9.95, false],
    ],
  );
  assert.equal(orders[0].shipments[0].state, "delayed");
  assert.equal(orders[1].shipments[0].delivered, "2026-11-04");
});

test("shipmentState: cancelled is never delayed", () => {
  assert.equal(
    shipmentState("Cancelled", "delayed", { ordered: "2026-11-01", today: TODAY }).delayed,
    false,
  );
});

test("basket line picture and the HTML card", async () => {
  const { basketHtml } = await import("../scripts/render.mjs");
  const page = `<div data-asin="B000TEST01" data-itemid="i1" data-itemtype="active" data-price="5.49" data-producttitle="Acme &lt;AA&gt; Batteries" data-quantity="2" data-outofstock="0">
<img src="https://m.media-amazon.com/images/I/test-one._AC_AA180_.jpg" class="sc-product-image" alt=""></div>
<div data-asin="B000TEST02" data-itemid="i2" data-itemtype="active" data-price="3.00" data-producttitle="No Picture" data-quantity="1" data-outofstock="1"></div>`;
  const b = parseBasket(page);
  assert.equal(b.items[0].image, "https://m.media-amazon.com/images/I/test-one._AC_AA180_.jpg");
  assert.equal(b.items[1].image, null);
  const card = basketHtml({ ...b, subtotal: 13.98, savedForLater: 1 });
  assert.match(card, /test-one\._AC_AA180_\.jpg/);
  assert.match(card, /× 2/);
  assert.match(card, /10,98 €/);
  assert.match(card, /out of stock/);
  assert.match(card, /href="https:\/\/www\.amazon\.es\/dp\/B000TEST02"/);
  assert.doesNotMatch(card, /<AA>/);
  const bad = basketHtml({
    items: [
      {
        asin: "B000TEST03",
        title: "x",
        price: 1,
        quantity: 1,
        image: "https://evil.example/x.jpg",
      },
    ],
  });
  assert.doesNotMatch(bad, /evil\.example/);
});

test("order details: retail and Fresh layouts", async () => {
  const { parseOrderDetails } = await import("../scripts/parse.mjs");
  const retail = `<div>Item(s) Subtotal:</div><div>€9.00</div><div>Grand Total:</div><div>€8.50</div>
<div>Arriving tomorrow</div><div>Example Lamp</div><div>Sold by: Amazon.es</div><div>€5.00</div><div>€5.00</div>
<div>Buy it again</div><div>2 of: Acme Batteries</div><div>Sold by: Amazon.es</div><div>€4.00</div><div>€4.00</div>
<div>Your recently viewed items and featured recommendations</div><div>Ignored Thing</div><div>Sold by: X</div>`;
  const r = parseOrderDetails(retail);
  assert.deepEqual(
    r.items.map((i) => [i.title, i.quantity, i.price]),
    [
      ["Example Lamp", 1, 5],
      ["Acme Batteries", 2, 4],
    ],
  );
  assert.equal(r.grandTotal, 8.5);
  assert.equal(r.itemsSubtotal, 9);
  const fresh = `<div>Grand Total:</div><div>€7.00</div><div>Items in your order</div><div>(2)</div><div>Quantity</div>
<div>Test Onions 1 kg</div><div>1</div><div>Qty:</div><div>Update</div><div>€1.50</div>
<div>Test Milk 6x1L</div><div>2</div><div>Qty:</div><div>Update</div><div>€5.50</div>`;
  const f = parseOrderDetails(fresh);
  assert.deepEqual(
    f.items.map((i) => [i.title, i.quantity, i.price]),
    [
      ["Test Onions 1 kg", 1, 1.5],
      ["Test Milk 6x1L", 2, 5.5],
    ],
  );
  assert.equal(f.units, 3);
});

test("parseSearch: a brand-only h2 before the title h2 does not become the title", () => {
  const html = `<div data-component-type="s-search-result" data-asin="B000TEST11"><h2 class="a-size-mini"><span>Brixo</span></h2><a><h2 aria-label="Brixo Example Bridge and Tracks 10000"><span>Brixo Example Bridge and Tracks 10000</span></h2></a><span class="a-price"><span class="a-offscreen">49,99 €</span></span></div>`;
  const r = parseSearch(html, 5);
  const list = Array.isArray(r) ? r : r.results;
  assert.equal(list[0].title, "Brixo Example Bridge and Tracks 10000");
});
