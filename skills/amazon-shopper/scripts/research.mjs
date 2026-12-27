// research.mjs — what is in the package: the title, then the product page, then the photo.
//
// It never leaves amazon.es. Every strength it returns was read from the listing: from the title, from the
// page text, from the photo, or by the LLM client out of one of those. When none states it, the strength is
// null and the status says so (`no_strength`). Nothing is filled in from a brand or a form.
import { analyzeProductImage } from "./image-spec.mjs";
import { callLLM, llmEnabled } from "./llm.mjs";
import { activeKg, parseSpecFromTitle, strengthFromText, validStrength } from "./title-spec.mjs";

const CONFIDENCE_THRESHOLD = 0.6;
// A size plus a form or an ingredient: enough to compare by package even when no strength is stated.
const TITLE_CONFIDENCE_THRESHOLD = 0.5;

// The name is in English so that one substance has one name in the ranking, whatever the listing's language.
const EXTRACT_SYSTEM = `\
You extract a structured product spec from raw product-page text.

Return ONLY this JSON:
{
  "active_ingredient": "<canonical English name or null>",
  "concentration_pct": <number 0-100 as stated in the text, or null when it is not stated>,
  "package_size_kg": <number or null>,
  "confidence": <0..1, how confident you are in the extraction>
}

Never fill in a usual or typical concentration. If the page doesn't clearly state the spec, set confidence
low (<0.5).`;

const positive = (n) => (typeof n === "number" && n > 0 && n < 100_000 ? n : null);
const name = (s) => (typeof s === "string" && /^[\p{L}\d ,()'.-]{2,60}$/u.test(s) ? s : null);

/** Only the fields we know, each with a value it can have. Used on every answer of the LLM client. */
function cleanSpec(r) {
  return {
    active_ingredient: name(r?.active_ingredient),
    concentration_pct: validStrength(r?.concentration_pct),
    package_size_kg: positive(r?.package_size_kg),
    package_size_l: positive(r?.package_size_l),
    form: ["liquid", "granular"].includes(r?.form) ? r.form : null,
    confidence: positive(r?.confidence) ?? 0,
  };
}

async function readPageWithLlm(text) {
  if (!text || !llmEnabled()) return cleanSpec(null);
  const data = { page_text: text.slice(0, 4000) };
  return cleanSpec(await callLLM({ call_site: "extract_spec", system: EXTRACT_SYSTEM, data }));
}

const result = (spec, spec_source) => ({
  ...spec,
  active_kg: activeKg(spec),
  spec_status: spec.concentration_pct ? "ok" : "no_strength",
  spec_source,
});

export async function researchProduct({
  product,
  detailSpec,
  logger = null,
  _readPhoto = analyzeProductImage,
}) {
  const log = (step, outcome, url, notes) => logger && logger(product, step, outcome, url, notes);
  const pageText = detailSpec.combined_text || "";

  const title = parseSpecFromTitle(product.title || detailSpec.title || "");
  const titleIsEnough = title.confidence >= TITLE_CONFIDENCE_THRESHOLD;
  log("title", titleIsEnough ? "ok" : "insufficient", null, `conf=${title.confidence}`);
  if (titleIsEnough && title.concentration_pct) return result(title, "title");

  // "Contiene ácido sulfúrico al 15 %": found by rule, with no LLM.
  const stated = strengthFromText(pageText);
  if (titleIsEnough && stated) {
    log("page", "ok", null, `conc=${stated.concentration_pct}`);
    return result({ ...title, ...stated }, "page");
  }

  // The label on the photo often has the size and the strength that a poor title leaves out.
  if (!titleIsEnough && product.image_url) {
    const seen = await _readPhoto(product.image_url);
    log("image", seen ? "ok" : "insufficient", product.image_url, null);
    if (seen) {
      const label = cleanSpec(seen);
      const merged = { confidence: label.confidence };
      for (const field of Object.keys(title)) {
        if (field !== "confidence") merged[field] = label[field] ?? title[field];
      }
      // A strength that the page states comes before one read off the photo.
      return result({ ...merged, ...stated }, stated ? "page" : "image");
    }
  }

  const read = await readPageWithLlm(pageText);
  const readIsEnough = read.confidence >= CONFIDENCE_THRESHOLD;
  log("page", readIsEnough ? "ok" : "insufficient", null, `conf=${read.confidence}`);
  if (titleIsEnough) {
    if (!readIsEnough || !read.concentration_pct) return result(title, "title");
    const active_ingredient = title.active_ingredient ?? read.active_ingredient;
    return result(
      { ...title, active_ingredient, concentration_pct: read.concentration_pct },
      "page",
    );
  }
  if (readIsEnough) return result({ ...read, ...stated }, "page");
  // The page's own sentence needs no LLM, so it counts when the LLM is off or unsure too.
  if (stated) {
    log("page", "ok", null, `conc=${stated.concentration_pct}`);
    return result({ ...title, ...stated }, "page");
  }

  log("bail", "spec_unknown", null, `final_conf=${read.confidence}`);
  return { ...read, active_kg: null, spec_status: "spec_unknown", spec_source: null };
}
