// Startup cache of the look-only settings (theme, appearance, branch palette, toast style, code fonts)
// so frame 0 renders with the user's saved choices while settings.json loads asynchronously.

import { defaultCodeTheme, type CodeTheme } from "./themes.ts";
import { pickWorkbenchColors, themeHex } from "./workbenchTheme.ts";

export type CachedTheme = { revision: string; theme: CodeTheme };
export const THEME_SLOTS = ["oxbow.theme.manual", "oxbow.theme.light", "oxbow.theme.dark"] as const;
const paletteKeys = ["bg", "fg", "kw", "str", "type", "fn", "num", "com", "add", "del"];
const layerKeys = ["foreground", "addLine", "delLine", "addBorder", "delBorder", "addWord", "delWord", "lineNumber"];

function validColors(value: unknown, keys: string[], required = false) {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && (!required || Object.keys(value).length === keys.length)
    && Object.entries(value).every(([key, color]) => keys.includes(key) && themeHex(color) === color);
}

function validTheme(value: unknown): value is CachedTheme {
  const item = value as CachedTheme | null;
  const theme = item?.theme;
  if (!theme || typeof item.revision !== "string" || !/^[\w-]{1,128}$/.test(item.revision)
      || typeof theme.name !== "string" || typeof theme.id !== "string"
      || !/^user\/[\w-]{1,128}\/[\w-]{1,128}\/(light|dark)$/.test(theme.id)
      || theme.look !== theme.id.split("/")[3] || !validColors(theme.palette, paletteKeys, true)
      || !validColors(theme.diffLayers, layerKeys) || !theme.workbench || typeof theme.workbench !== "object"
      || Array.isArray(theme.workbench)) return false;
  const known = pickWorkbenchColors(theme.workbench);
  return Object.entries(theme.workbench).every(([key, color]) => Object.hasOwn(known, key) && known[key] === color);
}

export const LOOK_CACHE_KEY = "oxbow.lookCache";

export const LOOK_KEYS = [
  "oxbow.notifications.style",
  "oxbow.theme.detectSystem",
  ...THEME_SLOTS,
  "oxbow.branchPalette",
  "oxbow.text.font",
  "oxbow.text.fontSize",
  "oxbow.text.lineHeight",
  "oxbow.text.tabWidth",
  "oxbow.console.font",
  "oxbow.console.fontSize",
  "oxbow.console.lineHeight",
] as const;

export type LookKey = (typeof LOOK_KEYS)[number];

/** Read cached look settings, dropping any missing, unknown, or invalid entries. */
export function readLookCache(
  valid: (key: LookKey, value: unknown) => boolean,
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
  themes?: CachedTheme[],
): Partial<Record<LookKey, unknown>> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(LOOK_CACHE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    // Older builds cache a pair and an explicit mode, which can still paint the first frame.
    const pair = record["oxbow.theme"];
    const mode = record["oxbow.appearance"];
    if (typeof pair === "string") {
      record["oxbow.theme.light"] ??= `${pair}/light`;
      record["oxbow.theme.dark"] ??= `${pair}/dark`;
    }
    if (mode === "light" || mode === "dark") {
      record["oxbow.theme.detectSystem"] ??= false;
      record["oxbow.theme.manual"] ??= `${typeof pair === "string" ? pair : ""}/${mode}`;
    }
    for (const key of THEME_SLOTS) {
      if (record[key] === "estuary/light") record[key] = defaultCodeTheme("light");
      else if (record[key] === "estuary/dark") record[key] = defaultCodeTheme("dark");
    }
    const out: Partial<Record<LookKey, unknown>> = {};
    for (const key of LOOK_KEYS) {
      if (Object.hasOwn(record, key) && valid(key, record[key])) {
        out[key] = record[key];
      }
    }
    if (themes && record.version === 1 && Array.isArray(record.themes) && record.themes.length <= THEME_SLOTS.length) {
      for (const item of record.themes) {
        if (validTheme(item) && THEME_SLOTS.some(key => out[key] === item.theme.id)) {
          const { id, name, look, palette, workbench, diffLayers } = item.theme;
          themes.push({ revision: item.revision, theme: { id, name, look, palette, workbench, diffLayers } });
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Persist the current look settings for instant application on the next window launch. */
export function writeLookCache(
  valueOf: (key: LookKey) => unknown,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
  themes: readonly CachedTheme[] = [],
): void {
  if (!storage) return;
  const out: Partial<Record<LookKey, unknown>> = {};
  for (const key of LOOK_KEYS) {
    const value = valueOf(key);
    if (value !== undefined) out[key] = value;
  }
  try {
    const selected = themes.filter(item => THEME_SLOTS.some(key => out[key] === item.theme.id));
    const snapshot = JSON.stringify(selected.length ? { ...out, version: 1, themes: selected } : out);
    if (storage.getItem(LOOK_CACHE_KEY) !== snapshot) storage.setItem(LOOK_CACHE_KEY, snapshot);
  } catch {
    // Ignore storage errors (private mode, quota); settings.json remains the source of truth.
  }
}
