import assert from "node:assert/strict";
import fs from "node:fs";
import { blendHex, paletteOf, THEMES, themeById, themeVariables } from "../src/lib/themes.ts";

const HEX = /^#[0-9a-f]{6}$/i;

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
