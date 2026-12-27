// The color themes of the look, as pure functions. The page's stylesheets hold about 1,100 literal colors besides
// the variables of :root, so a theme is two things: new values for the variables, and a rule that turns one literal color
// of the original dark wood page into its equivalent. look.ts applies both to the page.

export const LOOK_THEMES = ["original", "linen", "sage", "mist", "night", "ink", "violet"] as const;
export type LookTheme = (typeof LOOK_THEMES)[number];

export type LookPalette = {
  light: boolean;
  bg: string;
  surface: string;
  surface2: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  accent2: string;
  /** The reader's own messages. */
  user: string;
  userText: string;
};

const palette = (light: boolean, colors: string): LookPalette => {
  const [bg, surface, surface2, border, text, muted, accent, accent2, user, userText] =
    colors.split(" ");
  return { light, bg, surface, surface2, border, text, muted, accent, accent2, user, userText };
};

/** `original` has no palette: the page as it ships. */
export const LOOK_PALETTES: Record<Exclude<LookTheme, "original">, LookPalette> = {
  linen: palette(
    true,
    "#f7f3ec #fffdf9 #efe8dc #ddd3c3 #2f2a24 #6f665a #a5533a #8a432d #f0dccf #3d2a20",
  ),
  sage: palette(
    true,
    "#f1f5f0 #fcfefb #e3ebe1 #cbd8c8 #233029 #5a6b60 #3f7358 #315c46 #d3e5d8 #1d3327",
  ),
  mist: palette(
    true,
    "#f3f5f8 #ffffff #e6eaf0 #d0d7e0 #1f2933 #5b6775 #2f6690 #245273 #d6e5f1 #173247",
  ),
  night: palette(
    false,
    "#101819 #182224 #1f2b2d #2c3a3c #eef3f2 #9fb0ae #8fb9b4 #5f9691 #1e4e52 #ffffff",
  ),
  ink: palette(
    false,
    "#151517 #1e1e21 #28282c #3a3a40 #f0eeea #a8a5a0 #d0b078 #a98a54 #3a3429 #fbf3e4",
  ),
  // 2026-12-15: a purple for every reader, so the quiet layout never costs anyone the colour they like.
  violet: palette(
    false,
    "#17121f #211a2c #2b2238 #3d3150 #f1ecf8 #b1a6c4 #b392f0 #8e6bd1 #3e2d5c #ffffff",
  ),
};

/** The signal colors of :root are made for a dark page; on a light one they need to be darker. */
const LIGHT_SIGNALS = {
  "--green": "#3f7a2a",
  "--red": "#b3372f",
  "--yellow": "#8a6400",
  "--orange": "#a3560f",
  "--purple": "#6d4c97",
  "--blue": "#2c649f",
  "--teal": "#1f716f",
};

/** The variables a theme sets on :root. */
export function lookVariables(p: LookPalette): Record<string, string> {
  return {
    "--bg": p.bg,
    "--surface": p.surface,
    "--surface2": p.surface2,
    "--border": p.border,
    "--text": p.text,
    "--muted": p.muted,
    "--accent": p.accent,
    "--accent2": p.accent2,
    "--look-user": p.user,
    "--look-user-text": p.userText,
    "--look-on-accent": p.light ? "#ffffff" : p.bg,
    "color-scheme": p.light ? "light" : "dark",
    ...(p.light ? LIGHT_SIGNALS : {}),
  };
}

type Rgb = [number, number, number];
type Kind = "text" | "line" | "bg";

const rgbOf = (hex: string): Rgb => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

/** Hue in degrees, saturation and lightness from 0 to 1. */
function hslOf([red, green, blue]: Rgb): [number, number, number] {
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  if (!d) {
    return [0, 0, l];
  }
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, d / (1 - Math.abs(2 * l - 1)), l];
}

const hsla = (h: number, s: number, l: number, a: number) =>
  `hsla(${h.toFixed(0)},${(s * 100).toFixed(0)}%,${(l * 100).toFixed(0)}%,${a})`;
const withAlpha = (hex: string, a: number) => `rgba(${rgbOf(hex).join(",")},${a})`;

/** One literal color of the original page in this theme; null = leave it as it is. */
function equivalent(rgb: Rgb, a: number, kind: Kind, p: LookPalette): string | null {
  const [h, s, l] = hslOf(rgb);
  const chroma = (Math.max(...rgb) - Math.min(...rgb)) / 255;
  // Greys, and the browns of the wood: those carry no meaning and take the theme's own tone.
  const neutral = chroma < 0.13 || (h > 15 && h < 55 && chroma < 0.28);
  if (!p.light) {
    if (!neutral) {
      return null;
    }
    const [hue, sat] = hslOf(rgbOf(kind === "text" ? p.text : p.surface));
    return hsla(hue, Math.min(sat, 0.2), l, a);
  }
  if (kind === "text") {
    return neutral
      ? withAlpha(l > 0.68 ? p.text : p.muted, Math.max(a, 0.85))
      : hsla(h, Math.min(s, 0.75), h > 40 && h < 190 ? 0.26 : 0.36, Math.max(a, 0.9));
  }
  if (kind === "line") {
    return neutral ? withAlpha(p.border, Math.max(a, 0.6)) : hsla(h, Math.min(s, 0.5), 0.6, a);
  }
  if (neutral) {
    if (l > 0.6) {
      return a < 0.5 ? withAlpha(p.text, a) : null;
    }
    return withAlpha(l < 0.12 ? p.bg : l < 0.2 ? p.surface : p.surface2, a);
  }
  return a < 0.5 ? null : hsla(h, Math.min(s, 0.6), 0.87, a);
}

const COLOR = /#[0-9a-f]{3,8}\b|rgba?\([^()]*\)/gi;

function parseColor(text: string): { rgb: Rgb; a: number } | null {
  if (text.startsWith("#")) {
    const digits = text.slice(1);
    const hex = digits.length < 5 ? digits.replace(/./g, "$&$&") : digits;
    if (hex.length !== 6 && hex.length !== 8) {
      return null;
    }
    return {
      rgb: rgbOf(`#${hex}`),
      a: hex.length === 8 ? Number.parseInt(hex.slice(6), 16) / 255 : 1,
    };
  }
  const n = text.match(/[\d.]+%?/g);
  if (!n || n.length < 3) {
    return null;
  }
  const alpha = n[3] ?? "1";
  return {
    rgb: [Number(n[0]), Number(n[1]), Number(n[2])],
    a: alpha.endsWith("%") ? Number.parseFloat(alpha) / 100 : Number(alpha),
  };
}

/** Split at the semicolons that end a declaration, not at those inside quotes or url(...). */
function declarations(css: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      quote = ch === quote ? "" : quote;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (ch === ";" && !depth) {
      out.push(css.slice(start, i));
      start = i + 1;
    }
  }
  out.push(css.slice(start));
  return out;
}

function kindOf(property: string): Kind | null {
  if (/^(color|fill|stroke|caret-color|-webkit-text-fill-color)$/.test(property)) {
    return "text";
  }
  if (/^(border|outline)/.test(property)) {
    return "line";
  }
  return property.startsWith("background") ? "bg" : null;
}

/** The declarations of one rule (its cssText) in this theme. Text without a literal color comes back unchanged. */
export function recolorDeclarations(cssText: string, p: LookPalette): string {
  return declarations(cssText)
    .map((decl) => {
      const colon = decl.indexOf(":");
      const property = decl.slice(0, colon).trim().toLowerCase();
      if (colon < 0 || property.startsWith("--")) {
        return decl;
      }
      if (property === "text-shadow" && p.light) {
        return " text-shadow: none";
      }
      const kind = kindOf(property);
      if (!kind) {
        return decl;
      }
      let value = decl.slice(colon + 1);
      if (kind === "bg") {
        // The wood, moss and marble photographs belong to the original page.
        value = value.replace(/url\([^)]*\.(?:jpg|png)[^)]*\)/gi, "none");
      }
      value = value.replace(COLOR, (literal) => {
        const color = parseColor(literal);
        return (color && equivalent(color.rgb, color.a, kind, p)) ?? literal;
      });
      return decl.slice(0, colon + 1) + value;
    })
    .join(";");
}
