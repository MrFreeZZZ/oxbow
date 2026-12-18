import assert from "node:assert/strict";
import { test } from "node:test";
import { createThemeCatalog, newPackageId, renderKey, themeId, variantKey, type ThemeEntry, type ThemePayload } from "../src/lib/themeCatalog.ts";
import { sameSyntaxLook, syntaxThemeKey } from "../src/lib/diffSyntaxThemes.ts";
import { CODE_THEMES, defaultCodeTheme, resolveCodeTheme, sortedCodeThemes, themeVariables } from "../src/lib/themes.ts";
import quietSyntax from "../src/lib/diffSyntaxThemes/quiet-light-light.json" with { type: "json" };
import ink from "../src/lib/diffSyntaxColors.json" with { type: "json" };

function dark(variantId: string, packageId = "p1"): ThemeEntry {
  return {
    id: themeId(packageId, variantId, "dark"), packageId, variantId, revision: "r1",
    name: "Midnight", look: "dark", highContrast: false, source: "vsix",
  };
}

const sample: ThemePayload = {
  colors: {
    "editor.background": "#123", "editor.foreground": "#ddde", "foreground": "#123",
    "diffEditor.insertedTextBorder": "#bbbbbb78", "diffEditor.removedTextBorder": "#99999978",
    "diffEditor.insertedLineBackground": "#1234ab80", "diffEditor.insertedTextBackground": "#0f04",
    "diffEditor.removedLineBackground": "#2220", "editorLineNumber.foreground": "#abcdef80",
  },
  syntax: {
    settings: [{ scope: ["keyword", "storage"], settings: { foreground: "#1234AB", fontStyle: "italic bold" } }],
    brackets: ["#1234AB", null],
  },
};

test("distinctDarkVariants", async () => {
  const first = dark(await variantKey({ id: "original", path: "themes/dark.json" }));
  const second = dark(await variantKey({ path: "./themes/./夜.json" }));
  assert.notEqual(first.id, second.id);
  assert.match(second.id, /^user\/p1\/[a-z0-9_-]+\/dark$/i);
  assert.equal(first.variantId, await variantKey({ id: "original", path: "moved.json" }));
  assert.equal(second.variantId, await variantKey({ path: "themes\\夜.json" }));
  assert.notEqual(second.variantId, await variantKey({ path: "themes/moved.json" }));
  assert.notEqual(second.variantId, await variantKey({ id: "themes/夜.json", path: "other.json" }));
  assert.notEqual(first.id, themeId(first.packageId, first.variantId, "light"));
  assert.notEqual(first.variantId, await variantKey({ id: "original", path: "themes/dark.json", highContrast: true }));
  await assert.rejects(variantKey({ path: "../outside.json" }));
  assert.throws(() => themeId("p/1", "x", "light"));

  let reads = 0;
  const catalog = createThemeCatalog(async () => { reads++; return sample; });
  const initial = catalog.entries();
  assert.equal(initial.length, 20);
  catalog.update({ generation: 1, installed: [first, second] });
  const list = catalog.entries();
  assert.equal(list, catalog.entries());
  assert.equal(list.length, 22);
  for (const look of ["light", "dark"] as const) {
    assert.equal(list.find(entry => entry.look === look)?.id, defaultCodeTheme(look));
  }
  assert.equal(list.filter(entry => entry.name === "Midnight").length, 2);
  assert.ok(list.every(entry => !("palette" in entry) && !("syntax" in entry)));
  assert.equal(CODE_THEMES.length, 20);
  assert.equal(reads, 0);
  assert.throws(() => catalog.update({ generation: 2, installed: [first, { ...first, name: "Other" }] }));
  const light = { ...first, look: "light" as const, id: themeId(first.packageId, first.variantId, "light") };
  assert.throws(() => catalog.update({ generation: 2, installed: [first, light] }));
  assert.equal(catalog.entries(), list);
  for (const entry of initial) {
    assert.equal(renderKey(entry), entry.id);
    assert.equal((await catalog.loadTheme(entry.id, entry.revision)).theme, resolveCodeTheme(entry.id, entry.look));
  }
  assert.equal(reads, 0);
});

test("sameLabelDifferentPublisher", () => {
  // Publisher and package names are display data. Each installed package owns a local key.
  const a = { ...dark("soft", newPackageId()), source: "openvsx" as const };
  const b = { ...dark("soft", newPackageId()), source: "openvsx" as const };
  assert.notEqual(a.id, b.id);
  const catalog = createThemeCatalog(async () => sample);
  catalog.update({ generation: 1, installed: [a, b] });
  assert.equal(catalog.resolve(a.id, "light").packageId, a.packageId);
  assert.equal(catalog.resolve(b.id, "dark").packageId, b.packageId);
  assert.throws(() => catalog.update({ generation: 2, installed: [{ ...a, id: "github/dark" }] }));
});

test("replaceRevisionKeepsId", async () => {
  const original = dark("soft");
  const next = { ...original, revision: "r2", name: "Soft" };
  const catalog = createThemeCatalog(async (id, revision) => {
    assert.equal(id, original.id);
    return revision === "r1" ? sample : { ...sample, colors: { "editor.background": "#234" } };
  });
  catalog.update({ generation: 1, installed: [original] });
  const before = await catalog.loadTheme(original.id, original.revision);
  const vars = themeVariables(before.theme);
  assert.equal(ink.includes("#1234AB"), false);
  assert.equal(vars["--theme-kw"], "#1234AB");
  assert.equal(vars["--theme-str"], resolveCodeTheme(defaultCodeTheme("dark"), "dark").palette.str);
  assert.equal(vars["--theme-fg"], "#DDDDDDEE");
  assert.equal(vars["--theme-text"], undefined);
  assert.equal(vars["--code-bg"], "#112233");
  assert.equal(vars["--diff-add-border"], "#BBBBBB78");
  assert.equal(vars["--diff-del-border"], "#99999978");
  assert.equal(vars["--diff-add"], "rgba(18, 52, 171, 0.5)");
  assert.equal(vars["--diff-add-word"], "rgba(0, 255, 0, 0.27)");
  assert.equal(vars["--diff-del"], "rgba(34, 34, 34, 0)");
  assert.equal(vars["--diff-number"], "#ABCDEF80");
  assert.deepEqual(before.syntax, { ...sample.syntax, bg: "#112233", fg: "#DDDDDDEE" });
  const pending = catalog.loadTheme(original.id, original.revision);
  catalog.update({ generation: 2, installed: [next] });
  await assert.rejects(pending, /revision changed/);
  assert.equal(catalog.entries().find(entry => entry.id === original.id)?.name, next.name);
  const after = await catalog.loadTheme(original.id, next.revision);
  assert.equal(after.theme.id, before.theme.id);
  assert.notEqual(after.theme, before.theme);
  const updated = themeVariables(after.theme);
  assert.ok(!("--diff-add-border" in updated) && !("--diff-del-border" in updated));
  assert.equal(updated["--code-bg"], "#223344");
  const fallback = themeVariables(resolveCodeTheme(defaultCodeTheme("dark"), "dark"));
  assert.equal(updated["--diff-number"], fallback["--diff-number"]);
  assert.equal(updated["--diff-add"], "rgba(155, 185, 85, 0.2)");
  assert.equal(updated["--diff-del"], "rgba(255, 0, 0, 0.2)");
  assert.equal(updated["--diff-add-word"], "rgba(156, 204, 44, 0.2)");
  assert.equal(updated["--diff-del-word"], "rgba(255, 0, 0, 0.2)");
  assert.equal(after.key, renderKey(next));
  assert.equal(after.key, "user/p1/soft/r2/dark");
  assert.notEqual(syntaxThemeKey(before.key), syntaxThemeKey(after.key));
  assert.ok(sameSyntaxLook(before.key, after.key));
  await assert.rejects(catalog.loadTheme(original.id, original.revision));
});

test("Quiet Light uses its Diff markup colors and standard light overlays on import", async () => {
  const entry = { ...dark("quiet"), id: themeId("p1", "quiet", "light"), look: "light" as const };
  const catalog = createThemeCatalog(async () => ({ colors: { "editorLineNumber.foreground": "#6D705B" }, syntax: quietSyntax }));
  catalog.update({ generation: 1, installed: [entry] });
  const { theme } = await catalog.loadTheme(entry.id, entry.revision);
  const builtin = resolveCodeTheme("quiet-light/light", "light");
  assert.deepEqual(theme.palette, builtin.palette);
  assert.equal(theme.palette.add, "#448C27");
  assert.equal(theme.palette.del, "#C73D20");
  const actual = themeVariables(theme);
  for (const role of ["--diff-add", "--diff-del", "--diff-add-word", "--diff-del-word", "--diff-number"]) {
    assert.equal(actual[role], themeVariables(builtin)[role], role);
  }
  assert.equal(actual["--diff-add-word"], "rgba(156, 204, 44, 0.25)");
});

test("removeFallsBack", async () => {
  const entry = dark("soft");
  const catalog = createThemeCatalog(async () => sample);
  catalog.update({ generation: 1, installed: [entry] });
  const pending = catalog.loadTheme(entry.id, entry.revision);
  catalog.update({ generation: 2, installed: [] });
  catalog.update({ generation: 1, installed: [entry] });
  await assert.rejects(pending);
  assert.equal(catalog.entries().length, sortedCodeThemes().length);
  for (const look of ["light", "dark"] as const) {
    assert.equal(catalog.resolve(entry.id, look).id, defaultCodeTheme(look));
  }
});
