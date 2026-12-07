import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { commandForCopy, stdinPaths, visiblePath } from "../src/lib/term.ts";
import type { GitCommand } from "../src/lib/types.ts";

test("the Stage preview escapes control characters and Copy preserves the full pathspec input", () => {
  const paths = [
    ":(literal)[draft].txt",
    "it's a space\nand \t a tab",
    ":(literal)back\\slash",
    "-$(echo substituted); && $HOME",
    "=echo",
    "control\u001b\u0085\u202e",
  ];
  const input = paths.join("\0") + "\0";
  const command: GitCommand = {
    args: ["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
    display: "cat",
    before: null,
    comment: null,
    input,
    todo: null,
  };
  assert.deepEqual(stdinPaths(command), paths);
  assert.equal(visiblePath(paths[0]), '"[draft].txt"');
  assert.equal(visiblePath(paths[1]), '"it\'s a space\\nand \\t a tab"');
  assert.equal(visiblePath(paths[5]), '"control\\u001b\\u0085\\u202e"');
  const copy = commandForCopy(command);
  assert.equal(commandForCopy({ ...command, args: ["apply", "--cached", "-"] }), "cat");
  if (process.platform !== "win32") {
    const result = spawnSync("sh", [], { input: copy, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, input);
  }
});
