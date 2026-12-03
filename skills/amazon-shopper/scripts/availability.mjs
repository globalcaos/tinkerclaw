// availability.mjs — can this product be bought right now? 1 = yes, 0 = no, null = not known.
//
// "Not known" is an answer of its own. A missing field or a sentence this file does not recognise never
// counts as stock, because the ranking recommends only what is known to be for sale.

import { htmlToText } from "./html-text.mjs";

const NO = /no disponible|agotado|sin stock|fuera de stock|unavailable|out of stock/;
const YES = [
  /^en stock\.?$/,
  /^in stock\.?$/,
  /^disponible\.?$/,
  /^solo quedan?( ?\(n\))? \d+ en stock\b/,
  /^only \d+ left in stock\b/,
];

/** Wording from the page or from a scraper → 1, 0 or null. */
export function classifyAvailabilityText(text) {
  const t = String(text ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return null;
  if (NO.test(t)) return 0;
  return YES.some((re) => re.test(t)) ? 1 : null;
}

/** A boolean or a text field from a scraper → 1, 0 or null. */
export function stockFromFields(flag, text) {
  if (flag === true) return 1;
  if (flag === false) return 0;
  return classifyAvailabilityText(text);
}

// The inner HTML of every <div id="availability">, nested divs included.
function availabilityBlocks(html) {
  const out = [];
  for (const open of html.matchAll(/<div\b[^>]*\bid="availability"[^>]*>/g)) {
    const start = open.index + open[0].length;
    let depth = 1;
    let end = html.length;
    const tag = /<div\b|<\/div>/g;
    tag.lastIndex = start;
    for (let m = tag.exec(html); m; m = tag.exec(html)) {
      depth += m[0] === "</div>" ? -1 : 1;
      if (depth === 0) {
        end = m.index;
        break;
      }
    }
    out.push(html.slice(start, end));
  }
  return out;
}

/**
 * An amazon.es product page → 1, 0 or null. A page usually has several of these blocks (one per buying
 * option) and the last one is often empty, so the first block with text decides. All blocks empty is how a
 * delisted product looks: it keeps its price. No block at all tells nothing.
 */
export function stockFromDetailHtml(html) {
  const blocks = availabilityBlocks(String(html ?? ""));
  if (!blocks.length) return null;
  const text = blocks.map(htmlToText).find(Boolean);
  return text ? classifyAvailabilityText(text) : 0;
}
