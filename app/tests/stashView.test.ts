import assert from "node:assert/strict";
import test from "node:test";
import { originalStashFile, stashDiffGroups, initialStash, toggleStash, openStashTarget, reconcileStashes, stashKeys, stashPosition, stashFiles, filteredFiles, selectablePaths, togglePaths, stashStatus, selectedLabel, detailQueue } from "../src/lib/stashView.ts";
import type { FileChange } from "../src/lib/types.ts";

const tracked: FileChange = { path: "same.ts", oldPath: "Old.ts", status: "modified", binary: false, additions: 6, deletions: 4 };
const added: FileChange = { path: "new.ts", oldPath: null, status: "added", binary: false, additions: 9, deletions: 0 };

test("expanding B keeps the file of A until explicit activation", () => {
  const a = { id: "A", path: "same.ts" };
  const b = toggleStash(openStashTarget(initialStash("A"), a), "B", true);
  assert.deepEqual([b.picked, [...b.expanded], b.target], ["B", ["A", "B"], a]);
  const closed = toggleStash(b, "B", false);
  assert.equal(closed.picked, "B");
  assert.deepEqual(closed.target, a);
  assert.deepEqual(openStashTarget(closed, { id: "B", path: null }).expanded, closed.expanded);
  assert.equal(reconcileStashes(b, ["C","B","A"], null).target, a);
  assert.deepEqual(reconcileStashes(b, ["B"], null).target, { id:"B", path:null });
  assert.deepEqual(reconcileStashes(b, [], null), initialStash(null));
  assert.deepEqual(reconcileStashes(b, ["A","B"], "B").target, { id:"B", path:null });
});

test("unique SHAs survive renumbering and repeated ones have separate keys", () => {
  const entries = [{ id: "A" }, { id: "B" }, { id: "A" }];
  assert.equal(stashPosition(entries, "A", 2), 2);
  assert.equal(stashPosition(entries, "B", 2), 1);
  assert.equal(stashPosition(entries, "C", 2), -1);
  assert.equal(stashPosition(entries, "A"), 0);
  assert.deepEqual(stashKeys(["A", "B", "A"]), ["A:0", "B", "A:1"]);
  assert.deepEqual(stashKeys(["A","B"]), ["A","B"]);
});

test("the third parent contributes once and file filters match the old path", () => {
  const f = stashFiles([tracked,added],[added]);
  assert.deepEqual(f, {tracked:[tracked],untracked:[added]});
  assert.deepEqual(filteredFiles(f, { text: "", status: ["untracked"] }), { tracked: [], untracked: [added] });
  assert.deepEqual(filteredFiles(f, { text: "", status: ["added"] }), { tracked: [], untracked: [] });
  assert.equal(added.status, "added");
  assert.deepEqual([...f.tracked,...f.untracked].reduce(([a,d],x)=>[a+x.additions,d+x.deletions],[0,0]),[15,4]);
  assert.deepEqual(stashFiles([added],[added]).tracked,[]);
  assert.deepEqual(stashFiles([tracked],[]).tracked,[tracked]);
  assert.deepEqual(filteredFiles(f, { text: " old.TS " }), { tracked: [tracked], untracked: [] });
  assert.equal(filteredFiles(f, { text: " " }), f);
});

test("checking matches keeps hidden paths and excludes a matching submodule", () => {
  const module = { ...tracked, path: "new/module", submodule: { moved: true, changed: false } };
  const data = stashFiles([tracked, module, added], [added]);
  const shown = filteredFiles(data, { text: "NEW" });
  const eligible = selectablePaths([...shown.tracked, ...shown.untracked]);
  const checked = togglePaths(new Set([tracked.path]), eligible);
  assert.deepEqual([...checked], [tracked.path, added.path]);
  assert.deepEqual([...togglePaths(checked, eligible)], [tracked.path]);
});

test("a filtered checkbox preserves other picks; menu labels handle singular and empty sets", () => {
  const one = new Set(["a"]);
  assert.deepEqual(togglePaths(one,["a","b"]),new Set(["a","b"]));
  assert.deepEqual(togglePaths(one,["b"]),new Set(["a","b"]));
  assert.deepEqual(togglePaths(one,["a"]),new Set());
  assert.equal(one.size,1);
  assert.deepEqual([0,1,2].map(n => selectedLabel(n, "Apply")),["Apply Selected Files…","Apply 1 Selected File…","Apply 2 Selected Files…"]);
  assert.deepEqual([0,1,2].map(n => selectedLabel(n, "Remove")), [
    "Remove Selected Files from Stash…", "Remove 1 Selected File from Stash…", "Remove 2 Selected Files from Stash…",
  ]);
  assert.deepEqual([0,1,2].map(n => selectedLabel(n, "Export")), [
    "Export Selected Files as Patch…", "Export 1 Selected File as Patch…", "Export 2 Selected Files as Patch…",
  ]);
});

test("unknown and failed checks never promise a clean apply", () => {
  assert.equal(stashStatus(null,true,false),"checking");
  assert.equal(stashStatus(null,false,true),"error");
  assert.equal(stashStatus({inTheWay:["x"],conflicts:["a"]},false,false),"blocked");
  assert.equal(stashStatus({inTheWay:[],conflicts:["a"]},false,false),"conflicts");
  assert.equal(stashStatus({inTheWay:[],conflicts:null},false,false),"unknown");
  assert.equal(stashStatus({inTheWay:[],conflicts:[]},false,false),"clean");
});

test("metadata reads deduplicate, prioritize the open stash and release failed slots", async () => {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const queue = detailQueue((id) => new Promise<void>((resolve) => {
    started.push(id);
    finish.set(id, resolve);
  }),1);
  queue.update(["a","b","a","c"]);
  queue.update(["c","b","a"]);
  assert.deepEqual(started,["a"]);
  finish.get("a")!();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(started,["a","c"]);
  queue.update([]);
  finish.get("c")!();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(started,["a","c"]);
});

test("sections count unloaded files and use the third parent even when every status is added", () => {
  const files = stashFiles([tracked, added], [added]);
  const groups = stashDiffGroups(files, [{ file: tracked }]);
  assert.deepEqual(groups.map(g => [g.title, g.count, g.diffs.length]), [["Tracked", 1, 1], ["Untracked", 1, 0]]);
  assert.equal(stashDiffGroups(stashFiles([added], []), [{ file: added }])[0].title, "Tracked");
  assert.equal(stashDiffGroups(stashFiles([], [added]), [{ file: added }])[0].title, "Untracked");
  assert.deepEqual(stashDiffGroups(stashFiles([], []), []), []);
});

test("a reverse rename in Compare targets the saved destination, even if the source was reused", () => {
  const saved: FileChange = { ...tracked, status: "renamed", path: "new", oldPath: "old" };
  const replaced: FileChange = { ...added, path: "old" };
  const files = stashFiles([saved, replaced], [replaced]);
  assert.equal(originalStashFile(files, { ...saved, path: "old", oldPath: "new" }), saved);
  assert.equal(originalStashFile(files, { ...replaced, oldPath: null }), replaced);
  assert.equal(originalStashFile(stashFiles([saved], []), replaced), saved);
  assert.equal(originalStashFile(files, tracked), undefined);
});

test("quick paths identify third-parent files without replacing their counts", () => {
  const quick = { ...added, additions: 0 };
  assert.deepEqual(stashFiles([tracked, added], [quick]).untracked, [added]);
});

test("metadata queue assigns bounded, reusable lanes and cancels stale requests", async () => {
  const calls: [string,number][] = [];
  const stops: number[] = [];
  const finish = new Map<string, () => void>();
  const pool = detailQueue((id, slot) => new Promise<void>(resolve => {
    calls.push([id, slot]);
    finish.set(id, resolve);
  }), 2, slot => stops.push(slot));
  pool.update(["a", "a", "b", "c"]);
  pool.update(["d", "b"]);
  assert.deepEqual(stops, [0]);
  finish.get("a")!();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [["a",0], ["b",1], ["d",0]]);
  pool.update([]);
  assert.deepEqual(stops.sort(), [0,0,1]);
  finish.get("d")!();
  finish.get("b")!();
});

test("group and keyboard selection skip gitlinks and preserve ordinary paths", async () => {
  const { selectablePaths } = await import("../src/lib/stashView.ts");
  const link = { ...tracked, submodule: { moved: true, changed: false } };
  assert.deepEqual(selectablePaths([link, added]), [added.path]);
  assert.deepEqual(selectablePaths([link]), []);
});

test("jumping over tracked pages keeps the gap loadable and merges overlap once", async () => {
  const { mergeStashPages, comparisonCounts } = await import("../src/lib/stashView.ts");
  const prefix = { diffs: [0,1], next: 2, files: 9 };
  const suffix = { start: 5, diffs: [5,6], next: 7, files: 9 };
  assert.deepEqual(mergeStashPages(prefix, suffix), { page: prefix, tail: suffix });
  assert.deepEqual(mergeStashPages({ ...prefix, diffs: [0,1,2,3,4,5], next: 6 }, suffix),
    { page: { diffs: [0,1,2,3,4,5,6], next: 7, files: 9 }, tail: null });
  const longer = { ...prefix, diffs: [0,1,2,3,4,5,6,7,8], next: null };
  assert.deepEqual(mergeStashPages(longer, suffix), { page: longer, tail: null });
  const uncounted = { ...tracked, additions: 0 };
  assert.deepEqual(comparisonCounts([uncounted, added], [tracked], 1), [tracked, added]);
  assert.deepEqual(comparisonCounts([tracked, added], [uncounted], 0), [tracked, added]);
});
