import assert from "node:assert/strict";
import test from "node:test";
import { entry, local, refs, remote, snapshot, Store, tick } from "./favoritesFixture.ts";
import { selectFavorites } from "../src/lib/favorites/selectors.ts";
import type { api } from "../src/lib/api.ts";
import type {
  FavoriteEntry, FavoriteFact, FavoritePage, FavoriteRequest, FavoriteSnapshot, FileHistory, History,
} from "../src/lib/types.ts";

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

const first = "a".repeat(40), second = "b".repeat(40);
const git = (commit = first) => ({ head: { branch: "main", commit }, refs, problems: [] });
const savedCommit = (id: string, oid: string): FavoriteEntry => ({ ...entry, id, key: { kind: "commit", oid } });
type Request = Parameters<typeof api.favoriteFacts>[0];
const available = ({ keys }: Request): FavoriteFact[] => keys.map(key => ({ key, status: "available" }));

test("an interrupted current HEAD check ends as unknown and Relink can retry without a new HEAD", async () => {
  const calls: Request[] = [];
  const state = new Store({
    favorites: async () => snapshot(),
    changeFavorite: async () => assert.fail(),
    favoriteFileBranch: async () => null,
    favoriteFacts: async args => {
      calls.push(args);
      if (calls.length === 2 || calls.length === 3) throw "stopped";
      return args.keys.map(key => ({ key, status: "missing" }));
    },
  });
  await state.open();
  state.history(git(), true);
  state.git.show(entry.id);
  await tick();
  assert.equal(state.git.facts.get(entry.id)?.status, "missing");
  state.form = { relink: entry, version: state.gitVersion };
  state.history(git(second), true);
  await tick();
  for (const count of [2, 3]) {
    assert.deepEqual(state.git.progress, { done: 1, total: 1 });
    assert.equal(state.git.facts.get(entry.id)?.status, "unknown");
    assert.equal(selectFavorites([entry], state.git.facts, { unavailable: true }).matchCount, 0);
    state.history(git(second), true);
    await tick();
    assert.equal(calls.length, count);
    state.git.retry();
    await tick();
  }
  assert.equal(state.form?.relink?.id, entry.id);
  assert.equal(state.git.facts.get(entry.id)?.status, "missing");
  assert.deepEqual(calls.map(r => r.head), [first, second, second, second]);
});

test("stopped replies for an old HEAD or a closed tab never settle the active fact lane", async () => {
  const requests: PromiseWithResolvers<FavoriteFact[]>[] = [];
  const state = new Store({
    favorites: async () => snapshot(),
    changeFavorite: async () => assert.fail(),
    favoriteFacts: () => {
      const read = Promise.withResolvers<FavoriteFact[]>();
      requests.push(read);
      return read.promise;
    },
  });
  await state.open();
  state.history(git(), true);
  state.git.show(entry.id);
  state.history(git(second), true);
  requests[0].reject("stopped");
  await tick();
  assert.equal(state.git.facts.size, 0);
  assert.deepEqual(state.git.progress, { done: 0, total: 1 });
  state.dispose();
  requests[1].reject("stopped");
  await tick();
  assert.equal(state.git.facts.size, 0);
  assert.deepEqual(state.git.progress, { done: 0, total: 0 });
  assert.equal(requests.length, 2);
});

test("lazy, bounded facts reuse loaded commits and file dates and keep notes available after Git errors", async () => {
  const calls: Request[] = [];
  const files = Array.from({ length: 300 }, (_, i) => ({
    ...entry, id: String(i), key: { kind: "file" as const, path: String(i) },
  }));
  let saved = snapshot(1, [savedCommit("loaded", first), ...files]);
  const gate = Promise.withResolvers<void>();
  let fail = false;
  const state = new Store({
    favorites: async () => saved,
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => {
      calls.push(args);
      if (fail) throw "Git unavailable";
      if (calls.length === 2) await gate.promise;
      return available(args).map(f => args.includeFileDates ? { ...f, commitTime: 123 } : f);
    },
  });
  const row = { id: first, summary: "Root", authorName: "Alex", time: 12, labels: [], worktree: null } as History["rows"][number];
  await state.open();
  state.history({ ...git(), rows: [row] }, true);
  await tick();
  assert.equal(calls.length, 0);
  state.git.show(null);
  await tick();
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.keys.length <= 256 && !c.includeFileDates && c.keys.every(k => k.kind === "file")));
  assert.equal(state.git.facts.get("loaded")?.label, "Root");
  assert.ok(state.git.progress.done > 0 && state.git.progress.done < 301);
  gate.resolve();
  await tick();
  assert.deepEqual(state.git.progress, { done: 301, total: 301 });
  saved = { ...saved, revision: 2, preferences: { sort: "commitDate", collapsed: [] } };
  await state.reload();
  await tick();
  assert.equal(state.git.facts.get("0")?.commitTime, 123);
  const count = calls.length;
  state.history(git(), false);
  state.history(git(), true);
  await tick();
  assert.equal(calls.length, count);
  fail = true;
  state.history(git(second), true);
  await tick();
  assert.equal(state.git.facts.get("0")?.status, "unknown");
  assert.equal(state.git.facts.get("0")?.commitTime, undefined);
  assert.equal(state.entry("0")?.note, "mine");
  assert.equal(state.status, "ready");
  fail = false;
  state.git.retry();
  await tick();
  assert.equal(state.git.facts.get("0")?.status, "available");
});

test("ancestry is selected-only, cached by HEAD and OID, late responses cannot revive a menu or another session", async () => {
  const requests: { args: Request; reply: PromiseWithResolvers<FavoriteFact[]> }[] = [];
  const stops: string[] = [];
  const state = new Store({
    favorites: async () => snapshot(1, [savedCommit("one", first), savedCommit("two", second)]),
    changeFavorite: async () => assert.fail(),
    stopReads: async lanes => { stops.push(...lanes); },
    favoriteFacts: args => {
      const reply = Promise.withResolvers<FavoriteFact[]>();
      requests.push({ args, reply });
      return reply.promise;
    },
  });
  function answer(i: number, inHead: boolean | null) {
    const { args, reply } = requests[i];
    reply.resolve(available(args).map(f => f.key.kind === "commit" && f.key.oid === args.selectedOid ? { ...f, inHead } : f));
  }
  await state.open();
  state.history(git(), true);
  state.git.show("one");
  let closed = 0;
  state.git.watchMenu(() => closed++);
  state.git.show("two");
  assert.equal(closed, 1);
  assert.equal(requests[1].args.selectedOid, second);
  answer(1, false);
  answer(0, true);
  await tick();
  assert.equal(state.git.inHead, false);
  state.git.show("one");
  answer(2, true);
  await tick();
  state.git.show("two");
  assert.equal(requests.length, 3);
  assert.equal(state.git.inHead, false);
  state.git.watchMenu(() => closed++);
  state.history(git(second), true);
  assert.equal(closed, 2);
  assert.equal(state.git.inHead, null);
  assert.equal(requests[3].args.head, second);
  state.history(git(first), true);
  answer(3, true);
  await tick();
  assert.equal(state.git.inHead, false);
  state.history(git(second), true);
  const pending = requests.length - 1;
  state.dispose();
  answer(pending, true);
  await tick();
  assert.equal(state.git.facts.size, 0);
  assert.ok(stops.includes(requests[pending].args.lane));
});

test("a missing file alone triggers local branch lookup, checkout verifies the tip and HEAD restores history", async () => {
  let tip = second;
  const paths: string[] = [];
  const histories: PromiseWithResolvers<FileHistory>[] = [];
  const lanes = new Set<string>();
  const state = new Store({
    favorites: async () => snapshot(),
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => {
      lanes.add(args.lane);
      return args.keys.map(key => key.kind === "file"
        ? { key, status: args.head === first ? "missing" : "available" }
        : { key, status: "available", oid: tip });
    },
    favoriteFileBranch: async args => {
      paths.push(args.path);
      lanes.add(args.lane);
      return { ref: "refs/heads/other", tip };
    },
    fileHistory: (path, head, lane) => {
      assert.equal(path, "A");
      assert.equal(head, second);
      lanes.add(lane!);
      const reply = Promise.withResolvers<FileHistory>();
      histories.push(reply);
      return reply.promise;
    },
  });
  await state.open();
  state.history(git(), true);
  state.git.show(null);
  await tick();
  assert.deepEqual(paths, []);
  state.git.show("a");
  await tick();
  assert.equal((await state.git.beforeCheckout())?.tip, second);
  tip = "c".repeat(40);
  assert.equal(await state.git.beforeCheckout(), null);
  assert.deepEqual(paths, ["A"]);
  state.history(git(second), true);
  await tick();
  assert.equal(state.git.alternative, null);
  assert.equal(state.git.facts.get("a")?.status, "available");
  assert.equal(state.entry("a")?.note, "mine");
  assert.equal(lanes.size, 3);
  state.git.show(null);
  histories[0].resolve({ path: "A", commits: [], elsewhere: [], more: false });
  await tick();
  assert.equal(state.git.fileHistory, null);
});

test("recent commits pin the saved side, cancel old pages on tip change and suppress incomplete tracking", async () => {
  const requests: Parameters<typeof api.favoriteBranchCommits>[0][] = [];
  const late = Promise.withResolvers<FavoritePage>();
  let tip = first;
  const saved = snapshot(1, [local]);
  const state = new Store({
    favorites: async () => saved, changeFavorite: async () => saved,
    favoriteFacts: async args => available(args).map(f => ({ ...f, oid: tip })),
    favoriteBranchCommits: async args => {
      requests.push(args);
      if (args.cursor) return late.promise;
      return {
        items: [{ id: tip, summary: "tip", authorName: "a", authorEmail: "a", time: 1 }],
        next: { id: "1", tip, offset: 1 },
      };
    },
  });
  await state.open();
  state.history(git(), true);
  state.git.show("a");
  await tick();
  assert.equal(state.git.facts.get("a")?.upstream, "origin/b");
  state.git.more();
  assert.deepEqual(requests[1].cursor, { id: "1", tip: first, offset: 1 });
  tip = "c".repeat(40);
  state.history({ ...git(), refs: [{ ...refs[0], target: tip }, refs[1]] }, true);
  await tick();
  late.resolve({ items: [], next: null });
  await tick();
  assert.equal(requests[2].cursor, null);
  assert.equal(requests[2].tip, tip);
  assert.deepEqual(state.git.recent?.items.map(c => c.id), [tip]);
  state.history({ ...git(), refs: [], problems: [{ part: "tracking", error: "failed" }] }, true);
  assert.equal(state.git.facts.get("a")?.status, "unknown");
  assert.equal(state.git.recent, null);
});

test("the HEAD path cache survives unrelated tip changes, stale lookups and relinks drop their reply", async () => {
  const calls: Request[] = [];
  const lookup = Promise.withResolvers<{ ref: string; tip: string }>();
  let saved = snapshot();
  saved.preferences.sort = "commitDate";
  const state = new Store({
    favorites: async () => saved,
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => {
      calls.push(args);
      return args.keys.map(key => ({ key, status: args.head === first || key.kind === "file" && key.path === "B"
        ? "available" : "missing", commitTime: 123 }));
    },
    favoriteFileBranch: () => lookup.promise,
    fileHistory: async path => ({ path, commits: [], elsewhere: [], more: false }),
  });
  await state.open();
  state.history(git(), true);
  state.git.show(null);
  await tick();
  state.history({ ...git(), refs: [] }, true);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(state.git.facts.get("a")?.commitTime, 123);
  state.history(git(second), true);
  state.git.show("a");
  await tick();
  state.drafts.edit(entry, "card");
  state.drafts.update("a", { text: "draft" });
  saved = snapshot(2, [{ ...entry, key: { kind: "file", path: "B" } }]);
  await state.reload();
  lookup.resolve({ ref: "refs/heads/main", tip: first });
  await tick();
  assert.equal(state.git.alternative, null);
  assert.equal(state.git.fileHistory?.path, "B");
  assert.equal(state.drafts.get("a")?.text, "draft");
  assert.equal(state.git.selected, "a");
});

test("stash and worktree rows cannot prove reachability, and unknown ancestry may be retried", async () => {
  const calls: Request[] = [];
  const state = new Store({
    favorites: async () => snapshot(1, [savedCommit("one", first), savedCommit("two", second)]),
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => {
      calls.push(args);
      return args.keys.map(key => ({ key, status: "outsideHistory",
        ...(key.kind === "commit" && key.oid === args.selectedOid ? { inHead: calls.length > 1 ? false : null } : {}) }));
    },
  });
  await state.open();
  state.history({ ...git("c".repeat(40)), rows: [
    { id: first, worktree: {}, labels: [] },
    { id: second, worktree: null, labels: [{ kind: "stash" }] },
  ] as History["rows"] }, true);
  state.git.show("one");
  await tick();
  assert.equal(calls[0].keys.length, 2);
  assert.equal(state.git.inHead, null);
  assert.equal(state.git.facts.get("one")?.status, "outsideHistory");
  state.git.retry();
  await tick();
  assert.equal(state.git.inHead, false);
});

test("linked worktrees share storage but keep file facts and outstanding checkout checks local", async () => {
  const saved = snapshot();
  const approval = Promise.withResolvers<FavoriteFact[]>();
  const open = async (head: string) => {
    const state = new Store({
      favorites: async () => saved,
      changeFavorite: async () => assert.fail(),
      favoriteFacts: async ({ keys, head }) => {
        if (keys.length > 1) return approval.promise;
        return [{ key: keys[0], status: head === first ? "missing" : "available" }];
      },
      favoriteFileBranch: async () => ({ ref: "refs/heads/other", tip: second }),
      fileHistory: async path => ({ path, commits: [], elsewhere: [], more: false }),
    });
    await state.open();
    state.history(git(head), true);
    state.git.show("a");
    await tick();
    return state;
  };
  const [main, linked] = await Promise.all([open(first), open(second)]);
  assert.equal(main.git.facts.get("a")?.status, "missing");
  assert.equal(linked.git.facts.get("a")?.status, "available");
  const check = main.git.beforeCheckout();
  main.history(git(second), true);
  approval.resolve([
    { key: entry.key, status: "missing" },
    { key: { kind: "branch", ref: "refs/heads/other" }, status: "available", oid: second },
  ]);
  assert.equal(await check, null);
  await tick();
  assert.equal(main.git.fileHistory?.path, "A");
  main.dispose();
  assert.equal(linked.git.fileHistory?.path, "A");
});

test("deepening and unshallow invalidate all HEAD answers, while paging and quiet refresh reuse them", async () => {
  const oid = "c".repeat(40);
  const calls: Request[] = [];
  let reached = false;
  const state = new Store({
    favorites: async () => snapshot(1, [savedCommit("saved", oid)]),
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => {
      calls.push(args);
      return args.keys.map(key => ({ key, status: reached ? "available" : "outsideHistory",
        inHead: args.selectedOid === oid ? reached : undefined }));
    },
  });
  const old = { ...git(), shallow: true, shallowStamp: "01", key: "short", rows: [] };
  await state.open();
  state.history(old, true);
  state.git.show("saved");
  await tick();
  assert.equal(state.git.inHead, false);
  assert.equal(state.git.facts.get("saved")?.status, "outsideHistory");
  state.history(old, false);
  state.history({ ...old, key: "filtered" }, true);
  state.history({ ...old, key: "longer-page" }, true);
  await tick();
  assert.equal(calls.length, 1);

  state.history({ ...old, ...git(second) }, true);
  await tick();
  assert.equal(calls.length, 2);
  let closed = 0;
  state.git.watchMenu(() => closed++);
  reached = true;
  const deeper = { ...old, ...git(second), shallowStamp: "02", key: "deep" };
  state.history(deeper, true);
  assert.equal(closed, 1);
  assert.equal(state.git.inHead, null);
  await tick();
  assert.equal(state.git.facts.get("saved")?.status, "available");
  assert.equal(state.git.inHead, true);
  state.history({ ...deeper, ...git() }, true);
  await tick();
  assert.equal(calls.length, 4);
  assert.ok(calls.every(request => request.selectedOid === oid));
  assert.equal(state.git.inHead, true);

  const row = { id: oid, summary: "Older", labels: [], worktree: null } as History["rows"][number];
  state.history({ ...deeper, ...git() }, false);
  state.history({ ...git(), shallow: false, key: "full", rows: [row] }, true);
  await tick();
  assert.equal(calls.length, 5);
  assert.equal(calls[4].selectedOid, oid);
  assert.equal(state.git.inHead, true);
});

test("a late pre-deepen result cannot replace the selected commit or a file date at the same HEAD", async () => {
  const pending = Promise.withResolvers<FavoriteFact[]>();
  const saved = snapshot(1, [entry, savedCommit("selected", second)]);
  saved.preferences.sort = "commitDate";
  let calls = 0;
  const state = new Store({
    favorites: async () => saved,
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => {
      if (++calls === 1) return pending.promise;
      return args.keys.map(key => key.kind === "commit" ? { key, status: "available", inHead: true }
        : { key, status: "available", commitTime: calls === 2 ? 10 : 20 });
    },
  });
  await state.open();
  state.history({ ...git(), shallow: true, shallowStamp: "before" }, true);
  state.git.show("selected");
  state.history({ ...git(), shallow: true, shallowStamp: "after" }, true);
  await tick();
  pending.resolve([{ key: saved.entries[1].key, status: "outsideHistory", inHead: false }]);
  await tick();
  assert.equal(state.git.inHead, true);
  assert.equal(state.git.facts.get("a")?.commitTime, 10);
  state.history({ ...git(), shallow: false }, true);
  await tick();
  assert.equal(state.git.facts.get("a")?.commitTime, 20);
});

test("retry after GC never restores cached ancestry for a missing object on reselection", async () => {
  let missing = false;
  const calls: Request[] = [];
  const state = new Store({
    favorites: async () => snapshot(1, [savedCommit("saved", second)]),
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => {
      calls.push(args);
      return args.keys.map(key => missing ? { key, status: "missing", inHead: null }
        : { key, status: "outsideHistory", inHead: args.selectedOid === second ? false : undefined });
    },
  });
  await state.open();
  state.history(git(), true);
  state.git.show("saved");
  await tick();
  assert.equal(state.git.inHead, false);
  missing = true;
  state.git.retry();
  await tick();
  assert.equal(state.git.facts.get("saved")?.status, "missing");
  assert.equal(state.git.inHead, null);
  state.git.show(null);
  state.git.show("saved");
  await tick();
  assert.equal(state.git.inHead, null);
  assert.equal(state.git.facts.get("saved")?.inHead ?? null, null);
  assert.equal(calls[1].selectedOid, second);
});

test("choosing a verified commit preserves the transition while ancestry loads, but reselecting invalidates an old jump", async () => {
  const ancestry = Promise.withResolvers<FavoriteFact[]>();
  const state = new Store({
    favorites: async () => snapshot(1, [savedCommit("one", first), savedCommit("two", second)]),
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async args => args.selectedOid ? ancestry.promise : available(args),
  });
  await state.open();
  state.history(git(), true);
  state.git.show(null);
  await tick();
  assert.equal(state.git.facts.get("one")?.status, "available");
  state.git.show("one");
  const version = state.git.selectionVersion;
  assert.equal(state.git.facts.get("one")?.status, "available");
  assert.equal(state.git.inHead, null);
  state.git.show("two");
  state.git.show("one");
  assert.notEqual(state.git.selectionVersion, version);
  const jump = state.git.selectionVersion;
  state.history(git(second), true);
  assert.notEqual(state.git.selectionVersion, jump);
  assert.equal(state.git.facts.has("one"), false);
  ancestry.resolve([]);
  await tick();
});

test("leaving Recent commits releases an idle cursor, including after a page has finished", async () => {
  const stopped: string[] = [];
  const saved = snapshot(1, [local]);
  const state = new Store({
    favorites: async () => saved, changeFavorite: async () => saved,
    stopReads: async lanes => { stopped.push(...lanes); },
    favoriteFacts: async args => available(args).map(f => ({ ...f, oid: first })),
    favoriteBranchCommits: async ({ tip }) => ({
      items: [{ id: tip, summary: "tip", authorName: "a", authorEmail: "a", time: 1 }],
      next: { id: "1", tip, offset: 1 },
    }),
  });
  await state.open();
  state.history(git(), true);
  state.git.show("a");
  await tick();
  assert.ok(state.git.recent?.next);
  state.git.hide();
  await tick();
  assert.deepEqual(stopped, ["favorites-branch"]);
  assert.equal(state.git.recent, null);
});

test("a complete short branch stays complete across Show less and a second expansion", async () => {
  const saved = snapshot(1, [local]);
  let requests = 0;
  const state = new Store({
    favorites: async () => saved, changeFavorite: async () => saved,
    favoriteFacts: async args => available(args).map(f => ({ ...f, oid: first })),
    favoriteBranchCommits: async () => {
      requests++;
      return {
        items: Array.from({ length: 17 }, (_, i) => ({
          id: String(i).padStart(40, "a"), summary: "recent", authorName: "a", authorEmail: "a", time: i,
        })),
        next: null,
      };
    },
  });
  await state.open();
  state.history(git(), true);
  state.git.show("a");
  await tick();
  state.git.collapse(10);
  state.git.more();
  await tick();
  assert.equal(state.git.recent?.items.length, 17);
  assert.equal(state.git.moreRecent, false);
  assert.equal(requests, 1);
});

test("the actual upstream stays searchable for ambiguous and gone branches without sharing a star", async () => {
  const saved = snapshot(1, [local]);
  const state = new Store({
    favorites: async () => saved, changeFavorite: async () => saved,
    favoriteFacts: async args => available(args).map(f => ({ ...f, oid: first })),
  });
  await state.open();
  state.git.show(null);
  const target = "refs/remotes/origin/actual";
  for (const gone of [false, true]) {
    const source = { ...refs[0], tracking: { ...refs[0].tracking!, gone }, upstreamRef: target };
    const remote = { ...refs[1], name: "origin/actual" };
    state.history({ ...git(), refs: gone ? [source] : [source, { ...source, name: "second" }, remote] }, true);
    await tick();
    assert.equal(state.git.facts.get(local.id)?.upstream, "origin/actual");
    assert.equal(selectFavorites([local], state.git.facts, { query: "origin/actual" }).matchCount, 1);
    assert.equal(state.starred({ kind: "branch", ref: target }), false);
  }
});
