---
schema: "kit/1.0"
slug: "infographic-poster"
title: "Infographic or poster for one person: counted facts, the reader in the lead role, one tall page as PDF and PNG, built and checked, not sent"
summary: "When the user asks for an infographic, a poster or a one-picture summary of a plan for somebody (a relative, the family, a partner), collect counted facts with their sources, pick one picture idea that gives the reader the lead role, write a small generator that makes a self-contained HTML page, print it in one call (PDF and PNG tiles), look at every tile, check the wording, show it, and wait for the user's word before anything is sent."
version: "1.0.1"
owner: "globalcaos"
license: "MIT"
category: "communication"
subdivision: "personal"
tags:
  [
    "infographic",
    "infografia",
    "poster",
    "one-pager",
    "visual summary",
    "one picture of the plan",
    "glimpse of the plan",
    "for the family",
    "beautiful and visual",
    "sea chart",
    "roadmap picture",
    "plan to success",
    "tall page for the phone",
  ]
created: "2026-11-29"
---

# Infographic or poster for one person

**What it is for:** one picture that lets a named person see a plan and trust it, on their phone, without a
meeting.
**Derived from:** a "sea chart" poster built for one relative. That first run took 43 tool calls and 22
minutes. The steps below are the same road with the detours removed.
**What would change it:** a second poster that needs a page type or a check this one lacks.

Files next to this recipe: `fetch-fonts.py` (step 5) and `poster-text.py` (step 9).

## Steps

1. **Read the ask for three things:** who will read it, what they must feel at the end, and what the user
   said about that person. What the user says about the reader is for choosing words. It never appears on
   the page.
2. **Collect counted facts.** Every number comes from a command run in this session or from a dated note.
   Keep a list "figure, source" and paste it at the end of the generator as a comment block. No money
   forecast unless the user gives one. A deed credited to the reader needs the reader's own words as its
   source, and that source goes in the block too.
3. **Pick one picture idea and give the reader the lead role.** In the first poster the plan was a sea chart,
   the reader's five milestones were five ports, and the reader's own proverb was the rule of the route. Use
   the reader's own terms where they exist. Write in the reader's language, and name that language in the
   first lines of the reply.
4. **Make a project folder** `<documents>/<YYYY-MM-DD>-<slug>/` with `src/` in it. Keep it out of any repo
   that is pushed to a public remote.
5. **Fonts, one call:** `python3 -I fetch-fonts.py '<Google Fonts css2 URL>' <folder>/src/fonts`. The
   generator puts them inside the HTML as data URLs, so the page prints with no network.
6. **Write `src/build.py`.** It writes one self-contained HTML file. Keep these four things:
   - `@page{size:1080px <TOTAL>px;margin:0}`: one tall page, 1080 px wide, made to scroll on a phone.
   - `-webkit-print-color-adjust:exact;print-color-adjust:exact`: without it the backgrounds do not print.
   - `font-variant-numeric:lining-nums`: with old-style figures a "1" reads as a capital "I".
   - One height constant per section, and `TOTAL` as their sum. A section whose text grows needs a new height.

   Draw with inline SVG. Put a small line at the foot that says when the figures were counted.

7. **Print, one call,** on a machine with Chrome:
   `google-chrome --headless=new --no-pdf-header-footer --print-to-pdf=<folder>/<Name>.pdf <folder>/src/<name>.html`,
   then cut PNG tiles of the page (for example `pdftoppm -r 96 -png` and crop into 1080×1500 slices). Check that
   the PDF has exactly one page (`pdfinfo` says `Pages: 1`). Put these lines in `src/render.sh` after the build,
   so a later text change is one command.
8. **Look at every tile.** Fix, print again, and look again at the sections that changed. After a text change
   look at the whole section, because the heights are fixed.
9. **Check the wording:** `python3 -I poster-text.py <html> > text.txt`, then read `text.txt` aloud or run your
   style checker on it. Short slogan lines are normal on a poster; vague claims and filler are not.
10. **Show it:** two tiles as pictures (usually the cover and the strongest section) and the PDF as a link.
    If the PDF viewer opens at "page fit", add `#zoom=page-width` to the link: a page eight times taller than
    wide is otherwise drawn as a thin strip.
11. **Do not send it.** A poster for another person waits for the user's word. In the reply, list what is the
    user's to decide: what the page shows of their own plans, what it assumes (a date, a meeting, who owns a
    project), and what was left out on purpose. When they say send, send the PDF as a document: a picture
    that long is compressed by chat apps until nobody can read it, and many apps refuse HTML.
12. **Clean up.** Delete the scratch tiles file by file. Note where the generator lives and that the poster
    was not sent.

## Done when

- The PDF has one page, and every tile was looked at after the last change.
- Every figure on the page is in the source block of the generator.
- The reply shows two pictures and a link, names the language, lists the user's decisions, and says
  "not sent".

## Failures overcome

- **Tools found by hand.** The first poster probed for Chrome, `pdftoppm` and PIL, wrote its own remote
  print script and cut the tiles with two image scripts. Step 7 is now one call in `render.sh`.
- **The print host went away.** The print machine left the network minutes after delivery. A print script
  tied to one host fails on the next text change; keep a second machine with Chrome as a fallback.
- **A "gone" check that read as an error.** `ls | grep -c <name>` returns exit 1 when the count is 0, so a
  clean result looked like a failed call. Check absence with `test ! -e <path>`.
- **The link opened as a strip.** A download check proves the file, not the picture. The viewer opened the
  tall poster at page fit, 156 px wide in a 3127 px window, and it was reported as a link that does not work.
  Step 10 now adds `#zoom=page-width`, and you look at the viewer once before the reply.
