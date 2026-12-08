import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { THEME_PAIRS, themeById, themeVariables } from "../src/lib/themes.ts";
import { themedSyntaxStyle, themedTextFlag } from "../src/lib/browseCodeSyntax.ts";
import syntaxColors from "../src/lib/diffSyntaxColors.json" with { type: "json" };
import { diffAppearance, contrastRatio } from "../src/lib/diffAppearance.ts";

test("text diff keeps the four VS Code layers and independent theme overrides", () => {
  const light = themeVariables(themeById("oxbow"), "light");
  assert.deepEqual(
    [light["--diff-add"], light["--diff-del"], light["--diff-add-word"], light["--diff-del-word"]],
    ["#9BB95533", "#FF000033", "#9CCC2C40", "#FF000033"],
  );
  const atom = themeVariables(themeById("atom-one"), "dark");
  assert.deepEqual(
    [atom["--diff-add"], atom["--diff-del"], atom["--diff-add-word"], atom["--diff-del-word"]],
    ["#9BB95533", "#FF000033", "#00809B33", "#FF000033"],
  );
  assert.equal(atom["--diff-number"], "#636D83");
  assert.equal(diffAppearance(themeById("winter-is-coming"), "dark", 100, 0).number("context"), "#219FD5");
});

test("the removed Oxbow Light fragment keeps colored syntax readable after both overlays", () => {
  const appearance = diffAppearance(themeById("oxbow"), "light", 100, 0);
  const word = appearance.surface("removed", true);
  assert.equal(word, "#FFA3A3");
  const color = appearance.color("removed", { role: "fn", changed: true });
  assert.ok(contrastRatio(color, word) >= 4.5, color);
  assert.equal(appearance.color("context", {}), "#24292F");
});

test("all built-in diff themes keep code and line numbers readable at each sampled contrast level", () => {
  for (const theme of THEME_PAIRS) {
    for (const look of ["light", "dark"] as const) {
      for (const level of [100, 150, 200]) {
        const appearance = diffAppearance(theme, look, level, 0);
        for (const tone of ["context", "added", "removed", "series"] as const) {
          const label = `${theme.id}/${look} at ${level}, ${tone}`;
          const base = appearance.surface(tone);
          assert.ok(contrastRatio(appearance.number(tone), base) >= 3, label);
          for (const changed of [false, true]) {
            const background = appearance.surface(tone, changed);
            for (const role of [null, "kw", "str", "type", "fn", "num", "com"] as const) {
              const ink = appearance.color(tone, { role, changed });
              assert.ok(contrastRatio(ink, background) >= 4.5, `${label}: ${role}, word ${changed}, ${ink} on ${background}`);
            }
          }
        }
      }
    }
  }
});

test("open review comments take precedence over the underlying line fill in both layouts", () => {
  const css = readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8").split("<style>")[1];
  for (const selector of [".line", ".half"]) {
    const active = css.lastIndexOf(selector + ".lit");
    assert.ok(active > css.lastIndexOf(selector + ".removed"), selector + " removed");
    assert.ok(active > css.lastIndexOf(selector + ".added"), selector + " added");
  }
});

test("the text diff uses the code palette surface even over tinted panels", () => {
  const css = readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  assert.match(css, /--text-diff-surface:\s*var\(--code-bg, var\(--win\)\)/);
});

test("photo contrast composites translucent ink against the theme-neutral surface", () => {
  const appearance = diffAppearance(themeById("oxbow"), "light", 150, .2);
  const number = syntaxColors.indexOf("#020A1272");
  const ink = { style: (number + 1) * themedSyntaxStyle };
  assert.ok(number >= 0);
  assert.equal(appearance.color("context", ink), appearance.color("context", ink, false, true));
  assert.equal(
    appearance.color("context", {}, false, false, false, true),
    appearance.color("context", {}, false, true, false, true),
  );
});

test("imported comments and styled plain text use the same lift as legacy ink", () => {
  const theme = themeById("atom-one");
  const code = (color: string) => (syntaxColors.indexOf(color) + 1) * themedSyntaxStyle;
  const comment = code(theme.dark.com);
  const plain = code(theme.dark.fg);
  assert.ok(comment > 0 && plain > 0);
  for (const level of [150, 200]) {
    const appearance = diffAppearance(theme, "dark", level, 0);
    assert.equal(appearance.color("context", { style: comment | themedTextFlag | 1 }), appearance.color("context", { role: "com" }));
    assert.equal(appearance.color("context", { style: plain | 2 }), appearance.color("context", {}));
  }
});

test("every token color remains readable with photos, comments, words and faded rows", () => {
  for (const theme of THEME_PAIRS) {
    for (const look of ["light", "dark"] as const) {
      for (const opacity of [0.2, 0.5]) {
        for (const level of [100, 150, 200]) {
          const appearance = diffAppearance(theme, look, level, opacity);
          for (const tone of ["context", "added", "removed", "series"] as const) {
            for (const [changed, found, lit, faded, solid] of [
              [false, false, false, false, false],
              [true, false, true, true, false],
              [false, true, false, true, false],
              [true, false, false, false, true],
            ]) {
              const low = appearance.surface(tone, changed, found, lit, solid);
              const high = appearance.surface(tone, changed, found, lit, solid, true);
              const numberLow = appearance.surface(tone, false, false, lit, solid);
              const numberHigh = appearance.surface(tone, false, false, lit, solid, true);
              const number = appearance.number(tone, lit, solid, faded);
              const label = `${theme.id}/${look} at ${level}, photo ${opacity}, ${tone}, solid ${solid}`;
              assert.ok(Math.min(contrastRatio(number, numberLow), contrastRatio(number, numberHigh)) >= 3, label);

              for (let index = 0; index < syntaxColors.length; index++) {
                const style = (index + 1) * themedSyntaxStyle;
                const ink = appearance.color(tone, { style, changed, found }, lit, solid, false, faded);
                assert.ok(Math.min(contrastRatio(ink, low), contrastRatio(ink, high)) >= 4.5,
                  `${label}: ${syntaxColors[index]} as ${ink} on ${low} through ${high}`);
              }
            }
          }
        }
      }
    }
  }
});

test("each TextMate font flag changes style without changing token color", () => {
  const appearance = diffAppearance(themeById("atom-one"), "dark", 150, .2);
  const index = syntaxColors.indexOf("#FF1212CC");
  const style = (index + 1) * themedSyntaxStyle;
  assert.ok(index >= 0);
  const color = appearance.color("added", { style, changed: true });
  for (let flags = 0; flags < 16; flags++) {
    const css = appearance.style("added", { style: style | flags, changed: true });
    assert.equal(css.split(";")[0], "color:" + color);
    assert.equal(css.includes("font-style:italic"), !!(flags & 1));
    assert.equal(css.includes("font-weight:bold"), !!(flags & 2));
    assert.equal(css.includes("underline"), !!(flags & 4));
    assert.equal(css.includes("line-through"), !!(flags & 8));
  }
});
