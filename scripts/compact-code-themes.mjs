// Compact the flattened VS Code themes, then rebuild the shared syntax ink dictionary.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { defaultBracketInk, unexpectedBracketInk } from "../app/src/lib/diffSyntaxThemes.ts";

const directory = new URL("../app/src/lib/diffSyntaxThemes/", import.meta.url);
const colors = new Set([...Object.values(defaultBracketInk).flat(), unexpectedBracketInk]);
const opaqueHex = (value) => value.toUpperCase().replace(/^(#[0-9A-F]{6})FF$/, "$1");

function compact(theme) {
  theme.fg = opaqueHex(theme.fg);
  while (theme.brackets.length && theme.brackets.at(-1) === null) theme.brackets.pop();
  const seen = new Map();
  const rules = [];
  for (const { scope, settings } of theme.settings.toReversed()) {
    const groups = new Map();
    for (const entry of Array.isArray(scope) ? scope : scope.split(",")) {
      const selector = entry.trim();
      const covered = seen.get(selector) ?? new Set();
      seen.set(selector, covered);
      // TextMate inherits properties independently, including an explicit empty font style.
      const remaining = Object.fromEntries(Object.entries(settings).filter(([name]) => !covered.has(name)));
      for (const name of Object.keys(remaining)) covered.add(name);
      if (!Object.keys(remaining).length) continue;
      if (remaining.foreground !== undefined) remaining.foreground = opaqueHex(remaining.foreground);
      const key = JSON.stringify(remaining);
      const group = groups.get(key);
      if (group) group.push(selector);
      else groups.set(key, [selector]);
    }
    for (const [key, scopes] of groups) {
      rules.push({ scope: scopes.length === 1 ? scopes[0] : scopes, settings: JSON.parse(key) });
    }
  }
  theme.settings = rules.reverse();
  return theme;
}

for (const name of readdirSync(directory).filter(name => name.endsWith(".json"))) {
  const file = new URL(name, directory);
  const theme = JSON.parse(readFileSync(file, "utf8"));
  if (name.startsWith("vscode-2026-")) {
    compact(theme);
    const rules = theme.settings.map(rule => "    " + JSON.stringify(rule)).join(",\n");
    const { fg, bg, brackets } = theme;
    writeFileSync(file, `{\n  "fg": ${JSON.stringify(fg)},\n  "bg": ${JSON.stringify(bg)},\n  "brackets": ${JSON.stringify(brackets)},\n  "settings": [\n${rules}\n  ]\n}\n`);
  }
  colors.add(theme.fg);
  for (const color of theme.brackets) if (color && color !== "#00000000") colors.add(color);
  for (const { settings } of theme.settings) if (settings.foreground) colors.add(settings.foreground);
}

writeFileSync(new URL("../diffSyntaxColors.json", directory), JSON.stringify([...colors].sort(), null, 2) + "\n");
