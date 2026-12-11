import assert from "node:assert/strict";
import { test } from "node:test";
import { historyIndexAt, historyPosition, historyRowTop, historyScrollTop, newNavigationTrail, recordPlace } from "../src/lib/backStack.ts";
import { historyFileIndex, historyFileTop, shouldCloseHistoryFiles, type HistoryFileRow, type HistoryFilesViewport } from "../src/lib/historyFiles.ts";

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
  assert.equal(historyFileTop(view, "selected", { block, index: 1 }), 74);
});

test("activating a different History entry leaves its list open or opens it", () => {
  assert.equal(shouldCloseHistoryFiles(false, false, null), false);
  assert.equal(shouldCloseHistoryFiles(false, true, null), false);
});

test("activating the selected History entry closes its list only from the overview", () => {
  assert.equal(shouldCloseHistoryFiles(true, false, null), false);
  assert.equal(shouldCloseHistoryFiles(true, true, { path: "f.ts" }), false);
  assert.equal(shouldCloseHistoryFiles(true, true, { shown: { kind: "all", side: "staged" }, amend: null }), false);
  assert.equal(shouldCloseHistoryFiles(true, true, { shown: null, amend: "f.ts" }), false);
  assert.equal(shouldCloseHistoryFiles(true, true, { overview: true }), true);
  assert.equal(shouldCloseHistoryFiles(true, true, null), true);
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
