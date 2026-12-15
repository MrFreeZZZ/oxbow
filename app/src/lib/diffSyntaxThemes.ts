export type DiffSyntaxTheme = {
  fg: string;
  bg: string;
  settings: { scope: string | string[]; settings: { foreground?: string; fontStyle?: string } }[];
  brackets: (string | null)[];
};

/** External rules are sent as data. Only built-in keys select bundled syntax files. */
export type ExternalSyntaxTheme = { key: string; syntax: DiffSyntaxTheme };

export const defaultBracketInk = {
  light: ["#0431FA", "#319331", "#7B3814"],
  dark: ["#FFD700", "#DA70D6", "#179FFF"],
};
export const unexpectedBracketInk = "#FF1212CC";

const importedSyntaxThemes = new Set([
  "vscode-2026/light",
  "vscode-2026/dark",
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
  "atom-one/light",
  "atom-one/dark",
  "noctis/light",
  "noctis/dark",
  "quiet-light/light",
  "gruvbox/dark",
]);

export const syntaxThemeKey = (theme?: string) => theme === "estuary/light" ? "oxbow/light" : theme;
export const sameSyntaxLook = (a?: string, b?: string) =>
  a === b || (a !== undefined && b !== undefined && a.endsWith("/light") === b.endsWith("/light"));
export const isImportedSyntaxTheme = (theme: string | undefined): theme is string =>
  theme !== undefined && importedSyntaxThemes.has(theme);

export const isExternalSyntaxKey = (key?: string) => key?.startsWith("user/") === true;
