// Import color roles from a checked-out or built VS Code theme. Keep includes next to their source.
// node scripts/import-workbench-colors.mjs <id>/<look> <theme.json> [<id>/<look> <theme.json> ...]
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { packWorkbench, pickWorkbenchColors } from "../app/src/lib/workbenchTheme.ts";

const output = new URL("../app/src/lib/workbenchColors.json", import.meta.url);
let ts, api;

export function readWorkbenchSource(file) {
  ts ??= createRequire(new URL("../app/package.json", import.meta.url))("typescript/sync");
  api ??= new ts.API();
  return readTheme(file, new Set(), api);
}

function readTheme(file, active, api) {
  const path = realpathSync(file);
  if (active.has(path)) throw new Error(`Circular theme include: ${file}`);
  active.add(path);
  const { config, error } = api.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
  if (error) throw new Error(`${file}: ${ts.flattenDiagnosticMessage(error, "\n")}`);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`Expected a theme object in ${file}`);
  const parent = typeof config.include === "string" ? readTheme(resolve(dirname(path), config.include), active, api) : null;
  return {
    colors: { ...parent?.colors, ...config.colors },
    rules: (parent?.rules ?? []).concat(config.tokenColors ?? []),
  };
}

export function readWorkbenchColors(file) {
  return pickWorkbenchColors(readWorkbenchSource(file).colors);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const inputs = process.argv.slice(2);
  if (!inputs.length || inputs.length % 2 !== 0) throw new Error("Provide an id/look and a theme JSON file for each theme");
  const { CODE_THEMES, themeVariables } = await import("../app/src/lib/themes.ts");
  const catalog = JSON.parse(readFileSync(output, "utf8"));
  for (let i = 0; i < inputs.length; i += 2) {
    const [id, file] = inputs.slice(i, i + 2);
    const theme = CODE_THEMES.find(theme => theme.id === id);
    if (!theme) throw new Error(`Register the theme before importing its workbench colors: ${id}`);
    catalog[id] = packWorkbench(themeVariables({ ...theme, workbench: readWorkbenchColors(file) }));
  }
  const entries = Object.entries(catalog).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  writeFileSync(output, `{\n${entries.map(([key, colors]) => `  ${JSON.stringify(key)}: ${JSON.stringify(colors)}`).join(",\n")}\n}\n`);
}
