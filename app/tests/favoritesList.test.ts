import assert from "node:assert/strict";
import { test } from "node:test";
import type { FavoriteEntry, FavoriteFact } from "../src/lib/types.ts";
import * as list from "../src/lib/favorites/selectors.ts";

const files: FavoriteEntry[] = Array.from({ length: 41 }, (_, i) => ({
  id: String(i + 1), key: { kind: "file", path: "src/" + i }, label: String(i), addedAt: i,
  addedOrder: i, note: "", noteRevision: 0,
}));

test("the header counts all matching saved items, excluding removed drafts and ignoring paging", () => {
  const ghost = { ...files[0], id: "removed", removed: true };
  const label = (saved: FavoriteEntry[], query = "") =>
    list.favoriteCount(list.selectFavorites([ghost, ...saved], new Map(), { query }));
  assert.equal(label([]), "0 items");
  assert.equal(label([files[0]]), "1 item");
  assert.equal(label([files[0]], "missing"), "0 of 1 item");
  assert.equal(label(files), "41 items");
  assert.equal(label(files, "src/21"), "1 of 41 items");
  assert.equal(label(files, "missing"), "0 of 41 items");
});

test("the pager counts new saved entries only and pins the selection once", () => {
  const ghost = { ...files[0], id: "removed", removed: true };
  for (const [picked, more, last] of [["20", 24, 6], ["40", 25, 5]] as const) {
    const rows = [ghost, ...files];
    const page = list.favoritePage(rows, picked, 10);
    assert.equal(page.total, 41);
    assert.equal(page.more, more);
    assert.equal(page.visible.length, 12);
    assert.equal(page.visible[0], ghost);
    assert.equal(page.visible.at(-1)?.id, picked);
    const second = list.favoritePage(rows, picked, page.next);
    assert.equal(second.more, last);
    assert.equal(second.visible.filter(r => r.id === picked).length, 1);
    assert.equal(list.favoritePage(rows, picked, second.next).more, 0);
  }
  assert.equal(list.favoritePage(files.slice(0, 11), "11", 10).more, 0);
  assert.equal(list.favoritePage(files, "11", 10).firstAdded, "12");
});

test("losing a selection prefers the next surviving ID, then the preceding one", () => {
  const before = ["1", "2", "3", "4", "5"];
  assert.equal(list.favoriteSelection("2", before, ["1", "4", "5"]), "4");
  assert.equal(list.favoriteSelection("5", before, ["1", "4"]), "4");
  assert.equal(list.favoriteSelection("2", before, []), null);
  assert.equal(list.favoriteSelection("missing", [], ["4"]), "4");
});

test("Show clears only incompatible conditions, even with stale facts after relink", () => {
  const target = { ...files[0], note: "Keep me" };
  const fact: FavoriteFact = { key: target.key, status: "missing" };
  const filters = { kind: "branch", withNotes: true, unavailable: true, query: "KEEP", sort: "name" } as const;
  const facts = new Map([[target.id, fact]]);
  const reveal = () => list.revealFavorite(target.id, [target], facts, filters);
  assert.deepEqual(reveal(), { ...filters, kind: "all" });
  facts.set(target.id, { ...fact, key: files[1].key });
  target.note = "";
  assert.deepEqual(reveal(), { ...filters, kind: "all", query: "", withNotes: false, unavailable: false });
});

test("History waits for a real row and drops stale or failed reads", async () => {
  const oid = "a".repeat(64);
  for (const outcome of ["ok", "stale", "missing", "false", "error"]) {
    const pending = Promise.withResolvers<boolean>();
    const picks: string[] = [];
    let current = true;
    const run = list.showFavoriteCommit(oid, {
      load: id => { assert.equal(id, oid); return pending.promise; },
      current: () => current, present: () => outcome !== "missing", pick: id => picks.push(id),
    });
    assert.deepEqual(picks, []);
    if (outcome === "stale") current = false;
    if (outcome === "error") pending.reject(new Error("offline"));
    else pending.resolve(outcome !== "false");
    assert.equal(await run, outcome === "ok" ? "shown" : outcome === "stale" ? "stale" : "failed");
    assert.deepEqual(picks, outcome === "ok" ? [oid] : []);
  }
});

test("a stale Git fact cannot enable a transition or mark a new target unavailable", () => {
  const branch = { ...files[0], key: { kind: "branch", ref: "refs/heads/topic" } } as const;
  const old = { kind: "branch", ref: "refs/remotes/origin/topic" } as const;
  assert.equal(list.favoriteRow(branch, { key: old, status: "missing" }).reason, "");
  assert.equal(list.favoriteRow(branch, { key: old, status: "available", oid: "a".repeat(40) }).fact, undefined);
  assert.equal(list.favoriteRow(branch, { key: branch.key, status: "missing" }).reason, "Deleted branch");
  assert.equal(list.favoriteRow(files[0], { key: files[0].key, status: "missing" }).reason, "Not on current branch");
  const commit = { ...files[0], key: { kind: "commit", oid: "a".repeat(40) } } as const;
  assert.equal(list.favoriteRow(commit, { key: commit.key, status: "outsideHistory" }).reason, "Not in current history");
  assert.equal(list.favoriteRow(commit, { key: commit.key, status: "missing" }).reason, "Commit not found");
  assert.equal(list.favoriteRow({ ...commit, removed: true }, { key: commit.key, status: "available" }).fact, undefined);
});

test("the first selection prefers an available entry in an expanded group", () => {
  const branch = { ...files[0], key: { kind: "branch", ref: "refs/heads/topic" } } as const;
  const rows = [
    list.favoriteRow(branch, { key: branch.key, status: "available" }),
    list.favoriteRow(files[1], { key: files[1].key, status: "missing" }),
    list.favoriteRow(files[2], { key: files[2].key, status: "available" }),
  ];
  assert.equal(list.firstFavorite(rows, ["branch"]), "3");
  assert.equal(list.firstFavorite(rows.slice(1, 2), []), "2");
  assert.equal(list.firstFavorite([], []), null);
});
