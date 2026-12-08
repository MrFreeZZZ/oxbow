// Code themes: Oxbow's own, Estuary, and the ten most installed color themes of the VS Code
// Marketplace (by installs, checked 2026-10-01). A theme colors code views only; the window
// keeps the macOS look. Colors come from the Themes design.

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

export interface Theme {
  id: string;
  name: string;
  /** Place by installs; none for Oxbow's own. */
  rank: number | null;
  installs: string | null;
  light?: Palette;
  dark?: Palette;
}

export interface ThemePair extends Pick<Theme, "id" | "name"> {
  lightName: string;
  darkName: string;
  light: Palette;
  dark: Palette;
}

export const TEXT_CONTRAST = { min: 100, max: 200 };

const p = (bg: string, fg: string, kw: string, str: string, type: string, fn: string, num: string, com: string, add: string, del: string): Palette => ({
  bg, fg, kw, str, type, fn, num, com, add, del,
});

const oxbow = {
  id: "oxbow", name: "Oxbow",
  light: p("#FFFFFF", "#24292F", "#8A5DB0", "#4F8A5E", "#A0663A", "#3E6A9E", "#B0587A", "#8C8C92", "#2E9E4F", "#D73A3A"),
  dark: p("#1E1E21", "#E6EDF3", "#C4A0DE", "#8FCB9F", "#E0B184", "#94B8E0", "#E69AB8", "#8B8B92", "#3FB950", "#F85149"),
};

// Estuary: Light was picked by eye from screenshots of a diff tool we like; Dark is the
// Oceanic Next palette by Dmitri Voronianski (MIT, credited in THIRD-PARTY-NOTICES.txt).
// One color for functions, called or declared.
const estuary = {
  id: "estuary", name: "Estuary",
  light: {
    ...p("#FCFDFD", "#3A3A3A", "#894D89", "#579150", "#2B577E", "#2C5E5E", "#BB6D02", "#717171", "#4E9F45", "#C25450"),
    diff: { addLine: "#CDF2C9", addWord: "#A8E2A1", delLine: "#F2C9C9", delWord: "#E6A6A6", ln: "#A2A2A2", filler: "#F3F5F5", hunk: "#E7EFF7" },
  },
  dark: {
    ...p("#343D46", "#D8DEE9", "#C594C5", "#99C794", "#EC5F67", "#6699CC", "#F99157", "#A7ADBA", "#5FB3B3", "#EC5F67"),
    diff: { addLine: "#406B71", addWord: "#4F777C", delLine: "#65464E", delWord: "#866E74", ln: "#868E98", filler: "#3B454F", hunk: "#4C5966" },
  },
};

export const THEMES: Theme[] = [
  { ...oxbow, rank: null, installs: null },
  { ...estuary, rank: null, installs: null },
  {
    id: "github", name: "GitHub", rank: 1, installs: "18.8M",
    light: p("#FFFFFF", "#1F2328", "#CF222E", "#0A3069", "#953800", "#8250DF", "#0550AE", "#6E7781", "#1A7F37", "#CF222E"),
    dark: p("#0D1117", "#E6EDF3", "#FF7B72", "#A5D6FF", "#FFA657", "#D2A8FF", "#79C0FF", "#8B949E", "#3FB950", "#F85149"),
  },
  { id: "onedark", name: "One Dark Pro", rank: 2, installs: "12.7M", dark: p("#282C34", "#ABB2BF", "#C678DD", "#98C379", "#E5C07B", "#61AFEF", "#D19A66", "#7F848E", "#98C379", "#E06C75") },
  { id: "dracula", name: "Dracula", rank: 3, installs: "10.9M", dark: p("#282A36", "#F8F8F2", "#FF79C6", "#F1FA8C", "#8BE9FD", "#50FA7B", "#BD93F9", "#6272A4", "#50FA7B", "#FF5555") },
  {
    id: "ayu", name: "Ayu", rank: 4, installs: "4.2M",
    light: p("#FCFCFC", "#5C6166", "#FA8D3E", "#86B300", "#399EE6", "#F2AE49", "#A37ACC", "#ADAEB1", "#6CBF43", "#E65050"),
    dark: p("#0B0E14", "#BFBDB6", "#FF8F40", "#AAD94C", "#59C2FF", "#FFB454", "#D2A6FF", "#636A72", "#7FD962", "#F26D78"),
  },
  {
    id: "monokai", name: "Monokai Pro", rank: 5, installs: "4.1M",
    light: p("#FAF4F2", "#29242A", "#E14775", "#CC7A0A", "#1C8CA8", "#269D69", "#7058BE", "#A59FA0", "#269D69", "#E14775"),
    dark: p("#2D2A2E", "#FCFCFA", "#FF6188", "#FFD866", "#78DCE8", "#A9DC76", "#AB9DF2", "#727072", "#A9DC76", "#FF6188"),
  },
  {
    id: "nightowl", name: "Night Owl", rank: 6, installs: "3.5M",
    light: p("#FBFBFB", "#403F53", "#994CC3", "#C96765", "#0C969B", "#4876D6", "#AA0982", "#989FB1", "#08916A", "#DE3D3B"),
    dark: p("#011627", "#D6DEEB", "#C792EA", "#ECC48D", "#FFCB8B", "#82AAFF", "#F78C6C", "#637777", "#ADDB67", "#EF5350"),
  },
  { id: "onemonokai", name: "One Monokai", rank: 7, installs: "3.0M", dark: p("#282C34", "#ABB2BF", "#F92672", "#E6DB74", "#66D9EF", "#A6E22E", "#AE81FF", "#676F7D", "#A6E22E", "#F92672") },
  {
    id: "tokyo", name: "Tokyo Night", rank: 8, installs: "2.9M",
    light: p("#D5D6DB", "#343B58", "#5A4A78", "#485E30", "#166775", "#34548A", "#965027", "#9699A3", "#485E30", "#8C4351"),
    dark: p("#1A1B26", "#A9B1D6", "#BB9AF7", "#9ECE6A", "#0DB9D7", "#7AA2F7", "#FF9E64", "#565F89", "#9ECE6A", "#F7768E"),
  },
  { id: "purple", name: "Shades of Purple", rank: 9, installs: "2.3M", dark: p("#2D2B55", "#FFFFFF", "#FF9D00", "#A5FF90", "#FAD000", "#FAD000", "#FF628C", "#B362FF", "#3AD900", "#EC3A37") },
  { id: "andromeda", name: "Andromeda", rank: 10, installs: "1.7M", dark: p("#23262E", "#D5CED9", "#C74DED", "#96E072", "#FFE66D", "#FFE66D", "#F39C12", "#A0A1A7", "#96E072", "#EE5D43") },
];

// The paired catalog is ready for the next picker. The current picker reads THEMES.
// See app/code-theme-sources.json for the pinned files, dependencies and role overrides.
// Use editor.background and editor.foreground (composite translucent text over the background).
// By default kw, str, type, fn, num and com read the last foreground for the exact upstream
// scopes keyword, string, entity.name.type, entity.name.function, constant.numeric and comment.
// Take add/del as a pair from gitDecoration added/deleted foregrounds, editorGutter added/deleted
// backgrounds or markup.inserted/deleted foregrounds, in that order. Oxbow tints their RGB here.
export const PAIRED_THEME_IDS = [
  "oxbow", "estuary", "github", "material", "ayu", "winter-is-coming", "nightowl",
  "tokyo", "catppuccin", "atom-one", "noctis", "gruvbox",
] as const;

export const THEME_PAIRS: ThemePair[] = /* @__PURE__ */ (() => [
  { ...oxbow, lightName: "Oxbow Light", darkName: "Oxbow Dark" },
  { ...estuary, lightName: "Estuary Light", darkName: "Estuary Dark" },
  {
    id: "github", name: "GitHub",
    lightName: "GitHub Light Default",
    light: p("#FFFFFF", "#1F2328", "#CF222E", "#0A3069", "#953800", "#6639BA", "#0550AE", "#59636E", "#1A7F37", "#D1242F"),
    darkName: "GitHub Dark Default",
    dark: p("#0D1117", "#F0F6FC", "#FF7B72", "#A5D6FF", "#FFA657", "#D2A8FF", "#79C0FF", "#9198A1", "#3FB950", "#F85149"),
  },
  // Material Theme 34.4.0 colors adapted for Oxbow (Apache-2.0, see THIRD-PARTY-NOTICES.txt).
  {
    id: "material", name: "Material Theme",
    lightName: "Material Theme Lighter 34.4.0",
    light: p("#FAFAFA", "#90A4AE", "#39ADB5", "#91B859", "#E2931D", "#6182B8", "#F76D47", "#90A4AE", "#91B859", "#E53935"),
    darkName: "Material Theme 34.4.0",
    dark: p("#263238", "#EEFFFF", "#89DDFF", "#C3E88D", "#FFCB6B", "#82AAFF", "#F78C6C", "#546E7A", "#C3E88D", "#F07178"),
  },
  {
    id: "ayu", name: "Ayu",
    lightName: "Ayu Light",
    light: p("#FCFCFC", "#5C6166", "#FA8532", "#86B300", "#22A4E6", "#EBA400", "#A37ACC", "#ADAEB1", "#6CBF43", "#FF7383"),
    darkName: "Ayu Dark",
    dark: p("#10141C", "#BFBDB6", "#FF8F40", "#AAD94C", "#59C2FF", "#FFB454", "#D2A6FF", "#5A6673", "#70BF56", "#F26D78"),
  },
  {
    id: "winter-is-coming", name: "Winter is Coming",
    lightName: "Winter is Coming (Light)",
    light: p("#FFFFFF", "#236EBF", "#0991B6", "#A44185", "#0444AC", "#B1108E", "#174781", "#357B42", "#22863A", "#B31D28"),
    darkName: "Winter is Coming (Dark Blue)",
    dark: p("#011627", "#A7DBF7", "#00BFF9", "#BCF0C0", "#D29FFC", "#87AFF4", "#8DEC95", "#999999", "#ADDB67", "#F97583"),
  },
  {
    id: "nightowl", name: "Night Owl",
    lightName: "Light Owl",
    light: p("#FBFBFB", "#403F53", "#994CC3", "#C96765", "#111111", "#4876D6", "#AA0982", "#989FB1", "#49D0C5", "#F76E6E"),
    darkName: "Night Owl",
    dark: p("#011627", "#D6DEEB", "#C792EA", "#ECC48D", "#FFCB8B", "#82AAFF", "#F78C6C", "#637777", "#9CCC65", "#EF5350"),
  },
  {
    id: "tokyo", name: "Tokyo Night",
    lightName: "Tokyo Night Light",
    light: p("#E6E7ED", "#343B59", "#65359D", "#385F0D", "#006C86", "#2959AA", "#965027", "#888B94", "#166775", "#914C54"),
    darkName: "Tokyo Night",
    dark: p("#1A1B26", "#A9B1D6", "#BB9AF7", "#9ECE6A", "#0DB9D7", "#7AA2F7", "#FF9E64", "#51597D", "#449DAB", "#914C54"),
  },
  {
    id: "catppuccin", name: "Catppuccin",
    lightName: "Catppuccin Latte",
    light: p("#EFF1F5", "#4C4F69", "#8839EF", "#40A02B", "#DF8E1D", "#1E66F5", "#FE640B", "#7C7F93", "#40A02B", "#D20F39"),
    darkName: "Catppuccin Mocha",
    dark: p("#1E1E2E", "#CDD6F4", "#CBA6F7", "#A6E3A1", "#F9E2AF", "#89B4FA", "#FAB387", "#9399B2", "#A6E3A1", "#F38BA8"),
  },
  {
    id: "atom-one", name: "Atom One",
    lightName: "Atom One Light",
    light: p("#FAFAFA", "#383A42", "#A626A4", "#50A14F", "#C18401", "#4078F2", "#986801", "#A0A1A7", "#50A14F", "#E45649"),
    darkName: "Atom One Dark",
    dark: p("#282C34", "#ABB2BF", "#C678DD", "#98C379", "#E5C07B", "#61AFEF", "#D19A66", "#5C6370", "#98C379", "#E06C75"),
  },
  {
    id: "noctis", name: "Noctis",
    lightName: "Noctis Lux",
    light: p("#FEF8EC", "#005661", "#FF5792", "#00B368", "#B3694D", "#0095A8", "#5842FF", "#8CA6A6", "#009456", "#FF4000"),
    darkName: "Noctis",
    dark: p("#052529", "#B2CACD", "#DF769B", "#49E9A6", "#D67E5C", "#16A3B6", "#7060EB", "#5B858B", "#16B673", "#E34E1C"),
  },
  {
    id: "gruvbox", name: "Gruvbox",
    lightName: "Gruvbox Light Medium",
    light: p("#FBF1C7", "#3C3836", "#9D0006", "#79740E", "#B57614", "#427B58", "#8F3F71", "#928374", "#98971A", "#CC241D"),
    darkName: "Gruvbox Dark Medium",
    dark: p("#282828", "#EBDBB2", "#FB4934", "#B8BB26", "#FABD2F", "#8EC07C", "#D3869B", "#928374", "#98971A", "#CC241D"),
  },
])();

export function themeById(id: string): Theme {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

/** The palette a theme uses: `variant` picks light or dark, `auto` follows the window. A
 *  dark-only theme is dark in both. */
export function paletteOf(theme: Pick<Theme, "light" | "dark">, variant: "auto" | "light" | "dark", look: "light" | "dark"): { palette: Palette; dark: boolean } {
  const want = variant === "auto" ? look : variant;
  if (want === "light" && theme.light) return { palette: theme.light, dark: false };
  if (theme.dark) return { palette: theme.dark, dark: true };
  return { palette: theme.light!, dark: false };
}

function parseHex(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Blend opaque `tint` over opaque `base` in sRGB to avoid double-composited semi-transparent layers. */
export function blendHex(base: string, tint: string, alpha: number): string {
  const t = Math.min(1, Math.max(0, alpha));
  const [br, bg, bb] = parseHex(base);
  const [tr, tg, tb] = parseHex(tint);
  const mix = (a: number, b: number) => Math.round(a * (1 - t) + b * t).toString(16).padStart(2, "0");
  return `#${mix(br, tr)}${mix(bg, tg)}${mix(bb, tb)}`;
}

/** CSS variables for code views; an empty value means the app's own. Oxbow's theme in the
 *  window's own look keeps the window's background and the approved diff tints; anything else
 *  brings its own background. */
export function themeVariables(theme: Pick<Theme, "id">, palette: Palette, dark: boolean, look: "light" | "dark", contrast = TEXT_CONTRAST.min): Record<string, string> {
  const own = theme.id === "oxbow" && dark === (look === "dark");
  const tint = dark ? { line: 0.13, word: 0.3 } : { line: 0.09, word: 0.22 };
  const vars: Record<string, string> = {
    "--code-contrast": String(contrast - TEXT_CONTRAST.min),
    "--code-contrast-pole": dark ? "1" : "0",
    "--theme-fg": own ? "" : palette.fg,
    "--theme-kw": palette.kw,
    "--theme-str": palette.str,
    "--theme-type": palette.type,
    "--theme-fn": palette.fn,
    "--theme-num": palette.num,
    "--theme-com": palette.com,
  };
  if (own) {
    for (const name of ["--code-bg", "--code-dim", "--code-ln", "--code-filler", "--add", "--del", "--add-word", "--del-word", "--fold-bg"]) vars[name] = "";
    return vars;
  }
  const diff = palette.diff;
  if (diff) {
    return {
      ...vars,
      "--code-bg": palette.bg,
      "--code-dim": palette.com,
      "--code-ln": diff.ln,
      "--code-filler": diff.filler,
      "--add": diff.addLine,
      "--del": diff.delLine,
      "--add-word": diff.addWord,
      "--del-word": diff.delWord,
      "--fold-bg": diff.hunk,
    };
  }
  const lineAlpha = tint.line + 0.04;
  const wordAlpha = tint.word + 0.08;
  const addLine = blendHex(palette.bg, palette.add, lineAlpha);
  const delLine = blendHex(palette.bg, palette.del, lineAlpha);
  return {
    "--code-ln": "",
    "--code-filler": "",
    ...vars,
    "--code-bg": palette.bg,
    "--code-dim": palette.com,
    "--add": addLine,
    "--del": delLine,
    "--add-word": blendHex(addLine, palette.add, wordAlpha),
    "--del-word": blendHex(delLine, palette.del, wordAlpha),
    "--fold-bg": blendHex(palette.bg, palette.fg, 0.08),
  };
}
