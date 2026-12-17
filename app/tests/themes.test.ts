import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { defaultBracketInk, isImportedSyntaxTheme, syntaxThemeKey, unexpectedBracketInk } from "../src/lib/diffSyntaxThemes.ts";
import { blendHex, codeThemeEntries, codeThemeSetting, CODE_THEMES, defaultCodeTheme, resolveCodeTheme, themeVariables } from "../src/lib/themes.ts";

const HEX = /^#[0-9a-f]{6}$/i;

test("all 20 built-in themes use their own syntax", () => {
  const ids = new Set(CODE_THEMES.map(theme => theme.id));
  assert.equal(ids.size, 20);
  assert.equal(CODE_THEMES.length, ids.size);
  assert.deepEqual(fs.readdirSync(new URL("../src/lib/diffSyntaxThemes/", import.meta.url)).filter(file => file.endsWith(".json")).sort(),
    [...ids].map(id => id.replace("/", "-") + ".json").sort());
  for (const id of ["estuary/light", "estuary/dark"]) {
    assert.ok(!ids.has(id));
    assert.ok(!isImportedSyntaxTheme(id));
  }
  for (const id of ids) {
    const key = syntaxThemeKey(id);
    assert.equal(key, id, id);
    assert.equal(isImportedSyntaxTheme(key), true, id);
  }
});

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
  expectedSources.set(id, name);
}

const sources = JSON.parse(fs.readFileSync(new URL("../code-theme-sources.json", import.meta.url), "utf8"));
assert.doesNotMatch(fs.readFileSync(new URL("../src/lib/themes.ts", import.meta.url), "utf8"), /import .*code-theme-sources\.json/);
const runtimeOverrides = JSON.parse(fs.readFileSync(new URL("../src/lib/diffThemeOverrides.json", import.meta.url), "utf8"));
assert.deepEqual(runtimeOverrides, Object.fromEntries(sources.filter(source => source.diffColors)
  .map(source => [`${source.id}/${source.look}`, source.diffColors])));
const workbench = JSON.parse(fs.readFileSync(new URL("../src/lib/workbenchColors.json", import.meta.url), "utf8"));
assert.equal(sources.length, 20);
assert.deepEqual(Object.keys(workbench).sort(), [...expectedSources.keys()].sort());
const inks = new Set([...Object.values(defaultBracketInk).flat(), unexpectedBracketInk]);
const atomRepositories = {
  light: "https://github.com/akamud/vscode-theme-onelight",
  dark: "https://github.com/akamud/vscode-theme-onedark",
};
const roles = {
  kw: "keyword", str: "string", type: "entity.name.type", fn: "entity.name.function", num: "constant.numeric", com: "comment",
};
for (const { id, look, label, repository, commit, themePath, licensePath, roleOverrides } of sources) {
  const key = `${id}/${look}`;
  assert.equal(label, expectedSources.get(key), key);
  assert.ok(expectedSources.delete(key), `unexpected or duplicate source ${key}`);
  const syntax = JSON.parse(fs.readFileSync(new URL(`../src/lib/diffSyntaxThemes/${id}-${look}.json`, import.meta.url), "utf8"));
  const theme = resolveCodeTheme(key, look as "light" | "dark");
  assert.ok(Array.isArray(workbench[key]) && workbench[key].length > 0, key);
  inks.add(syntax.fg);
  for (const color of syntax.brackets) if (color && color !== "#00000000") inks.add(color);
  const scopes = new Map<string, string>();
  for (const { scope, settings } of syntax.settings) {
    if (!settings.foreground) continue;
    inks.add(settings.foreground);
    for (const name of Array.isArray(scope) ? scope : scope.split(",")) scopes.set(name.trim(), settings.foreground);
  }
  for (const role of Object.keys(roles) as (keyof typeof roles)[]) {
    const selector = roleOverrides?.[role] ?? roles[role];
    if (!selector.startsWith("semanticTokenColors.")) assert.equal(theme.palette[role], scopes.get(selector), `${key} ${selector}`);
  }
  const rendered = themeVariables(theme);
  assert.equal(rendered["--theme-fg"], syntax.fg, key);
  assert.equal(rendered["--code-bg"], syntax.bg, key);
  assert.match(repository, /^https:\/\/github\.com\//);
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.ok(themePath && licensePath, key);
  if (id === "material") assert.equal(commit, "2727b73ef0b927bf8193cad0535da277c265ed83", key);
  if (id === "atom-one") assert.equal(repository, atomRepositories[look as keyof typeof atomRepositories], key);
}
assert.equal(expectedSources.size, 0);
assert.deepEqual(JSON.parse(fs.readFileSync(new URL("../src/lib/diffSyntaxColors.json", import.meta.url), "utf8")), [...inks].sort());

assert.equal(blendHex("#FBFBFB", "#08916A", 0), "#fbfbfb");
assert.equal(blendHex("#FBFBFB", "#08916A", 1), "#08916a");
assert.equal(blendHex("#FBFBFB", "#08916A", -0.25), "#fbfbfb");
assert.equal(blendHex("#FBFBFB", "#08916A", 1.5), "#08916a");
assert.equal(blendHex("#FBFBFB", "#08916A", 0.13), "#dbede8");
assert.equal(blendHex("#dbede8", "#08916A", 0.30), "#9cd1c2");
assert.equal(blendHex("#FBFBFB", "#403F53", 0.08), "#ececee");

for (const { id, look, palette } of CODE_THEMES) {
  const vars = themeVariables(resolveCodeTheme(id, look));
  for (const role of ["add", "del"] as const) {
    const line = blendHex(palette.bg, palette[role], look === "dark" ? 0.17 : 0.13);
    assert.equal(vars[`--${role}`], line, id);
    assert.equal(vars[`--${role}-word`], blendHex(line, palette[role], look === "dark" ? 0.38 : 0.30), id);
  }
  assert.equal(vars["--fold-bg"], blendHex(palette.bg, palette.fg, 0.08), id);
}

const github = resolveCodeTheme("github/light", "light");
assert.equal(themeVariables(github)["--theme-fg"], github.palette.fg);

test("repository tabs use the 2026 palette from the theme's UI colors", () => {
  for (const [look, track, border] of [
    ["light", "#FAFAFD", "#000000"],
    ["dark", "#191A1B", "#3994BC"],
  ] as const) {
    const vars = themeVariables(resolveCodeTheme(defaultCodeTheme(look), look));
    assert.deepEqual([vars["--theme-tab-strip"], vars["--theme-tab-active"], vars["--theme-tab-inactive"], vars["--theme-tab-active-border"]],
      [track, undefined, undefined, border]);
  }
});

test("Ayu Light uses its own colors for the tab strip, sidebar and active tab border", () => {
  const vars = themeVariables(resolveCodeTheme("ayu/light", "light"));
  assert.deepEqual([
    vars["--theme-tab-strip"], vars["--theme-tab-active"], vars["--theme-tab-inactive"],
    vars["--theme-tab-active-border"], vars["--theme-sidebar"], vars["--theme-menu-bg"],
  ], ["#FCFCFC", undefined, "#F8F9FA", "#F29718", "#F8F9FA", "#FFFFFF"]);
});

test("a new theme inherits each absent interface role and applies its own supplied colors", () => {
  const theme = resolveCodeTheme("ayu/light", "light");
  const colors = {
    "tab.activeBorderTop": "#3A6472",
    "editor.background": "#EAEFEE",
    "sideBar.background": "#F0F4F2",
    "menu.background": "#DDEFEF",
    "button.background": "#EFEFEF",
    "button.foreground": "#FAFAFA",
    "input.background": "not-a-color",
  };
  const vars = themeVariables({ ...theme, id: "test-unseen/light", workbench: colors });
  assert.equal(vars["--theme-window"], "#EAEFEE");
  assert.equal(vars["--theme-tab-active"], undefined);
  assert.equal(vars["--theme-tab-strip"], "#F0F4F2");
  assert.equal(vars["--theme-tab-inactive"], undefined);
  assert.equal(vars["--theme-tab-active-border"], "#3A6472");
  assert.equal(vars["--theme-menu-bg"], "#DDEFEF");
  assert.equal(vars["--theme-button-bg"], "#EFEFEF");
  assert.equal(vars["--theme-button-fg"], "#000000", "unreadable button ink falls back against the supplied background");
  assert.equal(vars["--theme-input-bg"], undefined, "invalid field uses the Oxbow fallback");
  assert.equal(themeVariables({ ...theme, id: "other-unseen/light", workbench: colors })["--theme-tab-active-border"], "#3A6472");
  assert.equal(themeVariables({ ...theme, workbench: { "tab.activeBorderTop": "#0000" } })["--theme-tab-active-border"], "#00000000");
  assert.equal(themeVariables({ ...theme, workbench: {} })["--theme-tab-active-border"], undefined);
});

test("the 2026 palettes supply window surfaces independently of syntax highlighting", () => {
  for (const [look, window, sidebar, raised, editor] of [
    ["light", "#FFFFFF", "#FAFAFD", "#FAFAFD", "#FFFFFF"],
    ["dark", "#121314", "#191A1B", "#202122", "#121314"],
  ] as const) {
    const variables = themeVariables(resolveCodeTheme(defaultCodeTheme(look), look));
    assert.deepEqual([variables["--theme-window"], variables["--theme-sidebar"], variables["--theme-raised"], variables["--code-bg"]],
      [window, sidebar, raised, editor]);
  }
});

const css = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");

function composite(color: string, background: string) {
  return color.length === 9 ? blendHex(background, color.slice(0, 7), parseInt(color.slice(7), 16) / 255) : color;
}

function ratio(first: string, second: string) {
  const luminance = (color: string) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const channel = parseInt(color.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  }, 0);
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test("destructive buttons keep the same contrast and signal color across all themes", () => {
  const rule = css.match(/\.button\.primary\.danger\s*\{([^}]+)\}/)?.[1] ?? "";
  const background = css.match(/--danger-button-bg: (#[\da-f]{6});/i)?.[1] ?? "";
  assert.match(rule, /background: var\(--danger-button-bg\);/);
  assert.match(rule, /color: #fff;/);
  assert.match(background, HEX);
  assert.ok(ratio("#FFFFFF", background) >= 4.5);
  assert.doesNotMatch(css, /--danger: var\(--theme-/);
  assert.equal(css.match(/--danger-button-bg:/g)?.length, 1, "theme and contrast modes share the red button background");
});

test("the built-in palettes only supply visible, readable row and menu highlights", () => {
  for (const theme of CODE_THEMES) {
    const v = themeVariables(theme);
    const dark = theme.look === "dark";
    const ink = v["--theme-text"] ?? (dark ? "#F2F2F7" : "#1D1D1F");
    const menu = v["--theme-menu-bg"] ?? v["--theme-raised"];
    for (const [role, text, backgrounds] of [
      ["--theme-menu-selection", v["--theme-menu-fg"] ?? ink, [menu]],
      ["--theme-list-selection", ink, [v["--theme-window"], v["--theme-sidebar"]]],
      ["--theme-list-hover", ink, [v["--theme-window"], v["--theme-sidebar"]]],
    ] as const) {
      if (!v[role]) continue;
      for (const background of backgrounds) {
        const fill = composite(v[role], background);
        assert.ok(ratio(fill, background) >= 1.03, `${theme.id} ${role} is indistinguishable`);
        assert.ok(ratio(fill, composite(text, fill)) >= 4.5, `${theme.id} ${role} loses text contrast`);
      }
    }
    const menuHighlight = v["--theme-menu-selection"]
      ? composite(v["--theme-menu-selection"], menu)
      : blendHex(menu, dark ? "#FFFFFF" : "#000000", dark ? .10 : .07);
    const menuInk = v["--theme-menu-selection-fg"] ?? v["--theme-menu-fg"] ?? ink;
    assert.ok(ratio(menuHighlight, composite(menuInk, menuHighlight)) >= 4.5, `${theme.id} menu fallback loses contrast`);
    for (const role of ["--theme-sidebar-border", "--theme-tab-strip-border", "--theme-tab-divider", "--theme-separator"]) {
      assert.doesNotMatch(v[role] ?? "", /^#[0-9a-f]{6}00$/i, `${theme.id} ${role}`);
    }
    assert.ok(Object.values(v).every(Boolean), `${theme.id} publishes an unset role`);
    assert.equal(v["--theme-menu-backdrop"], v["--theme-menu-bg"] ? "none" : undefined);
  }
  assert.equal(themeVariables(resolveCodeTheme("tokyo/light", "light"))["--theme-menu-selection"], undefined);
  assert.equal(themeVariables(resolveCodeTheme("noctis/dark", "dark"))["--theme-menu-selection"], undefined);
  assert.equal(themeVariables(resolveCodeTheme("winter-is-coming/light", "light"))["--theme-list-selection"], undefined);
  assert.equal(themeVariables(resolveCodeTheme("material/dark", "dark"))["--theme-list-hover"], undefined);
  assert.equal(themeVariables(resolveCodeTheme("noctis/light", "light"))["--theme-tab-strip-border"], undefined);
});

test("secondary text is readable on window, sidebar and both menu backgrounds", () => {
  for (const theme of CODE_THEMES) {
    const v = themeVariables(theme);
    const dark = theme.look === "dark";
    const secondary = v["--theme-text2"] ?? (dark ? "#A1A1A8" : "#6E6E73");
    const menu = v["--theme-menu-bg"] ?? v["--theme-raised"];
    const menuHighlight = v["--theme-menu-selection"]
      ? composite(v["--theme-menu-selection"], menu)
      : blendHex(menu, dark ? "#FFFFFF" : "#000000", dark ? .10 : .07);
    const menuSecondary = v["--theme-menu-text2"] ?? secondary;
    for (const [ink, fill] of [
      [secondary, v["--theme-window"]], [secondary, v["--theme-sidebar"]],
      [menuSecondary, menu], [menuSecondary, menuHighlight],
    ]) {
      assert.ok(ratio(composite(ink, fill), fill) >= 4.5, `${theme.id}: ${ink} on ${fill}`);
    }
  }
});

test("themed primary buttons stay readable at rest, on hover and when pressed", () => {
  for (const theme of CODE_THEMES) {
    const v = themeVariables(theme);
    const fill = v["--theme-button-bg"];
    if (!fill) continue;
    const dark = theme.look === "dark";
    const ink = v["--theme-button-fg"];
    const wash = v["--theme-button-wash"] ?? (dark ? "#FFFFFF" : "#000000");
    for (const opacity of [0, dark ? .08 : .065, dark ? .14 : .10]) {
      const painted = blendHex(fill, wash, opacity);
      assert.ok(ratio(composite(ink, painted), painted) >= 4.5, `${theme.id}: ${ink} on ${painted} (wash ${opacity})`);
    }
  }
});

test("Increase Contrast controls focused fields and menu borders through shared tokens", () => {
  const rules = css.match(/:root\[data-contrast="more"\]\s*\{([^}]+?)(?:\n\})/)?.[1] ?? "";
  assert.match(rules, /--field-focus-bg: var\(--field-bg\);/);
  assert.match(rules, /--search-field-border: var\(--field-border\);/);
  assert.match(rules, /--menu-border: var\(--glass-border\);/);
});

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
  assert.equal(codeThemeSetting(true, "light"), "oxbow.theme.light");
  assert.equal(codeThemeSetting(false, "light"), "oxbow.theme.manual");
  assert.equal(resolveCodeTheme("github/dark", "light").name, "GitHub Dark Default");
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
