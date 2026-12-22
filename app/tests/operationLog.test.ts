import { fileListDefaults } from "../src/lib/fileListSettings.ts";
import { ReadLane } from "../src/lib/reads.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { test } from "node:test";
import type { OpEntry, ReflogEntry, SnapshotComparison } from "../src/lib/types.ts";
import * as view from "../src/lib/operationLogView.ts";
import { stepTarget } from "../src/lib/operationLogView.ts";
import { reflogKey, stepDates } from "../src/lib/operationLogFilters.ts";
import { shortId, splitPath } from "../src/lib/format.ts";

const sha = "a".repeat(40);
const head = { branch: "refs/heads/main", commit: sha };
const entries: OpEntry[] = ["b".repeat(40), "c".repeat(40), sha + ":8", sha + ":7"].map((id, i) => ({
  id, time: 1797200000, expires: 1799792000, kind: "stage", title: "Stage", detail: "file.txt",
  failed: false, headBefore: head, headAfter: head, refs: [], stash: null, rewrites: null,
  before: { worktree: sha, index: String(i + 1).repeat(40) },
  after: { worktree: sha, index: String(i).repeat(40) },
}));

test("target uses the full unfiltered log", () => {
  assert.deepEqual(stepTarget(entries, entries[0].id), { id: entries[0].id, after: false, later: 0 });
  assert.deepEqual(stepTarget(entries, entries[3].id), { id: entries[3].id, after: true, later: 3 });
  const visible = entries.filter(entry => entry.before.index === "4".repeat(40));
  assert.deepEqual(stepTarget(entries, visible[0].id), { id: sha + ":7", after: true, later: 3 });
  assert.equal(stepTarget(entries, sha), null);
  assert.equal(stepTarget(entries, "missing"), null);
});

test("operation changes distinguish the commit, index, working files and HEAD", () => {
  const stage = entries[0];
  assert.deepEqual(view.operationSources(stage), ["index"]);
  assert.deepEqual(view.operationSources({ ...stage, kind: "unstage" }), ["index"]);
  const commit = { ...stage, kind: "commit", title: "Commit to main", after: stage.before,
    headAfter: { ...head, commit: "d".repeat(40) } };
  assert.deepEqual(view.operationSources(commit), ["commit"]);
  assert.deepEqual(view.operationSources({ ...commit, title: "Amend the last commit on main" }), ["commit", "head"]);
  assert.deepEqual(view.operationSources({ ...commit, title: "Apply 3 patch files to main" }), ["head"]);
  assert.deepEqual(view.operationSources({ ...commit, headBefore: { ...head, commit: null } }), ["commit"]);
  assert.deepEqual(view.operationSources({ ...commit, headAfter: head, failed: true }), []);
  const reset = { ...commit, kind: "reset", title: "Hard reset main", after: { ...stage.after, worktree: "e".repeat(40) } };
  assert.deepEqual(view.operationSources(reset), ["worktree", "index", "head"]);
  assert.deepEqual(view.operationSources({ ...reset, before: { ...stage.before, index: null } }), ["worktree", "head"]);
  assert.deepEqual(view.operationSources({ ...reset, after: stage.before }), ["head"]);
  assert.deepEqual(view.operationSources({ ...reset, kind: "branch", after: stage.before, headAfter: head }), []);
});

test("saved tree follows the restore side", () => {
  for (const options of [{}, { index: null }, { operation: true }]) {
    const [latest, older] = entries.slice(0, 2).map((entry, i) => ({
      ...entry,
      before: { ...entry.before, worktree: String(i + 5).repeat(40), ...options },
      after: { ...entry.after, worktree: String(i + 7).repeat(40), ...options },
    }));
    assert.equal(view.savedTree(latest, false), latest.before.worktree);
    assert.equal(view.savedTree(older, true), older.after.worktree);
  }
});

test("Save As keeps the chosen snapshot while the dialog is open and reports only completed writes", async () => {
  const browse = fs.readFileSync(new URL("../src/lib/BrowseView.svelte", import.meta.url), "utf8");
  const action = browse.slice(browse.indexOf("  async function saveAs("), browse.indexOf("  function compare("));
  const mount = Function("api", "confirm", "rev", "save", "shortId", "splitPath", ts.transpile(`
    ${action}
    return { saveAs, switchTree: value => rev = value };
  `, { target: ts.ScriptTarget.ES2022 }));
  const writes: string[][] = [];
  const messages: string[] = [];
  const dialog = Promise.withResolvers<string | null>();
  const api = { saveFileAt: async (...args: string[]) => { writes.push(args); } };
  const confirm = { say: (_text: string, tone: string) => messages.push(tone) };
  const open = (save: () => Promise<string | null>) => mount(api, confirm, sha, save, shortId, splitPath);
  const path = "src/копия 1.bin";
  const viewer = open(() => dialog.promise);
  const pending = viewer.saveAs(path);
  viewer.switchTree("b".repeat(40));
  api.saveFileAt = async () => { throw new Error("Other repository"); };
  dialog.resolve("/copy.bin");
  await pending;
  assert.deepEqual(writes, [[sha, path, "/copy.bin"]]);
  assert.deepEqual(messages, ["done"]);
  await open(async () => null).saveAs(path);
  assert.deepEqual(messages, ["done"]);
  await open(async () => "/copy.bin").saveAs(path);
  await open(async () => { throw new Error("No dialog"); }).saveAs(path);
  assert.deepEqual(messages, ["done", "error", "error"]);
});

test("step headings keep multi-word actions together without the branch or SHA", () => {
  for (const [title, name] of [
    ["Check out topic", "Check out"], ["Force push main to origin", "Force push"],
    ["Hard reset main to abc1234", "Hard reset"], ["Create branch sample", "Create branch"],
    ["Pull and push main", "Pull and push"], ["Unstage src/file", "Unstage"],
  ]) assert.equal(view.operationName({ ...entries[0], title }), name);
});

// Run the actual state with controlled replies from the repository.
const source = fs.readFileSync(new URL("../src/lib/oplog.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
const component = fs.readFileSync(new URL("../src/lib/OperationLog.svelte", import.meta.url), "utf8");
const effects = component.slice(component.indexOf("  const view ="), component.indexOf("  const groups ="));
const menuWrites = component.slice(component.indexOf("  function compare("), component.indexOf("</script>"));
const reflogView = fs.readFileSync(new URL("../src/lib/ReflogView.svelte", import.meta.url), "utf8");
const reflogEffect = reflogView.slice(reflogView.indexOf("  $effect("), reflogView.indexOf("  export function focusRow"));
const changesView = fs.readFileSync(new URL("../src/lib/OperationChanges.svelte", import.meta.url), "utf8");
const changesEffect = changesView.slice(changesView.indexOf("  $effect.pre("), changesView.indexOf("  let viewer"));
const listView = fs.readFileSync(new URL("../src/lib/OperationList.svelte", import.meta.url), "utf8");
const listState = listView.slice(listView.indexOf("  let top ="), listView.indexOf("</script>"));
const deepView = fs.readFileSync(new URL("../src/lib/DeepRecoveryView.svelte", import.meta.url), "utf8");
const deepEffects = deepView.slice(deepView.indexOf("  $effect("), deepView.indexOf("  export function focusRow"));
const snapshotSource = fs.readFileSync(new URL("../src/lib/snapshotComparison.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
const panel = fs.readFileSync(new URL("../src/lib/SnapshotPanel.svelte", import.meta.url), "utf8");
const panelEffects = panel.slice(panel.indexOf("  const comparison ="), panel.indexOf("  function copyCommand"));
const compiled = compileModule(ts.transpile(`${source}
  ${snapshotSource}
  function mountSnapshot(scope, entry, after, version, run, onClose) {
    const { oplog, confirm } = scope;
    ${panelEffects}
    return { comparison, goBack, get label() { return label; }, get blocked() { return blocked; } };
  }
  function mountReflog(oplog) {
    const isActive = () => true;
    let version = $state(0);
    const today = 0;
    const view = $derived(oplog.screen);
    const log = $derived(view.reflog);
    const rows = $derived(log.entries.map(entry => ({ key: entry.id })));
    ${reflogEffect}
    return { refresh: () => version++ };
  }
  function mountList(ResizeObserver) {
    let items = $state.raw([]);
    const keyOf = item => item.id;
    ${listState}
    return { measure, load: ids => { items = ids.map(id => ({ id })); }, offsets: () => offsets };
  }
  function mountChanges(api) {
    const oplog = new OplogState(api);
    let source = $state("worktree"), canRead = $state(true);
    let recorded = $state.raw(), failure = $state(), live = false, attempt = 0, id = "step";
    ${changesEffect}
    return {
      choose(next, readable = true) { source = next; canRead = readable; },
      state: () => ({ recorded, failure }),
    };
  }
  function mountDeep(oplog, popover = false) {
    const view = $derived(popover ? oplog.menu : oplog.screen);
    const deep = $derived(view.deep);
    const files = $derived(deep.category === "files");
    const result = $derived(oplog.recovery);
    const rows = $derived((result?.[deep.category] ?? []).map(entry => ({ key: entry.id })));
    let menu, zoomed;
    ${deepEffects}
  }
  function mountMenu(oplog, scope, run, stepList) {
    let version = $state(0);
    ${effects}
    ${menuWrites}
    return { refresh: () => version++, setTab, write: (...args) => write(...args) };
  }`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }),
  { filename: "oplog.svelte.js", generate: "client" }).js.code.replace(/^import .*;$/gm, "");
const { OplogState, mountMenu, mountDeep, mountList, mountChanges, mountReflog, isRedo, undoRequest, SnapshotComparisonState, mountSnapshot } = Function(
  "fileListDefaults", "ReadLane", "$", "windowApi", "untrack", "stepTarget", "sameTarget", "relativeTime", "stepDates", "onDestroy",
  compiled + "; return { OplogState, mountMenu, mountDeep, mountList, mountChanges, mountReflog, isRedo, undoRequest, SnapshotComparisonState, mountSnapshot };",
)(fileListDefaults, ReadLane, runtime, {}, runtime.untrack, stepTarget, view.sameTarget, () => "Just now", stepDates, (cleanup: () => void) => runtime.user_effect(() => cleanup));

function comparisonState(compareSnapshot: (id: string, after: boolean) => Promise<SnapshotComparison>) {
  const api = { compareSnapshot, stopReads: async () => {} };
  return new SnapshotComparisonState({ id: 1, api, oplog: new OplogState(api) });
}

function comparison(commit: string): SnapshotComparison {
  return {
    comparison: {
      baseId: sha, targetId: sha, mergeBase: null, ahead: [], behind: [], aheadCount: 0, behindCount: 0,
      mode: "tips", from: sha, files: [], command: "",
    },
    refs: [], headThen: { ...head, commit }, headNow: head, stagingDiffers: true,
  };
}

test("late comparison cannot replace another target", async () => {
  const first = Promise.withResolvers<SnapshotComparison>();
  const second = Promise.withResolvers<SnapshotComparison>();
  const current = comparisonState((id, after) => {
    assert.equal(after, true);
    if (id === sha + ":8") return first.promise;
    assert.equal(id, sha + ":7");
    return second.promise;
  });
  const readingA = current.load(stepTarget(entries, entries[2].id)!, 1);
  const readingB = current.load(stepTarget(entries, entries[3].id)!, 1);
  assert.equal(current.loading, true);
  const b = comparison("b".repeat(40));
  second.resolve(b);
  await readingB;
  first.resolve(comparison(sha));
  await readingA;
  assert.equal(current.result?.headThen.commit, b.headThen.commit);
  assert.equal(current.loading, false);
  assert.equal(current.error, null);
});

test("a new side or version clears the snapshot and invalidation drops late errors", async () => {
  const target = stepTarget(entries, entries[0].id)!;
  const late = Promise.withResolvers<SnapshotComparison>();
  const current = comparisonState(async (_, after) => after ? late.promise : comparison(sha));
  await current.load(target, 1);
  assert.equal(current.result?.stagingDiffers, true);
  const refresh = current.load(target, 2);
  assert.equal(current.result, null);
  await refresh;
  assert.equal(current.result?.stagingDiffers, true);
  const pending = current.load({ ...target, after: true, later: 1 }, 2);
  assert.equal(current.result, null);
  current.invalidate();
  late.reject("closed");
  await pending;
  assert.equal(current.loading, false);
  assert.equal(current.error, null);
  assert.equal(current.result, null);
});

test("refresh keeps the viewer for the same two trees and updates the index and refs", async () => {
  const target = stepTarget(entries, entries[0].id)!;
  const snapshot = comparison(sha);
  const current = comparisonState(async () => structuredClone(snapshot));
  await current.load(target, 1);
  const files = current.result.comparison;
  snapshot.stagingDiffers = false;
  snapshot.refs = [{ name: "refs/heads/main", before: sha, after: null }];
  const refresh = current.load(target, 2);
  assert.equal(current.result, null);
  assert.equal(current.preview?.comparison, files);
  await refresh;
  assert.equal(current.result.comparison, files);
  assert.equal(current.result.stagingDiffers, false);
  assert.deepEqual(current.result.refs, snapshot.refs);
  snapshot.comparison.targetId = "b".repeat(40);
  await current.load(target, 3);
  assert.notEqual(current.result.comparison, files);
  const second = current.result.comparison;
  snapshot.comparison.from = "c".repeat(40);
  await current.load(target, 4);
  assert.notEqual(current.result.comparison, second);
  const other = current.load(stepTarget(entries, entries[1].id)!, 4);
  assert.equal(current.preview, null);
  await other;
});

test("opening the log shares the History read and forget discards its reply", async () => {
  const request = Promise.withResolvers<OpEntry[]>();
  let reads = 0;
  const log = new OplogState({ operationLog: () => { reads++; return request.promise; } });
  const loading = log.load();
  log.loadOnOpen();
  assert.equal(reads, 1);
  log.forget();
  request.resolve(entries);
  await loading;
  assert.deepEqual(log.entries, []);
  assert.equal(log.loading, false);
});

test("Undo and other repositories cannot replace screen selection or filters", () => {
  const log = new OplogState();
  const other = new OplogState();
  log.screen.tab = "deep";
  log.screen.deep.category = "stashes";
  log.screen.steps.selected = entries[3].id;
  log.screen.steps.expanded = entries[3].id;
  log.screen.steps.anchor = { key: entries[3].id, offset: 5 };
  log.screen.steps.collapsed = ["2026-12-13"];
  log.screen.steps.details = "changes";
  log.screen.filter("remote", "", "topic", true);
  log.menu.tab = "reflog";
  log.menu.filter("head", "reset");
  assert.equal(log.screen.tab, "deep");
  assert.equal(log.screen.reflog.filters.text, "topic");
  assert.equal(log.screen.reflog.selected, null);
  assert.equal(log.menu.steps.selected, null);
  assert.equal(other.screen.steps.selected, null);
  assert.equal(other.screen.deep.category, "commits");
  log.forget();
  assert.deepEqual(log.screen.steps, other.screen.steps);
  assert.deepEqual(log.screen.deep, other.screen.deep);
  assert.deepEqual(log.screen.reflog, other.screen.reflog);
  assert.equal(log.menu.tab, "steps");
  assert.deepEqual(log.menu.reflog, other.menu.reflog);
});

test("a late reflog reply cannot overwrite a new filter or reopen a forgotten log", async () => {
  const first = Promise.withResolvers<unknown>();
  const last = Promise.withResolvers<unknown>();
  const log = new OplogState({ stopReads: async () => {}, reflogEntries: ({ text }: { text: string }) => text ? last.promise : first.promise });
  const old = log.loadReflog(log.screen);
  log.screen.filter("", "", "topic");
  const latest = log.loadReflog(log.screen);
  first.resolve({ entries: [], total: 0, lostTotal: 0, empty: true });
  await old;
  assert.equal(log.screen.reflog.loading, true);
  assert.equal(log.screen.reflog.empty, false);
  log.forget();
  last.reject(new Error("old repository"));
  await latest;
  assert.equal(log.screen.reflog.error, null);
  assert.equal(log.screen.reflog.loading, false);
});

test("a dated reflog query resets the page and keeps the untruncated lost count", async () => {
  const calls: unknown[] = [];
  const moves: ReflogEntry[] = Array.from({ length: 80 }, (_, i) => ({
    id: i.toString(16).padStart(40, "a"), selector: `topic@{${i}}`, source: "topic", remote: false,
    time: +new Date(2026, 11, 14) / 1000 - i, kind: "reset", message: "reset: moving to HEAD~1",
    authorName: "Alice", authorEmail: "alice@example.test", summary: "Moved", parents: [sha],
    lost: true, lostCount: 1, within: null, expires: null,
  }));
  const log = new OplogState({ reflogEntries: async (query: unknown) => {
    calls.push(query);
    return { entries: moves, total: 140, lostTotal: 98, empty: false };
  } });
  log.screen.reflog.limit = 160;
  log.screen.filter("local", "reset", "Alice", true, { first: "2026-12-13", last: "2026-12-14" });
  await log.loadReflog(log.screen);
  assert.deepEqual(calls, [{ source: "local", kind: "reset", text: "Alice", allMoves: true, limit: 80,
    from: +new Date(2026, 11, 13) / 1000, until: +new Date(2026, 11, 15) / 1000 }]);
  assert.equal(log.screen.reflog.lostTotal, 98);
  assert.equal(log.screen.reflog.entries.length, 80);
  log.screen.filter("remote", "", "", true);
  assert.equal(log.screen.reflog.lostTotal, 0);
  assert.equal(log.screen.reflog.date, "Any date");
});

test("typing stops the previous reflog read and retries only the last query after 200 ms", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read = Promise.withResolvers<unknown>();
  const calls: string[] = [];
  const log = new OplogState({
    reflogEntries: async ({ text }: { text: string }) => {
      calls.push(text);
      if (!text) return read.promise;
      if (calls.length === 2) throw new Error("temporarily unavailable");
      return { entries: [], total: 0, lostTotal: 0, empty: false };
    },
    stopReads: async (lanes: string[]) => {
      assert.deepEqual(lanes, ["reflog"]);
      read.reject(new Error("stopped"));
    },
  });
  log.screen.tab = "reflog";
  t.after(runtime.effect_root(() => { mountReflog(log); }));
  runtime.flush();
  t.mock.timers.tick(0);
  for (const text of ["i", "id"]) {
    log.screen.updateReflog({ text }, true);
    runtime.flush();
    t.mock.timers.tick(199);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [""]);
    assert.equal(log.screen.reflog.error, null);
  }
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["", "id"]);
  assert.match(log.screen.reflog.error, /temporarily unavailable/);
  await log.loadReflog(log.screen);
  assert.equal(log.screen.reflog.error, null);
  assert.deepEqual(calls, ["", "id", "id"]);
});

test("the menu waits for the repository's single reflog lane", async () => {
  const request = Promise.withResolvers<unknown>();
  const calls: string[] = [];
  const log = new OplogState({ reflogEntries: ({ source }: { source: string }) => {
    calls.push(source);
    return source ? { entries: [], total: 0, lostTotal: 0, empty: false } : request.promise;
  } });
  const screen = log.loadReflog(log.screen);
  log.menu.filter("head");
  const menu = log.loadReflog(log.menu);
  assert.deepEqual(calls, [""]);
  request.resolve({ entries: [], total: 0, lostTotal: 0, empty: true });
  await Promise.all([screen, menu]);
  assert.deepEqual(calls, ["", "head"]);
  assert.equal(log.screen.reflog.empty, true);
  assert.equal(log.menu.reflog.empty, false);
});

test("opening Undo does not reload the screen's reflog", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  const log = new OplogState({
    operationLog: async () => [],
    reflogEntries: async ({ source }: { source: string }) => {
      calls.push(source);
      return { entries: [], total: 0, lostTotal: 0, empty: true };
    },
  });
  async function settle() {
    runtime.flush();
    t.mock.timers.tick(0);
    await new Promise(resolve => setImmediate(resolve));
    runtime.flush();
  }
  log.screen.tab = "reflog";
  let refresh!: () => void;
  t.after(runtime.effect_root(() => { refresh = mountReflog(log).refresh; mountMenu(log); }));
  await settle();
  log.open = true;
  await settle();
  assert.deepEqual(calls, [""]);
  log.menu.tab = "reflog";
  log.menu.filter("head");
  await settle();
  assert.deepEqual(calls, ["", "head"]);
  log.open = false;
  await settle();
  refresh();
  await settle();
  assert.deepEqual(calls, ["", "head", ""]);
});

test("leaving Deep Recovery stops only the scan started in that view", async (t) => {
  const request = Promise.withResolvers<unknown>();
  const result = { commits: [], stashes: [], files: [] };
  let stops = 0;
  const log = new OplogState({
    recoveryScan: () => request.promise,
    stopReads: async () => { stops++; },
    operationLog: async () => [],
  });
  let leaveMenu!: () => void;
  t.after(runtime.effect_root(() => {
    const menu = mountMenu(log);
    leaveMenu = () => menu.setTab("steps");
  }));
  log.menu.tab = "deep";
  log.screen.tab = "deep";
  const leaveScreen = runtime.effect_root(() => mountDeep(log));
  runtime.flush();
  const scan = log.scan(log.screen);
  log.open = true;
  leaveMenu();
  assert.ok(log.scanning);
  assert.equal(stops, 0);
  request.resolve(result);
  await scan;
  assert.equal(log.recovery, result);

  const next = log.scan(log.screen);
  leaveScreen();
  await next;
  assert.equal(stops, 1);
  assert.equal(log.recovery, null);
  const manual = log.scan(log.menu);
  log.stopScan();
  await manual;
  assert.equal(stops, 2);
  const closing = log.scan(log.menu);
  log.forget();
  await closing;
  assert.equal(stops, 3);
  assert.equal(log.recovery, null);
});

test("layout retains anchor across day folds", async () => {
  const view = await import("../src/lib/operationLogView.ts");
  const rows = entries.map((entry, i) => ({
    key: entry.id, entry, group: { key: i < 2 ? "today" : "yesterday", label: i < 2 ? "Today" : "Yesterday" },
  }));
  const first = view.operationLayout(rows, [], true, rows[0].key, 200);
  // Two headers and two rows before the first entry of yesterday, plus open details.
  const anchor = view.operationAnchor(first, 333);
  assert.deepEqual(anchor, { key: sha + ":8", offset: 5 });
  const folded = view.operationLayout(rows, ["today"], true, rows[0].key, 200);
  assert.equal(view.anchorTop(folded, anchor), 69);
  assert.equal(folded.height, 128);
  const larger = view.operationLayout(rows, ["today"], false, null, 0);
  assert.equal(view.anchorTop(larger, { key: sha + ":7", offset: 3 }), 111);
  assert.equal(view.anchorTop(larger, { key: rows[0].key, offset: 3 }), 0);
  assert.equal(view.anchorTop(larger, null), 0);
  const dayAnchor = view.operationAnchor(first, 301);
  const flat = view.operationLayout(rows.map(({ key, entry }) => ({ key, entry })), [], true, null, 0);
  assert.equal(view.anchorTop(flat, dayAnchor), 69, "a hidden header falls back to the first step of that day");
});

test("virtual scrolling keeps only the open panel outside the visible range", async () => {
  const view = await import("../src/lib/operationLogView.ts");
  const rows = Array.from({ length: 10_000 }, (_, i) => ({ key: String(i), entry: i }));
  const model = view.operationLayout(rows, [], true, "10", 510);
  assert.equal(model.height, 320510);
  const visible = view.visibleOperations(model, 320190, 320);
  assert.equal(visible[0].key, "10");
  assert.equal(visible.at(-1)?.key, "9999");
  assert.ok(visible.length < 50);
  assert.equal(view.visibleOperations(model, 510, 100).filter(row => row.key === "10").length, 1);
});

test("day headings cross local midnight and snapshot labels count complete days", async () => {
  const view = await import("../src/lib/operationLogView.ts");
  const now = new Date(2026, 11, 14, 0, 0).getTime() / 1000;
  assert.equal(view.dayGroup(now, now).label, "Today, Dec 14, 2026");
  assert.equal(view.dayGroup(now - 1, now).label, "Yesterday, Dec 13, 2026");
  assert.equal(view.dayGroup(now - 86401, now).label, "Dec 12, 2026");
  assert.equal(view.snapshotLabel(now + 3 * 86400 - 1, now), "2 days left");
  assert.equal(view.snapshotLabel(now + 86400, now), "1 day left");
  assert.equal(view.snapshotLabel(now + 86399, now), "<1 day left");
  assert.equal(view.snapshotLabel(now, now), "Expired");
});

test("narrow width temporarily drops secondary columns and preserves the operation", async () => {
  const view = await import("../src/lib/operationLogView.ts");
  const columns = [
    { key: "time", label: "Time", width: 80, priority: 2 },
    { key: "operation", label: "Operation" },
    { key: "branch", label: "Branch", width: 160, priority: 1 },
  ];
  assert.deepEqual(view.visibleColumns(columns, 320).map(c => c.key), ["time", "operation"]);
  assert.deepEqual(view.visibleColumns(columns, 160).map(c => c.key), ["operation"]);
  assert.deepEqual(view.visibleColumns(columns, 900), columns);
});

test("shorter Git expiry does not cancel the later Oxbow retention refresh", async () => {
  const view = await import("../src/lib/operationLogView.ts");
  const time = new Date(2026, 11, 1, 12).getTime() / 1000;
  const entry = { time, expires: time + 86400 };
  const last = time + 7 * 86400;
  assert.equal(view.nextOperationUpdate([entry], 7, entry.expires).refresh, entry.expires + 1);
  assert.equal(view.nextOperationUpdate([entry], 7, entry.expires + 1).refresh, last + 1);
  assert.deepEqual(view.nextOperationUpdate([entry], 7, last), { next: last + 1, refresh: last + 1 });
  assert.equal(view.nextOperationUpdate([entry], 7, last + 1).refresh, Infinity, "do not re-read stale rows in a loop");
});

test("timeline includes hidden steps in execution order", () => {
  const [reset, commit, stage, rebase] = entries;
  assert.deepEqual(view.timeline(entries, rebase.id).map(e => e.id), [rebase.id, stage.id, commit.id, reset.id]);
  assert.deepEqual(view.timeline(entries, reset.id), [reset]);
  assert.deepEqual(view.timeline(entries, sha), []);
});

test("stale menu cannot retarget a write", async () => {
  const log = new OplogState({ operationLog: async () => entries });
  const captured = entries.slice(1);
  log.entries = captured;
  assert.equal(await log.prepareWrite(captured, captured[0].id), null);
  assert.deepEqual(log.entries, entries);
  assert.equal(await log.prepareWrite(captured, captured[2].id), null);
  assert.equal(await log.prepareWrite(captured, null), null);
  const replaced = [{ ...entries[0], id: "another-tip" }, ...captured];
  assert.equal(await log.prepareWrite(replaced, captured[2].id), null);
  assert.equal(await log.prepareWrite(entries, "missing"), null);
});

test("confirmed writes carry the unfiltered tip and the exact recovery side", async () => {
  const log = new OplogState({ operationLog: async () => entries });
  log.entries = entries;
  const expectedLogTip = entries[0].id;
  assert.deepEqual((await log.prepareWrite(entries, entries[0].id)).action,
    { kind: "restore", id: expectedLogTip, after: false, expectedLogTip });
  assert.deepEqual((await log.prepareWrite(entries, entries[3].id)).action,
    { kind: "restore", id: sha + ":7", after: true, expectedLogTip });
  assert.deepEqual((await log.prepareWrite(entries, null)).action, { kind: "clearOperationLog", expectedLogTip });
});

test("the Undo popover rereads every write and abandons a changed log or a closed list", async t => {
  let latest = entries;
  const log = new OplogState({ operationLog: async () => latest });
  const sent: unknown[] = [];
  const warnings: string[] = [];
  const scope = { isActive: () => true, confirm: { say: (text: string) => warnings.push(text) } };
  const list = { isConnected: true };
  let menu!: ReturnType<typeof mountMenu>;
  t.after(runtime.effect_root(() => { menu = mountMenu(log, scope, (r: { action: unknown }) => sent.push(r.action), list); }));
  const expectedLogTip = entries[0].id;
  for (const [id, after] of [[expectedLogTip, false], [entries[2].id, true], [null, false]] as const) {
    log.open = true;
    runtime.flush();
    await Promise.resolve();
    latest = entries.slice(1);
    await menu.write(id, after);
    assert.deepEqual(sent, []);
    assert.match(warnings.pop()!, /changed/);
    assert.equal(log.open, true);
    log.entries = latest = entries;
    const pending = menu.write(id, after);
    list.isConnected = false;
    await pending;
    assert.deepEqual(sent, []);
    list.isConnected = true;
    await menu.write(id, after);
    assert.deepEqual(sent.pop(), id ? { kind: "restore", id, after, expectedLogTip } : { kind: "clearOperationLog", expectedLogTip });
    assert.equal(log.open, false);
    runtime.flush();
  }
});

test("Browse Saved Files keeps the captured side even if the row is still present", () => {
  const screen = fs.readFileSync(new URL("../src/lib/OperationLogScreen.svelte", import.meta.url), "utf8");
  const code = screen.slice(screen.indexOf("  function actionsFor("), screen.indexOf("  function menuItems("));
  const log = new OplogState();
  const calls: string[] = [];
  const actions = Function("oplog", "stepTarget", "isRedo", "confirm", "reveal", ts.transpile(`
    const busy = false, blocked = () => null, copy = null, onCommit = null, onBranchAt = null;
    ${code}
    return actionsFor;
  `, { target: ts.ScriptTarget.ES2022 }))(log, stepTarget, isRedo,
    { say: (_text: string, tone: string) => calls.push(tone) }, (id: string, tab: string) => calls.push(id + ":" + tab));
  log.entries = entries.slice(1);
  const before = actions(log.entries, entries[1], false);
  const after = actions(log.entries, entries[2], true);
  assert.equal(before.icon, "undo-2");
  assert.equal(after.icon, "history");
  assert.equal(actions(log.entries, { ...entries[1], kind: "undo", title: "Undo “Stage”" }, false).icon, "rotate-cw");
  log.entries = entries;
  before.saved();
  after.saved();
  log.entries = entries.slice(3);
  after.saved();
  assert.deepEqual(calls, ["warn", entries[2].id + ":saved", "warn"]);
});

test("a restore that changes HEAD selects it unless a new comparison opened during refresh", async () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const code = app.slice(app.indexOf("  async function run(pending:"), app.indexOf("  confirm.runner ="));
  const run = Function("oplog", "kind", "history", "refresh", "select", "jump", ts.transpile(`
    const alive = true, repo = {}, confirm = { run: async () => true }, openConflicts = () => {};
    ${code}
    return run({ action: { kind } });
  `, { target: ts.ScriptTarget.ES2022 }));
  for (const kind of ["restore", "stage"]) for (const branch of ["main", "topic"]) for (const replaced of [false, true]) {
    const log = new OplogState();
    log.compare = { entry: entries[0], after: false };
    const calls: string[] = [];
    const history = { head: { branch: "main", commit: "old" } };
    await run(log, kind, history, () => {
      history.head = { branch, commit: sha };
      log.compare = replaced ? { entry: entries[0], after: false } : null;
    }, (id: string) => calls.push("select " + id), (id: string) => calls.push("jump " + id));
    assert.deepEqual(calls, kind === "restore" && replaced ? [] : [(branch === "main" ? "select " : "jump ") + sha]);
  }
});

test("History names Redo and disables a snapshot whose recovery side changed or disappeared", async t => {
  const entry = { ...entries[0], kind: "undo", title: "Undo “Stage”" };
  const log = new OplogState();
  log.entries = [entry];
  log.compare = { entry, after: false };
  const scope = { id: 1, oplog: log, confirm: {}, isActive: () => true, api: { compareSnapshot: async () => comparison(sha) } };
  let panel!: ReturnType<typeof mountSnapshot>;
  t.after(runtime.effect_root(() => { panel = mountSnapshot(scope, entry, false, 1, assert.fail, assert.fail); }));
  runtime.flush();
  await Promise.resolve();
  assert.equal(panel.label, "Redo");
  assert.equal(panel.blocked, null);
  log.entries = [entries[1], entry];
  assert.match(panel.blocked, /changed/);
  await panel.goBack();
  log.entries = [];
  assert.match(panel.blocked, /changed/);
});

test("History opens a snapshot, rechecks the log tip and cannot write from a replaced comparison", async t => {
  const read = Promise.withResolvers<OpEntry[]>();
  const oplog = new OplogState({ operationLog: () => read.promise });
  oplog.entries = entries;
  const entry = entries[0];
  oplog.compare = { entry, after: false };
  const sent: { action: unknown; after: () => void }[] = [];
  let closed = 0;
  const scope = {
    id: 1, oplog, confirm: { say() {} }, isActive: () => true,
    api: { compareSnapshot: async () => comparison(sha) },
  };
  let mounted!: { comparison: { result: SnapshotComparison | null }; goBack: () => Promise<void> };
  t.after(runtime.effect_root(() => {
    mounted = mountSnapshot(scope, entry, false, 1, (request: typeof sent[number]) => sent.push(request), () => closed++);
  }));
  runtime.flush();
  await Promise.resolve();
  assert.equal(mounted.comparison.result?.headThen.commit, sha);
  const { goBack } = mounted;
  const pending = goBack();
  oplog.compare = { entry, after: false };
  read.resolve(entries);
  await pending;
  assert.equal(sent.length, 0);
  await goBack();
  assert.deepEqual(sent[0].action, { kind: "restore", id: entry.id, after: false, expectedLogTip: entry.id });
  oplog.compare = { entry, after: false };
  sent[0].after();
  assert.equal(closed, 0);
  await goBack();
  sent[1].after();
  assert.equal(closed, 1);
});

test("a conflicted, unreadable or forgotten log cannot authorize a write", async () => {
  const blocked = entries.map(e => ({ ...e, before: { ...e.before, index: null } }));
  const log = new OplogState({ operationLog: async () => blocked });
  log.entries = blocked;
  assert.equal(await log.prepareWrite(blocked, entries[0].id), null);
  const unreadable = new OplogState({ operationLog: async () => { throw new Error("unreadable"); } });
  unreadable.entries = entries;
  assert.equal(await unreadable.prepareWrite(entries, null), null);
  const pending = log.prepareWrite(blocked, null);
  log.forget();
  assert.equal(await pending, null);
});

test("stash-only undo and redo describe their scope and cannot restore across a full snapshot", async () => {
  const trees = { index: sha, worktree: "" };
  const edit = { ...entries[2], kind: "stash", title: "Rename a stash", before: trees, after: trees };
  const undo = { ...edit, id: entries[1].id, kind: "undo", title: "Undo “Rename a stash”" };
  const current: OpEntry[] = [undo, edit];
  const log = new OplogState({ operationLog: async () => current });
  for (const step of current) {
    const request = undoRequest(step);
    assert.match(request.body.join(""), /only the stash list/);
    assert.doesNotMatch(request.body.join(""), /branches, tags/);
  }
  const restore = await log.prepareWrite(current, edit.id);
  assert.match(restore.body.join(""), /only the stash list/);
  current.unshift({ ...entries[0], kind: "stash", title: "Legacy stash" });
  assert.equal(await log.prepareWrite(current, edit.id), null);
  assert.match((await log.prepareWrite(current, current[0].id)).body.join(""), /branches, tags/);
});

test("the index summary describes the step and never treats a missing tree as unchanged", () => {
  const entry = entries[0];
  assert.equal(view.indexSummary(entry), "Index changed");
  assert.equal(view.indexSummary({ ...entry, after: entry.before }), "Index unchanged");
  const conflict = { ...entry.before, index: null };
  assert.equal(view.indexSummary({ ...entry, before: conflict }), "Index unavailable");
  assert.equal(view.indexSummary({ ...entry, before: conflict, after: conflict }), "Index unavailable");
});

test("a long timeline keeps the target and both ends of the later steps", () => {
  const all = Array.from({ length: 53 }, (_, i) => ({ ...entries[0], id: String(i) }));
  const points = view.timelinePoints(view.timeline(all, "52"), false);
  assert.deepEqual(points.map(e => typeof e === "number" ? e : e.id), ["52", "51", 49, "1", "0"]);
  assert.equal(view.timelinePoints(view.timeline(all, "52"), true).length, 53);
});

test("creating a branch from a snapshot pins its commit even if it matches HEAD", () => {
  const code = fs.readFileSync(new URL("../src/lib/branches.ts", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const sheet = Function("prefixesFor", "firstName", "shortId", "onlyPrefix",
    ts.transpile(code, { target: ts.ScriptTarget.ES2022 }) + "; return newBranchRequest;",
  )(() => [], () => "", (id: string) => id.slice(0, 7), (name: string) => !name);
  const ctx = { history: { head, refs: [] }, colorOf: () => 0, uncommitted: 1 };
  const branch = sheet({}, ctx, undefined, sha, false).fields[0].text.edit("recovered");
  assert.equal(branch.action.start, sha);
  assert.equal(branch.action.switch, false);
});

test("the Reflog menu targets the clicked move even when multiple rows share a commit", async () => {
  const code = reflogView.slice(reflogView.indexOf("  function show("), reflogView.lastIndexOf("  $effect.pre("));
  const entries = ["HEAD@{0}", "HEAD@{2}"].map(selector => ({
    id: sha, selector, source: "HEAD", remote: false, time: 1797200000,
  }));
  const rows = entries.map(entry => ({ key: reflogKey(entry), entry }));
  const log = { selected: rows[0].key, expanded: rows[0].key, details: "overview", entries };
  const calls: unknown[] = [];
  const receive = (entry: unknown) => calls.push(entry);
  const confirm = { request: false };
  const { open, close } = Function("log", "rows", "reflogKey", "confirm", "copy", "onBranch", "onShow", "table", ts.transpile(`
    const menuIcons = {}, oplog = {}, tick = () => Promise.resolve();
    let menu;
    ${code}
    return {
      open(entry) {
        rowMenu(entry, { preventDefault() {}, clientX: 20, clientY: 10 });
        return rowEntries(menu.entry);
      },
      close: closeMenu,
    };
  `, { target: ts.ScriptTarget.ES2022 }))(log, rows, reflogKey, confirm, receive, receive, receive, { focusRow: receive });
  const items = open(entries[1]);
  assert.deepEqual(items.map((item: { label?: string }) => item.label ?? "sep"),
    ["Open Changes", "Show in History", "Copy SHA", "sep", "Create Branch…"]);
  close();
  items[0].run();
  await Promise.resolve();
  assert.equal(log.selected, rows[1].key);
  assert.equal(log.expanded, rows[1].key);
  assert.equal(log.details, "changes");
  items[1].run();
  items[2].run();
  items[4].run();
  confirm.request = true;
  assert.ok(open(entries[1])[4].off);
  items[4].run();
  assert.deepEqual(calls, [rows[1].key, entries[1], sha, entries[1]]);
});

test("the row menu uses its own recovery commit and disables a missing commit", () => {
  const code = fs.readFileSync(new URL("../src/lib/operationLogMenu.ts", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const menu = Function("menuIcons", ts.transpile(code, { target: ts.ScriptTarget.ES2022 }) + "; return operationLogMenu;")({});
  const calls: string[] = [];
  const actions = { show: (id: string) => calls.push(id), branch: (id: string) => calls.push(id), copy: (s: string) => calls.push(s) };
  const entry = { ...entries[2], headAfter: { ...head, commit: "f".repeat(40) }, before: { ...entries[2].before, worktree: "private" } };
  for (const after of [false, true]) {
    const label = after ? "Restore to Here…" : "Undo…";
    const list = menu(entry, after, { ...actions, label });
    const groups = ["Compare with Now", "Browse Saved Files", "Show in History", "sep",
      "Copy SHA", "Copy Operation Details", "sep", "Create Branch from Commit…"];
    assert.deepEqual(list.map((item: { label?: string }) => item.label ?? "sep"),
      after ? [...groups, "sep", label] : [label, "sep", ...groups]);
    const trees = { ...entry.before, worktree: "" };
    const stash = menu({ ...entry, before: trees, after: trees }, after, actions);
    for (const label of ["Compare with Now", "Browse Saved Files"]) {
      assert.ok(list.some((item: { label: string }) => item.label === label));
      assert.ok(!stash.some((item: { label: string }) => item.label === label));
    }
    const commit = after ? entry.headAfter.commit : head.commit;
    for (const label of ["Show in History", "Create Branch from Commit…", "Copy SHA"]) {
      const action = list.find((item: { label: string }) => item.label === label);
      action.run();
      assert.equal(calls.pop(), commit);
      assert.ok(action.detail.includes(commit.slice(0, 7)));
      const missing = { ...entry, [after ? "headAfter" : "headBefore"]: { branch: "main", commit: null } };
      assert.equal(menu(missing, after, actions).find((item: { label: string }) => item.label === label).off, true);
    }
    list.find((item: { label: string }) => item.label === "Copy Operation Details").run();
    const copied = calls.pop()!;
    assert.ok(copied.includes(entry.id) && copied.includes(commit));
    assert.ok(!copied.includes("private"));
  }
});

test("Undo from a shortcut, toast or Edit Stack keeps the tip seen before another window writes", async () => {
  let current = entries.slice(2);
  const log = new OplogState({ operationLog: async () => current });
  const latest = await log.newest();
  const request = undoRequest(latest);
  current = entries.slice(1);
  await log.load();
  assert.notEqual(log.entries[0].id, latest.id);
  assert.deepEqual(request.action, { kind: "restore", id: latest.id, after: false, expectedLogTip: latest.id });
});

test("nested Undo log entries alternate Redo and Undo while targeting the newest snapshot", () => {
  const title = "Hard reset main to 6f3e169";
  let entry = { ...entries[0], kind: "reset", title };
  for (const button of ["Undo", "Redo", "Undo", "Redo", "Undo"]) {
    assert.equal(isRedo(entry), button === "Redo", entry.title);
    const request = undoRequest(entry);
    assert.equal(request.button, button);
    assert.equal(request.title, button + " “" + title + "”?");
    assert.equal(request.action.id, entry.id);
    assert.equal(request.action.expectedLogTip, entry.id);
    entry = { ...entry, kind: "undo", title: "Undo “" + entry.title + "”", id: entry.id + ":1" };
  }
  assert.equal(isRedo({ ...entry, title: "Restore to after “Undo “Commit””" }), false);
  assert.equal(isRedo({ ...entry, kind: "stage" }), false);
});

test("a new tip stays visible at the top without breaking the anchor after a filter change", () => {
  const rows = entries.map(entry => ({ key: entry.id, entry }));
  const old = view.operationLayout(rows.slice(1), [], true, rows[3].key, 240, rows[1].key);
  const added = view.operationLayout(rows, [], true, rows[3].key, 240, rows[0].key);
  const filtered = view.operationLayout(rows.slice(1), [], true, rows[3].key, 240, rows[0].key);
  assert.equal(view.operationScrollTop(old, added, 0, 320, null), 0);
  assert.equal(view.operationScrollTop(filtered, added, 0, 320, null), 32);
  assert.equal(view.operationScrollTop(old, added, 20, 320, view.operationAnchor(old, 20)), 52);
});

test("switching recovery categories drops pending previews even when reopening the same ID", async t => {
  const reading = Promise.withResolvers<string>();
  const other = "b".repeat(40);
  let first = true;
  const log = new OplogState({
    stopReads: async () => {},
    lostFileText: async (id: string) => {
      if (id === other) return null;
      if (!first) return "";
      first = false;
      return reading.promise;
    },
  });
  log.recovery = { commits: [], stashes: [], files: [{ id: sha, size: 0 }, { id: other, size: 1 }] };
  log.screen.filterDeep({}, "files");
  t.after(runtime.effect_root(() => mountDeep(log)));
  runtime.flush();
  assert.equal(log.screen.filePreview, null);
  log.screen.deep.expanded = sha;
  runtime.flush();
  assert.equal(log.screen.filePreview.loading, true);
  log.screen.filterDeep({}, "commits");
  runtime.flush();
  assert.equal(log.screen.filePreview, null);
  log.screen.filterDeep({}, "files");
  log.screen.deep.expanded = sha;
  runtime.flush();
  reading.reject(new Error("stale"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log.screen.filePreview, { id: sha, text: "", loading: false });
  log.screen.deep.expanded = other;
  runtime.flush();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log.screen.filePreview, { id: other, text: null, loading: false });
});

test("Save As exports the chosen recovery object from the original tab", async () => {
  const action = deepView.slice(deepView.indexOf("  async function saveFile("), deepView.indexOf("  function sizeMenu("));
  const dialog = Promise.withResolvers<string | null>();
  const writes: string[][] = [];
  const api = { saveLostFile: async (...args: string[]) => { writes.push(args); } };
  const saveFile = Function("api", "save", "confirm", "errorLine", ts.transpile(action, { target: ts.ScriptTarget.ES2022 })
    + "; return saveFile;")(api, () => dialog.promise, { say() {} }, String);
  const pending = saveFile(sha);
  api.saveLostFile = async () => { throw new Error("Other repository"); };
  dialog.resolve("/copy.bin");
  await pending;
  assert.deepEqual(writes, [[sha, "/copy.bin"]]);
});

test("restoring a stash returns to Stashes only while the original scan is current", async () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const action = app.slice(app.indexOf("  async function recoverStash("), app.indexOf("  async function branchAtMove("));
  const mount = Function("oplog", "run", "restoreStashRequest", ts.transpile(`
    let repo = {}, view = "oplog", stashSel = null, resolving = false;
    let stashJump = 0, stashJumpIndex = 5;
    function showDetails() {}
    ${app.slice(app.indexOf("  function goToStash("), app.indexOf("  /** Fix a Mistake", app.indexOf("  function goToStash(")))}
    ${action}
    return { recoverStash, current: () => [view, stashSel, stashJumpIndex] };
  `, { target: ts.ScriptTarget.ES2022 }));
  const entry = { id: sha, summary: "Recovered work" };
  for (const next of ["same", "running", "complete"]) {
    const restored = Promise.withResolvers<boolean>();
    const scan = Promise.withResolvers<unknown>();
    const log = new OplogState({ recoveryScan: () => scan.promise });
    log.screen.tab = "deep";
    log.screen.filterDeep({}, "stashes");
    log.recovery = { commits: [], stashes: [entry], files: [] };
    const screen = mount(log, () => restored.promise, () => ({}));
    const restoring = screen.recoverStash(entry);
    const reading = next !== "same" ? log.scan(log.screen) : null;
    if (next === "complete") {
      scan.resolve({ commits: [], stashes: [entry], files: [] });
      await reading;
    }
    restored.resolve(true);
    await restoring;
    assert.deepEqual(screen.current(), next === "same" ? ["stashes", sha, undefined] : ["oplog", null, 5]);
    if (next === "running") {
      assert.ok(log.scanning);
      scan.resolve({ commits: [], stashes: [entry], files: [] });
      await reading;
    }
    assert.deepEqual(log.recovery.stashes, next === "same" ? [] : [entry]);
  }
});

test("newest waits for the read that superseded its own", async () => {
  const first = Promise.withResolvers<OpEntry[]>(), second = Promise.withResolvers<OpEntry[]>();
  const queue = [first, second];
  const log = new OplogState({ operationLog: () => queue.shift()!.promise });
  log.entries = entries.slice(2);
  const newest = log.newest();
  const latest = log.load();
  first.resolve(entries.slice(1));
  await new Promise(resolve => setImmediate(resolve));
  second.resolve(entries);
  await latest;
  assert.equal((await newest).id, entries[0].id);
});

test("invalid dates stay local and forgetting a repository cancels an active reflog read", async () => {
  const stopped: string[][] = [];
  const read = Promise.withResolvers<unknown>();
  let calls = 0;
  const log = new OplogState({
    stopReads: async (lanes: string[]) => { stopped.push(lanes); },
    reflogEntries: () => { calls++; return read.promise; },
  });
  log.screen.filter("", "", "", false, { first: "2026-12-11", last: "2026-12-09" });
  await log.loadReflog(log.screen);
  assert.match(log.screen.reflog.error, /date range/);
  assert.equal(calls, 0);
  log.screen.filter();
  const pending = log.loadReflog(log.screen);
  log.forget();
  assert.deepEqual(stopped, [["reflog"]]);
  read.reject(new Error("cancelled"));
  await pending;
  assert.equal(log.screen.reflog.error, null);
});

test("closing the Undo popover resets its filters and stops a scan owned by it", async t => {
  const scan = Promise.withResolvers<unknown>();
  const stops: string[][] = [];
  const log = new OplogState({
    operationLog: async () => [], recoveryScan: () => scan.promise,
    stopReads: async (lanes: string[]) => { stops.push(lanes); },
  });
  log.menu.tab = "deep";
  log.open = true;
  t.after(runtime.effect_root(() => mountMenu(log)));
  runtime.flush();
  const pending = log.scan(log.menu);
  log.menu.filterDeep({ text: "abc", size: "large" }, "files");
  log.screen.filterDeep({ text: "other" }, "files");
  log.open = false;
  runtime.flush();
  assert.deepEqual(log.menu.deep.filters, { text: "", size: "all" });
  assert.equal(log.screen.deep.filters.text, "other");
  assert.deepEqual(stops, [["deepRecovery"]]);
  scan.resolve({ files: [], stashes: [], commits: [] });
  await pending;
  assert.equal(log.recovery, null);
});

test("Deep Recovery Preview retains the lost commit chain from its own scan", () => {
  const code = component.slice(component.indexOf("  function show(entry:"), component.indexOf("  function branch("));
  const log = new OplogState();
  log.menu.tab = "deep";
  log.open = true;
  const lost = { id: sha, within: entries[0].id };
  log.recovery = { files: [], stashes: [], commits: [lost, { id: lost.within }] };
  let shown;
  const show = Function("oplog", "view", "reflog", "onShow", ts.transpile(code) + "; return show;")(
    log, log.menu, log.menu.reflog, (entry: unknown) => shown = entry);
  show(lost);
  assert.equal(log.open, false);
  assert.equal(shown, lost);
  assert.deepEqual(log.reflog, log.recovery.commits);
  assert.match(component, /items=\{reflog.entries\} keyOf=\{reflogKey\}/);
});

test("switching from working files to an unavailable index clears both recorded files and errors", async () => {
  for (const fail of [true, false]) {
    const stops: string[][] = [];
    let panel!: ReturnType<typeof mountChanges>;
    const dispose = runtime.effect_root(() => {
      panel = mountChanges({
        operationChanges: async () => { if (fail) throw new Error("failed"); return { files: ["work.txt"] }; },
        stopReads: async (lanes: string[]) => { stops.push(lanes); },
      });
    });
    runtime.flush();
    await Promise.resolve();
    if (fail) assert.match(panel.state().failure, /failed/);
    else assert.deepEqual(panel.state().recorded.files, ["work.txt"]);
    panel.choose("index", false);
    runtime.flush();
    assert.deepEqual(panel.state(), { recorded: undefined, failure: undefined });
    dispose();
    await Promise.resolve();
    assert.deepEqual(stops, []);
  }
});

test("replacing a pending operation skips Stop and reopening waits for the last Stop", async t => {
  const calls: string[] = [];
  const first = Promise.withResolvers<unknown>(), second = Promise.withResolvers<unknown>();
  const stop = Promise.withResolvers<void>();
  let panel!: ReturnType<typeof mountChanges>;
  t.after(runtime.effect_root(() => {
    panel = mountChanges({
      operationChanges: (_: string, source: string) => {
        calls.push(source);
        return source === "worktree" ? first.promise : source === "index" ? second.promise : Promise.resolve({ files: ["new"] });
      },
      stopReads: ([name]: string[]) => { calls.push(name); return stop.promise; },
    });
  }));
  runtime.flush();
  panel.choose("index");
  runtime.flush();
  first.reject("stopped");
  await Promise.resolve();
  assert.deepEqual(calls, ["worktree", "index"]);
  panel.choose("index", false);
  runtime.flush();
  await Promise.resolve();
  panel.choose("head");
  runtime.flush();
  assert.deepEqual(calls, ["worktree", "index", "operationChanges"]);
  second.reject("stopped");
  stop.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["worktree", "index", "operationChanges", "head"]);
  assert.deepEqual(panel.state(), { recorded: { files: ["new"] }, failure: undefined });
});

test("file previews replace a pending read without stopping the new file or the popover", async () => {
  const old = Promise.withResolvers<string>(), next = Promise.withResolvers<string>();
  const menu = Promise.withResolvers<string>();
  const stops: string[][] = [];
  const log = new OplogState({
    stopReads: async (lanes: string[]) => { stops.push(lanes); },
    lostFileText: (id: string, popover: boolean) => popover ? menu.promise : id === "old" ? old.promise : next.promise,
  });
  log.recovery = { commits: [], stashes: [], files: [{ id: "old" }, { id: "next" }] };
  log.screen.filterDeep({}, "files");
  log.screen.deep.expanded = "old";
  const leave = runtime.effect_root(() => mountDeep(log));
  runtime.flush();
  log.menu.filterDeep({}, "files");
  log.menu.deep.expanded = "old";
  const closeMenu = runtime.effect_root(() => mountDeep(log, true));
  runtime.flush();
  log.screen.deep.expanded = "next";
  runtime.flush();
  old.reject("stopped");
  await Promise.resolve();
  assert.deepEqual(stops, []);
  assert.equal(log.screen.filePreview.id, "next");
  assert.equal(log.screen.filePreview.loading, true);
  assert.deepEqual(log.menu.filePreview, { id: "old", loading: true, text: null });
  closeMenu();
  assert.equal(log.menu.filePreview, null);
  menu.reject("stopped");
  next.resolve("contents");
  await Promise.resolve();
  assert.deepEqual(log.screen.filePreview, { id: "next", loading: false, text: "contents" });
  leave();
  await Promise.resolve();
  assert.deepEqual(stops, [["menuLostFileText"]]);
});

test("Undo keeps measured heights on append and refresh and forgets removed keys", () => {
  type Row = { offsetHeight: number };
  const observers: Observer[] = [];
  class Observer {
    rows = new Set<Row>();
    callback: (entries: { target: Row }[]) => void;
    constructor(callback: Observer["callback"]) {
      this.callback = callback;
      observers.push(this);
    }
    observe(target: Row) { this.rows.add(target); }
    unobserve(target: Row) { this.rows.delete(target); }
    flush() { this.callback(Array.from(this.rows, target => ({ target }))); }
  }
  let list!: ReturnType<typeof mountList>;
  const leave = runtime.effect_root(() => { list = mountList(Observer); });
  list.load(["a", "b"]);
  runtime.flush();
  const a = { offsetHeight: 180 }, b = { offsetHeight: 70 };
  const removeA = list.measure(a, "a"), removeB = list.measure(b, "b");
  assert.equal(observers.length, 1);
  const [observer] = observers;
  observer.flush();
  assert.deepEqual(list.offsets(), [0, 182, 254]);
  b.offsetHeight = 46;
  observer.flush();
  assert.deepEqual(list.offsets(), [0, 182, 230]);
  list.load(["a", "b", "c"]);
  runtime.flush();
  assert.deepEqual(list.offsets(), [0, 182, 230, 278]);
  list.load(["b", "a"]);
  runtime.flush();
  assert.deepEqual(list.offsets(), [0, 48, 230]);
  removeA();
  assert.deepEqual([...observer.rows], [b]);
  list.load(["b"]);
  runtime.flush();
  // A queued notification for a detached row must not revive its height.
  observer.callback([{ target: a }]);
  list.load(["a", "b"]);
  runtime.flush();
  assert.deepEqual(list.offsets(), [0, 48, 96]);
  removeB();
  assert.equal(observer.rows.size, 0);
  leave();
  assert.match(component, /\{#key view\.deep\.category\}\s*<OperationList/);
});

test("an early timer wake-up rearms the retention check even within the same second", () => {
  const screen = fs.readFileSync(new URL("../src/lib/OperationLogScreen.svelte", import.meta.url), "utf8");
  const effect = screen.slice(screen.indexOf("    const { next, refresh }"), screen.indexOf("    return () => clearTimeout(timer);", screen.indexOf("    const { next, refresh }")));
  let time = 10900, loads = 0;
  const timers: (() => void)[] = [];
  Function("setTimeout", "Date", "oplog", "nextOperationUpdate", "keepDays", "now", ts.transpile(effect, { target: ts.ScriptTarget.ES2022 }))(
    (fn: () => void) => timers.push(fn), { now: () => time }, { entries: [], load: () => loads++ },
    () => ({ next: 11, refresh: 11 }), 30, 10);
  time = 10999;
  timers.shift()!();
  assert.equal(loads, 0);
  assert.equal(timers.length, 1);
  time = 11050;
  timers.shift()!();
  assert.equal(loads, 1);
});

test("deactivation clears both reflog pages and rejects late totals without losing filters", async () => {
  const page = Promise.withResolvers<unknown>();
  const log = new OplogState({ reflogEntries: () => page.promise });
  for (const view of [log.screen, log.menu]) {
    view.filter("local", "reset", "needle", true);
    Object.assign(view.reflog, { entries: [{ id: sha }], total: 420, lostTotal: 17, error: "old", limit: 160 });
  }
  const reading = log.loadReflog(log.screen);
  log.deactivate();
  page.resolve({ entries: [{ id: sha }], total: 1, lostTotal: 1, empty: false });
  await reading;
  for (const { reflog } of [log.screen, log.menu]) {
    assert.equal(reflog.entries.length, 0);
    assert.equal(reflog.limit, 160);
    assert.equal(reflog.total, 0);
    assert.equal(reflog.lostTotal, 0);
    assert.equal(reflog.loading, false);
    assert.equal(reflog.error, null);
    assert.equal(reflog.filters.text, "needle");
  }
});

test("returning to Reflog keeps the open panel until a successful page drops the row", async t => {
  let page = [{ id: sha }];
  const oplog = new OplogState({ reflogEntries: async ({ limit }: { limit: number }) => {
    assert.equal(limit, 160);
    return { entries: page, total: page.length, lostTotal: 0, empty: !page.length };
  } });
  const view = oplog.screen;
  const log = view.reflog;
  log.limit = 160;
  await oplog.loadReflog(view);
  Object.assign(log, { expanded: sha, selected: sha, details: "changes", anchor: { key: sha, offset: 5 } });
  t.after(runtime.effect_root(() => { mountReflog(oplog); }));
  runtime.flush();
  oplog.deactivate();
  runtime.flush();
  assert.equal(log.entries.length, 0);
  await oplog.loadReflog(view);
  runtime.flush();
  assert.equal(log.expanded, sha);
  assert.equal(log.selected, sha);
  assert.equal(log.details, "changes");
  assert.equal(log.anchor.offset, 5);
  page = [];
  await oplog.loadReflog(view);
  runtime.flush();
  assert.equal(log.expanded, null);
  assert.equal(log.details, "overview");
});

test("Compare with Now replaces a pending step and waits out Stop across viewers", async () => {
  const stop = Promise.withResolvers<void>();
  const first = Promise.withResolvers<SnapshotComparison>();
  const second = Promise.withResolvers<SnapshotComparison>();
  const calls: string[] = [];
  const api = {
    compareSnapshot(id: string) {
      calls.push(id);
      return calls.length === 1 ? first.promise : calls.length === 2 ? second.promise : Promise.resolve(comparison(sha));
    },
    stopReads(lanes: string[]) { calls.push(...lanes); return stop.promise; },
  };
  const scope = { id: 1, api, oplog: new OplogState(api) };
  const screen = new SnapshotComparisonState(scope);
  const panel = new SnapshotComparisonState(scope);
  const a = stepTarget(entries, entries[0].id)!;
  const b = stepTarget(entries, entries[1].id)!;
  const old = screen.load(a, 1);
  const next = screen.load(b, 1);
  await Promise.resolve();
  assert.deepEqual(calls, [a.id, b.id]);
  screen.invalidate();
  await Promise.resolve();
  const current = panel.load(a, 2);
  assert.deepEqual(calls, [a.id, b.id, "compareSnapshot"]);
  first.reject("stopped");
  second.reject("stopped");
  stop.resolve();
  await Promise.all([old, next, current]);
  assert.deepEqual(calls, [a.id, b.id, "compareSnapshot", a.id]);
  assert.equal(screen.error, null);
  assert.equal(panel.result.headThen.commit, sha);
  assert.equal(panel.error, null);
});
