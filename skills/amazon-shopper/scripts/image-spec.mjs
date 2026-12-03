// image-spec.mjs — extract product spec from the product IMAGE when title +
// description don't carry it. Amazon pool-chemical packshots routinely print
// the concentration ("15%"), volume ("20 L"), net weight ("25 kg"), and
// dimensions right on the label — data the text fields often omit.
//
// The photo is downloaded from Amazon's image servers (url-guard.mjs checks the destination) and goes to
// the LLM client inside the message. It is never written to disk. Asked only when the title says too
// little, because every photo costs a call.

import { callLLMVision, visionEnabled } from "./llm.mjs";
import { fetchImageSafely, MAX_IMAGE_BYTES } from "./url-guard.mjs";

// The name is in English so that one substance has one name in the ranking.
const VISION_PROMPT = `\
You are reading an Amazon product photo of a pool/spa chemical. Extract ONLY
what is VISIBLE printed on the packaging label — do not guess from the product
name. Look for: net volume (L), net weight (kg), concentration (%), active
ingredient, and physical dimensions if shown.

Return ONLY this JSON:
{
  "package_size_l": <number or null>,
  "package_size_kg": <number or null>,
  "concentration_pct": <number 0-100 or null>,
  "active_ingredient": "<canonical English name or null>",
  "form": "<liquid|granular|null>",
  "dimensions_cm": "<e.g. 30x20x15 or null>",
  "confidence": <0..1 — how clearly the label states these>
}

If the label is not legible or shows none of these, set confidence < 0.3.`;

// analyzeProductImage — returns a spec object (same fields as title-spec) with
// spec_source:"image", or null when no image / low confidence / error.
export async function analyzeProductImage(
  imageUrl,
  { _fetch = undefined, _vision = callLLMVision, _lookup = null, minConfidence = 0.4 } = {},
) {
  if (!imageUrl || (_vision === callLLMVision && !visionEnabled())) return null;
  try {
    const opts = { _fetch, maxBytes: MAX_IMAGE_BYTES };
    if (_lookup) opts._lookup = _lookup;
    const { buffer, contentType } = await fetchImageSafely(imageUrl, opts);
    const image = { buffer: Buffer.from(buffer), contentType: contentType.split(";")[0].trim() };
    const r = await _vision({ call_site: "image_spec", system: VISION_PROMPT, image });
    const confidence = typeof r.confidence === "number" ? r.confidence : 0;
    if (confidence < minConfidence) return null;
    return {
      package_size_l: r.package_size_l ?? null,
      package_size_kg: r.package_size_kg ?? null,
      concentration_pct: r.concentration_pct ?? null,
      active_ingredient: r.active_ingredient ?? null,
      form: r.form ?? null,
      dimensions_cm: r.dimensions_cm ?? null,
      confidence,
      spec_source: "image",
    };
  } catch {
    return null;
  }
}
