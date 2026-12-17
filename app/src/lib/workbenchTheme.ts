export type WorkbenchColors = Readonly<Record<string, string | undefined>>;

// Color roles shared by the importer and the UI. Keys use the VS Code color theme schema.
export const workbenchColorKeys = {
  window: ["editor.background"],
  sidebar: ["sideBar.background"],
  raised: ["editorWidget.background", "quickInput.background"],
  "tab-strip": ["editorGroupHeader.tabsBackground"],
  "tab-active": ["tab.activeBackground"],
  "tab-inactive": ["tab.inactiveBackground"],
  "tab-active-border": ["tab.activeBorderTop"],
  "tab-divider": ["tab.divider", "tab.border"],
  "tab-fg": ["tab.inactiveForeground"],
  "tab-active-fg": ["tab.activeForeground"],
  "tab-strip-border": ["editorGroupHeader.tabsBorder"],
  text: ["foreground"],
  "text2": ["descriptionForeground"],
  icon: ["icon.foreground"],
  separator: ["editorGroup.border", "panel.border"],
  "sidebar-border": ["sideBar.border"],
  "widget-border": ["widget.border"],
  "panel-border": ["panel.border"],
  "menu-bg": ["menu.background"],
  "menu-fg": ["menu.foreground"],
  "menu-border": ["menu.border"],
  "menu-selection": ["menu.selectionBackground"],
  "button-bg": ["button.background"],
  "button-fg": ["button.foreground"],
  "input-bg": ["input.background"],
  "input-fg": ["input.foreground"],
  "input-border": ["input.border"],
  focus: ["focusBorder"],
  link: ["textLink.foreground"],
  "list-hover": ["list.hoverBackground"],
  "list-selection": ["list.inactiveSelectionBackground"],
  "terminal-bg": ["terminal.background"],
  "terminal-fg": ["terminal.foreground"],
  warning: ["editorWarning.foreground"],
  added: ["gitDecoration.addedResourceForeground"],
  removed: ["gitDecoration.deletedResourceForeground"],
  progress: ["progressBar.background"],
} as const;

export function themeHex(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return;
  const hex = (value.length < 6 ? "#" + [...value.slice(1)].map(char => char + char).join("") : value).toUpperCase();
  return hex.length === 9 && hex.endsWith("FF") ? hex.slice(0, 7) : hex;
}

const workbenchKeys = [...new Set(Object.values(workbenchColorKeys).flat())].sort();

export function pickWorkbenchColors(colors: WorkbenchColors): WorkbenchColors {
  const result: Record<string, string> = {};
  for (const key of workbenchKeys) {
    const color = themeHex(colors[key]);
    if (color) result[key] = color;
  }
  return result;
}

type WorkbenchVariable = `--theme-${keyof typeof workbenchColorKeys | "menu-backdrop" | "menu-selection-fg" | "menu-text2" | "button-wash"}`;
export type WorkbenchVariables = Partial<Record<WorkbenchVariable, string>>;
const roleEntries = Object.entries(workbenchColorKeys);
// Slot order is part of the generated workbenchColors.json format.
const slots: WorkbenchVariable[] = [
  ...roleEntries.map(([role]) => `--theme-${role}` as WorkbenchVariable),
  "--theme-menu-backdrop", "--theme-menu-selection-fg", "--theme-menu-text2", "--theme-button-wash",
];

export function workbenchVariables(colors: WorkbenchColors | undefined): WorkbenchVariables {
  const variables: WorkbenchVariables = {};
  if (!colors) return variables;
  for (const [role, keys] of roleEntries) {
    for (const key of keys) {
      const color = themeHex(colors[key]);
      if (!color) continue;
      variables[`--theme-${role}` as WorkbenchVariable] = color;
      break;
    }
  }
  return variables;
}

export function packWorkbench(variables: Readonly<Record<string, string>>): (string | null)[] {
  const packed = slots.map(key => variables[key] ?? null);
  while (packed.length && packed.at(-1) === null) packed.pop();
  return packed;
}

export function unpackWorkbench(packed: readonly (string | null)[]): WorkbenchVariables {
  const variables: WorkbenchVariables = {};
  const length = Math.min(packed.length, slots.length);
  for (let i = 0; i < length; i++) {
    const color = packed[i];
    if (color) variables[slots[i]] = color;
  }
  return variables;
}
