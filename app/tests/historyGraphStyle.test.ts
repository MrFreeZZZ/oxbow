import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { commitBranch, GRAPH_FIRST_LANE_X, graphPaths, historyLabels, maxPassingColumn } from "../src/lib/graph.ts";
import { commitTimeTooltip, fullDate, historyDayGroup, historyDayLayout, historyRowTime, isAutoTag } from "../src/lib/format.ts";
import type { History, Label } from "../src/lib/types.ts";

const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), "utf8");

test("History puts the run link immediately after Summary, outside the commit chain", () => {
  const panel = read("../src/lib/CommitPanel.svelte");
  const actions = panel.match(/<div class="commit-actions">([\s\S]*?)<\/div>/)?.[1] ?? "";
  assert.match(actions, /Summary\s*<\/button>\s*\{@render ciLink\?\.\(\)\}/);
  assert.match(panel, /<div class="head-chain">\s*<CommitChain /);
});

test("History pairs only matching branch tips on this commit and keeps other remotes", () => {
  const local: Label = { kind: "local", name: "feature/ui", head: true, color: 2 };
  const remote: Label = { ...local, kind: "remote", name: "origin/feature/ui", head: false };
  const fork = { ...remote, name: "team/fork/feature/ui" };
  const tag: Label = { ...local, kind: "tag", head: false };
  const remotes = ["origin", "team/fork"];
  const pair = { ...local, pairedRemote: remote.name };
  assert.deepEqual(historyLabels([local, remote, fork, tag], remotes), [pair, fork, tag]);
  assert.deepEqual(historyLabels([local, fork], remotes), [{ ...local, pairedRemote: fork.name }]);
  assert.equal(historyLabels([local, { ...remote, name: "origin/ui" }], remotes).length, 2);
  assert.deepEqual(commitBranch([local, remote], local.name, remotes), pair);
  assert.equal(commitBranch([local], local.name, remotes), local);
  assert.equal(commitBranch([remote, tag], local.name, remotes), remote);
  assert.equal(commitBranch([remote], remote.name, []), remote);
  assert.equal(commitBranch([remote], "unrelated", remotes), undefined);
  assert.equal(commitBranch([tag], local.name, remotes), undefined);
  assert.equal(commitBranch([], local.name, remotes), undefined);
});

function makeHistory(rows: { column: number; segments?: { from: number; to: number }[] }[], runs: { first: number; last: number; column: number }[] = []): History {
  return {
    rows: rows.map((row, index) => ({
      id: `c${index}`,
      summary: `Commit ${index}`,
      author: { name: "A", email: "a@example.com" },
      time: index,
      parents: [],
      labels: [],
      graph: {
        column: row.column,
        color: row.column,
        segments: (row.segments ?? []).map((s) => ({ from: s.from, to: s.to, color: s.from })),
      },
    })),
    runs: runs.map((r) => ({ ...r, color: r.column })),
    leadIns: [],
    lanes: 4,
    head: { branch: "main", detached: false },
    trunk: "main",
    loaded: rows.length,
    truncated: false,
    submodules: [],
  } as unknown as History;
}

test("GRAPH_FIRST_LANE_X stays 20 and maxPassingColumn follows lanes alongside an expanded commit", () => {
  assert.equal(GRAPH_FIRST_LANE_X, 20);
  const history = makeHistory(
    [
      { column: 0, segments: [{ from: 0, to: 0 }] },
      { column: 1, segments: [{ from: 1, to: 1 }, { from: 3, to: 1 }] },
      { column: 2, segments: [{ from: 2, to: 2 }] },
    ],
    [
      { first: 0, last: 2, column: 2 },
    ],
  );
  // Row 0 sits at column 0 while run column 2 passes beside it.
  assert.equal(maxPassingColumn(history, 0, 0), 2);
  // Row 1 sits at column 1 while own segment exits from column 3.
  assert.equal(maxPassingColumn(history, 1, 1), 3);
  // Row 2 sits at column 2 with no further lanes to the right.
  assert.equal(maxPassingColumn(history, 2, 2), 2);
});

test("one solid path passes neighbouring commits, day dividers and expanded files into a bend", () => {
  const side = { from: 2, to: 2, color: 7, thick: false, dashed: false, opacity: 1 };
  const other = { ...side, from: 0, to: 0, color: 3 };
  const paths = graphPaths([
    { column: 2, y: 60, outgoingY: 60, nextY: 108, segments: [side] },
    { column: 0, y: 108, outgoingY: 108, nextY: 186, segments: [side, other] },
    { column: 0, y: 186, outgoingY: 286, nextY: 334, segments: [other, { ...side, to: 1 }] },
  ], col => 20 + 18 * col);
  assert.deepEqual(paths.flat().map(p => p.d), [
    "M56 60V108V186V286C56 310 38 310 38 334",
    "M20 108V186",
    "M20 286V334",
  ]);
});

test("graph paths stop at their own nodes, missing edges, dashes and style changes", () => {
  const edge = { from: 1, to: 1, color: 2, thick: true, dashed: false, opacity: 1 };
  const row = { column: 0, y: 0, outgoingY: 0, nextY: 30, segments: [edge] };
  const next = { ...row, y: 30, outgoingY: 30, nextY: 60 };
  const x = (n: number) => n;
  for (const style of [{ color: 0 }, { thick: false }, { opacity: 0.3 }, { dashed: true }]) {
    assert.equal(graphPaths([row, { ...next, segments: [{ ...edge, ...style }] }], x).flat().length, 2);
  }
  const dashed = [{ ...edge, dashed: true }];
  assert.equal(graphPaths([{ ...row, segments: dashed }, { ...next, segments: dashed }], x).flat().length, 2);
  assert.equal(graphPaths([row, { ...next, column: 1 }], x).flat().length, 2);
  assert.equal(graphPaths([row, { ...next, segments: [] }, { ...row, y: 60, outgoingY: 60, nextY: 90 }], x).flat().length, 2);
});

test("the commit mask covers vertical lines even when the path group's bounding box has zero width", () => {
  const historyList = read("../src/lib/HistoryList.svelte");
  assert.match(historyList, /<mask id=\{maskId\} maskUnits="userSpaceOnUse"/);
  assert.match(historyList, /<g mask=\{`url\(#\$\{maskId\}\)`\}>/);
});

test("FileLineCounts trims zeros only when requested and styles additions/deletions by class", () => {
  const counts = read("../src/lib/FileLineCounts.svelte");
  assert.match(counts, /let \{ add, del, trimZero = false \}/);
  assert.match(counts, /\{#if !trimZero \|\| add > 0\}<span class="add">\+\{add\}<\/span>\{\/if\}/);
  assert.match(counts, /\{#if \(!trimZero \|\| add > 0\) && \(!trimZero \|\| del > 0\)\}\{" "\}\{\/if\}/);
  assert.match(counts, /\{#if !trimZero \|\| del > 0\}<span class="del">−\{del\}<\/span>\{\/if\}/);
  assert.match(counts, /\.file-line-counts > \.add\b/);
  assert.match(counts, /\.file-line-counts > \.del\b/);

  const badge = read("../src/lib/FileBadge.svelte");
  assert.match(badge, /trimZero = false/);
  assert.match(badge, /<FileLineCounts add=\{file\.additions\} del=\{file\.deletions\} \{trimZero\} \/>/);

  const commitPanel = read("../src/lib/CommitPanel.svelte");
  assert.equal(commitPanel.includes("<FileBadge "), false, "standalone commit rows must also trim zero counts");
  assert.match(commitPanel, /<FileLineCounts add=\{totals.add\} del=\{totals.del\} \/>/);
  assert.match(read("../src/lib/FileListRow.svelte"), /trimZero=\{fileListDefaults.trimZero\}/);
  for (const screen of ["StashFiles", "CompareFiles", "CommitPanel", "ComparisonDiffPane"]) {
    assert.match(read("../src/lib/" + screen + ".svelte"), /<FileListRow [^>]*\bchange=/);
  }

  // Working-copy rows also opt into trimming. The overview keeps both totals.
  const changesRow = read("../src/lib/ChangesFileRow.svelte");
  assert.match(changesRow, /trimZero=\{fileListDefaults.trimZero\}/);
  assert.doesNotMatch(read("../src/lib/ChangesPanel.svelte"), /trimZero/);
});

test("Pearl surfaces stay unified across tabs and selected files", () => {
  const css = read("../src/app.css");
  for (const [token, expectedCount] of [
    ["--history-cap-fill", 2],
    ["--history-cap-border", 3],
    ["--history-cap-active-fill", 2],
    ["--history-cap-active-border", 3],
    ["--history-cap-head-wash", 2],
  ] as const) {
    const count = css.split(token).length - 1;
    assert.ok(count >= expectedCount, `expected >= ${expectedCount} definitions for ${token}, got ${count}`);
  }

  const tabs = read("../src/lib/RepoTabStrip.svelte");
  const picker = read("../src/lib/favorites/FavoritesView.svelte");
  const surface = css.match(/\.repo-tab-surface\s*\{[^}]+\}/)?.[0] ?? "";
  for (const consumer of [tabs, picker]) {
    assert.ok(consumer.includes("repo-tab-surface"));
    for (const token of ["--active-tab-fill", "--active-tab-shadow", "--active-tab-name"]) {
      assert.ok(consumer.includes(`var(${token})`));
    }
  }
  const diffList = read("../src/diff-list.css");
  for (const token of ["--pearl-base", "--pearl-sheen", "--pearl-shadow"]) {
    assert.ok(css.includes(token + ":"));
    assert.ok(surface.includes(`var(${token})`));
    assert.ok(diffList.includes(`var(${token})`));
  }
  const stashList = read("../src/lib/StashList.svelte");
  assert.ok(stashList.includes('class={{ "expanded-capsule": open,'));
  assert.ok(read("../src/lib/StashFiles.svelte").includes('<FileList variant="stash"'));
  assert.ok(read("../src/lib/FileList.svelte").includes('class={["file-list history-inline-files",'));
  assert.doesNotMatch(diffList, /\.history-file-guide/);

  const inlineSection = diffList.slice(diffList.indexOf(".history-inline-files {"));
  assert.doesNotMatch(inlineSection, /\[aria-current="true"\]:focus/, "Clicking an inline file must not add an extra focus ring");
  assert.doesNotMatch(inlineSection, /outline:\s*2px solid var\(--accent\)/, "Keyboard focus uses a subtle 1px neutral inset rim");
  assert.ok(inlineSection.includes("inset 0 0 0 1px color-mix(in srgb, var(--text) 36%, transparent)"));
  assert.match(inlineSection, /\.history-inline-files \.diff-list-file > button\.name\.diff-list-row-control::after\s*\{\s*content:\s*none;\s*\}/);

  const historyList = read("../src/lib/HistoryList.svelte");
  assert.match(historyList, /return GRAPH_FIRST_LANE_X - PAD_LEFT \+ LANE \* lanes \+ 13;/);
  assert.ok(historyList.includes('class={["day-divider", { pinned: scrollTop > start }]}'));
  assert.match(historyList, /class="time-col meta-time"/);
  assert.ok(historyList.includes("compact || row.worktree?.unknown ? undefined : row.worktree?.files ?? fileCounts.get(row.id)"));
  const action = historyList.match(/<button [^>]*class="open-changes bar-button"[\s\S]*?<\/button>/)?.[0] ?? "";
  assert.match(historyList, /<LucideIcon name="file" symbolId=\{fileIcon\}/);
  assert.match(action, /class="file-count"[\s\S]*?\{count\}[\s\S]*?<use href=\{"#" \+ fileIcon\}/);
  assert.match(action, /class="diff-symbol"/);
  assert.ok(historyList.includes('"auto-tag": isAutoTag(label.name)'));
  assert.match(historyList, /function isMilestone\(/);
  assert.match(historyList, /\{#if d\.maskR > 0\}/);
});

test("History layers the open file menu above the newest commit button and date strip", () => {
  const historyList = read("../src/lib/HistoryList.svelte");
  const files = historyList.match(/\.inline-files\s*\{[^}]*z-index:\s*(\d+)/);
  const menu = historyList.match(/\.inline-files:has\(:global\(\[role="menu"\]\)\)\s*\{[^}]*z-index:\s*(\d+)/);
  const button = historyList.match(/\.top\s*\{[^}]*z-index:\s*(\d+)/);
  const divider = historyList.match(/\.day-divider\s*\{[^}]*z-index:\s*(\d+)/);
  assert.ok(button && divider && Number(button[1]) > Number(divider[1]));
  assert.ok(files && Number(files[1]) < Number(divider[1]));
  assert.ok(menu && Number(menu[1]) > Number(button[1]));
});

test("History day grouping, compact row time, and auto-tag detection work consistently", () => {
  const noonToday = Math.floor(new Date(2026, 11, 18, 15, 30, 0).getTime() / 1000);
  const fiftyMinAgo = noonToday - 50 * 60;
  const yesterdayEvening = Math.floor(new Date(2026, 11, 17, 22, 54, 0).getTime() / 1000);
  const twoDaysAgo = Math.floor(new Date(2026, 11, 16, 14, 10, 0).getTime() / 1000);

  const russian = new Intl.DateTimeFormat().resolvedOptions().locale.startsWith("ru");
  for (const seconds of [fiftyMinAgo, yesterdayEvening, twoDaysAgo, new Date(2025, 11, 18, 12).getTime() / 1000]) {
    const date = new Date(seconds * 1000);
    const expected = russian
      ? `${date.getDate()} декабря ${date.getFullYear()}`
      : date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
    assert.equal(historyDayGroup(seconds).label, expected);
  }
  const expectedTime = (sec: number) => new Date(sec * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  assert.equal(historyRowTime(fiftyMinAgo), expectedTime(fiftyMinAgo));
  assert.equal(historyRowTime(yesterdayEvening), expectedTime(yesterdayEvening));
  assert.equal(historyRowTime(twoDaysAgo), expectedTime(twoDaysAgo));

  assert.equal(isAutoTag("v2026.12.0"), false);
  assert.equal(isAutoTag("v1.0.0-rc1"), false);
  assert.equal(isAutoTag("preview-c0c275c5d0e15afd"), true);
  assert.equal(isAutoTag("nightly-20261218"), true);
  assert.equal(isAutoTag("release-candidate-long-name"), true);
});

test("History keeps distinct day dividers when author dates return to an earlier group", () => {
  const rows = [18, 18, 17, 18].map((day, i) => ({
    id: `c${i}`, time: new Date(2026, 11, day, 12).getTime() / 1000, authorName: "A", worktree: null,
  }));
  const { headers, sameAuthorAsPrev } = historyDayLayout(rows, false, false, "2026-11-19");
  assert.deepEqual(headers.map(h => h.index), [0, 2, 3]);
  assert.deepEqual(headers.map(h => h.height), [30, 30, 30]);
  assert.equal(headers[0].label, headers[2].label);
  assert.equal(new Set(headers.map(h => h.key)).size, headers.length);
  assert.deepEqual(sameAuthorAsPrev, [false, true, false, false]);
});

test("today has no strip and interrupts an earlier pinned date wherever it occurs", () => {
  const rows = [19, 19, 18, 19, 18, 17, 19].map((day, i) => ({
    id: String(i), time: new Date(2026, 11, day, 0, 5).getTime() / 1000, authorName: "A", worktree: null,
  }));
  const { headers, sameAuthorAsPrev } = historyDayLayout(rows, false, false, "2026-11-19");
  assert.deepEqual(headers.map(h => [h.index, h.end, h.height]), [[2, 3, 30], [4, 5, 30], [5, 6, 30]]);
  assert.deepEqual(sameAuthorAsPrev, [false, true, false, false, false, false, false]);
  assert.deepEqual(historyDayLayout(rows.slice(0, 2), false, false, "2026-11-19").headers, []);
  assert.deepEqual(historyDayLayout(rows, false, false, "2026-11-20").headers.map(h => h.index), [0, 2, 3, 4, 5, 6]);
});

test("History and commit details share the local day across midnight", () => {
  const local = new Date(2026, 11, 18, 0, 5, 40);
  const seconds = local.getTime() / 1000;
  const date = local.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
  const time = local.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  assert.equal(historyDayGroup(seconds).key, "2026-11-18");
  assert.equal(historyRowTime(seconds), time);
  assert.equal(fullDate(seconds), `${date}, ${time}`);
  assert.equal(commitTimeTooltip(seconds, seconds + 23 * 3600), `23 hr ago (${date}, ${time})`);
  assert.equal(commitTimeTooltip(seconds, seconds + 86400), `1 day ago (${date}, ${time})`);
});
