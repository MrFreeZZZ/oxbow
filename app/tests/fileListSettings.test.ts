import assert from "node:assert/strict";
import { test } from "node:test";
import { fileListDefaults, fileListVariables, fileRowHeight } from "../src/lib/fileListSettings.ts";
import { HISTORY_FILE_ROW, historyFileAt, historyFileTop, type HistoryFilesViewport } from "../src/lib/historyFiles.ts";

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
      assert.equal(historyFileAt(view, 10 + expected)?.key, "b");
      assert.equal(historyFileTop(view, "b", { block, index: 1 }), 10 + expected);
    }
  }
});
