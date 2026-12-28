import assert from "node:assert/strict";
import test from "node:test";
import { FavoriteActions } from "../src/lib/favorites/actions.ts";
import type { ConfirmState, Request } from "../src/lib/confirm.svelte.ts";
import type { FavoriteEntry, FavoriteRequest, FavoriteSnapshot } from "../src/lib/types.ts";
import { entry, local, refs, remote, snapshot, Store, tick } from "./favoritesFixture.ts";

function fixture(initial = snapshot()) {
  const calls: FavoriteRequest[] = [];
  const toasts: { id: number; text: string; tone?: string; action?: { label: string; run: () => void }; duration?: number }[] = [];
  const questions: Request[] = [];
  const ui = {
    toast: null as typeof toasts[number] | null,
    dismiss() { this.toast = null; },
    say(text: string, tone?: string, action?: typeof toasts[number]["action"], duration?: number) {
      this.toast = { id: toasts.length + 1, text, tone, action, duration };
      toasts.push(this.toast);
    },
    fail(error: unknown) { this.say(String(error), "error"); },
    async run(request: Request) {
      questions.push(request);
      assert.equal(request.always, true);
      assert.equal(request.undo, undefined);
      if (!await db.agree()) return false;
      assert.equal(await request.local!.run(), "");
      return true;
    },
  };
  const db = {
    saved: initial, active: true, agree: async () => true,
    write: async (_r: FavoriteRequest): Promise<FavoriteSnapshot> => assert.fail(),
    save(entries: FavoriteEntry[]) { return this.saved = snapshot(this.saved.revision + 1, entries); },
  };
  const state = new Store({
    favorites: async () => db.saved,
    changeFavorite: async r => { calls.push(r); return db.write(r); },
  });
  const actions = new FavoriteActions(state, ui as unknown as ConfirmState, () => db.active);
  return { db, calls, state, actions, ui, questions, toasts, drafts: state.drafts };
}

test("queued preferences survive leaving Favorites but never cross sessions or overwrite a conflict", async () => {
  for (const outcome of ["leave", "reopen", "conflict", "hidden conflict"]) {
    const { db, calls, state, actions, toasts } = fixture();
    await state.open();
    const pending = Promise.withResolvers<FavoriteSnapshot>();
    db.write = async r => {
      if (calls.length === 1) return pending.promise;
      assert.equal(r.change.kind, "setPreferences");
      return { ...snapshot(3), preferences: r.change.preferences };
    };
    const first = actions.setPreferences({ sort: "name", collapsed: ["file"] });
    await tick();
    assert.deepEqual(state.preferences?.collapsed, ["file"]);
    const latest: FavoriteSnapshot["preferences"] = { sort: "name", collapsed: ["file", "commit"] };
    const second = actions.setPreferences(latest);
    if (outcome !== "conflict") actions.leave();
    assert.deepEqual(state.preferences, latest);
    if (outcome === "reopen") {
      db.saved = snapshot(1, [], "clone");
      await state.open();
    }
    if (outcome.endsWith("conflict")) {
      db.saved = snapshot(4);
      pending.reject("favorites_conflict");
    } else pending.resolve({ ...snapshot(2), preferences: { sort: "name", collapsed: ["file"] } });
    await Promise.all([first, second]);
    assert.deepEqual(calls.map(r => r.expectedRevision), outcome === "leave" ? [1, 2] : [1]);
    assert.deepEqual(state.preferences, outcome === "leave" ? latest : db.saved.preferences);
    assert.equal(state.snapshot?.repositoryKey, db.saved.repositoryKey);
    assert.equal(toasts.length, outcome === "conflict" ? 1 : 0);
  }
});

test("optimistic toggles reserve both refs, serialize distinct writes, and roll back failures", async () => {
  const { db, calls, state, actions, ui, drafts } = fixture(snapshot(0, []));
  await state.open();
  state.history({ head: { branch: "a", commit: refs[0].target }, refs, problems: [] }, true);
  const pending = Promise.withResolvers<FavoriteSnapshot>();
  db.write = async r => r.change.kind === "add" && r.change.target.key.kind === "branch" ? pending.promise : Promise.reject("Full");
  const add = actions.toggle(local.key);
  void actions.toggle(remote.key);
  void actions.toggle(local.key);
  assert.equal(state.starred(remote.key), true);
  assert.equal(state.count, 1);
  const file = actions.toggle(entry.key);
  assert.equal(state.count, 2);
  await tick();
  assert.equal(calls.length, 1);
  pending.resolve(db.save([local]));
  assert.ok(await add);
  assert.equal(ui.toast?.duration, 5000);
  ui.toast?.action?.run();
  assert.equal(drafts.get(local.id)?.mode, "form");
  assert.equal(await file, false);
  assert.deepEqual(calls.map(r => r.expectedRevision), [0, 1]);
  assert.equal(state.count, 1);
  assert.equal(state.starred(entry.key), false);
  assert.equal(ui.toast?.tone, "error");
});

test("leaving drops late success, dismisses only this screen’s toast and invalidates Undo", async () => {
  const { db, state, actions, ui, calls } = fixture();
  await state.open();
  db.write = async () => db.save([]);
  const remove = actions.toggle(entry.key);
  assert.equal(state.count, 0);
  actions.leave();
  await remove;
  assert.equal(ui.toast, null);
  db.save([entry]);
  await state.reload();
  await actions.remove(entry.id);
  const undo = ui.toast?.action;
  assert.equal(ui.toast?.duration, 8000);
  actions.leave();
  assert.equal(ui.toast, null);
  undo?.run();
  await tick();
  assert.equal(calls.length, 2);
  db.save([entry]);
  await state.reload();
  await actions.remove(entry.id);
  ui.say("Other");
  actions.leave();
  assert.equal(ui.toast?.text, "Other");
});

test("remove a draft with confirmations off, cancel, then restore both versions and the exact partner", async () => {
  const { db, state, actions, ui, questions, toasts, drafts, calls } = fixture(snapshot(1, [local, remote]));
  db.write = async ({ change }) => {
    if (change.kind === "refreshLinks") return db.saved;
    if (change.kind === "remove") return db.save([remote]);
    assert.deepEqual(change, { kind: "undoRemove", entry: local, previousPartner: { id: remote.id, key: remote.key } });
    return db.save([local, remote]);
  };
  await state.open();
  state.history({ head: { branch: "a", commit: refs[0].target }, refs, problems: [] }, true);
  await tick();
  drafts.edit(local, "card");
  drafts.update(local.id, { text: "not yet", end: 3 });
  db.agree = async () => false;
  assert.equal(await actions.remove(local.id), false);
  assert.equal(state.count, 2);
  assert.equal(drafts.count, 1);
  db.agree = async () => true;
  assert.ok(await actions.remove(local.id));
  assert.equal(questions.length, 2);
  assert.equal(drafts.count, 0);
  assert.equal(state.starred(local.key), true);
  assert.equal(toasts.length, 1);
  assert.match(ui.toast!.text, /Now shared with origin\/b/);
  assert.equal(ui.toast?.tone, "done");
  ui.toast!.action!.run();
  await tick();
  assert.equal(questions.length, 2);
  assert.equal(calls.at(-1)?.change.kind, "undoRemove");
  assert.equal(state.count, 2);
  assert.equal(drafts.get(local.id)?.text, "not yet");
  assert.equal(state.index.entryFor(local.key)?.note, "mine");
});

test("two worktrees never overwrite a later edit between confirmation and save", async () => {
  for (const mode of ["form", "card"] as const) {
    const { state, actions, db, calls, drafts, questions } = fixture();
    await state.open();
    drafts.edit(entry, mode);
    drafts.update(entry.id, { text: "new" });
    db.save([{ ...entry, note: "their edit", noteRevision: 2 }]);
    await state.reload();
    db.write = async r => {
      if (r.expectedRevision !== db.saved.revision) throw "favorites_conflict";
      return db.save([{ ...entry, note: "new", noteRevision: 4 }]);
    };
    db.agree = async () => { db.save([{ ...entry, note: "again", noteRevision: 3 }]); return true; };
    assert.equal(await actions.saveNote(entry.id, 1, "new"), false);
    assert.deepEqual(calls[0].change, { kind: "edit", id: entry.id, expectedNoteRevision: 2, note: "new" });
    assert.equal(drafts.get(entry.id)?.text, "new");
    assert.equal(state.snapshot?.entries[0].note, "again");
    db.agree = async () => true;
    assert.ok(await actions.saveNote(entry.id, 1, "new"));
    assert.equal(questions.length, 2);
    assert.equal(drafts.count, 0);
    drafts.edit(db.saved.entries[0], mode);
    assert.ok(await actions.saveNote(entry.id, 4, "new"));
    assert.equal(calls.length, 2);
    assert.equal(drafts.get(entry.id), undefined);
  }
});

test("relink and Undo keep latest note and cursor, restoring lastLinkedRef without asking", async () => {
  const old = { ...local, lastLinkedRef: "refs/remotes/origin/b" };
  const { state, actions, db, drafts, ui, questions, calls } = fixture(snapshot(1, [old]));
  await state.open();
  db.write = async () => db.saved;
  state.history({ head: { branch: null, commit: refs[1].target }, refs: [refs[1]], problems: [] }, true);
  await tick();
  calls.length = 0;
  drafts.edit(old, "card");
  drafts.update(old.id, { text: "changed", start: 2, end: 3 });
  const target = { key: remote.key, label: remote.label };
  db.write = async ({ change }) => change.kind === "relink"
    ? db.save([{ ...local, ...target }]) : db.save([{ ...old, note: "latest", noteRevision: 2 }]);
  assert.ok(await actions.relink(old.id, target));
  db.save([{ ...local, ...target, note: "latest", noteRevision: 2 }]);
  await state.reload();
  ui.toast!.action!.run();
  await tick();
  assert.deepEqual(calls[1].change, { kind: "undoRelink", id: old.id, expectedKey: remote.key,
    originalTarget: { key: old.key, label: old.label, lastLinkedRef: old.lastLinkedRef } });
  assert.equal(drafts.get(old.id)?.end, 3);
  assert.equal(drafts.relinked.size, 0);
  assert.equal(state.snapshot?.entries[0].note, "latest");
  assert.equal(questions.length, 0);
});

test("a removed draft cannot replace a new ID at the same path", async () => {
  const { state, actions, db, drafts, calls } = fixture();
  await state.open();
  drafts.edit(entry, "form");
  drafts.update(entry.id, { text: "draft" });
  db.save([{ ...entry, id: "other" }]);
  await state.reload();
  assert.equal(state.count, 1);
  assert.equal(await actions.saveNote(entry.id, 1, "draft"), false);
  assert.equal(await actions.restoreDraft(entry.id), false);
  assert.equal(calls.length, 0);
  assert.equal(drafts.count, 1);
  db.save([]);
  await state.reload();
  db.write = async () => db.save([{ ...entry, note: "draft", noteRevision: 2 }]);
  assert.ok(await actions.restoreDraft(entry.id));
  assert.deepEqual(calls[0].change, { kind: "restoreDraft", entry, note: "draft" });
  assert.equal(drafts.count, 0);
});

test("clear counts every saved note and asks again after a conflict", async () => {
  const { db, actions, state, questions, drafts } = fixture();
  await state.open();
  drafts.edit(entry, "form");
  drafts.update(entry.id, { text: "draft" });
  db.write = async () => {
    if (db.saved.revision === 1) {
      db.save([entry, { ...remote, note: "" }]);
      throw "favorites_conflict";
    }
    return db.save([]);
  };
  assert.ok(await actions.clearFavorites());
  assert.equal(questions.length, 2);
  assert.match(questions[1].body.join(" "), /2 favorites.*1 .*note.*1 .*draft/i);
  assert.equal(state.count, 0);
  assert.equal(drafts.count, 0);
});

test("respect the active object format and keep historical file source separate from HEAD", async () => {
  for (const length of [40, 64]) {
    const { state, actions, db, calls, drafts } = fixture(snapshot(0, []));
    await state.open();
    const commit = "b".repeat(length);
    state.history({ head: { branch: "main", commit }, refs: [], problems: [] }, true);
    for (const oid of ["0".repeat(length), "a".repeat(length === 64 ? 40 : 64), "a".repeat(7), "worktree"]) {
      assert.equal(await actions.toggle({ kind: "commit", oid }), false);
      assert.equal(await actions.toggle(entry.key, { key: entry.key, label: "A", sourceOid: oid }), false);
    }
    const sourceOid = "a".repeat(length);
    db.write = async () => db.save([entry]);
    const target = { key: entry.key, label: "A", sourceOid };
    assert.ok(await actions.toggle(entry.key, target));
    assert.deepEqual(calls[0].change, { kind: "add", target, note: "" });
    db.save([]);
    await state.reload();
    drafts.addText = "x".repeat(16385);
    assert.equal(await actions.addWithNote(entry.key, drafts.addText), false);
    assert.equal(drafts.count, 1);
    drafts.addText = " \t";
    assert.ok(await actions.addWithNote(entry.key, drafts.addText));
    assert.deepEqual(calls[1].change, { kind: "add", target: { key: entry.key, label: "A" }, note: "" });
    assert.equal(drafts.count, 0);
  }
});

test("no success on a closed tab and no restore over a replacement when Undo conflicts", async () => {
  const { state, actions, db, calls, ui, drafts } = fixture();
  await state.open();
  drafts.edit(entry, "card");
  drafts.update(entry.id, { text: "local" });
  db.write = async () => db.save([]);
  await actions.remove(entry.id);
  db.save([{ ...entry, id: "another" }]);
  db.write = async () => { throw "favorites_conflict"; };
  ui.toast!.action!.run();
  await tick();
  assert.equal(state.index.entryFor(entry.key)?.id, "another");
  assert.equal(drafts.removed[0]?.id, entry.id);
  assert.equal(drafts.get(entry.id)?.text, "local");
  const pending = Promise.withResolvers<FavoriteSnapshot>();
  db.write = () => pending.promise;
  ui.dismiss();
  const close = actions.remove("another");
  await tick();
  state.dispose();
  pending.resolve(db.save([]));
  assert.equal(await close, false);
  assert.equal(state.count, null);
  assert.equal(ui.toast, null);
  assert.equal(calls.length, 3);
});

test("a save identical after conflict closes without writing twice and Show works for eight seconds", async () => {
  const { state, actions, db, calls, ui, drafts } = fixture();
  await state.open();
  drafts.edit(entry, "card");
  drafts.update(entry.id, { text: "" });
  db.write = async () => {
    db.save([{ ...entry, note: "", noteRevision: 2 }]);
    throw "favorites_conflict";
  };
  let shown = 0;
  assert.ok(await actions.saveNote(entry.id, 1, "", { test: () => true, show: () => shown++ }));
  assert.equal(drafts.get(entry.id), undefined);
  assert.equal(calls.length, 1);
  assert.equal(ui.toast?.action?.label, "Show");
  assert.equal(ui.toast?.duration, 8000);
  ui.toast!.action!.run();
  assert.equal(shown, 1);
});

test("a stale write and toast action do not cross a repository switch", async () => {
  const { state, actions, db, calls } = fixture();
  await state.open();
  const pending = Promise.withResolvers<FavoriteSnapshot>();
  db.write = () => pending.promise;
  const old = actions.remove(entry.id);
  await tick();
  db.saved = snapshot(1, [entry], "clone");
  await state.open();
  db.write = async () => snapshot(2, [], "clone");
  assert.ok(await actions.remove(entry.id));
  pending.resolve(snapshot(2, []));
  assert.equal(await old, false);
  assert.deepEqual(calls.map(c => c.repositoryKey), ["atlas", "clone"]);
  assert.equal(state.count, 0);
});

test("independent removals made together reserve their own stars and use consecutive revisions", async () => {
  const second = { ...entry, id: "b", key: { kind: "file", path: "B" } } as const;
  const { db, calls, state, actions } = fixture(snapshot(1, [entry, second]));
  await state.open();
  db.write = async () => db.save(db.saved.entries.slice(1));
  assert.deepEqual(await Promise.all([actions.remove(entry.id), actions.remove(second.id)]), [true, true]);
  assert.deepEqual(calls.map(c => c.expectedRevision), [1, 2]);
  assert.equal(state.count, 0);
});

test("external relinks are visible even before opening the editor, and an unchanged editor follows new notes", async () => {
  const { state, db, drafts } = fixture();
  await state.open();
  const moved = { ...entry, key: { kind: "file", path: "B" }, label: "B" } as const;
  db.save([moved]);
  await state.reload();
  assert.match(drafts.relinked.get(entry.id)!, /relinked to B/);
  drafts.edit(moved, "form");
  db.save([{ ...moved, note: "updated", noteRevision: 2 }]);
  await state.reload();
  assert.equal(drafts.get(entry.id)?.text, "updated");
  assert.equal(drafts.conflict(entry.id), null);
  db.save([]);
  await state.reload();
  assert.equal(drafts.relinked.size, 0);
  assert.equal(drafts.count, 0);
});

test("saved outside-history commit supplies the object format without a checkout", async () => {
  const sourceOid = "a".repeat(64);
  const commit = { ...entry, id: "c", key: { kind: "commit", oid: sourceOid } } as const;
  const { state, actions, db } = fixture(snapshot(1, [commit]));
  await state.open();
  state.history({ head: { branch: "empty", commit: null }, refs: [], problems: [] }, true);
  db.write = async () => db.save([commit, entry]);
  assert.ok(await actions.toggle(entry.key, { key: entry.key, label: entry.label, sourceOid }));
});

test("a real editor keeps newer input made during Save and does not report its own conflict", async () => {
  const { state, actions, db, drafts } = fixture();
  await state.open();
  drafts.edit(entry, "card");
  drafts.update(entry.id, { text: "submitted" });
  const pending = Promise.withResolvers<FavoriteSnapshot>();
  db.write = () => pending.promise;
  const save = actions.saveNote(entry.id, 1, "submitted");
  drafts.update(entry.id, { text: "newer" });
  pending.resolve(db.save([{ ...entry, note: "submitted", noteRevision: 2 }]));
  assert.ok(await save);
  assert.equal(drafts.get(entry.id)?.text, "newer");
  assert.equal(drafts.get(entry.id)?.noteRevision, 2);
  assert.equal(drafts.conflict(entry.id), null);
});

test("an invalid change source cannot remove the same path saved from History", async () => {
  const { state, actions, calls } = fixture();
  await state.open();
  state.history({ head: { branch: "main", commit: "a".repeat(64) }, refs: [], problems: [] }, true);
  for (const sourceOid of ["worktree", "0".repeat(64), "a".repeat(40)]) {
    assert.equal(await actions.toggle(entry.key, { key: entry.key, label: "A", sourceOid }), false);
  }
  assert.equal(calls.length, 0);
});

test("relink from another tab does not require confirmation of an unchanged note revision", async () => {
  const { state, actions, db, questions, drafts, calls } = fixture();
  await state.open();
  drafts.edit(entry, "form");
  drafts.update(entry.id, { text: "new", start: 2, end: 3 });
  const moved = { ...entry, key: { kind: "file", path: "B" }, label: "B" } as const;
  db.save([moved]);
  await state.reload();
  db.write = async () => db.save([{ ...moved, note: "new", noteRevision: 2 }]);
  assert.ok(await actions.saveNote(entry.id, 1, "new"));
  assert.deepEqual(calls[0].change, { kind: "edit", id: entry.id, expectedNoteRevision: 1, note: "new" });
  assert.equal(questions.length, 0);
  assert.equal(state.index.entryFor(moved.key)?.note, "new");
});

test("the editor's base revision still guards overwrite if a caller has already seen a newer version", async () => {
  const { state, actions, db, questions, drafts, calls } = fixture();
  await state.open();
  drafts.edit(entry, "card");
  drafts.update(entry.id, { text: "local" });
  db.save([{ ...entry, note: "concurrent", noteRevision: 2 }]);
  await state.reload();
  db.agree = async () => false;
  assert.equal(await actions.saveNote(entry.id, 2, "local"), false);
  assert.equal(questions.length, 1);
  assert.equal(calls.length, 0);
  assert.equal(drafts.get(entry.id)?.text, "local");
});

test("an unborn branch can still have tagged commits in a SHA-256 repository", async () => {
  const { state, actions, db } = fixture(snapshot(0, []));
  const oid = "a".repeat(64);
  const key = { kind: "commit", oid } as const;
  await state.open();
  state.history({
    head: { branch: "orphan", commit: null }, problems: [],
    refs: [{ kind: "tag", target: oid, name: "v1", remote: null, tracking: null }],
  }, true);
  db.write = async () => db.save([{ ...entry, key }]);
  assert.ok(await actions.toggle(key));
});

test("quiet refresh during a confirmed add or relink preserves success, ownership and Undo", async () => {
  const history = { head: { branch: "main", commit: "a".repeat(40) }, refs, problems: [] };
  for (const add of [true, false]) {
    const { state, actions, db, drafts, ui } = fixture(snapshot(1, add ? [] : [entry]));
    await state.open();
    state.history(history, true);
    const target = { key: { kind: "file", path: "B" }, label: "B" } as const;
    if (!add) drafts.edit(entry, "card");
    const pending = Promise.withResolvers<FavoriteSnapshot>();
    db.write = () => pending.promise;
    const write = add ? actions.toggle(target.key) : actions.relink(entry.id, target);
    await tick();
    state.history(history, false);
    state.history(structuredClone(history), true);
    pending.resolve(db.save([{ ...entry, ...target }]));
    assert.equal(await write, true);
    assert.equal(state.count, 1);
    assert.equal(drafts.relinked.size, 0);
    assert.equal(ui.toast?.action?.label, add ? "Add note…" : "Undo");
    if (!add) {
      db.write = async () => db.save([entry]);
      ui.toast!.action!.run();
      await tick();
      assert.equal(state.entry(entry.id)?.label, "A");
    }
  }
});

test("only current tracking permits branch removal, notes remain editable and Undo restores both entries", async () => {
  const history = { head: { branch: "a", commit: refs[0].target }, refs, problems: [] };
  const { db, calls, state, actions, drafts, ui } = fixture(snapshot(1, [local, remote]));
  const edited = { ...local, note: "edited", noteRevision: 2 };
  db.write = async ({ change }) => {
    if (change.kind === "refreshLinks") return db.saved;
    if (change.kind === "edit") return db.save([edited, remote]);
    if (change.kind === "remove") return db.save([remote]);
    assert.deepEqual(change, { kind: "undoRemove", entry: edited, previousPartner: { id: remote.id, key: remote.key } });
    return db.save([edited, remote]);
  };
  await state.open();
  state.history(history, true);
  await tick();
  state.history(history, false);
  assert.equal(await actions.remove(local.id), false);
  state.history({ ...history, problems: [{ part: "tracking", error: "failed" }] }, true);
  assert.equal(await actions.toggle(remote.key), false);
  assert.equal(calls.some(r => r.change.kind === "remove"), false);
  drafts.edit(local, "card");
  drafts.update(local.id, { text: "edited" });
  assert.ok(await actions.saveNote(local.id, local.noteRevision, "edited"));
  state.history(history, true);
  assert.ok(await actions.remove(local.id));
  ui.toast!.action!.run();
  await tick();
  assert.deepEqual(state.snapshot?.entries, [edited, remote]);
});

test("losing tracking while confirming a removal cannot approve a stale partner", async () => {
  const history = { head: { branch: "a", commit: refs[0].target }, refs, problems: [] };
  const { db, state, actions, drafts, calls } = fixture(snapshot(1, [local, remote]));
  await state.open();
  db.write = async () => db.saved;
  state.history(history, true);
  await tick();
  drafts.edit(local, "card");
  drafts.update(local.id, { text: "draft" });
  db.agree = async () => { state.history(history, false); return true; };
  assert.equal(await actions.remove(local.id), false);
  assert.equal(calls.some(r => r.change.kind === "remove"), false);
  assert.equal(drafts.get(local.id)?.text, "draft");
});

test("typing during removal or Clear survives as a removed draft and follows Undo", async () => {
  for (const mode of ["clean", "dirty", "clear"]) {
    const { state, actions, db, drafts, ui, questions } = fixture();
    await state.open();
    drafts.edit(entry, "card");
    if (mode !== "clean") drafts.update(entry.id, { text: "approved for discard" });
    const pending = Promise.withResolvers<FavoriteSnapshot>();
    db.write = () => pending.promise;
    const removed = mode === "clear" ? actions.clearFavorites() : actions.remove(entry.id);
    await tick();
    drafts.update(entry.id, { text: "newer", start: 2, end: 5, direction: "backward" });
    pending.resolve(db.save([]));
    assert.ok(await removed);
    assert.equal(questions.length, mode === "clean" ? 0 : 1);
    assert.equal(state.count, 0);
    assert.deepEqual(drafts.removed, [entry]);
    assert.equal(drafts.get(entry.id)?.text, "newer");
    if (mode === "clear") {
      db.save([entry]);
      await state.reload();
    } else {
      db.write = async () => db.save([entry]);
      ui.toast!.action!.run();
      await tick();
    }
    assert.equal(drafts.get(entry.id)?.text, "newer");
    assert.equal(drafts.get(entry.id)?.direction, "backward");
    assert.equal(drafts.removed.length, 0);
    assert.equal(state.entry(entry.id)?.note, entry.note);
  }
});

test("Add note from a card opens only the confirmed ID, even after selection changes", async () => {
  const { state, actions, db, toasts } = fixture(snapshot(1, []));
  await state.open();
  db.write = async () => db.save([entry]);
  const opened: string[] = [];
  await actions.toggle(entry.key, { key: entry.key, label: entry.label }, id => opened.push(id));
  assert.deepEqual(opened, []);
  toasts[0].action!.run();
  assert.deepEqual(opened, ["a"]);
  assert.equal(state.drafts.get("a")?.mode, "card");
});

test("restoring an externally deleted card sends the original storage entry without presentation fields", async () => {
  const { state, actions, drafts, db, calls } = fixture();
  await state.open();
  state.editNote(entry.id, "card");
  drafts.update(entry.id, { text: "keep me", start: 2, end: 4 });
  db.save([]);
  await state.reload();
  db.write = async () => db.save([{ ...entry, note: "keep me", noteRevision: 2 }]);
  assert.ok(await actions.restoreDraft(entry.id));
  assert.deepEqual(calls[0].change, { kind: "restoreDraft", entry, note: "keep me" });
  assert.equal(drafts.get(entry.id), undefined);
});

test("Show on a concurrent add asks before discarding the exact draft and never writes to the winner", async () => {
  const { state, actions, db, calls, drafts, questions } = fixture();
  await state.open();
  const form = state.form = { target: { key: entry.key, label: "A" }, version: state.gitVersion };
  drafts.addText = "keep this";
  db.agree = async () => false;
  assert.equal(await actions.showExisting(form, entry.id), false);
  assert.equal(drafts.addText, "keep this");
  assert.equal(questions.length, 1);
  db.agree = async () => { drafts.addText = "newer"; return true; };
  assert.equal(await actions.showExisting(form, entry.id), false);
  assert.equal(drafts.addText, "newer");
  db.agree = async () => true;
  assert.equal(await actions.showExisting(form, entry.id), true);
  assert.equal(state.drafts.addText, "");
  assert.equal(state.form, null);
  assert.equal(state.entry(entry.id)?.note, "mine");
  assert.deepEqual(calls, []);
});

test("only explicit Add reveals the acknowledged ID, and a picker collision preserves both texts until Show", async () => {
  const { state, actions, db, drafts } = fixture(snapshot(1, []));
  await state.open();
  const shown: string[] = [];
  const target = { key: entry.key, label: entry.label };
  db.write = async () => db.save([entry]);
  assert.ok(await actions.addWithNote(entry.key, entry.note, target, id => shown.push(id)));
  assert.deepEqual(shown, [entry.id]);
  const form = state.form = { version: state.gitVersion };
  drafts.addText = "unsaved";
  db.agree = async () => false;
  assert.equal(await actions.showExisting(form, entry.id, entry.key), false);
  assert.equal(drafts.addText, "unsaved");
  db.agree = async () => true;
  assert.ok(await actions.showExisting(form, entry.id, entry.key));
  assert.equal(state.entry(entry.id)?.note, "mine");
  assert.equal(state.form, null);
});

test("an open clean sheet resumes its editor only when Undo returns the original ID", async () => {
  const { state, db, drafts } = fixture();
  await state.open();
  state.editNote(entry.id, "form");
  db.save([{ ...entry, id: "other" }]);
  await state.reload();
  assert.equal(drafts.count, 0);
  assert.equal(drafts.get("other"), undefined);
  db.save([{ ...entry, note: "returned" }]);
  await state.reload();
  assert.equal(state.form?.id, entry.id);
  assert.equal(drafts.get(entry.id)?.mode, "form");
  assert.equal(drafts.get(entry.id)?.text, "returned");
  assert.equal(drafts.count, 0);
});

test("a reused note revision cannot silently replace a restored draft in either editor", async () => {
  for (const mode of ["card", "form"] as const) {
    const { state, db, drafts, actions, calls, questions } = fixture();
    await state.open();
    state.editNote(entry.id, mode);
    drafts.update(entry.id, { text: "mine B" });
    db.save([]);
    await state.reload();
    db.save([{ ...entry, note: "restored A" }]);
    await state.reload();
    assert.ok(drafts.conflict(entry.id));
    db.agree = async () => false;
    assert.equal(await actions.saveNote(entry.id, entry.noteRevision, "mine B"), false);
    assert.equal(questions[0]?.button, "Overwrite");
    assert.equal(calls.length, 0);
    db.agree = async () => true;
    db.write = async () => {
      drafts.update(entry.id, { text: "newer B" });
      return db.save([{ ...entry, note: "mine B", noteRevision: 4 }]);
    };
    assert.ok(await actions.saveNote(entry.id, entry.noteRevision, "mine B"));
    assert.equal(drafts.get(entry.id)?.text, "newer B");
    assert.equal(drafts.get(entry.id)?.base, "mine B");
    assert.equal(drafts.conflict(entry.id), null);
  }
});

test("an inherited editor guards tracking changes but follows a confirmed relink of the same ID", async () => {
  const { state, actions, db, drafts, calls } = fixture(snapshot(1, [remote]));
  const via = "refs/heads/a";
  const moved = { ...remote, key: { kind: "branch", ref: "refs/heads/other" } as const, label: "other" };
  db.write = async ({ change }) => {
    if (change.kind === "refreshLinks") return db.saved;
    if (change.kind !== "edit" || change.viaRef) throw "favorites_conflict";
    return db.save([{ ...moved, note: change.note, noteRevision: 3 }]);
  };
  await state.open();
  state.history({ head: { branch: "a", commit: refs[0].target }, refs, problems: [] }, true);
  await tick();
  state.editNote(remote.id, "form", via);
  const form = state.form;
  drafts.update(remote.id, { text: "mine B", start: 1, end: 3 });
  state.history({ head: { branch: "a", commit: refs[0].target }, refs: [refs[1]], problems: [] }, true);
  await tick();
  assert.equal(await actions.saveNote(remote.id, remote.noteRevision, "mine B"), false);
  assert.deepEqual(calls.at(-1)?.change, { kind: "edit", id: remote.id, expectedNoteRevision: 1, note: "mine B", viaRef: via });
  db.save([moved]);
  await state.reload();
  assert.equal(state.form, form);
  assert.equal(drafts.get(remote.id)?.end, 3);
  assert.ok(await actions.saveNote(remote.id, remote.noteRevision, "mine B"));
  assert.equal(state.entry(remote.id)?.note, "mine B");
});
