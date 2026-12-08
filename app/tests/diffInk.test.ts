import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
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

  colors.prune(new Set());
  assert.doesNotMatch(colors.css(regular, true), /\.diff-token-/, "the unused diff selectors are discarded");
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

test("new token rules are inserted once and full rebuilds clear the insertion queue", () => {
  const table = diffInkTable("test-diff");
  const colors = diffAppearance(themeById("estuary"), "light", 100, 0);
  table.token("context", { role: "kw" });
  table.css(colors, true);
  const added = [];
  const append = () => table.append(colors, true, (rule) => added.push(rule));
  append();
  assert.equal(added.length, 0);

  const [name] = table.token("context", { role: "fn" }).split(" ");
  table.token("context", { role: "fn" });
  append();
  append();
  assert.deepEqual(added, [`.test-diff .${name}{color:${colors.color("context", { role: "fn" }, false, true)}}`]);

  table.token("context", { role: "com" });
  table.prune(new Set());
  append();
  assert.equal(added.length, 1);
  assert.doesNotMatch(table.css(colors, true), /\.diff-token-/);
});

test("diff pagination and token hits preserve rules, and a theme change drops unmounted rules", () => {
  const script = source("diffInk.svelte.ts");
  const caller = source("DiffView.svelte").match(/  const inkTable = diffInk\(.*\);/)![0];
  const js = ts.transpile(`
    let lastScope = 0, bandUsers = 0, stopBandMeasurement;
    ${script.slice(script.indexOf("export function diffInk(")).replace("export ", "")}
    function mount(diffColors, scope, didRender) {
      let diffs = $state.raw([]);
      const solid = true;
      ${caller}
      $effect(() => { didRender(inkTable.token("context", { role: "kw" })); });
      return { inkTable, paginate: () => { diffs = [...diffs, "another file"]; } };
    }
  `, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
  const compiled = compileModule(js, { filename: "diffInkLifecycle.svelte.js" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const inserted: string[] = [];
  const mounted = new Set<string>();
  const frames: (() => void)[] = [];
  let css = "";
  let rebuilt = 0;
  let attached = false;
  const sheet = {
    dataset: {},
    set textContent(value: string) { css = value; rebuilt++; inserted.length = 0; },
    sheet: { get cssRules() { return inserted; }, insertRule(rule: string, index: number) { inserted.splice(index, 0, rule); } },
    remove() { attached = false; },
  };
  const document = {
    createElement: () => sheet,
    head: { append() { attached = true; } },
    getElementsByClassName: () => [{ querySelectorAll: () => [...mounted].map((name) => ({ classList: name.split(" ") })) }],
  };
  let unmount = () => {};
  let bandMeasured = false;
  const create = Function("$", "diffInkTable", "document", "onMount", "measureDiffBands", "queueMicrotask",
    `${compiled}; return mount;`)(
    runtime, diffInkTable, document, (callback: () => () => void) => { unmount = callback(); },
    () => { bandMeasured = true; return () => { bandMeasured = false; }; },
    (frame: () => void) => frames.push(frame),
  );
  const colors = (contrast: number, theme = "estuary") => diffAppearance(themeById(theme), "light", contrast, 0);
  const current = runtime.state(colors(100));
  const active = runtime.state(true);
  let paint!: ReturnType<typeof create>;
  let renders = 0;
  const flush = () => { runtime.flush(); frames.splice(0).forEach(frame => frame()); };
  const close = runtime.effect_root(() => {
    paint = create(() => runtime.get(current), { isActive: () => runtime.get(active) }, (name: string) => {
      renders++;
      mounted.add(name);
    });
  });
  const selector = (name: string) => `.${name.split(" ")[0]}{`;
  try {
    flush();
    assert.equal(attached, true);
    assert.equal(rebuilt, 1);
    const stable = paint.inkTable.token("context", { role: "kw" });
    assert.equal(frames.length, 0, "a known token schedules no CSS work");

    paint.paginate();
    flush();
    assert.equal(renders, 1);
    assert.equal(rebuilt, 1);
    assert.ok(css.includes(selector(stable)));

    const stale = paint.inkTable.token("context", { style: 16 });
    assert.equal(frames.length, 1);
    flush();
    assert.equal(rebuilt, 1);
    assert.equal(inserted.length, 1);

    runtime.set(active, false);
    flush();
    runtime.set(current, colors(150, "atom-one"));
    flush();
    assert.equal(rebuilt, 1);

    runtime.set(active, true);
    flush();
    assert.equal(rebuilt, 2);
    assert.equal(inserted.length, 0);
    assert.equal(renders, 1);
    assert.ok(css.includes(selector(stable)), "mounted token keeps its rule after the theme switch");
    assert.ok(!css.includes(selector(stale)), "an unmounted token from the prior theme is dropped");

    for (let id = 1; id <= 1024; id++) paint.inkTable.token("context", { style: id * 16 });
    assert.equal(frames.length, 1, "new token rules share one flush");
    flush();
    assert.equal(rebuilt, 3);
    assert.ok(css.includes(selector(stable)));
    assert.ok(!css.includes(selector(stale)), "a large same-theme cache also drops unmounted rules");
  } finally { close(); unmount(); }
  assert.equal(attached, false);
  assert.equal(bandMeasured, false);
});
