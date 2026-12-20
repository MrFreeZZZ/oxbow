import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { blendHex, CODE_THEMES, defaultCodeTheme, lineNumberVariables, opaqueOver, resolveCodeTheme, themeVariables } from "../src/lib/themes.ts";
import { effectiveBackgroundOpacity } from "../src/lib/background.ts";
import { branchBackdrop } from "../src/lib/branchPalettes.ts";
import { prepareTheme } from "../src/lib/themeCatalog.ts";
import { contrast, rgbLuminance } from "../src/lib/colorContrast.ts";
import { themedSyntaxStyle } from "../src/lib/browseCodeSyntax.ts";
import syntaxColors from "../src/lib/diffSyntaxColors.json" with { type: "json" };
import { themeInk } from "../src/lib/syntaxPaint.ts";

test("Ayu Light keeps its original syntax and source gutter colors", () => {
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

const luminance = (hex: string) => rgbLuminance(parseInt(hex.slice(1), 16));

function over(css: string, base: string) {
  if (css.startsWith("#")) return opaqueOver(css, base);
  const [r, g, b, alpha] = css.match(/[0-9.]+/g)!.map(Number);
  return blendHex(base, "#" + [r, g, b].map(n => n.toString(16).padStart(2, "0")).join(""), alpha);
}

function surfaces(vars: Readonly<Record<string, string>>, bg: string, dark: boolean) {
  const add = over(vars["--diff-add"], bg);
  const del = over(vars["--diff-del"], bg);
  return {
    context: bg, add, del, "add-whole": over(vars["--diff-add-word"], add),
    "del-whole": over(vars["--diff-del-word"], del),
    lit: dark ? blendHex(bg, "#94b2cc", .16) : blendHex(bg, "#4a6680", .14),
  };
}

const ratio = (ink: string, bg: string) => contrast(luminance(opaqueOver(ink, bg)), luminance(bg));

test("diff numbers reach 4.5 on each painted layer without replacing readable theme colors", () => {
  const { theme: imported } = prepareTheme({
    id: "user/sample/test/dark", name: "Sample", packageId: "sample", variantId: "test",
    look: "dark", source: "vsix", revision: "r1", highContrast: false,
  }, {
    syntax: { settings: [], brackets: [] },
    colors: {
      "editor.background": "#263238", "editorLineNumber.foreground": "#FFFFFF99",
      "diffEditor.insertedLineBackground": "#EEEEEE", "diffEditor.removedLineBackground": "#12345666",
      "diffEditor.removedTextBackground": "#FFFFFF00",
    },
  });
  assert.equal(themeVariables(imported)["--line-number"], "#FFFFFF99");
  for (const theme of [...CODE_THEMES, imported]) {
    const vars = themeVariables(theme);
    const backgrounds = surfaces(vars, vars["--code-bg"], theme.look === "dark");
    for (const [kind, bg] of Object.entries(backgrounds)) {
      const color = vars[kind === "context" ? "--line-number" : "--line-number-" + kind];
      const label = theme.id + " " + kind;
      assert.ok(color && ratio(color, bg) >= 4.5, label + " " + color);
      if (ratio(vars["--diff-number"], bg) >= 4.5) assert.equal(color, vars["--diff-number"], label);
    }
  }
});

test("one diff number color covers the full range of pixels behind the translucent code surface", () => {
  for (const theme of CODE_THEMES) {
    const vars = themeVariables(theme);
    const dark = theme.look === "dark";
    const { windowColor, brightness } = branchBackdrop[theme.look];
    for (const kind of ["abstract", "custom"] as const) {
      for (const intensity of [20, 100]) {
        const opacity = effectiveBackgroundOpacity(kind, intensity, dark);
        const light = kind === "abstract" ? 1 : brightness;
        const numbers = lineNumberVariables(theme, vars, { windowColor, opacity, brightness: light });
        const samples = [0, .5, 1].map(level => {
          const pixel = blendHex("#000000", "#ffffff", level * light);
          const base = blendHex(blendHex(windowColor, pixel, opacity), vars["--code-bg"], .6);
          return surfaces(vars, base, dark);
        });
        for (const tone of Object.keys(samples[0]) as (keyof typeof samples[0])[]) {
          const min = (ink: string) => Math.min(...samples.map(sample => ratio(ink, sample[tone])));
          const target = Math.min(4.5, Math.max(min("#000000"), min("#ffffff")));
          assert.ok(min(numbers["--photo-no-" + tone]) >= target, [theme.id, kind, intensity, tone].join(" "));
        }
      }
    }
  }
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

test("the shared spinner uses explicit rotation endpoints so WebKit cannot reuse a mid-spin matrix", () => {
  const spinner = readFileSync(new URL("../src/lib/Spinner.svelte", import.meta.url), "utf8");
  assert.match(spinner, /@keyframes spin\s*\{\s*(?:from|0%)\s*\{\s*transform:\s*rotate\(0(?:deg)?\)/);
  assert.match(spinner, /(?:to|100%)\s*\{\s*transform:\s*rotate\(360deg\)/);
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
