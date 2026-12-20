import assert from "node:assert/strict";
import { git, read, repo, write } from "./fixtures.mjs";

export const stashScenarios = [
  {
    name: "stashes filters and panels",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-filters`, 1);
      for (let i = 0; i < 15; i++) write(dir, `examples/note-${i}.txt`, "notes\n");
      git(dir, "stash", "push", "-u", "-m", "Examples");
      write(dir, "src/f1.txt", "incoming\n");
      write(dir, "data/keep.txt", "keep this\n");
      git(dir, "stash", "push", "-u", "-m", "Conflict");
      write(dir, "src/f1.txt", "current\n");
      git(dir, "commit", "-qam", "Update the base");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        await page.until(() => page.all(".stashes-screen .warn", "1 conflict if applied to main").length, "conflict prediction");
        const warning = await page.until(() => page.all(".stash-files .file .warning")[0], "conflict icon");
        const status = page.all(".stashes-screen .warn")[0];
        if ([warning, warning.parentElement.querySelector(".path-name .file")].some((el) => getComputedStyle(el).color !== getComputedStyle(status).color)) throw Error("wrong warning color");
        await page.click("File list view");
        await page.click("View as Tree");
        await page.until(() => page.all('.stash-files button[data-tooltip="src"]').length, "src folder");
      });
      await app.js(async (page) => {
        const input = (field, value) => {
          field.value = value;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        page.all('.stash-files button[data-tooltip="src"]')[0].click();
        input(page.all(".stash-files input")[0], "keep");
        await page.paint();
        await page.click("Show file");
        await page.until(() => page.all('.stash-files button[data-tooltip="src/f1.txt"][aria-current=true]').length, "reveal conflict in a closed folder");
        input(page.all(".stash-files input")[0], "f1");
        await page.paint();
        if (!page.all(".stashes-screen .diff-toolbar", "File 1 of 1").length) throw Error("file count ignores the filter");
        const field = page.all(".stash-files input")[0];
        field.focus();
        input(field, "keep");
        await page.until(() => !page.all(".stash-files [aria-current=true]").length &&
          page.all(".stashes-screen .diff-toolbar .diff-section-heading").length, "hidden file shows the stash overview");
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => document.activeElement === field && page.all('.stash-files button[data-tooltip="src/f1.txt"][aria-current=true]').length &&
          page.all(".stashes-screen .diff-toolbar", "File 1 of 2").length, "clear restores the stash file");
        input(field, "keep");
        (await page.until(() => page.all('.stash-files button[data-tooltip="data/keep.txt"]')[0])).click();
        input(field, "");
        await page.until(() => page.all('.stash-files button[data-tooltip="data/keep.txt"][aria-current=true]').length, "explicit stash file wins");
        await page.click("Hide Stash List");
        if (page.all(".stash-list").length) throw Error("list still visible");
        await page.click("Show Stash List");
        const search = page.all('[aria-label="Filter stashes"]')[0];
        input(search, "absent-path");
        await page.until(() => page.all(".stashes-screen", "No stashes match").length, "no matches");
        if (page.button("Stash Actions")) throw Error("invisible stash still actionable");
        input(search, "note-14");
        await page.until(() => page.all(".stashes-screen .diff-toolbar", "+15").length, "15 new lines in older stash");
        page.all(".stash-list .card")[0].click();
        await page.until(() => page.all(".stash-files .file").length, "matching untracked files");
        const added = document.querySelector('.stash-files button[data-tooltip="examples/note-14.txt"] .file-line-counts');
        const total = document.querySelector(".stash-list .card .total .del");
        if (added?.textContent.trim() !== "+1" || total?.textContent !== "−0") throw Error("trim zero counts only in file rows");
        await page.until(() => page.all('.stashes-screen .section-head[aria-label="Untracked changes"]').length, "untracked diff loaded");
        if (page.all(".stashes-screen .section-head").length !== 1) throw Error("empty tracked group");
      });
      assert.equal(git(dir, "status", "--porcelain"), "");
    },
  },
  ...["Apply", "Pop", "Drop", "New Branch"].map((verb) => ({
    name: "stashes restore via " + verb,
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-${verb.replace(" ", "-")}`, 1);
      write(dir, "src/f1.txt", "saved draft\n");
      git(dir, "add", "src/f1.txt");
      git(dir, "stash", "push", "-m", "Saved draft");
      const before = git(dir, "rev-parse", "refs/stash");
      const app = await ctx.start(dir);
      await app.js(async (page, verb) => {
        await page.click("Stashes");
        await page.until(() => page.all(".stashes-screen .status.clean").length, "clean stash");
        await page.click("Stash Actions");
        const item = verb === "New Branch" ? "New Branch from Stash…" : verb + " Stash…";
        page.all('[role=menuitem]', item)[0].click();
        if (verb === "Apply") {
          (await page.until(() => page.all('[role=checkbox]', "Keep staged")[0], "Keep staged")).click();
          await page.until(() => page.all('[aria-label="Git command"]', "--index").length, "updated index option");
        } else if (verb === "New Branch") {
          const field = await page.until(() => page.all('input[aria-label=Name]')[0], "branch name");
          field.value = "draft";
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }
        await page.answer(verb === "New Branch" ? "Create Branch" : verb);
        await page.until(() => !page.all("[role=alertdialog]").length, "stash action completed");
        if (verb === "Drop") {
          await page.until(() => page.all(".stashes-screen", "No stashes").length, "empty list");
          (await page.until(() => page.all(".toast .undo")[0], "Undo")).click();
          await page.until(() => page.all(".stash-list .card", "Saved draft").length, "restored stash");
        }
      }, verb);
      assert.equal(git(dir, "stash", "list", "--format=%H"), ["Apply", "Drop"].includes(verb) ? before : "");
      assert.equal(git(dir, "branch", "--show-current"), verb === "New Branch" ? "draft" : "main");
      if (verb === "Drop") assert.equal(git(dir, "status", "--porcelain"), "");
      else {
        assert.equal(read(dir, "src/f1.txt"), "saved draft\n");
        if (verb === "Apply") assert.match(git(dir, "diff", "--cached"), /\+saved draft/);
      }
    },
  })),

  {
    name: "stashes remove selected files",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-remove`, 1);
      write(dir, "src/f1.txt", "modified\n");
      git(dir, "add", "src/f1.txt");
      write(dir, "src/new.txt", "added\n");
      write(dir, "src/other.txt", "unchecked\n");
      git(dir, "stash", "push", "-u", "-m", "Mixed draft");
      write(dir, "src/f1.txt", "newer\n");
      git(dir, "stash", "push", "-m", "Newer");
      write(dir, "src/f1.txt", "local staging\n");
      git(dir, "add", "src/f1.txt");
      write(dir, "src/f1.txt", "local editing\n");
      const before = git(dir, "stash", "list", "--format=%H %gs");
      const index = git(dir, "write-tree");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        (await page.until(() => page.all(".stash-list .card", "Mixed draft")[0], "older stash")).click();
        for (const path of ["src/f1.txt", "src/new.txt"]) {
          const label = "Select " + path + " for Apply, Export or Remove";
          (await page.until(() => page.all(`[aria-label="Files in Mixed draft"] [aria-label="${label}"]`)[0], label)).click();
          await page.paint();
        }
        await page.click("src/other.txt");
        await page.click("More actions for other.txt");
        await page.click("Remove from Stash…");
        const sheet = await page.until(() => page.all('[role=alertdialog]', "src/other.txt")[0], "single-file removal");
        if (sheet.querySelectorAll(".part-name").length !== 1) throw Error("file action used the checks");
        await page.answer("Cancel");
        const filter = page.all(".stash-files input").at(-1);
        filter.value = "new.txt";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        await page.click("Stash Actions");
        (await page.until(() => page.all('[role=menuitem]', "Remove 2 Selected Files from Stash…")[0], "remove selected")).click();
        await page.until(() => page.button("Remove 2 Files")?.disabled === false, "confirm removal");
        const paths = page.all('[role=alertdialog] .part-name').map(page.words).sort();
        if (paths.join() !== "src/f1.txt,src/new.txt") throw Error("unexpected removal: " + paths.join());
      });
      assert.equal(git(dir, "stash", "list", "--format=%H %gs"), before);
      await app.js(async (page) => {
        await page.answer("Remove 2 Files");
        await page.until(() => page.all(".toast .undo").length, "Undo removal");
        await page.until(() => page.all('.stash-files button[data-tooltip="src/other.txt"]').length
          && page.all('[aria-label="Stash diff"]', "other.txt").length, "remaining file of the same stash");
      });
      const after = git(dir, "stash", "list", "--format=%H %gs");
      assert.equal(after.split("\n")[0], before.split("\n")[0]);
      assert.notEqual(after, before);
      assert.equal(git(dir, "stash", "show", "-u", "--name-only", "stash@{1}"), "src/other.txt");
      assert.equal(git(dir, "write-tree"), index);
      assert.equal(read(dir, "src/f1.txt"), "local editing\n");
      await app.js(async (page) => {
        page.all(".toast .undo")[0].click();
        await page.until(() => page.all('[role=alertdialog]', "Undo").length || page.all('.stash-files button[data-tooltip="src/new.txt"]').length, "undo prompt or restore");
        if (page.all('[role=alertdialog]').length) await page.answer("Undo");
        await page.until(() => page.all('.stash-files button[data-tooltip="src/new.txt"]').length, "original stash restored");
        page.all('.stash-files [aria-label="Select all files for Apply, Export or Remove"]').at(-1).click();
        await page.paint();
        await page.click("Stash Actions");
        (await page.until(() => page.all('[role=menuitem]', "Remove 3 Selected Files from Stash…")[0], "remove all")).click();
        await page.until(() => page.all('[role=alertdialog]', "Drop the entire stash instead?").length, "explicit Drop");
        await page.answer("Cancel");
      });
      assert.equal(git(dir, "stash", "list", "--format=%H %gs"), before);
      assert.equal(git(dir, "write-tree"), index);
      assert.equal(read(dir, "src/f1.txt"), "local editing\n");
      await app.js(async (page) => {
        await page.click("More actions for other.txt");
        await page.click("Remove from Stash…");
        await page.until(() => page.button("Remove 1 File")?.disabled === false, "single-file confirmation");
        await page.answer("Remove 1 File");
        await page.until(() => page.all(".toast", "Removed 1 file").length, "one removed file");
        await page.until(() => !page.all('.stash-files button[data-tooltip="src/other.txt"]').length, "removed file gone");
        await page.click("Stash Actions");
        await page.until(() => page.all('[role=menuitem][aria-disabled=true]', "Remove Selected Files from Stash…")
          .some((item) => item.textContent.includes("Select files using the checkboxes")), "no stale checks on the rewritten stash");
        page.all('nav[aria-label="Sidebar"] .item', "Operation Log")[0].click();
        const step = await page.until(() => page.all('[aria-label="Operations"] button[aria-label^="Details for "]')[0], "removal in log");
        if (!page.all(".detail-panel").length) step.click();
        await page.until(() => page.all(".detail-panel", "only changes the stash list").length, "stash-only Undo");
        if (page.button("Compare with Now") || page.button("Browse Saved Files")) throw Error("Offered missing file snapshot");
      });
      assert.equal(git(dir, "stash", "show", "-u", "--name-only", "stash@{1}"), "src/f1.txt\nsrc/new.txt");
      assert.equal(git(dir, "write-tree"), index);
      assert.equal(read(dir, "src/f1.txt"), "local editing\n");
    },
  },
  {
    name: "stashes export selected files",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-export`, 1);
      write(dir, "src/f1.txt", "modified\n");
      write(dir, "src/new.txt", "added\n");
      write(dir, "src/other.txt", "unchecked\n");
      git(dir, "stash", "push", "-u", "-m", "Export draft");
      const before = git(dir, "rev-parse", "refs/stash");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        await page.until(() => page.all(".stashes-screen .status.clean").length, "clean stash");
        await page.click("Stash Actions");
        await page.until(() => page.all('[role=menuitem][aria-disabled=true]', "Export Selected Files as Patch…").length, "disabled export");
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.paint();
        for (const file of ["src/f1.txt", "src/new.txt"]) {
          await page.click("Select " + file + " for Apply, Export or Remove");
        }
        const filter = page.all(".stash-files input")[0];
        filter.value = "new.txt";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.all(".stash-files button.file").length === 1, "one hidden selection");
      });
      const selected = `${ctx.dir}/selected.patch`;
      const whole = `${ctx.dir}/whole.patch`;
      for (const [label, file, subject] of [
        ["Export 2 Selected Files as Patch…", selected, "2 selected files"],
        ["Export as Patch…", whole, "stash"],
      ]) {
        await app.js(async (page, label, file, subject) => {
          await page.click("Stash Actions");
          await page.saveAs(label, file);
          await page.until(() => page.all(".toast", "Saved a patch for " + subject).length, "patch saved");
        }, label, file, subject);
      }
      assert.equal(git(dir, "rev-parse", "refs/stash"), before);
      assert.equal(git(dir, "status", "--porcelain"), "");
      assert.match(git(dir, "apply", "--numstat", whole), /src\/other\.txt/);
      git(dir, "apply", selected);
      assert.equal(read(dir, "src/f1.txt"), "modified\n");
      assert.equal(read(dir, "src/new.txt"), "added\n");
      assert.doesNotMatch(git(dir, "status", "--porcelain", "-uall"), /other\.txt/);
    },
  },
  {
    name: "stashes action targets",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-actions`, 1);
      write(dir, "src/f1.txt", "old stash\n");
      git(dir, "stash", "push", "-m", "Earlier draft");
      write(dir, "src/f1.txt", "saved draft\n");
      git(dir, "add", "src/f1.txt");
      write(dir, "src/untracked.txt", "new file\n");
      git(dir, "stash", "push", "-u", "-m", "Latest draft");
      const before = git(dir, "stash", "list", "--format=%H %gs");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        await page.until(() => page.all(".stashes-screen .status.clean").length, "clean stash");
        await page.click("Stash Actions");
        const menu = await page.until(() => page.all('[role=menu]', "Latest draft")[0], "the displayed stash's menu");
        if (/Compare with Stash|Open Changes/.test(menu.textContent)) throw Error("unexpected stash commands");
        if (!menu.querySelector('[aria-disabled=true]')?.textContent.includes("Apply Selected Files")) throw Error("nothing selected");
      });
      await app.js(async (page) => {
        const action = async (label) => {
          const item = await page.until(() => page.all('[role=menuitem]', label)[0], label);
          item.click();
          await page.paint();
        };
        await action("Apply Stash…");
        await page.until(() => page.all('[role=checkbox]', "Keep staged").length, "Keep staged");
        await page.answer("Cancel");
        page.all(".stash-list .card")[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await action("Pop Stash…");
        await page.until(() => page.all('[role=alertdialog]', "Earlier draft").length, "confirm the clicked stash");
        await page.answer("Cancel");
        await page.click("Stash Actions");
        await action("Compare with Working Copy");
        await page.until(() => page.button("Back to Stash") && page.all('[aria-label="Stash diff"] .removed', "new file").length, "compare untracked content with disk");
        await page.click("Back to Stash");
        await page.until(() => page.button("More actions for f1.txt"), "file controls restored");
        const header = page.all(".stashes-screen .file-toggle")[0];
        header.focus();
        header.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
        await action("Apply This File…");
        const sheet = await page.until(() => page.all('[role=alertdialog]', "src/f1.txt")[0], "single-file confirmation");
        if (sheet.textContent.includes("src/untracked.txt")) throw Error("applying unrelated files");
        await page.answer("Cancel");
        await page.click("More actions for f1.txt");
        await page.until(() => page.all('[role=menuitem]', "Take Stashed Version…").length, "file menu from the toolbar");
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.paint();
        await page.click("Hide Stash List");
        await page.click("Show Stash List");
        await page.click("Hide Diff");
        await page.click("Show Diff");
      });
      assert.equal(git(dir, "status", "--porcelain"), "");
      assert.equal(git(dir, "stash", "list", "--format=%H %gs"), before);
      await app.js(async (page) => {
        const row = page.all('.stash-files button[data-tooltip="src/untracked.txt"]')[0];
        row.parentElement.querySelector('[role=checkbox]').click();
        await page.paint();
        const filter = page.all(".stash-files input")[0];
        filter.value = "f1";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        await page.click("Stash Actions");
        page.all('[role=menuitem]', "Apply 1 Selected File…")[0].click();
        await page.until(() => page.all('[role=alertdialog]', "src/untracked.txt").length, "confirmation includes the hidden file");
        await page.answer("Apply 1 File");
        await page.until(() => !page.all('[role=alertdialog]').length, "application finished");
      });
      assert.equal(git(dir, "status", "--porcelain"), "?? src/untracked.txt");
      assert.equal(git(dir, "stash", "list", "--format=%H %gs"), before);
    },
  },

  {
    name: "stashes inline navigation",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-navigation`, 1);
      for (const name of ["older", "newer"]) {
        write(dir, "src/f1.txt", `${name} tracked text\n`);
        write(dir, "src/notes.txt", `${name} notes\n`);
        git(dir, "stash", "push", "-u", "-m", `${name} draft`);
      }
      const before = git(dir, "stash", "list", "--format=%H %gs");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        const cards = () => page.all(".stash-list .card");
        await page.until(() => cards().length === 2, "the two stashes");
        const [latest, older] = cards();
        const files = (card) => document.getElementById(card.getAttribute("aria-controls"));
        const file = (card) => files(card)?.querySelector('button[data-tooltip="src/f1.txt"]');
        const diff = () => document.querySelector('[aria-label="Stash diff"]');
        const expanded = (el) => el.getAttribute("aria-expanded") === "true";
        const selected = (el) => el.getAttribute("aria-selected") === "true";
        const current = (el) => el.getAttribute("aria-current") === "true";
        const check = (ok, message) => { if (!ok) throw new Error(message); };
        const key = async (key, options = {}) => {
          document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
          await page.paint();
        };
        await page.until(() => file(latest) && diff()?.textContent.includes("newer tracked text"), "newest stash and files");
        check(expanded(latest) && !expanded(older) && selected(latest) && current(latest), "wrong initial selection");
        check(!page.all(".stash-list button", "All Changes").length, "duplicate All Changes action");
        const groups = () => page.all('[aria-label="Stash diff"] .diff-section-heading');
        await page.until(() => groups().length === 2, "tracked and untracked headings");
        check(groups().every((button) => button.textContent.includes("1")), "group file counts");
        const total = document.querySelector(".stashes-screen .diff-toolbar .diff-section-heading");
        check(total.textContent.includes("2") && total.querySelector(".file-line-counts"), "stash totals missing");
        const left = (el) => el.getBoundingClientRect().left;
        const origin = left(total.querySelector(".chevron"));
        check(groups().every((g) => Math.abs(left(g.querySelector(".chevron")) - origin) < 1)
          && [...diff().querySelectorAll(".bar")].every((bar) => Math.abs(left(bar) - origin) < 1),
          "stash headings must align with the diff file bars");
        const regular = (el) => getComputedStyle(el.querySelector(".path-name .file")).fontWeight === "400";
        for (const value of [false, true]) {
          await window.__TAURI_INTERNALS__.invoke("set_setting", { key: "oxbow.diff.boldFileNames", value });
          await page.until(() => regular(diff()) === !value, "stash diff follows Bold file names");
          check(regular(file(latest)), "Bold file names must not change the inline stash list");
        }
        const badges = (root) => [...root.querySelectorAll(".diff-list-badge")].map((badge) => badge.textContent.trim()).join("");
        check(badges(files(latest)) === "MU" && badges(diff()) === "MU", "untracked stash files must be labeled U");
        const search = files(latest).querySelector(".search-control").getBoundingClientRect();
        const filters = files(latest).querySelector('button[aria-label="File Filters"]');
        const first = file(latest).getBoundingClientRect();
        check(Math.abs(first.top - search.bottom - 1) < 1 && Math.abs(first.right - filters.getBoundingClientRect().right) < 1,
          "file rows and filter must share History spacing");
        filters.click();
        (await page.until(() => page.all("[role=menuitemcheckbox]", "Untracked")[0], "untracked filter")).click();
        await page.until(() => badges(files(latest)) === "U" && badges(diff()) === "MU", "filter leaves All Changes intact");
        await page.click("Reset All Filters");
        await page.until(() => badges(files(latest)) === "MU", "reset untracked filter");
        const thinFocus = (button, pseudo = null) => {
          const style = getComputedStyle(button, pseudo);
          return style.outlineStyle === "none" && style.boxShadow.includes("inset") && style.boxShadow.includes("0px 0px 0px 1px");
        };
        const ticks = (button) => getComputedStyle(button.parentElement, "::before").content !== "none";
        const capsule = latest.closest(".expanded-capsule.active");
        check(capsule?.contains(files(latest)) && getComputedStyle(capsule).borderRadius === "9px"
          && getComputedStyle(capsule).boxShadow.includes("inset"), "the card and files must share the History capsule");
        check(getComputedStyle(files(latest), "::before").content === "none", "unexpected separate file guide");
        check(!ticks(file(latest)) && file(latest).offsetHeight === 24, "wrong initial file row geometry");
        groups()[0].click();
        await page.paint();
        check(!expanded(groups()[0]) && expanded(groups()[1]), "folded the wrong section");
        total.click();
        await page.paint();
        check(groups().every((button) => !expanded(button)), "All Changes did not collapse both sections");
        total.click();
        await page.paint();
        check(groups().every(expanded), "All Changes did not expand both sections");
        file(latest).click();
        await page.paint();
        check(current(file(latest)) && document.activeElement === file(latest), "click must focus and open a file");
        check(ticks(file(latest)), "the open file needs highlighted ticks");
        const openRow = file(latest).parentElement;
        check(openRow.querySelector('[role=checkbox]') && getComputedStyle(openRow).borderRadius === "7px"
          && getComputedStyle(openRow).boxShadow.includes("inset"),
          "the open file and checkbox must share the History selection");
        check(!thinFocus(file(latest), "::after"), "the file button must not add a second focus ring");
        await key("ArrowDown");
        const group = files(latest).querySelector('button[data-tooltip="Untracked"]');
        check(document.activeElement === group && expanded(group), "group missing in arrow navigation");
        check(thinFocus(group.parentElement, "::after") && current(file(latest)), "group focus must preserve the open file");
        await key(" ");
        await key(" ", { repeat: true });
        check(!expanded(group), "repeated Space toggled the group");
        await key("ArrowDown");
        check(document.activeElement === older && selected(latest), "arrow to a card changed the selection");
        check(thinFocus(older), "card needs the thin History focus ring");
        await key(" ");
        await page.until(() => file(older), "older file");
        check(expanded(older) && selected(latest) && current(file(latest)), "expansion changed the active file");
        await key("Enter");
        check(!expanded(older) && selected(older) && current(file(latest)), "card activation lost the other diff");
        await key("ArrowRight");
        await key("ArrowRight");
        check(document.activeElement === file(older), "Right did not enter the file list");
        check(thinFocus(file(older).parentElement, "::after"), "keyboard navigation needs the thin History focus ring");
        await key(" ", { shiftKey: true });
        const checked = (el) => el.parentElement.querySelector('[role=checkbox]').getAttribute("aria-checked");
        check(checked(file(older)) === "true" && checked(file(latest)) === "false" && current(file(latest)), "selection leaked across stashes");
        check(ticks(file(latest)) && !ticks(file(older)), "checking a file moved the highlighted ticks");
        const filter = files(older).querySelector("input");
        const selectAll = filter.closest(".tools").querySelector('[role=checkbox]');
        check(selectAll.getAttribute("aria-checked") === "mixed", "missing mixed selection");
        filter.value = "notes";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        check(!file(older) && !files(latest).querySelector("input").value, "per-stash filter leaked");
        selectAll.click();
        await page.paint();
        check(selectAll.getAttribute("aria-checked") === "true" && current(file(latest)), "filtered selection changed the other stash");
        await key("Escape");
        check(filter.value === "" && selectAll.getAttribute("aria-checked") === "true", "filter clearing lost checks");
        check(checked(file(older)) === "true", "a hidden pick was lost");
        const notes = files(older).querySelector('button[data-tooltip="src/notes.txt"]');
        const untracked = files(older).querySelector('button[data-tooltip="Untracked"]');
        untracked.parentElement.querySelector('[role=checkbox]').click();
        await page.paint();
        check(document.activeElement === untracked && expanded(untracked) && checked(notes) === "false"
          && checked(file(older)) === "true" && current(file(latest)), "Untracked selection changed focus, expansion or tracked files");
        await key("ArrowRight");
        await key(" ");
        await page.until(() => current(notes) && diff().textContent.includes("older notes"), "Space opened the untracked file");
        check(document.activeElement === notes && checked(notes) === "false", "Space moved focus or marked the file");
        file(older).focus();
        await key("Enter");
        await page.until(() => document.activeElement === diff() && diff().textContent.includes("older tracked text"), "older version in the focused diff");
        check(current(file(older)) && !current(file(latest)), "identical paths shared a selection");
        check(ticks(file(older)) && !ticks(file(latest)), "the highlight stayed on the previous stash");
        latest.focus();
        await key("Tab");
        const opener = document.activeElement;
        check(opener.matches("button.open-changes") && getComputedStyle(opener).opacity === "1", "Open Changes missing on Tab");
        await key("Tab", { shiftKey: true });
        check(document.activeElement === latest, "Shift+Tab did not return to the card");
        opener.click();
        await page.until(() => current(latest) && diff().textContent.includes("newer notes"), "the whole stash");
        check(expanded(latest) && expanded(older), "Open Changes collapsed a list");
        check(!ticks(file(older)) && !ticks(file(latest)), "All Changes kept the file highlight");
        await page.click("Collapse All File Lists");
        check(!expanded(older) && !expanded(latest) && selected(latest) && current(latest), "Collapse All changed the diff");
      });
      assert.equal(git(dir, "stash", "list", "--format=%H %gs"), before);
      assert.equal(git(dir, "status", "--porcelain"), "");
    },
  },
  {
    name: "stashes delayed navigation",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-delayed`, 1);
      git(dir, "switch", "-c", "feature/restore-the-correct-checkout-after-a-delayed-response");
      for (const name of ["Oldest", "Middle", "Latest"]) {
        write(dir, "src/f1.txt", name + " version\n");
        write(dir, "new.txt", name + " extra\n");
        git(dir, "stash", "push", "-u", "-m", name);
      }
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        const diff = (text) => page.all('[aria-label="Stash diff"] .code', text).length;
        await page.until(() => diff("Latest version"), "first stash");
        const [first, second] = page.all(".stash-list .card");
        const show = (card) => card.closest("[data-stash]").querySelector(".open-changes").click();
        const files = (card) => document.getElementById(card.getAttribute("aria-controls"));
        second.click();
        await page.until(() => files(second)?.querySelector(".file"), "both lists open");
        // Delay the real second response. The active target can change twice before it arrives.
        const callbacks = window.__TAURI_INTERNALS__.callbacks;
        const rawFetch = window.fetch;
        const stringify = JSON.stringify;
        let release, blocked;
        function hold(cmd, id) {
          if (blocked || cmd !== "commit_diff_page") return;
          const callback = callbacks.get(id);
          if (!callback) return;
          blocked = true;
          callbacks.set(id, (result) => { release = () => callback(result); });
        }
        try {
          window.fetch = (input, init) => {
            const id = init?.headers?.get?.("Tauri-Callback");
            if (id != null) hold(String(input).split("/").at(-1), Number(id));
            return rawFetch.call(window, input, init);
          };
          JSON.stringify = (value, ...args) => {
            if (value?.options?.customProtocolIpcBlocked) hold(value.cmd, value.callback);
            return stringify(value, ...args);
          };
          show(second);
          await page.until(() => release && page.all(".detail", "Loading changes").length, "held second diff");
          show(first);
          await page.until(() => diff("Latest version"), "returned to first stash");
        } finally {
          window.fetch = rawFetch;
          JSON.stringify = stringify;
          release?.();
        }
        await page.paint();
        if (!diff("Latest version") || diff("Middle version")) throw Error("late response overwrote the current stash");
        show(second);
        await page.until(() => diff("Middle extra"), "second diff");
        const mac = navigator.platform.startsWith("Mac");
        const step = async (forward) => {
          const key = mac ? (forward ? "ArrowRight" : "ArrowLeft") : (forward ? "PageDown" : "PageUp");
          document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
            key, code: key, bubbles: true, cancelable: true, metaKey: mac, altKey: mac, ctrlKey: !mac,
          }));
          await page.paint();
        };
        const current = () => files(second)?.querySelector('button[aria-current="true"]')?.dataset.tooltip;
        await step(true);
        await page.until(() => current() === "src/f1.txt" && diff("Middle version"), "next file in the second stash");
        await step(true);
        await page.until(() => current() === "new.txt" && diff("Middle extra"), "second untracked file");
        await step(false);
        await page.until(() => current() === "src/f1.txt" && diff("Middle version"), "previous file");
        if (files(first).querySelector('button[aria-current="true"]')) throw Error("wrong list advanced");
        await page.click("Hide Stash List");
        await step(true);
        if (!diff("Middle version") || diff("Middle extra")) throw Error("hidden list advanced");
        await page.click("Show Stash List");
        second.click();
        await page.paint();
        await step(true);
        if (!diff("Middle version") || diff("Middle extra")) throw Error("closed list advanced");
        second.click();
        await page.paint();
        const input = files(second).querySelector("input");
        input.value = "absent";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => diff("Middle extra") && diff("Middle version"), "empty filter restores the overview");
        await step(true);
        if (!diff("Middle extra") || !diff("Middle version")) throw Error("empty list advanced");
      });
    },
  },
  {
    name: "stashes Pop with a conflict keeps the stash",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-conflict`, 1);
      write(dir, "src/f1.txt", "incoming\n");
      git(dir, "stash", "push", "-m", "Incoming draft");
      write(dir, "src/f1.txt", "current\n");
      git(dir, "commit", "-qam", "New base");
      const id = git(dir, "rev-parse", "refs/stash");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        await page.until(() => page.all(".stashes-screen .warn", "1 conflict").length, "predicted conflict");
        await page.click("Stash Actions");
        page.all('[role=menuitem]', "Pop Stash…")[0].click();
        await page.until(() => page.all('[role=alertdialog]', "src/f1.txt").length, "named conflict");
        await page.answer("Pop and Resolve…");
        await page.until(() => !page.all("[role=alertdialog]").length && page.button("Undo Apply"), "conflict resolution");
      });
      assert.equal(git(dir, "rev-parse", "refs/stash"), id);
      assert.match(git(dir, "ls-files", "-u"), /src\/f1.txt/);
      assert.equal(git(dir, "show", ":2:src/f1.txt"), "current");
      assert.equal(git(dir, "show", ":3:src/f1.txt"), "incoming");
      await app.js(async (page) => {
        await page.act("Undo Apply");
        await page.until(() => !page.button("Undo Apply") && !page.all("[role=alertdialog]").length, "abort conflicted Pop");
      });
      assert.equal(git(dir, "status", "--porcelain"), "");
      assert.equal(git(dir, "rev-parse", "refs/stash"), id);
    },
  },
  {
    name: "stashes across tabs and restart",
    async run(ctx) {
      const first = repo(`${ctx.dir}/drafts`, 1);
      const other = repo(`${ctx.dir}/elsewhere`, 1);
      write(first, "src/f1.txt", "first draft\n");
      git(first, "stash", "push", "-m", "My draft");
      const original = await ctx.start(first);
      await original.js(async (page, first, other) => {
        await page.click("Stashes");
        await page.until(() => page.all(".stash-files .file").length, "draft files");
        await page.click("File list view");
        await page.click("View as Tree");
        await page.until(() => page.all('.stash-files button[data-tooltip="src"]').length, "tree mode");
        localStorage.setItem("oxbow.repoTabs.layout", JSON.stringify({ paths: [first, other], active: first }));
      }, first, other);
      const restarted = await ctx.start(first);
      await restarted.js(async (page, first, other) => {
        const select = async (path) => {
          (await page.until(() => page.all(".tab-button").find((el) => el.dataset.tabPath === path), path)).click();
          await page.until(() => page.all(".tab-button[aria-current=true]").some((el) => el.dataset.tabPath === path), "active repository");
        };
        await page.click("Stashes");
        await page.until(() => page.all('.stash-files button[data-tooltip="src"]').length, "tree restored after restart");
        await page.click("Hide Diff");
        await select(other);
        await page.click("Stashes");
        await page.until(() => page.all(".stashes-screen", "No stashes").length, "empty second repository");
        await select(first);
        await page.until(() => page.button("Show Diff"), "hidden diff preserved");
        await page.click("Show Diff");
        await page.until(() => page.all(".detail .code", "first draft").length, "original diff restored");
        await page.click("File list view");
        await page.click("View as List");
      }, first, other);
    },
  },
  {
    name: "stashes load nearby cards and keep their position during resize",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-window`, 1);
      const base = git(dir, "rev-parse", "HEAD");
      write(dir, "src/f1.txt", "a change\n");
      git(dir, "add", "src");
      const tree = git(dir, "write-tree");
      const index = git(dir, "commit-tree", tree, "-p", base, "-m", "index on main");
      write(dir, "only-oldest.txt", "specific to the first stash\n");
      git(dir, "add", "only-oldest.txt");
      const oldest = git(dir, "write-tree");
      git(dir, "read-tree", base);
      for (let i = 0; i < 54; i++) {
        const name = "On main: Window " + i;
        const id = git(dir, "commit-tree", i ? tree : oldest, "-p", base, "-p", index, "-m", name);
        git(dir, "update-ref", "--create-reflog", "-m", name, "refs/stash", id);
      }
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        const cards = () => page.all(".stash-list .card");
        await page.until(() => cards().length === 54 && cards()[2].querySelector(".total"), "nearby cards counted");
        const list = cards()[0].closest(".stash-list");
        cards()[1].click();
        cards()[2].click();
        await page.until(() => list.querySelectorAll(".stash-files button.file").length >= 3, "three lists expanded");
        if (cards().at(-1).querySelector(".total")) throw Error("Offscreen stash already counted");
        for (let i = 0; i < 16; i++) list.scrollTop = cards()[i * 2].parentElement.parentElement.offsetTop;
        const card = cards()[30];
        await page.until(() => card.querySelector(".total"), "new viewport counted");
        await page.paint();
        const top = card.getBoundingClientRect().top;
        const panel = list.closest(".list");
        const style = panel.style.cssText;
        try {
          for (const width of [330, 400, 350]) {
            panel.style.flex = "0 0 " + width + "px";
            await page.paint();
            await page.paint();
            if (Math.abs(card.getBoundingClientRect().top - top) > 1) throw Error("Resizing lost the stash anchor");
          }
        } finally {
          panel.style.cssText = style;
        }
        const filter = document.querySelector('[aria-label="Filter stashes"]');
        filter.value = "ONLY-OLDEST";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => cards().length === 1 && page.words(cards()[0]).includes("2 files"), "path search can find an unloaded stash");
        await page.click("History");
        await page.until(() => !page.all(".stash-list").length, "stash view left");
      });
    },
  },
  {
    name: "stashes stopped reads and retry after a page error",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-retry`, 1);
      for (let i = 0; i < 10; i++) write(dir, `src/part-${i}.txt`, "line\n".repeat(2200));
      git(dir, "add", "src");
      write(dir, "extra.txt", "extra\n");
      git(dir, "stash", "push", "-u", "-m", "Retry reads");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        // Deliver a backend stop before the component is torn down. On the next
        // visit fail the initial read, then the jump past unread tracked pages.
        const callbacks = window.__TAURI_INTERNALS__.callbacks;
        const fetch = window.fetch, stringify = JSON.stringify;
        const failures = new Map([["commit_detail", "stopped"], ["stash_check", "stopped"]]);
        const delivered = new Set();
        function intercept(cmd, id, error) {
          const message = failures.get(cmd);
          const reject = callbacks.get(error);
          if (!message || !reject || !callbacks.has(id)) return;
          failures.delete(cmd);
          callbacks.set(id, () => {
            delivered.add(cmd);
            reject(message);
          });
        }
        try {
          window.fetch = (input, init) => {
            const h = init?.headers;
            if (h?.get) intercept(String(input).split("/").at(-1), Number(h.get("Tauri-Callback")), Number(h.get("Tauri-Error")));
            return fetch.call(window, input, init);
          };
          JSON.stringify = (value, ...args) => {
            if (value?.options?.customProtocolIpcBlocked) intercept(value.cmd, value.callback, value.error);
            return stringify(value, ...args);
          };
          await page.click("Stashes");
          await page.until(() => delivered.size === 2, "stopped card and conflict check");
          await page.paint();
          if (page.all(".stashes-screen [role=alert]").length || page.button("Retry")) throw Error("Cancellation showed an error");
          await page.click("History");
          failures.set("commit_diff_page", "Test initial failure");
          await page.click("Stashes");
          await page.until(() => page.all(".detail [role=alert]", "Test initial failure").length, "initial error");
          await page.click("Retry");
          const tracked = () => document.querySelector('[aria-label="Tracked changes"]')?.parentElement;
          // DiffView automatically fetches up to eight folded headers. Let that
          // finish so the next failure belongs to the jump, not to prefetch.
          await page.until(() => tracked()?.querySelectorAll("[data-path]").length >= 8
            && tracked().querySelector(".more") && page.button("Untracked 1"), "paged stash after reopening");
          const before = tracked().querySelectorAll("[data-path]").length;
          failures.set("commit_diff_page", "Test page failure");
          await page.click("Untracked 1");
          await page.until(() => page.all(".detail [role=alert]", "Test page failure").length, "page error");
          await page.click("Retry");
          await page.until(() => document.querySelector('.detail [data-path="extra.txt"]'), "retried untracked page");
          if (tracked().querySelectorAll("[data-path]").length !== before) throw Error("Retry loaded intervening tracked files");
        } finally {
          window.fetch = fetch;
          JSON.stringify = stringify;
        }
      });
    },
  },
  {
    name: "stashes page jumps, submodules and tooltip dismissal",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-paging`, 1);
      const base = git(dir, "rev-parse", "HEAD");
      for (let i = 0; i < 10; i++) write(dir, `src/part-${i}.txt`, "line\n".repeat(2200));
      git(dir, "add", "src");
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${base},module`);
      const tree = git(dir, "write-tree");
      const index = git(dir, "commit-tree", tree, "-p", base, "-m", "index on main");
      git(dir, "read-tree", "--empty");
      write(dir, "untracked.txt", "extra\n");
      git(dir, "add", "untracked.txt");
      const extra = git(dir, "commit-tree", git(dir, "write-tree"), "-m", "untracked files on main");
      const stash = git(dir, "commit-tree", tree, "-p", base, "-p", index, "-p", extra, "-m", "On main: Paging");
      git(dir, "stash", "store", "-m", "On main: Paging", stash);
      git(dir, "read-tree", base);
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        const box = await page.until(() => document.querySelector('.stash-files button[data-tooltip="module"]')?.parentElement.querySelector(".tick"), "gitlink");
        if (!box.disabled) throw Error("Submodule can be selected");
        page.all(".stash-files .tick")[0].click();
        await page.click("Stash Actions");
        const menu = () => page.all('[role="menu"][aria-label="Stash Actions"]')[0];
        await page.until(() => menu() && page.words(menu()).includes("Apply 11 Selected Files"), "group skips submodule");
        const item = menu().querySelector('[role="menuitem"]');
        item.dispatchEvent(new Event("pointerover"));
        await page.until(() => page.all('[role="tooltip"]').length, "action tooltip");
        const escape = () => item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        if (escape() || !menu() || page.all('[role="tooltip"]').length) throw Error("First Escape should only dismiss the tooltip");
        escape();
        await page.until(() => !menu(), "second Escape closes menu");
        const section = name => page.all(`[aria-label="${name} changes"]`)[0]?.parentElement;
        await page.until(() => section("Tracked")?.querySelector(".more"), "tracked files span several pages");
        const loaded = () => section("Tracked").querySelectorAll("[data-path]").length;
        const before = loaded();
        await page.click("Untracked 1");
        await page.until(() => section("Untracked")?.querySelector('[data-path="untracked.txt"]'), "jump loads untracked");
        if (!before || before !== loaded() || before >= 11) throw Error("Jump loaded intervening tracked pages");
        await page.click("Stash Actions");
        await page.click("Compare with Working Copy");
        await page.until(() => page.button("Back to Stash") && page.all(".detail .diff-toolbar .file-line-counts").length, "comparison totals");
      });
    },
  },
  {
    name: "stashes virtual rows",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stash-virtual`, 1);
      for (const n of [1600, 301]) {
        for (let i = 1; i <= n; i++) write(dir, `src/f${String(i).padStart(4, "0")}.txt`, "draft\n");
        git(dir, "add", "src");
        git(dir, "stash", "push", "-m", `${n} files`);
      }
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Stashes");
        const list = await page.until(() => document.querySelector(".stash-list .stash-files .file")?.closest(".stash-list"), "first file");
        const [first, last] = list.querySelectorAll(".card");
        const key = async (key) => {
          document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
          await page.paint();
        };
        const at = (title) => document.activeElement.dataset.tooltip === title;
        last.focus();
        await key("ArrowUp");
        await page.until(() => at("src/f0301.txt"), "last of 301 files");
        await key("ArrowDown");
        await key("ArrowRight");
        await page.until(() => last.closest("[data-stash]").querySelector(".history-file-rows"), "second virtual block");
        await key("End");
        await page.until(() => at("src/f1600.txt"), "last of 1600 files");
        if (list.querySelectorAll("[data-history-file-key]").length > 120) throw new Error("Too many files mounted");
        await key(" ");
        const block = last.closest("[data-stash]");
        const field = block.querySelector("input");
        field.focus();
        field.value = "f0001";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => !block.querySelector(".file[aria-current=true]") && last.matches("[aria-current=true]"), "stash overview");
        await key("Escape");
        await page.paint();
        const restored = await page.until(() => block.querySelector('button[data-tooltip="src/f1600.txt"][aria-current=true]'), "last stash file restored");
        await page.paint();
        if (!restored.isConnected || document.activeElement !== field || list.querySelectorAll("[data-history-file-key]").length > 120)
          throw Error("Clearing the stash filter lost focus or disabled virtualization");
        restored.focus();
        await key("PageUp");
        if (at("src/f1600.txt") || !document.activeElement.matches("[data-file-focus]")) throw new Error("PageUp missed the files");
        await key("Home");
        if (document.activeElement !== first) throw new Error("Home missed the newest card");
        await page.click("File list view");
        await page.click("View as Tree");
        last.focus();
        await key("End");
        await page.until(() => at("src/f1600.txt"), "last tree leaf");
        await key("ArrowLeft");
        await page.until(() => at("src"), "off-screen parent folder");
        const folder = document.activeElement;
        const checkbox = folder.parentElement.querySelector('[role=checkbox]');
        checkbox.click();
        await page.paint();
        if (document.activeElement !== folder || checkbox.getAttribute("aria-checked") !== "true"
          || folder.getAttribute("aria-expanded") !== "true") throw new Error("Checking the folder toggled it or lost focus");
        await key("ArrowRight");
        await page.until(() => at("src/f0001.txt"), "first child");
        await key("End");
        const end = document.activeElement.getBoundingClientRect().top;
        first.click();
        await page.paint();
        await page.until(() => {
          const leaf = list.querySelector('button[data-tooltip="src/f1600.txt"]');
          return leaf && Math.abs(leaf.getBoundingClientRect().top - end) < 2;
        }, "anchored file after collapse above");
        first.click();
        await page.until(() => {
          const leaf = list.querySelector('button[data-tooltip="src/f1600.txt"]');
          return first.getAttribute("aria-expanded") === "true" && leaf && Math.abs(leaf.getBoundingClientRect().top - end) < 2;
        }, "anchored file after expanding the list above");
        first.dispatchEvent(new KeyboardEvent("keydown", { key: " ", repeat: true, bubbles: true, cancelable: true }));
        await page.paint();
        if (first.getAttribute("aria-expanded") !== "true") throw Error("held Space collapsed the list");
        await page.click("File list view");
        await page.click("View as List");
      });
    },
  },
];
