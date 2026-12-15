// Code palettes follow the window's appearance. See app/code-theme-sources.json for sources.

import type { ThemeCatalog, ThemeEntry } from "./themeCatalog.ts";
import type { MenuEntry } from "./Menu.svelte";
import defaultCodeThemeId from "../../code-theme-default.json" with { type: "json" };
import diffThemeOverrides from "./diffThemeOverrides.json" with { type: "json" };
import workbenchColors from "./workbenchColors.json" with { type: "json" };
import { unpackWorkbench, workbenchVariables, type WorkbenchColors, type WorkbenchVariables } from "./workbenchTheme.ts";
import { contrast, rgbLuminance } from "./colorContrast.ts";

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

export type Look = "light" | "dark";

export type DiffLayers = Partial<Pick<DiffColors, "addLine" | "delLine" | "addWord" | "delWord">> & {
  lineNumber?: string;
  foreground?: string;
};

export interface CodeTheme {
  id: string;
  look: Look;
  name: string;
  palette: Palette;
  workbench?: WorkbenchColors;
  diffLayers?: DiffLayers;
}

export const defaultCodeTheme = (look: Look) => `${defaultCodeThemeId}/${look}`;

const workbenchById: Readonly<Record<string, readonly (string | null)[] | undefined>> = workbenchColors;
const codeTheme = (id: string, look: Look, name: string, palette: Palette): CodeTheme => ({
  id: `${id}/${look}`, look, name, palette,
});

const p = (bg: string, fg: string, kw: string, str: string, type: string, fn: string, num: string, com: string, add: string, del: string): Palette => ({
  bg, fg, kw, str, type, fn, num, com, add, del,
});

// See app/code-theme-sources.json for the pinned files, dependencies and role overrides.
// Use editor.background and editor.foreground (composite translucent text over the background).
// By default kw, str, type, fn, num and com read the last foreground for the exact upstream
// scopes keyword, string, entity.name.type, entity.name.function, constant.numeric and comment.
// Take add/del as a pair from gitDecoration added/deleted foregrounds, editorGutter added/deleted
// backgrounds or markup.inserted/deleted foregrounds, in that order. Oxbow tints their RGB here.
export const CODE_THEMES: readonly CodeTheme[] = /* @__PURE__ */ (() => [
  codeTheme(defaultCodeThemeId, "light", "Light 2026", p("#FFFFFF", "#202020", "#0550AE", "#0A3069", "#267F99", "#8250DF", "#098658", "#6E7781", "#587C0C", "#AD0707")),
  codeTheme(defaultCodeThemeId, "dark", "Dark 2026", p("#121314", "#BBBEBF", "#569CD6", "#A5D6FF", "#4EC9B0", "#D2A8FF", "#B5CEA8", "#8B949E", "#72C892", "#F28772")),
  // Estuary: Light was picked by eye from screenshots of a diff tool we like; Dark is the
  // Oceanic Next palette by Dmitri Voronianski (MIT, credited in THIRD-PARTY-NOTICES.txt).
  // One color for functions, called or declared.
  codeTheme("estuary", "light", "Estuary Light", {
    ...p("#FCFDFD", "#3A3A3A", "#894D89", "#579150", "#2B577E", "#2C5E5E", "#BB6D02", "#717171", "#4E9F45", "#C25450"),
    diff: { addLine: "#CDF2C9", addWord: "#A8E2A1", delLine: "#F2C9C9", delWord: "#E6A6A6", ln: "#A2A2A2", filler: "#F3F5F5", hunk: "#E7EFF7" },
  }),
  codeTheme("estuary", "dark", "Estuary Dark", {
    ...p("#343D46", "#D8DEE9", "#C594C5", "#99C794", "#EC5F67", "#6699CC", "#F99157", "#A7ADBA", "#5FB3B3", "#EC5F67"),
    diff: { addLine: "#406B71", addWord: "#4F777C", delLine: "#65464E", delWord: "#866E74", ln: "#868E98", filler: "#3B454F", hunk: "#4C5966" },
  }),
  codeTheme("github", "light", "GitHub Light Default", p("#FFFFFF", "#1F2328", "#CF222E", "#0A3069", "#953800", "#6639BA", "#0550AE", "#59636E", "#1A7F37", "#D1242F")),
  codeTheme("github", "dark", "GitHub Dark Default", p("#0D1117", "#F0F6FC", "#FF7B72", "#A5D6FF", "#FFA657", "#D2A8FF", "#79C0FF", "#9198A1", "#3FB950", "#F85149")),
  // Material Theme 34.4.0 colors adapted for Oxbow (Apache-2.0, see THIRD-PARTY-NOTICES.txt).
  codeTheme("material", "light", "Material Theme Lighter 34.4.0", p("#FAFAFA", "#90A4AE", "#39ADB5", "#91B859", "#E2931D", "#6182B8", "#F76D47", "#90A4AE", "#91B859", "#E53935")),
  codeTheme("material", "dark", "Material Theme 34.4.0", p("#263238", "#EEFFFF", "#89DDFF", "#C3E88D", "#FFCB6B", "#82AAFF", "#F78C6C", "#546E7A", "#C3E88D", "#F07178")),
  codeTheme("ayu", "light", "Ayu Light", p("#FCFCFC", "#5C6166", "#FA8532", "#86B300", "#22A4E6", "#EBA400", "#A37ACC", "#ADAEB1", "#6CBF43", "#FF7383")),
  codeTheme("ayu", "dark", "Ayu Dark", p("#10141C", "#BFBDB6", "#FF8F40", "#AAD94C", "#59C2FF", "#FFB454", "#D2A6FF", "#5A6673", "#70BF56", "#F26D78")),
  codeTheme("winter-is-coming", "light", "Winter is Coming (Light)", p("#FFFFFF", "#236EBF", "#0991B6", "#A44185", "#0444AC", "#B1108E", "#174781", "#357B42", "#22863A", "#B31D28")),
  codeTheme("winter-is-coming", "dark", "Winter is Coming (Dark Blue)", p("#011627", "#A7DBF7", "#00BFF9", "#BCF0C0", "#D29FFC", "#87AFF4", "#8DEC95", "#999999", "#ADDB67", "#F97583")),
  codeTheme("nightowl", "light", "Light Owl", p("#FBFBFB", "#403F53", "#994CC3", "#C96765", "#111111", "#4876D6", "#AA0982", "#989FB1", "#49D0C5", "#F76E6E")),
  codeTheme("nightowl", "dark", "Night Owl", p("#011627", "#D6DEEB", "#C792EA", "#ECC48D", "#FFCB8B", "#82AAFF", "#F78C6C", "#637777", "#9CCC65", "#EF5350")),
  codeTheme("tokyo", "light", "Tokyo Night Light", p("#E6E7ED", "#343B59", "#65359D", "#385F0D", "#006C86", "#2959AA", "#965027", "#888B94", "#166775", "#914C54")),
  codeTheme("tokyo", "dark", "Tokyo Night", p("#1A1B26", "#A9B1D6", "#BB9AF7", "#9ECE6A", "#0DB9D7", "#7AA2F7", "#FF9E64", "#51597D", "#449DAB", "#914C54")),
  codeTheme("atom-one", "light", "Atom One Light", p("#FAFAFA", "#383A42", "#A626A4", "#50A14F", "#C18401", "#4078F2", "#986801", "#A0A1A7", "#50A14F", "#E45649")),
  codeTheme("atom-one", "dark", "Atom One Dark", p("#282C34", "#ABB2BF", "#C678DD", "#98C379", "#E5C07B", "#61AFEF", "#D19A66", "#5C6370", "#98C379", "#E06C75")),
  codeTheme("noctis", "light", "Noctis Lux", p("#FEF8EC", "#005661", "#FF5792", "#00B368", "#B3694D", "#0095A8", "#5842FF", "#8CA6A6", "#009456", "#FF4000")),
  codeTheme("noctis", "dark", "Noctis", p("#052529", "#B2CACD", "#DF769B", "#49E9A6", "#D67E5C", "#16A3B6", "#7060EB", "#5B858B", "#16B673", "#E34E1C")),
  codeTheme("quiet-light", "light", "Quiet Light", p("#F5F5F5", "#333333", "#4B69C6", "#448C27", "#7A3E9D", "#AA3731", "#9C5D27", "#AAAAAA", "#448C27", "#C73D20")),
  codeTheme("gruvbox", "dark", "Gruvbox Dark Medium", p("#282828", "#EBDBB2", "#FB4934", "#B8BB26", "#FABD2F", "#8EC07C", "#D3869B", "#928374", "#98971A", "#CC241D")),
])();

const THEMES_BY_ID = new Map(CODE_THEMES.map((theme) => [theme.id, theme]));
const LOOKS = ["light", "dark"] as const;
let themeNameCollator: Intl.Collator | undefined;
export const compareThemeNames = (a: string, b: string) => (themeNameCollator ??= new Intl.Collator("en")).compare(a, b);

export const builtinEntries: readonly ThemeEntry[] = CODE_THEMES.map(({ id, name, look }) => ({
  id, name, look, packageId: id.split("/")[0], variantId: look, revision: "builtin", highContrast: false, source: "builtin",
}));

let menuThemes: readonly CodeTheme[] | undefined;
let catalogMenu: { snapshot: ThemeCatalog; generation: number; entries: readonly ThemeEntry[] } | undefined;

export function sortedCodeThemes(): readonly CodeTheme[];
export function sortedCodeThemes(snapshot: ThemeCatalog): readonly ThemeEntry[];
export function sortedCodeThemes(snapshot?: ThemeCatalog): readonly (CodeTheme | ThemeEntry)[] {
  // The current menu steps through built-in palette objects by reference.
  if (!snapshot) return menuThemes ??= LOOKS.flatMap((look) => CODE_THEMES.filter((theme) => theme.look === look)
    .sort((a, b) => compareThemeNames(a.name, b.name)));

  if (catalogMenu?.snapshot === snapshot && catalogMenu.generation === snapshot.generation) return catalogMenu.entries;
  const group = (entry: ThemeEntry) => entry.highContrast ? 2 : entry.look === "light" ? 0 : 1;
  const entries = [...builtinEntries, ...snapshot.installed].sort((a, b) =>
    group(a) - group(b) ||
    Number(b.id === defaultCodeTheme(b.look)) - Number(a.id === defaultCodeTheme(a.look)) ||
    compareThemeNames(a.name, b.name) || compareThemeNames(a.id, b.id));
  catalogMenu = { snapshot, generation: snapshot.generation, entries };
  return entries;
}

export function resolveCodeTheme(id: string, fallbackLook: Look): CodeTheme {
  return THEMES_BY_ID.get(id) ?? THEMES_BY_ID.get(defaultCodeTheme(fallbackLook))!;
}

export function codeThemeSetting(detectSystem: boolean, systemLook: Look) {
  return detectSystem ? `oxbow.theme.${systemLook}` as const : "oxbow.theme.manual";
}

export function codeThemeEntries(
  current: CodeTheme, select: (id: string) => void, prewarm?: (id: string) => void,
  themes: readonly (ThemeEntry | CodeTheme)[] = sortedCodeThemes(),
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  let look: Look | undefined;
  for (const theme of themes) {
    if (look !== theme.look) {
      look = theme.look;
      entries.push({ kind: "header", label: look === "light" ? "Light themes" : "Dark themes" });
    }
    entries.push({
      kind: "item",
      label: theme.name,
      checked: current.id === theme.id,
      run: () => select(theme.id),
      preview: prewarm && current.id !== theme.id ? () => prewarm(theme.id) : undefined,
    });
  }
  return entries;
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
const paletteVariables = new WeakMap<CodeTheme, PaletteVariables>();
const diffSources: Readonly<Record<string, DiffLayers>> = diffThemeOverrides;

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

// Structural surfaces stay opaque so tabs and toolbars can join the window beneath them.
export function opaqueOver(color: string | undefined, base: string): string {
  if (!color) return base;
  return color.length === 9 ? blendHex(base, color.slice(0, 7), parseInt(color.slice(7), 16) / 255).toUpperCase() : color;
}

const luminance = (color: string) => rgbLuminance(parseInt(color.slice(1, 7), 16));
const transparent = (color: string) => color.length === 9 && color.endsWith("00");

function readableInk(color: string | undefined, background: string, bgLum: number, minimum = 4.5): string {
  return color && contrast(luminance(opaqueOver(color, background)), bgLum) >= minimum ? color : "";
}

function readableOn(colors: readonly (string | undefined)[], surfaces: readonly [string, number][]): string {
  return colors.find(color => surfaces.every(([bg, lum]) => readableInk(color, bg, lum))) ?? "";
}

function primaryButtonWash(button: string, ink: string, buttonLum: number, dark: boolean): string {
  const normal = dark ? "#FFFFFF" : "#000000";
  const opacities = dark ? [.08, .14] : [.065, .10];
  if (opacities.every(opacity => {
    const fill = blendHex(button, normal, opacity);
    return readableInk(ink, fill, luminance(fill));
  })) return "";
  // Move the fill away from the ink when the normal hover or press would reduce contrast.
  return luminance(opaqueOver(ink, button)) > buttonLum ? "#000000" : "#FFFFFF";
}

function visibleWash(color: string | undefined, ink: string, background: string, bgLum: number): string {
  if (!color) return "";
  const painted = opaqueOver(color, background);
  const paintedLum = luminance(painted);
  return contrast(paintedLum, bgLum) >= 1.03 && readableInk(ink, painted, paintedLum) ? color : "";
}

function resolveWorkbench(theme: CodeTheme): WorkbenchVariables {
  const { look, palette } = theme;
  const dark = look === "dark";
  const surfaces = shellSurfaces[look];
  const shellColor = (base: string) => blendHex(base, palette.bg, dark ? 0.65 : 0.4).toUpperCase();
  const ui = workbenchVariables(theme.workbench);
  const window = opaqueOver(ui["--theme-window"], shellColor(surfaces.window));
  const sidebar = opaqueOver(ui["--theme-sidebar"], shellColor(surfaces.sidebar));
  const raised = opaqueOver(ui["--theme-raised"], shellColor(surfaces.raised));
  const strip = opaqueOver(ui["--theme-tab-strip"], sidebar);
  const active = ui["--theme-tab-active"] ? opaqueOver(ui["--theme-tab-active"], strip) : window;
  const inactive = opaqueOver(ui["--theme-tab-inactive"], strip);
  const button = ui["--theme-button-bg"] ? opaqueOver(ui["--theme-button-bg"], window) : "";
  const menu = ui["--theme-menu-bg"] ? opaqueOver(ui["--theme-menu-bg"], raised) : "";
  const windowLum = luminance(window);
  const sidebarLum = window === sidebar ? windowLum : luminance(sidebar);
  const menuBase = menu || raised;
  const menuLum = menuBase === window ? windowLum : luminance(menuBase);
  const buttonLum = button ? luminance(button) : 0;
  const input = opaqueOver(ui["--theme-input-bg"], window);
  const terminal = opaqueOver(ui["--theme-terminal-bg"], window);
  const text = readableInk(ui["--theme-text"], window, windowLum) &&
    readableInk(ui["--theme-text"], sidebar, sidebarLum);
  const listInk = text || (dark ? "#F2F2F7" : "#1D1D1F");
  const defaultMuted = dark ? "#A1A1A8" : "#6E6E73";
  const strongMuted = dark ? "#C8C8CE" : "#4A4A4F";
  const text2 = readableOn([ui["--theme-text2"], defaultMuted, strongMuted, listInk],
    [[window, windowLum], [sidebar, sidebarLum]]);
  const menuText = readableInk(ui["--theme-menu-fg"], menuBase, menuLum);
  const menuInk = menuText || readableInk(listInk, menuBase, menuLum) || (menuLum > 0.179 ? "#000000" : "#FFFFFF");
  const menuSelection = visibleWash(ui["--theme-menu-selection"], menuInk, menuBase, menuLum);
  // Match --side-sel-base when the theme does not supply a usable menu highlight.
  const menuHighlight = menuSelection ? opaqueOver(menuSelection, menuBase)
    : blendHex(menuBase, dark ? "#FFFFFF" : "#000000", dark ? .10 : .07);
  const menuHighlightLum = luminance(menuHighlight);
  const menuText2 = readableOn([text2 || defaultMuted, strongMuted, menuInk, "#000000", "#FFFFFF"],
    [[menuBase, menuLum], [menuHighlight, menuHighlightLum]]);
  const buttonInk = button
    ? readableInk(ui["--theme-button-fg"], button, buttonLum) || (buttonLum > 0.179 ? "#000000" : "#FFFFFF")
    : "";
  const listWash = (color: string | undefined) => visibleWash(color, listInk, window, windowLum) &&
    visibleWash(color, listInk, sidebar, sidebarLum);

  Object.assign(ui, {
    "--theme-window": window,
    "--theme-sidebar": sidebar,
    "--theme-raised": raised,
    "--theme-tab-strip": strip,
    "--theme-tab-active": active === window ? "" : active,
    "--theme-tab-inactive": inactive === strip ? "" : inactive,
    "--theme-tab-active-fg": readableInk(ui["--theme-tab-active-fg"], active, active === window ? windowLum : luminance(active)),
    "--theme-tab-fg": readableInk(ui["--theme-tab-fg"], inactive, luminance(inactive)),
    "--theme-text": text,
    "--theme-text2": text2 === defaultMuted ? "" : text2,
    "--theme-icon": readableInk(ui["--theme-icon"], window, windowLum, 3),
    "--theme-menu-bg": menu,
    "--theme-menu-backdrop": menu ? "none" : "",
    "--theme-menu-fg": menuText || (menuInk === listInk ? "" : menuInk),
    "--theme-menu-selection": menuSelection,
    "--theme-menu-selection-fg": !menuSelection && !readableInk(menuInk, menuHighlight, menuHighlightLum)
      ? (menuHighlightLum > .179 ? "#000000" : "#FFFFFF") : "",
    "--theme-menu-text2": menuText2 === (text2 || defaultMuted) ? "" : menuText2,
    "--theme-list-hover": listWash(ui["--theme-list-hover"]),
    "--theme-list-selection": listWash(ui["--theme-list-selection"]),
    "--theme-input-fg": readableInk(ui["--theme-input-fg"], input, input === window ? windowLum : luminance(input)),
    "--theme-terminal-fg": readableInk(ui["--theme-terminal-fg"], terminal, terminal === window ? windowLum : luminance(terminal)),
    "--theme-button-bg": button,
    "--theme-button-fg": buttonInk,
    "--theme-button-wash": button ? primaryButtonWash(button, buttonInk, buttonLum, dark) : "",
    "--theme-focus": readableInk(ui["--theme-focus"], window, windowLum, 3),
    "--theme-link": readableInk(ui["--theme-link"], window, windowLum),
    "--theme-warning": readableInk(ui["--theme-warning"], window, windowLum, 3),
    "--theme-added": readableInk(ui["--theme-added"], window, windowLum, 3),
    "--theme-removed": readableInk(ui["--theme-removed"], window, windowLum, 3),
  } satisfies WorkbenchVariables);

  for (const key in ui) {
    const name = key as keyof WorkbenchVariables;
    const value = ui[name];
    if (!value || (name.endsWith("-border") || name.endsWith("-divider") || name === "--theme-separator") &&
      name !== "--theme-tab-active-border" && transparent(value)) delete ui[name];
  }
  return ui;
}

export function themeVariables(theme: CodeTheme): PaletteVariables {
  const cached = paletteVariables.get(theme);
  if (cached) return cached;

  const { look, palette } = theme;
  const dark = look === "dark";
  const packed = workbenchById[theme.id];
  const ui = !theme.workbench && Array.isArray(packed) ? unpackWorkbench(packed) : resolveWorkbench(theme);
  const diff = palette.diff;
  const lineAlpha = dark ? 0.17 : 0.13;
  const wordAlpha = dark ? 0.38 : 0.30;
  const addLine = diff?.addLine ?? blendHex(palette.bg, palette.add, lineAlpha);
  const delLine = diff?.delLine ?? blendHex(palette.bg, palette.del, lineAlpha);
  const layers = theme.diffLayers ?? diffSources[theme.id];
  const baseLayers = theme.diffLayers && diffSources[defaultCodeTheme(look)];
  const vars = {
    ...ui,
    "--theme-fg": layers?.foreground ?? palette.fg,
    "--theme-kw": palette.kw,
    "--theme-str": palette.str,
    "--theme-type": palette.type,
    "--theme-fn": palette.fn,
    "--theme-num": palette.num,
    "--palette-com": palette.com,
    "--code-bg": palette.bg,
    "--palette-dim": palette.com,
    ...(diff ? { "--code-filler": diff.filler } : {}),
    "--add": addLine,
    "--del": delLine,
    "--add-word": diff?.addWord ?? blendHex(addLine, palette.add, wordAlpha),
    "--del-word": diff?.delWord ?? blendHex(delLine, palette.del, wordAlpha),
    // VS Code draws the word layer over the line layer. Keep each alpha until rendering.
    "--diff-add": vscodeDiffLayer(layers?.addLine ?? baseLayers?.addLine ?? "#9BB95533"),
    "--diff-del": vscodeDiffLayer(layers?.delLine ?? baseLayers?.delLine ?? "#FF000033"),
    "--diff-add-word": vscodeDiffLayer(layers?.addWord ?? baseLayers?.addWord ?? (dark ? "#9CCC2C33" : "#9CCC2C40")),
    "--diff-del-word": vscodeDiffLayer(layers?.delWord ?? baseLayers?.delWord ?? "#FF000033"),
    "--diff-number": layers?.lineNumber ?? baseLayers?.lineNumber ?? diff?.ln ?? palette.com,
    "--fold-bg": diff?.hunk ?? blendHex(palette.bg, palette.fg, 0.08),
  };
  paletteVariables.set(theme, vars);
  return vars;
}
