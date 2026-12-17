import type { ThemeEntry } from "./themeCatalog.ts";
import type { ThemeSlot } from "./themePreview.svelte";
import { themeHex } from "./workbenchTheme.ts";
import { opaqueOver, resolveCodeTheme, sortedCodeThemes, type CodeTheme } from "./themes.ts";

export type PickerTheme = ThemeEntry;

export function themeSample(theme: PickerTheme) {
  const base = resolveCodeTheme(theme.id, theme.look).palette;
  const [bg, kw, fn, str] = theme.sample?.map(themeHex) ?? [];
  return { bg: opaqueOver(bg, base.bg), kw: kw ?? base.kw, fn: fn ?? base.fn, str: str ?? base.str };
}

// Keep screen commands (bisect, Edit Stack) out even when a button has focus.
// Only the window keymap may handle other keys. Leave native typing and button activation intact.
export function pickerKey(event: KeyboardEvent, details: boolean, inSearch: boolean) {
  event.stopPropagation();
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return null;
  const key = event.code === "Tab" ? "Tab" : event.key;
  const listKey = key === "ArrowUp" || key === "ArrowDown" || (inSearch && key === "Enter");
  if (key === "Escape" || key === "Tab" || (!details && listKey)) {
    event.preventDefault();
    return key;
  }
  return "window";
}

const sources = { builtin: "Built-in", openvsx: "Open VSX", vscode: "VS Code", vsix: "VSIX", file: "Local file" };
export function packageInfo(theme: PickerTheme) {
  const built = theme.source === "builtin";
  return {
    name: built ? theme.name : theme.packageName || theme.packageId,
    publisher: built ? "Oxbow" : theme.publisher || "",
    source: sources[theme.source],
  };
}

export function themeGroup(theme: PickerTheme) {
  return theme.highContrast ? "High Contrast" : theme.look === "dark" ? "Dark themes" : "Light themes";
}

const builtins = { generation: 0, installed: [] };

// ThemeStore's fast path returns palettes in legacy menu order. Use the same
// catalog ordering for both paths, then promote the OS group, never the preview.
export function pickerThemes(entries: readonly (CodeTheme | ThemeEntry)[], slot: ThemeSlot): readonly PickerTheme[] {
  const themes = entries.every(t => "revision" in t) ? entries : sortedCodeThemes(builtins);
  if (slot !== "oxbow.theme.dark") return themes;
  const dark = (t: ThemeEntry) => t.look === "dark" && !t.highContrast;
  return [...themes.filter(dark), ...themes.filter(t => !dark(t))];
}

export function filterThemes(themes: readonly PickerTheme[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return themes;
  return themes.filter(theme => {
    const { name, publisher, source } = packageInfo(theme);
    const text = [theme.name, name, theme.packageId, publisher, source, theme.version].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
}

// Headers and actions aren't options in the closed Theme field. Don't wrap or write at either end.
export function adjacentTheme(themes: readonly PickerTheme[], id: string, direction: -1 | 1) {
  const index = themes.findIndex(theme => theme.id === id);
  return index < 0 ? undefined : themes[index + direction];
}

export function themeFallback(slot: ThemeSlot, id: string) {
  return slot === "oxbow.theme.light" || (slot === "oxbow.theme.manual" && id.endsWith("/light")) ? "light" : "dark";
}
