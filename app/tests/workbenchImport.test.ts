import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareTheme } from "../src/lib/themeCatalog.ts";
import { themeVariables } from "../src/lib/themes.ts";
import { packWorkbench } from "../src/lib/workbenchTheme.ts";
import { readWorkbenchColors, readWorkbenchSource } from "../../scripts/import-workbench-colors.mjs";

test("the theme importer reads JSONC, resolves includes and honors local overrides", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oxbow-theme-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = path.join(dir, "future.json");
  const base = {
    "editor.background": "#efe", "sideBar.background": "#dde", "tab.activeBorderTop": "#b00",
    "textLink.foreground": "#0055aa", "unknown": "#fff", "focusBorder": "url(untrusted)",
  };
  const overrides = { "tab.activeBorderTop": "#369f", "sideBar.background": null, "button.background": "#8fba" };
  const inherited = { scope: "keyword.control", settings: { foreground: "#AF00DB" } };
  const local = { scope: "keyword", settings: { foreground: "#CF222E" } };
  fs.writeFileSync(path.join(dir, "base.json"), JSON.stringify({ colors: base, tokenColors: [inherited] }));
  fs.mkdirSync(path.join(dir, "variants"));
  fs.writeFileSync(path.join(dir, "variants", "middle.json"), '{"include":"../base.json","colors":{"editor.background":"#ffd"}}');
  fs.writeFileSync(child, `{
    "include": "./variants/middle.json",
    // Override the border without having to duplicate the inherited background.
    "colors": ${JSON.stringify(overrides)},
    "tokenColors": [${JSON.stringify(local)}],
  }`);
  assert.deepEqual(readWorkbenchSource(child).rules, [inherited, local]);
  const imported = readWorkbenchColors(child);
  assert.deepEqual(imported, {
    "editor.background": "#FFFFDD", "tab.activeBorderTop": "#336699", "button.background": "#88FFBBAA",
    "textLink.foreground": "#0055AA",
  });
  const { theme } = prepareTheme({
    id: "user/sample/plain/light", packageId: "sample", variantId: "plain", revision: "v1",
    source: "file", name: "Sample", look: "light", highContrast: false,
  }, {
    colors: { ...base, "editor.background": "#ffd", ...overrides, "sideBar.background": undefined },
    syntax: { settings: [], brackets: [] },
  });
  assert.deepEqual(theme.workbench, imported);
  assert.deepEqual(packWorkbench(themeVariables(theme)), packWorkbench(themeVariables({ ...theme, workbench: imported })));
  fs.writeFileSync(path.join(dir, "base.json"), '{"include":"./future.json"}');
  assert.throws(() => readWorkbenchColors(child), /Circular theme include/);
});

test("the theme importer reports the source file and the JSONC error", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oxbow-theme-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "invalid.json");
  fs.writeFileSync(file, '{"colors": }');
  assert.throws(() => readWorkbenchSource(file), /invalid\.json: Expression expected\./);
});
