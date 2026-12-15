// The look of the page, the part without a page: what the install set (plugin config `look`, handed over in
// window.__TINKER_CONFIG), what this browser chose over it, the Spanish texts, and the question
// that gets Yes/No buttons. look.ts puts it on the page; look-colors.ts holds the themes.
import { type AssistantGroup, readAssistants } from "./assistants.js";
import { LOOK_THEMES, type LookTheme } from "./look-colors.js";
import { isFractalSectionText } from "./sectioned-reply.js";

/** What a reader can choose in the menu. */
export type LookChoices = {
  theme: LookTheme;
  /** Larger text in the conversation and the box. */
  bigText: boolean;
  /** One reading column, the side bar behind "More", a greeting on an empty chat, no instruments. */
  simple: boolean;
  /** While a turn runs, only its newest step stays in view. */
  foldSteps: boolean;
  /** Yes/No buttons under an answer that ends by asking leave. */
  yesNo: boolean;
  /** A notice of the browser when a long answer is ready and the page is not on screen. */
  notify: boolean;
};

export type LookSetting = {
  defaults: LookChoices;
  lang: "en" | "es";
  greeting: string;
  /** Buttons under the greeting: each writes its topic in the box and sends nothing. */
  shortcuts: string[];
  /** The agent's mark, drawn by the name, on an empty chat, in labels and while it thinks. */
  emblem: "none" | "eclipse";
  /** A tab opens at its latest row, whatever row it was left on. */
  openAtLatest: boolean;
  /** What colors the MODELS panel: each maker's brand (as it ships) or the price tier (model-price-colors.ts). */
  modelColors: "brand" | "price";
  /** "My assistants" at the top of the Agents view; empty draws nothing. */
  assistants: AssistantGroup[];
};

/** The plugin's `look` setting, or null when the install switched it off. Its values are checked by the plugin's schema. */
export function readLookSetting(raw: unknown): LookSetting | null {
  const set = (raw ?? {}) as {
    enabled?: unknown;
    theme?: LookTheme;
    bigText?: boolean;
    layout?: string;
    foldSteps?: boolean;
    yesNo?: boolean;
    lang?: string;
    emblem?: string;
    openAtLatest?: boolean;
    modelColors?: string;
    assistants?: unknown;
    welcome?: { greeting?: string; shortcuts?: string[] };
  };
  if (set.enabled === false) {
    return null;
  }
  const lang = set.lang === "es" ? "es" : "en";
  return {
    defaults: {
      theme: set.theme && LOOK_THEMES.includes(set.theme) ? set.theme : "original",
      bigText: set.bigText === true,
      simple: set.layout === "simple",
      foldSteps: set.foldSteps === true,
      yesNo: set.yesNo === true,
      // Asking for the browser's leave needs a press, so no install can switch it on for its readers.
      notify: false,
    },
    lang,
    greeting: set.welcome?.greeting?.trim() || lookText(lang, "What are we doing today?"),
    shortcuts: (set.welcome?.shortcuts ?? []).map((s) => s.trim()).filter(Boolean),
    emblem: set.emblem === "eclipse" ? "eclipse" : "none",
    openAtLatest: set.openAtLatest === true,
    modelColors: set.modelColors === "price" ? "price" : "brand",
    assistants: readAssistants(set.assistants),
  };
}

/** The emoji an agent with the eclipse as its mark signs with: each is shown as the drawing. */
const ECLIPSE_SIGN = /^\s*(🔮|🌑)/u;

/** Splits a label that begins with a sign of the eclipse: the sign and the rest. Null for any other label. */
export function splitEclipseSign(label: string): [sign: string, rest: string] | null {
  const sign = ECLIPSE_SIGN.exec(label);
  return sign && [sign[1], label.slice(sign[0].length)];
}

/** This browser's own choices. Not the store of panels/ui-state.ts: that one is shared by every browser of the install. */
export const LOOK_STORAGE_KEY = "tinker.look";

/** Only what differs from the install's default is kept, so a default changed later reaches who never chose. */
export function readLookChoices(
  defaults: LookChoices,
  store: Pick<Storage, "getItem">,
): LookChoices {
  const out = { ...defaults };
  try {
    const kept = JSON.parse(store.getItem(LOOK_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    if (LOOK_THEMES.includes(kept.theme as LookTheme)) {
      out.theme = kept.theme as LookTheme;
    }
    for (const key of ["bigText", "simple", "foldSteps", "yesNo", "notify"] as const) {
      if (typeof kept[key] === "boolean") {
        out[key] = kept[key];
      }
    }
  } catch {
    // No storage, or a text that is not ours: the install's look.
  }
  return out;
}

export function saveLookChoices(
  choices: LookChoices,
  defaults: LookChoices,
  store: Pick<Storage, "setItem">,
): void {
  const keys = Object.keys(choices) as Array<keyof LookChoices>;
  const own = keys.filter((k) => choices[k] !== defaults[k]).map((k) => [k, choices[k]]);
  try {
    store.setItem(LOOK_STORAGE_KEY, JSON.stringify(Object.fromEntries(own)));
  } catch {
    // Private window or full storage: the choice lasts until the page closes.
  }
}

/** The page's own words in Spanish, by their English text. A text that is not here stays as it is. */
const SPANISH: Record<string, string> = {
  // The side bar.
  Overview: "Resumen",
  Channels: "Canales",
  Sessions: "Conversaciones",
  Usage: "Consumo",
  Cron: "Tareas programadas",
  Agents: "Agentes",
  Skills: "Habilidades",
  Nodes: "Dispositivos",
  Config: "Configuración",
  Debug: "Diagnóstico",
  Logs: "Registros",
  Recipes: "Recetas",
  "Token burner": "Gasto de tokens",
  Users: "Usuarios",
  More: "Más",
  // The top bar.
  "New session": "Conversación nueva",
  "Exec mode — Control Panel HUD": "Panel de control",
  "Fractal reflection": "Repaso automático tras cada respuesta",
  "Area tabs": "Pestañas por áreas",
  Voice: "Voz",
  Timeline: "Panel de abajo: línea de tiempo",
  "Side panel": "Panel de la derecha",
  Connected: "Conectado",
  Disconnected: "Sin conexión",
  "Connecting…": "Conectando…",
  // The gateway lamp's hover at the bottom-left corner (status-lights.ts, 2026-12-05).
  "Gateway: connected": "Gateway: conectado",
  "Gateway: connected since {time}": "Gateway: conectado desde las {time}",
  "Gateway: connecting…": "Gateway: conectando…",
  "Gateway: connecting, try {n}": "Gateway: conectando, intento {n}",
  "Gateway: reconnecting, try {n}": "Gateway: reconectando, intento {n}",
  "Gateway: no connection since {time}": "Gateway: sin conexión desde las {time}",
  "Trying again every 2 s.": "Vuelve a probar cada 2 s.",
  // The box. The button says "Send" in every state since 2026-12-04 (app.ts updateBtn).
  "Message...": "Escribe un mensaje…",
  Send: "Enviar",
  "Sends now.": "Se envía ahora.",
  "Sends now. Your message is delivered immediately — only its bubble waits below the reply that is still being written.":
    "Se envía ahora. El mensaje llega al momento; solo su burbuja espera debajo de la respuesta que se está escribiendo.",
  // What is running above the box.
  "turn running": "Trabajando…",
  Stop: "Parar",
  Clear: "Quitar",
  "stopping…": "parando…",
  // The menu and what it switches on.
  Settings: "Ajustes",
  "All settings…": "Todos los ajustes…",
  Original: "Original",
  Linen: "Lino",
  Sage: "Salvia",
  Mist: "Niebla",
  Night: "Noche",
  Ink: "Tinta",
  "Big text": "Letra grande",
  "Simple layout": "Vista sencilla",
  "See all steps": "Ver todos los pasos",
  "Yes/No buttons": "Botones de sí y no",
  "Notify me when it finishes": "Avisarme al terminar",
  // The ⚙ card's switches (settings-button.ts, 2026-12-05).
  on: "sí",
  off: "no",
  "The browser blocks notices for this page": "El navegador bloquea los avisos de esta página",
  "What are we doing today?": "¿Qué hacemos hoy?",
  "Let's work on": "Vamos con",
  "Yes, go ahead": "Sí, adelante",
  No: "No",
  to: "a",
  "The answer is ready": "La respuesta está lista",
  // The Agents view (assistants.ts).
  "My assistants": "Mis asistentes",
  // The projects.
  Projects: "Proyectos",
  "There are no projects yet.": "Todavía no hay proyectos.",
  "The projects could not be read.": "No se han podido leer los proyectos.",
  "My files": "Mis archivos",
  "All files, by project": "Todos los archivos, por proyecto",
  Instructions: "Instrucciones",
  "Project instructions": "Instrucciones del proyecto",
  "Fixed instructions in the project's sheet": "Instrucciones fijas en la ficha del proyecto",
  "Loading…": "Cargando…",
  "The instructions could not be read. Close this window and try again.":
    "No se han podido leer las instrucciones. Cierra esta ventana y vuelve a intentarlo.",
  Save: "Guardar",
  Close: "Cerrar",
  "Saving…": "Guardando…",
  "Saved.": "Guardado.",
  "There are no changes to save.": "No hay cambios que guardar.",
  "Not saved. Try again in a moment.": "No se ha guardado. Vuelve a intentarlo en un momento.",
  "Not saved: the text changed while you were editing. Copy yours, close this window and open it again.":
    "No se ha guardado: el texto ha cambiado mientras lo editabas. Copia el tuyo, cierra esta ventana y ábrela de nuevo.",
  "Not saved: the text is too long.": "No se ha guardado: el texto es demasiado largo.",
  "Not saved: headings inside the instructions start with ###, and every ``` block needs its end.":
    "No se ha guardado: los títulos dentro de las instrucciones empiezan por ###, y cada bloque ``` necesita su cierre.",
  "Close without saving?": "¿Cerrar sin guardar?",
  "Keep editing": "Seguir editando",
  "Close without saving": "Cerrar sin guardar",
  "This chat is getting long": "Esta conversación empieza a ser larga",
  "New chat of this project": "Conversación nueva de este proyecto",
  "Hide this notice": "Ocultar este aviso",
  // The legend of the MODELS panel colored by price (model-price-colors.ts, 2026-12-11).
  Cheap: "Barato",
  Mid: "Intermedio",
  Expensive: "Caro",
  "No price": "Sin precio",
};

export function lookText(lang: "en" | "es", english: string): string {
  return lang === "es" ? (SPANISH[english] ?? english) : english;
}

/** "Shall I send it?" and the like: one thing to allow. An either/or question has no yes or no, so it is left out. */
const ASKS_LEAVE = {
  en: /^(?:Shall I|Should I|Do you want me to|Would you like me to)\b(?!.*\bor\b)/i,
  es: /^¿(?:Lo|La|Los|Las|Le|Te l[oa]s?|Se l[oa]s?) (?:hago|doy|pongo|quito|preparo|cambio|creo|aplico|envío|junto|dejo|activo|guardo|borro)(?=[\s?])(?!.* o )/i,
};

/** The question an answer closes with, when it asks leave for one thing; "" for any other ending. */
export function leaveQuestion(answer: string, lang: "en" | "es"): string {
  const tail = answer
    .trim()
    .split("\n")
    .at(-1)!
    .replace(/^\s*(?:[-*•>]|\d+[.)])\s+/, "")
    .replace(/[*_`#]/g, "")
    .trim();
  const question = tail.match(lang === "es" ? /¿[^¿?]*\?$/ : /[^.!?]*\?$/)?.[0].trim() ?? "";
  return ASKS_LEAVE[lang].test(question) ? question : "";
}

/** The text of the answer a chat ends with, "" when its last word is a prompt. `promptText` is null for a row that is none. */
export function closingAnswer(
  rows: readonly unknown[],
  promptText: (row: unknown) => string | null,
): string {
  for (const raw of rows.toReversed()) {
    const row = raw as Record<string, unknown> & { role?: string };
    if (row.role === "user" && promptText(row) !== null) {
      return "";
    }
    // The model's thoughts, and the page's own rows about the turn: not the answer.
    const aside = ["_isReasoning", "_isPhaseTiming", "_isWarning", "_isError", "_isOverloadRetry"];
    if (row.role !== "assistant" || aside.some((flag) => row[flag])) {
      continue;
    }
    const blocks = Array.isArray(row.content) ? (row.content as Array<{ text?: unknown }>) : [];
    const text =
      typeof row.content === "string"
        ? row.content
        : String(blocks.findLast((b) => b.text)?.text ?? "");
    if (text.trim() && !isFractalSectionText(text)) {
      return text;
    }
  }
  return "";
}
