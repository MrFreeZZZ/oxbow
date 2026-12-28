import assert from "node:assert/strict";
import { bareGit, favoritesRepo, git, read, write } from "./fixtures.mjs";

// Also run these steps in the macOS test build through Tauri MCP.
export async function exerciseFavorites(page, step, fixture, note) {
  const { dir, linked, clone, tip, ancestor, file } = fixture;
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const find = (selector, text) => page.until(() => page.all(selector, text)[0], text ?? selector);
  const click = async (selector, text) => {
    const button = await find(selector, text);
    check(!button.disabled, "Disabled: " + (text ?? selector));
    button.click();
    await page.paint();
  };
  const screen = label => click("button.item", label);
  const menu = async (target, label) => {
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await click("[role=menuitem]", label);
  };
  const filter = 'input[aria-label="Filter files"]';
  const pathRow = '[data-file-focus][data-tooltip="' + file + '"]';
  const input = async (selector, value) => {
    const field = await find(selector);
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await page.paint();
    return field;
  };
  const editor = 'textarea[aria-label="Personal note"]';
  const save = async text => {
    await input(editor, text);
    await click("form button", "Save");
    await page.until(() => !page.all(editor).length, "the note editor to close");
  };
  const detail = text => find(".favorites .detail", text);
  const rows = "[aria-label=Commits] [role=treeitem]";
  const initialHistory = async () => {
    await find(rows, "Favorite changes");
    check(!page.all(rows, "Deep ancestor").length, "Ancestor already visible on first open");
  };
  const star = '.favorite-star.graph[aria-label$=" · Favorite changes"]';
  const active = () => page.all('[data-tab-id][aria-current=true]')[0];
  const tauri = window.__TAURI_INTERNALS__;
  const invoke = (command, args) => tauri.invoke(command, { ...args, repoSession: Number(active().dataset.tabId) });
  const snapshot = () => invoke("favorites");
  const switchTo = async path => {
    const tab = page.all("[data-tab-id]").find(t => t.dataset.tabPath === path);
    if (tab) tab.click();
    else {
      await page.click("Open recent repository");
      (await page.until(() => page.all('[aria-label="Open a recent repository"] [role=option]')
        .find(item => item.querySelector(".detail")?.textContent === path), path)).click();
    }
    await page.until(() => active()?.dataset.tabPath === path, "active tab " + path);
    await page.paint();
  };
  switch (step) {
    case "retry": {
      await tauri.invoke("plugin:window|set_size", {
        label: "main", value: { Logical: { width: 1360, height: 820 } },
      });
      await initialHistory();
      await screen("Favorites");
      const first = await find(".favorites .empty button", "Try Again");
      first.click();
      await page.until(() => !first.isConnected && page.button("Try Again"), "second failed read");
      break;
    }
    case "empty":
      await page.click("Try Again");
      await find(".favorites .empty", "No favorites yet");
      check(!page.all(".favorites .detail").length, "Empty state has a card");
      await page.click("Add to Favorites…");
      await input('input[aria-label="Search repository"]', tip);
      await click(".choice", "Favorite changes");
      await input(editor, "discard me");
      await click("form button", "Cancel");
      await find(".favorites .empty", "No favorites yet");
      check(!(await snapshot()).entries.length, "Cancel created a favorite");
      await screen("History");
      break;
    case "star": {
      if (active()?.dataset.tabPath !== dir) await switchTo(dir);
      const { revision, repositoryKey } = await snapshot();
      const invalid = ["worktree", "0".repeat(tip.length), ancestor.slice(0, -1), ancestor.slice(0, 7)];
      if (tip.length === 64) invalid.push(ancestor.slice(0, 40));
      for (const oid of invalid) {
        const target = { key: { kind: "commit", oid }, label: "Invalid target" };
        const request = { repositoryKey, expectedRevision: revision, change: { kind: "add", target, note } };
        await invoke("change_favorite", { request }).then(
          () => { throw new Error("Stored an invalid OID " + oid); },
          error => check(String(error) === "Invalid Favorites data.", "Unexpected OID validation error"),
        );
      }
      check((await snapshot()).revision === revision, "Invalid OID changed the revision");
      const working = await find(rows, "Uncommitted changes");
      check(!working.querySelector(".favorite-star"), "Uncommitted changes has a star");
      await click(star + '[aria-pressed=false]');
      await page.click("Add note…");
      await input(editor, "discard this text");
      await click("form button", "Cancel");
      await find(star + '[aria-pressed=true]');
      const [entry] = (await snapshot()).entries;
      check(entry.key.oid === tip && entry.note === "", "Cancel after quick add");
      await click(star);
      await find(star + '[aria-pressed=false]');
      await find("button", "Undo");
      const events = [];
      const event = "favorites-changed";
      const handler = tauri.transformCallback(message => events.push(message.payload));
      const eventId = await tauri.invoke("plugin:event|listen", { event, target: { kind: "Any" }, handler });
      try {
        await click(star);
        await page.click("Add note…");
        await save(note);
        await page.until(() => events.length >= 2, "add and edit broadcasts");
        const saved = await snapshot();
        check(events.every(payload => Array.isArray(payload) && payload.length === 2 &&
          payload[0] === repositoryKey && Number.isSafeInteger(payload[1])) &&
          events.some(([, version]) => version === saved.revision), "Unexpected broadcast");
        check(!JSON.stringify(await invoke("operation_log")).includes(note.split("\n")[0]), "Note in Operation Log");
      } finally {
        await tauri.invoke("plugin:event|unlisten", { event, eventId });
        tauri.unregisterCallback(handler);
      }
      await screen("Favorites");
      await detail(note.replace("\n", " "));
      await page.until(() => page.all(".detail").some(el => /all changes/i.test(page.words(el))), "All Changes");
      await find('.detail code[data-tooltip="' + tip + '"]');
      return snapshot();
    }
    case "notes": {
      await find(star + '[aria-pressed=true]');
      const original = await snapshot();
      const edit = async (previous, next, cancel = false) => {
        await menu(await find(rows, "Favorite changes"), previous ? "Edit Personal Note…" : "Add Personal Note…");
        check((await find(editor)).value === previous, "Wrong initial note");
        if (cancel) {
          await input(editor, next);
          await click("form button", "Cancel");
          await page.until(() => !page.all(editor).length);
        } else await save(next);
        return snapshot();
      };
      return [
        original, await edit(note, "discard", true), await edit(note, ""),
        await edit("", "discard", true), await edit("", "from menu"), await edit("from menu", note),
      ];
    }
    case "undoEditor": {
      const change = ({ repositoryKey, revision }, change) =>
        invoke("change_favorite", { request: { repositoryKey, expectedRevision: revision, change } });
      for (const escape of [true, false]) {
        const saved = await snapshot();
        const [entry] = saved.entries;
        await menu(await find(rows, "Favorite changes"), "Edit Personal Note…");
        await find(editor);
        const removed = await change(saved, { kind: "remove", id: entry.id });
        await find("[role=dialog]", "removed in another tab");
        await change(removed, { kind: "undoRemove", entry, previousPartner: null });
        const field = await find(editor);
        await page.until(() => document.activeElement === field, "restored editor focus");
        check(field.value === entry.note, "Undo opened the wrong note");
        if (escape) field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        else await click("form button", "Cancel");
        await page.until(() => !page.all("[role=dialog]").length, "exit restored editor");
      }
      break;
    }
    case "graphFile": {
      await initialHistory();
      const inline = '.inline-files[aria-label="Files in Favorite changes"] ';
      const fileMenu = async label => {
        const row = await find(rows, "Favorite changes");
        if (row.getAttribute("aria-expanded") !== "true") row.click();
        await input(inline + filter, "résumé");
        await menu(await find(inline + pathRow), label);
      };
      await fileMenu("Add to Favorites");
      await find("button", "Add note…");
      const added = await snapshot();
      await screen("Favorites");
      await page.click("Add to Favorites…");
      await click('[aria-label="Object type"] button', "Files");
      await input("[role=dialog] " + filter, "résumé");
      await find("[role=dialog] [role=status]", "No matches");
      check(!page.all("[role=dialog] " + pathRow).length, "Saved file still selectable");
      await click("[role=dialog] button", "Cancel");
      await screen("History");
      await fileMenu("Remove from Favorites");
      await find("button", "Undo");
      await screen("Favorites");
      return added;
    }
    case "recent": {
      await screen("Favorites");
      await click(".object-row", "source branch");
      const pager = '[aria-label="Recent commits list size"] button';
      const list = await find(".detail .scroll");
      const count = () => page.all(".detail .related").length;
      await find(pager, "Show more");
      check(count() === 10, "Expected the first ten commits");
      await click(pager, "Show more");
      await find(pager, "Show less");
      await click(pager, "Show all");
      await page.sleep(600);
      const height = list.scrollHeight;
      check(count() <= 64 && height < 8000, "Show all drained the branch without scrolling");
      list.scrollTop = height;
      await page.until(() => list.scrollHeight > height + 500, "next page on scroll");
      check(count() <= 64 && !page.all(".detail .related", "Favorite changes").length, "Offscreen commits still mounted");
      await click(pager, "Show less");
      await page.until(() => count() === 10, "collapsed commits");
      break;
    }
    case "branches":
      await switchTo(dir);
      await detail("Favorite changes");
      await page.click("Add to Favorites…");
      await click('[aria-label="Object type"] button', "Branches");
      await find(".choice", "Tracks origin/team/review");
      await find(".choice", "Tracked by topic");
      await click('.choice[data-tooltip="topic"]');
      await input(editor, "source branch");
      await click("form button", "Add to Favorites");
      await detail("Favorite saved on");
      await detail("origin/team/review");
      await page.click("Add to Favorites…");
      await click('[aria-label="Object type"] button', "Branches");
      await find('.choice[data-tooltip="origin/topic"]');
      check(!page.all('.choice[data-tooltip="topic"],.choice[data-tooltip="origin/team/review"]').length, "Pair still offered");
      await click('[aria-label="Object type"] button', "Files");
      await input("[role=dialog] " + filter, "résumé");
      for (const mode of ["Tree", "List"]) {
        await click('[role=dialog] button[aria-label="File list view"]');
        await click("[role=menuitemradio]", "View as " + mode);
        const view = mode === "Tree" ? ".file-tree" : ".files:not(.tree)";
        await find("[role=dialog] " + view + " " + pathRow);
        check((await find("[role=dialog] " + filter)).value === "résumé", "File filter reset");
      }
      await click("[role=dialog] " + pathRow);
      await input(editor, "path note");
      await click("form button", "Add to Favorites");
      await detail("path note");
      check((await snapshot()).entries.some(e => e.key.path === file), "Path changed");
      return snapshot();
    case "shared": {
      await click(".object-row", "Favorite changes");
      await click(".detail button", "Edit");
      await input(editor, "local draft");
      await switchTo(linked);
      const linkedStar = '.favorite-star.graph[aria-label$=" · Revision 2009"]';
      await click(linkedStar + '[aria-pressed=false]');
      await find("button", "Add note…");
      await find(linkedStar + '[aria-pressed=true]');
      check((await snapshot()).entries.some(e => e.label === "Revision 2009"), "Linked star not saved");
      await click(linkedStar);
      await find("button", "Undo");
      await find(linkedStar + '[aria-pressed=false]');
      await screen("Favorites");
      await find(".favorites .list", "Not on current branch");
      await page.click("Add to Favorites…");
      await click('[aria-label="Object type"] button', "Files");
      await find('[role=dialog] [data-file-focus][data-tooltip="old.txt"]');
      check(page.all("[role=dialog] [data-file-focus]").length === 1, "Expected only old.txt on review");
      await click("[role=dialog] button", "Cancel");
      await click(".object-row", "Favorite changes");
      await detail(note.replace("\n", " "));
      await click(".detail button", "Edit");
      await save("other worktree");
      await switchTo(dir);
      await detail("This note was updated in another tab.");
      await page.click("Show Latest");
      await detail("other worktree");
      await page.click("Keep My Draft");
      check((await find(editor)).value === "local draft", "Draft lost");
      await click("form button", "Save");
      await page.answer("Cancel");
      check((await find(editor)).value === "local draft", "Cancel lost draft");
      await click("form button", "Save");
      await page.answer("Overwrite");
      await page.until(() => !page.all(editor).length);
      await switchTo(linked);
      await detail("local draft");
      await switchTo(clone);
      await screen("Favorites");
      await find(".favorites .empty", "No favorites yet");
      await switchTo(dir);
      await detail("local draft");
      return snapshot();
    }
    case "relink":
      await click(".object-row", "Deleted branch");
      for (let i = 0; i < 2; i++) {
        await detail("Previously linked to");
        await click(".detail button", "Relink to origin/team/review");
        await page.until(() => page.button("Undo") && !page.all(".detail", "Deleted branch").length, "relink");
        check((await snapshot()).entries.find(e => e.note === "source branch")?.key.ref === "refs/remotes/origin/team/review", "Wrong relink target");
        await page.click("Undo");
        await detail("Deleted branch");
      }
      return snapshot();
    case "deep":
      await page.click("Add to Favorites…");
      await input('input[aria-label="Search repository"]', ancestor.slice(0, 40));
      await click(".choice", "Deep ancestor");
      await click("form button", "Add to Favorites");
      await detail("Deep ancestor");
      await page.until(() => page.button("Show in History")?.disabled === false, "reachable ancestor");
      await click(".detail button", "Show in History");
      await find(rows + "[aria-selected=true]", "Deep ancestor");
      return snapshot();
    case "forget": {
      const recent = () => tauri.invoke("recent_repos");
      check((await recent()).some(repo => repo.path === dir), "Fixture not in Recents");
      await tauri.invoke("forget_repo", { path: dir, to: null });
      check(!(await recent()).some(repo => repo.path === dir), "Still in Recents");
      return snapshot();
    }
    case "reopen":
      await screen("Favorites");
      await click(".object-row", "Favorite changes");
      await detail("local draft");
      await click(".detail button", "Edit");
      await input(editor, "separate draft");
      await click(".detail .favorite-star");
      await page.answer("Cancel");
      check((await find(editor)).value === "separate draft", "Cancel lost the draft");
      await click(".detail .favorite-star");
      await page.answer("Remove from Favorites");
      await page.click("Undo");
      await click(".object-row", "Favorite changes");
      check((await find(editor)).value === "separate draft", "Undo lost the draft");
      await click("form button", "Cancel");
      await detail("local draft");
      return snapshot();
    case "clear":
      await input('input[aria-label="Search favorites"]', "source branch");
      await page.click("Favorites menu");
      await page.click("Clear Favorites…");
      await find("[role=alertdialog]", "4 favorites and 3 saved notes");
      await page.answer("Cancel");
      check((await snapshot()).entries.length === 4, "Cancel cleared filtered entries");
      await page.click("Favorites menu");
      await page.click("Clear Favorites…");
      await page.answer("Clear Favorites");
      await find(".favorites .empty", "No favorites yet");
      return snapshot();
    default: throw new Error("Unknown Favorites step " + step);
  }
}

export default {
  name: "Favorites share notes across worktrees and isolate clones and Git formats",
  async run(ctx) {
    const fixtures = ["sha1", "sha256"].flatMap(hash => ["files", "reftable"].map(refs =>
      favoritesRepo(ctx.dir, hash, refs)));
    const [main, ...others] = fixtures;
    const { dir, linked, clone } = main;
    const recent = [linked, clone, ...others.map(f => f.dir)];
    write(ctx.config, "recent-repositories.json", JSON.stringify(recent.map(path => ({ path, opened: 1 }))));
    write(ctx.config, "favorites.json", "{");
    write(ctx.config, "settings.json", JSON.stringify({ "oxbow.confirm.enabled": false, "oxbow.fetch.auto": false }));
    const note = "private-" + main.tip + "\nSecond line";
    const state = () => fixtures.map(f => ({
      remoteRefs: bareGit(f.remote, "show-ref"),
      checkouts: [f.dir, f.linked, f.clone].map(path => ({
        path, head: git(path, "rev-parse", "HEAD"), branch: git(path, "symbolic-ref", "HEAD"),
        refs: git(path, "show-ref"), index: git(path, "ls-files", "-s"), status: git(path, "status", "--porcelain"),
      })),
      file: read(f.dir, f.file), scratch: read(f.dir, "scratch.txt"),
    }));
    const before = state();
    let app = await ctx.start(dir);
    const check = (step, f = main) => app.js(exerciseFavorites, step, f, note);
    await check("retry");
    assert.equal(read(ctx.config, "favorites.json"), "{");
    write(ctx.config, "favorites.json", JSON.stringify({ version: 1, repositories: {} }));
    await check("empty");
    const first = await check("star");
    assert.equal(first.entries.length, 1);
    assert.deepEqual(first.entries[0].key, { kind: "commit", oid: main.tip });
    assert.equal(first.entries[0].note, note);
    app = await ctx.start(dir);
    const [restarted, cancelled, cleared, unchanged, added, edited] = await check("notes");
    assert.deepEqual(restarted, first);
    assert.deepEqual(cancelled, first);
    assert.deepEqual(unchanged, cleared);
    let revision = first.entries[0].noteRevision;
    for (const [result, text] of [[cleared, ""], [added, "from menu"], [edited, note]]) {
      const noteRevision = result.entries[0].noteRevision;
      assert.ok(noteRevision > revision);
      assert.deepEqual(result.entries, [{ ...first.entries[0], note: text, noteRevision }]);
      revision = noteRevision;
    }
    await check("undoEditor");
    app = await ctx.start(dir);
    const graph = await check("graphFile");
    assert.equal(graph.entries.length, 2);
    assert.deepEqual(graph.entries[0], edited.entries[0]);
    assert.deepEqual(graph.entries[1].key, { kind: "file", path: main.file });
    for (const f of others) {
      const result = await check("star", f);
      assert.equal(result.entries.length, 1);
      assert.equal(result.entries[0].key.oid, f.tip);
      assert.notEqual(result.repositoryKey, first.repositoryKey);
    }
    const saved = await check("branches");
    assert.equal(saved.entries.length, 3);
    assert.deepEqual(saved.entries[2].key, graph.entries[1].key);
    assert.equal(saved.entries[1].key.ref, "refs/heads/topic");
    assert.equal(saved.entries[1].lastLinkedRef, "refs/remotes/origin/team/review");
    await check("recent");
    const updated = await check("shared");
    assert.equal(updated.entries[0].id, first.entries[0].id);
    assert.equal(updated.entries[0].note, "local draft");
    assert.deepEqual(state(), before);
    git(dir, "branch", "-D", "topic");
    assert.deepEqual((await check("relink")).entries, updated.entries);
    const deep = await check("deep");
    assert.equal(deep.entries[3].key.oid, main.ancestor);
    assert.deepEqual((await check("forget")).entries, deep.entries);
    // Close all linked tabs before removing the disposable worktree.
    await ctx.start(clone);
    git(dir, "remote", "set-url", "origin", clone);
    git(dir, "worktree", "remove", linked);
    app = await ctx.start(dir);
    assert.deepEqual((await check("reopen")).entries, deep.entries);
    assert.deepEqual((await check("clear")).entries, []);
    const { repositories } = JSON.parse(read(ctx.config, "favorites.json"));
    assert.deepEqual(repositories[first.repositoryKey].entries, []);
    assert.equal(Object.values(repositories).filter(repo => repo.entries.length === 1).length, others.length);
  },
};
