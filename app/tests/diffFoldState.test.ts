import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import * as ts from "./transpile.ts";
import {
  hasExpandedFile,
  needsScrollToSection,
  nextFoldAll,
  commitReviewSection,
  commitReviewFolds,
  foldStagedFiles,
} from "../src/lib/diffFoldState.ts";

test("hasExpandedFile reports whether at least one loaded file is expanded", () => {
  assert.equal(hasExpandedFile([], {}, true), false);
  assert.equal(hasExpandedFile(["a.ts"], { "a.ts": false }, false), false);
  assert.equal(hasExpandedFile(["a.ts"], {}, true), true);
  assert.equal(hasExpandedFile(["a.ts"], { "a.ts": false }, true), true);
  assert.equal(hasExpandedFile(["a.ts"], { "a.ts": true }, true), false);
  assert.equal(hasExpandedFile(["a.ts", "b.ts"], { "a.ts": true, "b.ts": false }, true), true);
  assert.equal(hasExpandedFile(["a.ts", "b.ts"], { "a.ts": true, "b.ts": true }, true), false);
  assert.equal(hasExpandedFile(["constructor", "__proto__"], Object.fromEntries([["constructor", true], ["__proto__", true]]), true), false);
  assert.equal(hasExpandedFile(["constructor"], {}, true), true);
});

test("nextFoldAll collapses when expanded and expands when collapsed", () => {
  assert.equal(nextFoldAll(true), true);
  assert.equal(nextFoldAll(false), false);
});

function mountFolds(displayMemory?: { folds: Map<string, boolean>; allFolded?: boolean }) {
  const view = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
  const override = view.slice(view.indexOf("  /** Overrides made by the user."), view.indexOf("  function toggle(diff:"));
  const body = ts.transpile(override.replaceAll("export function", "function"));
  return Function("$state", "$derived", "own", "displayMemory", `
    let extra = 0;
    const PORTION = 20_000, shown = { hidden: 1 }, foldable = true, pending = 1;
    const diffs = [{ file: { path: "first" } }], fileFolds = undefined, foldPaths = undefined, shut = undefined;
    const startsFolded = () => false;
    ${body}
    return { setAll, fold, isFolded, budget: () => extra, addBudget: () => extra += PORTION };
  `)((value?: unknown) => value, (value: unknown) => value, (record: Record<string, boolean>, path: string) =>
    Object.hasOwn(record, path) ? record[path] : undefined, displayMemory);
}

test("Favorites folds pages before metadata arrives, including after a remount and individual changes", () => {
  const memory = { folds: new Map([["late", false]]) };
  const first = { file: { path: "first" } }, late = { file: { path: "late" } };
  const folds = mountFolds(memory);
  folds.setAll(true);
  assert.equal(folds.isFolded(late), true);
  folds.fold("first", false);
  const restored = mountFolds(memory);
  assert.equal(restored.isFolded(first), false);
  assert.equal(restored.isFolded(late), true);
  restored.setAll(false);
  assert.equal(mountFolds(memory).isFolded(late), false);
});

test("bulk folds apply to incoming files and only collapse resets the rendering budget", () => {
  const folds = mountFolds();
  const incoming = { file: { path: "constructor" } };
  folds.setAll(true);
  assert.equal(folds.isFolded(incoming), true);
  folds.fold("constructor", false);
  assert.equal(folds.isFolded(incoming), false);
  folds.setAll(false);
  folds.setAll(false);
  assert.equal(folds.budget(), 0);
  folds.addBudget();
  folds.setAll(false);
  assert.equal(folds.budget(), 20_000);
  folds.setAll(true);
  assert.equal(folds.budget(), 0);
  assert.equal(folds.isFolded(incoming), true);
});

test("switching from one file to all changes resets folding and budget but keeps file state", (t) => {
  const view = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
  const identity = view.slice(view.indexOf("  const viewKey"), view.indexOf("  const items"));
  const reset = view.slice(view.indexOf("  $effect.pre(() => {\n    const key = viewKey"), view.indexOf("  $effect.pre(retainContexts)"));
  const source = ts.transpile(`
    function mount() {
      const nav = { repo: "repo" }, commit = "commit", side = "unstaged", working = true, displayMemory = undefined;
      const first = { file: { path: "first" } }, second = { file: { path: "second" } };
      let diffs = $state.raw([first]), foldable = $state(false);
      let folded = $state({}), allFolded = $state(undefined), extra = $state(0);
      let full = $state.raw(new Map()), showEol = $state({}), showCode = $state({});
      ${identity}
      ${reset}
      return {
        seed: () => {
          extra = 20_000;
          folded = { first: true };
          allFolded = true;
          full = new Map([[first, first]]);
          showEol = { first: true };
          showCode = { first: true };
        },
        showAll: () => { foldable = true; diffs = [first, second]; },
        state: () => ({ viewKey, extra, folded: { ...folded }, allFolded, full: full.has(first), eol: showEol.first, code: showCode.first }),
      };
    }
  `, { target: ts.ScriptTarget.ES2022 });
  const compiled = compileModule(source, { filename: "diffFoldState.svelte.js", generate: "client" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const mount = Function("$", "untrack", `${compiled}; return mount;`)(runtime, runtime.untrack);
  let state!: ReturnType<typeof mount>;
  t.after(runtime.effect_root(() => { state = mount(); }));
  runtime.flush();
  state.seed();
  const { viewKey } = state.state();
  state.showAll();
  runtime.flush();
  assert.deepEqual(state.state(), { viewKey, extra: 0, folded: {}, allFolded: undefined, full: true, eol: true, code: true });
});

test("diff headings always show All Changes, section headers, and FoldAll buttons", () => {
  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  const commitPanel = fs.readFileSync(new URL("../src/lib/CommitChanges.svelte", import.meta.url), "utf8");
  const changesDiff = fs.readFileSync(new URL("../src/lib/ChangesDiff.svelte", import.meta.url), "utf8");

  assert.doesNotMatch(changesPanel, /\bonlySection\b/);
  assert.doesNotMatch(changesPanel, /section-head[^"]*diff-toolbar/);
  assert.doesNotMatch(changesPanel, /diffs\.length\s*,\s*0\)\s*>\s*1/);
  assert.match(changesPanel, /<DiffSectionHeading[\s\S]*label="All Changes"/);
  assert.match(changesPanel, /<FoldAll\s+onFold=\{foldAllSections\}/);

  assert.match(commitPanel, /<DiffSectionHeading[\s\S]*label="All Changes"/);
  assert.doesNotMatch(commitPanel, /labelClass/);
  assert.doesNotMatch(commitPanel, /shownDiffs\.length\s*>\s*1/);
  assert.match(commitPanel, /<FoldAll\s+onFold=/);

  assert.match(changesDiff, /<DiffSectionHeading/);
  assert.doesNotMatch(changesDiff, /diffs\.length\s*>\s*1/);
  assert.match(changesDiff, /<FoldAll\s+onFold=\{setAll\}/);

  for (const source of [changesPanel, commitPanel, changesDiff]) {
    const headings = source.match(/<DiffSectionHeading[\s\S]*?<\/DiffSectionHeading>/g) ?? [];
    assert.ok(headings.length > 0);
    for (const heading of headings) {
      assert.doesNotMatch(heading, /"file"\s*:\s*"files"/);
    }
  }
});

test("resizing a unified diff skips intrinsic code widths and scopes container queries to context actions", () => {
  const css = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8").split("<style>")[1];
  assert.match(css, /\.no\s*\{[^}]*align-self:\s*start;/, "clickable numbers stay on the first visual line in both layouts");
  assert.match(css, /--gutter: calc\(var\(--no\) \+ var\(--indicator-width, 0px\)\);/);
  assert.match(css, /\.line\s*\{[^}]*grid-template-columns: var\(--no\) var\(--gutter\) minmax\(0, 1fr\);/);
  assert.match(css, /\.line\.picking\s*\{[^}]*grid-template-columns: 24px var\(--no\) var\(--gutter\) minmax\(0, 1fr\);/);
  assert.doesNotMatch(css, /\bheader\s*\{[^}]*container-type:\s*inline-size/);
  assert.match(css, /header:has\(\.context-action\)\s*\{\s*container-type:\s*inline-size;/);
});

test("compact file headers separate expanded files and highlight sticky bars", () => {
  const diffView = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
  const changesDiff = fs.readFileSync(new URL("../src/lib/ChangesDiff.svelte", import.meta.url), "utf8");

  assert.match(diffView, /\.file\.compact\s*\{\s*display:\s*flow-root;\s*\}/);
  assert.match(diffView, /\.file\.compact:first-of-type\s*\{\s*margin-top:\s*var\(--diff-first-file-top,\s*var\(--space-2\)\);\s*\}/);
  assert.match(diffView, /\.file\.compact\s*>\s*header\s*\{\s*padding:\s*0 0 4px;\s*\}/);
  assert.match(diffView, /\.file\.compact\.next-file\s*\{\s*padding-bottom:\s*0;\s*\}/);
  assert.match(diffView, /\.file\.compact:not\(\.shut\):not\(\.next-file\)\s*\{\s*padding-bottom:\s*var\(--diff-last-file-bottom,\s*var\(--space-4\)\);\s*\}/);
  assert.match(diffView, /\.file\.compact\.next-file:not\(\.shut\)\s*\{\s*margin-bottom:\s*14px;\s*\}/);
  assert.match(diffView, /\.file\.shut\s*>\s*header\s*\{[^}]*position:\s*relative;/,
    "A collapsed header scrolls with the file list");
  assert.match(diffView, /<header\s+class=\{\{ "background-sticky": !isShut,/,
    "Only expanded headers need a copy of the window background to cover scrolling code");
  assert.doesNotMatch(diffView, /:has\(\+ \.file\.compact\)/);
  assert.match(diffView, /\.bar\s*\{[\s\S]*--diff-bar-fill[\s\S]*border-radius:\s*9px;[\s\S]*inset 0 0 0 1px color-mix\(in srgb, var\(--lane\) var\(--diff-bar-border\), transparent\)/);
  assert.doesNotMatch(diffView, /inset 3px 0 0/);
  assert.doesNotMatch(diffView, /linear-gradient\(to right/);
  assert.match(diffView, /\.file\.shut\s*>\s*header \.bar\s*\{[\s\S]*--diff-bar-shut-fill[\s\S]*--diff-bar-shut-border/);
  assert.match(diffView, /\.file\.shut\s*>\s*header \.bar \.path\s*\{[\s\S]*--diff-bar-shut-text/);
  assert.match(diffView, /\.file\.shut\s*>\s*header \.bar \.chevron\s*\{\s*opacity:\s*0\.72;\s*\}/);
  assert.doesNotMatch(diffView, /--bar-fg/);
  assert.match(diffView, /\.file:global\(\[data-stuck\]\)\s*>\s*header \.bar\s*\{[\s\S]*--diff-bar-stuck-fill[\s\S]*--diff-bar-stuck-border[\s\S]*var\(--diff-sticky-shadow\)/);
  assert.match(diffView, /\.toggle\.on\s*\{[\s\S]*color-mix\(in srgb, var\(--text\) 2%, var\(--win\)\)/);
  assert.match(diffView, /:global\(:root\[data-theme="dark"\]\)\s*\.toggle\.on\s*\{[\s\S]*color-mix\(in srgb, var\(--text\) 19%, var\(--win\)\)/);
  assert.match(diffView, /:global\(:root\[data-contrast="more"\]\)\s*\.toggle\.on\s*\{[\s\S]*inset 0 0 0 1\.5px var\(--text\)/);
  assert.match(changesDiff, /\.hunk\s*\{[\s\S]*margin:\s*var\(--hunk-top,\s*var\(--space-2\)\)\s+0\s+var\(--space-1\);/);

  const appCss = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  assert.match(appCss, /--tint-head:\s*10%;/);
  assert.match(appCss, /--tint-head-border:\s*28%;/);
  assert.match(appCss, /--diff-bar-fill:\s*16%;/);
  assert.match(appCss, /--diff-bar-border:\s*34%;/);
  assert.match(appCss, /--diff-bar-shut-fill:\s*6%;/);
  assert.match(appCss, /--diff-bar-shut-border:\s*17%;/);
  assert.match(appCss, /--diff-bar-shut-text:\s*74%;/);
  assert.match(appCss, /--diff-bar-stuck-fill:\s*20%;/);
  assert.match(appCss, /--diff-bar-stuck-border:\s*40%;/);
  assert.match(appCss, /--diff-bar-hover-wash:\s*8%;/);
  assert.match(appCss, /--diff-bar-press-wash:\s*14%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--tint-head:\s*11%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--tint-head-border:\s*30%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-fill:\s*18%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-border:\s*38%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-shut-fill:\s*7%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-shut-border:\s*20%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-stuck-fill:\s*22%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-stuck-border:\s*44%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-hover-wash:\s*10%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-press-wash:\s*16%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--tint-head-border:\s*42%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--diff-bar-fill:\s*22%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--diff-bar-border:\s*52%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--diff-bar-shut-fill:\s*11%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--diff-bar-shut-border:\s*34%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--diff-bar-shut-text:\s*86%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--diff-bar-stuck-fill:\s*26%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--diff-bar-stuck-border:\s*56%;/);

  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  assert.match(changesPanel, /--diff-first-file-top:\s*6px;/);
  assert.match(changesPanel, /\.section-head\s*\{[\s\S]*padding:\s*0\s+var\(--diff-file-inset\);/);
  assert.match(changesPanel, /\.diff-section:not\(:last-child\)\s*\{\s*--diff-last-file-bottom:\s*1px;\s*\}/);
  assert.match(changesPanel, /\.diff-section\s*\+\s*\.diff-section\s*\{\s*margin-top:\s*5px;\s*\}/);
});

test("highlighted branch elements share --tint-head and --tint-head-border", () => {
  const read = (file: string) => fs.readFileSync(new URL(`../src/lib/${file}`, import.meta.url), "utf8");

  assert.doesNotMatch(read("DiffView.svelte"), /tint\([^)]*"head"\)/);
  const history = read("HistoryList.svelte");
  assert.match(history, /style:--flash=\{tint\(row\.graph\.color,\s*"head"\)\}/);
  assert.match(history, /\.row\.picked\s*\{[\s\S]*var\(--tint-head-border\)/);

  const chain = read("CommitChain.svelte");
  assert.match(chain, /style:fill=\{current \? tint\(color,\s*"head"\) : "var\(--field\)"\}/);
  assert.match(chain, /style:stroke=\{current \|\| worktree \? `color-mix\(in srgb, \$\{lane\(color\)\} var\(--tint-head-border\), transparent\)`/);

  const commitPanel = read("CommitPanel.svelte");
  assert.match(commitPanel, /class="branch"[\s\S]*style:background=\{tint\(color,\s*"head"\)\}[\s\S]*var\(--tint-head-border\)/);
  assert.match(commitPanel, /style:--selection-fill=\{tint\(color,\s*"head"\)\}[\s\S]*var\(--tint-head-border\)/);

  const changesPanel = read("ChangesPanel.svelte");
  assert.match(changesPanel, /class="branch"[\s\S]*style:background=\{tint\(color,\s*"head"\)\}[\s\S]*var\(--tint-head-border\)/);
  assert.match(changesPanel, /style:--selection-fill=\{tint\(color,\s*"head"\)\}[\s\S]*var\(--tint-head-border\)/);

  const sidebar = read("Sidebar.svelte");
  assert.match(sidebar, /sameSidebarRef\(detachedRef, focused\) \? tint\(color,\s*"head"\)/);
  assert.match(sidebar, /selected \|\| lens\.pointedRef === b\.ref\.name \? tint\(b\.color,\s*"head"\)/);
  assert.match(sidebar, /sameSidebarRef\(rb\.ref, focused\) \|\| lens\.pointedRef === rb\.ref\.name \? tint\(rb\.color,\s*"head"\)/);
  assert.match(sidebar, /\.item\.branch-selected\s*\{[\s\S]*var\(--tint-head-border\)/);
});

test("oxbow.diff.boldFileNames controls file name weight while keeping folder paths regular", () => {
  const read = (file: string) => fs.readFileSync(new URL(`../src/lib/${file}`, import.meta.url), "utf8");

  const diffView = read("DiffView.svelte");
  assert.match(diffView, /const boldFileNames = \$derived\(prefs\.get\("oxbow\.diff\.boldFileNames"\)\);/);
  assert.ok(diffView.includes('class={["path", { bold: boldFileNames }]}'));
  assert.match(diffView, /\.path\s*\{[\s\S]*font-weight:\s*400;/);
  assert.match(diffView, /\.path\.bold\s*\{[\s\S]*font-weight:\s*600;/);

  const interDiff = read("InterDiff.svelte");
  assert.match(interDiff, /const boldFileNames = \$derived\(prefs\.get\("oxbow\.diff\.boldFileNames"\)\);/);
  assert.ok(interDiff.includes('class={["file-name", { bold: boldFileNames }]}'));
  assert.match(interDiff, /\.file-name\.bold\s*\{\s*font-weight:\s*600;\s*\}/);

  const pathName = read("PathName.svelte");
  assert.match(pathName, /\.dir\s*\{[\s\S]*font-weight:\s*400;/);
});

test("folding staged paths scans the index once and preserves unrelated choices", () => {
  let reads = 0;
  const files = Array.from({ length: 256 }, (_, i) => ({
    get path() { reads++; return String(i); },
  }));
  const paths = new Set(Array.from({ length: 256 }, (_, i) => String(i + 1)));
  const folds = new Map([["0", false], ["1", false]]);
  foldStagedFiles(folds, files, paths);
  assert.equal(folds.get("0"), false);
  assert.equal(folds.get("1"), true);
  assert.equal(folds.get("255"), true);
  assert.equal(folds.has("256"), false);
  assert.equal(folds.size, files.length);
  assert.ok(reads <= 2 * files.length, `${reads} path reads for ${files.length} files`);
});

test("commit review uses the visible target section", () => {
  const visible = ["Unstaged", "cl:a", "cl:b", "Staged"] as const;
  assert.equal(commitReviewSection(null, visible), "Staged");
  assert.equal(commitReviewSection("a", visible), "cl:a");
  assert.equal(commitReviewSection("b", visible), "cl:b");
  assert.equal(commitReviewSection("hidden", visible), null);
  assert.deepEqual(commitReviewFolds(visible, "cl:a"), { Unstaged: true, "cl:a": true, "cl:b": true, Staged: true });
});

test("needsScrollToSection detects when STAGED heading or body needs scrolling into view", () => {
  const container = { top: 100, bottom: 500 };
  // Heading inside viewport and at least 120px available for body
  assert.equal(needsScrollToSection({ top: 150, bottom: 172 }, { top: 150, bottom: 400 }, container), false);
  // Short section that fits completely
  assert.equal(needsScrollToSection({ top: 430, bottom: 452 }, { top: 430, bottom: 490 }, container), false);
  // Heading scrolled above container top
  assert.equal(needsScrollToSection({ top: 80, bottom: 102 }, { top: 80, bottom: 300 }, container), true);
  // Heading below container bottom
  assert.equal(needsScrollToSection({ top: 510, bottom: 532 }, { top: 510, bottom: 700 }, container), true);
  // Heading barely visible near bottom with insufficient room for body
  assert.equal(needsScrollToSection({ top: 460, bottom: 482 }, { top: 460, bottom: 660 }, container), true);
});

test("ChangesPanel and CommitForm wire file-bar section folding and STAGED commit focus", () => {
  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  const commitForm = fs.readFileSync(new URL("../src/lib/CommitForm.svelte", import.meta.url), "utf8");

  assert.doesNotMatch(changesPanel, /\bsectionShut\b/);
  assert.doesNotMatch(changesPanel, /\{#if sectionOpen\}/);
  assert.match(changesPanel, /expanded=\{anySectionExpanded\}/);
  assert.match(changesPanel, /onToggle=\{foldAllSections\}/);
  assert.match(changesPanel, /sectionDiffs\[key\]\?\.hasExpanded\(\)/);
  assert.match(changesPanel, /onToggle=\{\(fold\) => sectionDiffs\[key\]\?\.setAll\(fold\)\}/);
  assert.match(changesPanel, /<FoldAll\s+onFold=\{foldAllSections\}/);
  assert.match(changesPanel, /onOpen=\{onCommitOpen\}/);
  assert.match(changesPanel, /commitReviewFolds\(/);
  assert.match(changesPanel, /diffTopBehavior\(/);

  assert.match(commitForm, /onOpen\?\.\(\{\s*compact,\s*changelist:\s*target\?\.id\s*\?\?\s*null\s*\}\)/);
});
