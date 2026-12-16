// Shared by the macOS menu bar and the Windows and Linux toolbar. Unavailable commands
// are greyed out. The Mac menu bar skips accelerators that would take typing from a field.

import type { MenuEntry } from "./Menu.svelte";
import type { ShortcutId } from "./shortcuts";

/** A command, separator, or submenu. Open Recent gets its entries from the app. */
type Entry = ShortcutId | "-" | "recent" | { title: string; items: Entry[] };

/** The menus and their commands. File, Edit and View are the system's, with these added. */
const MENUS: { title: string; items: Entry[] }[] = [
  { title: "File", items: ["newRepo", "clone", "open", "recent", "-", "openSubmodule", "reload", "-", "closeRepo"] },
  { title: "Edit", items: ["find", "findCode", "findNext", "findPrevious"] },
  {
    title: "View",
    items: [
      "palette", "repositories", "-",
      "sidebar", "details", "expand", "focusOnly", "-",
      "history", "changes", "stashes", "oplog", "localHistory", "-",
      { title: "Diagnostics", items: ["activity", "console"] },
      { title: "Diff", items: ["diffLayout", "wrap", "whitespace"] },
      "-", "zoomIn", "zoomOut", "zoomReset",
    ],
  },
  { title: "Go", items: ["back", "forward", "-", "quickOpen", "goToBranch", "goToTag", "goToStash", "browseFiles", "-", "nextChange", "previousChange", "-", "nextTab", "previousTab"] },
  {
    title: "Repository",
    items: [
      "commit", "-", "fetch", "pull",
      { title: "Pull Options", items: ["pullRebase", "pullMerge"] },
      "push", "publish",
      { title: "Remotes", items: ["publishGitHub", "publishGitLab"] },
      "-", "branch", "checkout", "stash", "-",
      { title: "Worktrees", items: ["openWorktree", "newWorktree"] },
      { title: "Changelists", items: ["newChangelist", "commitChangelist"] },
      { title: "Patches", items: ["savePatches", "applyPatches"] },
      { title: "History Editing", items: ["editStack", "splitCommit"] },
      "-", "resolve", "fixMistake", "-", "openInFileManager", "openInTerminal",
    ],
  },
  { title: "Window", items: ["nextRepoTab", "previousRepoTab"] },
];

/** Shorter titles than the Command Palette's, where the menu already says what they are. */
const TITLES: Partial<Record<ShortcutId, string>> = {
  newRepo: "New Repository…",
  repositories: "Show Oxbow Home",
  palette: "Command Palette…",
  find: "Find in History",
  console: "Console",
  checkout: "Switch Branch…",
  openInFileManager: "Open in Finder",
  zoomReset: "Actual Size",
  back: "Back",
  forward: "Forward",
  nextChange: "Next Change",
  previousChange: "Previous Change",
  nextTab: "Next Detail Tab",
  previousTab: "Previous Detail Tab",
};

/** The ones the window has now: the title it gives them, if any. */
export type Available = Map<string, string | undefined>;

export type MenuCommand = {
  id: string;
  title: string;
  enabled: boolean;
  accelerator: string | null;
  hidden?: boolean;
  items?: MenuCommand[];
};
export type MenuPart = { title: string; items: MenuCommand[] };

/** The menus as the menu bar shows them now, from each command's registry title and keys. A
 *  title the window gives a command now ("Hide Sidebar") wins over the menu's own, but for "Go
 *  Back to Changes", too long for a menu. */
export function menuBar(available: Available, titleOf: (id: ShortcutId) => string, keysOf: (id: ShortcutId) => string[]): MenuPart[] {
  const items = (entries: Entry[]): MenuCommand[] => entries.map((entry) => {
    if (typeof entry !== "string") {
      return { id: `submenu:${entry.title}`, title: entry.title, enabled: true, accelerator: null, items: items(entry.items) };
    }
    if (entry === "-" || entry === "recent") return { id: entry, title: "", enabled: true, accelerator: null };
    const own = available.get(entry);
    const defaultTitle = titleOf(entry);
    const said = own !== defaultTitle && entry !== "back" && entry !== "forward" ? own : undefined;
    const title = said ?? TITLES[entry] ?? defaultTitle;
    const enabled = available.has(entry);
    const hidden = ((entry === "resolve" || entry === "publish") && !enabled) || (entry === "push" && available.has("publish"));
    return { id: entry, title, enabled, accelerator: menuKey(keysOf(entry)), ...(hidden ? { hidden } : {}) };
  });
  return MENUS.map((menu) => ({ title: menu.title, items: items(menu.items) }));
}

/** The first of the keys a menu can show and take: held with ⌘ or ⌃, or a function key; a
 *  chord never. As a menu accelerator, "CmdOrCtrl+Shift+P". */
export function menuKey(combos: string[]): string | null {
  for (const combo of combos) {
    if (combo.includes(" ")) continue;
    const parts = combo.split("+");
    const key = parts[parts.length - 1];
    const held = parts.slice(0, -1);
    if (!held.includes("Mod") && !held.includes("Ctrl") && !/^F\d+$/.test(key)) continue;
    return [...held.map((m) => (m === "Mod" ? "CmdOrCtrl" : m)), key].join("+");
  }
  return null;
}

/** The toolbar uses the same tree, including the current titles and hidden slots. Its shortcut
 *  labels can also show chords and keys that can't be native menu accelerators. */
export function toolbarMenus(parts: MenuPart[], options: {
  run: (id: ShortcutId) => void;
  shortcut: (id: ShortcutId) => string;
  fileManager: string;
  recent: () => MenuEntry[];
  edit: MenuEntry[];
  window: MenuEntry[];
}): MenuEntry[] {
  const convert = (rows: MenuCommand[]): MenuEntry[] => rows.filter(row => !row.hidden).map(row => {
    if (row.id === "-") return { kind: "sep" };
    if (row.id === "recent") return { kind: "sub", label: "Open Recent", menu: options.recent };
    const children = row.items;
    if (children) return { kind: "sub", label: row.title, menu: () => convert(children) };
    const id = row.id as ShortcutId;
    return {
      kind: "item", label: id === "openInFileManager" ? options.fileManager : row.title,
      keys: options.shortcut(id), off: !row.enabled, run: () => options.run(id),
    };
  });
  return parts.map(({ title, items }) => {
    const first = title === "Edit" ? options.edit : title === "Window" ? options.window : [];
    return { kind: "sub", label: title, menu: () => [...first, ...convert(items)] };
  });
}
