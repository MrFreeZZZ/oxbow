import assert from "node:assert/strict";
import { test } from "node:test";
import { diffPanesProblem, diffPanesToMode, toggleFilePane, type FilePaneMode } from "../src/lib/filePaneMode.ts";

test("a pane toggle keeps at least one pane visible", () => {
  const expected: Record<FilePaneMode, [FilePaneMode, FilePaneMode]> = {
    both: ["diff", "files"],
    diff: ["both", "files"],
    files: ["diff", "both"],
  };
  for (const mode of ["both", "diff", "files"] as const) {
    assert.equal(toggleFilePane(mode, "files"), expected[mode][0]);
    assert.equal(toggleFilePane(mode, "diff"), expected[mode][1]);
  }
});

test("diff panes setting rejects invalid shapes, extra keys, and hiding both panes", () => {
  assert.equal(diffPanesProblem({ fileListHidden: false, diffHidden: false }), null);
  assert.equal(diffPanesProblem({ fileListHidden: true, diffHidden: false }), null);
  assert.equal(diffPanesProblem({ fileListHidden: false, diffHidden: true }), null);
  assert.equal(diffPanesProblem({ fileListHidden: true, diffHidden: true }), "Keep the file list or diff visible");
  assert.equal(diffPanesProblem({ fileListHidden: "yes", diffHidden: false }), "Expected true or false for fileListHidden and diffHidden");
  assert.equal(diffPanesProblem({ fileListHidden: false }), "Expected true or false for fileListHidden and diffHidden");
  assert.equal(diffPanesProblem({ fileListHidden: false, diffHidden: false, extra: true }), "Expected only fileListHidden and diffHidden");

  assert.equal(diffPanesToMode({ fileListHidden: false, diffHidden: false }), "both");
  assert.equal(diffPanesToMode({ fileListHidden: true, diffHidden: false }), "diff");
  assert.equal(diffPanesToMode({ fileListHidden: false, diffHidden: true }), "files");
});
