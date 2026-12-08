import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { DEFAULT_CODE_THEME_ID, THEME_PAIRS, themeById, themeVariables } from "../src/lib/themes.ts";
import { themedSyntaxStyle, themedTextFlag } from "../src/lib/browseCodeSyntax.ts";
import syntaxColors from "../src/lib/diffSyntaxColors.json" with { type: "json" };
import { diffAppearance, contrastRatio } from "../src/lib/diffAppearance.ts";

test("text diff keeps the four VS Code layers and independent theme overrides", () => {
  const light = themeVariables(themeById(DEFAULT_CODE_THEME_ID), "light");
  assert.deepEqual(
    [light["--diff-add"], light["--diff-del"], light["--diff-add-word"], light["--diff-del-word"]],
    ["rgba(155, 185, 85, 0.2)", "rgba(255, 0, 0, 0.2)", "rgba(88, 124, 12, 0.15)", "rgba(173, 7, 7, 0.15)"],
  );
  const atom = themeVariables(themeById("atom-one"), "dark");
  assert.deepEqual(
    [atom["--diff-add"], atom["--diff-del"], atom["--diff-add-word"], atom["--diff-del-word"]],
    ["rgba(155, 185, 85, 0.2)", "rgba(255, 0, 0, 0.2)", "rgba(0, 128, 155, 0.2)", "rgba(255, 0, 0, 0.2)"],
  );
  assert.equal(atom["--diff-number"], "#636D83");
  assert.equal(diffAppearance(themeById("winter-is-coming"), "dark", 100, 0).number("context"), "#219FD5");
});

test("the removed Light 2026 fragment keeps colored syntax readable after both overlays", () => {
  const appearance = diffAppearance(themeById(DEFAULT_CODE_THEME_ID), "light", 100, 0);
  const word = appearance.surface("removed", true);
  assert.equal(word, "#F3AEAE");
  const color = appearance.color("removed", { role: "fn", changed: true });
  assert.ok(contrastRatio(color, word) >= 4.5, color);
  assert.equal(appearance.color("context", {}), "#202020");
});

test("whole insertions and deletions use the fragment layer across the line in every theme", () => {
  for (const theme of THEME_PAIRS) {
    for (const look of ["light", "dark"] as const) {
      const colors = diffAppearance(theme, look, 100, 0);
      for (const [part, whole] of [["added", "added-whole"], ["removed", "removed-whole"]] as const) {
        assert.equal(colors.surface(whole), colors.surface(part, true), `${theme.id}/${look}`);
        assert.equal(colors.surface(whole, false, true), colors.surface(whole));
        assert.ok(contrastRatio(colors.number(whole), colors.surface(whole)) >= 3);
        assert.ok(contrastRatio(colors.color(whole), colors.surface(whole)) >= 4.5);
        assert.equal(colors.surface(whole, false, false, true), colors.surface(part, false, false, true));
      }
    }
  }
});

test("all built-in diff themes keep code and line numbers readable at each sampled contrast level", () => {
  for (const theme of THEME_PAIRS) {
    for (const look of ["light", "dark"] as const) {
      for (const level of [100, 150, 200]) {
        const appearance = diffAppearance(theme, look, level, 0);
        for (const tone of ["context", "added", "removed", "added-whole", "removed-whole", "series"] as const) {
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
  const appearance = diffAppearance(themeById(DEFAULT_CODE_THEME_ID), "light", 150, .2);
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
          for (const tone of ["context", "added", "removed", "added-whole", "removed-whole", "series"] as const) {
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
