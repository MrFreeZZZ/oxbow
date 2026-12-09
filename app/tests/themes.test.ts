import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { blendHex, codeThemeEntries, codeThemeSetting, CODE_THEMES, defaultCodeTheme, resolveCodeTheme, themeVariables } from "../src/lib/themes.ts";

const HEX = /^#[0-9a-f]{6}$/i;

for (const look of ["light", "dark"] as const) {
  const resolved = resolveCodeTheme("missing-theme", look);
  assert.equal(resolved.id, defaultCodeTheme(look));
  assert.equal(resolved.name, look === "light" ? "Light 2026" : "Dark 2026");
}

for (const [id, look, selected] of [
  ["github/light", "light", "GitHub Light Default"],
  ["github/dark", "dark", "GitHub Dark Default"],
  ["dracula", "dark", "Dark 2026"],
  ["missing-theme", "light", "Light 2026"],
] as const) {
  const sorted = ["light", "dark"].flatMap(mode => CODE_THEMES.filter(theme => theme.look === mode)
    .sort((a, b) => a.name.localeCompare(b.name, "en")));
  const picks: string[] = [];
  const entries = codeThemeEntries(resolveCodeTheme(id, look), (id) => picks.push(id));
  assert.deepEqual(entries.filter((entry) => entry.kind === "header").map(({ label }) => label), ["Light themes", "Dark themes"]);
  const items = entries.filter((entry) => entry.kind === "item");
  assert.deepEqual(items.map(({ label }) => label), sorted.map(({ name }) => name));
  assert.deepEqual(items.filter(({ checked }) => checked).map(({ label }) => label), [selected]);
  assert.deepEqual(picks, []);
  items.forEach((item) => item.run());
  assert.deepEqual(picks, sorted.map(({ id }) => id));
}

const expectedSources = new Map<string, string>();
for (const theme of CODE_THEMES) {
  const { id, look, name, palette } = theme;
  for (const key of ["bg", "fg", "kw", "str", "type", "fn", "num", "com", "add", "del"] as const) {
    assert.match(palette[key], HEX, `${id} ${key}`);
  }
  assert.equal(resolveCodeTheme(id, look), theme);
  const vars = themeVariables(theme);
  assert.equal(themeVariables(theme), vars, `stable palette for ${id}`);
  assert.equal(vars["--palette-com"], palette.com);
  assert.equal(vars["--palette-dim"], palette.com);
  for (const key of ["--theme-com", "--code-dim", "--code-contrast"]) assert.ok(!(key in vars), key);
  for (const key of ["--add", "--del", "--add-word", "--del-word", "--fold-bg", "--theme-window", "--theme-sidebar", "--theme-raised"]) {
    assert.match(vars[key], HEX, `${id} ${key}`);
  }
  if (id !== "estuary/light") expectedSources.set(id, name);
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
  const rendered = themeVariables(resolveCodeTheme(key, look as "light" | "dark"));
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

for (const look of ["light", "dark"] as const) {
  const theme = resolveCodeTheme(`estuary/${look}`, look);
  const { palette } = theme;
  const vars = themeVariables(theme);
  assert.equal(vars["--add"], palette.diff!.addLine);
  assert.equal(vars["--add-word"], palette.diff!.addWord);
  assert.equal(vars["--del"], palette.diff!.delLine);
  assert.equal(vars["--del-word"], palette.diff!.delWord);
  assert.equal(vars["--fold-bg"], palette.diff!.hunk);
}

const github = resolveCodeTheme("github/light", "light");
assert.equal(themeVariables(github)["--theme-fg"], github.palette.fg);

for (const [look, window, sidebar, raised, editor] of [
  ["light", "#FDFDFF", "#FAFAFD", "#FFFFFF", "#FFFFFF"],
  ["dark", "#171819", "#191A1B", "#202122", "#121314"],
] as const) {
  const variables = themeVariables(resolveCodeTheme(defaultCodeTheme(look), look));
  assert.deepEqual([variables["--theme-window"], variables["--theme-sidebar"], variables["--theme-raised"], variables["--code-bg"]],
    [window, sidebar, raised, editor]);
  assert.notEqual(themeVariables(resolveCodeTheme(`github/${look}`, look))["--theme-sidebar"], variables["--theme-sidebar"]);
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

test("uses the OS preference slot independently of the theme's own appearance", () => {
  assert.equal(codeThemeSetting(true, "dark"), "oxbow.theme.dark");
  assert.equal(codeThemeSetting(false, "dark"), "oxbow.theme.manual");
  assert.equal(resolveCodeTheme("ayu/light", "dark").name, "Ayu Light");
  assert.equal(resolveCodeTheme("missing/light", "dark").name, "Dark 2026");
  assert.equal(resolveCodeTheme("missing/dark", "light").name, "Light 2026");
});

test("Quiet Light replaces only Gruvbox Light Medium", () => {
  const quietLight = resolveCodeTheme("quiet-light/light", "light");
  assert.equal(quietLight.name, "Quiet Light");
  assert.equal(quietLight.palette.bg, "#F5F5F5");
  assert.equal(themeVariables(quietLight)["--diff-number"], "#6D705B");
  assert.equal(resolveCodeTheme("gruvbox/light", "light").name, "Light 2026");
  assert.equal(resolveCodeTheme("gruvbox/dark", "dark").name, "Gruvbox Dark Medium");
});

test("importing palettes does not initialize the menu's collator", async (t) => {
  const calls = t.mock.method(Intl, "Collator");
  await import(new URL("../src/lib/themes.ts?startup", import.meta.url).href);
  assert.equal(calls.mock.callCount(), 0);
});
