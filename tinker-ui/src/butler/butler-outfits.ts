// His clothes follow the mega-chat that is open, so the architect sees from which context he talks (2026-12-22). They start
// from the nine Zen Mail roles (apps/zen-mail/ui/managers.js); the face, hair and glasses never change (IDENTITY).
// Adding an area's outfit is one entry in OUTFITS and, if its id is not the outfit id, one line in AREA_OUTFIT.
import type { Outfit } from "./butler-body.js";

const tie = (color: string) => ({
  kind: "poly" as const,
  color,
  pts: [
    [-0.12, 0.92],
    [0.12, 0.92],
    [0.09, 0.7],
    [0.18, -0.35],
    [0, -0.6],
    [-0.18, -0.35],
    [-0.09, 0.7],
  ] as const,
});
const shirtFront = (color: string) => ({
  kind: "poly" as const,
  color,
  pts: [
    [-0.34, 0.95],
    [0.34, 0.95],
    [0.12, -0.2],
    [-0.12, -0.2],
  ] as const,
});

export const OUTFITS: Record<string, Outfit> = {
  butler: {
    id: "butler",
    label: "Butler",
    jacket: "#1f2126",
    shirt: "#f4f4f0",
    trousers: "#24262b",
    shoes: "#0e0e10",
    coat: "#1f2126",
    front: [shirtFront("#f4f4f0"), tie("#1f2126")],
    hat: "none",
  },
  engineer: {
    id: "engineer",
    label: "Engineer",
    jacket: "#cfe0ee",
    shirt: "#cfe0ee",
    trousers: "#3a3f4b",
    shoes: "#2b2b2b",
    front: [
      tie("#2a6f97"),
      {
        kind: "poly",
        color: "#33506a",
        pts: [
          [0.45, 0.55],
          [0.62, 0.55],
          [0.62, 0.1],
          [0.45, 0.1],
        ],
      },
    ],
    hat: "none",
  },
  "site-lead": {
    id: "site-lead",
    label: "Site lead",
    jacket: "#ff7a1a",
    sleeve: "#2f4a63",
    shirt: "#2f4a63",
    trousers: "#34404a",
    shoes: "#4a3320",
    front: [
      { kind: "band", color: "#e9f0f2", v: -0.05, h: 0.16 },
      { kind: "band", color: "#e9f0f2", v: -0.45, h: 0.16 },
    ],
    hat: "hardhat",
    hatColor: "#ffc928",
  },
  author: {
    id: "author",
    label: "Author",
    jacket: "#7b5a3c",
    shirt: "#efe6d2",
    trousers: "#2e3440",
    shoes: "#5a3b28",
    front: [
      shirtFront("#efe6d2"),
      {
        kind: "poly",
        color: "#b5462e",
        pts: [
          [-0.5, 0.95],
          [0.5, 0.95],
          [0.3, 0.6],
          [0.15, -0.3],
          [-0.05, -0.3],
          [0.05, 0.6],
          [-0.4, 0.7],
        ],
      },
    ],
    hat: "beret",
    hatColor: "#3b3532",
  },
  grower: {
    id: "grower",
    label: "Grower",
    jacket: "#c0504d",
    shirt: "#c0504d",
    trousers: "#5f7d8c",
    shoes: "#3f5a2e",
    front: [
      {
        kind: "poly",
        color: "#5f7d8c",
        pts: [
          [-0.55, 0.2],
          [0.55, 0.2],
          [0.6, -1],
          [-0.6, -1],
        ],
      },
    ],
    hat: "straw",
    hatColor: "#e2c275",
  },
  accountant: {
    id: "accountant",
    label: "Accountant",
    jacket: "#6b5a3e",
    sleeve: "#f2efe6",
    shirt: "#f2efe6",
    trousers: "#4b4f55",
    shoes: "#2b2320",
    front: [shirtFront("#f2efe6"), tie("#8b1e2d")],
    hat: "visor",
    hatColor: "#2f8f5b",
  },
  scientist: {
    id: "scientist",
    label: "Lab coat",
    jacket: "#f3f5f7",
    shirt: "#9cc3d5",
    trousers: "#3a3f4b",
    shoes: "#2b2b2b",
    coat: "#e9edf0",
    front: [
      shirtFront("#9cc3d5"),
      {
        kind: "poly",
        color: "#d0d8de",
        pts: [
          [-0.02, 0.9],
          [0.02, 0.9],
          [0.02, -1],
          [-0.02, -1],
        ],
      },
    ],
    hat: "none",
  },
  clerk: {
    id: "clerk",
    label: "Sales clerk",
    jacket: "#20263b",
    shirt: "#f7e6ee",
    trousers: "#20263b",
    shoes: "#3a1a1f",
    front: [shirtFront("#f7e6ee"), tie("#b0172f")],
    hat: "none",
  },
  mechanic: {
    id: "mechanic",
    label: "Mechanic",
    jacket: "#2d5d8a",
    shirt: "#2d5d8a",
    trousers: "#2d5d8a",
    shoes: "#2a2420",
    front: [
      {
        kind: "poly",
        color: "#f3f3ea",
        pts: [
          [0.3, 0.55],
          [0.7, 0.55],
          [0.7, 0.35],
          [0.3, 0.35],
        ],
      },
    ],
    hat: "cap",
    hatColor: "#c0392b",
  },
  courier: {
    id: "courier",
    label: "Courier",
    jacket: "#e9a23b",
    shirt: "#e9a23b",
    trousers: "#3b3b3b",
    shoes: "#e8e8e8",
    front: [
      {
        kind: "poly",
        color: "#5a3b28",
        pts: [
          [-0.8, 0.8],
          [-0.6, 0.9],
          [0.8, -0.7],
          [0.6, -0.8],
        ],
      },
    ],
    hat: "cap",
    hatColor: "#2c3e50",
  },
};

/** The open mega-chat's area id → outfit. An area not listed wears the butler's coat. */
export const AREA_OUTFIT: Record<string, string> = {
  main: "butler",
  tinkerclaw: "engineer",
  orbis: "site-lead",
  thebook: "author",
  family: "grower",
  business: "accountant",
  research: "scientist",
  "quote-studio": "clerk",
};

export function outfitFor(areaId: string | null | undefined): Outfit {
  const id = (areaId && AREA_OUTFIT[areaId]) || "butler";
  return OUTFITS[id] ?? OUTFITS.butler;
}
