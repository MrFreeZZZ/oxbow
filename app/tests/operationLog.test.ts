import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { test } from "node:test";
import type { OpEntry } from "../src/lib/types.ts";
import { stepTarget } from "../src/lib/operationLogView.ts";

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

// Run the actual state with controlled replies from the repository.
const source = fs.readFileSync(new URL("../src/lib/oplog.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
const component = fs.readFileSync(new URL("../src/lib/OperationLog.svelte", import.meta.url), "utf8");
const effects = component.slice(component.indexOf("  const view ="), component.indexOf("  const groups ="));
const compiled = compileModule(ts.transpile(`${source}
  function mount(oplog, screen) {
    let version = $state(0);
    ${effects}
    return { refresh: () => version++, setTab };
  }`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }),
  { filename: "oplog.svelte.js", generate: "client" }).js.code.replace(/^import .*;$/gm, "");
const { OplogState, mount } = Function("$", "windowApi", "untrack", compiled + "; return { OplogState, mount };")(runtime, {}, runtime.untrack);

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
  first.resolve({ entries: [], total: 0, empty: true });
  await old;
  assert.equal(log.screen.reflog.loading, true);
  assert.equal(log.screen.reflog.empty, false);
  log.forget();
  last.reject(new Error("old repository"));
  await latest;
  assert.equal(log.screen.reflog.error, null);
  assert.equal(log.screen.reflog.loading, false);
});

test("the menu waits for the repository's single reflog lane", async () => {
  const request = Promise.withResolvers<unknown>();
  const calls: string[] = [];
  const log = new OplogState({ reflogEntries: ({ source }: { source: string }) => {
    calls.push(source);
    return source ? { entries: [], total: 0, empty: false } : request.promise;
  } });
  const screen = log.loadReflog(log.screen);
  log.menu.filter("head");
  const menu = log.loadReflog(log.menu);
  assert.deepEqual(calls, [""]);
  request.resolve({ entries: [], total: 0, empty: true });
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
      return { entries: [], total: 0, empty: true };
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
  t.after(runtime.effect_root(() => { refresh = mount(log, log.screen).refresh; mount(log, null); }));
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
  let leaveScreen!: () => void;
  t.after(runtime.effect_root(() => {
    const screen = mount(log, log.screen);
    const menu = mount(log, null);
    leaveMenu = () => menu.setTab("steps");
    leaveScreen = () => screen.setTab("steps");
  }));
  log.menu.tab = "deep";
  log.screen.tab = "deep";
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
