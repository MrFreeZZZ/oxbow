import assert from "node:assert/strict";
import { test } from "node:test";
import theme from "material-icon-theme/dist/material-icons.json" with { type: "json" };
import { materialFileIcon, materialFolderIcon, materialThemeForBuild } from "../src/lib/historyIcons.ts";

test("Material file icons prefer names and the longest extension", () => {
  assert.equal(materialFileIcon("app/PACKAGE.JSON", false), "nodejs");
  assert.equal(materialFileIcon(".config/graphqlrc.json", false), "graphql");
  assert.equal(materialFileIcon("src/types.d.ts", false), "typescript-def");
  assert.equal(materialFileIcon("src/History.svelte", false), "svelte");
  assert.equal(materialFileIcon("constructor", false), "file");
});

test("Material icons use the matching folder state and light variant", () => {
  assert.equal(materialFolderIcon("app/src", false, false), "folder-src");
  assert.equal(materialFolderIcon("app/src", true, false), "folder-src-open");
  assert.equal(materialFolderIcon(".github/workflows", true, false), "folder-gh-workflows-open");
  assert.equal(materialFolderIcon("assets/jinja", true, true), "folder-jinja-open_light");
  assert.equal(materialFolderIcon("my-unthemed-folder", true, false), "folder-open");
  assert.equal(materialFileIcon("app/defaults.toml", true), "toml_light");
});

test("the bundled theme preserves every icon path and expanded folder association", () => {
  const packed = materialThemeForBuild();
  const closed: Record<string, string> = packed.folderNames;
  for (const [name, value] of Object.entries(theme.folderNamesExpanded)) {
    assert.equal(packed.folderNamesExpanded[name] ?? closed[name] + "-open", value, name);
  }
  for (const [icon, value] of Object.entries(theme.iconDefinitions)) {
    assert.equal(packed.iconDefinitions[icon]?.iconPath ?? "./../icons/" + icon + ".svg", value.iconPath, icon);
  }
  assert.deepEqual(Object.keys(closed).sort(), Object.keys(theme.folderNamesExpanded).sort());
});
