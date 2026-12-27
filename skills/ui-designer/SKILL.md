---
name: ui-designer
description: "Visual design for anything people look at: logos, wordmarks and custom lettering, brand marks and their colourways, icons, mascots and brand characters, UI screens, pages and dashboards, mockups and posters. Use when asked to design or redesign a logo or wordmark, to make something look more techie, modern, premium or futuristic, to build a visual identity or style variations, to design a UI or page, fit an interactive presentation on one screen, or judge whether a design works. It starts from the brand's own manual and master files, explores several distinct directions, builds them as code (SVG or HTML), proves each one on a rendered proof sheet (sizes, backgrounds, one colour, blur) and delivers files with the reasons behind them. Not for charts (dataviz) or comparison tables (visual-tables)."
---

# UI Designer

**What this is for.** Getting from "make it look like X" to a design the owner can use, without
the two usual failures: a generic result that could belong to anyone, and a claim about how
something looks that nobody actually looked at.
**How it was made.** Web tutorials and three published skills, condensed on 2026-10-01 (sources
at the bottom), then used on a real logo redesign the same day.
**What changes it.** A design the owner rejects, a test that missed a defect he then saw, or a
better method found in the wild. Add it to Failures overcome with the date.

## The rule above taste

**Fixed banners and stacked questions:** test several long entries at phone and laptop sizes. Tap the last action and the first page control below it without forcing clicks. Refuse once, check the message is readable, retry, then reload. Use synthetic data for actions with side effects.

**Live presentation:** run `scripts/check-viewport.mjs` on the unmodified HTML at 1280×620 and 1280×720. Check the opening and busiest states. The whole diagram, labels and inspector must fit together without scrolling or clipping. Open the PNGs at actual size and read adjacent values.

**When compacting a view:** compare the old and new opening screens. Keep each primary action visible by name beside the values it changes. For a panel, add `--open 'Network parameters' --expect '#c-w'` with the actual button text and field. Edit a value and check its effect. A generic Settings button or a shortcut alone does not count.

**SVG artwork:** run `python3 -I scripts/proof_sheet.py art.svg -o proof.png` for each candidate and open the PNG. A render you have not seen cannot prove legibility.

## Process

Scale it to the job. A colour tweak skips 3 and 4; a new mark runs every step.

1. **Brief.** One paragraph: what it is, who sees it, where it lives (smallest and largest size,
   screen or print, light or dark), what must stay, what the ask changes. Pick three to five
   personality words and place the work on four axes: classic ↔ modern, human ↔ tech,
   minimal ↔ rich, serious ↔ playful.
2. **Context before pixels.** Find and read the brand manual and the master files, from where the
   owner's marketing team keeps them, not a stray copy. Lift exact values (hex, angles, stroke,
   clear space). Write down what the manual forbids and where it leaves freedom, such as
   sub-brand colours or a digital palette.
3. **References.** Look at the category and at the style asked for. For each reference write the
   one thing it teaches. Name the gap: the look nobody nearby owns.
4. **Diverge.** At least three directions that differ in construction, not just colour: one by the
   book, one bolder, one built on a new idea, and optionally one that plays with negative space
   or rhythm. Each gets one line tying it to the brief.
5. **Build as code.** A parametric generator (Python to SVG, or HTML and CSS). Measure the
   constants from the existing assets: cap height, stroke, angles, radii. Logos ship as outlined
   paths, never as live text.
6. **Prove.** For a presentation, test the actual panes and their contents, not just the page.
   Check the normal view and the most crowded selection. Move secondary detail behind a click,
   not the way to edit a primary value. For vector artwork, compare proof sheets at all sizes and backgrounds,
   in one colour, inverse and blur. Show the survivors side by side.
7. **Converge and refine.** Optical corrections, spacing by eye, a consistency audit (same stroke,
   same angles, same radii, same gaps). Details in the references.
8. **Deliver.** Files in the owner's documents folder, never inside agent config; every colourway
   the manual accepts; an inline preview; the reasons in three to six plain sentences; the
   choices that are still his, named.

## Quality bar

- One memorable idea. Everything around it stays quiet.
- Works in one colour, at the smallest real size, and still holds together after a blur.
- A system, not a collection: shared stroke, angle, radius and gap.
- Someone who has never seen it can read the words.
- Not a template default. The generic tells are listed in `references/ui-fundamentals.md`.

## Files

- `references/logo-lettering.md`: logos, wordmarks, custom letters, the tech and futuristic
  vocabulary, optical corrections with numbers, tests, deliverables. Read it for any mark.
- `references/ui-fundamentals.md`: screens and pages. Hierarchy, spacing, type, colour, motion,
  copy, and the tells of generated design. Read it for any interface.
- `references/characters.md`: mascots and brand characters. Baby proportions with numbers, the
  cartoon register (one outline, one cel shade), palettes as roles, sticker edge for dark
  backgrounds, one-ink and lockup proofs. Read it for any character.
- `scripts/proof_sheet.py`: `proof_sheet.py a.svg b.svg -o proof.png --bg "#FFFFFF,#000000"
--widths 96,160,320,720`. Needs Pillow and either CairoSVG or PyGObject with GdkPixbuf's SVG loader.
- `node scripts/check-viewport.mjs deck.html proof '#map' '#ins' '#map svg text' --hash 'tab=detail'`
  uses Playwright and Chromium (set `CHROMIUM_PATH` if needed). Trusted offline files only. Replace
  the selectors with actual panes, nodes and labels. Repeat `--hash` for more states. Verify the
  intended selection in each PNG: the hash alone does not prove the app used it. Geometry does not
  prove readability. If there are no deep links, drive the controls separately.
  For a different tab, use a shared selector first, then one `--on-hash` per required pane:
  `node scripts/check-viewport.mjs deck.html proof '#status' '#modes' --hash 'view=output' --on-hash '#fields' --on-hash '#scene'`.
  This checks the header on the opening screen and every requested state, and the panes only
  in the requested states. Use the URL the app retains, omitting defaults it strips. Each pane
  is checked for clipped or scrolling text inside it. Still read the first and last values and
  check neighbouring controls for overlap in the screenshots.
  For a safe, local panel only, `--open TEXT --expect SELECTOR` clicks the single visible button
  containing TEXT in each state. Choose a unique, initially hidden field. Inspect the opening PNG
  and the `-open.png` before editing the field separately. The check does not change its value.

## Failures overcome

- 2026-12-15: Handler tests passed while three fixed questions put the last Dismiss below a 320×568 screen and covered a separate Dismiss on the page. `node apps/zen-mail/guard_browser.mjs` exercises both controls without a live account.

- 2026-12-14: The output pane fit while an inner panel hid the final coordinate by 70 px.
  The check also expected tab-only panes on the opening screen. Require them with `--on-hash`
  and measure the shared header and nested text on the same run.

- 2026-12-14: All 12 parameter controls survived a redesign but the opening screen no longer
  named the editor. Geometry and shortcut checks passed. Check the visible label and click it
  to reveal a real field, then confirm that editing it updates the diagram.

- 2026-12-14: Layer clicks passed while two panes scrolled independently. Test the real viewport,
  not a tall capture. A missing CairoSVG import also blocked the icon sheet; the renderer now
  falls back to GdkPixbuf without changing Python's isolation settings.

- 2026-10-01: a sub-brand logo took its colours from an old copy of the brand manual on the
  laptop. The marketing team's current manual had a new digital palette that answered the
  question. Step 2 now says where to read it from.

## Sources

Ideas paraphrased, with thanks:
`frontend-design` (Anthropic, Apache-2.0); `claude-designer` on ClawHub (@cced3000, MIT-0);
`brand-identity-design` on ClawHub (@fize, Apache-2.0). Web sources are listed at the end of each
reference file.
