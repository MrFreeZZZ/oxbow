// Compact the flattened VS Code themes, then rebuild the shared syntax ink dictionary.
// Read-only check: node scripts/compact-code-themes.mjs --check-vscode <VS Code Resources/app>
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultBracketInk, unexpectedBracketInk } from "../app/src/lib/diffSyntaxThemes.ts";
import { prepareImportedTheme } from "../app/src/lib/themeImport.ts";
import { resolveCodeTheme, themeVariables } from "../app/src/lib/themes.ts";
import { themeHex } from "../app/src/lib/workbenchTheme.ts";
import { readWorkbenchSource } from "./import-workbench-colors.mjs";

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

function checkVSCode(root) {
  const { commit } = JSON.parse(readFileSync(resolve(root, "product.json"), "utf8"));
  const sources = JSON.parse(readFileSync(new URL("../app/code-theme-sources.json", import.meta.url), "utf8"));
  const microsoft = sources.filter(source => source.repository === "https://github.com/microsoft/vscode");
  assert.equal(microsoft.length, 3);
  for (const source of microsoft) {
    const { id, look, label, themePath } = source;
    assert.equal(source.commit, commit, themePath);
    const { colors, rules } = readWorkbenchSource(resolve(root, themePath));
    const syntax = { settings: [], brackets: [] };
    for (const { scope, settings: { foreground, fontStyle } } of rules) {
      if (!scope) syntax.fg = themeHex(foreground);
      else {
        const settings = {};
        if (foreground) settings.foreground = themeHex(foreground);
        if (fontStyle !== undefined) settings.fontStyle = fontStyle;
        syntax.settings.push({ scope, settings });
      }
    }
    for (let i = 1; i <= 6; i++) syntax.brackets.push(themeHex(colors[`editorBracketHighlight.foreground${i}`]) ?? null);
    const variant = { variantId: id, name: label, look, inferred: false, highContrast: false };
    const candidate = { key: "check", source: "vscode", variants: [variant] };
    const imported = prepareImportedTheme(candidate, id, { colors, syntax });
    const builtin = resolveCodeTheme(`${id}/${look}`, look);
    assert.deepEqual(builtin.palette, imported.theme.palette, label);
    assert.deepEqual(themeVariables(builtin), themeVariables(imported.theme), label);
    const bundled = JSON.parse(readFileSync(new URL(`${id}-${look}.json`, directory), "utf8"));
    assert.deepEqual(compact(bundled), compact(imported.syntax), label);
    console.log(`Matched ${label} including ${syntax.settings.length} inherited and local rules`);
  }
}

if (process.argv.length > 2) {
  if (process.argv[2] !== "--check-vscode" || process.argv.length !== 4) throw new Error("Expected --check-vscode <root>");
  checkVSCode(process.argv[3]);
  process.exit(0);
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
