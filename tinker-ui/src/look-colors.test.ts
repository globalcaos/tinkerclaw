import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LOOK_PALETTES,
  LOOK_THEMES,
  type LookPalette,
  lookVariables,
  recolorDeclarations,
} from "./look-colors.js";

const themes = Object.entries(LOOK_PALETTES);

/** The first color of a CSS text, over `under` where it is not opaque. */
function rgbIn(css: string, under: number[] = [255, 255, 255]): number[] {
  const hex = css.match(/#([0-9a-f]{6})\b/i)?.[1];
  if (hex) {
    return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  }
  const n = css.match(/[\d.]+/g)!.map(Number);
  let rgb = n.slice(0, 3);
  if (css.includes("hsla")) {
    const [h, s, l] = [n[0], n[1] / 100, n[2] / 100];
    const f = (k: number) => {
      const m = (k + h / 30) % 12;
      return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(m - 3, 9 - m, 1)));
    };
    rgb = [f(0), f(8), f(4)];
  }
  const a = n[3] ?? 1;
  return rgb.map((c, i) => c * a + under[i] * (1 - a));
}

function contrast(a: number[], b: number[]): number {
  const light = (rgb: number[]) => {
    const [r, g, bl] = rgb.map((c) => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [light(a), light(b)].toSorted((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

describe("the color themes of the look", () => {
  it("has one palette for every theme but the original", () => {
    expect(Object.keys(LOOK_PALETTES)).toEqual(LOOK_THEMES.filter((t) => t !== "original"));
  });

  it.each(themes)("%s: its own texts are readable on its own surfaces", (_name, p) => {
    const pairs: Array<[keyof LookPalette, keyof LookPalette]> = [
      ["text", "bg"],
      ["text", "surface"],
      ["text", "surface2"],
      ["muted", "bg"],
      ["userText", "user"],
    ];
    for (const [text, under] of pairs) {
      expect(
        contrast(rgbIn(p[text] as string), rgbIn(p[under] as string)),
        `${text} on ${under}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    const on = lookVariables(p)["--look-on-accent"];
    expect(contrast(rgbIn(on), rgbIn(p.accent)), "button text").toBeGreaterThanOrEqual(4.5);
  });

  it("a light theme leaves no text of the real stylesheet too pale to read", () => {
    const css = readFileSync(path.join(__dirname, "styles/base.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const texts = new Set<string>(
      css.match(/(?<=[\s;{])color:\s*(?:#[0-9a-f]{3,8}|rgba?\([^()]*\))/gi) ?? [],
    );
    expect(texts.size).toBeGreaterThan(100);
    for (const [name, p] of themes.filter(([, t]) => t.light)) {
      for (const decl of texts) {
        const out = recolorDeclarations(decl, p);
        const under = rgbIn(p.surface);
        expect(contrast(rgbIn(out, under), under), `${name}: ${decl} → ${out}`).toBeGreaterThan(3);
      }
    }
  });

  it("turns the wood, the photographs and the glow into the theme, and keeps a color that means something", () => {
    const linen = LOOK_PALETTES.linen;
    const night = LOOK_PALETTES.night;
    expect(
      recolorDeclarations('background: url("./wood-panel.jpg") repeat #332b1f', linen),
    ).not.toMatch(/jpg|332b1f/);
    expect(recolorDeclarations("text-shadow: 0 0 4px #000", linen)).toContain("none");
    expect(recolorDeclarations("text-shadow: 0 0 4px #000", night)).toContain("#000");
    expect(recolorDeclarations("color: #cd5c5c", night)).toBe("color: #cd5c5c");
  });

  it("leaves everything else of a rule alone", () => {
    const rule =
      '--x: #332b1f; width: 10px; background: url("data:image/svg+xml;utf8,<svg/>"); content: "a;b: #fff"';
    expect(recolorDeclarations(rule, LOOK_PALETTES.linen)).toBe(rule);
    expect(recolorDeclarations("color: var(--text)", LOOK_PALETTES.ink)).toBe("color: var(--text)");
  });
});
