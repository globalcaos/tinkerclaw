#!/usr/bin/env python3
"""Probabilistic forecast for a place, meteoblue multimodel-ensemble style, from free Open-Meteo data.

Usage:
  ensemble_meteogram.py "Borredà"                 # geocode by name
  ensemble_meteogram.py --lat 42.136 --lon 1.994 --name Borredà
  ensemble_meteogram.py "Berga" --days 30 --out ./meteo   # past day 15 only GFS remains
  ensemble_meteogram.py "Denver" --tz America/Denver --lang en

Writes <out>/<slug>-meteogram.png (full), <slug>-meteogram-chat.png (1/3) and
<slug>-summary.json, and prints a per-day table: temperature spread (p10/p50/p90),
probability of rain >=1 mm and >=10 mm, model agreement, and the 1991-2020 normal.
"""
import argparse, datetime as dt, json, os, re, sys, unicodedata, urllib.parse, urllib.request

import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.dates as mdates

ENS = "https://ensemble-api.open-meteo.com/v1/ensemble"
FC = "https://api.open-meteo.com/v1/forecast"
GEO = "https://geocoding-api.open-meteo.com/v1/search"
ARCH = "https://archive-api.open-meteo.com/v1/archive"
VARS = ["temperature_2m", "precipitation", "cloud_cover", "wind_speed_10m"]
ENS_MODELS = {"gfs_seamless": ("GFS", "#e8731a"), "ecmwf_ifs025": ("ECMWF", "#b9c21a")}  # GFS to 35 d, ECMWF to 15 d
HIRES = "ecmwf_ifs,icon_seamless,arome_seamless,meteofrance_seamless"
TZ = "auto"  # set by --tz; "auto" = the place's own time zone (Open-Meteo)
LANG = "en"  # set by --lang; language of the geocoded place label


def get(url, params):
    q = urllib.parse.urlencode(params, safe=",")
    with urllib.request.urlopen(f"{url}?{q}", timeout=60) as r:
        d = json.load(r)
    if d.get("error"):
        sys.exit(f"Open-Meteo error: {d.get('reason')}")
    return d


def slugify(s):
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-") or "place"


def geocode(name):
    d = get(GEO, {"name": name, "count": 1, "language": LANG})
    if not d.get("results"):
        sys.exit(f"Place not found: {name}")
    r = d["results"][0]
    label = ", ".join(x for x in [r["name"], r.get("admin1"), r.get("country")] if x)
    return r["latitude"], r["longitude"], r.get("elevation"), label


def members(hourly, var):
    """All member series of one variable from a single-model response, as an array (members x hours)."""
    keys = [k for k in hourly if k == var or k.startswith(var + "_member")]
    return np.array([[np.nan if v is None else v for v in hourly[k]] for k in keys], dtype=float)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("place", nargs="?")
    ap.add_argument("--lat", type=float)
    ap.add_argument("--lon", type=float)
    ap.add_argument("--name")
    ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--out", default="meteo")
    ap.add_argument("--tz", default="auto", help='IANA zone, or "auto" for the place\'s own zone')
    ap.add_argument("--lang", default="en", help="geocoding label language (en, es, ca, de, ...)")
    a = ap.parse_args()
    global TZ, LANG
    TZ, LANG = a.tz, a.lang

    if a.lat is not None and a.lon is not None:
        lat, lon, elev, label = a.lat, a.lon, None, a.name or f"{a.lat:.3f}, {a.lon:.3f}"
    elif a.place:
        lat, lon, elev, label = geocode(a.place)
    else:
        sys.exit("Give a place name or --lat/--lon")
    days = max(1, min(a.days, 35))  # GFS ensemble reaches 35 days, ECMWF 15

    ens = {m: get(ENS, {"latitude": lat, "longitude": lon, "hourly": ",".join(VARS),
                        "models": m, "forecast_days": days + 1, "timezone": TZ}) for m in ENS_MODELS}
    hr = get(FC, {"latitude": lat, "longitude": lon, "hourly": ",".join(VARS),
                  "models": HIRES, "forecast_days": min(days + 1, 16), "timezone": TZ})
    first = ens["gfs_seamless"]
    elev = elev if elev is not None else first.get("elevation")
    t = np.array([dt.datetime.fromisoformat(x) for x in first["hourly"]["time"]])
    end = t[0] + dt.timedelta(days=days)
    keep = t < end
    t = t[keep]
    th = np.array([dt.datetime.fromisoformat(x) for x in hr["hourly"]["time"]])
    keep_h = th < end
    th = th[keep_h]

    data = {}
    n = len(first["hourly"]["time"])
    for m in ENS_MODELS:
        data[m] = {v: members(ens[m]["hourly"], v)[:, :n][:, keep] for v in VARS}
    # cut the plot where every model has stopped
    last = max(int(np.max(np.where(~np.isnan(data[m]["temperature_2m"]).any(0))[0])) for m in data)
    t = t[:last + 1]
    for m in data:
        data[m] = {v: data[m][v][:, :last + 1] for v in VARS}
    hires = {}
    for m in HIRES.split(","):
        s = {v: np.array([np.nan if x is None else x for x in hr["hourly"].get(f"{v}_{m}", [])], dtype=float)
             for v in VARS}
        if s["temperature_2m"].size and not np.all(np.isnan(s["temperature_2m"])):
            hires[m] = {v: s[v][keep_h] for v in VARS}
    allm = {v: np.vstack([data[m][v] for m in data]) for v in VARS}

    # ---------- figure ----------
    fig, ax = plt.subplots(4, 1, figsize=(15, 17), sharex=True,
                           gridspec_kw={"height_ratios": [3, 3, 2.4, 2.4], "hspace": 0.12})
    fig.suptitle(f"{label}\n{lat:.2f}°N, {lon:.2f}°E ({elev:.0f} m)  ·  "
                 f"{len(allm['temperature_2m'])} ensemble members + {len(hires)} high-resolution models",
                 x=0.06, y=0.995, ha="left", fontsize=15)
    day0 = dt.datetime.combine(t[0].date(), dt.time())
    for a_ in ax:
        for k in range(days + 1):
            d0 = day0 + dt.timedelta(days=k)
            a_.axvspan(d0 + dt.timedelta(hours=8), d0 + dt.timedelta(hours=20), color="#eef5c8", lw=0, zorder=0)
        a_.grid(alpha=.3)
        a_.axvline(dt.datetime.now(), color="k", ls="--", lw=1)

    def lines(a_, v, cum=False):
        for m, (lab, col) in ENS_MODELS.items():
            y = data[m][v]
            y = np.nancumsum(y, axis=1) if cum else y
            a_.plot(t, y.T, color=col, lw=.6, alpha=.45)
            a_.plot(t, np.nanmean(y, 0), color=col, lw=2.2, ls="--", label=f"Mean {lab} ({len(y)} members)")
        for m, s in hires.items():
            y = np.nancumsum(s[v]) if cum else s[v]
            a_.plot(th, y, color="#16838f", lw=1.1, alpha=.9)
        y = np.nancumsum(allm[v], axis=1) if cum else allm[v]
        a_.fill_between(t, np.nanpercentile(y, 10, 0), np.nanpercentile(y, 90, 0), color="grey", alpha=.15,
                        label="p10–p90 band")
        a_.plot(t, np.nanmedian(y, 0), color="k", lw=2.4, label="Median of all")

    lines(ax[0], "temperature_2m")
    ax[0].set_ylabel("Temperature (°C)")
    ax[0].plot([], [], color="#16838f", label="High resolution (" + ", ".join(hires) + ")")
    ax[0].legend(loc="upper right", fontsize=9, ncol=2)

    lines(ax[1], "precipitation", cum=True)
    ax[1].set_ylabel("Accumulated rain (mm)")
    ax2 = ax[1].twinx()
    p = allm["precipitation"]
    ax2.bar(t, np.nanpercentile(p, 90, 0), width=1 / 24, color="#9bbcf5", label="p90 mm/h")
    ax2.bar(t, np.nanmedian(p, 0), width=1 / 24, color="#1f5fe0", label="median mm/h")
    ax2.invert_yaxis()
    ax2.set_ylim(max(10, np.nanmax(np.nanpercentile(p, 90, 0)) * 2.2), 0)
    ax2.set_ylabel("Hourly rain (mm/h)", color="#1f5fe0")
    ax2.legend(loc="lower right", fontsize=9)

    c = allm["cloud_cover"]
    for m, (lab, col) in ENS_MODELS.items():
        ax[2].scatter(np.repeat(t[None, ::3], len(data[m]["cloud_cover"]), 0),
                      data[m]["cloud_cover"][:, ::3], s=4, color=col, alpha=.35)
    ax[2].plot(t, np.nanmedian(c, 0), color="k", lw=2.2)
    ax[2].set_ylim(0, 100)
    ax[2].set_ylabel("Cloud cover (%)")

    lines(ax[3], "wind_speed_10m")
    ax[3].set_ylabel("Wind (km/h)")
    ax[3].xaxis.set_major_locator(mdates.DayLocator(tz=None))
    ax[3].xaxis.set_minor_locator(mdates.HourLocator(byhour=[6, 12, 18]))
    ax[3].set_xlim(t[0], t[-1])
    ax[3].set_xticklabels([])
    dn = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    for k in range(days + 1):
        d0 = day0 + dt.timedelta(days=k)
        mid = d0 + dt.timedelta(hours=12)
        if t[0] <= mid <= t[-1]:
            ax[0].annotate(f"{dn[d0.weekday()]}\n{d0:%d/%m}", (mdates.date2num(mid), 1), xycoords=("data", "axes fraction"),
                           xytext=(0, 4), textcoords="offset points", ha="center", va="bottom", fontsize=10,
                           color="#c00000" if d0.weekday() >= 5 else "k")
            ax[3].annotate(f"{d0:%d}", (mdates.date2num(mid), 0), xycoords=("data", "axes fraction"),
                           xytext=(0, -4), textcoords="offset points", ha="center", va="top", fontsize=9,
                           color="#c00000" if d0.weekday() >= 5 else "k")
    fig.subplots_adjust(top=0.91, bottom=0.04)
    fig.text(0.99, 0.02, "Data: Open-Meteo (NOAA GEFS, ECMWF ENS, DWD ICON, Météo-France)", ha="right", fontsize=8)

    os.makedirs(a.out, exist_ok=True)
    slug = slugify(label.split(",")[0])
    png = os.path.join(a.out, f"{slug}-meteogram.png")
    fig.savefig(png, dpi=100, bbox_inches="tight")
    plt.close(fig)
    try:
        from PIL import Image
        im = Image.open(png)
        im.resize((im.width // 3, im.height // 3), Image.LANCZOS).save(png.replace(".png", "-chat.png"))
    except ImportError:
        pass

    # ---------- per-day table ----------
    dates = sorted({x.date() for x in t})
    clim = {}
    try:
        arch = get(ARCH, {"latitude": lat, "longitude": lon, "start_date": "1991-01-01", "end_date": "2020-12-31",
                          "daily": "temperature_2m_max,temperature_2m_min,precipitation_sum", "timezone": TZ})
        ad = arch["daily"]
        for i, s in enumerate(ad["time"]):
            md = s[5:]
            c_ = clim.setdefault(md, {"tx": [], "tn": [], "wet": []})
            if ad["temperature_2m_max"][i] is not None:
                c_["tx"].append(ad["temperature_2m_max"][i])
                c_["tn"].append(ad["temperature_2m_min"][i])
                c_["wet"].append((ad["precipitation_sum"][i] or 0) >= 1)
    except Exception as e:  # the forecast is still useful without the normal
        print(f"(climate normal unavailable: {e})", file=sys.stderr)

    rows = []
    for d in dates:
        idx = np.array([x.date() == d for x in t])
        if idx.sum() < 12:
            continue
        # only members that cover the whole day
        full = {m: (~np.isnan(data[m]["temperature_2m"][:, idx])).sum(1) >= 20 for m in data}
        if not any(f.any() for f in full.values()):
            continue
        T = np.vstack([data[m]["temperature_2m"][full[m]][:, idx] for m in data])
        P = np.vstack([data[m]["precipitation"][full[m]][:, idx] for m in data])
        tx, tn, ps = np.nanmax(T, 1), np.nanmin(T, 1), np.nansum(P, 1)
        wet = {m: float(np.mean(np.nansum(data[m]["precipitation"][full[m]][:, idx], 1) >= 1))
               for m in data if full[m].any()}
        c_ = clim.get(d.strftime("%m-%d"))
        rows.append({
            "date": d.isoformat(),
            "tmax_p10_p50_p90": [round(float(np.nanpercentile(tx, q)), 1) for q in (10, 50, 90)],
            "tmin_p10_p50_p90": [round(float(np.nanpercentile(tn, q)), 1) for q in (10, 50, 90)],
            "rain_mm_p50_p90": [round(float(np.nanpercentile(ps, q)), 1) for q in (50, 90)],
            "p_rain_1mm": round(float(np.mean(ps >= 1)), 2),
            "p_rain_10mm": round(float(np.mean(ps >= 10)), 2),
            "p_rain_by_model": {ENS_MODELS[m][0]: round(v, 2) for m, v in wet.items()},
            "members": int(len(T)),
            "normal_tmax": round(float(np.mean(c_["tx"])), 1) if c_ else None,
            "normal_tmin": round(float(np.mean(c_["tn"])), 1) if c_ else None,
            "normal_p_wet": round(float(np.mean(c_["wet"])), 2) if c_ else None,
        })

    summary = {"place": label, "lat": lat, "lon": lon, "elevation": elev, "run": dt.datetime.now().isoformat(timespec="minutes"),
               "members": {ENS_MODELS[m][0]: len(data[m]["temperature_2m"]) for m in data},
               "hires_models": list(hires), "png": png,
               "meteoblue": f"https://www.meteoblue.com/en/weather/forecast/multimodelensemble/{lat:.3f}N{lon:.3f}E",
               "days": rows}
    with open(os.path.join(a.out, f"{slug}-summary.json"), "w") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)

    print(f"{label}  {lat:.3f},{lon:.3f}  {elev:.0f} m  members={summary['members']}  hires={list(hires)}")
    print(f"{'day':<11}{'Tmax p10/50/90':>17}{'Tmin p10/50/90':>17}{'rain p50/p90':>15}{'P≥1mm':>7}{'P≥10mm':>8}"
          f"{'GFS/ECMWF':>11}{'normal Tx/Tn/P':>17}  agreement")
    for r in rows:
        g = r["p_rain_by_model"]
        gap = abs(g["GFS"] - g["ECMWF"]) if len(g) == 2 else 0
        spread = r["tmax_p10_p50_p90"][2] - r["tmax_p10_p50_p90"][0]
        agree = "high" if gap < .25 and spread < 4 else ("low" if gap >= .5 or spread >= 8 else "medium")
        n = (f"{r['normal_tmax']}/{r['normal_tmin']}/{int(r['normal_p_wet'] * 100)}%" if r["normal_tmax"] is not None else "-")
        print(f"{r['date']:<11}{'/'.join(map(str, r['tmax_p10_p50_p90'])):>17}{'/'.join(map(str, r['tmin_p10_p50_p90'])):>17}"
              f"{'/'.join(map(str, r['rain_mm_p50_p90'])):>15}{int(r['p_rain_1mm'] * 100):>6}%{int(r['p_rain_10mm'] * 100):>7}%"
              f"{int(g.get('GFS', 0) * 100):>6}/{(str(int(g['ECMWF'] * 100)) if 'ECMWF' in g else '-'):<4}{n:>17}  {agree}")
    print(f"PNG: {png}\nmeteoblue: {summary['meteoblue']}")


if __name__ == "__main__":
    main()
