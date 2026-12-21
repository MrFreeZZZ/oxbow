import { groupResetKeys, prefKey, text, type Group, type Setting } from "./settingsRows.ts";

type Stored = (key: string) => boolean;

export function storedSetting(setting: Setting | undefined, stored: Stored): boolean {
  if (setting?.kind === "pref") return stored(prefKey(setting.key));
  return setting?.kind === "prefGroup" && groupResetKeys(setting).some(stored);
}

export function searchTerms(query: string) {
  return [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
}

const patterns = new WeakMap<string[], RegExp>();

/** Odd entries are matches. Never interpret a query as markup or a regular expression. */
export function highlightTerms(value: string, terms: string[], excerpt = false) {
  if (!terms.length || terms.join(" ").length > 1024) return [value];
  let pattern = patterns.get(terms);
  if (!pattern) {
    const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    pattern = new RegExp("(" + escaped.join("|") + ")", "iu");
    patterns.set(terms, pattern);
  }
  // A two-line script preview can match thousands of times. Limit the DOM, not the search.
  if (excerpt && value.length > 180) {
    const match = pattern.exec(value);
    let start = Math.max(0, (match?.index ?? 0) - 24);
    let end = start + Math.max(180, 24 + (match?.[0].length ?? 0));
    // Keep both halves of a UTF-16 pair at either edge.
    if ((value.codePointAt(start - 1) ?? 0) > 0xffff) start--;
    if ((value.codePointAt(end - 1) ?? 0) > 0xffff) end++;
    value = (start ? "…" : "") + value.slice(start, end) + (end < value.length ? "…" : "");
  }
  return value.split(pattern);
}

const aliases: Record<string, string> = {
  theme: "vs code color theme installed themes",
  "oxbow.theme.detectSystem": "code theme dark mode light mode system appearance color scheme",
  "oxbow.fetch.auto": "background fetch auto fetch",
  "oxbow.keyboard.shortcuts": "keybindings hotkeys",
  "oxbow.background.source": "wallpaper abstract horizon oxbow dunes contours aurora prism",
  "oxbow.background.sidebarTransparency": "sidebar glass blur translucency opacity wallpaper",
  "oxbow.background.tagEcho": "wallpaper repository tab tag color",
  "oxbow.notifications.style": "toast",
  "oxbow.notifications.position": "toast",
  "oxbow.diff.wrap": "word wrap",
  "oxbow.windows.showOpenInEditor": "general windows",
  "update-check": "check now",
};

// Keep familiar paths searchable after settings move to a new page or group.
const sectionAliases: Record<string, string> = {
  Updates: "General",
  "Fonts & Spacing": "Appearance Diff & Text",
  Diff: "Diff & Text",
  "Text Filters": "Diff & Text",
};
const groupAliases: Record<string, string> = {
  "History & Branch Graph": "Interface Branches & graph",
  Layout: "Diff display",
  "Creating a Branch": "Where a new branch starts",
  "Branch Defaults": "Branches",
  Recovery: "Undo history Local History",
};

/** Match all words in the same row, including its section, group and setting keys. */
export function filterGroup(section: string, group: Group, terms: string[], stored?: Stored): Group | null {
  const keys = group.setting?.keys ?? [];
  const heading = [
    section, sectionAliases[section], group.title, groupAliases[group.title ?? ""], group.resetLabel,
    ...keys, ...keys.map((key) => aliases[key]),
  ].join(" ").toLowerCase();
  const remaining = terms.filter((word) => !heading.includes(word));
  const groupStored = stored && storedSetting(group.setting, stored);
  const rows = group.rows.filter((row) => {
    if (stored) {
      // Lists and composite settings reset as a unit. Independent switches in a list do not.
      if (row.setting && !(row.setting.kind === "pref" && row.setting.resetWithGroup)) {
        if (!storedSetting(row.setting, stored)) return false;
      } else if (!(row.changed ? row.changed() : groupStored)) return false;
    }
    if (!remaining.length) return true;
    const alias = row.control?.type === "keys" ? aliases["oxbow.keyboard.shortcuts"] : aliases[row.id];
    const source = [text(row.label), text(row.sub), row.id, alias].join(" ").toLowerCase();
    return remaining.every((word) => source.includes(word));
  });
  if (!rows.length && (stored || !group.setting || remaining.length)) return null;
  return { ...group, rows, foot: undefined };
}
