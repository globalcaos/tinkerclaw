// Models Artificial Analysis scores in its top 50 that nothing we can call sells at a price we
// can plot (2026-10-13: no model is left out; a new model
// shows up even when there is no API to route it). They are NOT in AA_INTELLIGENCE_INDEX on purpose: that
// table is a dot source, and a dot with no cost row draws at DEFAULT_REL_COST (2.58), a price
// nobody published. They are NOT in openclaw.json either, so the picker cannot offer a model
// that would fail on first use. The dossier lists them as rows; the chart names them in its
// "not plotted" note. Delete an entry the day a seller exists and the model is onboarded.
export interface AaUnroutedModel {
  /** Dossier id. `openrouter/<vendor>/<slug>` where the vendor is confirmed, `unlisted/<slug>` otherwise. */
  id: string;
  name: string;
  /** AA Intelligence Index, base row; re-read 2026-11-12 (AA re-scored five of them that day). */
  index: number;
  /** Why it has no price, in one clause. */
  why: string;
}

export const AA_UNROUTED_MODELS: AaUnroutedModel[] = [
  {
    id: "openrouter/meta/muse-wonder-full",
    name: "Muse Wonder Full",
    index: 46.4893,
    why: "no seller lists the Full variant; OpenRouter sells only Muse Wonder",
  },
  {
    id: "openrouter/qwen/qwen3.8-flash-next",
    name: "Qwen3.8-Flash-Next",
    index: 28.575,
    why: "no catalog lists it; Qwen3.8 Flash is a different model",
  },
  {
    id: "unlisted/agnes-2.5-pro-beta",
    name: "Agnes 2.5 Pro Beta",
    index: 35.2413,
    why: "no seller found on OpenRouter or any catalog we read; vendor not confirmed",
  },
  {
    id: "unlisted/jt-4.1-flash-236b-a21b",
    name: "JT-4.1 Flash 236B A21B",
    index: 18.9529,
    why: "no seller found; vendor reported as China Mobile by a third-party site only",
  },
];

/** Routed-elsewhere models that need a dossier row but no config entry (OpenAI list price, Google preview). */
export const AA_DOSSIER_ONLY_IDS: string[] = [
  "openai/gpt-5.4",
  "openrouter/moonshotai/kimi-k3.2-flash",
  "google/gemini-4-argon",
  "openrouter/meta/muse-spark-1.3",
  "openrouter/meta/muse-spark-1.2",
  "openrouter/meta/muse-wonder",
  "openrouter/minimax/minimax-m4",
  "openrouter/qwen/qwen4-max",
  "openrouter/meta/muse-ember",
  "openrouter/meta/muse-ember-1.1",
  "openrouter/subquadratic/subq-savant-1.5",
];
