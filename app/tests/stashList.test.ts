import assert from "node:assert/strict";
import { test } from "node:test";
import { stashFileRows, stashSummary, revealStashPath } from "../src/lib/stashList.ts";
import { filteredFiles } from "../src/lib/stashView.ts";
import type { FileChange } from "../src/lib/types.ts";

const tracked: FileChange = { path: "src/one.ts", oldPath: null, status: "modified", additions: 6, deletions: 4, binary: false };
const fresh: FileChange = { path: "src/new.ts", oldPath: null, status: "added", additions: 9, deletions: 0, binary: false };
const files = { tracked: [tracked], untracked: [fresh] };

test("cards count tracked and untracked once and put matching files first without changing the order", () => {
  assert.deepEqual(stashSummary(files, ["new"]), { add: 15, del: 4, count: 2, names: ["new.ts", "one.ts"], more: 0 });
  assert.equal(stashSummary(null, []), null);
  assert.deepEqual(stashSummary({ tracked: [], untracked: [fresh] }, []), { add: 9, del: 0, count: 1, names: ["new.ts"], more: 0 });
});

test("folder, group and file keys distinguish stashes and groups and survive a change of mode", () => {
  const tree = stashFileRows("a", files, true);
  const list = stashFileRows("a", files, false);
  assert.deepEqual(tree.map(({ kind, depth }) => [kind, depth]), [["folder", 0], ["file", 1], ["untracked", 0], ["folder", 1], ["file", 2]]);
  assert.deepEqual(list.map(({ kind, depth }) => [kind, depth]), [["file", 0], ["untracked", 0], ["file", 1]]);
  assert.deepEqual(tree.map((row) => row.parent), [null, tree[0].key, null, tree[2].key, tree[3].key]);
  assert.deepEqual(list.map((row) => row.key), [tree[1].key, tree[2].key, tree[4].key]);
  assert.equal(new Set([...tree, ...stashFileRows("b", files, true)].map((row) => row.key)).size, 10);
  assert.deepEqual(tree.map((row) => row.kind === "file" ? row.file : row.files), [[tracked], tracked, [fresh], [fresh], fresh]);
  assert.deepEqual(stashFileRows("a", { tracked: [], untracked: [] }, true), []);
});

test("filtering before building the tree keeps leaf keys without leaving empty groups", () => {
  const list = stashFileRows("a", files, false);
  const tree = (text: string) => stashFileRows("a", filteredFiles(files, { text }), true);
  assert.deepEqual(tree("ONE").map(r => r.kind), ["folder", "file"]);
  assert.deepEqual(tree("new").map(r => r.kind), ["untracked", "folder", "file"]);
  assert.equal(tree("new").at(-1)?.key, list[2].key);
  assert.deepEqual(tree("missing"), []);
});

test("revealing an untracked path restores just its group and ancestors, including compact folders", () => {
  const data = { tracked: [tracked], untracked: [{ ...fresh, path: "src/a/b/new.ts" }, { ...fresh, path: "scratch/notes" }] };
  const full = stashFileRows("x", data, true);
  const closed = new Set(full.filter((r) => r.kind !== "file").map((r) => r.key));
  assert.deepEqual(stashFileRows("x", data, true, closed).map((r) => r.kind), ["folder", "untracked"]);
  const open = revealStashPath("x", true, closed, "src/a/b/new.ts");
  const shown = stashFileRows("x", data, true, open);
  assert.deepEqual(shown.flatMap((r) => r.kind === "file" ? r.file.path : []), ["src/a/b/new.ts"]);
  assert.equal(closed.size, 5);
  assert.equal(open.size, 2);
});

test("revealing tracked compact ancestors does not scan unrelated files", () => {
  const deep = { ...tracked, path: "src/lib/v2/index.ts" };
  const full = stashFileRows("a", { tracked: [deep], untracked: [fresh] }, true);
  const closed = new Set(full.filter(row => row.kind !== "file").map(row => row.key));
  const open = revealStashPath("a", false, closed, deep.path);
  assert.deepEqual([...open], full.filter(row => row.kind !== "file" && row.files.includes(fresh)).map(row => row.key));
});

test("repeat renders and new search words reuse immutable totals", () => {
  let reads = 0;
  const sample = { tracked: [{ ...tracked, get additions() { reads++; return 6; } }], untracked: [fresh] };
  const initial = stashSummary(sample, []);
  assert.equal(stashSummary(sample, []), initial);
  assert.equal(stashSummary(sample, ["new"])?.names[0], "new.ts");
  assert.equal(reads, 1);
});
