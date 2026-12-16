import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { contrast, rgbLuminance } from "../src/lib/colorContrast.ts";
import { branchBackdrop } from "../src/lib/branchPalettes.ts";
import { blendHex, CODE_THEMES, lineNumberVariables, opaqueOver, themeVariables } from "../src/lib/themes.ts";
import { prepareTheme } from "../src/lib/themeCatalog.ts";

const luminance = (hex: string) => rgbLuminance(parseInt(hex.slice(1, 7), 16));
const ratio = (ink: string, bg: string) => contrast(luminance(opaqueOver(ink, bg)), luminance(bg));

const { theme: imported } = prepareTheme({
  id: "user/sample/blue/dark", name: "Blue", packageId: "sample", variantId: "blue",
  look: "dark", source: "vsix", revision: "r1", highContrast: false,
}, {
  syntax: { settings: [], brackets: [] },
  colors: {
    "editor.background": "#223344", "editorLineNumber.foreground": "#34567822",
    "terminal.background": "#FEFEFE22", "list.activeSelectionBackground": "#DDDDDD",
  },
});

test("code, editor focus, review and terminal numbers use their own surfaces in every theme", () => {
  for (const theme of [...CODE_THEMES, imported]) {
    const vars = themeVariables(theme);
    const dark = theme.look === "dark";
    const bg = vars["--code-bg"], win = vars["--theme-window"];
    const cases = {
      "--line-number": bg,
      "--line-number-active": blendHex(bg, dark ? "#ffffff" : "#000000", dark ? .08 : .065),
      "--line-number-window": win,
      "--line-number-mark": blendHex(win, dark ? "#ebebf5" : "#3c3c43", dark ? .14 : .1),
      "--line-number-terminal": vars["--theme-terminal-bg"]
        ? opaqueOver(vars["--theme-terminal-bg"], win) : dark ? "#141416" : "#f7f6f2",
    };
    for (const [key, surface] of Object.entries(cases)) {
      assert.ok(vars[key] && ratio(vars[key], surface) >= 4.5, theme.id + " " + key);
    }
  }
});

test("Blame and Conflicts cover branch tints on solid and translucent surfaces", () => {
  for (const theme of [...CODE_THEMES, imported]) {
    const vars = themeVariables(theme);
    const bg = vars["--code-bg"], dark = theme.look === "dark";
    const { windowColor } = branchBackdrop[theme.look];
    for (const photo of [false, true]) {
      const numbers = photo ? lineNumberVariables(theme, vars, { windowColor, brightness: 1, opacity: .8 }) : vars;
      const prefix = photo ? "--photo-no-" : "--line-number-";
      const pane = photo ? blendHex(vars["--theme-window"], bg, .6) : bg;
      const edges = ["#000000", "#ffffff"];
      const blame = edges.map(edge => {
        const base = photo ? blendHex(blendHex(windowColor, edge, .8), bg, .6) : bg;
        return blendHex(base, edge, dark ? .19 : .10);
      });
      const cases = {
        pane: [pane],
        side: edges.map(edge => blendHex(pane, edge, dark ? .19 : .10)),
        result: edges.map(edge => blendHex(pane, edge, dark ? .15 : .16)),
        blame,
        picked: blame.map(surface => vars["--theme-list-selection"]
          ? opaqueOver(vars["--theme-list-selection"], surface)
          : blendHex(surface, dark ? "#ffffff" : "#000000", dark ? .1 : .07)),
      };
      for (const [role, surfaces] of Object.entries(cases)) {
        const min = (ink: string) => Math.min(...surfaces.map(bg => ratio(ink, bg)));
        const target = Math.min(4.5, Math.max(...edges.map(min)));
        const key = prefix + role;
        assert.ok(numbers[key] && min(numbers[key]) >= target, theme.id + " " + key);
        if (role !== "picked" && min(vars["--diff-number"]) >= 4.5) {
          assert.equal(numbers[key], vars["--diff-number"], theme.id + " " + key);
        }
      }
    }
  }
});

test("only the shared stylesheet paints line numbers, including CodeMirror", () => {
  const root = new URL("../src/", import.meta.url);
  const css = readFileSync(new URL("line-numbers.css", root), "utf8");
  assert.match(css, /\.code-line-number/);
  assert.match(css, /\.cm-lineNumbers/);
  assert.match(readFileSync(new URL("app.css", root), "utf8"), /@import "\.\/line-numbers.css"/);
  for (const file of readdirSync(root, { recursive: true })) {
    if (!/\.(?:svelte|ts|css)$/.test(file) || file === "line-numbers.css") continue;
    const source = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(source, /var\(--(?:diff-number|diff-no-|photo-no-|line-number\b|line-no\b)/, file);
    if (source.includes("lineNumbers(")) assert.match(source, /codeEditorTheme/, file);
  }
});
