import assert from "node:assert/strict";
import test from "node:test";
import { FavoriteActions } from "../src/lib/favorites/actions.ts";
import * as menus from "../src/lib/favorites/menu.ts";
import type { MenuEntry } from "../src/lib/Menu.svelte";
import type { RepoScope } from "../src/lib/repoScope.ts";
import { WORKTREE_ID, type FavoriteEntry, type FavoriteChange, type HistoryRow } from "../src/lib/types.ts";
import { entry, local, refs, remote, snapshot, Store, tick } from "./favoritesFixture.ts";

const oid = "c".repeat(40);
const commit = { key: { kind: "commit", oid }, label: "title" } as const;
const history = { head: { branch: "a", commit: oid }, refs, problems: [] };

async function fixture(initial: FavoriteEntry[] = []) {
  let saved = snapshot(1, initial);
  const changes: FavoriteChange[] = [];
  const favorites = new Store({
    favorites: async () => saved,
    changeFavorite: async ({ change }) => {
      if (change.kind === "refreshLinks") return saved;
      changes.push(change);
      if (change.kind === "remove") saved = snapshot(2, initial.filter(e => e.id !== change.id));
      return saved;
    },
  });
  const shown: string[] = [];
  let active = true;
  const isActive = () => active;
  const favoriteActions = new FavoriteActions(favorites, { say() {}, fail: assert.fail } as unknown as RepoScope["confirm"], isActive);
  const scope = { favorites, favoriteActions, isActive } as RepoScope;
  await favorites.open();
  favorites.history(history, true);
  await tick();
  return { favorites, changes, shown, favoriteActions, leave: () => { active = false; },
    menu: (target: menus.CardTarget) => menus.favoriteMenu(scope, target, id => shown.push(id)) };
}

function run(menu: MenuEntry[], label: string) {
  const cmd = menu.find(item => item.kind === "item" && item.label === label);
  assert.ok(cmd?.kind === "item", label);
  cmd.run();
}

for (const target of [commit, { key: entry.key, label: entry.label, sourceOid: oid }, local, remote]) {
  test(`menu on ${target.label} opens the exact target or resumes a note by ID without navigation`, async () => {
    const add = await fixture();
    const commands = add.menu(target);
    assert.deepEqual(commands.map(item => item.kind !== "sep" && item.label), ["Add to Favorites", "Add to Favorites with Note…"]);
    run(commands, "Add to Favorites with Note…");
    assert.deepEqual(add.favorites.form?.target, target);
    assert.deepEqual(add.changes, []);
    assert.deepEqual(add.shown, []);
    for (const note of ["", "saved"]) {
      const row = { ...entry, ...target, note };
      const { menu, favorites, shown, changes } = await fixture([row]);
      const items = menu(target);
      run(items, note ? "Edit Personal Note…" : "Add Personal Note…");
      assert.equal(favorites.form?.id, row.id);
      assert.equal(favorites.drafts.get(row.id)?.text, note);
      assert.equal(favorites.drafts.get(row.id)?.mode, "form");
      assert.deepEqual(shown, []);
      assert.deepEqual(changes, []);
      run(items, "Show in Favorites");
      assert.deepEqual(shown, [row.id]);
    }
  });
}

test("a shared menu resolves the original ID, never a new partner or a different tab", async () => {
  for (const change of ["current", "untrack", "tip", "inactive", "leave", "reopen"]) {
    const { favorites, favoriteActions, menu, leave, changes, shown } = await fixture([local]);
    const items = menu(remote);
    if (change === "untrack") favorites.history({ ...history, refs: [{ ...refs[0], tracking: null, upstreamRef: undefined }, refs[1]] }, true);
    if (change === "tip") favorites.history({ ...history, refs: [refs[0], { ...refs[1], target: oid }] }, true);
    if (change === "inactive") leave();
    if (change === "leave") favoriteActions.leave();
    if (change === "reopen") { await favorites.open(); favorites.history(history, true); }
    run(items, "Show in Favorites");
    run(items, "Edit Personal Note…");
    run(items, "Remove from Favorites");
    await tick();
    const current = change === "current";
    assert.deepEqual(shown, current ? [local.id] : [], change);
    assert.equal(favorites.form?.id, current ? local.id : undefined, change);
    assert.deepEqual(changes, current ? [{ kind: "remove", id: local.id, viaRef: "refs/remotes/origin/b" }] : [], change);
  }
});

test("shared tooltip only appears for a confirmed pair with one saved side", async () => {
  for (const entries of [[local], [remote], [local, remote]]) {
    const { favorites } = await fixture(entries);
    assert.equal(menus.sharedWith(favorites, local.key), entries.length === 1 ? "origin/b" : undefined);
    assert.equal(menus.sharedWith(favorites, remote.key), entries.length === 1 ? "a" : undefined);
    favorites.history(history, false);
    assert.equal(menus.sharedWith(favorites, local.key), undefined);
  }
});

test("never offer an invalid source even when the path already has a note", async () => {
  const { favorites, favoriteActions, changes, menu } = await fixture([entry]);
  for (const length of [40, 64]) {
    const valid = "e".repeat(length);
    const reserved = ["a", "b", "c"].map(letter => letter.repeat(length));
    const rows = [{ id: reserved[0], worktree: {}, labels: [] },
      { id: reserved[1], labels: [{ kind: "stash" }] }] as HistoryRow[];
    favorites.history({ ...history, head: { branch: null, commit: valid }, refs: [], rows,
      stashes: [{ id: reserved[2] }] as never }, true);
    for (const sourceOid of [...reserved, WORKTREE_ID, "a".repeat(7), "0".repeat(length), "g".repeat(length), "e".repeat(104 - length)]) {
      const target = { key: entry.key, label: "A", sourceOid };
      assert.deepEqual(menu(target), []);
      assert.equal(await favoriteActions.toggle(entry.key, target), false);
      assert.equal(await favoriteActions.addWithNote(entry.key, "test", target), false);
    }
    assert.ok(menu({ key: entry.key, label: "A", sourceOid: valid }).length);
    assert.deepEqual(changes, []);
  }
});

test("list and detail actions compare the saved side and guard checkout of the linked HEAD", async () => {
  const { branchCommands, fileCommands } = await import("../src/lib/favorites/detail.ts");
  const { favorites } = await fixture([remote]);
  const calls: unknown[] = [];
  const commands = branchCommands(refs[1], history, favorites.index,
    (ref, linked) => calls.push([ref.name, linked?.name]), (base, target) => calls.push([base, target]));
  assert.equal(commands[0].off, true);
  commands[0].run();
  commands[1].run();
  assert.deepEqual(calls, [[oid, "refs/remotes/origin/b"]]);
  const localCommands = branchCommands(refs[0], history, favorites.index, assert.fail, assert.fail);
  assert.ok(localCommands.every(c => c.off));
  const file = { revealLabel: "Reveal in Finder", switchBranch: () => calls.push("switch"), open: assert.fail,
    reveal: assert.fail, copy: () => calls.push("copy"), browse: () => calls.push("browse") };
  const existing = fileCommands(file, true, { reason: "missing", label: "Open File" }, null);
  assert.deepEqual(existing.map(cmd => cmd.label), ["Open File", "Reveal in Finder", "Copy Path", "Browse"]);
  assert.ok(existing[0].off && existing[1].off);
  existing[3].run();
  const missing = fileCommands(file, false, { reason: undefined, label: "Open File" }, "refs/heads/other");
  assert.deepEqual(missing.map(cmd => cmd.label), ["Switch Branch", "Copy Path"]);
  missing.forEach(cmd => cmd.run());
  assert.deepEqual(calls.slice(1), ["browse", "switch", "copy"]);
});
