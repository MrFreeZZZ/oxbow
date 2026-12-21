import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import type { RecentComparisons } from "../src/lib/recentComparisons.svelte.ts";
import type { ComparisonQuery } from "../src/lib/customComparison.ts";
import type { ComparisonHistory } from "../src/lib/types.ts";

const query: ComparisonQuery = {
  base: { kind: "reference", ref: "refs/heads/main" },
  target: { kind: "workingCopy", scope: "stagedOnly" },
  mode: "tips",
};
const saved = { revision: 1, items: [query] };
const empty = { revision: 2, items: [] };
const tick = () => new Promise(resolve => setImmediate(resolve));

function environment() {
  const file = new URL("../src/lib/recentComparisons.svelte.ts", import.meta.url);
  const source = fs.readFileSync(file, "utf8").replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  const compiled = compileModule(js, { filename: "recentComparisons.svelte.js", generate: "client" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  type Listener = (event: { payload: [string, number] }) => void;
  const listeners = new Set<Listener>();
  const Store = Function("$", "listen", `${compiled}; return RecentComparisons;`)(runtime, async (event: string, handler: Listener) => {
    assert.equal(event, "recent-comparisons-changed");
    listeners.add(handler);
    return () => listeners.delete(handler);
  }) as typeof RecentComparisons;
  const changed = (path: string, revision: number) => listeners.forEach(f => f({ payload: [path, revision] }));
  return { Store, changed, listeners };
}

test("two tabs follow successful changes for their worktree and stop listening after close", async () => {
  const { Store, changed, listeners } = environment();
  let snapshot: ComparisonHistory = { revision: 0, items: [] };
  const backend = {
    recentComparisons: async (path: string) => path === "/repo" ? snapshot : empty,
    rememberComparison: async (path: string, entry: ComparisonQuery) => {
      snapshot = { revision: snapshot.revision + 1, items: [entry, ...snapshot.items] };
      changed(path, snapshot.revision);
      return snapshot;
    },
    removeRecentComparison: async (path: string, entry: ComparisonQuery) => {
      assert.equal(path, "/repo");
      assert.deepEqual(entry, query);
      snapshot = { revision: snapshot.revision + 1, items: snapshot.items.filter(item => item !== entry) };
      changed(path, snapshot.revision);
      return snapshot;
    },
    clearRecentComparisons: async (path: string) => {
      snapshot = { revision: snapshot.revision + 1, items: [] };
      changed(path, snapshot.revision);
      return snapshot;
    },
  };
  const a = new Store(backend), b = new Store(backend), c = new Store(backend);
  const close = [a.open("/repo"), b.open("/repo"), c.open("/other")];
  await tick();
  await a.remember(query);
  await tick();
  assert.deepEqual(a.items, [query]);
  assert.deepEqual(b.items, [query]);
  assert.deepEqual(c.items, []);
  const other: ComparisonQuery = { ...query, target: { kind: "workingCopy", scope: "allChanges" } };
  await a.remember(other);
  assert.equal(await b.remove(query), true);
  await tick();
  assert.deepEqual(a.items, [other]);
  assert.deepEqual(b.items, [other]);
  assert.deepEqual(c.items, []);
  assert.equal(await b.clear(), true);
  await tick();
  assert.deepEqual(a.items, []);
  assert.deepEqual(b.items, []);
  close.forEach(dispose => dispose());
  await tick();
  assert.equal(listeners.size, 0);
});

test("late snapshots cannot undo Clear or replace the next repository's list", async () => {
  const { Store } = environment();
  const read = Promise.withResolvers<ComparisonHistory>();
  const write = Promise.withResolvers<ComparisonHistory>();
  const store = new Store({
    recentComparisons: path => path === "/a" ? read.promise : Promise.resolve(empty),
    rememberComparison: () => write.promise,
    removeRecentComparison: async () => empty,
    clearRecentComparisons: async () => empty,
  });
  const close = store.open("/a");
  await tick();
  assert.equal(await store.clear(), true);
  read.resolve(saved);
  await tick();
  assert.deepEqual(store.items, []);
  const pending = store.remember(query);
  close();
  store.open("/b");
  await tick();
  write.resolve({ revision: 3, items: [query] });
  await pending;
  assert.deepEqual(store.items, []);
});

test("a failed clear preserves the list and reports no success", async () => {
  const { Store } = environment();
  const store = new Store({
    recentComparisons: async () => saved,
    rememberComparison: async () => { throw Error("offline"); },
    removeRecentComparison: async () => { throw Error("cannot remove"); },
    clearRecentComparisons: async () => { throw Error("read only"); },
  });
  store.open("/repo");
  await tick();
  await store.remember(query);
  assert.match(store.error!, /offline/);
  assert.equal(await store.remove(query), false);
  assert.match(store.error!, /cannot remove/);
  assert.deepEqual(store.items, [query]);
  assert.equal(await store.clear(), false);
  assert.match(store.error!, /read only/);
  assert.deepEqual(store.items, [query]);
});

test("a missing or already closed repository never reads or writes", async () => {
  const { Store, listeners } = environment();
  let requests = 0;
  const call = async () => { requests++; return empty; };
  const store = new Store({
    recentComparisons: call, rememberComparison: call, removeRecentComparison: call, clearRecentComparisons: call,
  });
  store.open(null)();
  store.open("/repo")();
  await store.remember(query);
  assert.equal(await store.remove(query), false);
  assert.equal(await store.clear(), false);
  await tick();
  assert.equal(requests, 0);
  assert.equal(listeners.size, 0);
});

test("events from our write need no reread, a newer event during the write does", async () => {
  const { Store, changed } = environment();
  const write = Promise.withResolvers<ComparisonHistory>();
  let reads = 0;
  const store = new Store({
    recentComparisons: async () => ++reads === 1 ? { revision: 0, items: [] } : empty,
    rememberComparison: () => write.promise,
    removeRecentComparison: async () => saved,
    clearRecentComparisons: async () => empty,
  });
  const close = store.open("/repo");
  await tick();
  const pending = store.remember(query);
  changed("/repo", 1);
  write.resolve(saved);
  await pending;
  changed("/repo", 1);
  await tick();
  assert.equal(reads, 1);
  assert.deepEqual(store.items, [query]);
  const removal = store.remove(query);
  changed("/repo", 2);
  await removal;
  await tick();
  assert.equal(reads, 2);
  assert.deepEqual(store.items, []);
  close();
});
