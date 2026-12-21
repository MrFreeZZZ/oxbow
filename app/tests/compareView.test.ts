import assert from "node:assert/strict";
import { test } from "node:test";
import { comparisonPages, workingSnapshotChanged, workingFileOrigin, compareFiles, compareGroups, compareOrigin, compareSections, lineTotals, originalChange } from "../src/lib/compareView.ts";
import type { Comparison, FileChange, FileDiff } from "../src/lib/types.ts";

const file = (path: string, status: FileChange["status"], oldPath: string | null = null): FileChange =>
  ({ path, oldPath, status, additions: 2, deletions: 1, binary: false });

test("A paused comparison signals actual tree, base and conflict changes, not repeated notifications", () => {
  const shown = { baseId: "main-1", targetId: "tree-1" };
  assert.equal(workingSnapshotChanged(shown, [], { ...shown }, []), false);
  assert.equal(workingSnapshotChanged(shown, [], { ...shown, targetId: "tree-2" }, []), true);
  assert.equal(workingSnapshotChanged(shown, [], { ...shown, baseId: "main-2" }, []), true);
  assert.equal(workingSnapshotChanged(shown, ["a"], shown, ["a"]), false);
  assert.equal(workingSnapshotChanged(shown, ["a"], shown, ["b"]), true);
  assert.equal(workingSnapshotChanged(shown, ["a"], shown, []), true);
});

test("Compare keeps Git offsets, groups visible paths and can find a rename by its earlier path", () => {
  const files = [file("new", "added"), file("edit", "modified"), file("renamed", "renamed", "old"), file("edit2", "modified")];
  const visible = compareFiles(files, { text: "" });
  assert.equal(files[0].path, "new");
  assert.deepEqual(visible.map(f => f.path), ["edit", "edit2", "new", "renamed"]);
  const diff: FileDiff = { file: files[3], hunks: [], tooLarge: false, limited: false, old: null, new: null };
  const sections = compareSections(visible, new Map([["edit2", diff]]));
  assert.deepEqual(sections[0], { status: "modified", paths: ["edit", "edit2"], diffs: [diff], next: "edit" });
  assert.deepEqual(compareFiles(files, { text: " OLD " }), [files[2]]);
  assert.deepEqual(lineTotals(compareFiles(files, { text: "edit" })), { add: 4, del: 2 });
});

test("summary and commit filters keep separate matches and stable offsets within a status", () => {
  const files = Object.freeze([file("src/z", "added"), file("src/x", "modified"), file("src/a", "added")]);
  const summary = compareFiles(files, { text: " SRC " });
  const commit = compareFiles(files, { text: "src/a" });
  assert.deepEqual(summary.map(f => files.indexOf(f)), [1, 0, 2]);
  assert.deepEqual(commit.map(f => files.indexOf(f)), [2]);
});

test("A reversed rename opens the last Base path in History and the file menu", () => {
  const reversed = { ...file("original", "renamed", "final"), onlyBase: true, last: "abc1234" };
  const last = file("final", "renamed", "middle");
  const source = compareOrigin(reversed);
  assert.deepEqual(source, { path: "final", commit: "abc1234" });
  assert.equal(originalChange([last, file("original", "added")], source.path), last);
  assert.equal(compareOrigin({ ...reversed, onlyBase: false }).path, "original");
  assert.equal(compareOrigin({ ...reversed, status: "copied" }).path, "original");
});

test("Compare file actions use original changes and reject ambiguous earlier names", () => {
  const rename = file("after", "renamed", "before");
  const added = file("before", "added");
  assert.equal(originalChange([rename], "before"), rename);
  assert.equal(originalChange([rename, added], "before"), added);
  assert.equal(originalChange([rename, file("other", "renamed", "before")], "before"), undefined);
  assert.equal(originalChange([rename], "absent"), undefined);
});

test("A behind-only comparison keeps commits even without a net diff and filters by author, SHA or subject", () => {
  const older = { id: "abcd", authorName: "Ada", summary: "Change config", time: 23 };
  const c: Comparison = { baseId: older.id, targetId: "def0", mergeBase: null, mode: "tips", command: "", from: older.id,
    files: [], ahead: [], aheadCount: 0, behind: [older], behindCount: 501 };
  for (const query of ["", "Ada", "ABC", " config "]) {
    assert.deepEqual(compareGroups(c, query), [{ side: "base", rows: [older], total: 501, loaded: 1 }]);
  }
  assert.deepEqual(compareGroups(c, "unknown"), []);
});

test("late working copy replies cannot read a closed panel's file or replace a newer read", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/lib/WorkingCopyPanel.svelte", import.meta.url), "utf8");
  const effect = source.slice(source.indexOf("  $effect(() =>"), source.indexOf("  const name ="));
  // CommitPanel passes file as a getter over comparing.file and clears comparing on close.
  let comparing: { file: { path: string } } | null = { file: { path: "src/a" } };
  const mount = Function("api", "file", `
    let result = null, error = null, version = 0, read;
    const commit = "abc", $effect = fn => read = fn;
    ${effect}
    return { read, state: () => ({ result, error }) };
  `);
  const reads = [Promise.withResolvers<string>(), Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  let next = 0;
  const panel = mount({ compareWithWorkingCopy: () => reads[next++].promise }, { get path() { return comparing!.file.path; } });
  panel.read()?.();
  const dispose = panel.read();
  reads[1].resolve("new");
  await Promise.resolve();
  reads[0].resolve("stale");
  await Promise.resolve();
  assert.deepEqual(panel.state(), { result: "new", error: null });
  dispose?.();
  const close = panel.read();
  comparing = null;
  close?.();
  reads[2].reject("closed");
  await Promise.resolve();
  assert.deepEqual(panel.state(), { result: "new", error: null });
});

test("Working file history follows the base path and never opens a tree as a commit", () => {
  assert.deepEqual(workingFileOrigin(file("after", "renamed", "before"), "0123456"), { path: "before", commit: "0123456" });
  assert.equal(workingFileOrigin(file("new", "added"), "0123456"), null);
  assert.deepEqual(workingFileOrigin(file("gone", "deleted"), "0123456"), { path: "gone", commit: "0123456" });
});

test("comparison pages keep rendered diffs, then evict the least recently visited ranges", () => {
  const cache = new Map<string, FileDiff>();
  const pages = comparisonPages(cache);
  const items = Array.from({ length: 11 }, (_, i) => file(String(i), "added"));
  const diff = (i: number) => ({ file: items[i] }) as FileDiff;
  pages.add([diff(0), diff(1)], items);
  const replacement = diff(1);
  pages.add([replacement, diff(2)], items);
  for (let i = 3; i < items.length; i++) pages.add([diff(i)], items);
  assert.equal(cache.size, 11);
  pages.trim([items[2]]);
  assert.equal(cache.size, 9);
  assert.equal(cache.get("1"), replacement);
  assert.equal(cache.has("0"), false);
  assert.equal(cache.has("3"), false);
  pages.add([diff(3)], [items[3]]);
  assert.equal(cache.has("4"), false);
  assert.equal(cache.get("1"), replacement);
  pages.clear();
  assert.equal(cache.size, 0);
});
