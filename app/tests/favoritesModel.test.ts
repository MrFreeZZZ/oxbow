import assert from "node:assert/strict";
import { test } from "node:test";
import { WORKTREE_ID, type FavoriteEntry, type FavoriteKey, type RefInfo } from "../src/lib/types.ts";
import { branchKey, commitKey, favoriteIndex, favoriteNote, keyOf } from "../src/lib/favorites/model.ts";
import { selectFavorites, type FavoriteFact } from "../src/lib/favorites/selectors.ts";

const sha1 = "abcd" + "1".repeat(36);
const sha256 = sha1 + "2".repeat(24);
const file = (path: string) => ({ kind: "file", path } as const);
const branch = (ref: string) => ({ kind: "branch", ref } as const);

function saved(id: string, key: FavoriteKey, fields: Partial<FavoriteEntry> = {}): FavoriteEntry {
  return { id, key, label: id, note: "", noteRevision: 0, addedAt: 100, addedOrder: 1, ...fields };
}

function local(name: string, upstream?: string, gone = false): RefInfo {
  return {
    kind: "local", name, target: sha1, remote: null,
    upstreamRef: upstream ? "refs/remotes/origin/" + upstream : undefined,
    tracking: upstream ? {
      remote: "origin", branch: upstream, gone, ahead: 1, behind: 0, rewritten: null, replay: null,
    } : null,
  };
}

const feature = local("feature/a", "team/a");
const remote: RefInfo = { kind: "remote", name: "origin/team/a", remote: "origin", target: "b".repeat(40), tracking: null };
const pair = [feature, remote];
const left = branch("refs/heads/feature/a");
const right = branch("refs/remotes/origin/team/a");

test("either side can be added first and either star removes the same original entry", () => {
  assert.deepEqual(pair.map(branchKey), [left, right]);
  const keys = [left, right];
  const empty = favoriteIndex([], pair);
  assert.equal(empty.linkedRef(left.ref), right.ref);
  assert.equal(empty.linkedRef(right.ref), left.ref);
  assert.deepEqual(keys.filter(key => !empty.entryFor(key)), keys);
  for (const key of keys) {
    const entry = saved("original", key, { note: "Keep me" });
    const index = favoriteIndex([entry], pair);
    assert.deepEqual(keys.filter(k => !index.entryFor(k)), []);
    for (const clicked of keys) {
      const match = index.entryFor(clicked);
      assert.deepEqual(match, entry);
      const after = favoriteIndex([entry].filter(e => e.id !== match?.id), pair);
      assert.deepEqual(keys.filter(k => !after.entryFor(k)), keys);
    }
  }
});

test("same names, tags, gone or absent refs and many-to-one tracking confer no star", () => {
  const main = local("main");
  const origin = { ...remote, name: "origin/main" };
  const upstream = { ...remote, remote: "upstream", name: "upstream/main" };
  const tag: RefInfo = { ...main, kind: "tag" };
  assert.equal(branchKey(tag), null);
  const own = saved("main", branch("refs/heads/main"));
  const names = favoriteIndex([own], [main, tag, origin, upstream]);
  assert.equal(names.entryFor(branchKey(origin)!), undefined);
  assert.equal(names.entryFor(branchKey(upstream)!), undefined);
  const second = local("second", "team/a");
  for (const refs of [[feature], [remote], [local("feature/a", "team/a", true), remote], [...pair, second]]) {
    const index = favoriteIndex([saved("local", left, { lastLinkedRef: right.ref })], refs);
    assert.equal(index.entryFor(right), undefined);
    assert.equal(index.linkedRef(left.ref), undefined);
    const reverse = favoriteIndex([saved("remote", right)], refs);
    assert.equal(reverse.entryFor(left), undefined);
    assert.equal(reverse.entryFor(branchKey(second)!), undefined);
  }
});

test("a tracking change moves only the alias, leaving the saved ref and recovery hint intact", () => {
  const entry = saved("feature", left, { lastLinkedRef: right.ref });
  const next = { ...remote, name: "origin/new" };
  const refs = [local("feature/a", "new"), remote, next];
  const index = favoriteIndex([entry], refs);
  assert.equal(index.entryFor(right), undefined);
  assert.deepEqual(index.entryFor(branchKey(next)!)?.key, left);
  assert.equal(entry.lastLinkedRef, right.ref);
  assert.equal(favoriteIndex([saved("remote", right)], refs).entryFor(left), undefined);
});

test("pending adds reserve both sides until a fresh snapshot resolves a revision conflict", () => {
  for (const [clicked, other] of [[left, right], [right, left]]) {
    const empty = favoriteIndex([], pair);
    assert.ok(empty.canAdd(clicked));
    assert.ok(empty.canAdd(other));
    assert.equal(empty.canAdd(clicked, [clicked]), false);
    assert.equal(empty.canAdd(other, [clicked]), false);
    assert.ok(empty.canAdd(file("free"), [clicked]));
    const refreshed = favoriteIndex([saved("winner", other)], pair);
    assert.equal(refreshed.canAdd(clicked), false);
    assert.equal(refreshed.entryFor(clicked)?.id, "winner");
  }
});

test("incomplete tracking allows exact lookups without guessing which branches are free", () => {
  const index = favoriteIndex([saved("local", left, { lastLinkedRef: right.ref })], null);
  assert.equal(index.entryFor(left)?.id, "local");
  assert.equal(index.entryFor(right), undefined);
  assert.equal(index.canAdd(right), false);
  assert.ok(index.canAdd(file("file")));
});

test("two pre-existing notes stay independent until one side is removed", () => {
  const a = saved("A", left, { note: "first" });
  const b = saved("B", right, { note: "second" });
  const both = favoriteIndex([a, b], pair);
  assert.equal(both.entryFor(left)?.note, "first");
  assert.equal(both.entryFor(right)?.note, "second");
  for (const [keep, removed] of [[a, b], [b, a]]) {
    const refreshed = favoriteIndex([keep], pair);
    assert.equal(refreshed.entryFor(removed.key)?.id, keep.id);
    assert.equal(refreshed.entryFor(keep.key)?.id, keep.id);
  }
});

test("commit keys require a full nonzero OID of the active repository's format", () => {
  for (const [format, oid, other] of [["sha1", sha1, sha256], ["sha256", sha256, sha1]] as const) {
    assert.deepEqual(commitKey(oid.toUpperCase(), format), { kind: "commit", oid });
    for (const bad of [other, WORKTREE_ID, "8ed207f", "0".repeat(oid.length), "g" + oid.slice(1), oid + "\n"]) {
      assert.equal(commitKey(bad, format), null);
    }
  }
});

test("exact paths are shared across commits and never collide with refs or OIDs", () => {
  const path = " Café/Файл ";
  const keys = [
    file(path), file(path.trim()), file(path.toLowerCase()), file(path.normalize("NFD")),
    file(left.ref), left, branch("refs/heads/origin/team/a"), right, file(sha1), commitKey(sha1, "sha1")!,
  ];
  assert.equal(new Set(keys.map(keyOf)).size, keys.length);
  const index = favoriteIndex([saved("path", file(path)), saved("commit", commitKey(sha1, "sha1")!)], []);
  assert.equal(index.entryFor(file(path))?.id, "path");
  assert.equal(index.entryFor(file(path.trim())), undefined);
  assert.equal(index.entryFor(commitKey(sha1.toUpperCase(), "sha1")!)?.id, "commit");
});

test("selection counts the entire collection before the view limits each group", () => {
  for (const n of [0, 1, 10, 11, 35, 36, 95, 1000]) {
    const entries = Array.from({ length: n }, (_, i) => saved(String(i), file("path/" + i), { addedOrder: i }));
    const result = selectFavorites(entries, new Map(), {});
    assert.equal(result.total, n);
    assert.equal(result.matchCount, n);
    assert.equal(result.groups.file.length, n);
    assert.equal(result.groups.file[0]?.id, n ? String(n - 1) : undefined);
    assert.equal(result.unavailableCount, 0);
  }
});

test("Unavailable counts confirmed problems after type, text and notes, ignoring removed drafts", () => {
  const entries = [
    saved("lost", commitKey(sha1, "sha1")!, { note: "Fix" }),
    saved("outside", commitKey("d".repeat(40), "sha1")!),
    saved("deleted", left, { note: "Fix" }),
    saved("absent", file("fix.md"), { note: " \t\n" }),
    saved("pending", file("other")),
    saved("error", file("fix.js"), { note: "fix" }),
    saved("ok", file("ok"), { note: "fix" }),
  ];
  const ghost = { ...saved("draft", file("old"), { note: "fix" }), removed: true };
  const facts = new Map<string, FavoriteFact>();
  for (const entry of [...entries, ghost]) facts.set(entry.id, { key: entry.key, status: "missing" });
  facts.get("outside")!.status = "outsideHistory";
  facts.delete("pending");
  facts.get("error")!.status = "unknown";
  facts.get("ok")!.status = "available";
  const select = (filters = {}) => selectFavorites([...entries, ghost], facts, filters);
  const all = select();
  assert.equal(all.total, 7);
  assert.equal(all.matchCount, 7);
  assert.equal(all.unavailableCount, 4);
  const unavailable = select({ unavailable: true });
  assert.equal(unavailable.total, 7);
  assert.equal(unavailable.matchCount, 4);
  assert.equal(unavailable.groups.commit.length, 2);
  assert.deepEqual(unavailable.groups.file.map(e => e.id), ["draft", "absent"]);
  assert.equal(select({ kind: "file" }).unavailableCount, 1);
  assert.equal(select({ query: "FIX" }).unavailableCount, 3);
  assert.equal(select({ query: "fix", withNotes: true }).unavailableCount, 2);
  const none = select({ kind: "file", query: "fix", withNotes: true, unavailable: true });
  assert.equal(none.unavailableCount, 0);
  assert.equal(none.matchCount, 0);
  assert.equal(none.total, 7);
});

test("a stale fact cannot affect a relinked ID or a new ID at the old key", () => {
  const entries = [saved("same", right), saved("new", left)];
  const facts = new Map<string, FavoriteFact>([
    ["same", { key: left, status: "missing", upstream: "origin/obsolete", commitTime: 50 }],
  ]);
  assert.equal(selectFavorites(entries, facts, {}).unavailableCount, 0);
  assert.equal(selectFavorites(entries, facts, { query: "obsolete" }).matchCount, 0);
});

test("search covers author, title, SHA prefixes through 64 digits, ref, upstream, path and note", () => {
  const commit = saved("commit", commitKey(sha256, "sha256")!, { author: "Alice", label: "Ship it" });
  const doc = saved("doc", file("Docs/Файл.txt"), { note: "Review\nTomorrow" });
  const entries = [commit, saved("branch", left), doc];
  const facts = new Map<string, FavoriteFact>([
    ["branch", { key: left, status: "available", upstream: "origin/team/a" }],
  ]);
  for (const [query, expected] of [
    ["  ALICE ", "commit"], ["shiP", "commit"], ["ABCD1", "commit"], [sha1, "commit"], [sha256, "commit"],
    ["FEATURE/A", "branch"], ["ORIGIN/team", "branch"], ["docs/файл", "doc"], ["tomORRow", "doc"],
  ]) {
    const result = selectFavorites(entries, facts, { query });
    assert.deepEqual(Object.values(result.groups).flat().map(e => e.id), [expected], query);
  }
  assert.equal(selectFavorites(entries, facts, { query: sha256 + "a" }).matchCount, 0);
  assert.equal(selectFavorites(entries, facts, { query: sha256.slice(1) }).matchCount, 0);
});

test("recent order ignores edits, name uses full paths, and ties use order then key", () => {
  const entries = [
    saved("old", file("z/a"), { label: "a", addedOrder: 1, note: "updated", noteRevision: 5 }),
    saved("new", file("a/z"), { label: "z", addedOrder: 2 }),
    saved("c", file("c"), { addedOrder: 2 }),
    saved("b", file("b"), { addedOrder: 3 }),
    saved("first", left, { label: "Zulu" }),
    saved("last", right, { label: "Alpha" }),
  ];
  const recent = selectFavorites(entries, new Map(), {});
  assert.deepEqual(recent.groups.file.map(e => e.id), ["b", "new", "c", "old"]);
  const named = selectFavorites(entries, new Map(), { sort: "name" });
  assert.deepEqual(named.groups.branch.map(e => e.id), ["last", "first"]);
  assert.deepEqual(named.groups.file.map(e => e.id), ["new", "b", "c", "old"]);
  assert.equal(entries[0].id, "old");
});

test("the final tie-break treats canonically equivalent Git paths as distinct", () => {
  const entries = [saved("composed", file("é")), saved("decomposed", file("e\u0301"))];
  const { groups } = selectFavorites(entries, new Map(), { sort: "name" });
  assert.deepEqual(groups.file.map(e => e.id), ["decomposed", "composed"]);
});

test("commit date uses the original tip and current path facts, leaving unknown dates last", () => {
  const entries = [
    saved("local", left, { commitTime: 500 }), saved("remote", right),
    saved("unknown", file("stale"), { commitTime: 100, addedOrder: 7 }),
    saved("known", file("now")), saved("later", file("next"), { addedOrder: 2 }),
    saved("older", commitKey(sha1, "sha1")!, { commitTime: 10 }),
    saved("newer", commitKey("b".repeat(40), "sha1")!, { commitTime: 20 }),
  ];
  const facts = new Map<string, FavoriteFact>([
    ["local", { key: left, status: "available", commitTime: 1 }],
    ["remote", { key: right, status: "available", commitTime: 2 }],
    ["known", { key: file("now"), status: "available", commitTime: 0 }],
    ["later", { key: file("next"), status: "available", commitTime: 0 }],
  ]);
  const { groups } = selectFavorites(entries, facts, { sort: "commitDate" });
  assert.deepEqual(groups.branch.map(e => e.id), ["remote", "local"]);
  assert.deepEqual(groups.file.map(e => e.id), ["later", "known", "unknown"]);
  assert.deepEqual(groups.commit.map(e => e.id), ["newer", "older"]);
});

test("favorite notes use UTF-8 bytes and only normalize blank text", () => {
  const prefix = "🌟".repeat(3686);
  assert.deepEqual(favoriteNote(prefix + "a"), { text: prefix + "a", bytes: 14745, showCount: false, tooLong: false });
  assert.equal(favoriteNote(prefix + "ё").showCount, true);
  assert.equal(favoriteNote("ё".repeat(8192)).tooLong, false);
  assert.equal(favoriteNote("ё".repeat(8192) + "a").tooLong, true);
  assert.equal(favoriteNote(" \t\r\n").text, "");
  assert.equal(favoriteNote(" a\n ").text, " a\n ");
});

test("a non-head fetch source can share a verified upstream without ordinary tracking counts", () => {
  const pull = { ...feature, tracking: null };
  const entry = saved("remote", right);
  const index = favoriteIndex([entry], [pull, remote]);
  assert.equal(index.entryFor(left), entry);
  assert.equal(index.canAdd(left), false);
  assert.equal(favoriteIndex([saved("local", left)], [pull, remote]).linkedRef(right.ref), left.ref);
  assert.equal(favoriteIndex([entry], [pull, local("also", "team/a"), remote]).entryFor(left), undefined);
  assert.equal(favoriteIndex([entry], [{ ...pull, upstreamRef: undefined }, remote]).entryFor(left), undefined);
});
