// Exercise the full-screen log with the same Git actions that create snapshots in the app.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { git, read, rebaseInConflict, repo, write } from "./fixtures.mjs";

function fixture(dir) {
  repo(dir, 2);
  git(dir, "config", "user.name", "Fixture");
  git(dir, "config", "user.email", "fixture@example.com");
  return dir;
}

function state(dir) {
  const files = git(dir, "ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  return {
    head: git(dir, "rev-parse", "HEAD"),
    branch: git(dir, "symbolic-ref", "HEAD"),
    refs: git(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes", "refs/tags"),
    index: git(dir, "ls-files", "--stage"),
    status: git(dir, "status", "--porcelain=v2", "-z", "--untracked-files=all"),
    stashes: git(dir, "stash", "list", "--format=%H %gs"),
    files: Object.fromEntries(files.map(file => {
      const full = path.join(dir, file);
      return [file, fs.existsSync(full) ? { bytes: fs.readFileSync(full), mode: fs.statSync(full).mode } : null];
    })),
  };
}

// Only for setting up the history. All recovery actions go through the UI and its confirmations.
function record(app, dir, action) {
  return app.js(async (page, path, action) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const tab = await invoke("find_repo_tab", { path });
    if (tab?.session == null) throw new Error("Missing fixture tab " + path);
    try {
      await invoke("perform_action", { repoSession: tab.session, action, withoutUndo: false });
    } catch (error) {
      throw new Error(action.kind + ": " + JSON.stringify(error));
    }
  }, dir, action);
}

async function openLog(page) {
  (await page.until(() => page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0], "Operation Log")).click();
  await page.until(() => page.all('[aria-label="Operations"] .toggle').length, "recorded steps");
}

async function selectTab(page, path) {
  (await page.until(() => page.all(".tab-button").find(button => button.dataset.tabPath === path), path)).click();
  await page.until(() => page.all(".tab-button[aria-current=true]").some(button => button.dataset.tabPath === path), "active " + path);
}

async function acrossTabs(ctx) {
  const first = fixture(path.join(ctx.dir, "orders"));
  const other = fixture(path.join(ctx.dir, "notes"));
  git(first, "tag", "stable");
  git(first, "switch", "-c", "topic", "main~1");
  write(first, "run.sh", "#!/bin/sh\necho original\n");
  git(first, "add", "run.sh");
  git(first, "commit", "-qm", "Start orders");
  write(first, "note.txt", "keep this stash\n");
  git(first, "stash", "push", "-u", "-m", "Unrelated draft");
  let app = await ctx.start(first);
  const initial = state(first);
  await record(app, first, { kind: "merge", branch: "refs/heads/main", method: "rebase", message: null });
  const rebased = state(first);
  assert.notEqual(rebased.head, initial.head);
  assert.equal(git(first, "rev-parse", "HEAD^"), git(first, "rev-parse", "main"));
  assert.equal(rebased.status, "");

  write(first, "run.sh", "#!/bin/sh\necho staged\n");
  fs.chmodSync(path.join(first, "run.sh"), 0o755);
  write(first, "src/f1.txt", "order details\n");
  const unstaged = state(first);
  await record(app, first, { kind: "stage", paths: ["run.sh", "src/f1.txt"] });
  const staged = state(first);
  assert.equal(staged.head, unstaged.head);
  assert.deepEqual(staged.files, unstaged.files);
  assert.notEqual(staged.index, unstaged.index);
  assert.equal(git(first, "show", ":run.sh"), "#!/bin/sh\necho staged");
  await record(app, first, { kind: "commit", message: "Add order details", amend: false });
  const committed = state(first);
  assert.notEqual(committed.head, staged.head);
  assert.equal(committed.index, staged.index);
  assert.equal(committed.status, "");
  await record(app, first, { kind: "reset", mode: "hard", commit: rebased.head });
  assert.deepEqual(state(first), rebased);
  const log = () => read(first, ".git/oxbow/oplog.jsonl");
  const originalLog = log();
  assert.deepEqual(originalLog.trim().split("\n").map(line => JSON.parse(line).kind), ["rebase", "stage", "commit", "reset"]);

  await app.js(openLog);
  await app.js(async (page, before, after, other) => {
    const rows = () => page.all('[aria-label="Operations"] .toggle');
    await page.until(() => rows().length === 4, "four operations");
    await page.click("Action: All actions");
    await page.click("Rebase");
    await page.click("Branch: All branches");
    (await page.until(() => page.all('[role=menu] button', "topic")[0], "topic")).click();
    await page.click("Date: Any date");
    await page.click("Last 7 days");
    const search = page.all('input[aria-label="Search operations"]')[0];
    search.value = "onto";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    (await page.until(() => rows().length === 1 && page.all('[aria-label="Operations"] .toggle', "Rebase")[0], "filtered Rebase")).click();
    await page.until(() => page.all(".detail-panel", "3 later steps").length && page.button("Compare Series"), "three hidden steps");
    const heads = page.all('[aria-label="HEAD before and after"] .sha').map(button => button.dataset.tooltip);
    if (heads.join() !== ["Copy " + before, "Copy " + after].join()) throw new Error("Wrong rebase transition " + heads);
    if (page.all('[aria-label="Operations"] .undo').length) throw new Error("Filtered Rebase promoted to Undo");
    await page.click("Restore to Here…");
    await page.until(() => page.all('[role=alertdialog]', "3 steps")[0], "Restore includes hidden steps");
    await page.answer("Cancel");
    await page.click("More Actions");
    await page.click("Clear Log…");
    await page.until(() => page.all('[role=alertdialog]', "all 4 steps")[0], "Clear includes hidden steps");
    await page.answer("Cancel");
    await window.__TAURI_INTERNALS__.invoke("plugin:event|emit_to", {
      target: { kind: "AnyLabel", label: "main" }, event: "menu-open", payload: other,
    });
    await page.until(() => page.all(".tab-button[aria-current=true]").some(button => button.dataset.tabPath === other), "second repository");
  }, initial.head, rebased.head, other);
  assert.equal(log(), originalLog);
  assert.deepEqual(state(first), rebased);

  // Same title and HEAD on every row. The middle snapshot is neither the oldest nor the latest.
  const versions = [];
  for (const text of ["first", "middle", "last"]) {
    write(other, "src/f1.txt", text + "\n");
    await record(app, other, { kind: "stage", paths: ["src/f1.txt"] });
    assert.equal(git(other, "show", ":src/f1.txt"), text);
    versions.push(state(other));
  }
  assert.equal(new Set(versions.map(v => v.head)).size, 1);
  assert.equal(new Set(versions.map(v => v.index)).size, 3);
  await app.js(openLog);
  await app.js(async page => {
    const search = page.all('input[aria-label="Search operations"]')[0];
    if (search.value || !page.button("All actions")) throw new Error("Inherited filters from another tab");
    search.value = "f1.txt";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const rows = () => page.all('[aria-label="Operations"] .toggle', "Stage src/f1.txt");
    await page.until(() => rows().length === 3, "three Stage rows");
    rows()[1].click();
    await page.click("Browse Saved Files");
    (await page.until(() => page.all('[data-file-list="saved"] [aria-label="File list view"]')[0])).click();
    await page.click("View as Tree");
    const pick = async path => (await page.until(() => page.all('[aria-label="Saved files"] [data-path="' + path + '"]')[0], path)).click();
    await pick("src");
    await pick("src/f1.txt");
    await page.until(() => page.all(".detail-panel .cm-content", "middle").length, "middle file contents");
  });
  await app.js(selectTab, first);
  await app.js(async page => {
    await page.until(() => page.all(".detail-panel", "3 later steps").length &&
      page.all('input[aria-label="Search operations"]')[0]?.value === "onto" &&
      page.button("Action: Rebase") && page.button("Branch: topic") && page.button("Date: Last 7 days"), "first tab filters and target");
  });
  await app.js(selectTab, other);
  await app.js(async page => {
    await page.until(() => page.all('input[aria-label="Search operations"]')[0]?.value === "f1.txt" &&
      page.all('[aria-label="Operations"] .toggle')[1]?.ariaExpanded === "true", "second tab filters and target");
    await page.click("Overview");
    await page.click("Restore to Here…");
    await page.answer("Restore");
    await page.until(() => page.all('[aria-label="Operations"] .toggle', "Restore to after")[0], "middle Stage restored");
  });
  assert.deepEqual(state(other), versions[1]);
  assert.deepEqual(state(first), rebased);
  assert.equal(log(), originalLog);

  await app.js(selectTab, first);
  await app.js(async page => {
    await page.click("Clear Filters");
    await page.until(() => page.all('[aria-label="Operations"] .toggle').length === 4, "all steps");
  });
  for (const action of ["Undo", "Redo", "Undo", "Redo"]) {
    await app.js(async (page, action) => {
      const count = () => page.all('[aria-label="Operations"] .toggle').length;
      const previous = count();
      (await page.until(() => page.all('[aria-label="Operations"] .undo', action).find(button => !button.disabled), action)).click();
      await page.answer(action);
      await page.until(() => count() === previous + 1, action + " recorded");
    }, action);
    assert.deepEqual(state(first), action === "Undo" ? committed : rebased);
  }
  await app.js(async page => {
    await page.click("Action: All actions");
    await page.click("Stage");
    (await page.until(() => page.button("Details for Stage 2 files"), "the Stage step")).click();
    await page.click("Restore to Here…");
    await page.until(() => page.all('[role=alertdialog]', "6 steps").length, "Restore after Stage counts all later steps");
    await page.answer("Restore");
    await page.click("Clear Filters");
    await page.until(() => page.all('[aria-label="Operations"] .toggle', "Restore to after")[0], "Stage restored");
  });
  assert.deepEqual(state(first), staged);
  assert.deepEqual(state(other), versions[1]);

  app = await ctx.start(first);
  await app.js(openLog);
  await app.js(async page => {
    await page.until(() => page.all('[aria-label="Operations"] .toggle')[0]?.ariaLabel.includes("Restore to after “Stage 2 files”"),
      "the restored point after restart");
  });
  assert.deepEqual(state(first), staged);
  assert.deepEqual(state(other), versions[1]);
}

async function checkExport(app, to, bytes) {
  await app.js(async (page, file) => page.saveAs("Save As…", file), to);
  const end = Date.now() + 10_000;
  while (!fs.existsSync(to) || fs.statSync(to).size < bytes.length) {
    if (Date.now() > end) throw new Error("Missing or incomplete export " + to);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(fs.readFileSync(to).equals(bytes), "Exported bytes differ: " + to);
}

async function recovery(ctx) {
  const dir = fixture(path.join(ctx.dir, "recovery"));
  const head = git(dir, "rev-parse", "HEAD");
  const parent = git(dir, "rev-parse", "HEAD^");
  write(dir, "src/f1.txt", "deleted draft\n");
  write(dir, "scratch.txt", "untracked contents\n");
  git(dir, "stash", "push", "-u", "-m", "Deleted draft");
  const stashes = git(dir, "stash", "list", "--format=%H %gs");
  git(dir, "stash", "drop");
  const orphan = git(dir, "commit-tree", "HEAD^{tree}", "-p", head, "-m", "Unreferenced work");
  write(dir, "lost.txt", "contents of lost commit\n");
  git(dir, "add", "lost.txt");
  git(dir, "commit", "-qm", "Lost invoice");
  const lost = git(dir, "rev-parse", "HEAD");
  git(dir, "reset", "--hard", head);
  // Give each log a full page of newer moves. main sorts before HEAD on timestamp ties.
  for (let i = 0; i < 40; i++) {
    git(dir, "update-ref", "-m", "reset: back", "refs/heads/main", parent);
    git(dir, "update-ref", "-m", "reset: forward", "refs/heads/main", head);
  }
  const total = git(dir, "log", "-g", "--format=%H", "HEAD", "refs/heads/main").split("\n").length;
  assert.ok(total > 160 && total < 240);
  const blobs = {
    text: Buffer.from("Recovered text — пример\r\n"),
    empty: Buffer.alloc(0),
    binary: Buffer.from([0, 1, 0, 255]),
    invalid: Buffer.from([255, 254, 64]),
    large: Buffer.alloc(8 * 1024 * 1024 + 1, 65),
  };
  const extras = Array.from({ length: 61 }, (_, i) => {
    const file = "blob-" + i;
    write(ctx.dir, file, i ? "Additional lost file " + i : "Late file\n");
    return path.join(ctx.dir, file);
  });
  const [late] = git(dir, "hash-object", "-w", ...extras).split("\n");
  const ids = {};
  for (const [name, bytes] of Object.entries(blobs)) {
    write(ctx.dir, name, bytes);
    ids[name] = git(dir, "hash-object", "-w", path.join(ctx.dir, name));
  }
  const before = state(dir);
  const app = await ctx.start(dir);
  await app.js(async (page, lost, total) => {
    (await page.until(() => page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0])).click();
    await page.click("Git Reflog");
    const count = text => page.all('section[aria-label="Operation Log"] footer [role=status]', text).length;
    const rows = () => page.all('[aria-label="Git Reflog"] .toggle');
    await page.until(() => count("1 of 1 lost commit") && rows().length === 1 && page.words(rows()[0]).includes("Lost invoice"), "lost only");
    await page.click("Lost only");
    await page.until(() => count("80 of " + total + " moves") && page.all(".lost-count", "1 lost commit").length, "full lost count before paging");
    // The table is virtualized. Check the actual backend order, including off-screen rows.
    const { entries, lostTotal } = await window.__TAURI_INTERNALS__.invoke("reflog_entries", {
      query: { allMoves: true, limit: total },
    });
    const positions = entries.flatMap((entry, index) => entry.id === lost ? [index] : []);
    if (lostTotal !== 1 || positions.length !== 2 || positions.some(index => index < 80))
      throw new Error("Expected one lost commit with both moves beyond page one, got " + lostTotal + " at " + positions);
    for (const shown of [160, total]) {
      await page.click("Load More");
      await page.until(() => count(shown + " of " + total + " moves"), "reflog through move " + shown);
    }
    const search = page.all('input[aria-label="Search reflog"]')[0];
    search.value = lost;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await page.until(() => count("2 of 2 moves") && rows().length === 2, "both moves to the same SHA");
    for (const source of ["HEAD", "main"]) {
      if (!rows().some(row => row.ariaLabel.includes(source + "@{"))) throw new Error("Missing " + source + " move");
    }
    await page.click("Date: Any date");
    await page.click("Yesterday");
    await page.until(() => count("0 of 0 moves") && page.all(".lost-count", "0 lost commits").length, "no moves yesterday");
    await page.click("Date: Yesterday");
    await page.click("Last 7 days");
    await page.until(() => count("2 of 2 moves"), "both moves in the selected range");
    await page.click("Open Deep Recovery");
    await page.until(() => page.button("Scan"), "manual scan");
    if (page.button("Stop") || page.button("Scan Again")) throw new Error("Automatic scan");
    page.button("Scan").click();
    (await page.until(() => page.button("Stop"), "running scan")).click();
    await page.until(() => page.all('[role=status]', "Scan stopped").length, "scan stopped");
    await page.click("Scan Again");
    await page.until(() => page.all('[role=status]', "Scan complete").length, "completed scan");
  }, lost, total);
  await app.js(async (page, orphan, empty, late) => {
    const screen = page.all('section[aria-label="Operation Log"]')[0];
    for (const category of ["Commits", "Stashes", "Files"]) {
      page.all('.categories [role=tab]', category)[0].click();
      await page.paint();
      if (/All sources|All actions/.test(screen.outerHTML) || screen.querySelector('[aria-label^="Source:"], [aria-label^="Action:"]'))
        throw new Error("Reflog filters in " + category);
      if (category === "Commits") {
        (await page.until(() => page.all('[aria-label="Commits"] .toggle', "Unreferenced work")[0], "orphan commit")).click();
        await page.until(() => page.all(".summary", orphan).length, "full orphan ID");
      }
    }
    const list = screen.querySelector('[data-file-list="deep"]');
    if (!list || list.querySelectorAll('input[aria-label="Filter files"]').length !== 1 || page.all(".log-search input").length)
      throw Error("Expected just one file filter");
    // The empty object sorts last by size, beyond the first page.
    if (!page.button("Show More")) throw Error("Missing second page of recovered files");
    const query = async text => {
      const field = list.querySelector("input");
      field.focus();
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await page.paint();
    };
    const selected = () => list.querySelector("[aria-current=true]");
    await query(empty);
    await page.click("Details for " + empty);
    await page.until(() => page.all(".file-panel", "Empty file").length, "last object preview");
    await query("missing");
    await page.until(() => !selected() && !page.all(".file-panel").length, "hidden preview");
    await query("");
    await page.until(() => {
      if (selected()?.dataset.tooltip !== empty || !page.all(".file-panel", "Empty file").length) return false;
      const row = selected().getBoundingClientRect(), box = list.querySelector(".list").getBoundingClientRect();
      return row.top >= box.top - 1 && row.bottom <= box.bottom + 1;
    }, "last object and preview after clearing the filter", 3000);
    selected().click();
    await query("missing");
    await query("");
    await page.until(() => selected()?.dataset.tooltip === empty && !page.all(".file-panel").length, "explicitly closed preview");
    list.querySelector('[aria-label="File list view"]').click();
    await page.click("View as Tree");
    await query(late);
    await page.click("Details for " + late);
    await page.until(() => page.all(".file-panel", "Late file").length, "second object preview");
    await page.click("Clear the filter");
    await page.until(() => selected()?.dataset.tooltip === late && page.all(".file-panel .cm-line", "Late file").some(line => {
      const box = line.closest(".reader").getBoundingClientRect(), text = line.getBoundingClientRect();
      return text.height > 0 && text.top >= box.top - 1 && text.bottom <= box.bottom + 1;
    }), "visible text under a long tree");
    list.querySelector('[aria-label="File list view"]').click();
    await page.click("View as List");
    page.all('.categories [role=tab]', "Stashes")[0].click();
    await page.paint();
    page.all('.categories [role=tab]', "Files")[0].click();
    await page.paint();
  }, orphan, ids.empty, late);
  await app.js(async (page, large) => {
    const list = document.querySelector('[data-file-list="deep"]');
    if (list.querySelector("[aria-current=true]") || page.all(".file-panel").length) throw Error("Stale selection on category change");
    const height = list.querySelector(".list").scrollHeight;
    await page.click("Show More");
    await page.until(() => !page.button("Show More") && list.querySelector(".list").scrollHeight > height, "second page of blobs");
    await page.click("Size: All sizes");
    await page.click("Over 8 MiB");
    await page.until(() => page.all('[data-file-list="deep"] [data-key]').length === 1 && page.button("Details for " + large), "only large blob");
    const input = list.querySelector("input");
    input.value = large.toUpperCase();
    input.dispatchEvent(new Event("input", { bubbles: true }));
    list.querySelector('[aria-label="File list view"]').click();
    await page.click("View as Tree");
    await page.until(() => list.querySelector(".folder-name")?.dataset.tooltip === large.slice(0, 2), "object prefix");
    const row = page.button("Details for " + large);
    if (!page.words(list).includes("Grouped by object ID prefix") || row.dataset.tooltip !== large || !page.words(row).includes("Unknown"))
      throw Error("Missing file metadata");
    const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    input.focus();
    key("ArrowDown");
    await page.until(() => document.activeElement === list.querySelector(".folder-name"), "prefix focus");
    key("ArrowRight");
    await page.until(() => document.activeElement === row, "blob focus");
    key(" ");
    await page.until(() => page.all(".file-panel", "too large").length, "preview from keyboard");
    key("ContextMenu");
    const menu = await page.until(() => page.all('[role=menu]', "Copy Object ID")[0], "blob menu");
    if (!page.words(menu).includes("Save As") || /Path|File History|Reveal/.test(page.words(menu))) throw Error("Unexpected object menu");
    key("Escape");
    await page.until(() => !menu.isConnected, "closed blob menu");
  }, ids.large);
  await app.js(async (page, large) => {
    const list = document.querySelector('[data-file-list="deep"]');
    const input = list.querySelector("input");
    const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    list.querySelector('[aria-label="File list view"]').click();
    await page.click("View as List");
    await page.until(() => !list.querySelector(".folder-name") && list.querySelector("[aria-current=true]")?.dataset.tooltip === large, "selected object in List");
    input.focus();
    key("Escape");
    await page.until(() => !input.value && page.button("Details for " + large), "clear object ID");
    await page.click("Size: Over 8 MiB");
    await page.click("All sizes");
    const search = page.all('[data-file-list="deep"] input')[0];
    search.value = "no-such-object";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await page.until(() => page.all(".screen", "No matching files").length, "empty search");
  }, ids.large);
  for (const [name, id] of Object.entries(ids)) {
    await app.js(async (page, name, id) => {
      const search = page.all('[data-file-list="deep"] input')[0];
      search.value = id.toUpperCase();
      search.dispatchEvent(new Event("input", { bubbles: true }));
      (await page.until(() => page.button("Details for " + id), "file " + name)).click();
      const expected = name === "text" ? "Recovered text — пример" : name === "empty" ? "Empty file" : "too large to preview";
      await page.until(() => page.all(".file-panel", expected).length, name + " preview");
      if (name === "text") {
        const wrap = page.all(".file-panel input")[0];
        wrap.click();
        await page.until(() => !document.querySelector(".file-panel .cm-lineWrapping"), "wrap off");
        wrap.click();
        await page.until(() => document.querySelector(".file-panel .cm-lineWrapping"), "wrap on");
        await page.click("Expand preview");
        await page.click("Exit expanded view");
      }
    }, name, id);
    await checkExport(app, path.join(ctx.dir, name + ".out"), blobs[name]);
  }
  // The toolbar and screen share scan results and List/Tree, but own their searches and previews.
  await app.js(async (page, id) => {
    page.all('[aria-label="Undo"] [aria-haspopup="dialog"]')[0].click();
    const menu = await page.until(() => document.querySelector('[role=dialog][aria-label="Operation Log"]'), "Undo popover");
    page.all('[role=dialog] [role=tab]', "Deep Recovery")[0].click();
    (await page.until(() => page.all('[role=dialog] .filters button', "Files")[0], "recovery files")).click();
    const list = await page.until(() => menu.querySelector('[data-file-list="deep"]'), "Undo file list");
    const field = list.querySelector('[aria-label="Filter files"]');
    if (field.value) throw Error("Undo inherited the screen search");
    list.querySelector('[aria-label="Size: All sizes"]').click();
    await page.click("Under 1 MiB");
    field.focus();
    field.value = id.toUpperCase();
    field.dispatchEvent(new Event("input", { bubbles: true }));
    list.querySelector('[aria-label="File list view"]').click();
    await page.click("View as Tree");
    await page.until(() => list.querySelector(".folder-name")?.dataset.tooltip === id.slice(0, 2), "Undo prefix");
    list.querySelector('[data-key="' + id + '"]').click();
    await page.until(() => page.all('[role=dialog] .file-panel', "Recovered text").length, "Undo file preview");
    list.querySelector('[aria-label="File list view"]').click();
    await page.click("View as List");
    await page.until(() => list.querySelector("[aria-current=true]")?.dataset.tooltip === id, "Undo selection");
  }, ids.text);
  await checkExport(app, path.join(ctx.dir, "undo.out"), blobs.text);
  await app.js(async (page, large) => {
    const menu = document.querySelector('[role=dialog][aria-label="Operation Log"]');
    const field = menu.querySelector('[aria-label="Filter files"]');
    field.focus();
    const escape = () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    escape();
    await page.until(() => !field.value && menu.querySelector(".file-panel") && menu.querySelector('[aria-label="Size: Under 1 MiB"]'), "clear only Undo search");
    escape();
    await page.until(() => !menu.querySelector(".file-panel") && menu.isConnected, "close Undo preview");
    escape();
    await page.until(() => !menu.isConnected, "close Undo");
    const screen = document.querySelector('section[aria-label="Operation Log"]');
    if (screen.querySelector('[aria-label="Filter files"]').value !== large.toUpperCase() ||
        !page.words(screen.querySelector(".file-panel")).includes("too large")) throw Error("Screen preview changed with Undo");
  }, ids.large);
  assert.deepEqual(state(dir), before);
  await app.js(async page => {
    page.all('.categories [role=tab]', "Stashes")[0].click();
    (await page.until(() => page.all('[aria-label="Stashes"] .toggle', "Deleted draft")[0], "lost stash")).click();
    if (page.all('[data-file-list="deep"]').length || !page.all('input[aria-label="Search SHA or description"]').length)
      throw Error("Stash table search was not restored");
    await page.click("Restore Stash…");
    await page.answer("Restore Stash");
    await page.until(() => !page.all('section[aria-label="Operation Log"]').length, "back to Stashes");
  });
  assert.deepEqual(state(dir), { ...before, stashes });
  assert.equal(git(dir, "show", "refs/stash^3:scratch.txt"), "untracked contents");
  assert.equal(git(dir, "show", "refs/stash:src/f1.txt"), "deleted draft");
}

async function recordedChanges(ctx) {
  const dir = fixture(path.join(ctx.dir, "recorded"));
  const app = await ctx.start(dir);
  const parent = git(dir, "rev-parse", "HEAD");
  write(dir, "existing.txt", "already here\n");
  write(dir, "src/f1.txt", "in this commit\n");
  await record(app, dir, { kind: "stage", paths: ["src/f1.txt"] });
  await record(app, dir, { kind: "commit", message: "Only one tracked file", amend: false });
  const tip = git(dir, "rev-parse", "HEAD");
  write(dir, "later.txt", "only in the live comparison\n");
  await record(app, dir, { kind: "stage", paths: ["existing.txt"] });
  await record(app, dir, { kind: "unstage", paths: ["existing.txt"] });
  const original = state(dir);
  await app.js(openLog);
  await app.js(async (page, parent, tip) => {
    const row = await page.until(() => page.all('[aria-label="Operations"] .toggle', "Commit to main")[0], "recorded commit");
    row.click();
    const tab = name => page.all(".detail-panel .tabs button", name)[0];
    const pane = () => document.querySelector(".detail-panel");
    const diff = text => page.all(".detail-panel .diff-scroll", text).length;
    const check = async () => {
      await page.until(() => diff("in this commit"), "the recorded patch");
      const text = page.words(pane());
      if (!text.includes(parent) || !text.includes(tip) || !text.includes("1 file changed") ||
          text.includes("later.txt") || text.includes("existing.txt") || pane().querySelector(".primary")) throw Error(text);
    };
    (await page.until(() => tab("Changes"), "Changes")).click();
    await check();
    tab("Compare with Now").click();
    await page.until(() => diff("only in the live comparison"), "later edits only");
    const text = page.words(pane());
    if (!text.includes("1 file differs") || !text.includes("After commit") ||
        !text.includes("HEAD unchanged") || text.includes("f1.txt")) throw Error(text);
    tab("Changes").click();
    await page.paint();
    tab("Compare with Now").click();
    await page.paint();
    tab("Changes").click();
    await check();
  }, parent.slice(0, 7), tip.slice(0, 7));
  assert.deepEqual(state(dir), original);
}

async function viewAndRestore(ctx) {
  const dir = fixture(path.join(ctx.dir, "view"));
  const app = await ctx.start(dir);
  const original = state(dir);
  const paths = ["src/f1.txt", "src/f2.txt"];
  write(dir, paths[0], "saved first\n");
  write(dir, paths[1], "saved second\n");
  await record(app, dir, { kind: "stage", paths });
  await record(app, dir, { kind: "commit", message: "Keep both files", amend: false });
  await record(app, dir, { kind: "reset", mode: "hard", commit: original.head });
  const log = () => read(dir, ".git/oxbow/oplog.jsonl");
  const steps = log();

  await app.js(openLog);
  await app.js(async page => {
    const rows = () => page.all('[aria-label="Operations"] .toggle');
    const key = async (target, key) => {
      target.focus();
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      await page.paint();
    };
    await page.until(() => rows().length === 3 && rows()[0].offsetHeight === 32, "three compact rows");
    await page.click("View Options");
    await page.click("Comfortable");
    await page.until(() => rows()[0].offsetHeight === 44, "comfortable rows");
    const option = text => page.all('[aria-label="View Options"] label', text)[0].querySelector("input");
    option("Show seconds").click();
    await page.until(() => /\d\d:\d\d:\d\d/.test(page.words(rows()[0])), "time with seconds");
    option("HEAD").click();
    await page.until(() => !page.button("Resize HEAD"), "hidden HEAD column");
    await page.click("Reset View");
    await page.until(() => rows()[0].offsetHeight === 32 && page.button("Resize HEAD"), "default layout");
    await key(page.button("Reset View"), "Escape");
    await page.click("Collapse All");
    await page.until(() => !rows().length, "folded days");
    await page.click("Expand All");
    await page.until(() => rows().length === 3, "open days");
    await page.click("Date: Any date");
    await page.click("Custom Range…");
    const fields = page.all('[aria-label="Custom Range"] input');
    for (const [index, value] of ["2026-12-14", "2026-12-13"].entries()) {
      fields[index].value = value;
      fields[index].dispatchEvent(new Event("input", { bubbles: true }));
    }
    await page.until(() => page.button("Apply")?.disabled, "invalid reversed range");
    await key(fields[0], "Escape");
    if (document.activeElement !== page.button("Date: Any date")) throw new Error("Date focus lost");
    await page.click("Only risky");
    await page.until(() => rows().length === 1 && page.words(rows()[0]).includes("Hard reset"), "only reset");
    await page.click("Failed");
    await page.until(() => !rows().length, "no failed resets");
    await page.click("Clear Filters");
    await page.until(() => rows().length === 3, "all steps");
    await key(rows()[0], "ArrowDown");
    if (document.activeElement !== rows()[1]) throw new Error("ArrowDown missed Commit");
    // Let the details introduce a scrollbar even on a tall display.
    const stack = rows()[1].closest('[aria-label="Operations"]');
    const viewport = stack.closest(".viewport");
    const header = viewport.closest(".table").querySelector(".columns");
    const aligned = () => Math.abs(header.offsetWidth - stack.offsetWidth) <= 1;
    viewport.style.maxHeight = "220px";
    await page.paint();
    await page.until(() => stack.offsetHeight <= viewport.clientHeight && aligned(), "columns before expansion");
    await key(rows()[1], "ArrowRight");
    await page.until(() => rows()[1].ariaExpanded === "true", "expanded Commit");
    await page.until(() => stack.offsetHeight > viewport.clientHeight && aligned(), "columns with scrolling");
    await key(rows()[1], "ArrowLeft");
    await page.until(() => rows()[1].ariaExpanded === "false", "collapsed Commit");
    await page.until(() => stack.offsetHeight <= viewport.clientHeight && aligned(), "columns after collapse");
    viewport.style.removeProperty("max-height");
    await key(rows()[1], "ArrowUp");
    if (document.activeElement !== rows()[0]) throw new Error("ArrowUp missed Reset");
    await key(rows()[0], " ");
    await page.until(() => rows()[0].ariaExpanded === "true", "expanded Reset");
    rows()[2].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 260 }));
    await page.click("Restore to Here…");
    await page.until(() => page.all('[role=alertdialog]', "Stage 2 files").some(sheet => page.words(sheet).includes("2 steps")),
      "context menu targets the unselected Stage");
    await page.answer("Cancel");
    await page.until(() => rows()[0].ariaExpanded === "true", "Reset stays open");
  });
  assert.deepEqual(state(dir), original);
  assert.equal(log(), steps);
  await app.js(async page => {
    page.all(".detail-panel .tabs button", "Changes")[0].click();
    await page.until(() => page.all('[aria-label="Operation changes"] .diff-scroll', "saved first").length, "recorded Reset");
    const list = () => document.querySelector('.detail-panel [data-file-list="changes"]');
    list().querySelector('[aria-label="Show file filter"]').click();
    const filter = await page.until(() => list().querySelector("input"), "working files filter");
    filter.value = "missing";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    await page.until(() => page.words(list()).includes("No files match") && page.all(".detail-panel .diff-scroll", "saved first").length,
      "filter keeps the selected diff");
    await page.click("Staging area");
    await page.until(() => list() && !list().querySelector("input"), "new source starts unfiltered");
    // Let Svelte start the HEAD read, then switch back before IPC can reply.
    page.button("HEAD").click();
    await Promise.resolve();
    if (list() || !page.all('.detail-panel .summary [aria-checked=true]', "HEAD").length)
      throw Error("Expected a pending HEAD comparison");
    await page.click("Staging area");
    await page.until(() => page.all('.detail-panel .summary [aria-checked=true]', "Staging area").length &&
      page.all('.detail-panel .diff-scroll', "saved first").length, "Reset index");
    await page.click("Compare with Now");
    const diff = text => page.all('section[aria-label="Compare with Now"] .diff-scroll', text).length;
    await page.until(() => diff("saved first"), "first file");
    await page.click("Side by Side");
    await page.click("Next File");
    await page.until(() => diff("saved second"), "second file");
    await page.click("Expand changes");
    await page.until(() => diff("saved second"), "same file in expanded view");
    await page.click("Exit expanded view");
    await page.click("Previous File");
    await page.click("Unified");
    await page.until(() => diff("saved first"), "first file in Unified");
    (await page.until(() => page.all('section[aria-label="Compare with Now"] .primary:enabled', "Undo")[0], "Undo ready")).click();
    await page.answer("Cancel");
    await page.until(() => diff("saved first"), "same diff on Cancel");
  });
  assert.deepEqual(state(dir), original);
  write(dir, paths[0], "external update\n");
  const updated = state(dir);
  await app.js(async page => {
    await page.until(() => page.all(".detail-panel .diff-scroll", "external update").length, "external edit in diff");
    await page.click("Browse Saved Files");
    (await page.until(() => page.all('[data-file-list="saved"] [aria-label="File list view"]')[0])).click();
    await page.click("View as Tree");
    for (const file of ["src", "src/f1.txt"]) {
      (await page.until(() => page.all('[aria-label="Saved files"] [data-path="' + file + '"]')[0], file)).click();
    }
    await page.until(() => page.all(".detail-panel .cm-content", "saved first").length, "snapshot before Reset");
  });
  await app.js(async (page, file) => page.saveAs("Save As…", file), null);
  await checkExport(app, path.join(ctx.dir, "Копия с пробелами.txt"), Buffer.from("saved first\n"));
  assert.deepEqual(state(dir), updated);
  assert.equal(log(), steps);

  await app.js(async page => {
    await page.click("Overview");
    await page.click("Details for Stage 2 files");
    await page.click("Restore to Here…");
    await page.until(() => page.all('[role=alertdialog]', "2 steps").length, "Restore ready to confirm");
  });
  // Another real action changes the tip while the original confirmation is open.
  await record(app, dir, { kind: "stage", paths: [paths[0]] });
  const newer = state(dir);
  const newLog = log();
  assert.notEqual(newer.index, updated.index);
  assert.notEqual(newLog, steps);
  await app.js(async page => {
    await page.answer("Restore");
    await page.until(() => page.words(document.body).includes("The Operation Log changed"), "stale confirmation refused");
  });
  assert.deepEqual(state(dir), newer);
  assert.equal(log(), newLog);
}

// Sent to the WebView for each way of opening a commit outside the graph.
export async function standaloneFiles(page, variant, path, small) {
  const panel = await page.until(() => document.querySelector(`.standalone-files [data-file-list="${variant}"]`), variant + " file list");
  const field = () => panel.querySelector('input[aria-label="Filter files"]');
  const file = () => panel.querySelector(`button.file[data-tooltip="${path}"]`);
  const press = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const mode = async name => {
    panel.querySelector('[aria-label="File list view"]').click();
    await page.click("View as " + name);
  };
  const filter = text => {
    field().focus();
    field().value = text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  };
  const all = await page.until(() => panel.querySelector('[data-file-focus=""]:enabled'), "All Changes");
  if (small) {
    if (field()) throw new Error("Small list filter open by default");
    panel.querySelector('[aria-label="Show file filter"]').click();
    await page.until(() => field() && field() === document.activeElement, "file filter focus");
  }
  filter(path.toUpperCase());
  await page.until(() => file() && panel.querySelectorAll("button.file").length === 1, "one matching file");
  const key = file().dataset.fileFocus;
  await page.until(() => file()?.querySelector(".file-line-counts .add") && all.querySelector(".file-line-counts"), "line counts");
  if (file().querySelector(".file-line-counts .del") || !all.querySelector(".file-line-counts .del")) {
    throw new Error("Zero deletions should only appear in the total");
  }
  all.focus();
  press("ArrowDown");
  await page.until(() => file() === document.activeElement && all.ariaCurrent === "true", "focus without activation");
  press(" ");
  await page.until(() => file()?.ariaCurrent === "true", "Space selects the match");
  await mode("Tree");
  await page.until(() => panel.querySelector(".folder-name") && file()?.ariaCurrent === "true", "selected file in Tree");
  if (field().value !== path.toUpperCase() || file().dataset.fileFocus !== key) throw new Error("Tree changed the query or file key");
  file().focus();
  press("ArrowLeft");
  await page.until(() => document.activeElement.matches(".folder-name"), "parent folder");
  press("Enter");
  await page.until(() => !file(), "folder collapsed");
  await mode("List");
  await page.until(() => !panel.querySelector(".folder-name") && file()?.ariaCurrent === "true", "back in List");
  filter("no-such-file");
  await page.until(() => !file() && page.words(panel).includes("No files match"), "empty result");
  if (all.ariaCurrent) throw new Error("Filtering opened All Changes");
  press("Escape");
  await page.until(() => field()?.value === "" && file()?.ariaCurrent === "true", "Escape restores selected file");
  if (small) {
    press("Escape");
    await page.until(() => !field(), "small list trigger restored");
  }
}

export const operationLogScenarios = openChanged => [
  {
    name: "Operation Log opens the filtered Unicode path in recorded and current comparisons",
    async run(ctx) {
      const dir = fixture(path.join(ctx.dir, "log-file-lists"));
      const target = "src/документы/写真-длинное-имя-документа-для-узких-окон-🌊.txt";
      const paths = [target, "a/one", "a/two", "b/three", "b/four"];
      for (const file of paths) write(dir, file, "recorded\n");
      const app = await ctx.start(dir);
      for (const kind of ["stage", "unstage"]) await record(app, dir, { kind, paths });
      for (const file of paths) write(dir, file, "current\n");
      const before = state(dir);
      await app.js(openLog);
      await app.js(async page => {
        (await page.until(() => page.all('[aria-label="Operations"] .toggle')[1], "the Stage step")).click();
        (await page.until(() => page.all(".detail-panel .tabs button", "Changes")[0], "recorded files")).click();
      });
      for (const variant of ["changes", "now"]) {
        await app.js(async (page, variant, path) => {
          if (variant === "now") await page.click("Compare with Now");
          const list = await page.until(() => document.querySelector(`[data-file-list="${variant}"]`), variant);
          const input = await page.until(() => list.querySelector('input[aria-label="Filter files"]'), "five files");
          const leaf = () => list.querySelector(`button[data-tooltip="${path}"]`);
          const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
          const mode = async name => {
            list.querySelector('[aria-label="File list view"]').click();
            await page.click("View as " + name);
          };
          await mode("List");
          input.focus();
          input.value = " ДОКУМЕНТЫ/写真 ";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          await page.until(() => leaf() && list.querySelectorAll(".diff-list-file").length === 1, "one full path");
          list.querySelector(".diff-list-group").focus();
          key("ArrowDown");
          await page.until(() => document.activeElement === leaf(), "focus on the Unicode file");
          key("Enter");
          const diff = () => list.closest(".body").querySelector(`.diff [data-path="${path}"]`);
          const text = variant === "changes" ? "recorded" : "current";
          await page.until(() => leaf()?.ariaCurrent === "true" && diff() && page.words(diff()).includes(text), text);
          await mode("Tree");
          await page.until(() => leaf()?.closest(".tree-row") && leaf().ariaCurrent === "true", "selected file in Tree");
          const folders = [...list.querySelectorAll(".folder-name")].map(folder => folder.dataset.tooltip);
          if (input.value !== " ДОКУМЕНТЫ/写真 " || folders.join("|") !== "src|src/документы")
            throw Error("Tree changed the query or included unrelated folders");
          input.focus();
          key("Escape");
          await page.until(() => !input.value && list.querySelectorAll(".diff-list-file button.name").length === 5 &&
            leaf()?.ariaCurrent === "true" && diff(), "clearing keeps the exact diff");
        }, variant, target);
      }
      assert.deepEqual(state(dir), before);
    },
  },
  {
    name: "snapshot comparison selects a later page and filters a rename by its old path",
    async run(ctx) {
      const dir = fixture(path.join(ctx.dir, "snapshot-files"));
      const app = await ctx.start(dir);
      write(dir, "src/f2.txt", "ready to stage\n");
      await record(app, dir, { kind: "stage", paths: ["src/f2.txt"] });
      git(dir, "mv", "src/f1.txt", "renamed.txt");
      for (let i = 0; i < 6; i++) write(dir, `bulk/f${i}.txt`, `page ${i}\n`.repeat(1000));
      write(dir, "z/last.txt", "last file on disk\n");
      const original = state(dir);
      await app.js(async page => {
        (await page.until(() => document.querySelector('[aria-label$="operation log" i][aria-haspopup="dialog"]'), "Undo menu")).click();
        (await page.until(() => document.querySelector('button[aria-label^="Compare before"]'), "compare the latest step")).click();
        const list = await page.until(() => document.querySelector('[data-file-list="snapshot"]'), "snapshot list");
        const pane = list.closest(".body");
        const last = () => list.querySelector('button[data-tooltip="z/last.txt"]');
        const diff = () => pane.querySelector('.diff [data-path="z/last.txt"]');
        const input = list.querySelector('input[aria-label="Filter files"]');
        if (!input) throw Error("The filter depends on the number of files before paging");
        await page.until(() => pane.querySelector(".diff button.more") && !diff(), "a paged summary");
        last().click();
        await page.until(() => diff() && page.words(diff()).includes("last file on disk"), "selected file beyond the first page");
        input.value = " SRC/F1 ";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        const rename = () => list.querySelector('[data-tooltip="src/f1.txt → renamed.txt"]');
        await page.until(() => rename() && !last() && diff(), "old name without replacing the diff");
        list.querySelector('[aria-label="File list view"]').click();
        await page.click("View as Tree");
        await page.until(() => list.querySelector(".file-tree") && rename() && !last(), "mode retains the filter");
        input.focus();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => last()?.ariaCurrent === "true" && diff(), "restored selection in Tree");
        list.querySelector(".diff-list-group").click();
        (await page.until(() => pane.querySelector(".diff button.more"), "back to first page")).click();
        await page.until(diff, "the next page in All Changes");
      });
      assert.deepEqual(state(dir), original);
    },
  },
  { name: "Operation Log separates committed changes from later edits", run: recordedChanges },
  {
    name: "Compare with Now closes after Restore and Undo",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/compare-restore`, 1);
      for (const file of ["a/1", "b/2", "c/3"]) write(dir, file, "original\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Folders");
      write(dir, "src/f1.txt", "changed\n");
      const app = await ctx.start(dir);
      await openChanged(app, "f1.txt");
      await app.js(async (page) => {
        for (const label of ["Stage All", "Unstage All"]) {
          await page.until(() => page.button(label)?.disabled === false, label);
          await page.click(label);
        }
        await page.until(() => page.button("Stage All")?.disabled === false, "the file unstaged");
        (await page.until(() => page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0], "Operation Log")).click();
        const steps = () => page.all('[role="list"][aria-label="Operations"] button[aria-label^="Details for "]');
        const changes = () => page.all('section[aria-label="Compare with Now"]')[0];
        (await page.until(() => steps()[1], "the Stage step")).click();
        (await page.until(() => page.all('section[aria-label="Operation Log"] .tabs button', "Changes")[0], "the Changes tab")).click();
        await page.until(() => page.all('[aria-label="Operation changes"] .diff-scroll', "changed").length, "Stage index diff");
        if (!page.all(".detail-panel .summary", "Working files unchanged").length) throw Error("Stage must identify the index only");
        await page.click("Compare with Now");
        await page.until(() => changes() && page.words(changes()).includes("Index differs"), "staging-only comparison");
        if (!changes().querySelector('[data-file-list="now"] [aria-label="File list view"]'))
          throw Error("Empty comparison lost the list menu");
        changes().querySelector("button.primary").click();
        await page.answer("Cancel");
        await page.until(() => changes() && page.words(changes()).includes("Index differs"), "Changes still open after Cancel");
        steps()[0].click();
        await page.until(() => changes() && page.words(changes()).includes("Before unstage"), "the Unstage comparison");
        await page.click("Overview");
        const stage = steps()[1];
        stage.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 260 }));
        (await page.until(() => page.all('[role="menuitem"]', "Browse Saved Files")[0], "the Stage menu")).click();
        await page.until(() => stage.ariaExpanded === "true" && stage.closest('[role="listitem"]')
          .querySelector('[aria-label="Saved files"] [data-path="src"], [aria-label="Saved files"] [data-path="src/f1.txt"]'), "saved files of the Stage row");
        await page.click("Overview");
      });
      const compare = (index, label, answer) => app.js(async (page, index, label, answer) => {
        const errors = [];
        const failed = (event) => errors.push(String(event.reason ?? event.message));
        window.addEventListener("error", failed);
        window.addEventListener("unhandledrejection", failed);
        try {
          const steps = () => page.all('[role="list"][aria-label="Operations"] button[aria-label^="Details for "]');
          const step = await page.until(() => steps()[index], "recorded operation");
          if (step.ariaExpanded !== "true") step.click();
          const side = index ? "after" : "before";
          (await page.until(() => document.querySelector(`section[aria-label="Operation Log"] button[aria-label^="Compare ${side} "]`), "Compare")).click();
          await page.until(() => {
            const header = page.button("Close the comparison")?.closest(".head");
            const action = page.button(label);
            return header && action && !action.disabled && header.contains(action);
          }, "the action in Compare with Now");
          await page.act(label, answer);
          await page.until(() => !page.button("Close the comparison"), "Compare to close");
          page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0].click();
          await page.until(() => steps()[0]?.ariaLabel.startsWith("Details for " + answer), answer + " recorded");
          await page.paint();
          if (errors.length) throw new Error(errors.join("\n"));
        } finally {
          window.removeEventListener("error", failed);
          window.removeEventListener("unhandledrejection", failed);
        }
      }, index, label, answer);
      await compare(1, "Restore to Here…", "Restore");
      assert.equal(git(dir, "show", ":src/f1.txt"), "changed");
      await compare(0, "Undo…", "Undo");
      assert.equal(git(dir, "diff", "--cached", "--name-only"), "");
      assert.equal(read(dir, "src/f1.txt"), "changed\n");
      for (const file of ["a/1", "b/2", "c/3"]) write(dir, file, Array.from({ length: 160 }, (_, i) => file + i + "\n").join(""));
      await app.js(async (page) => {
        const panel = 'section[aria-label="Compare with Now"]';
        const shown = (path) => page.all(panel + ' .diff-scroll [data-path="' + path + '"]')[0];
        const step = page.all('[aria-label="Operations"] button[aria-label^="Details for "]')[0];
        if (step.ariaExpanded !== "true") step.click();
        await page.paint();
        const row = step.closest('[role="listitem"]');
        (await page.until(() => step.ariaExpanded === "true" &&
          [...row.querySelectorAll(".tabs button")].find(button => page.words(button) === "Compare with Now"), "Compare for Undo")).click();
        (await page.until(() => page.all(panel + ' button[data-tooltip="b/2"]')[0], "the second file")).click();
        await page.until(() => shown("b/2"));
        page.all(panel + ' [aria-label="File list view"]')[0].click();
        await page.click("View as Tree");
        (await page.until(() => page.all(panel + ' button[data-tooltip="b"]')[0], "the containing folder")).click();
        await page.paint();
        const scroller = () => page.all(panel + " .diff-scroll")[0];
        scroller().scrollTop = 500;
        await page.until(() => scroller().scrollTop === 500);
        await page.click("Expand changes");
        await page.click("Next File");
        await page.until(() => shown("c/3"), "the file after the collapsed folder");
        await page.click("Exit expanded view");
        await page.until(() => shown("b/2") && scroller().scrollTop === 500, "original file and scroll offset");
        await page.click("Previous File");
        await page.until(() => shown("a/1"), "the file before the collapsed folder");

        await page.click("Expand changes");
        page.all(panel + ' [aria-label="Show file filter"]')[0].click();
        const field = await page.until(() => page.all(panel + ' input[aria-label="Filter files"]')[0], "comparison filter");
        field.value = "b/2";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        const match = () => page.all(panel + ' button[data-tooltip="b/2"]')[0];
        await page.until(match, "the only match in the collapsed folder");
        await page.click("Exit expanded view");
        if (!match() || !shown("a/1")) throw Error("Zoom restored unfiltered folders over the active query");
      });
    },
  },
  {
    name: "reflog removes a rescued commit from Lost without reopening the screen",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/reflog-rescue`, 2);
      const lost = git(dir, "rev-parse", "HEAD");
      git(dir, "reset", "--hard", "HEAD~1");
      const head = git(dir, "rev-parse", "HEAD");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        (await page.until(() => page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0], "Operation Log")).click();
        await page.click("Git Reflog");
        const row = () => page.all('[aria-label="Git Reflog"] .toggle', "Commit 2")[0];
        (await page.until(row, "lost commit")).click();
        await page.click("Create a branch for Commit 2");
        await page.answer("Cancel");
        await page.click("Create a branch for Commit 2");
        await page.click("main (HEAD)");
        const other = await page.until(() => page.all('[placeholder="csv-export"]')[0], "other branch name");
        other.value = "other-base";
        other.dispatchEvent(new Event("input", { bubbles: true }));
        await page.answer("Create Branch");
        await page.until(() => page.all('nav[aria-label="Sidebar"]', "other-base")[0] && row()?.ariaExpanded === "true",
          "the original result remains available after keeping another base");
        await page.click("Create a branch for Commit 2");
        const field = await page.until(() => page.all('[placeholder="csv-export"]')[0], "new branch name");
        field.value = "restored";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.answer("Create Branch");
        await page.until(() => page.words(document.body).includes("No lost commits found") &&
          !page.button("Create a branch for Commit 2"), "the refreshed list of lost commits");
      });
      assert.equal(git(dir, "rev-parse", "refs/heads/feature/other-base"), head);
      assert.equal(git(dir, "rev-parse", "refs/heads/feature/restored"), lost);
      assert.equal(git(dir, "branch", "--show-current"), "main");
      assert.equal(git(dir, "rev-parse", "HEAD"), head);
    },
  },
  {
    name: "Compare Series keeps a virtual commit file selection through filtering",
    async run(ctx) {
      const dir = fixture(path.join(ctx.dir, "series-files"));
      git(dir, "switch", "-c", "topic", "main~1");
      for (let i = 0; i < 200; i++) write(dir, `src/f${String(i).padStart(3, "0")}.txt`, "new file\n");
      git(dir, "add", "src");
      git(dir, "commit", "-qm", "Many files");
      write(dir, "src/f001.txt", "a later version\n");
      git(dir, "commit", "-qam", "Later change");
      const app = await ctx.start(dir);
      await record(app, dir, { kind: "merge", branch: "refs/heads/main", method: "rebase", message: null });
      await app.js(openLog);
      await app.js(async page => {
        (await page.until(() => page.all('[aria-label="Operations"] .toggle', "Rebase")[0], "Rebase")).click();
        await page.click("Compare Series");
        (await page.until(() => page.all(".series .pair", "Many files")[0], "rebased commit")).click();
      });
      await app.js(standaloneFiles, "series", "src/f190.txt", false);
      await app.js(async page => {
        const panel = document.querySelector(".series .standalone-files");
        const list = panel.querySelector(".list");
        const field = panel.querySelector("input");
        const filter = text => {
          field.value = text;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const selected = path => {
          const rect = panel.querySelector(`button[aria-current=true][data-tooltip="${path}"]`)?.getBoundingClientRect();
          return rect && rect.top >= list.getBoundingClientRect().top - 1 && rect.bottom <= list.getBoundingClientRect().bottom + 1;
        };
        await page.until(() => selected("src/f190.txt") && list.scrollTop > 0, "return to virtual row");
        if (list.querySelectorAll("button.file").length >= 200) throw new Error("All rows mounted");
        filter("f001");
        (await page.until(() => panel.querySelector('button[data-tooltip="src/f001.txt"]'), "new match")).click();
        panel.querySelector('[aria-label="Clear the filter"]').click();
        await page.paint();
        await page.paint();
        await page.until(() => selected("src/f001.txt"), "later manual selection wins");
        panel.querySelector('[data-file-focus=""]').click();
        await page.paint();
        const rowStep = list.querySelector("button.file").offsetHeight + 1;
        list.scrollTop = 100 * rowStep + 10;
        await page.until(() => panel.querySelector('button[data-tooltip="src/f100.txt"]'), "virtual list scrolled independently");
        const top = list.scrollTop;
        const offset = () => panel.querySelector('button[data-tooltip="src/f100.txt"]')?.getBoundingClientRect().top - list.getBoundingClientRect().top;
        const before = offset();
        filter("nothing");
        await page.until(() => !panel.querySelector("button.file"), "hidden match");
        panel.querySelector('[aria-label="File list view"]').click();
        await page.click("View as Tree");
        panel.querySelector('[aria-label="Clear the filter"]').click();
        await page.until(() => list.scrollTop > top && Math.abs(offset() - before) < 1, "All Changes restores the same file below the new folder");
        filter("nothing");
        await page.until(() => !panel.querySelector("button.file"), "hidden again");
        page.all(".series .pair", "Later change")[0].click();
        await page.until(() => document.querySelector('.series .standalone-files button[data-tooltip="src/f001.txt"]') &&
          !document.querySelector(".series .standalone-files input"), "same path in another SHA starts unfiltered");
      });
    },
  },
  {
    name: "reflog keeps files available with current branch only",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/reflog-files`, 3);
      git(dir, "switch", "-c", "side", "HEAD~1");
      write(dir, "src/side.txt", "a file only on side\n");
      write(dir, "src/other.txt", "another file only on side\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Side-only commit");
      git(dir, "switch", "main");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = () => page.all('.history [role="treeitem"]', "Side-only commit")[0];
        const focus = () => document.querySelector(".history .focus-toggle");
        const collapse = () => page.button("Collapse All File Lists");
        (await page.until(row, "commit on the side branch")).click();
        await page.until(() => row()?.ariaExpanded === "true" && !collapse()?.disabled, "the side commit file list");
        page.all('.history [role="treeitem"]', "Commit 3")[0].querySelector('[aria-label="Open Changes"]').click();
        await page.until(() => row()?.ariaExpanded === "true" && row()?.ariaSelected === "false", "main selected without opening another file list");
        focus().click();
        await page.until(() => !row() && collapse()?.disabled, "no visible file lists with the filter on");
        focus().click();
        await page.until(() => row()?.ariaExpanded === "true" && !collapse()?.disabled, "the open side list is back");
        await page.click("Collapse All File Lists");
        focus().click();
        await page.until(() => focus()?.getAttribute("aria-pressed") === "true" && !row(), "the branch filter hides the side commit");
        const log = await page.until(() => page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0], "Operation Log in the sidebar");
        log.click();
        await page.click("Git Reflog");
        await page.click("Lost only");
        (await page.until(() => page.all('[aria-label="Git Reflog"] .toggle', "Side-only commit")[0], "side move")).click();
        (await page.until(() => page.all('[aria-label="Git Reflog"] .tabs button', "Changes")[0], "the move's Changes tab")).click();
      });
      await app.js(standaloneFiles, "reflog", "src/side.txt", true);
      await app.js(async page => {
        await page.click("Overview");
        await page.click("Show in History");
        await page.until(() => page.all("aside.panel h1", "Side-only commit").length, "the side commit in the details");
      });
      await app.js(standaloneFiles, "commit", "src/side.txt", true);
      await app.js(async page => {
        const row = () => page.all('.history [role="treeitem"]', "Side-only commit")[0];
        const focus = () => document.querySelector(".history .focus-toggle");
        if (focus()?.getAttribute("aria-pressed") !== "true" || row()) throw new Error("Opening the reflog commit changed the branch filter");
        const fileDiff = () => page.all("aside.panel .diff .diff-count", "File 2 of 2")[0];
        await page.until(fileDiff, "the selected file's diff");
        focus().click();
        await page.until(() => row() && fileDiff() && !document.querySelector("aside.panel .standalone-files"), "the graph contains the commit and retains the selected file");
        if (row().ariaExpanded !== "true") row().click();
        await page.until(() => document.querySelector('[aria-label="Files in Side-only commit"] button[data-tooltip="src/side.txt"][aria-current=true]') &&
          fileDiff(), "the graph highlights the same file");
      });
    },
  },
  { name: "Operation Log across tabs and restart", run: acrossTabs },
  { name: "Operation Log layout, Changes and stale confirmation", run: viewAndRestore },
  { name: "Operation Log reflog paging and Deep Recovery", run: recovery },
];

export const savedFilesScenario = ({ conflictFiles, openConflict, eventually }) => (
  {
    name: "Saved Files opens conflicted snapshots without changing the working files or stages",
    async run(ctx) {
      const dir = rebaseInConflict(`${ctx.dir}/saved-files`);
      write(dir, "src/копия 1.txt", "from the snapshot\n");
      write(dir, "src/data.bin", Buffer.from([0, 255, 0, 128]));
      const app = await ctx.start(dir);
      await conflictFiles(app, 2);
      await openConflict(app, "a.txt");
      await app.js(async (page) => {
        // Keep the side choice and resolution together across WebView focus changes.
        (await page.until(() => document.querySelector(".conflicts .take.right"), "the feature side")).click();
        await page.until(() => page.button("Save and Stage")?.disabled === false, "the selected side");
        await page.act("Save and Stage", "Mark Resolved");
      });
      await eventually(() => git(dir, "ls-files", "-u", "--", "a.txt") === "", "the first resolution");
      write(dir, "src/копия 1.txt", "new working copy\n");
      const stages = git(dir, "ls-files", "-u");
      assert.match(stages, /b\.txt/);
      const status = git(dir, "status", "--porcelain");
      const resolved = read(dir, "a.txt");
      assert.doesNotMatch(resolved, /<<<<<<</);
      await app.js(async (page) => {
        (await page.until(() => page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0])).click();
        const row = await page.until(() => page.button("Details for Resolve a.txt"), "the Resolve step");
        row.click();
        await page.until(() => row.closest('[role="listitem"]').querySelector(".buttons .primary:disabled"), "Undo disabled");
        const viewer = '[aria-label="Operations"] section[aria-label="Saved files"]';
        const pick = async (path) => (await page.until(() => page.all(viewer + ` [data-path="${path}"]`)[0], path)).click();
        await page.click("Browse Saved Files");
        const mode = async name => {
          (await page.until(() => page.all(viewer + ' [aria-label="File list view"]')[0])).click();
          await page.click("View as " + name);
        };
        await mode("List");
        await pick("a.txt");
        await page.until(() => page.all(viewer + " .cm-content", "<<<<<<<").length, "the file before Resolve");
        await page.click("Overview");
        await page.click("Saved Files");
        const filter = await page.until(() => page.all(viewer + ' [data-file-list="saved"] input[aria-label="Filter files"]')[0], "saved filter");
        filter.focus();
        filter.value = "SRC копия";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        const leaf = () => document.querySelector(viewer + ' [data-path="src/копия 1.txt"]');
        const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        await page.until(() => leaf() && !leaf().closest(".tree-row") &&
          page.all(viewer + ' [data-path]').length === 1, "flat saved path");
        key("ArrowDown");
        await page.until(() => document.activeElement === leaf(), "focus in Saved Files");
        key("Enter");
        await page.until(() => page.all(viewer + ' .cm-content[aria-readonly="true"]', "from the snapshot").length, "saved text");
        if (!page.button("Save As…") || page.button("File History")) throw new Error("Wrong snapshot actions");
        await mode("Tree");
        await page.until(() => leaf()?.closest(".tree-row") && leaf().ariaCurrent === "true", "saved file selection in Tree");
        if (filter.value !== "SRC копия" || page.all(viewer + ' [data-path="src/data.bin"]').length)
          throw Error("Filtered Tree lost the saved query");
        leaf().focus();
        key("ContextMenu");
        const menu = await page.until(() => page.all('[role="menu"]', "Save As…")[0], "saved file actions");
        if (/History|Compare|Take This Version|Restore/.test(page.words(menu))) throw Error("Unexpected saved file actions");
        key("Escape");
        await page.until(() => !menu.isConnected, "close menu");
        filter.focus();
        key("Escape");
        await page.until(() => !filter.value && leaf()?.ariaCurrent === "true", "saved path restored");
      });
      await checkExport(app, path.join(ctx.dir, "saved-copy.txt"), Buffer.from("from the snapshot\n"));
      await app.js(async page => {
        const viewer = '[aria-label="Operations"] section[aria-label="Saved files"]';
        (await page.until(() => page.all(viewer + ' [data-path="src/data.bin"]')[0], "binary file")).click();
        await page.until(() => page.all(viewer + " .card", "A binary file").length, "binary preview");
      });
      assert.equal(git(dir, "ls-files", "-u"), stages);
      assert.equal(git(dir, "status", "--porcelain"), status);
      assert.equal(read(dir, "a.txt"), resolved);
      assert.equal(read(dir, "src/копия 1.txt"), "new working copy\n");
    },
  }
);
