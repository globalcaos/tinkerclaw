---
name: palette-gap
description: Find the N colours least confusable with an existing palette (farthest-point search in RGB or CIELAB). Use when a new UI element, card, chart accent, badge or brand accent needs a colour that cannot be mistaken for anything already on screen, or when the user asks for "colour options", "a colour that stands out", "a free colour", or "maximally different candidates" for a palette.
---

# Palette Gap — TinkerClaw

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, a self-improving OpenClaw fork that has been running 24/7 for months.

You need one more colour on the screen.

Every option you try looks like something already there: the warning, the link, last month's badge.

Picking by eye works until the fifth accent. Then it stops working.

This skill measures instead of guessing. It reads every colour your interface already uses, translucent tints over light and dark themes included, and finds the colours that sit farthest from all of them. You get a short list of candidates, shown beside the colours that carry a fixed meaning, and you choose. It never repaints anything for you.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, the fork where this and dozens of other skills live.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## How it works

The method: every colour that can appear on screen is a point in RGB space. Throw 1,000 random points,
measure each one's distance to its NEAREST existing colour, and keep the point with the biggest such
distance (the biggest gap). Add it to the palette and repeat; n rounds give n candidates, each also clear
of the previous picks.

```bash
S=<this skill's folder>/scripts/palette_gap.py
# A web UI: every colour in its styles and code; translucent tints blended over both themes
python3 -I $S --from path/to/ui/src --blend-over '#1a1510,#f6efe2' --n 10
# constrain to a family (hue degrees, HSL saturation/lightness 0..1), render swatches, or emit JSON
python3 -I $S --from <dir|files...> --hue 285-335 --sat 0.3-0.85 --light 0.38-0.72 --html out.html --json
```

- `--from` scans `.css .ts .js .html .svg .scss .md .json` (skips node_modules, dist, tests) for `#rgb`,
  `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`. `--add '#hex,…'` adds colours that live elsewhere.
- `--blend-over`: a 10%-opacity tint is really a mix with the background; each blend becomes a point.
- `--space lab` measures in CIELAB, closer to what eyes confuse; `rgb` (default) is the plain method.
- `--seed` makes runs repeatable; `--samples` is the random draw per round (default 1,000).

**Reading the output.** `gap` is the distance to the nearest existing colour (RGB units, 0–441). Unbounded
runs favour saturated cube corners, because UI palettes cluster in mid-tones. Before you show candidates to
a person, constrain `--sat` and `--light` to the theme (for readability only). Never add a `--hue` band the
user did not ask for, and name every constraint in the reply. Always show the candidates rendered on every
background the UI uses, next to the reserved colours (errors, alerts, any colour with a fixed meaning).
The user picks the colour; never apply a candidate unasked.

**Identity before palette.** When the same subject appears in more than one view (two reports, a summary
grid, a cheat sheet), that subject keeps one colour. A cohesive palette is per _view_, not a new rainbow per
page. Distinct views get distinct palettes; shared subjects keep the same hex. The glance test: if two pages
name the same thing, the colour matches. This skill finds free colours; it does not recolour a name that
already has one.

## Failures overcome

- **First run on a real UI:** a code comment `rgba(…, ...)` crashed the alpha parser; the number pattern is
  now digits-only. Regression test: `python3 -I tests/test_palette_gap.py`.
- **The user picked a plum magenta, then saw it was close to an existing pink.** RGB distance ranks far-apart
  picks, but a person compares a candidate against the few RESERVED colours (an alert pink, a voice purple,
  an error red), not against all 850 points. Always render candidates beside the reserved colours, and pass
  them with `--add` so they count even if the scan misses their file.
- **A hue band nobody asked for.** The user noticed the candidates were all pink, red or purple. A first run added
  `--hue 285-335` from an earlier preference, though the ask was a search over the whole space. Default: the
  whole hue wheel; a hue band only when the user asks for one.
- **Chart series are a different job.** An unbounded run for six chart families gave one neon set, and a
  palette validator failed it on a cream background (two too light, a pair at ΔE 13.4, four under 3:1
  contrast). For CHART SERIES that must tell each other apart, use a validated categorical palette instead;
  keep palette-gap for one new accent among existing UI colours.
