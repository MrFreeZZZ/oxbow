export type DiffSyntaxTheme = {
  fg: string;
  bg: string;
  settings: { scope: string | string[]; settings: { foreground?: string; fontStyle?: string } }[];
  brackets: (string | null)[];
};

const importedSyntaxThemes = new Set([
  "estuary/dark",
  "github/light",
  "github/dark",
  "material/light",
  "material/dark",
  "ayu/light",
  "ayu/dark",
  "winter-is-coming/light",
  "winter-is-coming/dark",
  "nightowl/light",
  "nightowl/dark",
  "tokyo/light",
  "tokyo/dark",
  "catppuccin/light",
  "catppuccin/dark",
  "atom-one/light",
  "atom-one/dark",
  "noctis/light",
  "noctis/dark",
  "gruvbox/light",
  "gruvbox/dark",
]);

export const syntaxThemeKey = (theme?: string) => theme === "estuary/light" ? "oxbow/light" : theme;
export const isImportedSyntaxTheme = (theme: string | undefined): theme is string =>
  theme !== undefined && importedSyntaxThemes.has(theme);
