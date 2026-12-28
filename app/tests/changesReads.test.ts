import { compileFileFilter } from "../src/lib/fileFilter.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { sameShown, shareDiffBudget } from "../src/lib/changesView.ts";

function deferred() {
  let resolve!: (value: any) => void, reject!: (err: unknown) => void;
  const promise = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tree = (path: string, counted = true) => ({ unstaged: [{ path }], staged: [], conflicted: [], counted });
const lists = (id: string) => ({ lists: [{ id, name: id, paths: [] }], split: [], active: null });
const turn = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const source = fs.readFileSync(new URL("../src/lib/changesReads.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "").replace(/export /g, "");
const view = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
const paging = view.slice(view.indexOf("  /** Lines shown past"), view.indexOf("  /** Lines one click"))
  .replace(/^  const statusOf = .*\n/m, "");
const js = ts.transpile(`${source}
  function pagingView(state, { mode = "smart", allFolded, displayMemory, lineBudget = 4000 } = {}) {
    const autoLoad = true;
    const pending = $derived(state.pending);
    const items = $derived(state.diffs.map(diff => ({ hunks: [], ...diff })));
    const prefs = { get: () => mode };
    const foldable = true;
    const isFolded = diff => allFolded ?? (mode === "collapsed" || !!diff.folded);
    const special = () => null;
    const onMore = () => state.loadMore();
    ${paging}
    return Object.assign(moreFiles, { shown: () => shown });
  }
`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
const compiled = compileModule(js, { filename: "changesReads.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");

function setup() {
  const reads: ReturnType<typeof deferred>[] = [], files: ReturnType<typeof deferred>[] = [];
  const counts: (ReturnType<typeof deferred> & { snapshot: number; lane: string })[] = [];
  const stops: (ReturnType<typeof deferred> & { lanes: string[] })[] = [];
  const pages: { paths: string[]; from: number; side: string; reading: number | null; lane?: string; reply: ReturnType<typeof deferred> }[] = [];
  let listed = 0;
  const api = {
    changelists: () => { const d = deferred(); reads.push(d); return d.promise; },
    workingTree: () => { const d = deferred(); files.push(d); return d.promise; },
    workingCounts: (snapshot: number, lane: string) => {
      const d = deferred();
      counts.push({ ...d, snapshot, lane });
      return d.promise;
    },
    workingDiffPage: (paths: string[], side: string, _whole: boolean, reading: number | null, from: number, _budget: number, lane?: string) => {
      const reply = deferred();
      pages.push({ paths, from, side, reading, lane, reply });
      return reply.promise;
    },
    stopReads: (lanes: string[]) => {
      const d = deferred();
      stops.push({ ...d, lanes });
      return d.promise;
    },
  };
  const { ChangesReads, pagingView } = Function("$", "api", "sameShown", "stopped", "untrack",
    `${compiled}; return { ChangesReads, pagingView };`)(
    runtime, api, sameShown, (err: unknown) => err === "stopped", runtime.untrack);
  const panel = (reset = () => {}) => new ChangesReads(api, () => listed++, reset);
  const state = panel();
  const section = (name: string) => state.section(name);
  return { state, panel, section, pagingView, reads, counts, stops, files, pages, get listed() { return listed; } };
}

const totals = (additions: number, deletions: number) => ({
  ...tree("part.txt"), unstaged: [{ path: "part.txt", additions, deletions }],
});

test("new index write supersedes only old counts", async () => {
  const { state, section, reads, counts, stops, pages } = setup();
  const load = state.load(tree("part.txt", false), 1);
  reads[0].resolve(null);
  await load;
  const diff = section("unstaged");
  diff.show({ kind: "file", side: "unstaged", path: "part.txt" }, false, "", {});
  state.suspendCounts();
  assert.deepEqual(stops.map(s => s.lanes), [["changes-counts"]]);
  counts[0].resolve(totals(10, 4));
  pages[0].reply.resolve({ diffs: [], files: 0, next: null });
  await turn();
  assert.equal(diff.diffReady, true);
  assert.equal(state.tree.counted, false);

  const fresh = state.load(tree("part.txt", false), 2, true);
  reads[1].resolve(null);
  await fresh;
  stops[0].resolve(null);
  state.resumeCounts();
  await turn();
  assert.equal(counts.length, 1, "the fresh diff has not settled");
  state.count();
  state.count();
  assert.deepEqual(counts.map(c => [c.snapshot, c.lane]), [[1, "changes-counts"], [2, "changes-counts"]]);
  counts[1].resolve(totals(3, 1));
  await turn();
  assert.deepEqual(state.tree, totals(3, 1));
});

test("cancelled write resumes counts for the same snapshot", async () => {
  const { state, reads, counts, stops } = setup();
  const first = state.load(tree("part.txt", false), 1);
  reads[0].resolve(null);
  await first;
  state.suspendCounts();
  state.resumeCounts();
  state.count();
  await turn();
  assert.equal(counts.length, 1, "wait for Stop before reusing its lane");
  stops[0].resolve(null);
  await turn();
  assert.deepEqual(counts.map(c => c.snapshot), [1, 1]);
  counts[1].resolve(totals(7, 2));
  await turn();
  const final = state.tree;
  assert.deepEqual(final, totals(7, 2));
  counts[0].resolve(totals(90, 40));
  await turn();
  state.count();
  assert.equal(state.tree, final);
  assert.equal(counts.length, 2);
});

for (const failure of [null, "stopped", "count failed"]) {
  test(`an explicit count retries the same snapshot after ${failure}`, async () => {
    const { state, reads, counts } = setup();
    const first = state.load(tree("part.txt", false), 1);
    reads[0].resolve(null);
    await first;
    if (failure === null) counts[0].resolve(null);
    else counts[0].reject(failure);
    await turn();
    assert.equal(state.tree.counted, false);
    assert.equal(counts.length, 1);
    state.count();
    state.count();
    assert.deepEqual(counts.map(c => c.snapshot), [1, 1]);
    counts[1].resolve(totals(2, 4));
    await turn();
    assert.deepEqual(state.tree, totals(2, 4));
    state.count();
    assert.equal(counts.length, 2);
  });
}

test("a transient tab switch can request one repaint retry per load", async () => {
  const { state, reads, counts } = setup();
  const load = state.load(tree("part.txt", false), 1);
  reads[0].resolve(null);
  await load;
  const stop = runtime.effect_root(() => {
    runtime.render_effect(() => {
      if (state.countRetry) runtime.untrack(() => state.count());
    });
  });
  try {
    counts[0].resolve(null);
    await turn();
    runtime.flush();
    assert.equal(counts.length, 2);
    counts[1].resolve(null);
    await turn();
    runtime.flush();
    assert.equal(counts.length, 2);
  } finally { stop(); }
});

test("late counts cannot replace the final snapshot", async () => {
  const { state, reads, counts, stops } = setup();
  for (const snapshot of [1, 2, 3]) {
    const loading = state.load(tree("part.txt", false), snapshot);
    reads[snapshot - 1].resolve(null);
    await loading;
    if (snapshot === 1) state.suspendCounts();
  }
  assert.equal(counts.length, 1);
  state.resumeCounts();
  stops[0].reject("stopped");
  await turn();
  assert.deepEqual(counts.map(c => c.snapshot), [1, 3]);
  counts[1].resolve(totals(1, 9));
  await turn();
  const final = state.tree;
  assert.deepEqual(final, totals(1, 9));
  counts[0].resolve(totals(8, 8));
  await turn();
  assert.equal(state.tree, final);
});

test("a hidden tab stays paused when a write ends and drops a queued retry on close", async () => {
  const { state, reads, counts, stops } = setup();
  const load = state.load(tree("part.txt", false), 1);
  reads[0].resolve(null);
  await load;
  state.suspendCounts();
  state.suspendCounts();
  state.resumeCounts();
  counts[0].reject("stopped");
  state.count();
  await turn();
  assert.equal(stops.length, 1);
  assert.equal(counts.length, 1);
  state.resumeCounts();
  state.stop();
  stops[0].resolve(null);
  await turn();
  assert.equal(counts.length, 1);
  assert.equal(state.tree.counted, false);
});

test("reopening the panel waits for the old count lane to stop", async () => {
  const { state, panel, reads, counts, stops } = setup();
  const first = state.load(tree("part.txt", false), 1);
  reads[0].resolve(null);
  await first;
  state.stop();
  const reopened = panel();
  const next = reopened.load(tree("part.txt", false), 1);
  reads[1].resolve(null);
  await next;
  assert.equal(counts.length, 1);
  stops.forEach(stop => stop.resolve(null));
  await turn();
  assert.equal(counts.length, 2);
  counts[0].resolve(totals(3, 3));
  counts[1].resolve(totals(4, 1));
  await turn();
  assert.equal(state.tree.counted, false);
  assert.deepEqual(reopened.tree, totals(4, 1));
});

test("Changes rejects old hunk coordinates and counts only after the new diff", async () => {
  const { state, reads, counts, pages } = setup();
  const path = "src/scroll.ts";
  const shown = { kind: "file", path, side: "unstaged" };
  const old = { header: "@@ -48,3 +49,3 @@", check: "before" };
  const fresh = { header: "@@ -48,3 +48,3 @@", check: "after" };
  const reply = (hunk: typeof old) => ({ diffs: [{ file: { path }, hunks: [hunk] }], files: 1, next: null });
  const show = () => state.show(shown, false, "", {});
  const accepts = (hunk: typeof old) => state.acceptsHunk("unstaged", path, hunk.header, hunk.check);
  const before = state.load(tree(path), 1);
  reads[0].resolve(lists("before"));
  await before;
  show();
  pages[0].reply.resolve(reply(old));
  await turn();
  assert.equal(accepts(old), true);

  const after = state.load(tree(path, false), 2, true);
  reads[1].resolve(lists("after"));
  await after;
  show();
  assert.equal(accepts(old), false);
  assert.equal(counts.length, 0);
  pages[1].reply.resolve(reply(fresh));
  await turn();
  assert.equal(accepts(old), false);
  assert.equal(accepts(fresh), true);
  assert.equal(counts.length, 0);
  state.count();
  state.count();
  assert.equal(counts.length, 1);
});

test("the selected file can show its new diff while changelists are still loading", async () => {
  const { state, section, reads, pages } = setup();
  const path = "selected.txt";
  const shown = { kind: "file", side: "staged", path } as const;
  const staged = [{ path }];
  const reading = state.load({ ...tree(path, false), staged }, 2, true);

  const grouped = { tracked: [], untracked: [], lists: [] };
  const readSection = section("staged");
  const showSection = () => readSection.show({ kind: "files", side: "staged", paths: [path] }, false, "", grouped);
  showSection();
  const showFile = () => state.show(shown, false, "", grouped);
  showFile();
  assert.deepEqual(pages.map(page => [page.lane, page.reading, page.paths]), [["changes-staged", 2, [path]]]);
  const diffs = [{ file: { path }, hunks: [] }];
  pages[0].reply.resolve({ diffs, next: null, files: 1 });
  await turn();
  assert.equal(state.diffs, diffs);
  assert.equal(state.diffReady, false);

  reads[0].resolve(lists("new"));
  await reading;
  showFile();
  assert.equal(state.diffReady, true);
  assert.equal(pages.length, 1);
  showSection();
  assert.equal(pages[1].lane, "changes-section-staged");
});

test("adopting a working snapshot again reuses its in-flight lists and diff", async () => {
  const { state, reads, pages } = setup();
  const path = "selected.txt";
  const show = () => state.show({ kind: "file", side: "unstaged", path }, false, "", {});
  const first = state.load(tree(path, false), 2);
  show();
  const adopted = state.load(tree(path, false), 2);
  show();
  assert.equal(first, adopted);
  assert.equal(reads.length, 1);
  assert.equal(pages.length, 1);
  reads[0].resolve(lists("new"));
  await adopted;
});

test("a History refresh with the same snapshot keeps the ready changelists and diff", async () => {
  const { state, reads } = setup();
  const files = tree("file.txt");
  const first = state.load(files, 2);
  reads[0].resolve(lists("current"));
  await first;

  assert.equal(state.load(files, 2), first);
  assert.equal(reads.length, 1);
  assert.equal(state.loads, 1);
});

for (const inFlight of [true, false]) {
  test(`reusing a ${inFlight ? "pending" : "ready"} snapshot can request deferred counts`, async () => {
    const { state, reads, counts } = setup();
    const files = tree("file.txt", false);
    const first = state.load(files, 2, true);
    if (!inFlight) {
      reads[0].resolve(lists("current"));
      await first;
      assert.equal(counts.length, 0);
    }
    assert.equal(state.load(files, 2, false), first);
    if (inFlight) reads[0].resolve(lists("current"));
    await first;
    assert.equal(counts.length, 1);
    assert.equal(reads.length, 1);
    counts[0].resolve(tree("file.txt"));
  });
}

test("refresh queues one new changelist read behind an in-flight read of the same snapshot", async () => {
  const { state, reads } = setup();
  const files = tree("file.txt");
  const first = state.load(files, 2);
  const refresh = state.load(files, 2, false, undefined, 1);
  const latest = state.load(files, 2, false, undefined, 2);
  assert.equal(state.load(files, 2, false, undefined, 2), latest);
  assert.equal(reads.length, 1);
  reads[0].reject("could not read changelists");
  await first;
  await turn();
  assert.equal(reads.length, 2);
  assert.equal(state.error, null);
  reads[1].resolve(lists("retried"));
  await Promise.all([refresh, latest]);
  assert.deepEqual(state.lists, lists("retried"));
});

test("a stopped changelist read preserves the displayed lists until a fresh snapshot arrives", async () => {
  const { state, reads } = setup();
  const before = state.load(tree("old.txt"), 1);
  reads[0].resolve(lists("old"));
  await before;

  const cancelled = state.load(tree("obsolete.txt"), 2);
  reads[1].reject("stopped");
  await cancelled;
  assert.deepEqual(state.tree, tree("old.txt"));
  assert.deepEqual(state.lists, lists("old"));
  assert.equal(state.snapshot, 1);
  assert.equal(state.error, null);

  const next = state.load(tree("fresh.txt"), 3);
  reads[2].resolve(lists("fresh"));
  await next;
  assert.deepEqual(state.lists, lists("fresh"));
  assert.equal(state.snapshot, 3);
});

test("a stopped first diff page settles without enabling hunk actions", async () => {
  const { state, reads, pages, counts } = setup();
  const path = "selected.txt";
  const show = () => state.show({ kind: "file", side: "unstaged", path }, false, "", {});
  const cancelled = state.load(tree(path, false), 1, true);
  reads[0].resolve(lists("old"));
  await cancelled;
  show();
  pages[0].reply.reject("stopped");
  await turn();
  assert.equal(state.diffSettled, true);
  assert.equal(state.diffReady, false);
  assert.equal(state.diffError, null);
  state.count();
  assert.equal(counts.length, 1);

  const fresh = state.load(tree(path, false), 2);
  reads[1].resolve(lists("fresh"));
  await fresh;
  show();
  pages[1].reply.resolve({ diffs: [], next: null, files: 0 });
  await turn();
  assert.equal(state.diffReady, true);
});

test("refresh can retry a failed changelist read of the same snapshot", async () => {
  const { state, reads } = setup();
  const first = state.load(tree("file.txt"), 1);
  reads[0].reject("could not read changelists");
  await first;
  assert.equal(state.error, "could not read changelists");

  const refresh = state.load(tree("file.txt"), 1);
  reads[1].resolve(lists("retried"));
  await refresh;
  assert.deepEqual(state.lists, lists("retried"));
  assert.equal(state.error, null);
});

for (const diffFirst of [true, false]) {
  test(`Unstage reuses a single file diff when its changelist arrives ${diffFirst ? "after" : "before"} the diff`, async () => {
    const { state, reads, pages } = setup();
    const path = "selected.txt";
    const file = { kind: "file", side: "unstaged", path } as const;
    const inList = { ...file, list: "new" };
    const grouped = { tracked: [], untracked: [], lists: [] };
    const show = (target: typeof file | typeof inList) => state.show(target, false, "", grouped);
    const reading = state.load(tree(path, false), 2, true);
    show(file);
    const diff = { diffs: [{ file: { path }, hunks: [] }], next: null, files: 1 };
    if (diffFirst) {
      pages[0].reply.resolve(diff);
      await turn();
      assert.deepEqual(state.diffsOf, file);
    }

    reads[0].resolve(lists("new"));
    await reading;
    show(inList);
    assert.equal(pages.length, 1);
    if (!diffFirst) {
      pages[0].reply.resolve(diff);
      await turn();
    }
    assert.deepEqual(state.diffsOf, inList);
    assert.deepEqual(state.diffs, diff.diffs);
    assert.equal(state.diffReady, true);
  });
}

// An older changelist result, including an error, cannot replace the latest files and lists.
for (const fails of [false, true]) {
  const s = setup(), fresh = tree("fresh.txt");
  const old = s.state.load(tree("old.txt"), 1);
  const next = s.state.load(fresh, 2);
  s.reads[1].resolve(lists("new")); await next;
  if (fails) s.reads[0].reject(new Error("old failure")); else s.reads[0].resolve(lists("old"));
  await old;
  assert.deepEqual(s.state.tree, fresh);
  assert.equal(s.state.lists.lists[0].id, "new");
  assert.equal(s.state.error, null);
  assert.equal(s.listed, 1);
}

// A slow initial file read never asks the new repository for lists of the old one.
for (const fails of [false, true]) {
  const s = setup(), fresh = tree("fresh.txt");
  const old = s.state.load(null, 1);
  const next = s.state.load(fresh, 2);
  s.reads[0].resolve(lists("new")); await next;
  if (fails) s.files[0].reject(new Error("old files failed")); else s.files[0].resolve(tree("old.txt"));
  await old;
  assert.equal(s.reads.length, 1);
  assert.deepEqual(s.state.tree, fresh);
  assert.equal(s.state.error, null);
}

// An explicit refresh with the same snapshot supersedes older counts; closing drops late answers.
{
  const s = setup();
  const first = s.state.load(tree("old.txt", false), 1);
  s.reads[0].resolve(lists("old")); await first;
  const fresh = tree("fresh.txt");
  const next = s.state.load(fresh, 1, false, undefined, 1);
  assert.equal(s.reads.length, 2, "an explicit refresh starts immediately after a completed read");
  s.reads[1].resolve(lists("new")); await next;
  s.counts[0].resolve(tree("old.txt")); await turn();
  assert.deepEqual(s.state.tree, fresh);
  const closing = s.state.load(tree("closed.txt"), 3);
  s.state.stop();
  s.reads[2].resolve(lists("closed")); await closing;
  assert.deepEqual(s.state.tree, fresh);
  assert.equal(s.listed, 2);
}

for (const options of [{ mode: "collapsed" }, { allFolded: true }]) test(`folded working-copy pages require Show More in ${options.mode ?? "Collapse All"}`, async () => {
  const { state, pagingView, reads, pages } = setup();
  const tracked = ["a", "b", "c"].map(path => ({ path }));
  const loaded = state.load({ ...tree(""), unstaged: tracked }, 1);
  reads[0].resolve(null);
  await loaded;
  let clickMore!: () => void;
  const stop = runtime.effect_root(() => { clickMore = pagingView(state, options); });
  try {
    state.show({ kind: "all", side: "unstaged" }, false, "", { tracked });
    pages[0].reply.resolve({ diffs: [{ file: { path: "a" } }], files: 3, next: 1 });
    await turn();
    runtime.flush();
    assert.deepEqual(pages.map(page => page.from), [0]);
    clickMore();
    pages[1].reply.resolve({ diffs: [{ file: { path: "b" } }], files: 3, next: 2 });
    await turn();
    runtime.flush();
    assert.deepEqual(pages.map(page => page.from), [0, 1]);
  } finally { stop(); }
});

test("the first Show More reveals the incoming page when the first one spent the rendering budget", async () => {
  const { state, pagingView, reads, pages } = setup();
  const tracked = ["a", "b"].map(path => ({ path }));
  const loaded = state.load({ ...tree(""), unstaged: tracked }, 1);
  reads[0].resolve(null);
  await loaded;
  let clickMore!: (() => void) & { shown(): { files: { file: { path: string } }[]; hidden: number; left: number } };
  const stop = runtime.effect_root(() => { clickMore = pagingView(state); });
  try {
    state.show({ kind: "all", side: "unstaged" }, false, "", { tracked });
    pages[0].reply.resolve({ diffs: [{ file: { path: "a" }, hunks: [{ lines: { length: 4120 } }] }], files: 2, next: 1 });
    await turn();
    runtime.flush();
    assert.equal(clickMore.shown().left, -120);
    assert.equal(clickMore.shown().hidden, 0);
    assert.deepEqual(pages.map(page => page.from), [0]);
    clickMore();
    assert.deepEqual(pages.map(page => page.from), [0, 1]);
    pages[1].reply.resolve({ diffs: [{ file: { path: "b" } }], files: 2, next: null });
    await turn();
    runtime.flush();
    assert.deepEqual(clickMore.shown().files.map(({ file }) => file.path), ["a", "b"]);
  } finally { stop(); }
});

test("short hunks spend the rendering budget even when there are few lines", async () => {
  const { state, pagingView, reads, pages } = setup();
  const tracked = Array.from({ length: 40 }, (_, i) => ({ path: `f-${i}` }));
  const loaded = state.load({ ...tree(""), unstaged: tracked }, 1);
  reads[0].resolve(null);
  await loaded;
  const hunks = Array.from({ length: 10 }, () => ({ lines: { length: 3 } }));
  let clickMore!: (() => void) & { shown(): { files: { file: { path: string } }[]; hidden: number } };
  const stop = runtime.effect_root(() => { clickMore = pagingView(state, { allFolded: false }); });
  try {
    state.show({ kind: "all", side: "unstaged" }, false, "", { tracked });
    pages[0].reply.resolve({ diffs: tracked.map(file => ({ file, hunks })), files: tracked.length, next: null });
    await turn();
    assert.ok(clickMore.shown().hidden > 0);
    clickMore();
    assert.deepEqual(clickMore.shown().files.map(({ file }) => file), tracked);
    assert.equal(pages.length, 1, "files beyond the render budget were already read");
  } finally { stop(); }
});

test("short diff sections pass their unused render budget on to the other sections", () => {
  assert.deepEqual(shareDiffBudget(4000, [24, 5000]), [24, 3976]);
  assert.deepEqual(shareDiffBudget(4000, [5000, 24]), [3976, 24]);
  assert.deepEqual(shareDiffBudget(4000, [Infinity, 24, 96, Infinity]), [1940, 24, 96, 1940]);
  assert.deepEqual(shareDiffBudget(4000, [0, 24, 96]), [0, 24, 96]);
  assert.equal(shareDiffBudget(4000, [Infinity, Infinity, Infinity]).reduce((sum, budget) => sum + budget), 4000);
});

test("the render budget cuts a single file with hundreds of short hunks", async () => {
  const { state, pagingView, reads, pages } = setup();
  const loaded = state.load(tree("part.txt"), 1);
  reads[0].resolve(null);
  await loaded;
  const hunks = Array.from({ length: 400 }, () => ({ lines: { length: 3 } }));
  let clickMore!: (() => void) & { shown(): { cut: { lines: number[]; more: number; next: number } | null } };
  const stop = runtime.effect_root(() => { clickMore = pagingView(state, { allFolded: false }); });
  try {
    state.show({ kind: "file", side: "unstaged", path: "part.txt" }, false, "", {});
    pages[0].reply.resolve({ diffs: [{ file: { path: "part.txt" }, hunks }], files: 1, next: null });
    await turn();
    const cut = clickMore.shown().cut;
    assert.ok(cut);
    assert.equal(cut.lines.length, 166);
    assert.equal(cut.more, (400 - 166) * 3);
    assert.equal(cut.next, cut.more);
  } finally { stop(); }
});

for (const lineBudget of [4000, 2000, 8]) {
  test(`a render budget of ${lineBudget} defers a file when no hunk fits`, async () => {
    const { state, pagingView, reads, pages } = setup();
    const short = Array.from({ length: Math.floor(lineBudget / 24) }, (_, i) => ({ path: `f-${i}` }));
    const last = { path: "last.txt" };
    const tracked = [...short, last];
    const loaded = state.load({ ...tree(""), unstaged: tracked }, 1);
    reads[0].resolve(null);
    await loaded;
    const hunk = { lines: { length: 3 } };
    const diffs = [...short.map(file => ({ file, hunks: [hunk] })), { file: last, hunks: Array(30).fill(hunk) }];
    let clickMore!: (() => void) & { shown(): { files: typeof diffs; hidden: number; cut: unknown } };
    const stop = runtime.effect_root(() => { clickMore = pagingView(state, { allFolded: false, lineBudget }); });
    try {
      state.show({ kind: "all", side: "unstaged" }, false, "", { tracked });
      pages[0].reply.resolve({ diffs, files: diffs.length, next: null });
      await turn();
      assert.equal(clickMore.shown().files.length, short.length);
      assert.equal(clickMore.shown().cut, null);
      assert.equal(clickMore.shown().hidden, 1);
      clickMore();
      assert.deepEqual(clickMore.shown().files.map(({ file }) => file), tracked);
    } finally { stop(); }
  });
}

test("Smart paging reads past a leading folded file but caps a run of folded headers", async () => {
  const { state, pagingView, reads, pages } = setup();
  const tracked = Array.from({ length: 12 }, (_, i) => ({ path: `f-${i}` }));
  const loaded = state.load({ ...tree(""), unstaged: tracked }, 1);
  reads[0].resolve(null);
  await loaded;
  const stop = runtime.effect_root(() => { pagingView(state); });
  try {
    state.show({ kind: "all", side: "unstaged" }, false, "", { tracked });
    pages[0].reply.resolve({ diffs: [{ file: tracked[0], folded: true }], files: 12, next: 1 });
    await turn();
    runtime.flush();
    assert.deepEqual(pages.map(page => page.from), [0, 1]);
    pages[1].reply.resolve({ diffs: tracked.slice(1, 10).map(file => ({ file, folded: true })), files: 12, next: 10 });
    await turn();
    runtime.flush();
    assert.deepEqual(pages.map(page => page.from), [0, 1]);
  } finally { stop(); }
});

for (const staleFails of [false, true]) {
  test(`Changes retries from zero and ignores a stale page ${staleFails ? "failure" : "success"}`, async () => {
    const { state, pagingView, reads, pages } = setup();
    const tracked = ["old-a", "old-b", "new-a", "new-b"].map(path => ({ path }));
    const loaded = state.load({ ...tree(""), unstaged: tracked }, 1);
    reads[0].reject(new Error("lists failed"));
    await loaded;
    const show = (needle: string) => state.show({ kind: "all", side: "unstaged" }, false, "", { tracked }, compileFileFilter({ text: needle }));
    const offsets = () => pages.map(page => page.from);
    const diff = (path: string) => ({ file: { path } });
    const visible = () => state.diffs.map((d: ReturnType<typeof diff>) => d.file.path);
    const settle = async () => { await turn(); runtime.flush(); };
    let clickMore!: () => void;
    const stop = runtime.effect_root(() => { clickMore = pagingView(state); });
    try {
      show("old");
      pages[0].reply.resolve({ diffs: [diff("old-a")], next: 7, files: 2 });
      await settle();
      assert.deepEqual(offsets(), [0, 7]);

      show("new");
      assert.deepEqual(visible(), ["old-a"]);
      assert.equal(state.pending, 0);
      clickMore();
      assert.deepEqual(offsets(), [0, 7, 0]);
      pages[2].reply.reject(new Error("first page failed"));
      await settle();
      assert.equal(state.canRetry, true);
      assert.match(state.diffError, /first page failed/);
      show("new");
      clickMore();
      assert.deepEqual(offsets(), [0, 7, 0]);

      state.retry();
      state.retry();
      assert.deepEqual(offsets(), [0, 7, 0, 0]);
      assert.deepEqual(pages[3].paths, ["new-a", "new-b"]);
      pages[3].reply.resolve({ diffs: [diff("new-a")], next: 11, files: 2 });
      await settle();
      assert.deepEqual(offsets(), [0, 7, 0, 0, 11]);
      assert.deepEqual(visible(), ["new-a"]);

      if (staleFails) pages[1].reply.reject(new Error("stale page failed"));
      else pages[1].reply.resolve({ diffs: [diff("old-b")], next: null, files: 2 });
      await settle();
      clickMore();
      assert.deepEqual(offsets(), [0, 7, 0, 0, 11]);
      assert.deepEqual(visible(), ["new-a"]);
      assert.equal(state.diffError, null);
      assert.match(state.error, /lists failed/);

      pages[4].reply.resolve({ diffs: [diff("new-b")], next: null, files: 2 });
      await settle();
      assert.deepEqual(visible(), ["new-a", "new-b"]);
      assert.equal(state.pending, 0);
    } finally {
      stop();
    }
  });
}

test("working diff sections use the same snapshot and separate read lanes", async () => {
  const { state, section, reads, pages } = setup();
  const unstaged = [{ path: "partly.txt" }, { path: "new.txt" }];
  const staged = [{ path: "partly.txt" }];
  const load = state.load({ ...tree(""), staged, unstaged }, 4);
  reads[0].resolve(null);
  await load;

  const edits = section("unstaged");
  const fresh = section("untracked");
  const index = section("staged");
  edits.show({ kind: "files", side: "unstaged", paths: ["partly.txt"] }, false, "", {}, compileFileFilter({ text: "ignored" }));
  fresh.show({ kind: "files", side: "unstaged", paths: ["new.txt"] }, false, "", {}, compileFileFilter({ text: "ignored" }));
  index.show({ kind: "all", side: "staged" }, false, "", {});
  const diff = (path: string) => ({ file: { path } });
  assert.deepEqual(pages.map(({ paths, side, reading, lane }) => ({ paths, side, reading, lane })), [
    { paths: ["partly.txt"], side: "unstaged", reading: 4, lane: "changes-section-unstaged" },
    { paths: ["new.txt"], side: "unstaged", reading: 4, lane: "changes-section-untracked" },
    { paths: ["partly.txt"], side: "staged", reading: 4, lane: "changes-section-staged" },
  ]);
  pages[0].reply.resolve({ diffs: [diff("partly.txt")], files: 1, next: null });
  fresh.stop();
  pages[1].reply.resolve({ diffs: [diff("new.txt")], files: 1, next: null });
  pages[2].reply.resolve({ diffs: [diff("partly.txt")], files: 1, next: null });
  await turn();
  assert.equal(edits.diffsOf.side, "unstaged");
  assert.deepEqual(fresh.diffs, []);
  assert.equal(index.diffsOf.side, "staged");
});

test("working diff sections keep previous diffs while reloading and clear on show(null) or stop", async () => {
  const { state, section, reads, pages } = setup();
  const load1 = state.load({ ...tree(""), unstaged: [{ path: "a.txt" }] }, 1);
  reads[0].resolve(null);
  await load1;

  const edits = section("unstaged");
  const diff = (path: string, tag: string) => ({ file: { path }, tag });
  edits.show({ kind: "files", side: "unstaged", paths: ["a.txt"] }, false, "", {});
  pages[0].reply.resolve({ diffs: [diff("a.txt", "v1")], files: 1, next: null });
  await turn();
  assert.deepEqual(edits.diffs, [diff("a.txt", "v1")]);
  assert.deepEqual(edits.diffsOf, { kind: "files", side: "unstaged", paths: ["a.txt"] });

  const load2 = state.load({ ...tree(""), unstaged: [{ path: "a.txt" }, { path: "b.txt" }] }, 2);
  reads[1].resolve(null);
  await load2;

  edits.show({ kind: "files", side: "unstaged", paths: ["a.txt", "b.txt"] }, false, "", {});
  // While the new snapshot page is pending, previous diffs remain visible.
  assert.deepEqual(edits.diffs, [diff("a.txt", "v1")]);
  assert.deepEqual(edits.diffsOf, { kind: "files", side: "unstaged", paths: ["a.txt"] });

  pages[1].reply.resolve({ diffs: [diff("a.txt", "v2"), diff("b.txt", "v2")], files: 2, next: null });
  await turn();
  assert.deepEqual(edits.diffs, [diff("a.txt", "v2"), diff("b.txt", "v2")]);
  assert.deepEqual(edits.diffsOf, { kind: "files", side: "unstaged", paths: ["a.txt", "b.txt"] });

  edits.show(null, false, "", {});
  assert.deepEqual(edits.diffs, []);
  assert.equal(edits.diffsOf, null);

  edits.show({ kind: "files", side: "unstaged", paths: ["a.txt"] }, false, "", {});
  pages[2].reply.resolve({ diffs: [diff("a.txt", "v3")], files: 1, next: null });
  await turn();
  assert.deepEqual(edits.diffs, [diff("a.txt", "v3")]);
  edits.stop();
  assert.deepEqual(edits.diffs, []);
  assert.equal(edits.diffsOf, null);
});

test("an older Stop cannot release a newer count lane, and counts preserve snapshot paths", async () => {
  const { state, panel, reads, counts, stops } = setup();
  const second = panel();
  const load = [state, second].map((p, index) => p.load(tree("part.txt", false), index + 1));
  reads.forEach(r => r.resolve(null));
  await Promise.all(load);
  state.suspendCounts();
  second.suspendCounts();
  stops[0].resolve(null);
  await turn();
  second.resumeCounts();
  await turn();
  assert.equal(counts.length, 2);
  stops[1].resolve(null);
  await turn();
  assert.equal(counts.length, 3);
  counts[2].resolve({ staged: [], unstaged: [{ additions: 3, deletions: 1, binary: false }] });
  await turn();
  assert.deepEqual(second.tree.unstaged, [{ path: "part.txt", additions: 3, deletions: 1, binary: false }]);
  assert.equal(second.tree.counted, true);
});

test("returning to Changes resumes the count, but closing an inactive panel does not", async () => {
  const code = fs.readFileSync(new URL("../src/lib/ChangesPanel.svelte", import.meta.url), "utf8");
  const end = code.lastIndexOf("  $effect(", code.indexOf("    const history = backgroundHistory;"));
  const effect = code.slice(0, end).trimEnd().split("\n\n").at(-1)!;
  const { state, reads, counts, stops } = setup();
  const load = state.load(tree("part.txt", false), 1);
  reads[0].resolve(null);
  await load;
  const active = runtime.state(true);
  const close = runtime.effect_root(() => {
    Function("$effect", "scope", "reads", "untrack", effect)(
      runtime.render_effect, { isActive: () => runtime.get(active) }, state, runtime.untrack);
  });
  const activate = (value: boolean) => {
    runtime.set(active, value);
    runtime.flush();
  };
  try {
    activate(false);
    counts[0].resolve(totals(30, 20));
    stops[0].resolve(null);
    await turn();
    assert.equal(state.tree.counted, false);
    assert.equal(counts.length, 1);

    activate(true);
    assert.equal(counts.length, 2, "the current snapshot is counted again");
    counts[1].resolve(totals(3, 2));
    await turn();
    assert.deepEqual(state.tree, totals(3, 2));

    const fresh = state.load(tree("part.txt", false), 2);
    reads[1].resolve(null);
    await fresh;
    assert.equal(counts.length, 3);
  } finally {
    activate(false);
    close();
  }
  stops[1].resolve(null);
  counts[2].resolve(totals(10, 4));
  await turn();
  assert.equal(counts.length, 3);
  assert.equal(state.tree.counted, false);
});

test("open_working_diffs_follow_rule_revision", async () => {
  const config = (path: string, mark: string | null) => ({
    path, hunks: [{ lines: [{ kind: "added", text: ["DB_PASS", "WORD=", "a1b2c"].join(""), secret: mark }] }],
  });
  const custom = config("a", "Custom text rule 1");
  const builtin = config("a", "Password");
  const disabled = config("a", null);
  for (const side of ["staged", "unstaged"] as const) {
    for (const sectioned of [false, true]) {
      const { state, section, reads, pages, stops, files, counts } = setup();
      const paths = ["a", "b"];
      const changes = paths.map(path => ({ path }));
      const load = state.load({ ...tree("a"), staged: changes, unstaged: changes }, 7);
      reads[0].resolve(null);
      await load;
      const panel = sectioned ? section(side) : state;
      const target = { kind: "files", side, paths };
      const show = (revision: number) => panel.show(target, false, "3:false:100", {}, undefined, revision);
      show(1);
      pages[0].reply.resolve({ diffs: [custom], next: 1, files: 2 });
      await turn();
      panel.loadMore();
      show(2);
      assert.deepEqual(panel.diffs, []);
      assert.equal(panel.more, null);
      assert.deepEqual(stops[0].lanes, [pages[0].lane]);
      stops[0].resolve();
      await turn();
      pages[2].reply.resolve({ diffs: [disabled], next: 1, files: 2 });
      await turn();
      panel.loadMore();
      assert.equal(pages[3].from, 1);
      pages[1].reply.resolve({ diffs: [config("b", "Custom text rule 1")], next: null, files: 2 });
      await turn();
      assert.deepEqual(panel.diffs, [disabled]);
      pages[3].reply.resolve({ diffs: [config("b", null)], next: null, files: 2 });
      await turn();
      assert.deepEqual(panel.diffs, [disabled, config("b", null)]);
      assert.deepEqual(panel.diffsOf, target);
      show(2);
      assert.equal(pages.length, 4);
      show(3);
      for (const stop of stops) stop.resolve();
      await turn();
      pages[4].reply.resolve({ diffs: [custom], next: 1, files: 2 });
      await turn();
      assert.deepEqual(panel.diffs, [custom]);
      panel.loadMore();
      show(4);
      for (const stop of stops) stop.resolve();
      await turn();
      pages[6].reply.resolve({ diffs: [builtin], next: 1, files: 2 });
      pages[5].reply.reject(new Error("late"));
      await turn();
      assert.equal(panel.diffError, null);
      assert.deepEqual(panel.diffs, [builtin]);
      assert.deepEqual(panel.diffsOf, target);
      assert.deepEqual([reads.length, files.length, counts.length], [1, 0, 0]);
    }
  }
});

test("only a rule refresh keeps the picked lines available to the matching hunk", async () => {
  const { panel, reads, pages, stops } = setup();
  let resets = 0;
  const state = panel(() => resets++);
  const load = state.load(tree("a"), 1);
  reads[0].resolve(null);
  await load;
  const show = (revision: number, whole = false) => state.show({ kind: "file", side: "unstaged", path: "a" }, whole, "", {}, undefined, revision);
  const page = { diffs: [], next: null, files: 0 };
  show(1);
  pages[0].reply.resolve(page);
  await turn();
  assert.equal(resets, 1);
  // The tab stays hidden through both changes and reopens on the same diff.
  state.invalidateRules(2);
  state.invalidateRules(3);
  assert.equal(stops.length, 1);
  show(3);
  stops[0].resolve();
  await turn();
  pages[1].reply.resolve(page);
  await turn();
  assert.equal(resets, 1);
  show(3, true);
  pages[2].reply.resolve(page);
  await turn();
  assert.equal(resets, 2);
});

test("picked lines follow matching bytes only in the same file and section", () => {
  const component = fs.readFileSync(new URL("../src/lib/ChangesDiff.svelte", import.meta.url), "utf8");
  const source = component.slice(component.indexOf("  let picked: { hunk:"), component.indexOf("  const changedLines ="));
  const old = { check: "abc", header: "@@" };
  const reloaded = { ...old };
  const selection = { hunk: old, lines: [3], anchor: 3 };
  const target = { kind: "file", side: "unstaged", path: "a" };
  const diff = (path: string, hunk: typeof old) => ({ file: { path }, hunks: [hunk] });
  const bind = Function("sameShown", "sel", "diffsOf", "scopedDiffs", `
    let pending = 0, update;
    const $effect = (run) => update = run;
    ${ts.transpile(source)}
    update();
    return (view, diffs, left = 0) => {
      diffsOf = view; scopedDiffs = diffs; pending = left; update(); return sel;
    };
  `);
  const reload = () => bind(sameShown, selection, target, [diff("a", old)]);
  const show = reload();
  show(null, []);
  show(target, [diff("b", reloaded)], 1);
  const next = show(target, [diff("b", reloaded), diff("a", reloaded)]);
  assert.equal(next.hunk, reloaded);
  assert.deepEqual(next.lines, selection.lines);
  assert.equal(reload()(target, [diff("b", reloaded)]), null);
  assert.equal(reload()(target, [diff("a", { ...reloaded, check: "changed" })]), null);
  assert.notEqual(reload()({ ...target, side: "staged" }, [diff("a", reloaded)])?.hunk, reloaded);
});

test("hidden sections clear together during a pending file list and reload only on activation", async () => {
  const { state, section, reads, pages, stops } = setup();
  const panels = [section("one"), section("two")];
  const target = { kind: "files", side: "unstaged", paths: ["a"] };
  const show = (revision: number) => panels.forEach(panel => panel.show(target, false, "", {}, undefined, revision));
  const first = state.load(tree("a"), 1);
  reads[0].resolve(null);
  await first;
  show(1);
  for (const page of pages) page.reply.resolve({ diffs: [{ path: "a" }], next: null, files: 1 });
  await turn();
  const second = state.load(tree("a"), 2);
  state.invalidateRules(2, panels);
  assert.deepEqual(stops[0].lanes, ["changes-section-one", "changes-section-two"]);
  assert.equal(stops.length, 1);
  stops[0].resolve();
  reads[1].resolve(null);
  await second;
  assert.equal(pages.length, 2);
  for (const panel of panels) assert.deepEqual(panel.diffs, []);
  show(2);
  await turn();
  assert.equal(pages.length, 4);
});
