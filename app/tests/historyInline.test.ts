import assert from "node:assert/strict";
import { test } from "node:test";
import { historyIndexAt, historyPosition, historyRowTop, historyScrollTop, newNavigationTrail, recordPlace } from "../src/lib/backStack.ts";
import { fileListDefaults } from "../src/lib/fileListSettings.ts";
import {
  HISTORY_TITLE_GAP, historyTitleVisible, historyFileGeometry, historyFileHeight, historyFileAt, historyFileIndex, historyFileOffsets, historyFileTop,
  registerHistoryFiles, revealHistoryFile, type HistoryFileRow, type HistoryFilesViewport,
} from "../src/lib/historyFiles.ts";

test("the pinned title replaces the filter at the same height and leaves with the list", () => {
  const top = 100, bottom = 700;
  const filterTop = top + fileListDefaults.filterPaddingTop;
  assert.equal(HISTORY_TITLE_GAP, 13);
  for (const day of [0, 30]) {
    const pinned = (scroll: number) => historyTitleVisible(top, bottom, scroll + day);
    const start = filterTop - day - HISTORY_TITLE_GAP;
    assert.equal(pinned(start - 1), false);
    assert.equal(pinned(start), true);
    assert.equal(pinned(bottom - day - HISTORY_TITLE_GAP - 1), true);
    assert.equal(pinned(bottom - day - HISTORY_TITLE_GAP), false);
  }
});

test("the index of a focused file is validated against the current rows", () => {
  const rows = [{ key: "folder" }, { key: "selected" }, { key: "next" }];
  const position = { key: "selected", index: 1 };
  assert.equal(historyFileIndex(rows, position), 1);
  assert.equal(historyFileIndex(rows.slice(1), position), 0);
  assert.equal(historyFileIndex(rows.slice(2), position), -1);
});

test("revealing an indexed file reads only that row and uses the viewport's row height", () => {
  const rows = [{ key: "folder" }, { key: "selected" }, { key: "next" }] as HistoryFileRow[];
  rows.findIndex = () => { throw new Error("An indexed row should not scan the block"); };
  const node = { getBoundingClientRect: () => ({ top: 100 }), scrollTop: 16 } as HTMLDivElement;
  const block = { getBoundingClientRect: () => ({ top: 124 }) } as HTMLElement;
  const view: HistoryFilesViewport = {
    node, top: 16, height: 100, layout: null, rowHeight: 34, scrollTo() {},
    lists: new Map([[block, { rows: () => rows, top: () => 40 }]]),
  };
  assert.equal(historyFileTop(view, "selected", { block, index: 1 }), 75);
});

test("mixed search rows use the same offsets for paging, anchors and keyboard reveal", () => {
  const rows = ["dir", "a:1", "a:2", "sub", "b:2"].map(key => ({ key }));
  const offsets = historyFileOffsets(rows, row => row.key.includes(":") ? 44 : 24);
  assert.deepEqual(offsets, [0, 25, 70, 115, 140, 185]);
  assert.equal(historyFileHeight(rows.length, 45, offsets), 184);
  const node = { getBoundingClientRect: () => ({ top: 100 }), scrollTop: 0 } as HTMLDivElement;
  const block = { getBoundingClientRect: () => ({ top: 110 }) } as HTMLElement;
  const view: HistoryFilesViewport = {
    node, top: 0, height: 100, layout: null, scrollPadding: 0,
    scrollTo(top) { this.top = top; },
    lists: new Map([[block, { rows: () => rows, top: () => 10, offsets: () => offsets }]]),
  };
  assert.equal(historyFileAt(view, 9), undefined);
  assert.equal(historyFileAt(view, 78.5)?.key, "a:1");
  assert.equal(historyFileAt(view, 80)?.key, "a:2");
  assert.equal(historyFileAt(view, 193)?.key, "b:2");
  assert.equal(historyFileAt(view, 194), undefined);
  assert.equal(historyFileAt(view, 200, true)?.top, 150);
  assert.equal(historyFileTop(view, "sub"), 125);
  const registration = registerHistoryFiles(node, view);
  revealHistoryFile(node, "b:2", { block, index: 4 });
  assert.equal(view.top, 94);
  revealHistoryFile(node, "a:1", { block, index: 1 });
  assert.equal(view.top, 35);
  registration.destroy();
});

test("paging across a heading can use the nearest cached file and its index", () => {
  const first = {} as HTMLElement;
  const second = {} as HTMLElement;
  const view: HistoryFilesViewport = {
    node: undefined, top: 76, height: 100, layout: null, scrollTo() {},
    lists: new Map([
      [first, { rows: () => [{ key: "a" }], top: () => 40 }],
      [second, { rows: () => [{ key: "b" }, { key: "c" }], top: () => 100 }],
    ]),
  };
  assert.equal(historyFileAt(view, 76), undefined);
  assert.deepEqual(historyFileAt(view, 76, true), { key: "b", top: 100, location: { block: second, index: 0 } });
  assert.deepEqual(historyFileAt(view, 128), { key: "c", top: 125, location: { block: second, index: 1 } });
});

test("the open files occupy one gap in both History row densities", () => {
  const rows = [{ id: "new" }, { id: "open" }, { id: "old" }];
  for (const height of [28, 44]) {
    const gap = { index: 1, height: 301 * 24 };
    const middle = 4 + 2 * height + 150 * 24 + 3;
    assert.equal(historyRowTop(1, height, 4, [gap]), 4 + height);
    assert.equal(historyIndexAt(middle, height, 4, [gap]), 1);
    const anchor = historyPosition(rows, middle, height, 4, [gap], { key: "file", top: middle - 3 });
    assert.deepEqual(anchor, { id: "open", offset: -3, inside: { key: "file", offset: 150 * 24 + 3 } });
    assert.equal(historyScrollTop(anchor!, 1, height, 4, [gap]), middle);
    assert.equal(historyScrollTop(anchor!, 1, height, 4, [gap], middle - 243), middle - 240);
    assert.equal(historyScrollTop(anchor!, 1, height, 4), 4 + height);
    const old = historyRowTop(2, height, 4, [gap]);
    assert.equal(historyIndexAt(old, height, 4, [gap]), 2);
    assert.deepEqual(historyPosition(rows, old + 2, height, 4, [gap]), { id: "old", offset: -2 });
  }
});

test("open lists occupy independent gaps and anchor to the correct commit", () => {
  const rows = [{ id: "worktree" }, { id: "a" }, { id: "b" }];
  for (const height of [28, 44]) {
    const gaps = [{ index: 0, height: 96 }, { index: 1, height: 301 * 24 }];
    const start = 4 + 2 * height + 96;
    const middle = start + 150 * 24 + 3;
    assert.equal(historyIndexAt(start - 1, height, 4, gaps), 1);
    assert.equal(historyIndexAt(middle, height, 4, gaps), 1);
    assert.equal(historyRowTop(2, height, 4, gaps), start + 301 * 24);
    const saved = historyPosition(rows, middle, height, 4, gaps, { key: "shared.txt", top: middle - 3 })!;
    assert.deepEqual(saved, { id: "a", offset: -3, inside: { key: "shared.txt", offset: 150 * 24 + 3 } });
    assert.equal(historyScrollTop(saved, 1, height, 4, gaps.slice(1)), middle - 96);
  }
});

test("a History jump keeps the position before moving to another entry", () => {
  const nav = newNavigationTrail();
  recordPlace(nav, { view: "history", commit: "a", scroll: null, file: { path: "f.ts" } });
  const saved = { id: "a", offset: -3, inside: { key: "f.ts", offset: 3603 } };
  nav.scroll = saved;
  nav.jumping = saved;
  nav.scroll = { id: "b", offset: 0 };
  recordPlace(nav, { view: "history", commit: "b", scroll: null });
  assert.equal(nav.trail.places.length, 2);
  assert.deepEqual(nav.trail.places[0], {
    view: "history", commit: "a", file: { path: "f.ts" }, scroll: saved,
  });
});

test("History offsets the list past crossing lanes while keeping the guide on the commit", () => {
  const lane = 20;
  const settings = { ...fileListDefaults, inset: 31, guideX: 13, guideWidth: 6 };
  assert.deepEqual(historyFileGeometry(lane, lane, lane, 6), { inset: 23, guideLeft: 16, guideWidth: 8 });
  assert.deepEqual(historyFileGeometry(lane, 35, 65, 6, settings), { inset: 76, guideLeft: 34, guideWidth: 6 });
  assert.deepEqual(historyFileGeometry(lane, 24, 24, 6), { inset: 27, guideLeft: 20, guideWidth: 8 });
});

test("History day headers offset rows and preserve scroll restoration around expanded file lists", () => {
  const rows = [{ id: "wt" }, { id: "today" }, { id: "yesterday" }, { id: "older" }];
  const height = 48;
  const pad = 6;
  const headers = [{ index: 1, height: 30 }, { index: 2, height: 30 }];
  const gaps = [{ index: 1, height: 120 }];

  assert.equal(historyRowTop(0, height, pad, gaps, headers), 6);
  assert.equal(historyRowTop(1, height, pad, gaps, headers), 6 + 48 + 30);
  assert.equal(historyRowTop(2, height, pad, gaps, headers), 6 + 2 * 48 + 2 * 30 + 120);
  assert.equal(historyRowTop(3, height, pad, gaps, headers), 6 + 3 * 48 + 2 * 30 + 120);

  // Scrolling inside header 1 maps to row 1, inside gap 1 maps to row 1, and row 2 restores round-trip.
  assert.equal(historyIndexAt(6 + 48 + 10, height, pad, gaps, headers), 1);
  assert.equal(historyIndexAt(6 + 2 * 48 + 30 + 40, height, pad, gaps, headers), 1);
  assert.equal(historyIndexAt(historyRowTop(2, height, pad, gaps, headers) + 5, height, pad, gaps, headers), 2);

  const posRow2 = historyPosition(rows, historyRowTop(2, height, pad, gaps, headers) + 12, height, pad, gaps, undefined, headers)!;
  assert.deepEqual(posRow2, { id: "yesterday", offset: -12 });
  assert.equal(historyScrollTop(posRow2, 2, height, pad, gaps, undefined, headers), historyRowTop(2, height, pad, gaps, headers) + 12);

  const insideGap = historyPosition(rows, historyRowTop(1, height, pad, gaps, headers) + height + 35, height, pad, gaps, { key: "f.ts", top: historyRowTop(1, height, pad, gaps, headers) + height + 30 }, headers)!;
  assert.equal(insideGap.id, "today");
  assert.equal(historyScrollTop(insideGap, 1, height, pad, gaps, historyRowTop(1, height, pad, gaps, headers) + height + 30, headers), historyRowTop(1, height, pad, gaps, headers) + height + 35);
});

test("headers belong to the following row and expanded blocks to the preceding row", () => {
  const gaps = [{ index: 0, height: 23 }, { index: 4, height: 18 }, { index: 7, height: 132 }];
  const headers = [{ index: 0, height: 10 }, { index: 1, height: 9 }, { index: 7, height: 25 }];
  let top = 5;
  for (let index = 0; index < 10; index++) {
    const start = top;
    top += headers.find(h => h.index === index)?.height ?? 0;
    assert.equal(historyRowTop(index, 20, 5, gaps, headers), top);
    top += 20 + (gaps.find(g => g.index === index)?.height ?? 0);
    for (let pixel = start; pixel < top; pixel++) assert.equal(historyIndexAt(pixel, 20, 5, gaps, headers), index);
  }
});

test("History rows and inline paths require a real commit, including when a working row has a full ID", async () => {
  const { historyTarget } = await import("../src/lib/favorites/menu.ts");
  const { Store, snapshot } = await import("./favoritesFixture.ts");
  const { WORKTREE_ID } = await import("../src/lib/types.ts");
  const state = new Store({ favorites: async () => snapshot(), changeFavorite: async () => assert.fail() });
  await state.open();
  const id = "e".repeat(40);
  state.history({ head: { branch: null, commit: id }, refs: [], problems: [] }, true);
  const row = { id, summary: "Rename", authorName: "Ada", time: 12, labels: [], worktree: null };
  const path = "src/New.ts";
  for (const invalid of [{ ...row, id: WORKTREE_ID }, { ...row, labels: [{ kind: "stash" as const }] },
      ...["staged", "unstaged", "untracked", "conflicted"].map(field => ({ ...row, worktree: { [field]: 1 } }))]) {
    assert.equal(historyTarget(state, invalid), null);
    assert.equal(historyTarget(state, invalid, { path, status: "modified" }), null);
  }
  for (const status of ["conflicted", "untracked"] as const) assert.equal(historyTarget(state, row, { path, status }), null);
  for (const status of ["deleted", "renamed", "modified"] as const) {
    assert.deepEqual(historyTarget(state, row, { path, status }), { key: { kind: "file", path }, label: path, sourceOid: id });
  }
});
