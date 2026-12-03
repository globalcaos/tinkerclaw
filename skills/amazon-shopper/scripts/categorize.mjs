// categorize.mjs — LLM categorizer + qualifying-question generator.
import { callLLM, llmEnabled } from "./llm.mjs";

const SYSTEM = `\
You get the first products of an Amazon.es search. You are categorizing Amazon product search results into a small set of meaningful
axes (form, concentration, package size, etc) and generating UP TO 2 qualifying
questions for the user.

Hard rules:
- Maximum 2 qualifying questions per search.
- Each question MUST have a non-empty 'why_load_bearing' field that states WHY
  the answer would change the recommendation. If you can't justify a question,
  drop it.
- Options are short, mutually exclusive strings the user picks from.

Return ONLY a JSON object matching:
{
  "axes": [{ "id": "<axis_name>", "values": ["..."] }],
  "qualifying_questions": [
    { "id": "<short_slug>", "text": "<question>", "options": ["..."], "why_load_bearing": "<one sentence>" }
  ]
}`;

const short = (value, max) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

// The questions are written by an LLM that has just read sellers' text, and are shown to the user. So an id
// is a plain word, and the rest has the length of a question and of an option.
function cleanQuestion(q) {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(String(q?.id ?? ""))) return null;
  if (!q.text || !Array.isArray(q.options) || !(short(q.why_load_bearing, 200).length > 5))
    return null;
  return {
    id: q.id,
    text: short(q.text, 200),
    options: q.options.slice(0, 6).map((o) => short(o, 60)),
    why_load_bearing: short(q.why_load_bearing, 200),
  };
}

export async function categorize(products) {
  if (!llmEnabled()) return { axes: [], qualifying_questions: [] };
  const data = { products: products.slice(0, 20).map((p) => ({ asin: p.asin, title: p.title })) };
  const r = await callLLM({ call_site: "categorize", system: SYSTEM, data });
  const questions = Array.isArray(r.qualifying_questions) ? r.qualifying_questions : [];
  return {
    axes: Array.isArray(r.axes) ? r.axes : [],
    qualifying_questions: questions.map(cleanQuestion).filter(Boolean).slice(0, 2),
  };
}
