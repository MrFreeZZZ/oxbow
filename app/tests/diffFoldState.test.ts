import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import {
  focusStagedSections,
  hasExpandedFile,
  hasOpenSection,
  needsScrollToSection,
  nextFoldAll,
  setAllSectionsShut,
  shouldFocusStagedOnCommit,
  toggleSectionShut,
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

test("diff headings always show All Changes, section headers, and FoldAll buttons", () => {
  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  const commitPanel = fs.readFileSync(new URL("../src/lib/CommitPanel.svelte", import.meta.url), "utf8");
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

test("compact file headers separate expanded files and highlight sticky bars", () => {
  const diffView = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
  const changesDiff = fs.readFileSync(new URL("../src/lib/ChangesDiff.svelte", import.meta.url), "utf8");

  assert.match(diffView, /\.file\.compact\s*\{\s*display:\s*flow-root;\s*\}/);
  assert.match(diffView, /\.file\.compact:first-of-type\s*\{\s*margin-top:\s*var\(--diff-first-file-top,\s*var\(--space-2\)\);\s*\}/);
  assert.match(diffView, /\.file\.compact\s*>\s*header\s*\{\s*padding:\s*0 0 1px;\s*\}/);
  assert.match(diffView, /\.file\.compact:not\(\.shut\)\s*>\s*header\s*\{\s*padding:\s*0 0 3px;\s*\}/);
  assert.match(diffView, /\.file\.compact:has\(\+ \.file\.compact\)\s*\{\s*padding-bottom:\s*0;\s*\}/);
  assert.match(diffView, /\.file\.compact:not\(\.shut\):not\(:has\(\+ \.file\.compact\)\)\s*\{\s*padding-bottom:\s*var\(--diff-last-file-bottom,\s*var\(--space-4\)\);\s*\}/);
  assert.match(diffView, /\.file\.compact:not\(\.shut\):has\(\+ \.file\.compact\)\s*\{\s*margin-bottom:\s*14px;\s*\}/);
  assert.match(diffView, /\.bar\s*\{[\s\S]*--diff-bar-fill[\s\S]*--diff-bar-border[\s\S]*box-shadow:\s*inset 3px 0 0 var\(--lane\);/);
  assert.match(diffView, /\.file\.shut\s*>\s*header \.bar\s*\{[\s\S]*--diff-bar-shut-fill[\s\S]*--diff-bar-shut-border[\s\S]*--diff-bar-shut-stripe/);
  assert.doesNotMatch(diffView, /--bar-fg/);
  assert.match(diffView, /\.file:global\(\[data-stuck\]\)\s*>\s*header \.bar\s*\{[\s\S]*--diff-bar-stuck-fill[\s\S]*var\(--diff-sticky-shadow\)/);
  assert.match(changesDiff, /\.hunk\s*\{[\s\S]*margin:\s*var\(--hunk-top,\s*var\(--space-2\)\)\s+0\s+var\(--space-1\);/);

  const appCss = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  assert.match(appCss, /--tint-head:\s*10%;/);
  assert.match(appCss, /--tint-head-border:\s*28%;/);
  assert.match(appCss, /--diff-bar-fill:\s*var\(--tint-head\);/);
  assert.match(appCss, /--diff-bar-border:\s*var\(--tint-head-border\);/);
  assert.match(appCss, /--diff-bar-shut-fill:\s*4\.5%;/);
  assert.match(appCss, /--diff-bar-shut-border:\s*14%;/);
  assert.match(appCss, /--diff-bar-shut-stripe:\s*45%;/);
  assert.match(appCss, /--diff-bar-stuck-fill:\s*12%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--tint-head:\s*11%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--tint-head-border:\s*30%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-fill:\s*var\(--tint-head\);/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-border:\s*var\(--tint-head-border\);/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-shut-fill:\s*5\.5%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-shut-border:\s*16%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-shut-stripe:\s*45%;/);
  assert.match(appCss, /data-theme="dark"[\s\S]*--diff-bar-stuck-fill:\s*13%;/);
  assert.match(appCss, /data-contrast="more"[\s\S]*--tint-head-border:\s*42%;/);

  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  assert.match(changesPanel, /--diff-first-file-top:\s*6px;/);
  assert.match(changesPanel, /\.section-head\s*\{[\s\S]*padding:\s*0\s+var\(--diff-file-inset\);/);
  assert.match(changesPanel, /\.diff-section:not\(:last-child\)\s*\{\s*--diff-last-file-bottom:\s*1px;\s*\}/);
  assert.match(changesPanel, /\.diff-section\s*\+\s*\.diff-section\s*\{\s*margin-top:\s*5px;\s*\}/);
});

test("highlighted branch elements share --tint-head and --tint-head-border with expanded diff bars", () => {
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
  assert.match(sidebar, /focused === "HEAD" \? tint\(color,\s*"head"\)/);
  assert.match(sidebar, /focused === b\.ref\.name \|\| lens\.pointedRef === b\.ref\.name \? tint\(b\.color,\s*"head"\)/);
  assert.match(sidebar, /focused === rb\.ref\.name \|\| lens\.pointedRef === rb\.ref\.name \? tint\(rb\.color,\s*"head"\)/);
  assert.match(sidebar, /\.item\.branch-selected\s*\{[\s\S]*var\(--tint-head-border\)/);
});

test("oxbow.diff.boldFileNames controls file name weight while keeping folder paths regular", () => {
  const read = (file: string) => fs.readFileSync(new URL(`../src/lib/${file}`, import.meta.url), "utf8");

  const diffView = read("DiffView.svelte");
  assert.match(diffView, /const boldFileNames = \$derived\(prefs\.get\("oxbow\.diff\.boldFileNames"\)\);/);
  assert.match(diffView, /class="path" class:bold=\{boldFileNames\}/);
  assert.match(diffView, /\.path\s*\{[\s\S]*font-weight:\s*400;/);
  assert.match(diffView, /\.path\.bold\s*\{[\s\S]*font-weight:\s*600;/);

  const interDiff = read("InterDiff.svelte");
  assert.match(interDiff, /const boldFileNames = \$derived\(prefs\.get\("oxbow\.diff\.boldFileNames"\)\);/);
  assert.match(interDiff, /class="file-name" class:bold=\{boldFileNames\}/);
  assert.match(interDiff, /\.file-name\.bold\s*\{\s*font-weight:\s*600;\s*\}/);

  const pathName = read("PathName.svelte");
  assert.match(pathName, /\.dir\s*\{[\s\S]*font-weight:\s*400;/);
});

test("diff section folding helpers track open sections without mutating input", () => {
  assert.equal(hasOpenSection([], {}), false);
  assert.equal(hasOpenSection(["Unstaged", "Staged"], {}), true);
  assert.equal(hasOpenSection(["Unstaged", "Staged"], { Unstaged: true }), true);
  assert.equal(hasOpenSection(["Unstaged", "Staged"], { Unstaged: true, Staged: true }), false);

  const initial = { Unstaged: false };
  const toggled = toggleSectionShut(initial, "Untracked", true);
  assert.deepEqual(initial, { Unstaged: false });
  assert.deepEqual(toggled, { Unstaged: false, Untracked: true });

  const allShut = setAllSectionsShut(["Unstaged", "Untracked"], toggled, true);
  assert.deepEqual(toggled, { Unstaged: false, Untracked: true });
  assert.deepEqual(allShut, { Unstaged: true, Untracked: true });

  const allOpen = setAllSectionsShut(["Unstaged", "Untracked"], allShut, false);
  assert.deepEqual(allOpen, { Unstaged: false, Untracked: false });
});

test("shouldFocusStagedOnCommit requires compact mode, staged target, and visible Staged section", () => {
  assert.equal(
    shouldFocusStagedOnCommit({ compact: true, hasChangelistTarget: false, visible: ["Unstaged", "Staged"] }),
    true,
  );
  assert.equal(
    shouldFocusStagedOnCommit({ compact: false, hasChangelistTarget: false, visible: ["Unstaged", "Staged"] }),
    false,
  );
  assert.equal(
    shouldFocusStagedOnCommit({ compact: true, hasChangelistTarget: true, visible: ["Unstaged", "Staged"] }),
    false,
  );
  assert.equal(
    shouldFocusStagedOnCommit({ compact: true, hasChangelistTarget: false, visible: ["Unstaged", "Untracked"] }),
    false,
  );
});

test("focusStagedSections collapses other sections and opens Staged without mutating input", () => {
  const before = { Staged: true, Untracked: false };
  const after = focusStagedSections(["Conflicted", "Unstaged", "Untracked", "Staged"], before);
  assert.deepEqual(before, { Staged: true, Untracked: false });
  assert.deepEqual(after, {
    Conflicted: true,
    Unstaged: true,
    Untracked: true,
    Staged: false,
  });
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

test("ChangesPanel and CommitForm wire whole-section folding and STAGED commit focus", () => {
  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  const commitForm = fs.readFileSync(new URL("../src/lib/CommitForm.svelte", import.meta.url), "utf8");

  assert.match(changesPanel, /onToggle=\{toggleAllSections\}/);
  assert.match(changesPanel, /<FoldAll\s+onFold=\{foldAllSections\}/);
  assert.match(changesPanel, /\{#if sectionOpen\}[\s\S]*?<ChangesDiff/);
  assert.match(changesPanel, /onOpen=\{onCommitOpen\}/);
  assert.match(changesPanel, /diffTopBehavior\(/);

  assert.match(commitForm, /onOpen\?\.\(\{\s*compact,\s*changelist:\s*target\?\.id\s*\?\?\s*null\s*\}\)/);
});
