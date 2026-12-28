import assert from "node:assert/strict";
import test from "node:test";
import { branchChoices, commitChoices, fileSnapshot, firstCommit, verifyChoice, pickerPage, recoveryTarget } from "../src/lib/favorites/picker.ts";
import { WORKTREE_ID, type CompareCandidatesPage, type FavoriteEntry, type FavoriteFact } from "../src/lib/types.ts";
import { entry, local, refs, remote, snapshot, Store, tick } from "./favoritesFixture.ts";

const oid = (i: number, length = 40) => i.toString(16).padStart(length, "b");
const commit = (id: string) => ({ id, summary: id, authorName: "Ada", authorEmail: "a", time: 12 });
const head = { branch: "a", commit: oid(90) };
async function setup(entries: FavoriteEntry[] = [], length = 40) {
  const saved = snapshot(1, entries);
  const state = new Store({ favorites: async () => saved, changeFavorite: async () => saved });
  await state.open();
  state.history({ head: { ...head, commit: oid(90, length) }, refs, problems: [] }, true);
  await tick();
  return state;
}
function source(ids: string[], directId: string | null = null) {
  const stopped: string[] = [];
  return {
    stopped,
    stopReads: async (lanes: string[]) => { stopped.push(...lanes); },
    compareCandidatesPage: async ({ cursor, limit }: { cursor?: string; limit: number }): Promise<CompareCandidatesPage> => {
      const start = Number(cursor ?? 0);
      const end = start + limit;
      return { searchId: 1, items: ids.slice(start, end).map(commit), next: end < ids.length ? String(end) : null,
        directId, total: ids.length, selected: null };
    },
    compareCandidatesTotal: async () => assert.fail(),
    favoriteFacts: async ({ keys }: { keys: FavoriteFact["key"][] }): Promise<FavoriteFact[]> =>
      keys.map(key => ({ key, status: "available" })),
  };
}

test("Add skips 25 saved results, removes page duplicates and counts only after exhausting the cursor", async () => {
  const ids = Array.from({ length: 65 }, (_, i) => oid(i));
  const state = await setup(ids.slice(0, 25).map((id, i) => ({ ...entry, id: String(i), key: { kind: "commit", oid: id } })));
  const api = source([WORKTREE_ID, ...ids.slice(0, 34), ids[33], ...ids.slice(34)]);
  const search = commitChoices(api, state, "", head.commit, false);
  const first = await search.load(10);
  assert.equal(first?.total, null);
  assert.deepEqual(first?.items.slice(0, 10).map(i => i.label), ids.slice(25, 35));
  const all = await search.load(35);
  assert.equal(all?.total, 40);
  assert.deepEqual(all?.items.map(i => i.label), ids.slice(25));
  assert.deepEqual(pickerPage(35, 40, 40), { next: 40, more: 5 });
  search.close();
  assert.ok(api.stopped.length);
});

test("cancelled reads and a reflog-only direct hit never reach a picker", async () => {
  const state = await setup();
  const api = source([oid(1), oid(2)], oid(1));
  const pending = Promise.withResolvers<FavoriteFact[]>();
  api.favoriteFacts = () => pending.promise;
  const old = commitChoices(api, state, "bbbb", head.commit, false);
  const slow = old.load(10);
  await tick();
  old.close();
  const latest = commitChoices(api, state, oid(1), head.commit, true);
  const current = latest.load(10);
  pending.resolve([{ key: { kind: "commit", oid: oid(1) }, status: "outsideHistory" }]);
  assert.deepEqual((await current)?.items.map(i => i.label), [oid(2)]);
  assert.equal(await slow, undefined);
  latest.close();
});

for (const length of [40, 64]) test("SHA search uses the repository format and does not guess an ambiguous or occupied prefix " + length, async () => {
  const id = oid(1, length);
  const state = await setup([{ ...entry, key: { kind: "commit", oid: id } }], length);
  const ids = ["0".repeat(length), oid(1, length === 40 ? 64 : 40), id, oid(2, length)];
  const api = source(ids, id);
  const search = commitChoices(api, state, id.slice(0, 40), head.commit, true);
  const results = (await search.load(10))!;
  assert.deepEqual(results.items.map(i => i.label), ids.slice(2));
  assert.equal(firstCommit(state, results, id), undefined);
  assert.equal(firstCommit(state, { ...results, directId: null }, "bbbb"), undefined);
  assert.equal(firstCommit(state, results, "Ada")?.label, oid(2, length));
  search.close();
});

test("branches use actual tracking, omit symbolic HEAD and keep occupied pairs visible for Relink", async () => {
  const state = await setup([local]);
  const all = [...refs, { ...refs[1], name: "origin/HEAD" }];
  state.history({ head, refs: all, problems: [] }, true);
  assert.deepEqual(branchChoices(state, all, "", false), []);
  assert.deepEqual(branchChoices(state, all, "", true).map(r => r.detail), ["Local · Tracks origin/b", "Remote · Tracked by a"]);
  assert.equal(branchChoices(state, all, "refs/remotes/origin/b", true).length, 1);
  state.history({ head, refs: all, problems: [] }, false);
  assert.deepEqual(branchChoices(state, all, "", true), []);
});

test("quick relink requires a missing source and disables its previous partner when occupied", async () => {
  const lost = { ...local, lastLinkedRef: "refs/remotes/origin/b" };
  const state = await setup([lost]);
  const fact: FavoriteFact = { key: local.key, status: "missing" };
  assert.equal(recoveryTarget(state, lost, fact), undefined);
  state.history({ head, refs: [refs[1]], problems: [] }, true);
  assert.deepEqual(recoveryTarget(state, lost, fact), { target: { key: remote.key, label: remote.label }, occupied: false });
  assert.equal(recoveryTarget(state, lost, { ...fact, status: "unknown" }), undefined);
  const occupied = await setup([lost, remote]);
  occupied.history({ head, refs: [refs[1]], problems: [] }, true);
  assert.deepEqual(recoveryTarget(occupied, lost, fact), { target: { key: remote.key, label: remote.label }, occupied: true });
});

test("files share a read per HEAD and an old selection cannot survive a change during validation", async () => {
  const state = await setup();
  const old = Promise.withResolvers<string[]>();
  let calls = 0;
  const files = fileSnapshot(async id => { calls++; return id === head.commit ? old.promise : ["new"]; });
  const result = files(head.commit);
  void files(head.commit);
  assert.deepEqual(await files(oid(2)), ["new"]);
  old.resolve(["old"]);
  assert.equal(await result, undefined);
  assert.equal(calls, 2);
  const checking = verifyChoice(source([]), state, entry, head.commit, "check");
  state.history({ head: { ...head, commit: oid(2) }, refs, problems: [] }, true);
  assert.equal(await checking, false);
  for (const n of [40, 45]) {
    assert.equal(pickerPage(10, n, n).next, 35);
    assert.equal(pickerPage(35, n, n).next, n);
    assert.equal(pickerPage(n, n, n).more, 0);
  }
});

test("an unknown total at the exact loaded boundary still offers more until lookahead finishes", () => {
  for (const limit of [35, 60, 85]) {
    const page = pickerPage(limit, limit, null);
    assert.ok(page.more > 0);
    assert.equal(page.next, limit + 25);
  }
  assert.equal(pickerPage(Infinity, 35, null).more, 0);
});

test("double expansion while scrolling consumes each cursor once, including exact page boundaries", async () => {
  const ids = Array.from({ length: 135 }, (_, i) => oid(i));
  const search = commitChoices(source(ids), await setup(), "", head.commit, false);
  assert.equal((await search.load(10))?.items.length, 35);
  for (const limit of [35, 60, 85, 110, 135]) {
    const [left, right] = await Promise.all([search.load(limit), search.load(limit)]);
    assert.deepEqual(left?.items.map(i => i.label), ids.slice(0, limit + 25));
    assert.deepEqual(left, right);
  }
  search.close();
});

test("a stale verification after another tab takes the target cannot make it selectable", async () => {
  const state = await setup([]);
  const api = source([]);
  const key = entry.key;
  const pending = Promise.withResolvers<FavoriteFact[]>();
  api.favoriteFacts = () => pending.promise;
  const checked = verifyChoice(api, state, entry, head.commit, "check");
  state.snapshot = snapshot(2, [entry]);
  pending.resolve([{ key, status: "available" }]);
  assert.equal(await checked, false);
});

test("verify errors can be retried, and a direct hit must be reachable again at selection", async () => {
  const id = oid(1);
  const api = source([id], id);
  const state = await setup();
  const search = commitChoices(api, state, id, head.commit, false);
  const choice = (await search.load(10))!.items[0];
  const key = choice.key;
  api.favoriteFacts = async () => [{ key, status: "unknown" }];
  await assert.rejects(verifyChoice(api, state, choice, head.commit, "check"));
  api.favoriteFacts = async () => [{ key, status: "outsideHistory" }];
  assert.equal(await verifyChoice(api, state, choice, head.commit, "check"), false);
  search.close();
});

test("Add and Relink use verified fetch destinations and never guess a missing link", async () => {
  const actual = { ...refs[1], name: "origin/actual" };
  const state = await setup([remote]);
  for (const upstreamRef of ["refs/remotes/origin/actual", undefined]) {
    const all = [{ ...refs[0], upstreamRef }, refs[1], actual];
    state.history({ head, refs: all, problems: [] }, true);
    assert.equal(state.starred(local.key), false);
    assert.deepEqual(branchChoices(state, all, "", false).map(r => r.target.label), ["a", "origin/actual"]);
    assert.equal(branchChoices(state, all, "", true)[0].detail, upstreamRef ? "Local · Tracks origin/actual" : "Local");
  }
});
