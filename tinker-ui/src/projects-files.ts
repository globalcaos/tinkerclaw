// "My files" (plugin config `projects.files`): one row at the top of the projects list that opens the agent's index of the
// files it made, in a new tab. projects.ts draws it with the list, so it is there after every redraw. Without the setting
// there is no row.

import { openInNewTab } from "./own-page.js";

export type FilesSetting = {
  /** The row's words; null for the page's own "My files". */
  label: string | null;
  /** An http(s) address, or one relative to this page's own. */
  url: string;
  /** The row's emoji; null for the open folder, which a color theme draws as its folder line icon. */
  icon: string | null;
};

const DEFAULT_ICON = "📂";
/** A stand-in origin to resolve against: what a relative address lands on is this one, any other is another site. */
const HERE = "http://page.invalid";

/** An address the row may open, or null: http(s), or relative to this page and staying on it. */
export function filesUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text, `${HERE}/tinker/`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (url.origin === HERE) {
    return text;
  }
  // Another site only when written out in full: "//host" or "/\host" would leave this page by a back door.
  return /^https?:\/\//i.test(text) ? url.href : null;
}

const word = (raw: unknown): string | null =>
  typeof raw === "string" && raw.trim() ? raw.trim() : null;

/** The `files` part of the projects setting, or null: no row. */
export function readFilesSetting(raw: unknown): FilesSetting | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const set = raw as { label?: unknown; url?: unknown; icon?: unknown };
  const url = filesUrl(set.url);
  return url ? { label: word(set.label), url, icon: word(set.icon) } : null;
}

/** The row, built as a project's row (projects.css) so it looks like one. `opened` runs after the index is opened. */
export function filesRow(
  setting: FilesSetting,
  text: (english: string) => string,
  opened: () => void,
): HTMLElement {
  const el = document.createElement("div");
  el.className = "project-row project-files";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "project-open";
  open.title = text("All files, by project");
  const icon = document.createElement("span");
  icon.className = "project-icon";
  if (!setting.icon) {
    icon.dataset.projectIcon = "folder";
  }
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = setting.icon ?? DEFAULT_ICON;
  const name = document.createElement("span");
  name.className = "project-name";
  name.textContent = setting.label ?? text("My files");
  open.append(icon, name);
  open.addEventListener("click", () => {
    openInNewTab(setting.url);
    opened();
  });
  el.append(open);
  return el;
}
