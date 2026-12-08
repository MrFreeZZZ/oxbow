// Code palettes follow the window's appearance. See app/code-theme-sources.json for sources.

import type { MenuEntry } from "./Menu.svelte";
import defaultCodeThemeId from "../../code-theme-default.json" with { type: "json" };
import diffThemeOverrides from "./diffThemeOverrides.json" with { type: "json" };

/** Background, text, keyword, string, type, function, number, comment, added, removed. */
export interface Palette {
  bg: string;
  fg: string;
  kw: string;
  str: string;
  type: string;
  fn: string;
  num: string;
  com: string;
  add: string;
  del: string;
  /** Diff colors of their own, used as they are instead of tints of `add` and `del`. */
  diff?: DiffColors;
}

/** Changed lines and words, line numbers, the empty side of Side by Side, and the hidden
 *  lines bar. */
export interface DiffColors {
  addLine: string;
  addWord: string;
  delLine: string;
  delWord: string;
  ln: string;
  filler: string;
  hunk: string;
}

type Look = "light" | "dark";

export interface ThemePair {
  id: string;
  lightName: string;
  darkName: string;
  light: Palette;
  dark: Palette;
}

export const TEXT_CONTRAST = { min: 100, max: 200 };
export const DEFAULT_CODE_THEME_ID = defaultCodeThemeId;

const p = (bg: string, fg: string, kw: string, str: string, type: string, fn: string, num: string, com: string, add: string, del: string): Palette => ({
  bg, fg, kw, str, type, fn, num, com, add, del,
});

/** IDs still accepted in settings.json after their palettes were retired. */
export const RETIRED_THEME_IDS = ["oxbow", "catppuccin", "onedark", "dracula", "monokai", "onemonokai", "purple", "andromeda"] as const;

// See app/code-theme-sources.json for the pinned files, dependencies and role overrides.
// Use editor.background and editor.foreground (composite translucent text over the background).
// By default kw, str, type, fn, num and com read the last foreground for the exact upstream
// scopes keyword, string, entity.name.type, entity.name.function, constant.numeric and comment.
// Take add/del as a pair from gitDecoration added/deleted foregrounds, editorGutter added/deleted
// backgrounds or markup.inserted/deleted foregrounds, in that order. Oxbow tints their RGB here.
export const PAIRED_THEME_IDS = [
  DEFAULT_CODE_THEME_ID, "estuary", "github", "material", "ayu", "winter-is-coming", "nightowl",
  "tokyo", "atom-one", "noctis", "gruvbox",
] as const;

export const THEME_PAIRS: ThemePair[] = /* @__PURE__ */ (() => [
  {
    id: DEFAULT_CODE_THEME_ID,
    lightName: "Light 2026",
    light: p("#FFFFFF", "#202020", "#0550AE", "#0A3069", "#267F99", "#8250DF", "#098658", "#6E7781", "#587C0C", "#AD0707"),
    darkName: "Dark 2026",
    dark: p("#121314", "#BBBEBF", "#569CD6", "#A5D6FF", "#4EC9B0", "#D2A8FF", "#B5CEA8", "#8B949E", "#72C892", "#F28772"),
  },
  // Estuary: Light was picked by eye from screenshots of a diff tool we like; Dark is the
  // Oceanic Next palette by Dmitri Voronianski (MIT, credited in THIRD-PARTY-NOTICES.txt).
  // One color for functions, called or declared.
  {
    id: "estuary",
    lightName: "Estuary Light",
    light: {
      ...p("#FCFDFD", "#3A3A3A", "#894D89", "#579150", "#2B577E", "#2C5E5E", "#BB6D02", "#717171", "#4E9F45", "#C25450"),
      diff: { addLine: "#CDF2C9", addWord: "#A8E2A1", delLine: "#F2C9C9", delWord: "#E6A6A6", ln: "#A2A2A2", filler: "#F3F5F5", hunk: "#E7EFF7" },
    },
    darkName: "Estuary Dark",
    dark: {
      ...p("#343D46", "#D8DEE9", "#C594C5", "#99C794", "#EC5F67", "#6699CC", "#F99157", "#A7ADBA", "#5FB3B3", "#EC5F67"),
      diff: { addLine: "#406B71", addWord: "#4F777C", delLine: "#65464E", delWord: "#866E74", ln: "#868E98", filler: "#3B454F", hunk: "#4C5966" },
    },
  },
  {
    id: "github",
    lightName: "GitHub Light Default",
    light: p("#FFFFFF", "#1F2328", "#CF222E", "#0A3069", "#953800", "#6639BA", "#0550AE", "#59636E", "#1A7F37", "#D1242F"),
    darkName: "GitHub Dark Default",
    dark: p("#0D1117", "#F0F6FC", "#FF7B72", "#A5D6FF", "#FFA657", "#D2A8FF", "#79C0FF", "#9198A1", "#3FB950", "#F85149"),
  },
  // Material Theme 34.4.0 colors adapted for Oxbow (Apache-2.0, see THIRD-PARTY-NOTICES.txt).
  {
    id: "material",
    lightName: "Material Theme Lighter 34.4.0",
    light: p("#FAFAFA", "#90A4AE", "#39ADB5", "#91B859", "#E2931D", "#6182B8", "#F76D47", "#90A4AE", "#91B859", "#E53935"),
    darkName: "Material Theme 34.4.0",
    dark: p("#263238", "#EEFFFF", "#89DDFF", "#C3E88D", "#FFCB6B", "#82AAFF", "#F78C6C", "#546E7A", "#C3E88D", "#F07178"),
  },
  {
    id: "ayu",
    lightName: "Ayu Light",
    light: p("#FCFCFC", "#5C6166", "#FA8532", "#86B300", "#22A4E6", "#EBA400", "#A37ACC", "#ADAEB1", "#6CBF43", "#FF7383"),
    darkName: "Ayu Dark",
    dark: p("#10141C", "#BFBDB6", "#FF8F40", "#AAD94C", "#59C2FF", "#FFB454", "#D2A6FF", "#5A6673", "#70BF56", "#F26D78"),
  },
  {
    id: "winter-is-coming",
    lightName: "Winter is Coming (Light)",
    light: p("#FFFFFF", "#236EBF", "#0991B6", "#A44185", "#0444AC", "#B1108E", "#174781", "#357B42", "#22863A", "#B31D28"),
    darkName: "Winter is Coming (Dark Blue)",
    dark: p("#011627", "#A7DBF7", "#00BFF9", "#BCF0C0", "#D29FFC", "#87AFF4", "#8DEC95", "#999999", "#ADDB67", "#F97583"),
  },
  {
    id: "nightowl",
    lightName: "Light Owl",
    light: p("#FBFBFB", "#403F53", "#994CC3", "#C96765", "#111111", "#4876D6", "#AA0982", "#989FB1", "#49D0C5", "#F76E6E"),
    darkName: "Night Owl",
    dark: p("#011627", "#D6DEEB", "#C792EA", "#ECC48D", "#FFCB8B", "#82AAFF", "#F78C6C", "#637777", "#9CCC65", "#EF5350"),
  },
  {
    id: "tokyo",
    lightName: "Tokyo Night Light",
    light: p("#E6E7ED", "#343B59", "#65359D", "#385F0D", "#006C86", "#2959AA", "#965027", "#888B94", "#166775", "#914C54"),
    darkName: "Tokyo Night",
    dark: p("#1A1B26", "#A9B1D6", "#BB9AF7", "#9ECE6A", "#0DB9D7", "#7AA2F7", "#FF9E64", "#51597D", "#449DAB", "#914C54"),
  },
  {
    id: "atom-one",
    lightName: "Atom One Light",
    light: p("#FAFAFA", "#383A42", "#A626A4", "#50A14F", "#C18401", "#4078F2", "#986801", "#A0A1A7", "#50A14F", "#E45649"),
    darkName: "Atom One Dark",
    dark: p("#282C34", "#ABB2BF", "#C678DD", "#98C379", "#E5C07B", "#61AFEF", "#D19A66", "#5C6370", "#98C379", "#E06C75"),
  },
  {
    id: "noctis",
    lightName: "Noctis Lux",
    light: p("#FEF8EC", "#005661", "#FF5792", "#00B368", "#B3694D", "#0095A8", "#5842FF", "#8CA6A6", "#009456", "#FF4000"),
    darkName: "Noctis",
    dark: p("#052529", "#B2CACD", "#DF769B", "#49E9A6", "#D67E5C", "#16A3B6", "#7060EB", "#5B858B", "#16B673", "#E34E1C"),
  },
  {
    id: "gruvbox",
    lightName: "Gruvbox Light Medium",
    light: p("#FBF1C7", "#3C3836", "#9D0006", "#79740E", "#B57614", "#427B58", "#8F3F71", "#928374", "#98971A", "#CC241D"),
    darkName: "Gruvbox Dark Medium",
    dark: p("#282828", "#EBDBB2", "#FB4934", "#B8BB26", "#FABD2F", "#8EC07C", "#D3869B", "#928374", "#98971A", "#CC241D"),
  },
])();

const PAIRS_BY_ID = new Map(THEME_PAIRS.map((theme) => [theme.id, theme]));
const LOOKS = ["light", "dark"] as const;
export const compareThemeNames = new Intl.Collator("en").compare;
export const sortedCodeThemes = {
  light: [...THEME_PAIRS].sort((a, b) => compareThemeNames(a.lightName, b.lightName)),
  dark: [...THEME_PAIRS].sort((a, b) => compareThemeNames(a.darkName, b.darkName)),
};

export function themeById(id: string): ThemePair {
  return PAIRS_BY_ID.get(id) ?? PAIRS_BY_ID.get(DEFAULT_CODE_THEME_ID)!;
}

export function codeThemeEntries(current: ThemePair, look: Look, select: (id: string, look: Look) => void): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const mode of LOOKS) {
    const light = mode === "light";
    entries.push({ kind: "header", label: light ? "Light themes" : "Dark themes" });
    for (const theme of sortedCodeThemes[mode]) {
      entries.push({
        kind: "item",
        label: light ? theme.lightName : theme.darkName,
        checked: look === mode && current.id === theme.id,
        run: () => select(theme.id, mode),
      });
    }
  }
  return entries;
}

export function paletteOf(theme: ThemePair, look: Look): Palette {
  return theme[look];
}

function mixChannel(base: number, tint: number, shift: number, alpha: number): number {
  const from = (base >> shift) & 255;
  const to = (tint >> shift) & 255;
  return Math.round(from * (1 - alpha) + to * alpha);
}

/** Blend opaque `tint` over opaque `base` in sRGB to avoid double-composited semi-transparent layers. */
export function blendHex(base: string, tint: string, alpha: number): string {
  const t = Math.min(1, Math.max(0, alpha));
  const from = parseInt(base.slice(1), 16);
  const to = parseInt(tint.slice(1), 16);
  const red = mixChannel(from, to, 16, t);
  const green = mixChannel(from, to, 8, t);
  const blue = mixChannel(from, to, 0, t);
  const color = (red << 16) | (green << 8) | blue;
  return `#${color.toString(16).padStart(6, "0")}`;
}

type PaletteVariables = Readonly<Record<string, string>>;
const paletteVariables = {
  light: new WeakMap<ThemePair, PaletteVariables>(),
  dark: new WeakMap<ThemePair, PaletteVariables>(),
};
const diffSources: Readonly<Record<string, Partial<Pick<DiffColors, "addLine" | "delLine" | "addWord" | "delWord">> & { lineNumber?: string }>> = diffThemeOverrides;

function vscodeDiffLayer(value: string): string {
  if (value.length !== 9) return value;
  const [red, green, blue, alpha] = [1, 3, 5, 7].map(at => Number.parseInt(value.slice(at, at + 2), 16));
  // VS Code rounds its RGBA model to three decimals, then emits CSS with two.
  const opacity = Number((alpha / 255).toFixed(3));
  return `rgba(${red}, ${green}, ${blue}, ${+opacity.toFixed(2)})`;
}

const shellSurfaces = {
  light: { window: "#FDFDFF", sidebar: "#FAFAFD", raised: "#FFFFFF" },
  dark: { window: "#171819", sidebar: "#191A1B", raised: "#202122" },
};

export function themeVariables(theme: ThemePair, look: Look): PaletteVariables {
  const cached = paletteVariables[look].get(theme);
  if (cached) return cached;

  const palette = paletteOf(theme, look);
  const dark = look === "dark";
  const surfaces = shellSurfaces[look];
  const shellColor = (base: string) => theme.id === DEFAULT_CODE_THEME_ID ? base : blendHex(base, palette.bg, dark ? 0.65 : 0.4);
  const diff = palette.diff;
  const lineAlpha = dark ? 0.17 : 0.13;
  const wordAlpha = dark ? 0.38 : 0.30;
  const addLine = diff?.addLine ?? blendHex(palette.bg, palette.add, lineAlpha);
  const delLine = diff?.delLine ?? blendHex(palette.bg, palette.del, lineAlpha);
  const layers = diffSources[`${theme.id}/${look}`];
  const vars = {
    "--code-contrast-pole": dark ? "1" : "0",
    "--theme-window": shellColor(surfaces.window),
    "--theme-sidebar": shellColor(surfaces.sidebar),
    "--theme-raised": shellColor(surfaces.raised),
    "--theme-fg": palette.fg,
    "--theme-kw": palette.kw,
    "--theme-str": palette.str,
    "--theme-type": palette.type,
    "--theme-fn": palette.fn,
    "--theme-num": palette.num,
    "--palette-com": palette.com,
    "--code-bg": palette.bg,
    "--palette-dim": palette.com,
    "--code-ln": diff?.ln ?? "",
    "--code-filler": diff?.filler ?? "",
    "--add": addLine,
    "--del": delLine,
    "--add-word": diff?.addWord ?? blendHex(addLine, palette.add, wordAlpha),
    "--del-word": diff?.delWord ?? blendHex(delLine, palette.del, wordAlpha),
    // VS Code draws the word layer over the line layer. Keep each alpha until rendering.
    "--diff-add": vscodeDiffLayer(layers?.addLine ?? "#9BB95533"),
    "--diff-del": vscodeDiffLayer(layers?.delLine ?? "#FF000033"),
    "--diff-add-word": vscodeDiffLayer(layers?.addWord ?? (dark ? "#9CCC2C33" : "#9CCC2C40")),
    "--diff-del-word": vscodeDiffLayer(layers?.delWord ?? "#FF000033"),
    "--diff-number": layers?.lineNumber ?? diff?.ln ?? palette.com,
    "--fold-bg": diff?.hunk ?? blendHex(palette.bg, palette.fg, 0.08),
  };
  paletteVariables[look].set(theme, vars);
  return vars;
}
