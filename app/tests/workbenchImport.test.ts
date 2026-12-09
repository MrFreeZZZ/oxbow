import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readWorkbenchColors } from "../../scripts/import-workbench-colors.mjs";

test("the theme importer reads JSONC, resolves includes and honors local overrides", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oxbow-theme-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = path.join(dir, "future.json");
  fs.writeFileSync(path.join(dir, "base.json"), JSON.stringify({ colors: {
    "editor.background": "#efe", "sideBar.background": "#dde", "tab.activeBorderTop": "#b00",
    "textLink.foreground": "#0055aa",
  } }));
  fs.writeFileSync(child, `{
    "include": "./base.json",
    // Override the border without having to duplicate the inherited background.
    "colors": { "tab.activeBorderTop": "#369f", "sideBar.background": null, "button.background": "#8fba", },
  }`);
  assert.deepEqual(readWorkbenchColors(child), {
    "editor.background": "#EEFFEE", "tab.activeBorderTop": "#336699", "button.background": "#88FFBBAA",
    "textLink.foreground": "#0055AA",
  });
  fs.writeFileSync(path.join(dir, "base.json"), '{"include":"./future.json"}');
  assert.throws(() => readWorkbenchColors(child), /Circular theme include/);
});
