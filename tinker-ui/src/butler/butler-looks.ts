// How the Jarvis figure looks (2026-12-22, the owner's ask of 20:17): gender, hair, skin, beard, glasses, clothes and how
// detailed he is drawn. Chosen in the ⚙ card (butler-switch.ts fillFigure); drawn by butler-body.ts drawBody. The default
// is the figure as he was before the choice existed. Every look keeps every act: the looks change paint, never the
// skeleton. Kept in this browser (like the page's other look choices), only what differs from the default.

export const GENDERS = ["man", "woman"] as const;
export const HAIRS = ["short", "long", "bun", "bald"] as const;
/** 0 = a few flat shapes (the lightest to draw), 1 = flat with the face and clothes marks, 2 = the full figure. */
export const DETAILS = [0, 1, 2] as const;

export const HAIR_COLORS: readonly { id: string; label: string; color: string }[] = [
  { id: "grey", label: "Grey", color: "#56585e" },
  { id: "black", label: "Black", color: "#1d1a18" },
  { id: "brown", label: "Brown", color: "#5b3a24" },
  { id: "blond", label: "Blond", color: "#d2ad62" },
  { id: "red", label: "Red", color: "#a3482a" },
  { id: "white", label: "White", color: "#e6e2da" },
];
export const SKINS: readonly { id: string; label: string; color: string }[] = [
  { id: "light", label: "Light", color: "#f3d6bf" },
  { id: "fair", label: "Fair", color: "#e9c2a0" },
  { id: "medium", label: "Medium", color: "#c99470" },
  { id: "tan", label: "Tan", color: "#a06c48" },
  { id: "dark", label: "Dark", color: "#6b4430" },
];

export type ButlerLooks = {
  gender: (typeof GENDERS)[number];
  hair: (typeof HAIRS)[number];
  hairColor: string;
  skin: string;
  beard: boolean;
  glasses: boolean;
  /** "area" = his clothes follow the open area (as before); else one outfit id, always. */
  clothes: string;
  detail: (typeof DETAILS)[number];
};

/** Today's figure: grey short hair, round glasses, fair skin, clothes by area, full detail. */
export const DEFAULT_LOOKS: ButlerLooks = Object.freeze({
  gender: "man",
  hair: "short",
  hairColor: "grey",
  skin: "fair",
  beard: false,
  glasses: true,
  clothes: "area",
  detail: 2,
});

export const LOOKS_KEY = "tinker.butler.looks";

/** A stored or sent value, checked field by field; anything off-shape falls back to the default. */
export function readLooks(raw: unknown): ButlerLooks {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = <T>(v: unknown, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
  return {
    gender: pick(r.gender, GENDERS, DEFAULT_LOOKS.gender),
    hair: pick(r.hair, HAIRS, DEFAULT_LOOKS.hair),
    hairColor: pick(
      r.hairColor,
      HAIR_COLORS.map((c) => c.id),
      DEFAULT_LOOKS.hairColor,
    ),
    skin: pick(
      r.skin,
      SKINS.map((c) => c.id),
      DEFAULT_LOOKS.skin,
    ),
    beard: typeof r.beard === "boolean" ? r.beard : DEFAULT_LOOKS.beard,
    glasses: typeof r.glasses === "boolean" ? r.glasses : DEFAULT_LOOKS.glasses,
    // An outfit id the drawing does not know falls back to the area's outfit there (butler-stage.ts).
    clothes:
      typeof r.clothes === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(r.clothes)
        ? r.clothes
        : DEFAULT_LOOKS.clothes,
    detail: pick(r.detail, DETAILS, DEFAULT_LOOKS.detail),
  };
}

export function loadLooks(store: Pick<Storage, "getItem"> | null): ButlerLooks {
  try {
    return readLooks(JSON.parse(store?.getItem(LOOKS_KEY) ?? "{}"));
  } catch {
    return { ...DEFAULT_LOOKS };
  }
}

/** Only the fields that differ from today's look: what is stored here and on the gateway. */
export function ownLooks(looks: ButlerLooks): Partial<ButlerLooks> {
  return Object.fromEntries(
    (Object.keys(looks) as (keyof ButlerLooks)[])
      .filter((k) => looks[k] !== DEFAULT_LOOKS[k])
      .map((k) => [k, looks[k]]),
  );
}

/** This browser's copy, so the figure paints with his look before the gateway answers. */
export function saveLooks(
  looks: ButlerLooks,
  store: Pick<Storage, "setItem" | "removeItem"> | null,
) {
  const own = ownLooks(looks);
  try {
    if (Object.keys(own).length) store?.setItem(LOOKS_KEY, JSON.stringify(own));
    else store?.removeItem(LOOKS_KEY);
  } catch {
    // Private window or full storage: the look lasts until the page closes.
  }
}

export const hairColorOf = (l: ButlerLooks) =>
  (HAIR_COLORS.find((c) => c.id === l.hairColor) ?? HAIR_COLORS[0]).color;
export const skinOf = (l: ButlerLooks) => (SKINS.find((c) => c.id === l.skin) ?? SKINS[1]).color;
