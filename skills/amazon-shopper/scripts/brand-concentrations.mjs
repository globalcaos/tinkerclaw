// brand-concentrations.mjs — what the pH-minus products of a few brands usually contain.
//
// HINTS ONLY. `rank` shows the number next to a product whose listing states no strength, so that you can
// judge whether looking it up could change the winner. It is never stored as the product's strength and
// never takes part in a ranking: only the listing itself, or a number you confirm with `set-spec`, does.
//
// Read from product labels and manufacturer sheets in June 2026, for products sold in Spain.

const USUAL = {
  ctx: { liquid: 15, granular: 100 },
  bayrol: { liquid: 15, granular: 100 },
  astralpool: { liquid: 15, granular: 100 },
  aquaminus: { liquid: 15 },
  nortembio: { liquid: 15, granular: 95 },
  onepool: { liquid: 15 },
  gre: { granular: 100 },
};

// A brand also sells chlorine, algaecide and pH plus. The numbers hold for its pH minus only.
const PH_MINUS =
  /\bph[\s-]{0,3}(?:minus|menos|reduc|minor)|\bph-(?=\s|$)|(?:reduc|minora|baja|disminu|lower)\w*.{0,20}\bph\b/i;

/** The usual strength in percent, or null. The brand must be a whole word of the title. */
export function usualStrength({ title, form }) {
  const t = String(title || "");
  if (!PH_MINUS.test(t)) return null;
  const words = t.toLowerCase().split(/[^a-z0-9]+/);
  const brand = Object.keys(USUAL).find((b) => words.includes(b));
  return (brand && USUAL[brand][form]) ?? null;
}
