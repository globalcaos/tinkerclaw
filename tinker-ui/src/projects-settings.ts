// The projects of the chat page, the part without a page: what the install set (plugin config `projects`, handed over in
// window.__TINKER_CONFIG), the icons, and what a chat opened from a project carries on its tab. projects.ts puts them on the
// page; the sheets are read and saved by the plugin (extensions/tinkerclaw-tinker/projects.ts).
import { sameSessionKey } from "./panels/tab-resync.js";
import { type FilesSetting, readFilesSetting } from "./projects-files.js";
import type { TitleKind } from "./tab-title-policy.js";

export type ProjectsSetting = {
  /** What stands in the box of a new chat; {name} is the project. */
  openPhrase: string;
  /** Messages after which the notice appears, 0 for never. */
  longChatMessages: number;
  /** The "My files" row at the top of the list (projects-files.ts); absent: no row. */
  files?: FilesSetting;
};

/** The plugin's `projects` setting, or null: without one there is no list. Its values are checked by the plugin's schema. */
export function readProjectsSetting(raw: unknown): ProjectsSetting | null {
  if (!raw) {
    return null;
  }
  const set = raw as Partial<ProjectsSetting> & { files?: unknown };
  const files = readFilesSetting(set.files);
  return {
    openPhrase: set.openPhrase ?? "Project {name}: ",
    longChatMessages: set.longChatMessages ?? 30,
    ...(files ? { files } : {}),
  };
}

/** The icons by name. The original look shows the emoji, as its tabs do; a color theme shows a line icon (projects.css). */
const ICONS: Record<string, string> = {
  book: "📖",
  house: "🏠",
  course: "🎓",
  chart: "📊",
  globe: "🌐",
  moon: "🌙",
  star: "⭐",
  lotus: "🪷",
  megaphone: "📣",
  factory: "🏭",
  card: "💳",
  screen: "🖥️",
  bolt: "⚡",
  briefcase: "💼",
  bulb: "💡",
  people: "👥",
  folder: "📁",
};
export const PROJECT_ICONS = Object.keys(ICONS);

export type Project = { name: string; icon: string };

export function toProject(raw: { name: string; icon?: string }): Project {
  const icon = raw.icon && Object.hasOwn(ICONS, raw.icon) ? raw.icon : "folder";
  return { name: raw.name, icon };
}

export const projectEmoji = (project: Project): string => ICONS[project.icon] ?? ICONS.folder;

/** The name of a project's chat: icon and words, like every other tab's, so it reads the same wherever a chat is listed. */
export const projectTitle = (project: Project): string =>
  `${projectEmoji(project)} ${project.name}`;

/** What a chat opened from a project keeps on its tab, so it is there after a reload. */
export type ProjectMark = Project & {
  /** The chat it was opened for: a tab that starts another chat is not the project's any more. */
  key: string;
  /** The reader closed the long-chat notice. */
  quiet?: boolean;
};

/** The fields of a tab (app.ts) that make it a project's chat. */
export type ProjectTab = {
  sessionKey: string | null;
  title: string;
  titleLocked?: boolean;
  titleKind?: TitleKind;
  project?: ProjectMark;
};

/** Names a new tab after its project, as a name typed by hand: the automatic title never touches it. */
export function markProjectTab(tab: ProjectTab, project: Project): void {
  tab.title = projectTitle(project);
  tab.titleLocked = true;
  tab.titleKind = "manual";
  tab.project = { ...project, key: tab.sessionKey ?? "" };
}

/** The project a tab's chat belongs to. One reopened from the chat list has no mark: its name, still untouched, tells. */
export function projectOfTab(
  tab: ProjectTab | undefined,
  projects: readonly Project[],
): ProjectMark | null {
  if (!tab?.sessionKey) {
    return null;
  }
  if (tab.project && sameSessionKey(tab.project.key, tab.sessionKey)) {
    return tab.project;
  }
  const named = projects.find((p) => projectTitle(p) === tab.title);
  return named ? { ...named, key: tab.sessionKey } : null;
}
