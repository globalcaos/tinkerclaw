// parse.mjs — amazon.es HTML to JSON. Zero dependencies, regex over known anchors. amazon.es serves the account's
// display language: Spanish by default, English when the account chose it (/-/en/), so every text anchor below
// matches both.

export function decode(s) {
  return String(s ?? "")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&euro;/g, "€")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

export function text(html) {
  return decode(
    String(html ?? "")
      .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/** Visible text as a list of chunks (one per text node), for "label → next value" reads. */
export function chunks(html) {
  return decode(
    String(html ?? "")
      .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, "\u0001")
      .replace(/<[^>]+>/g, "\u0001"),
  )
    .split("\u0001")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** "€1,234.56", "1.234,56 €", "13,17" → number. */
export function parsePrice(s) {
  const m = String(s ?? "").match(/\d[\d.,]*/);
  if (!m) return null;
  let n = m[0].replace(/[.,]$/, "");
  const lastComma = n.lastIndexOf(",");
  const lastDot = n.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    const dec = lastComma > lastDot ? "," : ".";
    n = n.replace(dec === "," ? /\./g : /,/g, "").replace(",", ".");
  } else if (lastComma >= 0) {
    n = /,\d{1,2}$/.test(n) ? n.replace(/\./g, "").replace(",", ".") : n.replace(/,/g, "");
  } else if (lastDot >= 0 && /\.\d{3}$/.test(n) && !/\.\d{1,2}$/.test(n)) {
    n = n.replace(/\./g, "");
  }
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}

function attr(tag, name) {
  const m = String(tag).match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? decode(m[1]) : null;
}

/** Split `html` into segments starting at each match of `startRe` (global), the last one cut at `endIdx`. */
function segments(html, startRe, endIdx = html.length) {
  const starts = [];
  for (const m of html.matchAll(startRe)) if (m.index < endIdx) starts.push(m.index);
  return starts.map((s, i) => html.slice(s, i + 1 < starts.length ? starts[i + 1] : endIdx));
}

// ── search ────────────────────────────────────────────────────────────────────────────────────────────────────────

export function parseSearch(html, { n = 20 } = {}) {
  const out = [];
  const cards = segments(html, /<div\b[^>]*\bdata-component-type="s-search-result"[^>]*>/g);
  for (const card of cards) {
    if (out.length >= n) break;
    const open = card.slice(0, card.indexOf(">") + 1);
    const asin = attr(open, "data-asin");
    if (!asin || !/^[A-Z0-9]{10}$/.test(asin) || out.some((x) => x.asin === asin)) continue;
    // A card can carry a brand-only <h2> ("Acme") before the product title <h2>: take the longest.
    let title = "";
    for (const h of card.matchAll(/(<h2\b[^>]*>)([\s\S]*?)<\/h2>/g)) {
      const t = attr(h[1], "aria-label") || text(h[2]);
      if ((t || "").length > title.length) title = t;
    }
    const sponsored =
      /^(Sponsored Ad|Anuncio patrocinado)\s*[–:-]\s*/i.test(title || "") ||
      /\/sspa\/click/.test(card);
    title = (title || "").replace(/^(Sponsored Ad|Anuncio patrocinado)\s*[–:-]\s*/i, "").trim();
    if (!title) continue;
    const priceM = card.match(
      /<span class="a-price"[^>]*>\s*<span class="a-offscreen">([^<]+)<\/span>/,
    );
    const ratingM = card.match(/([0-9][.,][0-9]) (?:out of 5 stars|de 5 estrellas)/);
    const reviewsM = card.match(/aria-label="([\d.,]+) (?:ratings?|valoraciones|calificaciones)"/);
    const delM = card.match(
      /udm-primary-delivery-message[^>]*>[\s\S]*?<div[^>]*>([\s\S]*?)<\/div>/,
    );
    out.push({
      asin,
      title,
      price: priceM ? parsePrice(decode(priceM[1])) : null,
      rating: ratingM ? Number(ratingM[1].replace(",", ".")) : null,
      reviews: reviewsM ? Number(reviewsM[1].replace(/[.,]/g, "")) : null,
      prime: /a-icon-prime\b/.test(card),
      delivery: delM ? text(delM[1]) : null,
      sponsored,
      url: `https://www.amazon.es/dp/${asin}`,
    });
  }
  return out;
}

// ── product ───────────────────────────────────────────────────────────────────────────────────────────────────────

function sectionById(html, id, len = 8000) {
  const i = html.indexOf(`id="${id}"`);
  return i < 0 ? "" : html.slice(i, i + len);
}

export function parseProduct(html, asin) {
  const title =
    text(html.match(/<span[^>]*id="productTitle"[^>]*>([\s\S]*?)<\/span>/)?.[1]) || null;
  const priceBlock =
    sectionById(html, "corePriceDisplay_desktop_feature_div", 20000) ||
    sectionById(html, "corePrice_feature_div", 20000) ||
    sectionById(html, "apex_desktop", 20000);
  const price =
    parsePrice(
      decode(
        priceBlock.match(/apex-pricetopay-accessibility-label[^>]*>([^<]*\d[^<]*)</)?.[1] ?? "",
      ),
    ) ??
    parsePrice(
      decode(priceBlock.match(/<span class="a-offscreen">([^<]*\d[^<]*)<\/span>/)?.[1] ?? ""),
    ) ??
    (() => {
      const w = priceBlock.match(/<span class="a-price-whole">(\d[\d.,]*)/);
      const f = priceBlock.match(/<span class="a-price-fraction">(\d+)/);
      return w ? Number(`${w[1].replace(/[.,]/g, "")}.${f ? f[1] : "00"}`) : null;
    })();
  const avail = sectionById(html, "availability", 1500);
  const availability = avail ? chunks(avail.slice(avail.indexOf(">") + 1))[0] || null : null;
  const merchant = chunks(
    sectionById(html, "merchantInfoFeature_feature_div", 4000).replace(/^[^>]*>/, ""),
  );
  const sellerIdx = merchant.findIndex((c) =>
    /^(Shipper \/ Seller|Seller|Sold by|Vendido por|Enviado por \/ Vendido por|Remitente \/ Vendedor|Vendedor)$/i.test(
      c,
    ),
  );
  let seller = sellerIdx >= 0 ? merchant[sellerIdx + 1] : null;
  if (!seller)
    seller = text(html.match(/id="sellerProfileTriggerId"[^>]*>([\s\S]*?)<\/a>/)?.[1]) || null;
  const delTime = html.match(/data-csa-c-delivery-time="([^"]*)"/);
  const delPrice = html.match(/data-csa-c-delivery-price="([^"]*)"/);
  const specs = {};
  const ov = sectionById(html, "productOverview_feature_div", 15000);
  for (const m of ov.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => text(c[1]));
    if (cells.length >= 2 && cells[0] && cells[1]) specs[cells[0]] = cells[1];
  }
  const bulletsBlock = sectionById(html, "feature-bullets", 20000);
  const bullets = [
    ...bulletsBlock.matchAll(/<li[^>]*>\s*<span class="a-list-item">([\s\S]*?)<\/span>\s*<\/li>/g),
  ]
    .map((m) => text(m[1]))
    .filter(Boolean)
    .slice(0, 6);
  return {
    asin,
    title,
    price,
    availability,
    seller,
    delivery: delTime ? [delPrice?.[1], decode(delTime[1])].filter(Boolean).join(" · ") : null,
    specs,
    bullets,
    url: `https://www.amazon.es/dp/${asin}`,
  };
}

/** The cart-only add form fields from a product page: csrf token + offer listing id of the one-time-purchase offer. */
export function addToCartFields(html) {
  for (const m of html.matchAll(/<form\b[^>]*id="addToCart"[^>]*>([\s\S]*?)<\/form>/g)) {
    const f = m[1];
    if (/recurringDelivery/.test(f)) continue; // subscription variant
    const val = (name) => {
      const re = new RegExp(`<input[^>]*name="${name.replace(/[[\]]/g, "\\$&")}"[^>]*>`);
      const tag = f.match(re)?.[0];
      return tag ? attr(tag, "value") : null;
    };
    const token = val("anti-csrftoken-a2z");
    const offer = val("items[0.base][offerListingId]") || val("offerListingID");
    if (token && offer) return { token, offerListingId: offer };
  }
  return null;
}

// ── basket ────────────────────────────────────────────────────────────────────────────────────────────────────────

export function parseBasket(html) {
  const items = [];
  const saved = [];
  const rows = [
    ...html.matchAll(
      /<div\b([^>]*\bdata-asin="[A-Z0-9]{10}"[^>]*\bdata-itemtype="(active|saved)"[^>]*)>/g,
    ),
  ];
  for (const [k, m] of rows.entries()) {
    const a = m[1];
    // The line's own picture sits between its tag and the next line's tag.
    const seg = html.slice(m.index, rows[k + 1]?.index ?? m.index + 20000);
    const img =
      seg.match(/<img\b[^>]*\bclass="[^"]*\bsc-product-image\b[^"]*"[^>]*>/)?.[0] ??
      seg.match(/<img\b[^>]*\bsrc="https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+"[^>]*>/)?.[0];
    const row = {
      asin: attr(a, "data-asin"),
      itemId: attr(a, "data-itemid"),
      title: attr(a, "data-producttitle"),
      price: parsePrice(attr(a, "data-price")),
      quantity: Number(attr(a, "data-quantity")) || 1,
      outOfStock: attr(a, "data-outofstock") === "1",
      image: img ? attr(img, "src") : null,
    };
    (m[2] === "active" ? items : saved).push(row);
  }
  const form = html.match(/<form\b[^>]*id="activeCartViewForm"[^>]*>/)?.[0];
  const action = form ? attr(form, "action") : null;
  const formBody = form
    ? html.slice(html.indexOf(form), html.indexOf("</form>", html.indexOf(form)))
    : "";
  const token = attr(
    formBody.match(/<input[^>]*name="anti-csrftoken-a2z"[^>]*>/)?.[0] ?? "",
    "value",
  );
  // The basket page carries one subtotal box per store (retail, Amazon Fresh); take the one for these items.
  const box = (name) => {
    const i = html.indexOf(`sc-subtotal-sections-container-${name}-buybox`);
    if (i < 0) return null;
    const m = html
      .slice(i, i + 4000)
      .match(/id="sc-subtotal-amount-buybox"[\s\S]{0,400}?>\s*([^<]*\d[^<]*)</);
    return m ? parsePrice(decode(m[1])) : null;
  };
  const freshTag = html.match(/<div[^>]*sc-fresh-buy-box"[^>]*>/)?.[0];
  return {
    items,
    savedForLater: saved.length,
    count: items.reduce((s, i) => s + i.quantity, 0),
    subtotal:
      box("retail") ??
      box("fresh") ??
      Math.round(items.reduce((s, i) => s + (i.price || 0) * i.quantity, 0) * 100) / 100,
    fresh:
      freshTag && box("retail") != null
        ? { count: Number(attr(freshTag, "data-quantity")) || 0, subtotal: box("fresh") }
        : null,
    form: action && token ? { action, token } : null,
  };
}

// ── lists ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export function parseListIndex(html) {
  const lists = [];
  for (const m of html.matchAll(/id="wl-list-entry-title-([A-Z0-9]+)"[^>]*>([^<]+)</g)) {
    if (!lists.some((l) => l.id === m[1])) lists.push({ id: m[1], name: decode(m[2]).trim() });
  }
  return lists;
}

export function parseListPage(html) {
  const items = [];
  for (const li of segments(html, /<li\b[^>]*\bdata-itemId="[^"]+"[^>]*>/g)) {
    const open = li.slice(0, li.indexOf(">") + 1);
    const del = li.match(/data-reg-item-delete="([^"]*)"/);
    let info = {};
    try {
      info = del ? JSON.parse(decode(del[1])) : {};
    } catch {}
    const ext =
      info.itemExternalId ||
      JSON.parse(decode(attr(open, "data-reposition-action-params") || "{}")).itemExternalId ||
      "";
    const asin = info.asin || (ext.match(/ASIN:([A-Z0-9]{10})/) || [])[1] || null;
    const itemId = attr(open, "data-itemId");
    const title =
      info.itemName ||
      attr(li.match(/<a[^>]*id="itemName_[^"]*"[^>]*>/)?.[0] ?? "", "title") ||
      null;
    items.push({
      asin,
      itemId,
      itemExternalId: ext || null,
      title,
      price: parsePrice(attr(open, "data-price")),
    });
  }
  const more = html.match(/name="showMoreUrl"[^>]*value="([^"]*)"|"showMoreUrl":"([^"]*)"/);
  const token =
    attr(html.match(/<meta[^>]*id="lists-sp-csrf-meta-token"[^>]*>/)?.[0] ?? "", "content") ||
    attr(
      html.match(/<input[^>]*id="lists-sp-csrf-(?:form|input)-token"[^>]*>/)?.[0] ?? "",
      "value",
    );
  const sid = (html.match(/"sid"\s*:\s*"([0-9-]+)"/) || [])[1] || null;
  const moreUrl = more ? decode(more[1] || more[2]).replace(/\\u0026/g, "&") : null;
  return {
    items,
    moreUrl: moreUrl && moreUrl.startsWith("/hz/wishlist/") ? moreUrl : null,
    token,
    sid,
  };
}

// ── orders ────────────────────────────────────────────────────────────────────────────────────────────────────────

const MONTHS = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
  ene: 1,
  abr: 4,
  ago: 8,
  dic: 12,
};
const WEEKDAYS = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
  domingo: 0,
  lunes: 1,
  martes: 2,
  miércoles: 3,
  miercoles: 3,
  jueves: 4,
  viernes: 5,
  sábado: 6,
  sabado: 6,
};

function iso(y, m, d) {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * The first date in a status/date string, as YYYY-MM-DD. `ref` (YYYY-MM-DD) supplies the year when the text has none,
 * and "today"/"tomorrow"/weekday names resolve against `today`. A yearless date earlier than `ref` rolls to next year.
 */
export function parseDate(s, { ref, today } = {}) {
  const t = String(s ?? "").toLowerCase();
  const now = today ? new Date(`${today}T12:00:00Z`) : new Date();
  const shift = (days) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  if (/\b(today|hoy)\b/.test(t)) return shift(0);
  if (/\b(tomorrow|mañana)\b/.test(t)) return shift(1);
  if (/\b(yesterday|ayer)\b/.test(t)) return shift(-1);
  let m = t.match(
    /(\d{1,2})(?:st|nd|rd|th)?\s+(?:de\s+)?([a-záéíóú]+)\.?(?:\s+(?:de\s+)?(\d{4}))?/,
  );
  let day;
  let mon;
  let year;
  if (m && MONTHS[m[2]]) {
    day = Number(m[1]);
    mon = MONTHS[m[2]];
    year = m[3] ? Number(m[3]) : null;
  } else {
    m = t.match(/([a-z]+)\.?\s+(\d{1,2})(?:,\s*(\d{4}))?/);
    if (m && MONTHS[m[1]]) {
      mon = MONTHS[m[1]];
      day = Number(m[2]);
      year = m[3] ? Number(m[3]) : null;
    }
  }
  if (mon) {
    if (!year) {
      const base = ref || now.toISOString().slice(0, 10);
      year = Number(base.slice(0, 4));
      // A status date never precedes the order date: "18 March" on a September order means next March.
      if (ref && iso(year, mon, day) < ref) year++;
    }
    return iso(year, mon, day);
  }
  for (const [name, wd] of Object.entries(WEEKDAYS)) {
    if (new RegExp(`\\b${name}\\b`).test(t)) {
      const diff = (wd - now.getUTCDay() + 7) % 7;
      return shift(diff);
    }
  }
  return null;
}

const DELIVERED_RE = /^(Delivered|Entregado|Entregados)\b/i;
const LATE_RE = /retrasad|delayed|running late|late\b|con retraso|llegará tarde/i;
const PROMISE_RE =
  /^(Arriving|Now arriving|Now expected|Expected|Llega|Llegará|Entrega prevista|Previsto|Ahora llega|Llegada prevista)/i;
const CANCELLED_RE = /^(Cancelled|Cancelado)/i;

/** One shipment status line → { state, delivered, promised, delayed }. */
export function shipmentState(primary, secondary, { ordered, today }) {
  const p = String(primary || "");
  const todayIso = today || new Date().toISOString().slice(0, 10);
  const delivered = DELIVERED_RE.test(p) ? parseDate(p, { ref: ordered, today: todayIso }) : null;
  const promised =
    !delivered && PROMISE_RE.test(p) ? parseDate(p, { ref: ordered, today: todayIso }) : null;
  const saysLate = LATE_RE.test(`${p} ${secondary || ""}`);
  const state = delivered
    ? "delivered"
    : CANCELLED_RE.test(p)
      ? "cancelled"
      : promised
        ? "in-transit"
        : saysLate
          ? "delayed"
          : "pending";
  const delayed =
    state !== "delivered" &&
    state !== "cancelled" &&
    (saysLate || (promised != null && promised < todayIso));
  return { state, status: p || null, detail: secondary || null, promised, delivered, delayed };
}

export function parseOrders(html, { today } = {}) {
  const end = (() => {
    const i = html.indexOf('<ul class="a-pagination">');
    return i > 0 ? i : html.length;
  })();
  const orders = [];
  for (const card of segments(html, /<div\b[^>]*class="[^"]*\border-card\b[^"]*"[^>]*>/g, end)) {
    const c = chunks(card);
    const after = (re) => {
      const i = c.findIndex((x) => re.test(x));
      return i >= 0 ? c[i + 1] : null;
    };
    const id =
      (card.match(/order-card\.(\d{3}-\d{7}-\d{7})/) ||
        card.match(/\b(\d{3}-\d{7}-\d{7})\b/) ||
        [])[1] || null;
    const placed = after(/^(Order placed|Pedido realizado)$/i);
    const ordered = parseDate(placed, { today });
    const total = after(/^Total$/i);
    const shipments = [];
    for (const box of segments(
      card,
      /<span[^>]*class="[^"]*delivery-box__primary-text[^"]*"[^>]*>/g,
    )) {
      const primary = text(box.match(/^<span[^>]*>([\s\S]*?)<\/span>/)?.[1]);
      const secondary =
        text(box.match(/delivery-box__secondary-text[^>]*>([\s\S]*?)<\/span>/)?.[1]) || null;
      const items = [];
      for (const t of box.matchAll(
        /<div class="yohtmlc-product-title">\s*<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g,
      )) {
        const asin = (t[1].match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/) || [])[1] || null;
        items.push({ asin, title: text(t[2]) });
      }
      shipments.push({ ...shipmentState(primary, secondary, { ordered, today }), items });
    }
    if (!shipments.length) {
      const items = [
        ...card.matchAll(
          /<div class="yohtmlc-product-title">\s*<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g,
        ),
      ].map((t) => ({
        asin: (t[1].match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/) || [])[1] || null,
        title: text(t[2]),
      }));
      shipments.push({ ...shipmentState(null, null, { ordered, today }), items });
    }
    orders.push({
      id,
      date: ordered,
      total: total ? parsePrice(total) : null,
      status:
        shipments
          .map((s) => s.status)
          .filter(Boolean)
          .join(" / ") || null,
      delayed: shipments.some((s) => s.delayed),
      items: shipments.flatMap((s) => s.items),
      shipments,
    });
  }
  const pager = html.slice(end, end + 5000);
  const hasNext = /<li class="a-last">\s*<a\b/.test(pager);
  return { orders, hasNext };
}

/** Page text as trimmed, non-empty lines (scripts and styles dropped). */
function textLines(html) {
  return decode(
    html
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")
      .replace(/<[^>]+>/g, "\n"),
  )
    .split("\n")
    .map((l) => l.replace(/ /g, " ").trim())
    .filter(Boolean);
}

const MONEY_LINE = /^€\s?\d[\d.]*,?\d*$|^€\s?\d+\.\d\d$|^\d+[.,]\d\d\s?€$/;

/**
 * One order's detail page → every item with quantity and line price, plus the totals.
 * Two layouts (measured 2026-11-21): a retail order lists "title / Sold by: X / price / price" per item under a
 * status line; an Amazon Fresh order lists "name / qty / Qty: … / price" under "Items in your order".
 */
export function parseOrderDetails(html) {
  const L = textLines(html);
  const after = (label) => {
    const i = L.findIndex((l) => l.replace(/:$/, "").toLowerCase() === label);
    return i >= 0 && MONEY_LINE.test(L[i + 1]) ? parsePrice(L[i + 1]) : null;
  };
  const items = [];
  const fresh = L.indexOf("Items in your order");
  if (fresh >= 0) {
    for (let i = fresh + 1; i < L.length - 1; i++) {
      if (
        /^\d+$/.test(L[i]) &&
        L[i + 1] === "Qty:" &&
        !/^(\d+|Qty:|Update|change|Total|Quantity|Weight)$/.test(L[i - 1])
      ) {
        const p = L.slice(i + 2, i + 14).find((x) => MONEY_LINE.test(x));
        items.push({ title: L[i - 1], quantity: Number(L[i]), price: p ? parsePrice(p) : null });
      }
    }
  } else {
    let status = null;
    let start = 0;
    for (let i = 0; i < L.length; i++) {
      if (/^(Arriving|Delivered|Now arriving|Entregado|Llega)/i.test(L[i])) {
        status = L[i];
        start = i + 1;
      } else if (/^(Sold by:|Vendido por:)/i.test(L[i]) && status) {
        const title = L.slice(start, i)
          .filter(
            (x) =>
              !MONEY_LINE.test(x) &&
              !/^(Buy it again|View your item|Track package|Comprar de nuevo|Ver tu producto)$/i.test(
                x,
              ),
          )
          .join(" ");
        const p = L.slice(i + 1, i + 4).find((x) => MONEY_LINE.test(x));
        const q = title.match(/^(\d+) of: /);
        items.push({
          title: title.replace(/^\d+ of: /, ""),
          quantity: q ? Number(q[1]) : 1,
          price: p ? parsePrice(p) : null,
          status,
        });
        let j = i + 1;
        while (j < L.length && (MONEY_LINE.test(L[j]) || /^(Sold by|Vendido)/i.test(L[j]))) j++;
        start = j;
      }
      if (/^Your recently viewed items/i.test(L[i])) break;
    }
  }
  return {
    items,
    units: items.reduce((s, x) => s + x.quantity, 0),
    itemsSubtotal: after("item(s) subtotal"),
    grandTotal: after("grand total"),
  };
}
