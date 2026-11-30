import assert from "node:assert/strict";
import { test } from "node:test";
import { toggleFilePane, type FilePaneMode } from "../src/lib/filePaneMode.ts";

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
