import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { hasExpandedFile, nextFoldAll } from "../src/lib/diffFoldState.ts";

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

  assert.match(commitPanel, /<DiffSectionHeading[\s\S]*label="All Changes"[\s\S]*labelClass="gtitle"/);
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
  assert.match(diffView, /\.bar\s*\{[\s\S]*box-shadow:\s*inset 3px 0 0 var\(--lane\);/);
  assert.match(diffView, /\.file:global\(\[data-stuck\]\)\s*>\s*header \.bar\s*\{[\s\S]*var\(--diff-sticky-shadow\)/);
  assert.match(changesDiff, /\.hunk\s*\{[\s\S]*margin:\s*var\(--hunk-top,\s*var\(--space-2\)\)\s+0\s+var\(--space-1\);/);

  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  assert.match(changesPanel, /--diff-first-file-top:\s*6px;/);
  assert.match(changesPanel, /\.section-head\s*\{[\s\S]*padding:\s*0\s+var\(--diff-file-inset\);/);
  assert.match(changesPanel, /\.diff-section:not\(:last-child\)\s*\{\s*--diff-last-file-bottom:\s*1px;\s*\}/);
  assert.match(changesPanel, /\.diff-section\s*\+\s*\.diff-section\s*\{\s*margin-top:\s*5px;\s*\}/);
});

test("highlighted branch elements share the head tint strength with file headers", () => {
  const read = (file: string) => fs.readFileSync(new URL(`../src/lib/${file}`, import.meta.url), "utf8");

  assert.match(read("DiffView.svelte"), /style:background=\{tint\(color,\s*"head"\)\}/);
  assert.match(read("HistoryList.svelte"), /style:--flash=\{tint\(row\.graph\.color,\s*"head"\)\}/);
  assert.match(read("CommitChain.svelte"), /style:fill=\{current \? tint\(color,\s*"head"\) : "var\(--field\)"\}/);
  assert.match(read("CommitPanel.svelte"), /class="branch"[\s\S]*style:background=\{tint\(color,\s*"head"\)\}/);
  assert.match(read("CommitPanel.svelte"), /style:--selection-fill=\{tint\(color,\s*"head"\)\}/);
  assert.match(read("ChangesPanel.svelte"), /class="branch"[\s\S]*style:background=\{tint\(color,\s*"head"\)\}/);
  assert.match(read("ChangesPanel.svelte"), /style:--selection-fill=\{tint\(color,\s*"head"\)\}/);

  const sidebar = read("Sidebar.svelte");
  assert.match(sidebar, /focused === "HEAD" \? tint\(color,\s*"head"\)/);
  assert.match(sidebar, /focused === b\.ref\.name \|\| lens\.pointedRef === b\.ref\.name \? tint\(b\.color,\s*"head"\)/);
  assert.match(sidebar, /focused === rb\.ref\.name \|\| lens\.pointedRef === rb\.ref\.name \? tint\(rb\.color,\s*"head"\)/);
});
