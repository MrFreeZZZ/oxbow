import assert from "node:assert/strict";
import fs from "node:fs";
import { blendHex, codeThemeEntries, DEFAULT_CODE_THEME_ID, paletteOf, PAIRED_THEME_IDS, THEME_PAIRS, themeById, themeVariables } from "../src/lib/themes.ts";

const HEX = /^#[0-9a-f]{6}$/i;

for (const id of ["oxbow", "catppuccin", "missing-theme"]) {
  const resolved = themeById(id);
  assert.equal(resolved.lightName, "Light 2026");
  assert.equal(resolved.darkName, "Dark 2026");
}

const expectedPairs = [
  [DEFAULT_CODE_THEME_ID, "Light 2026", "Dark 2026"],
  ["estuary", "Estuary Light", "Estuary Dark"],
  ["github", "GitHub Light Default", "GitHub Dark Default"],
  ["material", "Material Theme Lighter 34.4.0", "Material Theme 34.4.0"],
  ["ayu", "Ayu Light", "Ayu Dark"],
  ["winter-is-coming", "Winter is Coming (Light)", "Winter is Coming (Dark Blue)"],
  ["nightowl", "Light Owl", "Night Owl"],
  ["tokyo", "Tokyo Night Light", "Tokyo Night"],
  ["atom-one", "Atom One Light", "Atom One Dark"],
  ["noctis", "Noctis Lux", "Noctis"],
  ["gruvbox", "Gruvbox Light Medium", "Gruvbox Dark Medium"],
];
assert.deepEqual(THEME_PAIRS.map(({ id, lightName, darkName }) => [id, lightName, darkName]), expectedPairs);
assert.deepEqual(PAIRED_THEME_IDS, THEME_PAIRS.map(({ id }) => id));
for (const id of ["dracula", "missing-theme"]) assert.equal(themeById(id).id, DEFAULT_CODE_THEME_ID);
for (const [id, look, selected] of [
  ["github", "light", "GitHub Light Default"], ["github", "dark", "GitHub Dark Default"],
  ["dracula", "dark", "Dark 2026"], ["missing-theme", "light", "Light 2026"],
] as const) {
  const picks: [string, string][] = [];
  const entries = codeThemeEntries(themeById(id), look, (id, look) => picks.push([id, look]));
  assert.deepEqual(entries.filter((entry) => entry.kind === "header").map(({ label }) => label), ["Light themes", "Dark themes"]);
  const items = entries.filter((entry) => entry.kind === "item");
  const sortedPairs = [1, 2].map(column => expectedPairs.toSorted((a, b) => a[column].localeCompare(b[column], "en")));
  assert.deepEqual(items.map(({ label }) => label), sortedPairs.flatMap((pairs, index) => pairs.map(pair => pair[index + 1])));
  assert.deepEqual(items.filter(({ checked }) => checked).map(({ label }) => label), [selected]);
  assert.deepEqual(picks, []);
  items.forEach((item) => item.run());
  assert.deepEqual(picks, sortedPairs.flatMap((pairs, index) => pairs.map(([id]) => [id, index === 0 ? "light" : "dark"])));
}

const expectedSources = new Map<string, string>();
for (const pair of THEME_PAIRS) {
  assert.notDeepEqual(pair.light, pair.dark, pair.id);
  for (const look of ["light", "dark"] as const) {
    const palette = paletteOf(pair, look);
    assert.equal(palette, pair[look]);
    for (const key of ["bg", "fg", "kw", "str", "type", "fn", "num", "com", "add", "del"] as const) {
      assert.match(palette[key], HEX, `${pair.id} ${look} ${key}`);
    }
    assert.equal(themeById(pair.id), pair);
    const vars = themeVariables(pair, look);
    assert.equal(themeVariables(pair, look), vars, `stable palette for ${pair.id} ${look}`);
    assert.equal(vars["--palette-com"], palette.com);
    assert.equal(vars["--palette-dim"], palette.com);
    for (const key of ["--theme-com", "--code-dim", "--code-contrast"]) assert.ok(!(key in vars), key);
    for (const key of ["--add", "--del", "--add-word", "--del-word", "--fold-bg", "--theme-window", "--theme-sidebar", "--theme-raised"]) {
      assert.match(vars[key], HEX, `${pair.id} ${look} ${key}`);
    }
    if (!(pair.id === "estuary" && look === "light")) {
      expectedSources.set(`${pair.id}/${look}`, look === "light" ? pair.lightName : pair.darkName);
    }
  }
}

const sources = JSON.parse(fs.readFileSync(new URL("../code-theme-sources.json", import.meta.url), "utf8"));
assert.doesNotMatch(fs.readFileSync(new URL("../src/lib/themes.ts", import.meta.url), "utf8"), /import .*code-theme-sources\.json/);
const runtimeOverrides = JSON.parse(fs.readFileSync(new URL("../src/lib/diffThemeOverrides.json", import.meta.url), "utf8"));
assert.deepEqual(runtimeOverrides, Object.fromEntries(sources.filter(source => source.diffColors)
  .map(source => [`${source.id}/${source.look}`, source.diffColors])));
assert.equal(sources.length, 21);
const atomRepositories = {
  light: "https://github.com/akamud/vscode-theme-onelight",
  dark: "https://github.com/akamud/vscode-theme-onedark",
};
for (const { id, look, label, repository, commit, themePath, licensePath } of sources) {
  const key = `${id}/${look}`;
  assert.equal(label, expectedSources.get(key), key);
  assert.ok(expectedSources.delete(key), `unexpected or duplicate source ${key}`);
  const syntax = JSON.parse(fs.readFileSync(new URL(`../src/lib/diffSyntaxThemes/${id}-${look}.json`, import.meta.url), "utf8"));
  const rendered = themeVariables(themeById(id), look as "light" | "dark");
  assert.equal(rendered["--theme-fg"], syntax.fg, key);
  assert.equal(rendered["--code-bg"], syntax.bg, key);
  assert.match(repository, /^https:\/\/github\.com\//);
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.ok(themePath && licensePath, key);
  if (id === "material") assert.equal(commit, "2727b73ef0b927bf8193cad0535da277c265ed83", key);
  if (id === "atom-one") assert.equal(repository, atomRepositories[look as keyof typeof atomRepositories], key);
}
assert.equal(expectedSources.size, 0);

assert.equal(blendHex("#FBFBFB", "#08916A", 0), "#fbfbfb");
assert.equal(blendHex("#FBFBFB", "#08916A", 1), "#08916a");
assert.equal(blendHex("#FBFBFB", "#08916A", -0.25), "#fbfbfb");
assert.equal(blendHex("#FBFBFB", "#08916A", 1.5), "#08916a");
assert.equal(blendHex("#FBFBFB", "#08916A", 0.13), "#dbede8");
assert.equal(blendHex("#dbede8", "#08916A", 0.30), "#9cd1c2");
assert.equal(blendHex("#FBFBFB", "#403F53", 0.08), "#ececee");

const estuary = themeById("estuary");
for (const look of ["light", "dark"] as const) {
  const palette = paletteOf(estuary, look);
  const vars = themeVariables(estuary, look);
  assert.equal(vars["--add"], palette.diff!.addLine);
  assert.equal(vars["--add-word"], palette.diff!.addWord);
  assert.equal(vars["--del"], palette.diff!.delLine);
  assert.equal(vars["--del-word"], palette.diff!.delWord);
  assert.equal(vars["--fold-bg"], palette.diff!.hunk);
}

const github = themeById("github");
const light = themeVariables(github, "light");
const dark = themeVariables(github, "dark");
assert.equal(light["--theme-fg"], github.light.fg);

const defaultTheme = themeById(DEFAULT_CODE_THEME_ID);
for (const [look, window, sidebar, raised, editor] of [
  ["light", "#FDFDFF", "#FAFAFD", "#FFFFFF", "#FFFFFF"],
  ["dark", "#171819", "#191A1B", "#202122", "#121314"],
] as const) {
  const variables = themeVariables(defaultTheme, look);
  assert.deepEqual([variables["--theme-window"], variables["--theme-sidebar"], variables["--theme-raised"], variables["--code-bg"]],
    [window, sidebar, raised, editor]);
  assert.notEqual(themeVariables(github, look)["--theme-sidebar"], variables["--theme-sidebar"]);
}

const css = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
const fallback = [...css.matchAll(/:root\s*\{([^}]+)\}/g)].find(([, block]) => block.includes("--theme-fg"))?.[1] ?? "";
assert.match(fallback, /--code-fg: var\(--theme-fg, var\(--code\)\);/);
assert.match(fallback, /--theme-com: var\(--palette-com\);/);
assert.match(fallback, /--code-dim: var\(--palette-dim\);/);
const photo = css.match(/:root\[data-background="on"\]:not\(\[data-transparency="reduce"\]\):not\(\[data-contrast="more"\]\)\s*\{([^}]+)\}/)?.[1] ?? "";
assert.match(photo, /--theme-com: var\(--text2\);/);
assert.match(photo, /--code-dim: var\(--text2\);/);
for (const token of ["kw", "str", "type", "fn", "num", "com"]) {
  assert.ok(css.includes(`.syn-${token} { --syntax-color: var(--theme-${token});`), `Missing base color for ${token}`);
}

for (const name of ["--add", "--add-word", "--del", "--del-word"]) {
  const matches = [...css.matchAll(new RegExp(`^\\s*${name}:\\s*([^;]+);`, "gm"))].map((m) => m[1].trim());
  assert.equal(matches.length, 2, `${name} appears in both light and dark app.css blocks`);
  for (const value of matches) {
    assert.match(value, HEX, `app.css ${name}=${value} must be opaque hex`);
  }
}
