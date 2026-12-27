// The look of the page, the part without a page: what the install set (plugin config `look`, handed over in
// window.__TINKER_CONFIG), what this browser chose over it, the Spanish texts, and the question
// that gets Yes/No buttons. look.ts puts it on the page; look-colors.ts holds the themes.
import { type AssistantGroup, readAssistants } from "./assistants.js";
import { LOOK_THEMES, type LookTheme } from "./look-colors.js";
import { type LookParts, partsDiff, readParts, sameParts } from "./look-parts.js";
import { isFractalSectionText } from "./sectioned-reply.js";
import { isUiLang, type UiLang, uiLangEnglish, uiLangWord } from "./ui-lang-packs.js";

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
  /**
   * How much the page shows, apart from its colour (2026-12-15). "full" is the page as it ships. "projects" puts the
   * projects in the left column, keeps the chat in the middle, leaves only the model choice and the effort on the right,
   * and tucks the rest behind "More". It changes what is drawn, never what is allowed.
   */
  detail: LookDetail;
  /** 2026-12-22 (from Zen's page): the parts of the look, each off unless chosen (look-parts.ts). */
  parts: LookParts;
  /** The agent's mark (LookSetting.emblem). Since 2026-12-22 a reader's choice; the install's value is its default. */
  emblem: LookEmblem;
  /** A tab opens at its latest row (LookSetting.openAtLatest). A reader's choice since 2026-12-22. */
  openAtLatest: boolean;
  /** What colours the MODELS panel (LookSetting.modelColors). A reader's choice since 2026-12-22. */
  modelColors: LookModelColors;
  /** The page's own words (LookSetting.lang). A reader's choice since 2026-12-22. */
  lang: LookLang;
};

export type LookEmblem = "none" | "eclipse";
export type LookModelColors = "brand" | "price";
/** The page's language (ui-lang-packs.ts); was "en" | "es" until 2026-12-24. */
export type LookLang = UiLang;

/**
 * A whole look the install offers by name (plugin config `look.presets`, 2026-12-22): "Whose look: Mine · Zen" in the
 * ⚙ card. `choices` is any part of LookChoices, laid over the reader's own (look-presets.ts).
 */
export type LookPreset = { id: string; label: string; choices: Record<string, unknown> };

export const LOOK_DETAILS = ["full", "projects"] as const;
export type LookDetail = (typeof LOOK_DETAILS)[number];

export type LookSetting = {
  defaults: LookChoices;
  lang: LookLang;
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
  /** Whole looks offered by name in the ⚙ card; none ships in the code. */
  presets: LookPreset[];
};

/** The plugin's `look` setting, or null when the install switched it off. Its values are checked by the plugin's schema. */
export function readLookSetting(raw: unknown): LookSetting | null {
  const set = (raw ?? {}) as {
    enabled?: unknown;
    theme?: LookTheme;
    bigText?: boolean;
    layout?: string;
    detail?: string;
    foldSteps?: boolean;
    yesNo?: boolean;
    lang?: string;
    emblem?: string;
    openAtLatest?: boolean;
    modelColors?: string;
    assistants?: unknown;
    parts?: unknown;
    presets?: unknown;
    welcome?: { greeting?: string; shortcuts?: string[] };
  };
  if (set.enabled === false) {
    return null;
  }
  const lang: LookLang = isUiLang(set.lang) ? set.lang : "en";
  const emblem = set.emblem === "eclipse" ? "eclipse" : "none";
  const openAtLatest = set.openAtLatest === true;
  const modelColors = set.modelColors === "price" ? "price" : "brand";
  return {
    defaults: {
      theme: set.theme && LOOK_THEMES.includes(set.theme) ? set.theme : "original",
      bigText: set.bigText === true,
      simple: set.layout === "simple",
      foldSteps: set.foldSteps === true,
      yesNo: set.yesNo === true,
      // Asking for the browser's leave needs a press, so no install can switch it on for its readers.
      notify: false,
      detail: set.detail === "projects" ? "projects" : "full",
      parts: readParts(set.parts),
      emblem,
      openAtLatest,
      modelColors,
      lang,
    },
    lang,
    greeting: set.welcome?.greeting?.trim() || lookText(lang, "What are we doing today?"),
    shortcuts: (set.welcome?.shortcuts ?? []).map((s) => s.trim()).filter(Boolean),
    emblem,
    openAtLatest,
    modelColors,
    assistants: readAssistants(set.assistants),
    presets: readPresets(set.presets),
  };
}

/**
 * A page-only install can keep the same preset array in tinker-ui/public/look-presets.json (git-ignored):
 * every page build copies it beside index.html. A copy put only in dist/ is gone after the next build, which
 * empties that folder; the "Whose look" row then disappears without an error (2026-12-24). A gateway list,
 * including an empty one, takes precedence. Loading the names never selects a look.
 */
export async function loadPagePresets(
  setting: LookSetting | null,
  configured: unknown,
  refreshMenu: () => void,
): Promise<void> {
  if (!setting || configured !== undefined) {
    return;
  }
  let presets: LookPreset[];
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}look-presets.json`, {
      mode: "same-origin",
      cache: "no-cache",
    });
    if (!response.ok) {
      return;
    }
    presets = readPresets(await response.json());
  } catch {
    // The file is optional. Offline or invalid, keep the page's own controls.
    return;
  }
  if (presets.length) {
    setting.presets = presets;
    refreshMenu();
  }
}

/** The install's named looks; one with no usable id or label is left out, and so is a second one with the same id. */
function readPresets(raw: unknown): LookPreset[] {
  const out: LookPreset[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const { id, label, choices } = (item ?? {}) as Record<string, unknown>;
    if (
      typeof id === "string" &&
      /^[a-z0-9_-]{1,40}$/i.test(id) &&
      id !== "mine" &&
      typeof label === "string" &&
      label.trim() &&
      !out.some((p) => p.id === id)
    ) {
      const kept =
        choices && typeof choices === "object" ? (choices as Record<string, unknown>) : {};
      out.push({ id, label: label.trim().slice(0, 40), choices: kept });
    }
  }
  return out;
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
/** Set once this browser has been signed in to a multi-user install: from then on the shared key is never read. */
export const LOOK_MULTI_MARK = "tinker.look.multi";

/**
 * Where a reader's choices live (2026-12-15). Each signed-in person has their own key, so two people on one browser never
 * see each other's look. A single-user install keeps the old key. With no person known on a browser that has been used
 * by several, nothing is read or kept: the page shows the install's look until it knows who is there.
 */
export function lookStorageKey(person: string | null, multi: boolean): string | null {
  const id = (person ?? "").replace(/[^a-z0-9_-]/gi, "");
  if (id) {
    return `${LOOK_STORAGE_KEY}@${id}`;
  }
  return multi ? null : LOOK_STORAGE_KEY;
}

/**
 * `base` with every usable value of `kept` laid over it. A value of the wrong kind is left out, so a stored text from an
 * older page, or a preset with a mistake, never breaks the look. `notify` is read only from the reader's own store: it
 * needs the browser's leave, which no preset can give.
 */
export function overlayChoices(
  base: LookChoices,
  kept: Record<string, unknown>,
  withNotify = true,
): LookChoices {
  const out = { ...base, parts: { ...base.parts } };
  if (LOOK_THEMES.includes(kept.theme as LookTheme)) {
    out.theme = kept.theme as LookTheme;
  }
  if (LOOK_DETAILS.includes(kept.detail as LookDetail)) {
    out.detail = kept.detail as LookDetail;
  }
  for (const key of ["bigText", "simple", "foldSteps", "yesNo", "openAtLatest"] as const) {
    if (typeof kept[key] === "boolean") {
      out[key] = kept[key];
    }
  }
  if (withNotify && typeof kept.notify === "boolean") {
    out.notify = kept.notify;
  }
  if (kept.emblem === "none" || kept.emblem === "eclipse") {
    out.emblem = kept.emblem;
  }
  if (kept.modelColors === "brand" || kept.modelColors === "price") {
    out.modelColors = kept.modelColors;
  }
  if (isUiLang(kept.lang)) {
    out.lang = kept.lang;
  }
  out.parts = readParts(kept.parts, base.parts);
  return out;
}

/** The same look, part by part. */
export function sameChoices(a: LookChoices, b: LookChoices): boolean {
  const keys = Object.keys(a) as Array<keyof LookChoices>;
  return keys.every((k) => (k === "parts" ? sameParts(a.parts, b.parts) : a[k] === b[k]));
}

/** Only what differs from `base`, as it is kept: the parts too, each on its own. */
export function choicesDiff(choices: LookChoices, base: LookChoices): Record<string, unknown> {
  const keys = Object.keys(choices) as Array<keyof LookChoices>;
  const own: Record<string, unknown> = Object.fromEntries(
    keys.filter((k) => k !== "parts" && choices[k] !== base[k]).map((k) => [k, choices[k]]),
  );
  const parts = partsDiff(choices.parts, base.parts);
  if (Object.keys(parts).length) {
    own.parts = parts;
  }
  return own;
}

/** Only what differs from the install's default is kept, so a default changed later reaches who never chose. */
export function readLookChoices(
  defaults: LookChoices,
  store: Pick<Storage, "getItem">,
  key: string | null = LOOK_STORAGE_KEY,
): LookChoices {
  if (key === null) {
    return overlayChoices(defaults, {});
  }
  try {
    return overlayChoices(
      defaults,
      JSON.parse(store.getItem(key) ?? "{}") as Record<string, unknown>,
    );
  } catch {
    // No storage, or a text that is not ours: the install's look.
    return overlayChoices(defaults, {});
  }
}

export function saveLookChoices(
  choices: LookChoices,
  defaults: LookChoices,
  store: Pick<Storage, "setItem">,
  key: string | null = LOOK_STORAGE_KEY,
): void {
  if (key === null) {
    return;
  }
  try {
    store.setItem(key, JSON.stringify(choicesDiff(choices, defaults)));
  } catch {
    // Private window or full storage: the choice lasts until the page closes.
  }
}

/** The page's own words in Spanish, by their English text. A text that is not here stays as it is. */
export const LOOK_SPANISH: Record<string, string> = {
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
  Violet: "Violeta",
  Colour: "Color",
  Detail: "Detalle",
  "Projects first": "Proyectos primero",
  Full: "Completo",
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
  // "Whose look" and the parts of the look in the ⚙ card (look-presets.ts, look-parts.ts; 2026-12-22).
  "Whose look": "De quién es la pantalla",
  Mine: "La mía",
  changed: "cambiada",
  "Top of the page": "Arriba",
  "Left column": "Columna izquierda",
  "Right column": "Columna derecha",
  "The box": "La caja de escribir",
  Look: "Aspecto",
  "Quiet tabs": "Pestañas tranquilas",
  "Tabs show no counts, no thinking and no to-review marks":
    "Las pestañas no muestran cuentas, ni «pensando», ni «por revisar»",
  "Hide the area bar": "Sin barra de áreas",
  "No row with Main, the mega-chat and the Gantt under the tabs":
    "Sin la fila de Principal, mega-chat y Gantt debajo de las pestañas",
  "New tab without a name": "Pestaña nueva sin nombre",
  "+ opens a new tab at once; a right click renames it":
    "«+» abre una pestaña nueva al momento; con clic derecho se le cambia el nombre",
  "Projects open as tabs": "Proyectos en pestañas",
  "A project opens in its own tab, or goes to the tab it already has":
    "Un proyecto se abre en su pestaña, o va a la que ya tiene",
  "Controls at top right": "Controles arriba a la derecha",
  "The Jev ring, the gateway light, the fortune and ⚙ move to the top right corner":
    "El anillo Jev, la luz del gateway, la galleta y ⚙ pasan a la esquina de arriba a la derecha",
  "Hide the timeline": "Sin línea de tiempo",
  "No timeline button, and the bottom panel stays closed":
    "Sin botón de línea de tiempo, y el panel de abajo siempre cerrado",
  // Lane A's own words: the name "+" gives a tab (look-part-new-tab-no-name.ts), the top bar's button (look-part-top-right.ts).
  "New tab": "Nueva",
  "Right panel": "Panel derecho",
  "Pages in the bar": "Páginas en la barra",
  "Recipes, Token spend and Secrets stay in the left bar, without More":
    "Recetas, Gasto de tokens y Secrets a la vista en la barra izquierda, sin «Más»",
  "Create and rename projects": "Crear y renombrar proyectos",
  "A New project row, Rename in a project's menu, and Make a project in a tab's menu":
    "Una fila «Nuevo proyecto», «Cambiar nombre» en el menú del proyecto y «Convertir en proyecto» en el de la pestaña",
  "Assistants as a pop-up": "Asistentes en ventanita",
  "My assistants opens in a small window at the top left and keeps the chat in view":
    "Mis asistentes se abre en una ventanita arriba a la izquierda y la conversación sigue a la vista",
  "Control panel in Settings": "Panel de control en Ajustes",
  "The control panel opens from this card, not from an arrow on the edge":
    "El panel de control se abre desde aquí, no con una flechita en el borde",
  "Quiet right column": "Columna derecha tranquila",
  "One font, plain titles, red only for what cannot be used":
    "Una sola letra, títulos sencillos, rojo solo para lo que no se puede usar",
  "Models as a table": "Modelos en tabla",
  "Status, price, quota and tokens of the last 7 days, the first five until More":
    "Estado, precio, cuota y tokens de los últimos 7 días; los cinco primeros hasta «Más»",
  "Model choice as a list": "Elegir modelo en lista",
  "Models by intelligence, the recommended one first, quick buttons above":
    "Modelos por inteligencia, el recomendado primero, botones rápidos arriba",
  "Activity timeline": "Actividad en línea",
  "What ran, left to right, with arrows to page back":
    "Lo que se ha hecho, de izquierda a derecha, con flechas para ir atrás",
  "PDF beside the chat": "PDF al lado de la conversación",
  "A PDF of the chat opens on the right; each tab keeps its own document":
    "Un PDF de la conversación se abre a la derecha; cada pestaña guarda el suyo",
  "Hide the ticket rail": "Sin asa de tickets",
  "No ticket handle on the right edge": "Sin el asa de tickets en el borde derecho",
  Paperclip: "Clip",
  "A paperclip after the microphone picks files to send":
    "Un clip después del micrófono para elegir archivos y mandarlos",
  "Greeting by the hour": "Saludo según la hora",
  "An empty chat says good morning, good afternoon or good evening":
    "Una conversación vacía dice buenos días, buenas tardes o buenas noches",
  "Line icons": "Iconos de línea",
  "Drawn icons in the theme colour for projects, tabs, assistants and this card":
    "Iconos dibujados en el color del tema para proyectos, pestañas, asistentes y estos ajustes",
  "Price colours": "Colores por precio",
  "Models coloured by price, the maker in grey": "Modelos coloreados por precio, la marca en gris",
  "Open chats at the latest answer": "Abrir en la última respuesta",
  "Every tab opens at its newest row, not where it was left":
    "Cada pestaña se abre en lo más nuevo, no donde se dejó",
  "Eclipse mark": "Marca del eclipse",
  "The agent's mark by its name, and a moon while it thinks":
    "La marca del agente junto a su nombre, y una luna mientras piensa",
  // Look parts of the left column (look-part-project-edit.ts, look-part-control-in-settings.ts; 2026-12-22).
  "New project": "Nuevo proyecto",
  "Name of the new project": "Nombre del proyecto nuevo",
  "Project “{name}” made.": "Proyecto «{name}» creado.",
  "“{name}” is a project already.": "«{name}» ya es un proyecto.",
  "That name cannot be used.": "Ese nombre no se puede usar.",
  "The project could not be made.": "No se ha podido crear el proyecto.",
  "Convert to project": "Convertir en proyecto",
  "Makes a project sheet with this tab's name":
    "Crea la ficha de un proyecto con el nombre de esta pestaña",
  Rename: "Cambiar nombre",
  "Changes only the title of the project's sheet": "Cambia solo el título de la ficha del proyecto",
  "Save or close the instructions first.": "Guarda o cierra antes las instrucciones.",
  "New name of the project": "Nombre nuevo del proyecto",
  "Now called “{name}”.": "Ahora se llama «{name}».",
  "Another project has that name.": "Otro proyecto ya tiene ese nombre.",
  "This project has no sheet whose title could change.":
    "Este proyecto no tiene ficha a la que cambiar el título.",
  "The name could not be changed.": "No se ha podido cambiar el nombre.",
  "This project is set in the install config; rename it there.":
    "Este proyecto está en la configuración de la instalación; cámbiale el nombre allí.",
  "Control panel": "Panel de control",
  "Tasks, today and activity": "Tareas, hoy y actividad",
  // Quiet right column (look-part-quiet-right.ts, 2026-12-22).
  Models: "Modelos",
  Amygdala: "Amígdala",
  "Smartest models": "Los más listos",
  "More models": "Más modelos",
  Effort: "Esfuerzo",
  Model: "Modelo",
  Bias: "Sesgo",
  "Chat memory": "Memoria de la conversación",
  Activity: "Actividad",
  // Models as a table (look-part-model-table.ts, 2026-12-22).
  "Limit reached": "Límite alcanzado",
  "Cannot be used": "No se puede usar",
  "No connected service runs it now": "Ningún servicio conectado lo sirve ahora",
  "Not connected": "Sin conexión",
  "Its sign-in or its service is down": "Su sesión o su servicio no funciona",
  "Quota spent": "Cuota agotada",
  "It comes back when its quota resets": "Vuelve cuando se renueve su cuota",
  "In use": "En uso",
  "Agents are using it now": "Ahora hay agentes usándolo",
  Available: "Disponible",
  "It can be used now": "Se puede usar ahora",
  "No known price": "Sin precio conocido",
  "List price": "Precio de lista",
  "{n}% free": "{n}% libre",
  "No quota reported": "Sin cuota conocida",
  "{n} tokens in the last 7 days": "{n} tokens en los últimos 7 días",
  "No use in the last 7 days": "Sin uso en los últimos 7 días",
  "Token counts not loaded yet": "Los tokens aún no han llegado",
  IQ: "CI",
  Price: "Precio",
  Quota: "Cuota",
  "7 days": "7 días",
  "Show {n} more": "Ver {n} más",
  "Show only the first {n}": "Ver solo los {n} primeros",
  // Model choice as a list (look-part-model-list.ts, 2026-12-22).
  Auto: "Automático",
  "Cannot be used now": "No se puede usar ahora",
  Recommended: "Recomendado",
  "Thalamus picks the model for each turn.": "Thalamus elige el modelo en cada turno.",
  "Most used, last 7 days": "Los más usados, últimos 7 días",
  "Quick picks": "Accesos rápidos",
  // Lane D (right column's panels): activity line, PDF viewer, Workers rail.
  Older: "Anteriores",
  Newer: "Siguientes",
  "Show the chart": "Ver gráfico original",
  "Hide the chart": "Ocultar gráfico",
  "No activity in this chat yet": "Aún no hay actividad en esta conversación",
  now: "ahora",
  Minimal: "Mínimo",
  Low: "Bajo",
  Medium: "Medio",
  High: "Alto",
  xHigh: "Muy alto",
  Max: "Máximo",
  "tokens measured; the cost is an estimate": "tokens medidos; el coste es una estimación",
  Document: "Documento",
  "Make it big": "Ampliar",
  Reader: "Lector",
  "Open in the Reader, to comment": "Abrir en el lector, para comentar",
  "Fold the document": "Plegar visor",
  "Show the document": "Abrir visor",
  "Open a PDF link in this chat and it shows here.":
    "Pulsa un enlace a un PDF de esta conversación y se abre aquí.",
  "Hide the Workers rail": "Ocultar los tickets",
  "Show the Workers rail": "Mostrar los tickets",
  "The workers of this area, without the handle on the edge":
    "Los tickets de esta área, sin el asa en el borde",
  // Lane E (2026-12-22, from Zen's page): the box, the greeting by the hour, the paperclip, the fortune's hint.
  "Tell {who} what you need in {area}…": "Dile a {who} qué necesitas en {area}…",
  "Tell the agent what you need in {area}…": "Dile al agente qué necesitas en {area}…",
  "Talk to this worker directly…": "Habla directamente con este trabajador…",
  Main: "Principal",
  "It's late. What shall we wrap up?": "Es tarde. ¿Qué dejamos cerrado?",
  "Good morning. Where shall we start?": "Buenos días. ¿Por dónde empezamos?",
  "Good afternoon. What shall we carry on with?": "Buenas tardes. ¿Con qué seguimos?",
  "Good evening. What shall we wrap up?": "Buenas noches. ¿Qué dejamos cerrado?",
  "Attach files (you can also drag them here)":
    "Adjuntar archivos (también puedes arrastrarlos aquí)",
  "Fortune cookie": "Galleta de la fortuna",
};

export function lookText(lang: LookLang, english: string): string {
  if (lang === "es") return LOOK_SPANISH[english] ?? uiLangWord(lang, english);
  return lang === "en" ? english : uiLangWord(lang, english);
}

let english: Map<string, string> | null = null;
/**
 * The English key of a label already put in Spanish, or the label itself (2026-12-22): a label drawn once in the page's
 * language finds its key again when the reader switches the language.
 */
export function lookEnglish(label: string): string {
  english ??= new Map(Object.entries(LOOK_SPANISH).map(([en, es]) => [es, en]));
  return english.get(label) ?? uiLangEnglish(label) ?? label;
}

/** "Shall I send it?" and the like: one thing to allow. An either/or question has no yes or no, so it is left out. */
const ASKS_LEAVE = {
  fr: /^(?:Voulez-vous que je|Souhaitez-vous que je|Dois-je)\s(?!.*\bou\b)/i,
  de: /^Soll ich\s(?!.*\boder\b)/i,
  "pt-BR": /^(?:(?:Você )?[Qq]uer que eu|Devo|Posso)\s(?!.*\bou\b)/i,
  "zh-CN": /^(?:要我|需要我|我可以)(?!.*(?:还是|或者)).+吗[？?]$/,
  en: /^(?:Shall I|Should I|Do you want me to|Would you like me to)\b(?!.*\bor\b)/i,
  es: /^¿(?:Lo|La|Los|Las|Le|Te l[oa]s?|Se l[oa]s?) (?:hago|doy|pongo|quito|preparo|cambio|creo|aplico|envío|junto|dejo|activo|guardo|borro)(?=[\s?])(?!.* o )/i,
};

/** The question an answer closes with, when it asks leave for one thing; "" for any other ending. */
export function leaveQuestion(answer: string, lang: LookLang): string {
  const tail = answer
    .trim()
    .split("\n")
    .at(-1)!
    .replace(/^\s*(?:[-*•>]|\d+[.)])\s+/, "")
    .replace(/[*_`#]/g, "")
    .trim();
  const question =
    tail
      .match(
        lang === "es" ? /¿[^¿?]*\?$/ : lang === "zh-CN" ? /[^。！？.!?]*[？?]$/ : /[^.!?]*\?$/,
      )?.[0]
      .trim() ?? "";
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
