import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { diffAppearance } from "../src/lib/diffAppearance.ts";
import { diffInkRow, diffInkTable } from "../src/lib/diffInk.svelte.ts";
import { themeById } from "../src/lib/themes.ts";

const source = (name: string) => readFileSync(new URL("../src/lib/" + name, import.meta.url), "utf8");

test("diff templates share the color table and mark the solid Split Commit surface", () => {
  for (const name of ["DiffView.svelte", "InterDiff.svelte", "DiffPreview.svelte"]) {
    assert.doesNotMatch(source(name), /style:--line-(?:ink|no)|style(?::color)?=\{(?:\w+\s+\?\s*)?colors\./, name);
    assert.match(source(name), /diffInk\(/, name);
  }
  assert.match(source("SplitSheet.svelte"), /<DiffView\b[^\n]*\bsolid\b/, "Split Commit uses the solid color table");
});


test("diff color variants stay on stable selectors as contrast changes", () => {
  const theme = themeById("atom-one");
  const regular = diffAppearance(theme, "dark", 100, .25);
  const strong = diffAppearance(theme, "dark", 200, .25);
  const colors = diffInkTable("test-diff");
  colors.useTheme("atom-one/dark");
  const ink = { changed: true, found: true, style: 16 };
  const first = colors.token("removed", ink, true, true);
  const font = colors.token("removed", { ...ink, style: ink.style | 15 }, true, true);
  assert.equal(first, font.split(" ")[0]);
  assert.match(font, /diff-font-italic diff-font-bold diff-font-decoration-3/);
  const row = diffInkRow("removed", true, true);
  for (const settings of [regular, strong]) {
    const css = colors.css(settings, true);
    assert.ok(css.includes(`.test-diff .${first}{color:${settings.color("removed", ink, true, true, false, true)}}`));
    assert.ok(css.includes(`.test-diff .${row}{--line-ink:${settings.color("removed", {}, true, true, false, true)};--line-no:${settings.number("removed", true, true, true)}}`));
    assert.equal(css.match(/\.diff-token-/g)?.length, 1, "same color rule shared by different font flags");
  }
  assert.notEqual(colors.css(regular, true), colors.css(strong, true));
  assert.equal(colors.token("removed", ink, true, true), first);

  colors.useTheme("github/light");
  assert.doesNotMatch(colors.css(regular, true), /\.diff-token-/, "old theme selectors are discarded");
  assert.equal(colors.token("removed", ink, true, true), first);
});

test("the two whole-line paints stay separate from a word, a gutter and a review highlight", () => {
  const colors = diffAppearance(themeById("vscode-2026"), "light", 100, 0);
  const table = diffInkTable("test-diff");
  const fragment = table.token("added", { role: "fn", changed: true });
  const whole = table.token("added-whole", { role: "fn" });
  assert.notEqual(fragment, whole);
  const css = table.css(colors, true);
  assert.match(css, /\.diff-row-added-whole\{[^}]*--whole-diff-layer:linear-gradient\(var\(--diff-add-word\),var\(--diff-add-word\)\)/);
  assert.match(css, /\.diff-row-removed-whole-faded\{[^}]*--whole-diff-layer:linear-gradient\(var\(--diff-del-word\),var\(--diff-del-word\)\)/);
  assert.doesNotMatch(css, /\.diff-row-added-whole-lit\{[^}]*--whole-diff-layer/);
  assert.ok(css.includes(`--line-no:${colors.number("added-whole", false, true)};`));
});

test("equivalent themes reuse the registered token rules", () => {
  const colors = diffInkTable("test-diff");
  colors.useTheme("oxbow/light");
  const [token] = colors.token("context", { role: "kw" }).split(" ");
  const revision = colors.revision;
  colors.useTheme("estuary/light");
  assert.equal(colors.revision, revision);
  assert.ok(colors.css(diffAppearance(themeById("estuary"), "light", 100, 0), true).includes(`.${token}{`));
});
