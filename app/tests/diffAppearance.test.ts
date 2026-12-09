import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { defaultCodeTheme, resolveCodeTheme, themeVariables } from "../src/lib/themes.ts";
import { themedSyntaxStyle } from "../src/lib/browseCodeSyntax.ts";
import syntaxColors from "../src/lib/diffSyntaxColors.json" with { type: "json" };
import { themeInk } from "../src/lib/syntaxPaint.ts";

test("Ayu Light uses its original syntax and gutter colors in diff", () => {
  const appearance = themeVariables(resolveCodeTheme("ayu/light", "light"));
  const style = (color: string) => (syntaxColors.indexOf(color) + 1) * themedSyntaxStyle;
  assert.equal(themeInk(style("#FA8532")), "#FA8532");
  assert.equal(themeInk(style("#86B300")), "#86B300");
  assert.equal(themeInk(style("#020A1272")), "#020A1272");
  assert.equal(appearance["--theme-fg"], "#020A12A3");
  assert.equal(appearance["--diff-number"], "#021A3C31");
});

test("text diff keeps the four VS Code layers and independent theme overrides", () => {
  const light = themeVariables(resolveCodeTheme(defaultCodeTheme("light"), "light"));
  assert.deepEqual(
    [light["--diff-add"], light["--diff-del"], light["--diff-add-word"], light["--diff-del-word"]],
    ["rgba(155, 185, 85, 0.2)", "rgba(255, 0, 0, 0.2)", "rgba(88, 124, 12, 0.15)", "rgba(173, 7, 7, 0.15)"],
  );
  const atom = themeVariables(resolveCodeTheme("atom-one/dark", "dark"));
  assert.deepEqual(
    [atom["--diff-add"], atom["--diff-del"], atom["--diff-add-word"], atom["--diff-del-word"]],
    ["rgba(155, 185, 85, 0.2)", "rgba(255, 0, 0, 0.2)", "rgba(0, 128, 155, 0.2)", "rgba(255, 0, 0, 0.2)"],
  );
  assert.equal(atom["--diff-number"], "#636D83");
  assert.equal(themeVariables(resolveCodeTheme("winter-is-coming/dark", "dark"))["--diff-number"], "#219FD5");
});

test("font flags leave the palette color index intact", () => {
  for (const [index, color] of syntaxColors.entries()) {
    const style = (index + 1) * themedSyntaxStyle;
    assert.equal(themeInk(style | 15), color);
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

test("diff code blocks isolate row layers from unrelated transform animations", () => {
  const diffViewCss = readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8").split("<style>")[1];
  const codeBlock = diffViewCss.match(/^\s*\.code\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.match(codeBlock, /\bisolation:\s*isolate;/);
  assert.match(diffViewCss, /\.line\[data-line\],\s*\.half\[data-line\]\s*\{\s*position:\s*relative;\s*\}/);
  assert.doesNotMatch(diffViewCss, /^\s*\.line,\s*\.half\s*\{\s*position:\s*relative;/m);

  const interCss = readFileSync(new URL("../src/lib/InterDiff.svelte", import.meta.url), "utf8").split("<style>")[1];
  const cardBlock = interCss.match(/^\s*\.card\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.match(cardBlock, /\bisolation:\s*isolate;/);
  assert.doesNotMatch(interCss.match(/^\s*\.half\s*\{([^}]+)\}/m)?.[1] ?? "", /\bposition:/);
  assert.match(interCss, /\.half\.differs\s*\{\s*position:\s*relative;/);
});

test("toolbar animations keep the diff isolated without moving button geometry", () => {
  const css = readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  const sheen = css.slice(css.indexOf("@keyframes update-cta-sheen"), css.indexOf(".button.quiet {", css.indexOf("@keyframes update-cta-sheen")));
  assert.match(sheen, /background-position:/);
  assert.doesNotMatch(sheen, /\b(?:left|transform):/);
  const update = css.slice(css.indexOf(".button.primary.update-cta {"), css.indexOf("@keyframes update-cta-flow"));
  assert.match(update, /transition:\s*box-shadow/);
  assert.doesNotMatch(update, /\bfilter:/);
  const sync = readFileSync(new URL("../src/lib/SyncButtons.svelte", import.meta.url), "utf8");
  assert.match(sync, /\.ring\s*\{[^}]*contain:\s*layout paint;/);
});
