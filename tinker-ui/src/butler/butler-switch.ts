// The on/off of the living butler, a switch of the ⚙ card (2026-12-22): no new header button, on by default, and
// off means neither drawing nor background job. The gateway keeps the state
// (/tinker/api/butler, `{ on }`), so the background job that writes his scripts reads the same answer and stops too.
// This file is all the page loads up front; the body, the director and the stage come by a dynamic import, after
// the chat is usable, and only when the switch is on.
// 2026-12-22 (owner's ask of 20:17): the ⚙ card gives the figure one group of its own, "Jarvis figure": the on/off and
// his looks (butler-looks.ts) with a small preview. The stage reads them every frame.
// 2026-12-22 21:51: the looks are kept on the gateway with the on/off (same /tinker/api/butler, `{ looks }`), so the
// phone and the computer show one figure; this browser keeps a copy only to paint before the gateway answers.
import type { SettingsSwitch } from "../settings-button.js";
import {
  DEFAULT_LOOKS,
  GENDERS,
  HAIR_COLORS,
  HAIRS,
  SKINS,
  loadLooks,
  ownLooks,
  readLooks,
  saveLooks,
  type ButlerLooks,
} from "./butler-looks.js";
import type { ButlerArea, ButlerPending, ButlerStage, ByTheWay } from "./butler-stage.js";

export const BUTLER_API = "/tinker/api/butler";

export type ButlerSwitch = {
  settingsSwitch: SettingsSwitch;
  /** Ask the gateway, then draw him if on. Call once, after the chat is usable. */
  start: () => void;
  /** the architect asked to be shown something (a ```show block of an answer). False when he is off or nothing matches. */
  show: (words: string) => boolean;
  /** Fill the ⚙ card's "Jarvis figure" group: on/off, looks, preview, today's look. */
  fillFigure: (group: HTMLElement, text: (english: string) => string) => void;
  looks: () => ButlerLooks;
  /** Change his looks here and on the gateway; false when the gateway did not keep them. */
  setLooks: (next: ButlerLooks) => Promise<boolean>;
};

const DETAIL_LABELS = ["Simple", "Plain", "Full"] as const;
const label = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
const storage = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

export function startButlerSwitch(deps: {
  fetch: typeof fetch;
  headers: () => Record<string, string>;
  area: () => ButlerArea;
  changed: () => void;
  pending?: () => readonly ButlerPending[];
  byTheWay?: () => Promise<ByTheWay>;
  openDecision?: (area: string, id: string) => void;
}): ButlerSwitch {
  let on = true; // the default until the gateway answers
  let started = false;
  let stage: ButlerStage | null = null;
  let loading = false;
  let touched = false; // the switch was used before the gateway answered
  let looks: ButlerLooks = loadLooks(storage());
  const edited = new Set<keyof ButlerLooks>(); // the fields he changed in this page
  let loaded: Promise<unknown> | null = null; // the gateway's first answer (start, or the first edit if sooner)
  let saving: Promise<unknown> = Promise.resolve(); // saves go one at a time
  let redrawFigure: (() => void) | null = null;
  const launch = () => {
    if (!on || !started || stage || loading) return;
    loading = true;
    void import("./butler-stage.js")
      .then((m) => {
        loading = false;
        if (on && !stage)
          stage = m.startButler({
            fetch: deps.fetch,
            headers: deps.headers,
            area: deps.area,
            pending: deps.pending,
            byTheWay: deps.byTheWay,
            openDecision: deps.openDecision,
            looks: () => looks,
          });
      })
      .catch((err) => {
        loading = false;
        console.error("[butler] could not load", err);
      });
  };
  const halt = () => {
    stage?.stop();
    stage = null;
  };
  const setOn = (next: boolean): Promise<boolean> => {
    touched = true;
    on = next;
    if (next) launch();
    else halt();
    deps.changed();
    redrawFigure?.();
    return deps
      .fetch(BUTLER_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...deps.headers() },
        body: JSON.stringify({ on: next }),
      })
      .then(read)
      .then(() => true)
      .catch((err) => {
        console.error("[butler] switch not kept", err);
        return false;
      });
  };
  const setLooks = (next: ButlerLooks): Promise<boolean> => {
    for (const k of Object.keys(next) as (keyof ButlerLooks)[]) {
      if (next[k] !== looks[k]) edited.add(k);
    }
    looks = next;
    saveLooks(looks, storage());
    redrawFigure?.();
    // After the gateway's first answer and after any earlier save; each send carries the newest look, so a late
    // reply can never put back an older one.
    const done = Promise.all([saving, readGateway()])
      .then(() =>
        deps.fetch(BUTLER_API, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...deps.headers() },
          body: JSON.stringify({ looks: ownLooks(looks) }),
        }),
      )
      .then(read)
      .then(() => true)
      .catch((err) => {
        console.error("[butler] looks not kept", err);
        return false;
      });
    saving = done;
    return done;
  };

  function fillFigure(group: HTMLElement, text: (english: string) => string) {
    group.id = "settings-figure";
    const head = document.createElement("div");
    head.className = "settings-group-head";
    head.textContent = `🤵 ${text("Jarvis figure")}`;
    // The on/off, drawn like the card's other switches.
    const row = document.createElement("button");
    row.type = "button";
    row.id = "settings-butler";
    row.className = "settings-switch";
    row.setAttribute("role", "menuitemcheckbox");
    const rowLabel = document.createElement("span");
    rowLabel.className = "settings-switch-label";
    rowLabel.textContent = text("Show him");
    const state = document.createElement("span");
    state.className = "settings-switch-state";
    state.setAttribute("aria-hidden", "true");
    const word = document.createElement("span");
    state.append(document.createElement("b"), word);
    row.append(rowLabel, state);
    row.addEventListener("click", () => {
      void setOn(!on).then((kept) => {
        if (kept) return;
        row.classList.add("settings-switch-error");
        setTimeout(() => row.classList.remove("settings-switch-error"), 5000);
      });
    });
    // His looks, folded until opened, with a small preview.
    const box = document.createElement("details");
    box.className = "figure-looks";
    const summary = document.createElement("summary");
    summary.textContent = text("Looks");
    const preview = document.createElement("canvas");
    preview.className = "figure-preview";
    preview.width = 84;
    preview.height = 112;
    preview.setAttribute("aria-label", text("Preview of the figure"));
    const controls = document.createElement("div");
    controls.className = "figure-controls";
    const choice = <K extends keyof ButlerLooks>(
      key: K,
      title: string,
      options: readonly { value: ButlerLooks[K]; label: string; swatch?: string }[],
    ) => {
      const line = document.createElement("div");
      line.className = "figure-row";
      line.setAttribute("role", "radiogroup");
      line.setAttribute("aria-label", text(title));
      const name = document.createElement("span");
      name.className = "figure-row-name";
      name.textContent = text(title);
      line.append(name);
      const buttons = options.map((o) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = o.swatch ? "figure-swatch" : "figure-opt";
        b.setAttribute("role", "radio");
        b.dataset.figure = `${String(key)}:${String(o.value)}`;
        if (o.swatch) {
          b.style.background = o.swatch;
          b.title = text(o.label);
          b.setAttribute("aria-label", text(o.label));
        } else b.textContent = text(o.label);
        b.addEventListener("click", () => void setLooks({ ...looks, [key]: o.value }));
        line.append(b);
        return { b, value: o.value };
      });
      controls.append(line);
      return () => {
        for (const { b, value } of buttons)
          b.setAttribute("aria-checked", String(looks[key] === value));
      };
    };
    const yesNo = [
      { value: true, label: "Yes" },
      { value: false, label: "No" },
    ];
    const draws = [
      choice(
        "gender",
        "Gender",
        GENDERS.map((g) => ({ value: g, label: label(g) })),
      ),
      choice(
        "hair",
        "Hair",
        HAIRS.map((h) => ({ value: h, label: label(h) })),
      ),
      choice(
        "hairColor",
        "Hair colour",
        HAIR_COLORS.map((c) => ({ value: c.id, label: c.label, swatch: c.color })),
      ),
      choice(
        "skin",
        "Skin",
        SKINS.map((c) => ({ value: c.id, label: c.label, swatch: c.color })),
      ),
      choice("beard", "Beard", yesNo),
      choice("glasses", "Glasses", yesNo),
      choice(
        "detail",
        "Detail",
        DETAIL_LABELS.map((l, i) => ({ value: i as ButlerLooks["detail"], label: l })),
      ),
    ];
    // Clothes: by area (as before) or one outfit always; the list comes with the drawing code.
    const clothes = document.createElement("label");
    clothes.className = "figure-row";
    const clothesName = document.createElement("span");
    clothesName.className = "figure-row-name";
    clothesName.textContent = text("Clothes");
    const select = document.createElement("select");
    select.className = "figure-select";
    const byArea = document.createElement("option");
    byArea.value = "area";
    byArea.textContent = text("Follow the area");
    select.append(byArea);
    select.addEventListener("change", () => void setLooks({ ...looks, clothes: select.value }));
    clothes.append(clothesName, select);
    controls.append(clothes);
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "figure-reset";
    reset.textContent = text("Today's look");
    reset.addEventListener("click", () => void setLooks({ ...DEFAULT_LOOKS }));
    controls.append(reset);
    const body = document.createElement("div");
    body.className = "figure-body";
    body.append(preview, controls);
    box.append(summary, body);
    group.append(head, row, box);

    let paint: ((l: ButlerLooks) => void) | null = null;
    const draw = () => {
      row.setAttribute("aria-checked", String(on));
      word.textContent = text(on ? "on" : "off");
      for (const d of draws) d();
      if (select.value !== looks.clothes) select.value = looks.clothes;
      paint?.(looks);
    };
    // The preview and the outfit list need the drawing code: loaded when the card opens (cached after).
    void Promise.all([import("./butler-body.js"), import("./butler-outfits.js")])
      .then(([art, outfits]) => {
        for (const o of Object.values(outfits.OUTFITS)) {
          const opt = document.createElement("option");
          opt.value = o.id;
          opt.textContent = text(o.label);
          select.append(opt);
        }
        const ctx = preview.getContext("2d");
        paint = (l) => {
          if (!ctx) return;
          const k = Math.min(2, window.devicePixelRatio || 1);
          preview.width = 84 * k;
          preview.height = 112 * k;
          preview.style.width = "84px";
          preview.style.height = "112px";
          ctx.setTransform(k, 0, 0, k, 0, 0);
          ctx.clearRect(0, 0, 84, 112);
          const outfitId =
            l.clothes !== "area" && Object.hasOwn(outfits.OUTFITS, l.clothes)
              ? l.clothes
              : "butler";
          const outfit = outfits.OUTFITS[outfitId];
          art.drawBody(ctx, { ...art.restPose(), yaw: 0.35 }, outfit, 42, 106, 1.25, true, l);
        };
        draw();
      })
      .catch((err) => console.error("[butler] preview not loaded", err));
    draw();
    redrawFigure = () => {
      if (group.isConnected) draw();
    };
  }

  const read = (r: Response) =>
    r.ok
      ? (r.json() as Promise<{ on?: boolean; looks?: unknown }>)
      : Promise.reject(new Error(`butler ${r.status}`));
  return {
    show: (words) => stage?.show(words) ?? false,
    settingsSwitch: {
      id: "settings-butler",
      icon: "🤵",
      label: "Jarvis figure",
      on: () => on,
      set: setOn,
    },
    fillFigure,
    looks: () => looks,
    setLooks,
    start() {
      if (started) return;
      started = true;
      // launch() waits for start; a read already made by an early edit has run its own launch too soon.
      void readGateway().then(launch);
    },
  };
  // The gateway's state, read once: by start(), or by an edit made before it, so that edit never sends this
  // browser's look over another device's before the gateway's own look is known.
  function readGateway(): Promise<unknown> {
    if (loaded) return loaded;
    loaded = deps
      .fetch(BUTLER_API, { headers: deps.headers() })
      .then(read)
      .then((d) => {
        if (!touched) on = d.on !== false;
        // A gateway from before 21:51 sends no looks: keep this browser's. Fields he changed before the answer
        // win; the rest come from the gateway (another device may have set them).
        if (d.looks !== undefined) {
          const mine = Object.fromEntries([...edited].map((k) => [k, looks[k]]));
          looks = { ...readLooks(d.looks), ...mine };
          saveLooks(looks, storage());
        }
      })
      .catch((err) => console.error("[butler] switch state not read; default on", err))
      .finally(() => {
        deps.changed();
        redrawFigure?.();
        launch();
      });
    return loaded;
  }
}
