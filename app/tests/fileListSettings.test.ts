import assert from "node:assert/strict";
import { test } from "node:test";
import { fileListDefaults, fileListVariables, fileRowHeight } from "../src/lib/fileListSettings.ts";
import { fileRenderKey, HISTORY_FILE_ROW, historyFileAt, historyFileHeight, historyFileStep, historyFileTop, type HistoryFilesViewport } from "../src/lib/historyFiles.ts";

test("decoded Git names cannot collide in the file list and working diff", () => {
  const keys = ["0", "m\ufffd.env", "m\ufffd.env", "2"].map(fileRenderKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(fileRenderKey("a.env", 1), fileRenderKey("a.env", 0));
});

test("CSS and virtual file positions use the same height including the match preview", () => {
  assert.equal(HISTORY_FILE_ROW, fileRowHeight("file"));
  for (const [settings, base, match] of [[fileListDefaults, 24, 44], [{ ...fileListDefaults, height: 30 }, 30, 50]] as const) {
    const css = fileListVariables(settings);
    for (const kind of ["file", "match"] as const) {
      const expected = kind === "file" ? base : match;
      const rowHeight = fileRowHeight(kind, settings);
      assert.equal(rowHeight, expected);
      assert.equal(css[kind === "file" ? "--history-file-row-height" : "--fl-match-height"], expected + "px");

      const block = {} as HTMLElement;
      const view: HistoryFilesViewport = {
        node: undefined, top: 0, height: 100, layout: null, scrollTo() {},
        rowHeight: kind === "file" && settings === fileListDefaults ? undefined : rowHeight,
        lists: new Map([[block, { rows: () => [{ key: "a" }, { key: "b" }], top: () => 10 }]]),
      };
      assert.equal(historyFileAt(view, 10 + expected - 1)?.key, "a");
      assert.equal(css["--fl-row-gap"], "1px");
      const step = historyFileStep(view);
      assert.equal(step, expected + 1);
      assert.equal(historyFileHeight(0, step), 0);
      assert.equal(historyFileHeight(1, step), expected);
      assert.equal(historyFileHeight(1000, step), expected * 1000 + 999);
      assert.equal(historyFileAt(view, 10 + step)?.key, "b");
      assert.equal(historyFileAt(view, 10 + step + expected), undefined);
      assert.equal(historyFileTop(view, "b", { block, index: 1 }), 10 + step);
    }
  }
});
