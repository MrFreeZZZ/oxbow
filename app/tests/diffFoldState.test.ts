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

test("compact file headers keep uniform 1px spacing when expanded and during sticky scroll", () => {
  const diffView = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
  const changesDiff = fs.readFileSync(new URL("../src/lib/ChangesDiff.svelte", import.meta.url), "utf8");

  assert.match(diffView, /\.file\.compact\s*\{\s*display:\s*flow-root;\s*\}/);
  assert.match(diffView, /\.file\.compact:first-of-type\s*\{\s*margin-top:\s*var\(--diff-first-file-top,\s*var\(--space-2\)\);\s*\}/);
  assert.match(diffView, /\.file\.compact\s*>\s*header\s*\{\s*padding:\s*0 0 1px;\s*\}/);
  assert.match(diffView, /\.file\.compact:has\(\+ \.file\.compact\)\s*\{\s*padding-bottom:\s*0;\s*\}/);
  assert.match(diffView, /\.file\.compact:not\(\.shut\):not\(:has\(\+ \.file\.compact\)\)\s*\{\s*padding-bottom:\s*var\(--diff-last-file-bottom,\s*var\(--space-4\)\);\s*\}/);
  assert.match(diffView, /\.file\.compact:has\(\+ \.file\.compact\)\s*>\s*:global\(:last-child:not\(header\)\)\s*\{\s*margin-bottom:\s*1px;\s*\}/);
  assert.match(changesDiff, /\.hunk\s*\{[\s\S]*margin:\s*var\(--hunk-top,\s*var\(--space-2\)\)\s+0\s+var\(--space-1\);/);

  const changesPanel = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  assert.match(changesPanel, /--diff-first-file-top:\s*6px;/);
  assert.match(changesPanel, /\.section-head\s*\{[\s\S]*padding:\s*0\s+var\(--diff-file-inset\);/);
  assert.match(changesPanel, /\.diff-section:not\(:last-child\)\s*\{\s*--diff-last-file-bottom:\s*1px;\s*\}/);
  assert.match(changesPanel, /\.diff-section\s*\+\s*\.diff-section\s*\{\s*margin-top:\s*5px;\s*\}/);
});
