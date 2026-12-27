---
schema: "kit/1.0"
slug: "ensemble-forecast"
title: "Probabilistic weather for a place: meteoblue-style multimodel ensemble chart, day-by-day odds, the normal for those dates"
summary: "The user names a place (and maybe a date). Pull 82 ensemble members (31 GFS to 35 days, 51 ECMWF to 15 days) plus 4 high-resolution models from Open-Meteo, draw the meteoblue multimodel meteogram, and give per-day p10/p50/p90 temperature, rain probability, model agreement and the 1991-2020 normal for the same dates."
version: "1.0.1"
owner: "globalcaos"
license: "MIT"
category: "personal"
subdivision: "weather"
tags:
  [
    "weather",
    "forecast",
    "meteoblue",
    "ensemble",
    "pronóstico",
    "will it rain",
    "long-range",
    "probabilistic",
    "meteogram",
    "race weather",
    "trip weather",
  ]
created: "2026-10-14"
---

# Probabilistic forecast for a place

**What it is for:** answering "what will the weather do at X" with the spread, not one number: how sure
the models are, day by day, and how that compares with a normal year. Useful for races, trips, roof work,
anything planned on a date.
**Derived from:** a mountain-bike race that was moved for rain; the organisers attached a meteoblue
multimodel ensemble chart, and the user wanted the same view for any place. meteoblue's own API is paid, so
this rebuilds the same chart from free Open-Meteo data.
**What would change it:** a paid meteoblue key (then fetch their image instead), other variables (snow,
gusts, UV, sea state), or a place outside Open-Meteo's coverage.

## Needs

Python 3 with `numpy`, `matplotlib` and `pillow`. No API key. The script is `scripts/ensemble_meteogram.py`
in this recipe's folder.

## Steps

1. **Resolve the place.** A name goes straight in (Open-Meteo geocoding; `--lang` sets the label language,
   default `en`). If the name is ambiguous (two towns with one name), or the user means a spot rather than a
   town (a summit, a beach), pass `--lat/--lon --name`. Say which place was used in line 1 of the answer.
2. **Run the script** (about 20 s, no key):
   ```
   python3 -W ignore scripts/ensemble_meteogram.py "<place>" --days 16 --out ./meteo [--tz Europe/Madrid]
   ```
   `--tz` defaults to `auto` (the place's own time zone). `--days` goes up to 35. Past day 15 only GFS remains
   (the ECMWF ensemble stops), so say so when the user asks that far.
   Output: `<slug>-meteogram.png`, `<slug>-meteogram-chat.png` (1/3 size), `<slug>-summary.json`, and a
   per-day table on stdout.
3. **Always show the chart, even for a quick "what weather will we have" question.** A text-only answer was
   a miss in practice. **Look at the PNG** before showing it; show the small one inline and link the full one.
4. **Read the table for the user, focused on their date.** Per day: Tmax/Tmin p10/p50/p90, rain p50/p90 mm,
   P(≥1 mm), P(≥10 mm), the rain probability per model (GFS/ECMWF), the 1991-2020 normal
   (Tmax/Tmin/chance of a wet day) and an agreement label. How to say it:
   - **Agreement** = how far GFS and ECMWF are apart plus the width of the Tmax band. "high" means trust the
     median; "low" means the date is still open, look again in 2–3 days.
   - **Versus the normal** is the extra value: "40 % chance of rain, where a normal 25 October has 20 %".
   - Beyond ~10 days the median line flattens towards climatology; that is the models losing skill, not a
     calm forecast. Say it plainly.
     4b. **"Which day / what time is best" (a hike, a roof job): find the dry window**, not just the day. The
     daily table hides that a 99 % wet day can be dry until noon. Run, for the 1–3 days in question (ECMWF
     members, 3-hour blocks):
   ```
   curl -s 'https://ensemble-api.open-meteo.com/v1/ensemble?latitude=<lat>&longitude=<lon>&hourly=precipitation&models=ecmwf_ifs025&start_date=<d1>&end_date=<d2>&timezone=auto' | python3 -c "
   import json,sys,numpy as np;h=json.load(sys.stdin)['hourly'];t=h['time'];M=np.array([[v or 0 for v in h[k]] for k in h if k.startswith('precipitation')])
   for i in range(0,len(t),3):
     w=M[:,i:i+3].sum(1);print(t[i][5:16],'P(>0.5mm)=%2d%%'%(100*(w>0.5).mean()),'med %.1f p90 %.1f'%(np.median(w),np.percentile(w,90)))"
   ```
   Answer with the window ("Saturday 8–13 h, back before 14 h") and say whether the day after a soaking night
   leaves paths and streams loaded.
5. **Close with the meteoblue link** from the JSON (`meteoblue`) so the user can open their live version.
6. In a chat that renders HTML, a small table for the 3–5 days around the date. In plain-text chats, short
   lines and no image unless asked.

## Constraints

- Ensemble members, not deterministic runs, carry the probability. The 4 high-resolution models (ECMWF IFS,
  ICON, AROME, Météo-France) are drawn teal for detail in the first 2–4 days only.
- Never state a probability you did not read from the script output.
- Keep output in a scratch folder and delete it when done unless the user wants the PNG kept.

## Failures overcome

- `gfs025` stops at 10 days; `gfs_seamless` chains 0.25° and 0.5° GFS to 35 days. Use the seamless one.
- Asking for two ensemble models in one call suffixes every key with the model name; one call per model keeps
  the member keys plain (`temperature_2m_memberNN`).
- A day where most members have ended (ECMWF stops at 04:00 of day 15) gave a fake cold Tmax. Each day now
  counts only members with at least 20 valid hours.
- meteoblue link: the localised path `/ca/temps/previsio/multimodelensemble/<lat>N<lon>E` is a 404; the English
  `/en/weather/forecast/multimodelensemble/<lat>N<lon>E` is 200 (curl without a browser user agent; with one,
  meteoblue answered 403 to everything, October 2026).
- "Which day is best for the mountains?": both weekend days showed 91–99 % rain in the daily table, yet
  Saturday was dry until about 13 h. The window needed a 3-hour query; it is now step 4b.
- A quick question got the table and no chart, and the user noticed at once. Step 3 now says: always the chart.
