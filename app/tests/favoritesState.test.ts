import assert from "node:assert/strict";
import test from "node:test";
import { entry, local, refs, remote, snapshot, Store, tick } from "./favoritesFixture.ts";
import type { FavoriteRequest, FavoriteSnapshot } from "../src/lib/types.ts";

test("late opens, events during open, duplicate and out-of-order revisions and closed tabs", async () => {
  const reads: PromiseWithResolvers<FavoriteSnapshot>[] = [];
  const state = new Store({
    favorites: () => { const r = Promise.withResolvers<FavoriteSnapshot>(); reads.push(r); return r.promise; },
    changeFavorite: async () => assert.fail(),
  });
  const a = state.open();
  const b = state.open();
  assert.equal(state.count, null);
  state.changed("atlas", 4);
  state.changed("clone", 91);
  reads[1].resolve(snapshot(3));
  await tick();
  assert.equal(reads.length, 3);
  reads[2].resolve(snapshot(4));
  reads[0].resolve(snapshot(91, [], "clone"));
  await Promise.all([a, b]);
  assert.equal(state.snapshot?.revision, 4);
  state.changed("atlas", 5);
  state.changed("atlas", 5);
  state.changed("atlas", 2);
  state.changed("clone", 99);
  assert.equal(reads.length, 4);
  reads[3].resolve(snapshot(5));
  await tick();
  assert.equal(state.snapshot?.revision, 5);
  const old = state.reload();
  const latest = state.reload();
  reads[5].resolve(snapshot(7));
  reads[4].resolve(snapshot(6));
  await Promise.all([old, latest]);
  assert.equal(state.snapshot?.revision, 7);
  const pending = state.reload();
  state.dispose();
  reads[6].resolve(snapshot(8));
  await pending;
  state.changed("atlas", 9);
  assert.equal(reads.length, 7);
  assert.equal(state.snapshot, null);
});

test("each retry reads again, a failure is never an empty set", async () => {
  let tries = 0;
  const state = new Store({
    favorites: async () => { if (++tries < 3) throw "Unreadable"; return snapshot(0, []); },
    changeFavorite: async () => assert.fail(),
  });
  await state.open();
  for (let i = 0; i < 2; i++) {
    assert.equal(state.status, "error");
    assert.equal(state.count, null);
    await assert.rejects(state.apply({ kind: "clear" }));
    const retry = state.reload();
    assert.equal(state.error, null);
    assert.equal(state.status, "loading");
    await retry;
  }
  assert.equal(state.status, "ready");
  assert.equal(state.count, 0);
});

test("only complete refs refresh links, stale HEAD replies cannot republish old hints", async () => {
  const writes: FavoriteRequest[] = [];
  const first = Promise.withResolvers<FavoriteSnapshot>();
  let saved = snapshot(1, [local]);
  const state = new Store({
    favorites: async () => saved,
    changeFavorite: async r => {
      writes.push(r);
      if (writes.length === 1) return first.promise;
      throw "tracking failed";
    },
  });
  await state.open();
  const head = { branch: "a", commit: "a".repeat(40) };
  state.history({ head, refs, problems: [{ part: "tracking", error: "failed" }] }, true);
  state.history({ head, refs, problems: [] }, false);
  await tick();
  assert.equal(writes.length, 0);
  assert.equal(state.index.entryFor(remote.key), undefined);
  state.history({ head, refs, problems: [] }, true);
  await tick();
  assert.equal(state.index.entryFor(remote.key)?.id, local.id);
  state.history({ head: { branch: null, commit: "c".repeat(40) }, refs: [], problems: [] }, true);
  saved = snapshot(3, [{ ...local, note: "new", noteRevision: 2 }]);
  first.resolve(snapshot(2, [{ ...local, lastLinkedRef: "refs/remotes/origin/b" }]));
  await tick();
  assert.equal(state.index.entryFor(remote.key), undefined);
  assert.equal(state.snapshot?.entries[0].note, "new");
  assert.equal(state.status, "ready");
  assert.deepEqual(writes.map(r => r.change.kind), ["refreshLinks", "refreshLinks"]);
});

test("linked worktrees follow broadcasts while a clone stays isolated, including a missed edit on activation", async () => {
  let shared = snapshot();
  const clone = snapshot(1, [], "clone");
  const calls = [0, 0, 0];
  const tabs = calls.map((_, i) => new Store({
    favorites: async () => { calls[i]++; return i === 2 ? clone : shared; },
    changeFavorite: async () => {
      shared = snapshot(2, [{ ...entry, note: "linked", noteRevision: 2 }]);
      for (const t of tabs) t.changed("atlas", 2);
      return shared;
    },
  }));
  await Promise.all(tabs.map(tab => tab.open()));
  tabs[1].drafts.edit(entry, "card");
  tabs[1].drafts.update(entry.id, { text: "not yet" });
  await tabs[0].apply({ kind: "edit", id: entry.id, expectedNoteRevision: 1, note: "linked" });
  assert.deepEqual(calls, [1, 2, 1]);
  assert.equal(tabs[1].drafts.get(entry.id)?.text, "not yet");
  assert.ok(tabs[1].drafts.conflict(entry.id));
  assert.equal(tabs[2].count, 0);
  shared = snapshot(3, []);
  await tabs[1].reload();
  assert.equal(tabs[1].count, 0);
  assert.equal(tabs[1].drafts.removed[0].note, "linked");
  await tabs[1].open();
  assert.equal(tabs[1].drafts.count, 0);
});

test("re-activation during a local relink cannot classify its own write as external", async () => {
  let current = snapshot();
  const reply = Promise.withResolvers<FavoriteSnapshot>();
  const state = new Store({ favorites: async () => current, changeFavorite: () => reply.promise });
  await state.open();
  state.drafts.edit(entry, "card");
  const target = { key: { kind: "file", path: "B" }, label: "B" } as const;
  const write = state.apply({ kind: "relink", id: entry.id, expectedKey: entry.key, target });
  await tick();
  current = snapshot(2, [{ ...entry, ...target }]);
  const check = state.reload();
  await tick();
  reply.resolve(current);
  await Promise.all([check, write]);
  assert.equal(state.drafts.relinked.size, 0);
});

test("no extra metadata writes for the same refs after an unchanged quiet refresh", async () => {
  let writes = 0;
  const current = snapshot(1, [local]);
  const state = new Store({
    favorites: async () => current,
    changeFavorite: async () => { writes++; return current; },
  });
  const history = { head: { branch: "a", commit: refs[0].target }, refs, problems: [] };
  await state.open();
  state.history(history, true);
  await tick();
  state.history(history, false);
  assert.equal(state.index.entryFor(remote.key), undefined);
  state.history(structuredClone(history), true);
  await tick();
  assert.equal(writes, 1);
  assert.equal(state.index.entryFor(remote.key)?.id, local.id);
});

test("retrying a failed background read stays loading with writes blocked until a successful read", async () => {
  let read = Promise.resolve(snapshot());
  let writes = 0;
  const state = new Store({
    favorites: () => read,
    changeFavorite: async () => { writes++; return snapshot(2, []); },
  });
  await state.open();
  state.drafts.edit(entry, "card");
  state.drafts.update(entry.id, { text: "unsaved" });
  read = Promise.reject("Offline");
  await state.reload();
  for (const success of [false, true]) {
    assert.equal(state.status, "error");
    const next = Promise.withResolvers<FavoriteSnapshot>();
    read = next.promise;
    const loading = state.reload();
    assert.equal(state.status, "loading");
    assert.equal(state.count, null);
    assert.equal(state.starred(entry.key), null);
    await assert.rejects(state.apply({ kind: "remove", id: entry.id }));
    if (success) next.resolve(snapshot());
    else next.reject("Still offline");
    await loading;
  }
  assert.equal(state.status, "ready");
  assert.equal(writes, 0);
  assert.equal(state.drafts.get(entry.id)?.text, "unsaved");
});

test("failed refreshLinks can retry on identical confirmed refs without duplicating an in-flight call", async () => {
  let writes = 0;
  const history = { head: { branch: "a", commit: refs[0].target }, refs, problems: [] };
  const state = new Store({
    favorites: async () => snapshot(1, [local]),
    changeFavorite: async () => {
      if (++writes === 1) throw "Unavailable";
      return snapshot(2, [{ ...local, lastLinkedRef: "refs/remotes/origin/b" }]);
    },
  });
  await state.open();
  state.history(history, true);
  await tick();
  assert.equal(state.status, "ready");
  state.history(history, true);
  state.history(history, true);
  await tick();
  assert.equal(writes, 2);
  assert.equal(state.entry(local.id)?.lastLinkedRef, "refs/remotes/origin/b");
});

test("actual HEAD movement drops a late write reply and reloads the committed snapshot", async () => {
  const pending = Promise.withResolvers<FavoriteSnapshot>();
  let saved = snapshot(1, []);
  const state = new Store({ favorites: async () => saved, changeFavorite: () => pending.promise });
  await state.open();
  state.history({ head: { branch: "main", commit: "a".repeat(40) }, refs, problems: [] }, true);
  const added = state.apply({ kind: "add", target: { key: entry.key, label: entry.label }, note: "" });
  await tick();
  state.history({ head: { branch: "other", commit: "b".repeat(40) }, refs, problems: [] }, true);
  saved = snapshot(3, [{ ...entry, note: "latest" }]);
  pending.resolve(snapshot(2));
  await assert.rejects(added);
  assert.equal(state.entry(entry.id)?.note, "latest");
});
