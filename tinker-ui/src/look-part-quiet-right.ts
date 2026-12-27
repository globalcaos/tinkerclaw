// Look part quietRight (2026-12-22, from Zen's page (Mia), INVENTORY row 23): a quiet right column. One font, one
// focus (the model in use), red only for what cannot be used, no glow; the doc links, AI analysis, the budget's scope
// toggle, the "Updated" time, the price legend and the badges are hidden. All of that is CSS
// (styles/look-part-c.css, under body.look-part-quiet-right).
//
// The one DOM change is the panel titles: in plain words, without emojis, in the reader's language. Each text node
// keeps its original, and switching the part off writes every original back. The static titles are retitled by the
// rightColumn mount; the titles the models panel draws again on each paint by the modelPanel paint slot. THALAMUS is
// not retitled: app.ts paintThalamusTurn writes it back on every paint, so its case is set in the stylesheet.
import { type Dispose, lookApp, lookSlots } from "./look-integrations.js";
import { onLookChange } from "./look-parts.js";

/** A title in capitals → plain words, in English; the page's own `text()` gives the reader's language. */
const TITLES: Record<string, string> = {
  PROJECTS: "Projects",
  MODELS: "Models",
  RECIPES: "Recipes",
  AMYGDALA: "Amygdala",
  USERS: "Users",
  "SMART MODELS": "Smartest models",
  "MORE MODELS": "More models",
  THINKING: "Effort",
  EFFORT: "Effort",
  MODEL: "Model",
  BIAS: "Bias",
  "CONTEXT WINDOW": "Chat memory",
  EEG: "Activity",
};

/** Where the right column writes a title. Only their own text nodes change, never a child element. */
const TITLE_SELECTOR =
  ".rpanel-header, .rpanel-header-btn, .model-group-label, .model-slider-caption";

const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;

/**
 * The plain English title for a title's text node, or null when it stays as it is. "" means the node held only an
 * emoji and is left as one space.
 */
export function plainTitle(raw: string): string | null {
  const bare = raw.replace(EMOJI, "").trim();
  const mapped = TITLES[bare.toUpperCase()];
  if (mapped) {
    return mapped;
  }
  if (bare !== raw.trim()) {
    return bare;
  }
  return null;
}

/** Retitles a part of the page and remembers every original, to put back on `restore`. */
export function createRetitler() {
  const originals = new Map<Text, string>();
  const say = (english: string) => lookApp()?.text(english) ?? english;
  return {
    apply(root: ParentNode): void {
      for (const node of originals.keys()) {
        if (!node.isConnected) {
          originals.delete(node);
        }
      }
      for (const el of root.querySelectorAll(TITLE_SELECTOR)) {
        for (const child of el.childNodes) {
          if (child.nodeType !== Node.TEXT_NODE) {
            continue;
          }
          const node = child as Text;
          const original = originals.get(node) ?? lookApp()?.sourceText?.(node) ?? node.data;
          const title = plainTitle(original);
          if (title === null) {
            continue;
          }
          originals.set(node, original);
          const next = title ? ` ${say(title)} ` : " ";
          if (node.data !== next) {
            node.data = next;
          }
        }
      }
    },
    restore(): void {
      for (const [node, original] of originals) {
        if (node.data !== original) {
          node.data = original;
        }
      }
      originals.clear();
    },
  };
}

export function registerQuietRight(): Dispose {
  const retitler = createRetitler();
  const unmount = lookSlots.rightColumn.register("quietRight", ({ host }) => {
    retitler.apply(host);
    const stop = onLookChange((prev, next) => {
      if (prev.lang !== next.lang) {
        retitler.apply(host);
      }
    });
    return () => {
      stop();
      retitler.restore();
    };
  });
  const unpaint = lookSlots.modelPanel.register("quietRight", ({ panel }) => retitler.apply(panel));
  return () => {
    unmount();
    unpaint();
    retitler.restore();
  };
}

registerQuietRight();
