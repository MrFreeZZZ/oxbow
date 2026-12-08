import assert from "node:assert/strict";
import fs from "node:fs";
import { blendHex, paletteOf, PAIRED_THEME_IDS, THEME_PAIRS, THEMES, themeById, themeVariables } from "../src/lib/themes.ts";

const HEX = /^#[0-9a-f]{6}$/i;

const expectedPairs = [
  ["oxbow", "Oxbow Light", "Oxbow Dark"],
  ["estuary", "Estuary Light", "Estuary Dark"],
  ["github", "GitHub Light Default", "GitHub Dark Default"],
  ["material", "Material Theme Lighter 34.4.0", "Material Theme 34.4.0"],
  ["ayu", "Ayu Light", "Ayu Dark"],
  ["winter-is-coming", "Winter is Coming (Light)", "Winter is Coming (Dark Blue)"],
  ["nightowl", "Light Owl", "Night Owl"],
  ["tokyo", "Tokyo Night Light", "Tokyo Night"],
  ["catppuccin", "Catppuccin Latte", "Catppuccin Mocha"],
  ["atom-one", "Atom One Light", "Atom One Dark"],
  ["noctis", "Noctis Lux", "Noctis"],
  ["gruvbox", "Gruvbox Light Medium", "Gruvbox Dark Medium"],
];
assert.deepEqual(THEME_PAIRS.map(({ id, lightName, darkName }) => [id, lightName, darkName]), expectedPairs);
assert.deepEqual(PAIRED_THEME_IDS, THEME_PAIRS.map(({ id }) => id));
assert.deepEqual(THEMES.map(({ id }) => id), [
  "oxbow", "estuary", "github", "onedark", "dracula", "ayu", "monokai", "nightowl",
  "onemonokai", "tokyo", "purple", "andromeda",
], "the current picker keeps its existing themes until the switch");

const expectedSources = new Map<string, string>();
for (const pair of THEME_PAIRS) {
  assert.notDeepEqual(pair.light, pair.dark, pair.id);
  for (const look of ["light", "dark"] as const) {
    const { palette, dark } = paletteOf(pair, "auto", look);
    assert.equal(dark, look === "dark", pair.id);
    assert.equal(palette, pair[look]);
    for (const key of ["bg", "fg", "kw", "str", "type", "fn", "num", "com", "add", "del"] as const) {
      assert.match(palette[key], HEX, `${pair.id} ${look} ${key}`);
    }
    if (pair.id === "oxbow" || pair.id === "estuary") {
      assert.deepEqual(palette, themeById(pair.id)[look]);
    }
    const vars = themeVariables(pair, palette, dark, look);
    for (const key of ["--add", "--del", "--add-word", "--del-word", "--fold-bg"]) {
      if (pair.id === "oxbow") assert.equal(vars[key], "");
      else assert.match(vars[key], HEX, `${pair.id} ${look} ${key}`);
    }
    if (pair.id !== "oxbow" && !(pair.id === "estuary" && look === "light")) {
      expectedSources.set(`${pair.id}/${look}`, look === "light" ? pair.lightName : pair.darkName);
    }
  }
}

const sources = JSON.parse(fs.readFileSync(new URL("../code-theme-sources.json", import.meta.url), "utf8"));
assert.equal(sources.length, 21);
const atomRepositories = {
  light: "https://github.com/akamud/vscode-theme-onelight",
  dark: "https://github.com/akamud/vscode-theme-onedark",
};
for (const { id, look, label, repository, commit, themePath, licensePath } of sources) {
  const key = `${id}/${look}`;
  assert.equal(label, expectedSources.get(key), key);
  assert.ok(expectedSources.delete(key), `unexpected or duplicate source ${key}`);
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

for (const theme of THEMES) {
  for (const variant of ["light", "dark"] as const) {
    for (const look of ["light", "dark"] as const) {
      const { palette, dark } = paletteOf(theme, variant, look);
      const vars = themeVariables(theme, palette, dark, look);
      const own = theme.id === "oxbow" && dark === (look === "dark");
      for (const name of ["--add", "--del", "--add-word", "--del-word", "--fold-bg"]) {
        if (own) {
          assert.equal(vars[name], "", `${theme.id} own ${look} clears ${name}`);
        } else {
          assert.match(vars[name], HEX, `${theme.id} (${variant}/${look}) ${name}=${vars[name]} must be opaque hex`);
        }
      }
    }
  }
}

const estuary = themeById("estuary");
for (const look of ["light", "dark"] as const) {
  const { palette, dark } = paletteOf(estuary, look, look);
  const vars = themeVariables(estuary, palette, dark, look);
  assert.equal(vars["--add"], palette.diff!.addLine);
  assert.equal(vars["--add-word"], palette.diff!.addWord);
  assert.equal(vars["--del"], palette.diff!.delLine);
  assert.equal(vars["--del-word"], palette.diff!.delWord);
  assert.equal(vars["--fold-bg"], palette.diff!.hunk);
}

const github = themeById("github");
const light = themeVariables(github, github.light!, false, "dark", 140);
const dark = themeVariables(github, github.dark!, true, "light", 200);
const baseline = themeVariables(github, github.light!, false, "dark", 100);
assert.equal(light["--code-contrast"], "40");
assert.equal(light["--code-contrast-pole"], "0");
assert.equal(dark["--code-contrast"], "100");
assert.equal(dark["--code-contrast-pole"], "1");
assert.equal(baseline["--code-contrast"], "0");
for (const name of ["--theme-fg", "--theme-com", "--theme-kw", "--code-bg", "--code-ln", "--code-dim", "--add", "--del", "--add-word", "--del-word", "--fold-bg"]) {
  assert.equal(light[name], baseline[name], name);
}
assert.equal(light["--theme-fg"], github.light!.fg);
assert.equal(light["--theme-com"], github.light!.com);

const css = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
const fallback = css.match(/:root, \.theme-sample\s*\{([^}]+)\}/)?.[1] ?? "";
assert.match(fallback, /--code-fg: var\(--theme-fg, var\(--code\)\);/);
for (const token of ["kw", "str", "type", "fn", "num", "com"]) {
  assert.ok(fallback.includes(`--syn-${token}: var(--theme-${token});`), `Missing base color for ${token}`);
}

for (const name of ["--add", "--add-word", "--del", "--del-word"]) {
  const matches = [...css.matchAll(new RegExp(`^\\s*${name}:\\s*([^;]+);`, "gm"))].map((m) => m[1].trim());
  assert.equal(matches.length, 2, `${name} appears in both light and dark app.css blocks`);
  for (const value of matches) {
    assert.match(value, HEX, `app.css ${name}=${value} must be opaque hex`);
  }
}
