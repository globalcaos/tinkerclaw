// Line icons (look part `lineIcons`, 2026-12-22, from Zen's page, INVENTORY rows 39 and 40): projects, tabs, assistants
// and the ⚙ card show a line drawing in the theme's colour, never a colour emoji and never a folder. The drawings are
// built in (styles/look-part-e.css, one per name in LINE_ICON_NAMES). Which one an item gets:
//   1. the install's `look.icons`: a name (of a project, a tab or an assistant) → the name of a drawing;
//   2. the item's own icon: a project's icon name from its sheet, or the emoji of a tab;
//   3. a speech bubble.
// Nothing of this runs while the part is off: the slots ask it only then, and the tab strip and the projects list are
// drawn again from scratch when it flips (look-integrations.ts).
import { shownAreaName } from "./area-tabs.js";
import { lookSlots, type Dispose } from "./look-integrations.js";
import { lookPart, onLookParts } from "./look-parts.js";

/** The drawings there are; styles/look-part-e.css has one `[data-line-icon="<name>"]` rule for each. */
export const LINE_ICON_NAMES = [
  "book",
  "house",
  "course",
  "chart",
  "globe",
  "moon",
  "star",
  "lotus",
  "megaphone",
  "factory",
  "card",
  "screen",
  "bolt",
  "briefcase",
  "bulb",
  "people",
  "chat",
  "eclipse",
  "mail",
  "calendar",
  "pen",
  "heart",
  "eye",
  "wrench",
  "video",
  "film",
  "palette",
  "search",
  "yinyang",
  "mountain",
  "tree",
  "gift",
  "pendulum",
  "wheel",
  "sparkle",
  "person",
  "voice",
  "repeat",
  "tabs",
  "grid",
] as const;
export type LineIconName = (typeof LINE_ICON_NAMES)[number];

const isLineIcon = (name: string): name is LineIconName =>
  (LINE_ICON_NAMES as readonly string[]).includes(name);

/** What an item falls back to: a speech bubble. Never a folder (Zen, 2026-12-14). */
export const FALLBACK_ICON: LineIconName = "chat";

/** An emoji a tab or an area often carries, and the drawing it becomes. Variation selectors are ignored. */
const EMOJI: Record<string, LineIconName> = {
  "📖": "book",
  "📚": "book",
  "📕": "book",
  "📘": "book",
  "📝": "pen",
  "✏": "pen",
  "✍": "pen",
  "🏠": "house",
  "🏡": "house",
  "🎓": "course",
  "📊": "chart",
  "📈": "chart",
  "💶": "chart",
  "🌐": "globe",
  "🌍": "globe",
  "🌎": "globe",
  "🌙": "moon",
  "⭐": "star",
  "🌟": "star",
  "🪷": "lotus",
  "🧘": "lotus",
  "📣": "megaphone",
  "📢": "megaphone",
  "🏭": "factory",
  "💳": "card",
  "🖥": "screen",
  "💻": "screen",
  "⚡": "bolt",
  "💼": "briefcase",
  "💡": "bulb",
  "👥": "people",
  "🤝": "people",
  "💬": "chat",
  "🗨": "chat",
  "🔮": "eclipse",
  "🌑": "eclipse",
  "📧": "mail",
  "✉": "mail",
  "📬": "mail",
  "📅": "calendar",
  "🗓": "calendar",
  "⏰": "calendar",
  "❤": "heart",
  "💗": "heart",
  "👁": "eye",
  "🔧": "wrench",
  "🛠": "wrench",
  "🎞": "video",
  "📹": "video",
  "🎬": "film",
  "🎨": "palette",
  "🔍": "search",
  "🔎": "search",
  "☯": "yinyang",
  "🏔": "mountain",
  "⛰": "mountain",
  "🎄": "tree",
  "🌲": "tree",
  "🎁": "gift",
  "☸": "wheel",
  "✨": "sparkle",
  "👤": "person",
  "🔊": "voice",
  "🔁": "repeat",
  "🗂": "tabs",
};

/** The drawing an emoji stands for, or null. "📁" has none on purpose: a folder falls back like an unknown sign. */
export function iconOfEmoji(text: string): LineIconName | null {
  const sign = text.replace(/[\uFE0E\uFE0F\u200D]/g, "").trim();
  return EMOJI[sign] ?? EMOJI[[...sign][0] ?? ""] ?? null;
}

/** The install's `look.icons`, only entries whose drawing exists; names are matched as written, without spaces around. */
export function readIconMap(raw: unknown): Map<string, LineIconName> {
  const out = new Map<string, LineIconName>();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [name, icon] of Object.entries(raw as Record<string, unknown>)) {
      const drawing = typeof icon === "string" ? icon.trim().toLowerCase() : "";
      if (name.trim() && isLineIcon(drawing)) {
        out.set(name.trim(), drawing);
      }
    }
  }
  return out;
}

let installIcons: Map<string, LineIconName> | null = null;
/** Read once from the page's config (the plugin hands the whole `look` block to the page). */
function iconMap(): Map<string, LineIconName> {
  installIcons ??= readIconMap(
    (window as Window & { __TINKER_CONFIG?: { look?: { icons?: unknown } } }).__TINKER_CONFIG?.look
      ?.icons,
  );
  return installIcons;
}

/**
 * The drawing of one item. `own` is the item's own icon: a project's icon name, or a tab's emoji. The install's map wins,
 * then the item's own icon when a drawing has that name (or that emoji), then the bubble.
 */
export function lineIconFor(
  name: string,
  own: string | undefined,
  map: ReadonlyMap<string, LineIconName> = iconMap(),
): LineIconName {
  const set = map.get(name.trim());
  if (set) {
    return set;
  }
  const mine = (own ?? "").trim();
  if (isLineIcon(mine)) {
    return mine;
  }
  return iconOfEmoji(mine) ?? FALLBACK_ICON;
}

/** The icon as the page puts it in: an empty span the stylesheet paints with the drawing's mask. */
export function lineIconHtml(icon: LineIconName): string {
  return `<span class="look-line-icon" data-line-icon="${icon}" aria-hidden="true"></span>`;
}

/** The tab strip after the page drew it: each tab's glyph says which drawing it shows (styles/look-part-e.css). */
export function paintTabIcons(scroll: ParentNode): void {
  for (const glyph of scroll.querySelectorAll<HTMLElement>(".tab .tab-icon-glyph")) {
    const tab = glyph.closest(".tab");
    const title = tab?.querySelector(".tab-title")?.textContent ?? "";
    // 2026-12-23 (review of lane E, finding 3): the Main area's tab shows "Main" in the reader's language (area-tabs.ts
    // shownAreaName), and the install's map is keyed by the area's own name. Read from the tab as drawn: no attribute is
    // added, so the page stays as on develop. An area the reader named with that very word keeps its own map entry.
    const main = shownAreaName("Main");
    const name =
      tab?.classList.contains("area-tab") && title.trim() === main && !iconMap().has(main)
        ? "Main"
        : title;
    glyph.dataset.lineIcon = lineIconFor(
      name,
      glyph.dataset.projectIcon ?? glyph.textContent ?? "",
    );
  }
}

/**
 * The list of "My assistants" (assistants.ts) when the part flips while it is on screen: a drawing in front of each
 * name, or none. The list draws them itself when it is drawn with the part on.
 */
export function paintAssistantIcons(root: ParentNode, on: boolean): void {
  for (const button of root.querySelectorAll<HTMLElement>("#look-assistants > button")) {
    button.querySelector(":scope > .look-line-icon")?.remove();
    const name = [...button.childNodes].find((n) => n.nodeType === Node.TEXT_NODE)?.textContent;
    if (on && name?.trim()) {
      button.insertAdjacentHTML("afterbegin", lineIconHtml(lineIconFor(name, undefined)));
    }
  }
}

/** Registers the part on its slots. Called once at load; tests call it again after emptying the slots. */
export function registerLineIcons(): Dispose {
  const stops = [
    lookSlots.iconFor.register("lineIcons", ({ kind, name, icon }) =>
      kind === "card" ? undefined : lineIconHtml(lineIconFor(name, icon)),
    ),
    lookSlots.tabStrip.register("lineIcons", ({ scroll }) => paintTabIcons(scroll)),
    onLookParts((changed) => {
      if (changed.includes("lineIcons")) {
        paintAssistantIcons(document, lookPart("lineIcons"));
      }
    }),
  ];
  return () => stops.forEach((stop) => stop());
}

/** Tests only: forget the install's map read from the page. */
export function resetLineIconsForTest(): void {
  installIcons = null;
}

registerLineIcons();
