import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { test } from "node:test";
import type { OpEntry, ReflogEntry, SnapshotComparison } from "../src/lib/types.ts";
import * as view from "../src/lib/operationLogView.ts";
import { stepTarget } from "../src/lib/operationLogView.ts";
import { stepDates } from "../src/lib/operationLogFilters.ts";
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
const reflogEffect = reflogView.slice(reflogView.indexOf("  $effect("), reflogView.indexOf("  $effect.pre("));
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
    let version = $state(0);
    const today = 0;
    const view = $derived(oplog.screen);
    ${reflogEffect}
    return { refresh: () => version++ };
  }
  function mountDeep(oplog) {
    const view = $derived(oplog.screen);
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
const { OplogState, mountMenu, mountDeep, mountReflog, isRedo, undoRequest, SnapshotComparisonState, mountSnapshot } = Function(
  "$", "windowApi", "untrack", "stepTarget", "sameTarget", "relativeTime", "stepDates", "onDestroy",
  compiled + "; return { OplogState, mountMenu, mountDeep, mountReflog, isRedo, undoRequest, SnapshotComparisonState, mountSnapshot };",
)(runtime, {}, runtime.untrack, stepTarget, view.sameTarget, () => "Just now", stepDates, (cleanup: () => void) => runtime.user_effect(() => cleanup));

function comparisonState(compareSnapshot: (id: string, after: boolean) => Promise<SnapshotComparison>) {
  return new SnapshotComparisonState({ id: 1, api: { compareSnapshot } });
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
  const log = new OplogState({ reflogEntries: ({ text }: { text: string }) => text ? last.promise : first.promise });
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
  assert.deepEqual(calls, ["", "head", "", ""]);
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

test("the row menu uses its own recovery commit and disables a missing commit", () => {
  const code = fs.readFileSync(new URL("../src/lib/operationLogMenu.ts", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const menu = Function("menuIcons", ts.transpile(code, { target: ts.ScriptTarget.ES2022 }) + "; return operationLogMenu;")({});
  const calls: string[] = [];
  const actions = { show: (id: string) => calls.push(id), branch: (id: string) => calls.push(id), copy: (s: string) => calls.push(s) };
  const entry = { ...entries[2], headAfter: { ...head, commit: "f".repeat(40) }, before: { ...entries[2].before, worktree: "private" } };
  for (const after of [false, true]) {
    const list = menu(entry, after, actions);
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
  assert.equal(log.filePreview, null);
  log.screen.deep.expanded = sha;
  runtime.flush();
  assert.equal(log.filePreview.loading, true);
  log.screen.filterDeep({}, "commits");
  runtime.flush();
  assert.equal(log.filePreview, null);
  log.screen.filterDeep({}, "files");
  log.screen.deep.expanded = sha;
  runtime.flush();
  reading.reject(new Error("stale"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log.filePreview, { id: sha, text: "", loading: false });
  log.screen.deep.expanded = other;
  runtime.flush();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log.filePreview, { id: other, text: null, loading: false });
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
    ${action}
    return { recoverStash, current: () => [view, stashSel] };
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
    assert.deepEqual(screen.current(), next === "same" ? ["stashes", sha] : ["oplog", null]);
    if (next === "running") {
      assert.ok(log.scanning);
      scan.resolve({ commits: [], stashes: [entry], files: [] });
      await reading;
    }
    assert.deepEqual(log.recovery.stashes, next === "same" ? [] : [entry]);
  }
});
