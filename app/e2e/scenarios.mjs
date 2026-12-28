// The acceptance scenarios: each starts the real app on fixtures of its own and checks what
// docs/testing/acceptance.md says, with real git underneath. `run(ctx)` throws on a failure and may give
// back a note (a time measured, which way the app went) for the line printed.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { exerciseRepositoryTabQueue } from "./repoTabQueue.mjs";
import { exerciseRepositoryProjects } from "./repoProjects.mjs";
import commitSearch from "./browse-commit-search.mjs";
import cloneExisting from "./clone-existing.mjs";
import { commitTemplateScenarios } from "./commitTemplate.mjs";
import { stashScenarios } from "./stashes.mjs";
import { reviewFileScenarios } from "./reviewFiles.mjs";
import { stashWidthScenarios } from "./stashWidths.mjs";
import { operationLogScenarios, savedFilesScenario, standaloneFiles } from "./operationLog.mjs";
import customComparison from "./custom-comparison.mjs";
import favorites from "./favorites.mjs";
import fileHistoryCompare from "./file-history-compare.mjs";
import themes from "./themes.mjs";
import { bareGit, git, read, rebaseInConflict, repo, submodulesOneFails, withWorktree, write } from "./fixtures.mjs";

/** Waits until `test()` gives something truthy, and gives it back. */
async function eventually(test, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Waits until the window shows `text` and gives the milliseconds it took. */
const shows = (app, text, ms = 10_000) => app.js((page, text, ms) => page.timed(() => {}, () => page.words(document.body).includes(text), ms), text, ms);

const oneChangedFile = (app) => app.js((page) => page.until(
  () => page.all('header .trail button[aria-label="1 file"]').length > 0, "one changed file",
));

/** The words of the screen, for assertions on what it says. */
const screen = (app) => app.js(async (page) => page.words(document.body));

/** Opens the Conflicts screen if needed and gives the conflicted files' rows. */
const conflictFiles = (app, n) =>
  app.js(
    async (page, n) => {
      // Continue can keep the screen mounted while the next step loads its new files.
      const rows = () => page.all(".conflicts button[data-path]").filter(b => !page.words(b).endsWith(" Staged"));
      await page.until(() => {
        if (!document.querySelector(".conflicts .files")) page.button("Resolve Conflicts")?.click();
        else if (!page.all(".conflicts .files").length) page.button("Show files")?.click();
        return rows().length >= n && page.all(".conflicts nav[aria-label='File conflicts'] strong").length;
      }, "the conflicted files");
      await page.sleep(300);
      return rows().map(page.words);
    },
    n,
  );

const openConflict = (app, name) =>
  app.js(async (page, name) => {
    if (!page.all(".conflicts .files").length) await page.click("Show files");
    page.all(".conflicts button[data-path]:not([aria-disabled])", name)[0].click();
    await page.until(() => document.querySelector(".conflicts nav[aria-label='File conflicts'] strong")?.dataset.tooltip === name, name);
    await page.paint();
  }, name);

/** Shows the changed file `name` in Changes. */
const openChanged = (app, name, action = "Stage Hunk") =>
  app.js(async (page, { name, action }) => {
    await page.until(() => page.button("Changes")?.disabled === false, "working copy is ready");
    await page.click("Changes");
    (await page.until(() => page.all("button.name", name)[0], name)).click();
    await page.until(() => page.button(action), "its diff");
  }, { name, action });

async function exerciseFileGroupFocus(page) {
  await page.click("Changes");
  const unstaged = await page.until(() => page.all('[data-drop="unstaged"] button.name', "f1.txt")[0], "the last unstaged file");
  const stagedHeading = await page.until(() => page.all('[data-drop="staged"] button.gname')[0], "the Staged heading");
  const staged = await page.until(() => page.all('[data-drop="staged"] button.name', "f2.txt")[0], "the first staged file");
  const selection = () => [...document.querySelectorAll('[aria-label="Working copy"] [data-file-focus][aria-current="true"]')];
  const selected = selection();
  unstaged.focus();
  for (const [key, expected] of [
    ["ArrowDown", stagedHeading], ["ArrowDown", staged], ["ArrowUp", stagedHeading], ["ArrowUp", unstaged],
  ]) {
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await page.until(() => document.activeElement === expected, `focus on ${page.words(expected)}`);
  }
  const after = selection();
  if (after.length !== selected.length || after.some((item, index) => item !== selected[index])) {
    throw new Error("moving between groups changed the selected diff");
  }
}

export const SCENARIOS = [
  {
    name: "Commit Summary shares the file list mode and copies the full snapshot",
    async run(ctx) {
      const dir = repo(path.join(ctx.dir, "summary"), 2);
      git(dir, "mv", "src/f1.txt", "src/new.txt");
      git(dir, "rm", "src/f2.txt");
      for (const file of ["lib/one.ts", "lib/two.ts", "lib/three.ts"]) write(dir, file, file + "\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Summary changes");
      const app = await ctx.start(dir);
      const main = await app.window();
      await app.js(async page => {
        await page.click("File list view");
        page.button("View as Tree").click();
        if (localStorage.getItem("oxbow.changes.folders") !== "true") throw Error("Tree was not saved synchronously");
        await page.paint();
        const row = await page.until(() => page.all('.history [role=treeitem]', "Summary changes")[0]);
        if (row.ariaExpanded !== "true") row.click();
        await page.until(() => page.all(".head-title", "Summary changes").length && page.button("Summary")?.disabled === false, "commit details");
        await page.click("Summary");
      });
      const handles = await eventually(async () => (await app.windows()).length === 2 && await app.windows(), "the Summary window");
      const summary = handles.find(handle => handle !== main);
      await app.switchTo(summary);
      await app.js(async page => {
        const root = await page.until(() => document.querySelector('[data-file-list="summary"]'), "standalone summary");
        const filter = root.querySelector("input");
        if (!filter) throw Error("Five files across groups require a visible filter");
        const leaf = () => root.querySelector('[data-path="src/new.txt"]');
        await page.until(() => leaf()?.closest(".tree-row"), "initial Tree from History");
        const copies = [];
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => copies.push(text) } });
        try {
          await page.click("Copy Summary");
          filter.value = " F1.TXT ";
          filter.dispatchEvent(new Event("input", { bubbles: true }));
          await page.until(() => root.querySelectorAll("[data-path]").length === 1 && leaf(), "old path");
          if (leaf().dataset.tooltip !== "src/f1.txt → src/new.txt" || !page.words(root).includes("Modified") ||
            page.words(leaf().querySelector(".diff-list-badge")) !== "R") throw Error("Rename identity or status");
          await page.click("File list view");
          await page.click("View as List");
          await page.until(() => leaf() && !leaf().closest(".tree-row"), "flat list");
          const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
          root.querySelector(".group-toggle").focus();
          key("ArrowDown");
          await page.until(() => document.activeElement === leaf(), "keyboard focus");
          key(" ");
          await page.until(() => leaf().ariaCurrent === "true", "selection");
          await page.click("Copy Summary");
          if (filter.value !== " F1.TXT " || copies.length !== 2 || copies[0] !== copies[1] ||
            !copies[1].includes("src/new.txt  (Renamed from src/f1.txt)") || !copies[1].includes("Deleted\nsrc/f2.txt") ||
            !copies[1].includes("lib/three.ts")) throw Error("Copy Summary must retain all groups");
        } finally {
          delete navigator.clipboard;
        }
      });
      await app.switchTo(main);
      await app.js(async page => {
        await page.click("File list view");
        await page.until(() => page.button("View as List")?.getAttribute("aria-checked") === "true", "mode from summary");
        if (localStorage.getItem("oxbow.changes.folders") !== "false") throw Error("Summary mode was not saved");
        await page.click("View as Tree");
      });
      await app.switchTo(summary);
      await app.js(async page => {
        await page.until(() => page.all('.tree-row [data-path="src/new.txt"][aria-current=true]').length, "selection in Tree");
        const input = document.querySelector('[data-file-list="summary"] input');
        if (!input.value) throw Error("Lost filter on mode change");
        input.focus();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => !input.value && page.all("[data-path]").length === 5, "clear filter");
        input.value = "no matches";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.all("[role=status]", "No files match").length, "no matches");
      });
      await app.switchTo(main);
      await app.js(async page => {
        const row = page.all(".history [role=treeitem]", "Commit 2")[0];
        row.click();
        (await page.until(() => document.getElementById(row.getAttribute("aria-controls"))?.querySelector('[data-tooltip="src/f2.txt"]'), "second commit file")).click();
        await page.until(() => page.all(".head-title", "Commit 2").length && page.button("Summary")?.disabled === false, "second commit");
        await page.click("Summary");
      });
      await app.switchTo(summary);
      await app.js(async page => {
        const list = await page.until(() => page.all("h1", "Commit 2").length && document.querySelector('[data-file-list="summary"]'), "updated small summary");
        const field = list.querySelector('input[aria-label="Filter files"]');
        if (!field || field.value || !field.closest(".tools").querySelector('[aria-label="File list view"]'))
          throw Error("The new summary needs an empty filter next to the view menu");
      });
      await app.switchTo(main);
    },
  },
  {
    name: "Local History keeps the exact saved version across filtering and folder changes",
    async run(ctx) {
      const dir = repo(ctx.dir + "/versions", 1);
      const noon = new Date();
      noon.setDate(noon.getDate() - 1);
      noon.setHours(12, 0, 0, 0);
      const entries = ["older save", "newer save"].map((text, i) => {
        const at = noon.getTime() + i * 60_000;
        const id = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: text, encoding: "utf8" }).trim();
        return { at, since: at, path: "src/removed.txt", id, size: text.length };
      });
      write(dir, `.git/oxbow/local-history/${Math.floor(noon.getTime() / 86400000)}.jsonl`,
        entries.map(entry => JSON.stringify(entry) + "\n").join(""));
      const app = await ctx.start(dir);
      await app.js(async page => {
        await page.click("Local History");
        const root = await page.until(() => document.querySelector('[data-file-list="local"]'), "saved file list");
        const rows = () => [...root.querySelectorAll('button[data-tooltip="src/removed.txt"]')];
        const selected = () => root.querySelector('[aria-current=true]');
        const detail = () => page.words(document.querySelector('[aria-label="Saved version"]'));
        const key = (node, key) => node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        await page.until(() => rows().length === 2 && detail().includes("newer save"), "two versions");
        if (!page.words(root).includes("Yesterday") || rows().some(row => !page.words(row).includes("deleted"))) throw Error("missing deletion or day");
        rows()[0].click();
        key(rows()[0], "ArrowDown");
        await page.until(() => document.activeElement === rows()[1], "focus moves to the earlier save");
        if (selected() !== rows()[0]) throw Error("moving focus replaced the diff");
        key(rows()[1], "Enter");
        await page.until(() => detail().includes("older save") && !detail().includes("newer save"), "older version");
        const id = selected().dataset.fileFocus;
        const input = await page.openSmallFileFilter(root);
        input.value = "missing";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => !rows().length && detail().includes("Pick a version"), "hidden selection");
        key(input, "Escape");
        await page.until(() => selected()?.dataset.fileFocus === id, "restored version");
        key(input, "ArrowDown");
        await page.until(() => document.activeElement === rows()[0], "focus from filter");
        if (selected() !== rows()[1]) throw Error("focus changed the saved version");
        for (const [i, mode] of ["Tree", "List", "Tree"].entries()) {
          root.querySelector('[aria-label="File list view"]').click();
          await page.click("View as " + mode);
          await page.until(() => rows()[1]?.dataset.fileFocus === id && selected() === rows()[1], mode);
          if (!!root.querySelector(".folder-name") !== (mode === "Tree")) throw Error("wrong view");
          if (i === 0) {
            root.querySelector(".folder-name").click();
            await page.until(() => !rows().length, "collapsed day folder");
          }
        }
        const menu = () => rows()[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        menu();
        await page.click("Compare with Current File");
        await page.until(() => detail().includes("isn’t on disk") && detail().includes("older save") &&
          !detail().includes("newer save") && selected().dataset.fileFocus === id, "compare older save");
        menu();
        await page.click("Restore This Version…");
        await page.answer("Restore");
      });
      await eventually(() => fs.existsSync(path.join(dir, entries[0].path)), "restored file");
      assert.equal(read(dir, entries[0].path), "older save");
    },
  },
  {
    name: "Quick Open ranks fuzzy hits, opens visible rows and scopes matching LFS files",
    async run(ctx) {
      const dir = repo(ctx.dir + "/quick", 1);
      write(dir, "alpha/long-other-zebra-x.txt", "second\n");
      write(dir, "zoo/ozone-x.txt", "first\n");
      write(dir, "assets/ozone-x.art", "art\n");
      git(dir, "add", "-A");
      write(dir, ".gitattributes", "*.art filter=lfs diff=lfs merge=lfs -text\n");
      git(dir, "add", ".gitattributes");
      git(dir, "commit", "-qm", "Include artwork");
      const app = await ctx.start(dir);
      await app.js(async page => {
        const key = (node, key, mods = {}) => node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods }));
        const root = () => document.querySelector('[data-file-list="quick"]');
        const open = async () => {
          key(document.body, "p", { code: "KeyP", [/Mac/.test(navigator.platform) ? "metaKey" : "ctrlKey"]: true });
          await page.until(() => root()?.querySelector("input") === document.activeElement, "Quick Open focus");
          if (root().querySelectorAll("input").length !== 1) throw Error("duplicate input");
        };
        const input = () => root().querySelector("input");
        const type = text => {
          input().focus();
          input().value = text;
          input().dispatchEvent(new Event("input", { bubbles: true }));
        };
        const selected = () => root()?.querySelector('[aria-current=true]');
        const rows = () => [...root().querySelectorAll("button.diff-list-file")];
        await page.until(() => page.all('[role=treeitem]', "Include artwork").length, "selected commit");
        await open();
        await page.until(() => page.words(root()).includes("In the selected commit"), "commit files");
        root().querySelector('button[aria-label="File Filters"]').click();
        await page.click(".txt");
        if (page.all("[role=menu]", "Change Type").length) throw Error("Quick Open has no change statuses");
        key(document.activeElement, "Escape");
        await page.until(() => root()?.querySelector('button[aria-label="File Filters"]') === document.activeElement, "quick filter menu closed");
        type("ozxtx");
        const best = "zoo/ozone-x.txt";
        await page.until(() => rows().length === 2 && selected()?.dataset.tooltip === best, "ranked fuzzy results");
        for (const mode of ["List", "Tree"]) {
          root().querySelector('[aria-label="File list view"]').click();
          await page.click("View as " + mode);
          await page.until(() => selected()?.dataset.tooltip === best && rows()[0] === selected(), "best result in " + mode);
          if (input().value !== "ozxtx" || [...selected().querySelectorAll(".hit")].map(el => el.textContent).join("") !== "ozxtx")
            throw Error("lost query or highlights");
          input().focus();
          key(input(), "ArrowDown");
          await page.until(() => selected() === rows()[1], "next visible result");
          key(input(), "ArrowUp");
          await page.until(() => selected() === rows()[0], "previous visible result");
        }
        type("zoo");
        const folder = await page.until(() => root().querySelector(".folder-name[data-tooltip=zoo] .hit"), "folder highlight");
        if (folder.textContent !== "zoo") throw Error("wrong directory match");
        folder.closest("button").focus();
        key(document.activeElement, "Escape");
        await page.until(() => !input().value && document.activeElement === input(), "clear from tree");
        if (root().querySelector('button[aria-label="File Filters"]').innerText !== "1") throw Error("Typing cleared the extension");
        key(input(), "Escape");
        await page.until(() => root() && !root().querySelector('button[aria-label="File Filters"]').innerText, "reset type without closing Quick Open");
        type("ozxtx");
        await page.until(() => rows().length === 2, "fuzzy tree");
        root().querySelector(".folder-name").click();
        await page.until(() => rows().length === 1, "collapsed best result");
        input().focus();
        key(input(), "ArrowDown");
        await page.until(() => selected()?.dataset.tooltip === "alpha/long-other-zebra-x.txt", "visible match");
        key(input(), "Enter");
        await page.until(() => !root() && page.all('[aria-label="Commits that changed the file"]').length, "File History");
        await open();
        await page.until(() => page.words(root()).includes("Recently opened") && rows()[0]?.dataset.tooltip === "alpha/long-other-zebra-x.txt", "recent path");
        type(">branch");
        const palette = await page.until(() => document.querySelector('[aria-label="Command Palette"] input'), "command palette");
        if (palette.value !== ">branch") throw Error("lost command text");
        key(palette, "Escape");
        await page.until(() => !palette.isConnected, "closed palette");
        (await page.until(() => page.all("button.lfs", "*.art")[0], "Git LFS pattern")).click();
        await page.click("Show Matching Files");
        await page.until(() => root() && rows().length === 1 && selected()?.dataset.tooltip === "assets/ozone-x.art", "LFS scope");
        type("ozxtx");
        await page.until(() => !rows().length, "no matching artwork");
        key(input(), "Escape");
        await page.until(() => !input().value && rows().length === 1, "clear without losing LFS scope");
        key(input(), "Escape");
        await page.until(() => !root(), "closed Quick Open");
      });
    },
  },
  cloneExisting,
  commitSearch,
  {
    name: "Browse Files pages paths, opens only requested folders and rejects an older revision",
    async run(ctx) {
      const dir = repo(ctx.dir + "/browse-paths", 1);
      git(dir, "branch", "older");
      write(dir, "README.md", "root\n");
      for (let i = 0; i <= 200; i++) {
        write(dir, `tools/bin/tool-${String(i).padStart(3, "0")}.sh`, `script ${i}\n`);
      }
      git(dir, "add", "README.md", "tools");
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${git(dir, "rev-parse", "HEAD")},module`);
      git(dir, "commit", "-qm", "Browse fixture");
      const app = await ctx.start(dir);
      await app.js(async page => {
        const browse = async name => {
          const ref = await page.until(() => page.all(`button[data-ref="${name}"]`)[0], name);
          ref.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
          await page.click("Browse Files");
        };
        const mode = async name => {
          await page.click("File list view");
          await page.click("View as " + name);
        };
        const root = () => document.querySelector('[data-file-list="browse"]');
        const row = path => root()?.querySelector(`[data-path="${path}"]`);
        const field = () => root()?.querySelector('input[aria-label="Filter files"]');
        const type = text => {
          field().focus();
          field().value = text;
          field().dispatchEvent(new Event("input", { bubbles: true }));
        };
        const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        const last = "tools/bin/tool-200.sh";
        const more = () => root()?.querySelector('.path-more[aria-disabled=false]');
        const append = async () => {
          const button = await page.until(more, "Show More");
          button.focus();
          button.click();
          await page.until(() => row(last) && !more(), "last path beyond the first page");
        };

        // Hold one real reply and fail the next, covering both Tauri transports.
        const callbacks = window.__TAURI_INTERNALS__.callbacks;
        const fetch = window.fetch, stringify = JSON.stringify;
        let release, listings = 0, trees = 0, files = 0;
        function observe(command, id, error) {
          if (command === "file_at") files++;
          if (command === "tree_at") trees++;
          if (command !== "files_at") return;
          const done = callbacks.get(id), reject = callbacks.get(error);
          listings++;
          if (listings === 1) callbacks.set(id, result => { release = () => done(result); });
          if (listings === 2) callbacks.set(id, () => reject("Listing failed"));
        }
        try {
          window.fetch = (input, init) => {
            const h = init?.headers;
            if (h?.get) observe(String(input).split("/").at(-1), Number(h.get("Tauri-Callback")), Number(h.get("Tauri-Error")));
            return fetch.call(window, input, init);
          };
          JSON.stringify = (value, ...args) => {
            if (value?.options?.customProtocolIpcBlocked) observe(value.cmd, value.callback, value.error);
            return stringify(value, ...args);
          };
          await mode("List");
          await browse("older");
          await page.until(() => release && root(), "held first revision");
          await page.openSmallFileFilter(root());
          type("missing");
          await browse("main");
          await page.until(() => root()?.querySelector("[role=alert]")?.textContent.includes("Listing failed"), "Retry");
          await page.click("Retry");
          await page.until(() => row("README.md"), "root file");
          release();
          await page.paint();
          if (field().value || !row("README.md")) throw Error("A stale search replaced the new revision");
          await append();
          if (listings !== 3 || trees || files) throw Error(`Unexpected reads: ${listings} listings, ${trees} trees, ${files} files`);
          await page.until(() => document.activeElement === row("tools/bin/tool-198.sh"), "first appended file focus");
          if (row(last).closest("[data-history-file-index]").dataset.historyFileIndex !== "202")
            throw Error("List continuation lost an entry");
          root().querySelector('button[aria-label="File Filters"]').click();
          await page.click(".md");
          await page.until(() => row("README.md") && !more() && !row(last), "extension without a path query");
          if (listings !== 3 || trees || files) throw Error("Filtering read the repository again");
          await page.click("Reset All Filters");
          await page.until(() => row("tools/bin/tool-190.sh") && !row("README.md"), "restore scroll near the end of the list");
          await mode("Tree");
          await page.until(() => row("module") && row("tools"), "unexpanded root");
          row("module").click();
          if (row("module").ariaDisabled !== "true" || row(last) || files || trees !== 1) throw Error("Tree read a submodule or closed folder");
          type("BIN tool");
          await page.until(() => row("tools/bin/tool-000.sh") && more(), "matched ancestors");
          if (row("src") || row("README.md") || trees !== 1) throw Error("Search included unrelated branches or read folders");
          await append();
          await page.until(() => document.activeElement === row(last), "last matching file focus");
          key("Enter");
          await page.until(() => page.all(".cm-content", "script 200").length, "unopened path in Tree");
          await mode("List");
          await page.until(() => row(last)?.ariaCurrent === "true" && !row(last).closest(".tree-row"), "flat selection");
          if (field().value !== "BIN tool" || trees !== 1) throw Error("Mode changed query or read metadata");
          type("missing");
          await page.until(() => root().textContent.includes("in its path"), "no matches");
          key("Escape");
          await page.until(() => row(last)?.ariaCurrent === "true", "return to selected page");
          await mode("Tree");
          await page.until(() => row(last)?.ariaCurrent === "true" && row(last).closest(".tree-row"), "revealed deep selection in lazy tree");
          if (files !== 1 || trees !== 3 || listings !== 3) throw Error(`Unexpected reads: ${listings} listings, ${trees} trees, ${files} files`);
          row(last).focus();
          key("ArrowLeft");
          await page.until(() => row("tools/bin") === document.activeElement, "parent folder");
          key("ArrowLeft");
          await page.until(() => row("tools/bin").ariaExpanded === "false", "collapsed folder");
          key("ArrowRight");
          await page.until(() => row("tools/bin/tool-000.sh"), "expanded folder");
          key("ArrowDown");
          await page.until(() => row("tools/bin/tool-000.sh") === document.activeElement, "first child focus");
          await page.click("Collapse All Folders");
          await page.until(() => row("tools") === document.activeElement && row("tools").ariaExpanded === "false", "collapsed root focus");
          if (!page.all(".cm-content", "script 200").length) throw Error("Focus changed the preview");
        } finally {
          window.fetch = fetch;
          JSON.stringify = stringify;
        }
        await mode("List");
        type("README");
        await page.until(() => row("README.md") && !row(last), "filtered larger revision");
        await browse("older");
        await page.until(() => row("src/f1.txt") && !row("README.md"), "single file in the older revision");
        const reopened = await page.openSmallFileFilter(root());
        if (reopened.value) throw Error("The new revision inherited the previous file filter");
      });
    },
  },
  {
    name: "commit review shows hidden files and keeps the draft after Unstage File",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/commit-review`, 5);
      git(dir, "config", "user.name", "Fixture");
      git(dir, "config", "user.email", "fixture@example.com");
      const head = git(dir, "rev-parse", "HEAD");
      for (let i = 1; i <= 5; i++) write(dir, `src/f${i}.txt`, "Edit\n");
      write(dir, "src/f1.txt", "aws = AKIA" + "Q7XKZ3M4P2LJ6WVB\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const input = (label, text) => {
          const field = document.querySelector(`[aria-label="${label}"]`);
          field.value = text;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        await page.click("Changes");
        await page.until(() => document.querySelector('.history input[aria-label="Filter files"]'), "worktree filter");
        input("Filter files", "f1.txt");
        await page.click("Commit…");
        input("Commit summary", "Keep this draft");
        input("Commit description", "Keep the details");
        (await page.until(() => page.all(".commit .fix", "Stage Shown").find(b => !b.disabled), "filtered Stage")).click();
        await page.until(() => page.all(".commit .footer", "1 file staged").length, "only the visible file staged");
        input("Filter files", "f2.txt");
        await page.until(() => page.all(".commit .footer", "1 of 1 staged file hidden").length, "hidden commit warning");
        await page.click("Show All");
        await page.until(() => page.all('.history [data-group="staged"][data-path="src/f1.txt"]').length, "staged file revealed");
        (await page.until(() => document.querySelector(".commit .go:not(:disabled)"), "Commit ready")).click();
        (await page.until(() => page.all('[role="alertdialog"] button', "Unstage File").find(b => !b.disabled), "secret recovery")).click();
        await page.until(() => !page.all('[role="alertdialog"]').length && page.all(".commit .footer", "Nothing staged yet").length, "recovery finished");
        if (document.querySelector('[aria-label="Commit summary"]').value !== "Keep this draft" ||
            document.querySelector('[aria-label="Commit description"]').value !== "Keep the details")
          throw new Error("Unstage discarded the commit message");
      });
      assert.equal(git(dir, "rev-parse", "HEAD"), head);
      assert.equal(git(dir, "diff", "--cached", "--name-only"), "");
    },
  },
  {
    name: "commit banner stages ordinary files without resolving conflicts",
    async run(ctx) {
      const dir = rebaseInConflict(`${ctx.dir}/conflicted-stage`);
      write(dir, "src/f1.txt", "ordinary edit\n");
      const conflicts = git(dir, "ls-files", "-u");
      assert.ok(conflicts);
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Changes");
        const group = await page.until(() => page.all('[data-drop="unstaged"] .gname')[0], "unstaged group");
        const mac = navigator.platform.startsWith("Mac");
        const graph = document.querySelector('[role="tree"][aria-label="Commits"]');
        graph.focus();
        graph.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Enter", code: "Enter", shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true,
        }));
        await page.until(() => page.all(".commit .footer").length, "open form with conflicts");
        group.click();
        const stage = await page.until(() => page.all(".not-in-commit button", "Stage All")[0], "banner stage");
        stage.click();
        await page.until(() => page.all('[data-drop="staged"] [data-path="src/f1.txt"]').length, "ordinary edit staged");
      });
      assert.equal(git(dir, "ls-files", "-u"), conflicts);
      assert.equal(git(dir, "diff", "--cached", "--diff-filter=M", "--name-only"), "src/f1.txt");
    },
  },
  ...["staged", "cl:work"].map((group) => ({
    name: `commit footer returns from one file to the complete ${group} group`,
    async run(ctx) {
      const dir = repo(`${ctx.dir}/footer`, 2);
      const files = ["src/f1.txt", "src/f2.txt"];
      for (const file of files) write(dir, file, "edit\n");
      if (group === "staged") git(dir, "add", "-u");
      else write(dir, ".git/oxbow/changelists.json", JSON.stringify({ lists: [{ id: "work", name: "Work", files }] }));
      const app = await ctx.start(dir);
      await app.js(async (page, group) => {
        await page.click("Changes");
        const list = `[data-drop="${group}"]`;
        if (group === "staged") await page.click("Commit…");
        else (await page.until(() => page.all(`${list} .ghead button:enabled`, "Commit…")[0], "commit list")).click();
        const summary = await page.until(() => page.all('[aria-label="Commit summary"]')[0], "open form");
        summary.value = "Review both files";
        summary.dispatchEvent(new Event("input", { bubbles: true }));
        (await page.until(() => page.all(`${list} button.name`, "f1.txt")[0], "first file")).click();
        await page.until(() => page.all(".diff .code").length, "single file diff");
        (await page.until(() => page.all(".commit .status-jump")[0], "footer preview")).click();
        await page.until(() => page.all(".diff .file-toggle").length === 2 && page.all(".diff .in-commit-pill").length, "both files in commit");
      }, group);
    },
  })),
  {
    name: "commit banner waits for the filtered diff and stages only shown files",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/banner-filter`, 5);
      for (let i = 1; i <= 5; i++) write(dir, `src/f${i}.txt`, "edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Changes");
        await page.click("Commit…");
        (await page.until(() => page.all('[data-drop="unstaged"] .gname')[0], "unstaged group")).click();
        await page.until(() => page.all(".not-in-commit button", "Stage All").length, "unfiltered banner");
        const field = page.all('.history input[aria-label="Filter files"]')[0];
        field.value = "f2.txt";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
        if (!page.all(".not-in-commit button:disabled", "Stage Shown").length)
          throw Error("Stage Shown must wait for the filtered diff");
        (await page.until(() => page.all(".not-in-commit button:enabled", "Stage Shown")[0], "filtered banner")).click();
      });
      await eventually(() => git(dir, "diff", "--cached", "--name-only") === "src/f2.txt", "only f2 staged");
    },
  },
  {
    name: "hidden graph keeps All Changes after staging tracked files with untracked files left",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stage-hidden`, 1);
      write(dir, "src/f1.txt", "edit\n");
      write(dir, "new.txt", "new\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Changes");
        await page.until(() => page.all('[data-drop="unstaged"] .gname').length, "expanded file list");
        await page.click("Hide Graph");
        await page.act("Stage all visible files in Unstaged", "Stage");
        await page.until(() => page.all('.all-diffs [data-path="src/f1.txt"] .file-toggle[aria-expanded="false"]').length &&
          page.all('.all-diffs [data-path="new.txt"]').length, "collapsed staged file alongside untracked file");
      });
      assert.equal(git(dir, "diff", "--cached", "--name-only"), "src/f1.txt");
    },
  },
  {
    name: "staging one changelist file advances to the next listed file",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stage-list`, 2);
      const files = ["src/f1.txt", "src/f2.txt"];
      for (const file of files) write(dir, file, "edit\n");
      write(dir, ".git/oxbow/changelists.json", JSON.stringify({ lists: [{ id: "work", name: "Work", files }] }));
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Changes");
        (await page.until(() => page.all('[data-drop="cl:work"] button.name', "f1.txt")[0], "first listed file")).click();
        (await page.until(() => page.all(".diff .file-actions button:enabled", "Stage")[0], "stage first file")).click();
        await page.until(() => page.all('.diff [data-path="src/f2.txt"] .code').length, "next listed file");
      });
      assert.equal(git(dir, "diff", "--cached", "--name-only"), files[0]);
    },
  },
  ...commitTemplateScenarios,
  fileHistoryCompare,
  customComparison,
  favorites,
  {
    name: "Commit restores the overview with empty Staged and lists Amend paths once",
    async run(ctx) {
      const dir = fs.realpathSync.native(repo(path.join(ctx.dir, "commit-review")));
      write(dir, "src/f1.txt", "first\n");
      write(dir, "src/f3.txt", "third\n");
      const app = await ctx.start(dir);
      await app.js(async (page, dir) => {
        await page.until(() => page.button("Changes"));
        localStorage.setItem("oxbow.commitOpen:" + dir, "true");
        await page.click("Changes");
        const summary = await page.until(() => page.all('[aria-label="Commit summary"]')[0], "restored form");
        await page.until(() => page.all('.diff-section [aria-label="Unstaged changes"]').length, "unstaged overview");
        const mac = navigator.platform.includes("Mac");
        document.body.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Enter", code: "Enter", metaKey: mac, ctrlKey: !mac, shiftKey: true, bubbles: true, cancelable: true,
        }));
        await page.until(() => document.activeElement === summary, "Commit returns to Summary");
        if (!page.all('.diff-section [aria-label="Unstaged changes"]').length || page.all(".in-commit-pill").length)
          throw Error("Commit left the overview or marked an empty section for commit");
      }, dir);
      git(dir, "add", "src/f1.txt");
      await app.js(async page => {
        await page.until(() => page.all('.diff-section [aria-label="Staged changes"]').length, "staged edit");
        await page.click("Amend");
        const footer = await page.until(() => page.all(".status-jump", "2 files")[0], "amended file count");
        if (!page.words(footer).includes("f1.txt, f3.txt") || !footer.dataset.tooltip.includes("src/f1.txt\nsrc/f3.txt\n\n"))
          throw Error("Incorrect amended file preview or tooltip");
      });
    },
  },
  {
    name: "Commit & Push reviews the new commit before touching the remote",
    async run(ctx) {
      const dir = repo(ctx.dir + "/commit-push");
      const remote = ctx.dir + "/origin.git";
      git(dir, "config", "user.name", "Fixture");
      git(dir, "config", "user.email", "fixture@example.com");
      git(dir, "clone", "--bare", dir, remote);
      git(dir, "remote", "add", "origin", remote);
      git(dir, "fetch", "origin");
      git(dir, "branch", "--set-upstream-to=origin/main");
      const before = git(dir, "rev-parse", "HEAD");
      write(dir, "src/f1.txt", "staged edit\n");
      git(dir, "add", "src/f1.txt");
      const app = await ctx.start(dir);
      await app.js(async page => {
        await page.click("Changes");
        await page.click("Commit…");
        const summary = await page.until(() => page.all('[aria-label="Commit summary"]')[0]);
        summary.value = "Review this local change";
        summary.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.all("button.push:enabled", "Commit & Push…").length);
        await page.click("Commit & Push…");
        await page.until(() => page.all('[role="alertdialog"]', "Push main to origin?").some(el => page.words(el).includes("Review this local change")), "push review");
        await page.click("Cancel");
      });
      assert.equal(git(dir, "log", "-1", "--format=%s"), "Review this local change");
      assert.equal(git(dir, "rev-parse", "HEAD^"), before);
      assert.equal(bareGit(remote, "rev-parse", "main"), before);
    },
  },
  themes,
  {
    name: "file focus crosses the boundary between working copy groups",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/file-group-focus`, 2);
      write(dir, "src/f1.txt", "unstaged edit\n");
      write(dir, "src/f2.txt", "staged edit\n");
      git(dir, "add", "src/f2.txt");
      const app = await ctx.start(dir);
      await app.js(exerciseFileGroupFocus);
    },
  },
  ...[false, true].map((unstage) => ({
    name: `${unstage ? "unstaging" : "staging"} an insertion waits for the remaining hunk's new header`,
    async run(ctx) {
      const dir = repo(`${ctx.dir}/${unstage ? "unstage" : "stage"}-hunks`, 1);
      const path = "src/f1.txt";
      const base = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
      write(dir, path, base.join("\n") + "\n");
      git(dir, "add", path);
      git(dir, "commit", "-m", "Two separated changes");
      const edited = base.with(48, "second edit");
      edited.splice(9, 0, "first insertion");
      write(dir, path, edited.join("\n") + "\n");
      if (unstage) git(dir, "add", path);
      const app = await ctx.start(dir);
      const action = unstage ? "Unstage Hunk" : "Stage Hunk";
      await openChanged(app, "f1.txt", action);
      await app.js(async (page, action) => {
        const hunks = () => page.all(".diff [data-diff-change]");
        const run = (hunk) => [...hunk.querySelectorAll("button")].find((button) => page.words(button) === action);
        const pair = await page.until(() => hunks().length === 2 && hunks(), "two hunks");
        const oldHeader = page.words(pair[1].querySelector(".hunk .header"));
        run(pair[0]).click();
        run(pair[1]).click();
        await page.until(() => hunks().length === 1 && run(hunks()[0])?.disabled === false, "remaining hunk ready");
        if (page.words(hunks()[0].querySelector(".hunk .header")) === oldHeader) {
          throw new Error("The remaining hunk still has its header from before the index write");
        }
      }, action);
      const moved = unstage ? [] : ["--cached"];
      const remaining = unstage ? ["--cached"] : [];
      assert.match(git(dir, "diff", ...moved, "--", path), /\+first insertion/);
      assert.doesNotMatch(git(dir, "diff", ...moved, "--", path), /\+second edit/);
      await app.js((page, action) => page.click(action), action);
      await eventually(() => git(dir, "diff", ...remaining, "--", path) === "", "both hunks moved");
      assert.match(git(dir, "diff", ...moved, "--", path), /\+second edit/);
    },
  })),
  ...["wide", "split"].map((layout) => ({
    name: `last Stage leaves a collapsed working diff in ${layout} layout`,
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stage-fold`, 2);
      const first = "src/f1.txt";
      const last = "src/f2.txt";
      const indexed = "An edit already in the index\n";
      if (layout === "wide") {
        write(dir, first, indexed);
        git(dir, "add", first);
      }
      write(dir, last, "The last unstaged edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page, layout, last) => {
        await page.click("Changes");
        if (layout === "wide") {
          await page.click("Hide Graph");
          const toggle = await page.until(() => document.querySelector(`.all-diffs [data-path="${last}"] .file-toggle`), "unstaged file disclosure");
          toggle.click();
        } else {
          (await page.until(() => page.all('[data-drop="unstaged"] button.name', "f2.txt")[0], "the unstaged file row")).click();
          await page.until(() => page.all(".diff .file-actions button", "Stage")[0], "the open file's Stage button");
        }
      }, layout, last);
      if (layout === "wide") {
        write(dir, first, "A new unstaged edit to the indexed file\n");
        await app.js(async (page, first, last) => {
          const group = '.diff-section:has(> [aria-label="Unstaged changes"])';
          await page.until(() => document.querySelector(`${group} [data-path="${first}"]`), "the new unstaged path");
          if (!document.querySelector(`${group} [data-path="${last}"] .file-toggle[aria-expanded="false"]`))
            throw new Error("Adding a path reopened a manually collapsed diff");
        }, first, last);
        write(dir, first, indexed);
      }
      await app.js(async (page, layout) => {
        if (layout === "wide") {
          const group = '.diff-section:has(> [aria-label="Unstaged changes"])';
          await page.until(() => document.querySelectorAll(`${group} .file-toggle`).length === 1, "one unstaged diff");
          if (!document.querySelector(`${group} .file-toggle[aria-expanded="false"]`))
            throw new Error("Removing a path reopened a manually collapsed diff");
          await page.act("Stage all visible files in Unstaged", "Stage");
        } else {
          page.all(".diff .file-actions button", "Stage")[0].click();
        }
      }, layout);
      await eventually(() => git(dir, "diff", "--name-only") === "", "the last edit in the index");
      assert.equal(git(dir, "diff", "--cached", "--name-only"), layout === "wide" ? `${first}\n${last}` : last);
      await app.js(async (page, layout, last) => {
        const group = layout === "wide" ? ".all-diffs" : ".diff";
        const files = () => [...document.querySelectorAll(`${group} .file-toggle`)];
        const count = layout === "wide" ? 2 : 1;
        await page.until(() => files().length === count && files().every((file) => file.ariaExpanded === "false"), "collapsed staged diffs");
        document.querySelector(`${group} [data-path="${last}"] .file-toggle`).click();
        await page.until(() => document.querySelector(`${group} [data-path="${last}"] .code`), "manually expanded file");
        if (layout === "wide") {
          await page.click("Commit…");
          await page.until(() => files().every((file) => file.ariaExpanded === "false"), "staged diffs stay collapsed to review bars");
        } else {
          const staged = document.querySelector('[data-drop="staged"]');
          const unstaged = document.querySelector('[data-drop="unstaged"]');
          if (!staged || !unstaged || staged.previousElementSibling !== unstaged ||
              staged.getBoundingClientRect().top - unstaged.getBoundingClientRect().bottom > 10)
            throw new Error("Staged should sit directly below the previous file group");
          page.all('[data-drop="staged"] button.name', "f2.txt")[0].click();
          await page.until(() => document.querySelector(".diff .code") && !files().length, "explicit single-file diff");
        }
      }, layout, last);
    },
  })),
  {
    name: "history shows local and remote tips separately in the graph and commit header",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/history-tips`, 6);
      git(dir, "branch", "-m", "feature/vf-new-card");
      git(dir, "branch", "preview", "HEAD~2");
      // Keep the split tips stable even if a background fetch runs during the test.
      const origin = `${ctx.dir}/origin.git`;
      git(dir, "clone", "--bare", dir, origin);
      bareGit(origin, "branch", "docs/release-workflow-for-desktop", "HEAD~1");
      bareGit(origin, "branch", "feature/ui", "HEAD~4");
      git(dir, "remote", "add", "origin", origin);
      git(dir, "fetch", "origin");
      git(dir, "update-ref", "refs/remotes/upstream/docs/release-workflow-for-desktop", "HEAD~1");
      git(dir, "branch", "feature/ui", "HEAD~3");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = (n) => page.all('[aria-label="Commits"] [role=treeitem]', `Commit ${n}`)[0];
        const graph = await page.until(() => row(4)?.closest(".viewport"), "branch tips");
        const check = (el, selector, expected) => {
          const badges = [...el.querySelectorAll(selector)];
          const bounds = el.getBoundingClientRect();
          if (badges.length !== expected.length) throw new Error(`Expected ${expected}, got ${el.textContent}`);
          badges.forEach((badge, i) => {
            const icon = badge.querySelector("svg")?.getBoundingClientRect();
            const box = badge.getBoundingClientRect();
            if (badge.dataset.tooltip !== expected[i] || badge.textContent.trim() !== expected[i].split(": ")[1] ||
                icon?.width !== 12 || icon.height !== 12 || box.left < bounds.left || box.right > bounds.right ||
                (i && box.left <= badges[i - 1].getBoundingClientRect().right))
              throw new Error(`Missing or clipped branch badge: ${expected[i]}`);
          });
        };
        const compact = row(6).classList.contains("compact");
        const resize = async (width) => {
          graph.style.width = `${width}px`;
          await page.paint();
          await page.paint();
        };
        const folded = (n, names) => {
          const more = row(n).querySelector(".branch-count");
          if (row(n).querySelector(".pill.remote") || !more?.querySelector("svg") ||
              more.textContent.trim() !== "+" + names.length || more.dataset.tooltip !== names.join("\n"))
            throw new Error(`Expected hidden branches ${names} on commit ${n}`);
          return more.getBoundingClientRect();
        };
        const remote = "origin/feature/vf-new-card";
        const pair = ["Local: feature/vf-new-card", "Remote: " + remote];
        const header = await page.until(() => document.querySelector("aside h1 .remote")?.closest("h1"), "remote in header");
        await resize(360);
        const before = folded(6, [remote]);
        folded(5, ["origin/docs/release-workflow-for-desktop", "upstream/docs/release-workflow-for-desktop"]);
        const counter = row(6).querySelector(".branch-count");
        const icon = counter.querySelector("svg");
        const tip = () => document.querySelector('.action-tooltip[role="tooltip"]');
        const start = performance.now();
        icon.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        const description = await page.until(tip, "hidden branch tooltip");
        if (performance.now() - start < 230 || description.textContent !== remote ||
            counter.closest("[title]") || counter.getAttribute("aria-describedby") !== description.id)
          throw new Error("Expected one delayed tooltip for the counter, including its icon");
        icon.dispatchEvent(new PointerEvent("pointerout", { relatedTarget: counter, bubbles: true }));
        if (!tip()) throw new Error("Moving within the counter dismissed its tooltip");
        graph.dispatchEvent(new Event("scroll"));
        if (tip() || counter.hasAttribute("aria-describedby")) throw new Error("Tooltip stayed after scrolling");
        for (const expanded of [false, true]) {
          if (expanded) {
            row(6).click();
            await page.until(() => row(6).querySelector(".show-file-filter"), "file filter button");
          }
          const open = row(6).querySelector(".open-changes");
          open.focus();
          await page.paint();
          const more = folded(6, [remote]);
          if (!compact) {
            const box = selector => row(6).querySelector(selector).getBoundingClientRect();
            const count = box(".file-count");
            const time = box(".meta-time");
            const center = rect => rect.top + rect.height / 2;
            const action = box(".open-changes");
            if (!action.width || Math.abs(center(action) - center(count)) > 1 ||
                action.left > count.left || action.right < box(".plain-file").right)
              throw new Error("Open Changes should include both the count and the file icon");
            if (expanded) {
              const filter = box(".show-file-filter");
              if (!filter.width || Math.abs(center(filter) - center(count)) > 1 || filter.right > action.left)
                throw new Error("The filter must stay to the left of Open Changes");
            }
            if (Math.abs(more.right - before.right) > 1 || Math.abs(time.left - more.right - 5) > 1)
              throw new Error("Branch count moved away from the time");
          }
          open.blur();
        }
        await resize(452);
        folded(6, [remote]);
        check(header, ".branch", pair);
        await resize(760);
        if (!compact) check(row(6), ".pill.local, .pill.remote", pair);
        check(row(4), ".pill.local, .pill.remote", ["Local: preview", "Remote: origin/preview"]);
        check(row(3), ".pill.local, .pill.remote", ["Local: feature/ui"]);
        check(row(2), ".pill.local, .pill.remote", ["Remote: origin/feature/ui"]);
        row(3).querySelector(".open-changes").click();
        await page.until(() => document.querySelector("aside h1")?.textContent.includes("Commit 3"), "local tip");
        check(document.querySelector("aside h1"), ".branch", ["Local: feature/ui"]);
        row(2).querySelector(".open-changes").click();
        await page.until(() => document.querySelector("aside h1")?.textContent.includes("Commit 2"), "remote tip");
        check(document.querySelector("aside h1"), ".branch", ["Remote: origin/feature/ui"]);
        row(1).querySelector(".open-changes").click();
        await page.until(() => document.querySelector("aside h1")?.textContent.includes("Commit 1"), "older commit");
        if (document.querySelector("aside h1 .remote")) throw new Error("Remote badge below the tip");
        graph.style.removeProperty("width");
      });
    },
  },
  {
    name: "history fits branch and tag labels between author and time",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/history-labels`, 1);
      git(dir, "commit", "--allow-empty", "--author=Alexandra Montgomery-Williams von Rosenberg <alex@example.com>", "-m", "Commit 2");
      git(dir, "commit", "--allow-empty", "-m", "Commit 3");
      const file = "validate-documentation-links-and-project-dependencies.txt";
      write(dir, file, "latest");
      git(dir, "add", file);
      git(dir, "commit", "-m", "Commit 4");
      git(dir, "tag", "preview-0123456789abcdef0123456789abcdef01234567");
      git(dir, "branch", "feature/validate-documentation-links-and-dependencies", "HEAD~2");
      for (let i = 0; i < 6; i++) git(dir, "tag", `preview-1234567890-${i}`, "HEAD~3");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const graph = await page.until(() => document.querySelector('[aria-label="Commits"] .tag')?.closest(".viewport"), "History labels");
        const row = (n) => [...graph.querySelectorAll(".row")].find(el => el.querySelector(".summary")?.textContent.trim() === `Commit ${n}`);
        const box = el => el.getBoundingClientRect();
        await page.until(() => [1, 2, 3, 4].every(n => row(n)?.querySelector(".file-count")), "History file counts");
        for (const n of [1, 2, 3, 4]) {
          const title = getComputedStyle(row(n).querySelector(".summary"));
          if (title.fontSize !== "13px" || title.fontWeight !== (n === 4 ? "700" : "500"))
            throw new Error(`Unexpected History title style on commit ${n}`);
        }
        const positions = el => [".file-count", ".open-changes", ".meta-time"].flatMap(selector => {
          const item = el.querySelector(selector);
          if (getComputedStyle(item).opacity !== "1" || !box(item).width) throw new Error(`Hidden ${selector}`);
          return [box(item).right, box(item).top];
        });
        for (const width of [360, 760, 360]) {
          graph.style.width = `${width}px`;
          await page.paint();
          await page.paint();
          for (const n of [1, 2, 3, 4]) {
            const meta = row(n).querySelector(".meta");
            const author = meta.querySelector(".author");
            const time = row(n).querySelector(".meta-time");
            const count = row(n).querySelector(".file-count");
            const fileIcon = row(n).querySelector(".open-changes .plain-file");
            if (count.textContent.trim() !== (n === 2 || n === 3 ? "0" : "1") || Math.abs(box(time).right - box(fileIcon).right) > 1)
              throw new Error(`Wrong or misaligned file count on commit ${n}`);
            const labels = [...meta.querySelectorAll(".pill")];
            if (Math.abs(box(author).left - box(meta).left) > 1 || Math.abs(box(time).right - box(row(n)).right + 12) > 1)
              throw new Error(`Misaligned author or time on commit ${n} at ${width}px`);
            if (getComputedStyle(time, "::before").content !== "none")
              throw new Error(`Unexpected time separator on commit ${n}`);
            if (labels.length && (box(labels[0]).left < box(author).right || Math.abs(Math.min(box(count).left, box(time).left) - box(labels.at(-1)).right - 5) > 1))
              throw new Error(`Misplaced labels on commit ${n}`);
          }
          if (!row(1).querySelector(".more") || !row(4).querySelector(".local")) throw new Error("Missing overflow or current branch");
          const branch = row(2).querySelector(".local .pill-text");
          const tag = row(4).querySelector(".tag");
          const name = "preview-0123456789abcdef0123456789abcdef01234567";
          if (!tag?.querySelector("svg") || !tag.dataset.tooltip.startsWith(name)) throw new Error("Missing tag icon or tooltip");
          if (width === 360) {
            if (branch.scrollWidth <= branch.clientWidth) throw new Error("Long branch should truncate");
            if (tag.textContent.trim() || box(tag).width > 24) throw new Error("Long tag should show just its icon");
          } else {
            const text = tag.querySelector(".pill-text");
            if (text?.textContent !== name || text.scrollWidth > text.clientWidth + 1 || branch.scrollWidth > branch.clientWidth + 1)
              throw new Error("Label clipped with space available");
          }
        }
        const before = positions(row(2));
        const open = row(2).querySelector(".open-changes");
        open.focus();
        await page.until(() => getComputedStyle(open.querySelector(".plain-file")).opacity === "0" &&
          getComputedStyle(open.querySelector(".diff-symbol")).opacity === "1" &&
          getComputedStyle(open.querySelector(".file-count")).fontWeight === "700", "Open Changes on focus");
        if (positions(row(2)).some((value, i) => Math.abs(value - before[i]) > 1))
          throw new Error("Open Changes displaced History metadata");
        open.blur();
        const commit = row(4);
        commit.click();
        await page.until(() => commit.getAttribute("aria-expanded") === "true" && commit.querySelector(".tag .pill-text"), "expanded commit tag");
        if (!document.querySelector("aside .tag-name")?.textContent.startsWith("preview-")) throw new Error("Missing tag in diff");
        commit.click();
        await page.until(() => commit.getAttribute("aria-expanded") === "false" && commit.querySelector(".tag") && !commit.querySelector(".tag .pill-text"), "collapsed commit tag");
        graph.style.width = "760px";
        const tagText = () => row(4).querySelector(".tag .pill-text");
        await page.until(tagText, "tag before searching");
        const search = document.querySelector('input[aria-label="Search history"]');
        const setSearch = text => {
          search.value = text;
          search.dispatchEvent(new Event("input", { bubbles: true }));
        };
        setSearch("path:documentation-links");
        await page.until(() => row(4)?.querySelector(".found-note")?.textContent.includes("dependencies.txt"), "file match next to tag");
        if (tagText() || !row(4).querySelector(".tag svg")) throw new Error("Tag should yield to the search match");
        setSearch("");
        await page.until(() => !row(4)?.querySelector(".found-note") && tagText(), "tag restored after clearing search");
        graph.style.removeProperty("width");
      });
    },
  },
  {
    name: "history shares graph, diff and list controls between changes and commits",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/file-panes`, 1);
      write(dir, "src/f1.txt", "working copy edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const select = async (label, expanded) => {
          const row = await page.until(() => page.all("[aria-label=Commits] [role=treeitem]", label)[0], label);
          row.click();
          await page.until(() => row.getAttribute("aria-selected") === "true" &&
            (row.getAttribute("aria-expanded") === "true") === expanded, `selection and file list for ${label}`);
          await page.paint();
        };
        const files = '.history [aria-label="Working copy"]';
        const summary = '[aria-label="Commit summary"]';
        const toolbar = '[aria-label="History view"]';
        const visible = (el) => !!el?.getClientRects().length;
        const controls = async (...labels) => {
          await page.until(() => page.all(`${toolbar} button`).filter(visible)
            .map((button) => button.ariaLabel).join("|") === labels.join("|"), labels.join(", "));
          for (const button of page.all(`${toolbar} button`)) {
            const icon = button.querySelector("svg");
            const pane = [...icon.querySelectorAll("path")].find(path => getComputedStyle(path).fill !== "none");
            if (!!pane !== button.ariaLabel.startsWith("Hide "))
              throw new Error(`${button.ariaLabel} should fill only a visible panel`);
            if (pane && (pane.getBBox().x < icon.viewBox.baseVal.width / 2) !== (button.ariaLabel === "Hide Graph"))
              throw new Error(`${button.ariaLabel} fills the wrong side`);
          }
        };
        const collapse = () => page.button("Collapse All File Lists");
        const expectCollapseBesideHelp = () => {
          const help = page.button("How to read the graph");
          if (!help || !collapse()?.closest(".history .graph-tools") ||
              collapse().previousElementSibling !== help.parentElement)
            throw new Error("Collapse All should follow the graph help button");
        };
        await select("Uncommitted changes", true);
        expectCollapseBesideHelp();
        await controls("Hide Graph", "Hide Diff");
        await page.click("File list view");
        const menu = document.querySelector('[role=menu][aria-label="File list view"]');
        const modes = [...menu.querySelectorAll('button[role="menuitemradio"]')];
        if (modes.map(page.words).join("|") !== "View as List|View as Tree" ||
            menu.querySelector('.sep, [role="menuitem"]') ||
            modes.some((mode) => !mode.querySelector("svg path[d]:not([d=''])")))
          throw new Error("The file list menu should contain two illustrated modes and no Collapse All row or separator");
        const checked = modes.find((mode) => mode.getAttribute("aria-checked") === "true");
        if (!checked?.querySelector("svg:last-child path") || checked.querySelectorAll("svg").length !== 2)
          throw new Error("The selected mode should display both its icon and its checkmark");
        checked.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => !menu.isConnected, "file list menu closed");
        page.all('[aria-label="Commits"] [role="treeitem"]', "Uncommitted changes")[0]
          .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.click("Open Changes");
        await page.until(() => page.button("Commit…"), "commit button");
        if (document.querySelector(".history .commit-link")) throw new Error("No staged files for the graph Commit button");
        if (page.all(summary).length) throw new Error("Opening Uncommitted changes expanded the commit form");
        await page.until(() => document.querySelector('.history [data-group=unstaged][data-path="src/f1.txt"]'), "loaded worktree list");
        await page.paint();
        const list = page.all(files)[0].getBoundingClientRect();
        await page.click("Commit…");
        const form = page.all(summary)[0];
        const diff = page.all('aside.panel [aria-label="Diff"]')[0].getBoundingClientRect();
        const resizedList = page.all(files)[0].getBoundingClientRect();
        if (document.activeElement !== form || form.getBoundingClientRect().left < diff.left)
          throw new Error("Commit… should focus the form over the diff column");
        if (resizedList.top !== list.top || resizedList.height !== list.height)
          throw new Error("Opening the commit form moved the file list");
        await select("Commit 1", true);
        expectCollapseBesideHelp();
        await controls("Hide Graph", "Hide Diff");
        (await page.until(() => page.all('.history .inline-files.active button.diff-list-file', "f1.txt")[0], "commit file")).click();
        const singleDiff = () => document.querySelector('aside .diff [data-path="src/f1.txt"] .code');
        const caption = () => document.querySelector("aside .diff-toolbar .caption")?.textContent;
        await page.until(() => singleDiff() && caption()?.includes("File 1 of 1"), "single-file diff");
        await page.click("Hide Graph");
        await controls("Show Graph", "Hide Diff");
        if (visible(document.querySelector(".history")) || collapse() || !page.button("Hide Diff").disabled ||
            page.all("aside .files:not(.history-file-list)").some(visible) || !visible(singleDiff()))
          throw new Error("A hidden graph must leave the selected diff and no detached file list");
        await page.click("Show Graph");
        await page.until(() => page.all(".history .inline-files").filter(visible).length === 2, "both inline lists restored");
        await page.click("Collapse All File Lists");
        await page.until(() => !document.querySelector(".history .inline-files") && page.button("Collapse All File Lists").disabled &&
          singleDiff() && caption()?.includes("File 1 of 1"), "both lists closed and selected diff kept");

        page.button("Hide Diff").focus();
        await page.click("Hide Diff");
        await controls("Hide Graph", "Show Diff");
        expectCollapseBesideHelp();
        if (!page.button("Hide Graph").disabled || document.activeElement !== page.button("Show Diff") ||
            visible(document.querySelector("aside.panel")))
          throw new Error("Hiding diff must keep the graph and move focus to Show Diff");
        await select("Uncommitted changes", true);
        await controls("Hide Graph", "Show Diff");
        await page.click("Show Diff");
        await controls("Hide Graph", "Hide Diff");
        await page.click("Hide Graph");
        await controls("Show Graph", "Hide Diff");
        await page.until(() => visible(document.querySelector("aside .all-diffs")), "working-copy overview fills the space");
        if (page.all("aside .files:not(.history-file-list)").some(visible)) throw new Error("The old working-copy list is visible");
        await page.click("Show Graph");
      });
    },
  },
  {
    name: "commit shortcut leaves the working-copy file list closed",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/commit-shortcut`, 1);
      write(dir, "src/f1.txt", "working copy edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const graph = document.querySelector('[role="tree"][aria-label="Commits"]');
        const row = await page.until(() => page.all('[aria-label="Commits"] [role="treeitem"]', "Uncommitted changes")[0], "working copy row");
        row.click();
        await page.until(() => row.ariaSelected === "true" && row.ariaExpanded === "true", "working copy selected and expanded");
        graph.focus();
        graph.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await page.until(() => row.ariaExpanded === "false", "plain Enter closes the list");
        const mac = navigator.platform.startsWith("Mac");
        graph.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Enter", code: "Enter", shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true,
        }));
        await page.until(() => document.activeElement?.getAttribute("aria-label") === "Commit summary", "shortcut opens Commit and focuses Summary");
        if (row.ariaExpanded !== "false") throw new Error("The shortcut reopened the file list");
      });
    },
  },
  {
    name: "history focuses a file tree parent beyond the virtualized rows",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/tree-focus`, 1);
      for (let i = 0; i < 80; i++) write(dir, `src/file-${String(i).padStart(3, "0")}.txt`, `${i}\n`);
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Many files");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("File list view");
        await page.click("View as Tree");
        (await page.until(() => page.all(".history [role=treeitem]", "Many files")[0], "commit row")).click();
        const viewport = document.querySelector(".history .viewport");
        const folder = () => page.all(".history button.folder-name", "src")[0];
        await page.until(folder, "folder");
        viewport.scrollTop = 1000;
        const file = await page.until(() => page.all(".history button.diff-list-file", "file-045.txt")[0], "scrolled file");
        if (folder()) throw new Error("The folder must be outside the virtualized rows");
        file.focus({ preventScroll: true });
        file.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
        await page.until(() => folder() && document.activeElement === folder(), "focus on the revealed folder");
        const first = page.all(".history button.diff-list-file", "file-000.txt")[0];
        first.click();
        await page.until(() => first.matches("[aria-current=true]"), "first file selected");
        folder().click();
        await page.until(() => !first.isConnected, "folder collapsed");
        await page.click("File list view");
        await page.click("View as List");
        await page.click("File list view");
        await page.click("View as Tree");
        await page.until(() => folder()?.ariaExpanded === "true" &&
          page.all(".history button.diff-list-file[aria-current=true]", "file-000.txt").length, "Tree reveals the selected file again");
      });
    },
  },
  {
    name: "history keeps the working copy viewport in place after Stage",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/worktree-scroll`, 1);
      const paths = Array.from({ length: 130 }, (_, i) => `src/edit-${String(i).padStart(3, "0")}.txt`);
      for (const path of paths) write(dir, path, "edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page, path) => {
        await page.click("Changes");
        const scroll = document.querySelector(".history .viewport");
        const row = () => document.querySelector(`.history [data-group="untracked"][data-path="${path}"]`);
        await page.until(() => document.querySelector('.history [data-group="untracked"] .name'), "untracked files");
        scroll.scrollTop = scroll.scrollHeight / 2 - scroll.clientHeight / 2;
        const stage = await page.until(() => row()?.querySelector(".stage-action:enabled"), "a visible Stage action");
        const top = scroll.scrollTop;
        const y = row().getBoundingClientRect().top;
        stage.click();
        await page.until(() => !row() && document.querySelector('.history [data-group="staged"] .n')?.textContent === "1", "one staged file");
        await page.paint();
        const next = document.querySelector('.history [data-group="untracked"][data-path="src/edit-066.txt"]');
        if (!next || Math.abs(next.getBoundingClientRect().top - y) > 1 || Math.abs(scroll.scrollTop - top) > 1)
          throw new Error("Stage moved the working copy viewport");
      }, paths[65]);
      assert.equal(git(dir, "diff", "--cached", "--name-only"), paths[65]);
    },
  },
  {
    name: "history compares a single file with the working copy in List and Tree",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/compare-working-list`, 1);
      write(dir, "src/f1.txt", "working edit\n");
      const app = await ctx.start(dir);
      await app.js(async page => {
        (await page.until(() => page.all('.history [role="treeitem"]', "Commit 1")[0], "commit")).click();
        const file = await page.until(() => document.querySelector('.history button[data-tooltip="src/f1.txt"]'), "changed file");
        file.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 450, clientY: 260 }));
        await page.click("Compare with Working Copy");
        const list = await page.until(() => document.querySelector('[data-file-list="working"]'), "working comparison");
        const mode = async name => {
          list.querySelector('[aria-label="File list view"]').click();
          await page.click("View as " + name);
        };
        const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        const leaf = () => list.querySelector('button[data-tooltip="src/f1.txt"]');
        await mode("List");
        list.querySelector('[aria-label="Show file filter"]').click();
        const input = await page.until(() => list.querySelector("input") === document.activeElement && document.activeElement, "filter focus");
        input.value = "F1.TXT";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await mode("Tree");
        const folder = await page.until(() => list.querySelector(".folder-name"), "filtered folder");
        // A scoped icon style must not override the shared size in the production bundle.
        list.style.setProperty("--fl-icon", "19px");
        if (leaf().querySelector(".history-file-icon").offsetWidth !== 19 ||
            folder.querySelector(".history-folder-icon").offsetWidth !== 21)
          throw Error("File and folder icons ignored the list size");
        list.style.removeProperty("--fl-icon");
        folder.focus();
        key("ArrowDown");
        await page.until(() => document.activeElement === leaf(), "focus in Tree");
        key("Enter");
        await page.until(() => leaf()?.ariaCurrent === "true" && page.words(list.closest(".body")).includes("working edit"), "working diff");
        if (input.value !== "F1.TXT") throw Error("The comparison dropped its filter");
        input.focus();
        key("Escape");
        await mode("List");
        await page.until(() => !input.value && !list.querySelector(".folder-name") && leaf()?.ariaCurrent === "true", "selection in List");
      });
      assert.equal(read(dir, "src/f1.txt"), "working edit\n");
    },
  },
  {
    name: "history filters Amend within the working copy review in List and Tree",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/amend-filter`, 1);
      for (const path of ["src/a.ts", "src/b.ts", "lib/c.ts", "lib/d.ts", "lib/e.ts"]) write(dir, path, "before\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Five paths");
      write(dir, "src/a.ts", "after\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Changes");
        await page.click("Commit…");
        await page.click("Amend");
        (await page.until(() => document.querySelector(".wide-amend .disclosure:enabled"), "Amend disclosure")).click();
        const work = '[data-file-list="worktree"]';
        const wide = '[data-file-list="amend"]';
        const leaves = (list) => page.all(list + ' [data-group="amend"]');
        const input = (list) => document.querySelector(list + " input");
        const type = (list, value) => {
          const field = input(list);
          field.value = value;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const key = (node, key) => {
          node.focus();
          node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        };
        await page.until(() => input(wide) && leaves(wide).length === 5 && leaves(work).length === 5, "five last-commit files");
        type(wide, " B.TS ");
        await page.until(() => leaves(wide).length === 1 && leaves(work).length === 5, "local Amend filter");
        document.querySelector(wide + ' [aria-label="File list view"]').click();
        await page.click("View as Tree");
        const folder = await page.until(() => document.querySelector(wide + " .folder-name"), "filtered Amend tree");
        if (input(wide).value !== " B.TS " || folder.dataset.tooltip !== "src" || page.all(wide + " .folder-name").length !== 1)
          throw new Error("Amend Tree lost its query or included hidden folders");
        key(folder, "ArrowDown");
        await page.until(() => document.activeElement === leaves(wide)[0], "focus on b.ts");
        key(document.activeElement, " ");
        await page.until(() => document.querySelector(".wide-amend .code"), "file under focus opened");
        type(work, "src/a");
        await page.until(() => leaves(work).length === 1 && !leaves(wide).length && !document.querySelector(".wide-amend .code"), "the delayed outer filter narrows Amend");
        key(input(work), "Escape");
        await page.until(() => leaves(work).length === 5 && leaves(wide)[0]?.ariaCurrent === "true" && document.querySelector(".wide-amend .code"), "clearing restores b.ts");
        key(input(wide), "Escape");
        await page.until(() => leaves(wide).length === 5, "cleared local filter");
        document.querySelector(wide + ' [aria-label="File list view"]').click();
        await page.click("View as List");
        await page.until(() => !document.querySelector(wide + " .folder-name") && leaves(wide).some(file => file.ariaCurrent === "true"), "Amend selection in List");
        await page.click("Collapse");
        await page.until(() => !page.button("What to commit"), "commit form closed");
      });
    },
  },
  {
    name: "history retains the amend review and closes file lists for vanished rows",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/amend-review`, 1);
      write(dir, "src/f1.txt", "working copy edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Changes");
        await page.click("Commit…");
        await page.click("Amend");
        (await page.until(() => page.all(".wide-amend button:not(:disabled)", "From last commit")[0], "Amend file list")).click();
        const file = () => page.all(".wide-amend button[data-file-focus]", "f1.txt")[0];
        await page.click("Show file filter");
        const field = document.querySelector(".wide-amend input");
        if (!field || document.activeElement !== field) throw new Error("The small Amend list did not focus its filter");
        field.value = "missing";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => !file() && document.querySelector(".wide-amend .no-match"), "empty filtered Amend");
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        const diff = () => document.querySelector(".wide-amend .code");
        (await page.until(file, "file from last commit")).click();
        await page.until(diff, "inline amend diff");
        file().click();
        await page.until(() => file() && !diff(), "inline diff closed with amend review still visible");
      });
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Commit working copy");
      await app.js(async (page) => {
        const row = (name) => page.all(".history [role=treeitem]", name)[0];
        const collapse = () => page.button("Collapse All File Lists");
        await page.until(() => row("Commit working copy") && !row("Uncommitted changes") && collapse()?.disabled, "the vanished worktree list closed");
        row("Commit working copy").click();
        await page.until(() => !collapse()?.disabled, "the commit file list open");
      });
      git(dir, "commit", "--amend", "-qm", "Replace working copy commit");
      await app.js((page) => page.until(() => page.all(".history [role=treeitem]", "Replace working copy commit")[0] &&
        page.button("Collapse All File Lists")?.disabled, "the replaced commit's list closed"));
    },
  },
  {
    name: "history expands and virtualizes files through chain navigation and Back",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/inline-history`, 2);
      for (let i = 0; i < 300; i++) write(dir, `src/file-${String(i).padStart(3, "0")}.ts`, `export const value = ${i};\n`);
      write(dir, "README.md", "Root file\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Many files");
      const file = "src/f1.txt";
      write(dir, file, "staged edit\n");
      git(dir, "add", file);
      write(dir, file, "staged edit\nremaining edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const commit = (title) => page.all('[aria-label="Commits"] [role="treeitem"]', title)[0];
        const opened = () => document.querySelectorAll(".history .inline-files");
        const isOpen = (title) => commit(title)?.getAttribute("aria-expanded") === "true";
        const active = (title) => commit(title)?.getAttribute("aria-selected") === "true";
        const select = async (title) => {
          (await page.until(() => commit(title), title)).click();
          await page.until(() => isOpen(title) && active(title), `${title} expanded`);
        };
        const fileRows = () => document.querySelectorAll('.history [data-history-file-key]');
        const files = () => document.querySelector('.history .inline-files.active [aria-label="Changed files"]');
        const filter = () => document.querySelector('.history .inline-files.active input[aria-label="Filter files"]');
        const scroll = document.querySelector('.history .viewport');
        const pinnedTitle = () => scroll.querySelector('.file-list-title');
        const setFilter = (value) => {
          filter().value = value;
          filter().dispatchEvent(new Event("input", { bubbles: true }));
        };
        const chain = async (kind) => {
          const control = await page.until(() => [...document.querySelectorAll('aside .panel:not([hidden]) [aria-label="Commit chain"] .content:not(.current)')]
            .find((block) => page.words(block).endsWith(kind))?.querySelector("button"), kind);
          control.click();
        };
        await page.click("File list view");
        await page.click("View as List");
        await select("Many files");
        await page.until(() => files()?.querySelector(".diff-list-file"), "loaded commit files");
        if (files().querySelector(".diff-list-group")) throw new Error("The History file list still shows All Changes");
        const openChanges = async (title) => {
          commit(title).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
          // Every graph row also has an Open Changes button.
          const item = await page.until(() => page.all('[aria-label="Commit menu"] [role=menuitem]')
            .find(el => page.words(el) === "Open Changes"), `${title}: Open Changes in the commit menu`);
          item.click();
          await page.until(() => !item.isConnected && page.all("aside.panel .head-title").some(el => page.words(el) === title),
            `${title}: open changes in the right panel`);
        };
        await openChanges("Many files");
        const summary = () => {
          const headings = page.all("aside.panel .diff-toolbar.all-changes .diff-section-heading");
          const title = headings.length === 1 && headings[0].closest(".panel").querySelector(".head-title");
          if (title && page.words(title) === "Many files")
            return headings[0];
        };
        await page.until(() => {
          const heading = summary();
          const counts = heading?.querySelectorAll(".file-line-counts > span");
          return heading?.querySelector(".label")?.textContent === "All Changes" &&
            heading.querySelector(".diff-count")?.textContent === "301" &&
            counts.length === 2 && counts[0].textContent === "+301" && counts[1].textContent === "−0";
        }, "Many files: 301 files, +301 −0 in the right diff");
        if (fileRows().length >= 100 || scroll.scrollHeight < 7000) throw new Error("Files were not virtualized in History");
        const assertSpacing = (elements, label, step) => {
          const field = filter().closest(".search-control").getBoundingClientRect();
          const tools = filter().closest(".tools").getBoundingClientRect();
          const top = field.top - tools.top;
          const bottom = elements[0].getBoundingClientRect().top - field.bottom;
          if (Math.abs(top - 3) > 0.5 || Math.abs(bottom - 1) > 0.5)
            throw new Error(`${label}: expected filter gaps of 3 px and 1 px, got ${top} and ${bottom}`);
          const centers = elements.map((element) => {
            const { top, height } = element.getBoundingClientRect();
            return top + height / 2;
          });
          const intervals = centers.slice(1).map((center, i) => center - centers[i]);
          if (intervals.some((interval) => Math.abs(interval - step) > 0.5))
            throw new Error(`${label}: expected ${step} px between rows, got ${intervals.join(", ")}`);
        };
        const commitRows = files().querySelectorAll(".diff-list-file");
        assertSpacing([commitRows[0], commitRows[1]], "commit files", 25);
        const commitFilter = filter().closest(".search-control").getBoundingClientRect();
        const filterButton = () => filter().closest(".tools").querySelector('button[aria-label="File Filters"]');
        if (Math.abs(filterButton().getBoundingClientRect().right - commitRows[0].getBoundingClientRect().right) > 0.5)
          throw new Error("Filter files and the commit file rows do not share the same right edge");
        if (Math.abs(commitFilter.left - commitRows[0].querySelector(".history-file-icon").getBoundingClientRect().left) > 0.5)
          throw new Error("Filter files does not align with the commit file icons");
        filterButton().click();
        const option = name => page.all('[role=menuitemcheckbox]', name)[0];
        await page.until(() => option(".md") && option(".ts") && option("Added"), "extensions and change types");
        option("Added").click();
        await page.paint();
        option(".ts").click();
        await page.paint();
        option(".md").dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
        await page.until(() => summary()?.querySelector(".diff-count").textContent === "1 of 301" &&
          option(".ts").ariaChecked === "false" && option(".md").ariaChecked === "true", "isolate Markdown");
        const escape = () => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        escape();
        await page.until(() => document.activeElement === filterButton() && !option(".md"), "restore focus after Escape");
        filter().focus();
        setFilter("src/");
        await page.until(() => !fileRows().length && page.button("Reset All Filters"), "no matches");
        escape();
        await page.until(() => fileRows().length === 1 && filterButton().innerText === "2", "Escape clears just the text");
        setFilter("src/");
        await page.click("Reset All Filters");
        await page.until(() => summary()?.querySelector(".diff-count").textContent === "301" && scroll.scrollHeight > 7000,
          "reset path, status and extension together");
        const capsule = scroll.querySelector(".expanded-capsule.active");
        const capsuleStyle = capsule && getComputedStyle(capsule);
        if (!capsule || capsuleStyle.backgroundColor === "rgba(0, 0, 0, 0)" || capsuleStyle.boxShadow === "none" || capsuleStyle.pointerEvents !== "none" || pinnedTitle())
          throw new Error("The expanded commit needs a non-interactive tinted capsule, with no duplicate title before scrolling");
        const checkBand = async (label) => {
          await page.until(() => {
            const ticks = scroll.querySelector(".file-graph-ticks");
            const selected = files()?.querySelector('[aria-current="true"]')?.closest("[data-history-file-key]");
            if (!ticks || !selected) return false;
            const start = parseFloat(ticks.style.getPropertyValue("--selected-file-start"));
            const end = parseFloat(ticks.style.getPropertyValue("--selected-file-end"));
            const top = ticks.getBoundingClientRect().top;
            const box = selected.getBoundingClientRect();
            return Math.abs(top + start - box.top) <= 0.5 && Math.abs(top + end - box.bottom) <= 0.5;
          }, label + ": graph ticks aligned with the selected file");
        };
        setFilter("file-150.ts");
        const filtered = await page.until(() => page.all(".history button.diff-list-file", "file-150.ts")[0], "path filter");
        filtered.click();
        await page.until(() => document.querySelector(".history .diff-list-file[aria-current=true]"), "selected file");
        if (filter().value !== "file-150.ts" || !document.querySelector(".history .diff-list-file[aria-current=true]"))
          throw new Error("Opening a file lost its filter or selection");
        await checkBand("filtered");
        setFilter("");
        await page.until(() => scroll.scrollHeight > 7000, "unfiltered list height");
        await page.until(() => {
          const selected = files()?.querySelector('[aria-current=true]')?.getBoundingClientRect();
          const viewport = scroll.getBoundingClientRect();
          return selected && selected.top >= viewport.top && selected.bottom <= viewport.bottom + 1;
        }, "clearing the filter reveals the selected file by key");
        scroll.scrollTop = 3650;
        const fileAt = (name) => page.all(".history button.diff-list-file", name)[0];
        const previous = await page.until(() => fileAt("file-149.ts"), "previous file in the middle of the list");
        await checkBand("virtualized");
        previous.focus({ preventScroll: true });
        const pageKey = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        const index = () => Number(document.activeElement.closest("[data-history-file-index]")?.dataset.historyFileIndex);
        const start = index();
        pageKey("PageDown");
        await page.until(() => index() > start + 5, "Page Down focuses a file on the next page");
        pageKey("PageUp");
        await page.until(() => Math.abs(index() - start) <= 1, "Page Up returns focus within the file list");
        scroll.scrollTop += previous.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        const diffControl = page.button("Previous change");
        diffControl.focus({ preventScroll: true });
        const previousTab = navigator.platform.startsWith("Mac")
          ? { key: "ArrowLeft", code: "ArrowLeft", altKey: true, metaKey: true }
          : { key: "PageUp", code: "PageUp", ctrlKey: true };
        diffControl.dispatchEvent(new KeyboardEvent("keydown", { ...previousTab, bubbles: true, cancelable: true }));
        await page.until(() => fileAt("file-149.ts")?.getAttribute("aria-current") === "true", "previous file selected from the diff");
        await page.paint();
        const titleBottom = pinnedTitle()?.getBoundingClientRect().bottom;
        if (titleBottom === undefined || fileAt("file-149.ts").getBoundingClientRect().top < titleBottom - 0.5)
          throw new Error("The pinned title covers the file opened from the diff");
        fileAt("file-150.ts").click();
        scroll.scrollTop = 3650;
        await page.paint();
        const before = scroll.scrollTop;
        if (before < 3000) throw new Error(`The scroll never reached the middle: ${before}`);
        const pinned = await page.until(() => pinnedTitle()?.textContent.trim() === "Many files" && pinnedTitle(), "pinned title of the file list");
        const pinnedBox = pinned.parentElement.getBoundingClientRect();
        const cap = capsule.getBoundingClientRect();
        if (scroll.querySelector(".day-divider")) throw new Error("Today's commits should have no date strip");
        if (Math.abs(pinnedBox.top - scroll.getBoundingClientRect().top - 13) > 1 ||
            pinnedBox.left !== cap.left || pinnedBox.right !== cap.right ||
            pinnedBox.height !== filterButton().getBoundingClientRect().height || pinned.parentElement.querySelector("b") ||
            pinned.getAttribute("aria-label") !== "Scroll to start of files in Many files")
          throw new Error("The pinned title must span the capsule below the date and offer a way back to the list");
        await chain("parent");
        await page.until(() => opened().length === 2 && isOpen("Commit 2") && active("Commit 2"), "parent expanded");
        const singleRow = await page.until(() => files()?.querySelector(".list .diff-list-file"), "the parent’s single file");
        const listBottom = files().querySelector(".list").getBoundingClientRect().bottom;
        if (Math.abs(listBottom - singleRow.getBoundingClientRect().bottom) > 0.5)
          throw new Error("The single-file list reserves empty space below the file");
        await page.click("Back to History");
        await page.until(() => opened().length === 2 && isOpen("Many files") && active("Many files") &&
          Math.abs(scroll.scrollTop - before) < 4 &&
          page.all(".history .diff-list-file[aria-current=true]", "file-150.ts")[0], "Back restores the file and scroll");
        await page.click("Forward to History");
        await page.until(() => opened().length === 2 && isOpen("Commit 2") && active("Commit 2"), "Forward restores the parent");
        scroll.scrollTop = 0;
        await page.until(() => !pinnedTitle(), "the original title replaces the pinned copy at the top");
        await chain("child");
        await page.until(() => opened().length === 2 && isOpen("Many files") && active("Many files"), "child expanded");
        await chain("Uncommitted changes");
        await page.until(() => isOpen("Uncommitted changes") && active("Uncommitted changes") && opened().length === 3, "working copy expanded");
        if (document.querySelector('.inline-files.active .folder-name'))
          throw new Error("The inline working copy did not use List mode");
        const unstaged = await page.until(() => document.querySelector('.history [data-group=unstaged][data-path="src/f1.txt"]'), "remaining part");
        const staged = document.querySelector('.history [data-group=staged][data-path="src/f1.txt"]');
        if (!staged) throw new Error("The staged side of the same path disappeared");
        const stageAll = page.all('.history .ghead[data-group=unstaged] button', "Stage All")[0];
        if (filter() || !stageAll) throw new Error("One partially staged path should show Stage All and a magnifier");
        commit("Uncommitted changes").querySelector(".show-file-filter").click();
        await page.until(() => filter() && document.activeElement === filter(), "working copy filter focus");
        assertSpacing([document.querySelector('.history .ghead[data-group=unstaged]'), unstaged,
          document.querySelector('.history .ghead[data-group=staged]'), staged], "working copy groups", 24);
        const worktreeFilter = filter().closest(".search-control").getBoundingClientRect();
        if (Math.abs(filterButton().getBoundingClientRect().right - unstaged.getBoundingClientRect().right) > 0.5)
          throw new Error("File Filters and the working copy file rows do not share the same right edge");
        const workingIconLeft = unstaged.querySelector(".history-file-icon").getBoundingClientRect().left;
        if (Math.abs(worktreeFilter.left - workingIconLeft) > 0.5)
          throw new Error(`Filter files does not align with the working copy file icons: ${worktreeFilter.left} vs ${workingIconLeft}`);
        unstaged.querySelector(".name").click();
        await page.until(() => unstaged.querySelector('.name[aria-current="true"]') &&
          document.querySelector('aside .diff:not(.pane-hidden) [data-path="src/f1.txt"]'), "one working-copy file in diff");
        commit("Uncommitted changes").click();
        await page.until(() => !isOpen("Uncommitted changes") &&
          document.querySelector('aside .diff:not(.pane-hidden) [data-path="src/f1.txt"]'), "collapsing keeps the working-copy file diff");
        await openChanges("Uncommitted changes");
        await page.until(() => document.querySelector('aside .all-diffs [aria-label="Unstaged changes"]') &&
          document.querySelector('aside .all-diffs [aria-label="Staged changes"]'), "Open Changes restores the working-copy overview");
        const label = document.querySelector("aside .all-changes .heading-slot .label");
        if (!label || label.scrollWidth > label.clientWidth)
          throw new Error("The working copy should show the full All Changes label");
        if (isOpen("Uncommitted changes")) throw new Error("Open Changes should keep a collapsed working-copy list closed");
        await select("Uncommitted changes");
        await page.until(() => document.querySelector('.history [data-group=unstaged][data-path="src/f1.txt"]'), "working copy list reopened");
        if (document.querySelector(".history .name[aria-current=true]")) throw new Error("The worktree click left a file selected");
        document.querySelector('.history [data-group=unstaged][data-path="src/f1.txt"]').querySelector('[role="checkbox"]').click();
        await page.paint();
        if (document.querySelector('.history [data-group=staged][data-path="src/f1.txt"] [role="checkbox"]').getAttribute("aria-checked") === "true")
          throw new Error("Selecting the unstaged side changed the staged side");
        const workRow = commit("Uncommitted changes");
        if (!workRow.classList.contains("compact") && workRow.querySelector(".open-changes .file-count")?.textContent.trim() !== "1")
          throw new Error("Count a partially staged path once");
        const graphCommit = workRow.querySelector(".commit-link");
        const initialLeft = graphCommit.getBoundingClientRect().left;
        graphCommit.click();
        await page.until(() => document.querySelector('[aria-label="Staged changes"]') &&
          document.querySelector('.diff-section:has([aria-label="Staged changes"]) .file-toggle[aria-expanded=false]') &&
          document.querySelector('.diff-section:has([aria-label="Unstaged changes"]) .file-toggle[aria-expanded=false]'), "folded commit review");
        if (document.activeElement?.getAttribute("aria-label") !== "Commit summary") throw new Error("Commit lost Summary focus");
        const draft = document.activeElement;
        draft.value = "Keep the draft";
        draft.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector('[aria-label="Commit description"]').focus();
        graphCommit.click();
        await page.until(() => document.activeElement === draft, "second click returns to Summary");
        if (draft.value !== "Keep the draft" || !graphCommit.isConnected ||
            graphCommit.getBoundingClientRect().left !== initialLeft || !isOpen("Uncommitted changes"))
          throw new Error("Commit changed the draft, button position or expanded row");
        commit("Uncommitted changes").click();
        await page.until(() => !document.querySelector('.history .inline-files [aria-label="Working copy"]'), "second click collapses");
        (await page.until(() => document.querySelector("aside.panel .head-link:enabled"), "working copy HEAD")).click();
        await page.until(() => opened().length === 2 && isOpen("Many files") && active("Many files"), "parent of the working copy");
        (await page.until(() => page.all(".history button.diff-list-file", "README.md")[0], "README file")).click();
        await page.until(() => document.querySelector("aside.panel .diff-toolbar .caption")?.textContent.includes("File 1 of 301"), "single-file diff");
        commit("Many files").click();
        await page.until(() => !files() && document.querySelector("aside.panel .diff-toolbar .caption")?.textContent.includes("File 1 of 301"),
          "commit click closes the list and keeps the single-file diff");
        await openChanges("Many files");
        await page.until(() => summary()?.querySelector(".label")?.textContent === "All Changes", "Open Changes restores the commit overview");
      });
      const restarted = await ctx.start(dir);
      await restarted.js(async (page) => {
        page.all('[role="treeitem"]', "Many files")[0].click();
        await page.until(() => page.all(".history button.diff-list-file", "README.md")[0], "flat file list after restart");
        await page.click("File list view");
        if (page.button("View as List")?.getAttribute("aria-checked") !== "true") throw new Error("Restart did not preserve List mode");
      });
      assert.match(git(dir, "diff", "--cached"), /staged edit/);
      assert.match(git(dir, "diff"), /remaining edit/);
    },
  },
  {
    name: "history keeps lists open when selecting other entries and their files",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/independent-history`, 2);
      write(dir, "src/f1.txt", "Working edit\n");
      write(dir, "src/f2.txt", "Staged edit\n");
      git(dir, "add", "src/f2.txt");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = (title) => page.all('.history [role="treeitem"]', title)[0];
        const block = (title) => document.getElementById(row(title)?.getAttribute("aria-controls"));
        const files = (title) => block(title)?.querySelector("button.diff-list-file");
        const selected = (title) => row(title)?.getAttribute("aria-selected") === "true";
        const worktree = "Uncommitted changes";
        const copyFile = () => block(worktree)?.querySelector('[data-path="src/f1.txt"] .name');
        (await page.until(() => row("Commit 2"), "commit loaded")).click();
        await page.until(() => files("Commit 2"), "first list");
        row("Commit 2").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.click("Open Changes");
        row("Commit 1").click();
        await page.until(() => files("Commit 1") && files("Commit 2") &&
          document.querySelector('aside .diff [data-path="src/f2.txt"]'), "both commit lists and the earlier All Changes view");
        row(worktree).click();
        await page.until(() => copyFile() && files("Commit 1") && files("Commit 2"), "both commits and working copy");
        files("Commit 2").click();
        await page.until(() => selected("Commit 2") && files("Commit 2")?.matches('[aria-current=true]') &&
          document.querySelector("aside .diff-toolbar .caption"), "a file activates its previously opened commit");
        copyFile().click();
        await page.until(() => selected(worktree) && copyFile()?.matches('[aria-current=true]') &&
          document.querySelector('aside .diff:not(.pane-hidden) [data-path="src/f1.txt"]'), "a file activates its previously opened working copy");
        if (files("Commit 2").matches('[aria-current=true]')) throw new Error("The inactive commit still highlights its file");
        row(worktree).click();
        await page.until(() => !block(worktree) && files("Commit 1") && files("Commit 2") &&
          document.querySelector('aside .diff:not(.pane-hidden) [data-path="src/f1.txt"]'), "first click closes only the working copy and keeps its diff");
        files("Commit 2").click();
        const changes = await page.until(() => [...document.querySelectorAll('aside [aria-label="Commit chain"] .content:not(.current)')]
          .find((item) => page.words(item).endsWith(worktree))?.querySelector("button"), "working-copy link");
        changes.click();
        await page.until(() => selected(worktree) && copyFile(), "chain opens the working copy");
        row(worktree).click();
        await page.until(() => !block(worktree), "close the working copy after following the chain");
        await page.click("Back to History");
        await page.until(() => selected("Commit 2") && files("Commit 2")?.matches('[aria-current=true]'), "Back restores the selected commit file");
        if (block(worktree)) throw new Error("Back reopened a list the user closed");
        row("Commit 1").click();
        await page.until(() => selected("Commit 1") && !block("Commit 1") && files("Commit 2")?.matches('[aria-current=true]'),
          "selecting another already-open commit collapses its list and keeps the open file");
        row("Commit 1").click();
        await page.until(() => block("Commit 1") && selected("Commit 1") && files("Commit 2")?.matches('[aria-current=true]'),
          "the next click reopens just that list");

        const openChanges = (title) => row(title)?.querySelector('button[aria-label="Open Changes"]');
        const clickCountPart = async (title, part) => {
          const button = openChanges(title);
          if (row(title).classList.contains("compact")) return button.click();
          const target = await page.until(() => button.querySelector(part), "file count action");
          const box = target.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          if (hit?.closest("button") !== button) throw new Error(`${part} missed Open Changes`);
          hit.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        };
        const allChanges = () => document.querySelector("aside .diff-toolbar.all-changes");
        await clickCountPart("Commit 1", ".file-count");
        await page.until(() => allChanges() && document.querySelector('aside .diff [data-path="src/f1.txt"]'),
          "the row action opens All Changes for the expanded commit");
        if (!block("Commit 1") || !block("Commit 2") || block("Commit 1").querySelector(".diff-list-group"))
          throw new Error("Open Changes changed the open lists or added a row inside the file list");
        files("Commit 1").click();
        await page.until(() => files("Commit 1").matches('[aria-current=true]') && !allChanges(), "single-file diff");
        row("Commit 1").click();
        await page.until(() => !block("Commit 1"), "the list is collapsed again");
        await clickCountPart("Commit 1", ".plain-file");
        await page.until(allChanges, "the row action opens All Changes for the collapsed commit");
        if (block("Commit 1") || !block("Commit 2"))
          throw new Error("Open Changes changed the expanded commit lists");

        const workingOverview = () => document.querySelector('aside .all-diffs [aria-label="Unstaged changes"]') &&
          document.querySelector('aside .all-diffs [aria-label="Staged changes"]');
        await clickCountPart(worktree, ".file-count");
        await page.until(() => selected(worktree) && workingOverview(), "the closed working copy opens both diff sections");
        if (block(worktree) || !block("Commit 2"))
          throw new Error("Open Changes changed the expanded lists from a closed working copy");
        row(worktree).click();
        (await page.until(copyFile, "working copy file in the reopened list")).click();
        await page.until(() => copyFile().matches('[aria-current=true]') && !workingOverview(), "working-copy single-file diff");
        await clickCountPart(worktree, ".plain-file");
        await page.until(() => workingOverview() && copyFile() && !copyFile().matches('[aria-current=true]'),
          "the open working copy returns to both diff sections");
        if (!block("Commit 2") || block("Commit 1"))
          throw new Error("Open Changes changed the expanded commit lists from an open working copy");
        row(worktree).click();
        await page.until(() => !block(worktree), "working copy closed before Commit");
        openChanges("Commit 2").click();
        await page.until(() => selected("Commit 2"), "another diff before Commit");
        const button = row(worktree).querySelector(".commit-link");
        const left = button.getBoundingClientRect().left;
        button.click();
        await page.until(() => document.activeElement?.getAttribute("aria-label") === "Commit summary", "Commit from the graph");
        if (block(worktree) || !block("Commit 2") || button.getBoundingClientRect().left !== left)
          throw new Error("Opening Commit shifted the button or toggled a list");
      });
    },
  },
  {
    name: "history lends unused diff budget across sections and keeps the visible tail during unstage",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/shared-diff-budget`, 1);
      const paths = Array.from({ length: 111 }, (_, i) => `src/short-${String(i).padStart(3, "0")}.ts`);
      for (const file of paths) write(dir, file, "export const value = 0;\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Add short files");
      for (const file of paths) write(dir, file, "export const value = 1;\n");
      git(dir, "add", ...paths.slice(1));
      const app = await ctx.start(dir);
      await app.js(async (page, tailPath) => {
        const row = await page.until(() => page.all('.history [role="treeitem"]', "Uncommitted changes")[0], "working copy");
        row.querySelector('button[aria-label="Open Changes"]').click();
        const root = await page.until(() => document.querySelector("aside .all-diffs"), "all changes");
        const toggle = await page.until(() => page.all("aside .all-changes .diff-section-heading:not(:disabled)")[0], "all changes toggle");
        if (toggle.ariaExpanded !== "true") toggle.click();
        const staged = () => root.querySelector('.diff-section:has([aria-label="Staged changes"])');
        const tail = () => staged()?.querySelector(`section.file[data-path="${tailPath}"]`);
        const original = await page.until(tail, "the larger section uses the spare budget");
        if (staged().querySelector("button.more")) throw new Error("The shared budget should fit this entire section");
        original.scrollIntoView({ block: "center" });
        await page.paint();
        const unstage = await page.until(() => staged()?.querySelector('section.file[data-path="src/short-001.ts"] header button[data-tooltip="Take the whole file out of the next commit"]:not(:disabled)'),
          "the first staged file can be unstaged");
        unstage.click();
        await page.until(() => root.querySelector('.diff-section:has([aria-label="Unstaged changes"]) section.file[data-path="src/short-001.ts"]'),
          "the refreshed sections show the unstaged file");
        await page.until(tail, "the end of Staged is shown");
        if (tail() !== original) throw new Error("Refreshing the sections unmounted a file that still fits the shared budget");
      }, paths.at(-1));
    },
  },
  {
    name: "history exits comparisons through the file list and stages with Alt Enter",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/history-compare-keys`, 2);
      write(dir, "src/f2.txt", "working copy edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = title => page.all('.history [role="treeitem"]', title)[0];
        const block = title => document.getElementById(row(title)?.getAttribute("aria-controls"));
        const file = (title, path) => block(title)?.querySelector(`button[data-tooltip^="${path}"], [data-path="${path}"] button.name`);
        const key = (node, value, extra = {}) => {
          node.focus({ preventScroll: true });
          node.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...extra }));
        };
        (await page.until(() => row("Commit 2"), "commit history")).click();
        const commitFile = await page.until(() => file("Commit 2", "src/f2.txt"), "file of the selected commit");
        commitFile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        const failures = [];
        const failed = event => failures.push(String(event.reason));
        window.addEventListener("unhandledrejection", failed);
        await page.click("Compare with Working Copy");
        const comparison = () => page.all("aside.panel .count", "Compare with Working Copy")[0];
        await page.until(comparison, "working copy comparison");
        key(commitFile, "Enter");
        await page.until(() => !comparison() && document.activeElement?.matches("aside.panel .diff > .scroll"),
          "Enter leaves the comparison and focuses the commit's diff");

        const worktree = "Uncommitted changes";
        const change = () => file(worktree, "src/f2.txt");
        row(worktree).click();
        key(await page.until(change, "working copy file"), "Enter");
        await page.until(() => document.activeElement?.matches("aside.panel .diff > .scroll") &&
          change().closest('[data-group="unstaged"]'), "Enter opens the unstaged file");
        key(change(), "Enter", { altKey: true });
        await page.until(() => change()?.closest('[data-group="staged"]'), "Alt+Enter stages the file");
        await page.click("Commit…");
        await page.click("Amend");
        const fromLast = await page.until(() => block(worktree)?.querySelector('button[data-group="amend"][data-path="src/f2.txt"]'),
          "the committed file in Amend");
        key(fromLast, "Enter");
        await page.until(() => document.activeElement?.matches("aside.panel .diff > .scroll") &&
          page.all("aside.panel .diff-toolbar .caption", "Amend keeps these changes in the commit")[0], "Enter focuses the Amend diff");
        window.removeEventListener("unhandledrejection", failed);
        if (failures.length) throw Error(failures.join("\n"));
      });
      assert.match(git(dir, "diff", "--cached"), /working copy edit/);
    },
  },
  {
    name: "history compares from an anchored search above and below the row",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/compare-search`, 35);
      git(dir, "switch", "-qc", "topic");
      git(dir, "commit", "--allow-empty", "-qm", "Adjust balance interval");
      const base = git(dir, "rev-parse", "--short=7", "HEAD");
      git(dir, "commit", "--allow-empty", "-qm", "Complete setup");
      git(dir, "remote", "add", "origin", dir);
      git(dir, "update-ref", "refs/remotes/origin/main", "refs/heads/main");
      git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(dir, "update-ref", "refs/remotes/origin/topic", "HEAD~1");
      git(dir, "branch", "--set-upstream-to=origin/topic", "topic");
      git(dir, "tag", "balance-v1", "HEAD~1");
      const app = await ctx.start(dir);
      await app.js(async (page, base) => {
        const row = await page.until(() => page.all('.history [role="treeitem"]', "Complete setup")[0]);
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        const remote = await page.comparisonItem("Remote");
        if (!page.words(remote).includes("origin/topic") || !page.all('.submenu [role="menuitem"]', "Merge Base").some(el => page.words(el).includes("origin/main")))
          throw new Error("Missing checkout comparison shortcuts");
        await page.click("Branch, Tag or Commit…");
        const dialog = await page.until(() => page.all('[role="dialog"][aria-label="Compare with"]')[0]);
        const field = dialog.querySelector("input");
        if (document.activeElement !== field) throw new Error("Comparison search did not take focus");
        const rect = row.getBoundingClientRect();
        const popup = dialog.getBoundingClientRect();
        if (Math.abs(rect.top - popup.top) > 1 || Math.abs(rect.right + 6 - popup.left) > 1) throw new Error("Search is not beside the top row");
        field.value = base.slice(0, 5);
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.all('[role="option"]', "Adjust balance interval")[0], "commit by short SHA");
        field.value = "balance";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.all('[role="option"]', "balance-v1").length &&
          page.all('[role="option"]', "Adjust balance interval").length, "branches and commits in one picker");
      }, base);
      await app.js(async (page) => {
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => document.activeElement?.matches('.history [role="tree"]'), "Escape restores graph focus");
        const bottom = document.querySelector('.history [role="region"][aria-label="History graph and files"]').getBoundingClientRect().bottom;
        const row = page.all('.history [role="treeitem"]').filter(el => el.getBoundingClientRect().bottom <= bottom).at(-1);
        const rect = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        (await page.comparisonItem("Branch, Tag or Commit…")).click();
        const dialog = await page.until(() => page.all('[role="dialog"][aria-label="Compare with"]')[0]);
        const field = dialog.querySelector("input");
        if (document.activeElement !== field) throw new Error("Bottom search did not take focus");
        const y = field.getBoundingClientRect().top;
        if (Math.abs(rect.bottom - dialog.getBoundingClientRect().bottom) > 1 || dialog.querySelector('[role="listbox"]').getBoundingClientRect().bottom > y)
          throw new Error("Results should open above the bottom row");
        field.value = "never match this";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.words(dialog).includes("No matching"), "no matches");
        field.value = "@EXAMPLE.com interval";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.all('[role="option"][aria-selected="true"]', "fixture@example.com").some(el => page.words(el).includes("Adjust balance interval")), "message and email");
        if (Math.abs(field.getBoundingClientRect().top - y) > 1 || row.getBoundingClientRect().top !== rect.top)
          throw new Error("Filtering moved the search field or its commit");
      });
      await app.js(async (page, base) => {
        const dialog = document.querySelector('[role="dialog"][aria-label="Compare with"]');
        const target = dialog.querySelector(".context .sha").textContent;
        if (document.activeElement !== dialog.querySelector("input")) throw new Error("Search lost focus during filtering");
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await page.until(() => document.querySelector(`.compare [aria-label="Base ${base}"]`) &&
          document.querySelector(`.compare [aria-label="Compare ${target}"]`), "search result compared to the clicked SHA");
      }, base);
    },
  },
  {
    name: "history compares from the merge base after the branches diverge",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/compare-merge-base`, 3);
      git(dir, "remote", "add", "origin", dir);
      git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(dir, "switch", "-qc", "payments", "HEAD~1");
      write(dir, "payments.txt", "parent work\n");
      git(dir, "add", "payments.txt");
      git(dir, "commit", "-qm", "Payment support");
      git(dir, "update-ref", "refs/remotes/origin/feature/payments", "HEAD");
      git(dir, "branch", "--set-upstream-to=origin/feature/payments", "payments");
      git(dir, "switch", "-qc", "topic");
      write(dir, "topic.txt", "topic only\n");
      git(dir, "add", "topic.txt");
      git(dir, "commit", "-qm", "Topic change");
      git(dir, "switch", "-q", "payments");
      git(dir, "cherry-pick", "main");
      git(dir, "update-ref", "refs/remotes/origin/feature/payments", "HEAD");
      git(dir, "switch", "-q", "topic");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = await page.until(() => page.all('.history [role="treeitem"]', "Topic change")[0]);
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        const mergeBase = await page.comparisonItem("Merge Base");
        if (!page.words(mergeBase).includes("origin/feature/payments")) throw new Error("Missing parent branch upstream");
        mergeBase.click();
        await page.until(() => page.all('.compare [role="radio"][aria-checked="true"]', "From Common Ancestor").length &&
          page.button("Base origin/feature/payments") &&
          document.querySelector('.compare button[data-tooltip="topic.txt"]'), "changes from the common ancestor");
        if (document.querySelector('.compare button[data-tooltip="src/f3.txt"], .compare button[data-tooltip="payments.txt"]'))
          throw new Error("Merge base comparison included a change from the parent branch");
        await page.click("Tip to Tip");
        await page.until(() => document.querySelector('.compare button[data-tooltip="src/f3.txt"]'), "parent-only file in Tip to Tip");
      });
      assert.equal(git(dir, "config", "--local", "--get", "branch.topic.vscode-merge-base"), "origin/feature/payments");
    },
  },
  {
    name: "history compares the highlighted commit and offers a separate patch range",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/graph-selection`, 4);
      const base = git(dir, "rev-parse", "HEAD~2").slice(0, 7);
      const target = git(dir, "rev-parse", "HEAD~1").slice(0, 7);
      const app = await ctx.start(dir);
      await app.js(async (page, base, target) => {
        const row = n => page.all('.history [role="treeitem"]', "Commit " + n)[0];
        (await page.until(() => row(4), "head")).querySelector('[aria-label="Open Changes"]').click();
        await page.until(() => page.all("aside.panel h1", "Commit 4").length, "head diff");
        for (const [n, modifiers] of [[1, { metaKey: true }], [3, { ctrlKey: true }], [2, { shiftKey: true }]]) {
          row(n).dispatchEvent(new MouseEvent("click", { bubbles: true, ...modifiers }));
          await page.paint();
          const picked = page.all('.history [role="treeitem"][aria-selected="true"]');
          if (picked.length !== 1 || picked[0] !== row(n) || !page.all("aside.panel h1", "Commit 4").length)
            throw new Error("Modifier click must keep one selection and preserve the open diff");
        }
        row(2).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        const parent = await page.until(() => page.button("Compare with…"), "comparison submenu");
        const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        parent.focus();
        key("ArrowRight");
        await page.until(() => document.activeElement?.matches('.submenu [role="menuitem"]'), "comparison submenu focus");
        const commands = page.all('.submenu [role="menuitem"]');
        if (commands.length !== 4 || commands.some(item => !item.querySelector("svg")) || !page.button("Branch, Tag or Commit…"))
          throw new Error("Expected four comparison commands with icons");
        for (const [label, reason] of [
          ["Selected Commit", "Select a different commit first."],
          ["Remote", "No upstream configured for main."],
          ["Merge Base", "No base branch found."],
        ]) {
          const item = commands.find(el => el.getAttribute("aria-disabled") === "true" && page.words(el).startsWith(label));
          if (!item || !page.words(item).includes(reason)) throw new Error("Missing reason for " + label);
          item.click();
          await page.paint();
          if (!page.visible(item) || document.querySelector(".compare")) throw new Error(label + " responded to a click");
        }
        key("ArrowLeft");
        await page.until(() => document.activeElement === parent && !document.querySelector(".submenu"), "return to Compare with…");
        key("Escape");
        await page.until(() => !document.querySelector('[role="menu"]'), "dismiss comparisons");
        row(3).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.click("Patches");
        const actions = page.all('.submenu [role="menuitem"]').map(page.words).join(" ");
        if (!actions.includes("Save as Patch…") || !actions.includes("Save 2 Commits as Patches…") || !actions.includes(base + " → " + target))
          throw new Error("Incorrect patch actions: " + actions);
        (await page.until(() => page.all('.submenu [role="menuitem"]', "Save 2 Commits as Patches")[0])).click();
        await page.until(() => page.button("Save Patches"), "range preview");
        await page.click("Cancel");
        row(3).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        const item = await page.comparisonItem("Selected Commit");
        if (!page.words(item).includes(base)) throw new Error("Compared against the open diff");
        item.click();
        await page.until(() => document.querySelector(`.compare [aria-label="Base ${base}"]`) &&
          document.querySelector(`.compare [aria-label="Compare ${target}"]`) &&
          document.querySelector('.compare button[data-tooltip="src/f3.txt"]'), "selected snapshots and file");
        const titled = (label, sha, subject) => {
          const button = document.querySelector(`.compare [aria-label="${label} ${sha}"]`);
          return button?.innerText.includes(subject) && button.dataset.tooltip.endsWith(" · " + subject);
        };
        if (!titled("Base", base, "Commit 2") || !titled("Compare", target, "Commit 3"))
          throw new Error("Missing commit titles in Compare");
        await page.click("Swap Base and Compare");
        await page.until(() => titled("Base", target, "Commit 3") && titled("Compare", base, "Commit 2"), "titles follow swapped commits");
      }, base, target);
    },
  },
  {
    name: "history compares after scrolling and Escape restores the graph",
    async run(ctx) {
      const app = await ctx.start(repo(`${ctx.dir}/compare-escape`, 40));
      await app.js(async (page) => {
        const row = n => page.all('.history [role="treeitem"]', "Commit " + n)[0];
        const scroll = () => document.querySelector(".history .viewport");
        const escape = (extra = {}) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown",
          { key: "Escape", bubbles: true, cancelable: true, ...extra }));
        (await page.until(() => row(40))).querySelector('[aria-label="Open Changes"]').click();
        await page.until(() => page.all("aside.panel h1", "Commit 40").length);
        scroll().scrollTop = 320;
        await page.paint();
        row(25).click();
        await page.until(() => row(25)?.matches('[aria-selected="true"]') && page.all(".history .diff-list-file", "f25.txt").length);
        scroll().scrollTop = 320;
        await page.paint();
        if (Math.abs(scroll().scrollTop - 320) > 1) throw new Error("History must be scrolled before comparing");
        const top = row(31).getBoundingClientRect().top;
        row(31).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        (await page.comparisonItem("Selected Commit")).click();
        await page.until(() => page.all('.compare .subject', "Commit 25").length);
        await page.click("Swap Base and Compare");
        await page.until(() => page.all('.compare .refs button', "Commit 31")[0]?.getAttribute("aria-label").startsWith("Base ") &&
          page.all('.compare input[aria-label="Filter commits"]').length, "reversed comparison");
        await page.click("Git Commands");
        escape();
        await page.until(() => !document.querySelector(".compare .popup") && document.activeElement === page.button("Git Commands"), "Escape closes commands");
        const base = document.querySelector(".compare .refs button");
        for (const blur of [false, true]) {
          base.click();
          await page.until(() => document.activeElement.matches('.compare [role="combobox"]'), "Base search");
          const input = document.activeElement;
          escape({ isComposing: true });
          await page.paint();
          if (document.activeElement !== input) throw new Error("IME Escape dismissed Base");
          if (blur) input.blur();
          escape();
          await page.until(() => document.activeElement === base && !document.querySelector(".compare [role=listbox]"), "Escape closes Base");
        }
        for (const label of ["Filter commits", "Filter files"]) {
          const field = document.querySelector(`.compare input[aria-label="${label}"]`);
          field.focus();
          field.value = "no matches";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          await page.paint();
          escape();
          await page.until(() => field.isConnected && !field.value, "Escape clears " + label);
        }
        const fileMenu = async () => {
          const file = await page.until(() => page.all('.compare [data-file-focus][data-tooltip="src/f31.txt"]')[0]);
          file.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
          return page.until(() => page.all('[role="menuitem"]', "Compare with Working Copy")[0], "file menu");
        };
        await fileMenu();
        escape();
        await page.until(() => base.isConnected && !document.querySelector('[role="menu"]'), "Escape closes only the context menu");
        (await fileMenu()).click();
        await page.until(() => page.button("Close the comparison"), "working copy panel");
        const empty = await page.until(() => document.querySelector('.compare [data-file-list="working"]'), "unchanged working copy");
        if (!empty.querySelector('[aria-label="File list view"]') || !empty.querySelector('[aria-label="Show file filter"]') ||
            empty.querySelector(".diff-list-file") || !page.words(empty).includes("No changed files")) throw Error(page.words(empty));
        await fileMenu();
        escape();
        await page.paint();
        if (!page.button("Close the comparison") || document.querySelector('[role="menu"]'))
          throw new Error("Closing the menu also closed the working copy panel");
        escape();
        await page.until(() => base.isConnected && !page.button("Close the comparison"), "Escape returns to the comparison");
        base.click();
        (await page.until(() => page.all('.compare [role="option"]', "main")[0])).click();
        const search = await page.until(() => page.button("Base main") && document.querySelector('.compare input[aria-label="Filter commits"]'), "changed base");
        search.value = "Commit 39";
        search.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.all(".compare .group", "1 of 15").length, "commit filter after changing Base");
        page.button("Swap Base and Compare").focus();
        escape();
        await page.until(() => search.isConnected && !search.value, "Escape clears the filter even after focus moves");
        escape({ isComposing: true });
        escape({ repeat: true });
        escape({ shiftKey: true });
        await page.paint();
        if (!document.querySelector(".compare")) throw new Error("Non-plain Escape left Compare");
        escape();
        await page.until(() => document.activeElement.matches('.history [role="tree"]') &&
          row(25)?.matches('[aria-selected="true"][aria-expanded="true"]') &&
          Math.abs(scroll().scrollTop - 320) < 2 && Math.abs(row(31).getBoundingClientRect().top - top) < 2 &&
          page.all("aside.panel h1", "Commit 40").length, "Escape restores scroll, graph pick, focus and open diff");
        await page.paint();
        if (Math.abs(scroll().scrollTop - 320) >= 2) throw new Error("History moved after focus returned");
      });
    },
  },
  {
    name: "history compares two commits over temporary detail panels",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/compare-over-panel`, 2);
      const source = repo(`${ctx.dir}/module-source`, 1);
      git(dir, "-c", "protocol.file.allow=always", "submodule", "add", source, "libs/demo");
      git(dir, "commit", "-qm", "Add demo submodule");
      git(dir, "switch", "-qc", "ephemeral");
      write(dir, "src/lost.txt", "Only in the reflog\n");
      git(dir, "add", "src/lost.txt");
      git(dir, "commit", "-qm", "Lost after leaving branch");
      git(dir, "switch", "-q", "main");
      git(dir, "branch", "-D", "ephemeral");
      const app = await ctx.start(dir);
      const compare = async page => {
        page.all('.history [role="treeitem"]', "Commit 1")[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        (await page.comparisonItem("Selected Commit")).click();
        await page.until(() => page.all(".compare [data-compare-row]", "Commit 1").length &&
          page.all(".compare [data-compare-row]", "Commit 2").length, "the two commits in Compare");
      };

      await app.js(async (page) => {
        const row = title => page.all('.history [role="treeitem"]', title)[0];
        const commit = await page.until(() => row("Commit 2"), "commit to compare");
        commit.querySelector('button[aria-label="Open Changes"]').click();
        await page.until(() => page.all("aside.panel h1", "Commit 2")[0], "Commit 2 open in the details");
        const demo = await page.until(() => document.querySelector('nav[aria-label="Sidebar"] button[data-tooltip^="libs/demo ·"]'),
          "submodule sidebar row");
        demo.click();
        await page.until(() => page.all("aside.panel h2", "demo Submodule")[0], "submodule details");
      });
      await app.js(compare);
      await app.js(async page => {
        await page.click("Operation Log");
        await page.click("Git Reflog");
        await page.click("Lost only");
        (await page.until(() => page.all('[aria-label="Git Reflog"] .toggle', "Lost after leaving branch")[0], "the lost commit")).click();
        await page.click("Show in History");
        await page.until(() => page.all("aside.panel", "Lost after leaving branch")[0], "lost commit details");
      });
      await app.js(standaloneFiles, "lost", "src/lost.txt", true);
      await app.js(async page => {
        const file = document.querySelector('.standalone-files button[data-tooltip="src/lost.txt"]');
        file.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.until(() => page.button("Cherry-Pick This File"), "cherry-pick a lost file");
        if (page.button("Revert This File")) throw new Error("Lost file offers Revert");
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => !page.button("Cherry-Pick This File"), "file menu closed");
      });
      await app.js(compare);
    },
  },
  {
    name: "history moves focus through commits and files without changing the open diff",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/history-keyboard`, 40);
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const graph = document.querySelector('[aria-label="Commits"]');
        const row = (title) => page.all('.history [role="treeitem"]', title)
          .find((item) => page.words(item.querySelector(".summary")) === title);
        const isOpen = (title) => row(title)?.getAttribute("aria-expanded") === "true";
        const selected = (title) => row(title)?.getAttribute("aria-selected") === "true";
        const press = (key, extra = {}) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
        const focused = (title) => document.activeElement === graph && graph.getAttribute("aria-activedescendant") === row(title)?.id;
        const file = (title) => document.querySelector(`.inline-files[aria-label="Files in ${title}"] button[data-file-focus]`);
        (await page.until(() => row("Commit 39"), "History loaded")).click();
        await page.until(() => selected("Commit 39") && isOpen("Commit 39"), "one list opened by a click");
        await page.until(() => file("Commit 39"), "files in the expanded commit");
        press("ArrowDown");
        await page.until(() => document.activeElement === file("Commit 39") && !file("Commit 39").matches('[aria-current=true]'), "Down focuses the file without opening it");
        press(" ");
        await page.until(() => file("Commit 39").matches('[aria-current=true]'), "Space opens the file and keeps focus in the tree");
        press("ArrowDown");
        await page.until(() => focused("Commit 38") && selected("Commit 39"), "Down leaves the list and keeps the current diff");
        press("ArrowUp");
        await page.until(() => document.activeElement === file("Commit 39"), "Up enters the previous list at its last file");
        press("ArrowDown");
        await page.until(() => focused("Commit 38"), "Down returns to the next commit");
        press("ArrowRight");
        await page.until(() => file("Commit 38") && focused("Commit 38"), "Right opens the focused commit without selecting it");
        press("ArrowRight");
        await page.until(() => document.activeElement === file("Commit 38") && file("Commit 39").matches('[aria-current=true]'), "Right enters the open list");
        press("Enter");
        await page.until(() => file("Commit 38").matches('[aria-current=true]') && document.activeElement?.closest("aside.panel"),
          "Enter opens the focused file and moves focus to the diff");
        file("Commit 38").focus();
        press("ArrowLeft");
        await page.until(() => focused("Commit 38"), "Left returns to the parent commit");
        press("ArrowLeft");
        await page.until(() => !isOpen("Commit 38") && focused("Commit 38"), "Left on an open commit collapses it");
        press("Home");
        await page.until(() => focused("Commit 40") && selected("Commit 38"), "Home focuses the first commit without selecting it");
        const action = row("Commit 40").querySelector('button[aria-label="Open Changes"]');
        press("Tab");
        await page.until(() => document.activeElement === action && getComputedStyle(action).opacity === "1", "Tab reveals and focuses Open Changes");
        press("Tab", { shiftKey: true });
        await page.until(() => focused("Commit 40"), "Shift+Tab returns from Open Changes to the same commit");
        press("Tab");
        press("ISO_Left_Tab", { code: "Tab", shiftKey: true });
        await page.until(() => focused("Commit 40"), "Shift+Tab also returns when the platform only provides the Tab code");
        press("Enter");
        await page.until(() => selected("Commit 40") && isOpen("Commit 40"), "Enter selects and opens the focused commit");
        press(" ");
        await page.until(() => !isOpen("Commit 40"), "Space closes the focused list");
        row("Commit 40").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.click("Open Changes");
        const viewport = document.querySelector(".history .viewport");
        viewport.scrollTop = viewport.scrollHeight;
        await page.click("Go to the newest commit");
        await page.until(() => selected("Commit 40") && viewport.scrollTop === 0, "Top returns to the first row");
        if (isOpen("Commit 40") || !isOpen("Commit 39")) throw new Error("Top changed which lists were open");
        await page.click("Hide Graph");
        await page.click("Show Graph");
        await page.until(() => selected("Commit 40") && isOpen("Commit 39"), "selection and opened list restored");
        if (isOpen("Commit 40") || isOpen("Commit 38")) throw new Error("Restoring the graph opened a list");
      });
    },
  },
  {
    name: "history switches lists and nested trees together",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/tree-history`, 1);
      for (const file of ["app/src/lib/alpha.ts", "app/src/lib/beta.ts", "app/src/workers/nested/run.ts", "app/src/readme.md", "README.md"]) {
        write(dir, file, "initial content\n");
      }
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Nested files");
      write(dir, "app/src/lib/alpha.ts", "staged edit\n");
      write(dir, "app/src/lib/beta.ts", "second staged edit\n");
      write(dir, "README.md", "root staged edit\n");
      git(dir, "add", "app/src/lib", "README.md");
      write(dir, "app/src/lib/alpha.ts", "staged edit\nunstaged edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = (title) => page.all('.history [role="treeitem"]', title)[0];
        const block = (title) => document.getElementById(row(title)?.getAttribute("aria-controls"));
        const folder = (scope, path) => scope?.querySelector(`button.folder-name[data-tooltip="${path}"]`);
        const commit = "Nested files";
        const worktree = "Uncommitted changes";
        const path = "app/src/lib/alpha.ts";
        const file = () => block(commit)?.querySelector(`button.diff-list-file[data-tooltip="${path}"]`);
        const modeButton = () => document.querySelector('.history .graph-tools button[aria-label="File list view"]');
        const chooseMode = async (name) => {
          (await page.until(modeButton, "the graph's file list menu")).click();
          await page.click(`View as ${name}`);
        };
        (await page.until(() => row(commit), commit)).click();
        (await page.until(file, path)).click();
        row(worktree).click();
        const changes = () => block(worktree);
        const group = (name) => changes()?.querySelector(`.group[data-drop="${name}"]`);
        await chooseMode("Tree");
        await page.until(() => folder(block(commit), "app/src/workers/nested") &&
          folder(group("unstaged"), "app/src/lib") && folder(group("staged"), "app/src/lib"), "nested trees in all open lists");
        const collapse = modeButton().previousElementSibling;
        if (document.querySelectorAll('.history button[aria-label="File list view"]').length !== 1 ||
          collapse?.getAttribute("aria-label") !== "Collapse All File Lists" ||
          !collapse.previousElementSibling?.querySelector('[aria-label="How to read the graph"]'))
          throw new Error("The graph should show help, Collapse All and the file list menu in order");
        if (!folder(block(commit), "app/src/workers/nested").textContent.includes("workers / nested"))
          throw new Error("A chain of single-child folders was not joined");
        if (file().textContent.includes("app/src/lib/")) throw new Error("The filename repeats its path in Tree mode");
        const staged = folder(group("staged"), "app/src/lib");
        const unstaged = folder(group("unstaged"), "app/src/lib");
        for (const [parent, leaf] of [
          [folder(block(commit), "app/src/lib"), file()],
          [staged, group("staged").querySelector(`[data-path="${path}"]`)],
        ]) {
          const left = (row, selector) => row.querySelector(selector).getBoundingClientRect().left;
          if (left(leaf, ".history-file-icon") - left(parent, ".history-folder-icon") !== 8 ||
              left(leaf, ".path-name") - left(parent, ".history-folder-icon + span") !== 8)
            throw new Error("The file icon and name should start one tree level after the folder");
        }
        const rowGuides = (element) => [...element.closest(".tree-row").querySelector(".guides").children];
        unstaged.click();
        await page.until(() => unstaged.getAttribute("aria-expanded") === "false" &&
          group("staged").querySelector(`[data-path="${path}"]`) &&
          !group("unstaged").querySelector(`[data-path="${path}"]`), "folders fold independently");
        if (rowGuides(unstaged).length !== 1) throw new Error("A closed folder draws its own guide");
        unstaged.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
        await page.until(() => group("unstaged").querySelector(`[data-path="${path}"]`), "ArrowRight opens the folder");
        const guides = staged.closest(".tree-row").querySelector(".guides");
        staged.focus();
        await page.until(() => Number(getComputedStyle(guides).opacity) > 0.9, "focused tree reveals indent guides");
        const mid = (element) => {
          const rect = element.getBoundingClientRect();
          return rect.left + rect.width / 2;
        };
        for (const [scope, dirs, leaf] of [
          [block(commit), ["app", "app/src", "app/src/lib"], file()],
          [group("staged"), ["app", "app/src/lib"], group("staged").querySelector(`[data-path="${path}"]`)],
        ]) {
          const lines = rowGuides(leaf);
          if (lines.length !== dirs.length) throw new Error("A guide should appear for each ancestor folder");
          dirs.forEach((dir, index) => {
            const heading = folder(scope, dir);
            const arrow = heading.querySelector(".chevron");
            const stem = rowGuides(heading).at(-1);
            if (mid(lines[index]) !== mid(arrow) || mid(stem) !== mid(arrow) ||
                stem.getBoundingClientRect().top <= arrow.getBoundingClientRect().top + arrow.getBoundingClientRect().height / 2)
              throw new Error("An indent guide does not continue below its centered folder arrow");
          });
        }
        const box = staged.parentElement.querySelector('[role="checkbox"]');
        group("staged").querySelector(`[data-path="${path}"] [role="checkbox"]`).click();
        await page.until(() => box.getAttribute("aria-checked") === "mixed", "mixed checkbox for the staged folder");
        box.click();
        await page.until(() => box.getAttribute("aria-checked") === "true", "folder checkbox selects all its files");
        if (group("unstaged").querySelector(`[data-path="${path}"] [role="checkbox"]`).getAttribute("aria-checked") !== "false")
          throw new Error("Folder selection crossed groups");
        file().click();
        await page.until(() => file().matches("[aria-current=true]") && document.querySelector('aside .diff [data-path="app/src/lib/alpha.ts"]'), "Tree file opens its diff");
        await chooseMode("List");
        await page.until(() => file()?.matches("[aria-current=true]") && file().textContent.includes("app/src/lib/") &&
          !changes().querySelector(".folder-name"), "List restores paths and preserves the selected diff");
        await chooseMode("Tree");
        await page.click("File list view");
        const menu = document.querySelector('[role=menu][aria-label="File list view"]');
        const actions = [...menu.querySelectorAll("button")].map(page.words);
        if (actions.join("|") !== "View as List|View as Tree" || menu.querySelector(".sep"))
          throw new Error("The file list menu should contain only List and Tree");
        page.button("View as Tree").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => !menu.isConnected && document.activeElement === modeButton(), "file list menu returns focus to its button");
        await page.click("Collapse All File Lists");
        await page.until(() => !document.querySelector(".history .inline-files") &&
          document.querySelector('aside .diff [data-path="app/src/lib/alpha.ts"]'), "Collapse All leaves the selected diff open");
        await page.click("File list view");
        if (!page.button("Collapse All File Lists")?.disabled ||
          page.button("View as Tree")?.getAttribute("aria-checked") !== "true")
          throw new Error("Collapse All should keep the selected mode and become unavailable");
      });
      const restarted = await ctx.start(dir);
      await restarted.js(async (page) => {
        (await page.until(() => page.all('.history [role="treeitem"]', "Nested files")[0], "commit after restart")).click();
        await page.until(() => document.querySelector('.inline-files.active button.folder-name[data-tooltip="app/src/lib"]'), "Tree preference restored");
        await page.click("File list view");
        const selected = await page.until(() => page.button("View as Tree"), "Tree choice");
        if (selected.getAttribute("aria-checked") !== "true" || document.activeElement !== selected)
          throw new Error("The menu did not mark and focus the active choice");
        selected.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        (await page.until(() => page.all('.history [role="treeitem"]', "Uncommitted changes")[0], "working copy")).click();
        const folder = await page.until(() => document.querySelector('.group[data-drop="staged"] button.folder-name[data-tooltip="app/src/lib"]'), "staged folder menu");
        const box = folder.getBoundingClientRect();
        folder.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 12, clientY: box.bottom }));
        await page.click("Unstage 2 Files");
        await page.until(() => !document.querySelector('.group[data-drop="staged"] button.folder-name[data-tooltip="app/src/lib"]') &&
          document.querySelector('.group[data-drop="staged"] [data-path="README.md"]'), "only the requested folder was unstaged");
      });
      assert.equal(git(dir, "diff", "--cached", "--name-only"), "README.md");
      assert.match(git(dir, "diff"), /unstaged edit/);
    },
  },
  {
    name: "history renders the lower file list when an upper commit collapses",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/collapse-history-files`, 12);
      for (let i = 0; i < 100; i++) write(dir, `src/new-${i}.txt`, "New file\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Upper commit");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const commit = (title) => page.all('[aria-label="Commits"] [role=treeitem]', title)[0];
        const lower = () => document.querySelector('.history [aria-label="Files in Commit 9"]');
        const lowerFile = () => lower()?.querySelector("[data-history-file-key]");
        const viewport = document.querySelector(".history .viewport");
        const isBelowViewport = () => lower()?.getBoundingClientRect().top > viewport.getBoundingClientRect().bottom;
        const upper = commit("Upper commit");

        commit("Commit 9").click();
        await page.until(lowerFile, "lower commit file");
        upper.click();
        await page.until(() => upper.getAttribute("aria-expanded") === "true" &&
          isBelowViewport(), "upper list pushes the lower files out of view");
        viewport.scrollTop = 1;
        await page.until(() => !lowerFile(), "lower files virtualized");
        viewport.scrollTop = 0;
        await page.paint();
        const top = viewport.scrollTop;
        upper.click();
        await page.until(() => upper.getAttribute("aria-expanded") === "false" &&
          lower() && !isBelowViewport(), "lower list back in view");
        await page.until(lowerFile, "lower commit file rendered without scrolling");
        if (viewport.scrollTop !== top) throw new Error("Collapsing the upper commit scrolled History");
      });
    },
  },
  {
    name: "history pinned headers return to the start of their file lists",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/pinned-history-files`, 4);
      for (let i = 0; i < 100; i++) write(dir, `src/commit-${i}.txt`, "Committed file\n");
      git(dir, "add", "-A");
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      git(dir, "commit", "--date", yesterday.toISOString(), "-qm", "Long commit");
      git(dir, "commit", "--allow-empty", "-qm", "Newer commit");
      for (let i = 0; i < 100; i++) write(dir, `src/working-${i}.txt`, "Working copy file\n");
      const app = await ctx.start(dir);
      await app.js(async (page, commitId) => {
        const viewport = document.querySelector(".history .viewport");
        const commit = (title) => page.all('[aria-label="Commits"] [role=treeitem]', title)[0];
        const checkNewList = async (container) => {
          const action = container.querySelector('button[aria-label="New Changelist…"]');
          if (!page.visible(action)) throw Error("Missing New Changelist");
          const top = viewport.scrollTop;
          action.click();
          await page.until(() => document.querySelector('[role=alertdialog] input[aria-label="Name"]'), "New changelist name");
          await page.answer("Cancel");
          if (viewport.scrollTop !== top) throw Error("New Changelist moved the history list");
        };
        await checkNewList(commit("Uncommitted changes"));
        if (commit("Uncommitted changes").ariaExpanded !== "false") throw Error("New Changelist expanded the working copy");
        for (const [title, group, path] of [
          ["Long commit", commitId, "src/commit-0.txt"],
          ["Uncommitted changes", "untracked", "src/working-0.txt"],
        ]) {
          viewport.scrollTop = 0;
          const step = `${title} / ${path}`;
          const row = await page.until(() => commit(title), title);
          const canvas = viewport.querySelector(".canvas");
          const before = canvas.offsetHeight;
          const day = row.classList.contains("worktree") ? 0 : 30;
          const start = parseFloat(row.style.top) - day;
          row.click();
          const id = await page.until(() => row.getAttribute("aria-controls"), `${step}: expanded list`);
          const block = () => document.getElementById(id);
          const key = CSS.escape(JSON.stringify([group, path]));
          const firstFile = (list) => list?.querySelector(`[data-history-file-key=${key}] :is(button.diff-list-file, button.name)`);
          (await page.until(() => firstFile(block()), `${step}: first file`)).click();
          // ResizeObserver must have included this list in the graph's scroll geometry.
          const measured = await page.until(() => {
            const list = block();
            if (!firstFile(list)?.matches('[aria-current="true"]')) return false;
            const height = list.offsetHeight;
            return height > 960 && Math.abs(canvas.offsetHeight - before - height) <= 1 && list;
          }, `${step}: selected file and measured list`);
          const filter = measured.querySelector('button[aria-label="File Filters"]');
          filter.click();
          (await page.until(() => page.all('[role=menuitemcheckbox]', ".txt")[0], "text files")).click();
          await page.paint();
          document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          await page.until(() => document.activeElement === filter && filter.innerText === "1", "active file filter");
          const slot = viewport.getBoundingClientRect().top + day + 13;
          const target = parseFloat(measured.style.top) + 960;
          viewport.scrollTop = target;
          const pinned = await page.until(() => {
            const button = block()?.querySelector(".file-list-title");
            return Math.abs(viewport.scrollTop - target) <= 1 && button && page.words(button.querySelector(".sticky-text")) === title && page.visible(button) && button;
          }, `${step}: pinned title at ${target}`);
          const bar = pinned.parentElement;
          const box = bar.getBoundingClientRect();
          const indicator = bar.querySelector("b")?.parentElement;
          if (box.top !== slot || box.height !== filter.offsetHeight || indicator?.innerText !== "1" ||
              indicator.closest("button, [tabindex]")) throw new Error(`${step}: invalid pinned indicator`);
          if (row.classList.contains("worktree")) await checkNewList(bar);
          for (const selector of ["svg", "b"]) {
            const original = filter.querySelector(selector).getBoundingClientRect();
            const copy = indicator.querySelector(selector).getBoundingClientRect();
            if (original.left !== copy.left || original.top - filter.getBoundingClientRect().top !== copy.top - box.top)
              throw new Error(`${step}: ${selector} moves when pinned`);
          }
          pinned.click();
          await page.until(() => {
            const list = block();
            const file = firstFile(list);
            if (!file?.matches('[aria-current="true"]') || list.querySelector(".file-list-title") ||
                commit(title)?.getAttribute("aria-controls") !== id || Math.abs(viewport.scrollTop - start) > 1) return false;
            const box = viewport.getBoundingClientRect();
            const fileBox = file.getBoundingClientRect();
            return fileBox.top >= box.top && fileBox.bottom <= box.bottom;
          }, `${step}: return to ${start} with the selected file visible`);
        }
      }, git(dir, "rev-parse", "HEAD~1"));
    },
  },
  {
    name: "file filters limit Stage Shown without staging a hidden checked path",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/filtered-stage`, 1);
      write(dir, "a.ts", "original\n");
      write(dir, "b.ts", "original\n");
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "Three files");
      write(dir, "src/f1.txt", "index\n");
      git(dir, "add", "src/f1.txt");
      write(dir, "src/f1.txt", "working\n");
      for (const file of ["a.ts", "b.ts"]) write(dir, file, "new\n");
      const app = await ctx.start(dir);
      await app.js(async page => {
        (await page.until(() => page.all('[aria-label=Commits] [role=treeitem]', "Uncommitted changes")[0])).click();
        const row = (group, path) => document.querySelector(`.history [data-group="${group}"][data-path="${path}"]`);
        const hidden = () => row("unstaged", "src/f1.txt");
        (await page.until(() => hidden()?.querySelector('[role=checkbox]'))).click();
        await page.until(() => hidden()?.querySelector('[aria-checked=true]'), "checked working side");
        await page.click("File Filters");
        await page.click(".ts");
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => !hidden() && page.button("Stage Shown"), "only the TypeScript files");
        await page.click("Stage Shown");
        await page.until(() => row("staged", "a.ts") && row("staged", "b.ts"), "both visible files staged");
        await page.click("File Filters");
        await page.click("Reset All Filters");
        await page.until(() => hidden()?.querySelector('[aria-checked=true]') && row("staged", "src/f1.txt"), "partial selection restored");
      });
      assert.equal(git(dir, "show", ":src/f1.txt"), "index");
      assert.equal(git(dir, "diff", "--name-only"), "src/f1.txt");
      assert.equal(git(dir, "diff", "--cached", "--name-only"), "a.ts\nb.ts\nsrc/f1.txt");
    },
  },
  {
    name: "history reviews all working copy groups and line totals",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/worktree-overview`, 1);
      const tracked = "src/f1.txt";
      const first = read(dir, tracked).replace("file 1 1\n", "staged edit\n");
      write(dir, tracked, first);
      git(dir, "add", tracked);
      write(dir, tracked, first.replace("file 1 2\n", "unstaged edit\n"));
      write(dir, "tests/new.txt", "first\nsecond\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = await page.until(() => page.all('.history [role="treeitem"]', "Uncommitted changes")[0], "working copy");
        const block = () => document.querySelector(".history .inline-files.active");
        const group = (name) => block()?.querySelector(`.ghead[data-group="${name}"]`)?.closest(".group");
        const file = (name, path) => group(name)?.querySelector(`[data-path="${path}"]`);
        const heading = (name) => group(name)?.querySelector(".gname");
        const totals = () => document.querySelector("aside .all-changes .file-line-counts");
        row.click();
        await page.until(() => file("unstaged", "src/f1.txt") && file("staged", "src/f1.txt") && file("untracked", "tests/new.txt"), "all nonempty groups start expanded");
        const openChanges = () => row.querySelector('button[aria-label="Open Changes"]').click();
        openChanges();
        await page.until(() => totals() && page.words(totals()) === "+4 −2", "overall totals include staged, unstaged and untracked lines");
        heading("untracked").click();
        await page.until(() => heading("untracked")?.matches('[aria-current=true]') && !totals(), "selected group diff");
        row.click();
        await page.until(() => !block() && !totals(), "closing the list keeps the selected group diff");
        row.click();
        await page.until(() => heading("untracked")?.matches('[aria-current=true]') && !totals(), "reopening the list keeps the selected group");
        openChanges();
        await page.until(() => !heading("untracked")?.matches('[aria-current=true]') && totals(), "Open Changes opens all groups");
        group("unstaged").querySelector("button.chev").click();
        await page.until(() => !file("unstaged", "src/f1.txt"), "manual fold");
        row.click();
        await page.until(() => !block(), "second click closes the working-copy list");
        row.click();
        await page.until(() => file("unstaged", "src/f1.txt") && file("untracked", "tests/new.txt"), "reopening the list expands the groups again");
        if (block().querySelector(".tools")) throw Error("Two working paths should use a magnifier");
        row.querySelector(".show-file-filter").click();
        await page.until(() => block().querySelector(".search-control"), "working copy filter");
        for (const mode of ["List", "Tree"]) {
          await page.click("File list view");
          await page.click(`View as ${mode}`);
          await page.paint();
          const left = row.querySelector(".summary").getBoundingClientRect().left;
          const filter = block().querySelector(".search-control").getBoundingClientRect().left;
          for (const name of ["unstaged", "untracked", "staged"]) {
            const icon = group(name).querySelector(".history-file-icon").getBoundingClientRect().left;
            // Each fixture path has one folder. Tree adds one group indent (8), one level (8) and the shared leaf inset (18).
            const inset = mode === "Tree" ? 34 : 0;
            if (Math.abs(icon - left - inset) > 0.5 || Math.abs(icon - filter - inset) > 0.5)
              throw new Error(`${name} (${mode}): expected icon ${inset}px from title ${left} and filter ${filter}, got ${icon}`);
          }
          for (const row of [group("untracked").querySelector(".ghead"), file("untracked", "tests/new.txt"), ...(mode === "Tree" ? [group("untracked").querySelector(".folder-row")] : [])]) {
            const box = row.querySelector('[role="checkbox"]').getBoundingClientRect();
            if (row.getBoundingClientRect().right - box.right > 20) throw new Error(`The ${mode} checkbox is not at the trailing edge`);
          }
        }
        const folder = (name, id) => {
          const img = group(name).querySelector(`[data-folder-icon="${id}"] img`);
          return img?.complete && img.naturalWidth > 0;
        };
        await page.until(() => folder("unstaged", "folder-src-open") && folder("untracked", "folder-test-open"), "Material open folder icons");
        group("untracked").querySelector("button.folder-name").click();
        await page.until(() => folder("untracked", "folder-test"), "Material closed folder icon");
        group("untracked").querySelector("button.folder-name").click();
        const filter = block().querySelector('input[aria-label="Filter files"]');
        const remaining = file("unstaged", "src/f1.txt");
        const indexed = file("staged", "src/f1.txt");
        if (!remaining.querySelector(".partial") || !indexed.querySelector(".partial")) throw new Error("Missing partial staging markers");
        remaining.querySelector(".name").dispatchEvent(new KeyboardEvent("keydown", { key: " ", shiftKey: true, bubbles: true, cancelable: true }));
        await page.until(() => remaining.querySelector('[aria-checked="true"]') && indexed.querySelector('[aria-checked="false"]'), "independent checkboxes");
        block().querySelector('button[aria-label="File Filters"]').click();
        (await page.until(() => page.all('[role=menuitemcheckbox]', "Untracked")[0], "untracked filter")).click();
        await page.until(() => !file("unstaged", "src/f1.txt") && !file("staged", "src/f1.txt") &&
          file("untracked", "tests/new.txt") && totals() && page.words(totals()) === "+2 −0", "untracked changes only");
        await page.click("Reset All Filters");
        await page.until(() => file("unstaged", "src/f1.txt")?.querySelector('[aria-checked="true"]') &&
          file("staged", "src/f1.txt")?.querySelector('[aria-checked="false"]'), "status reset restores both sides");
        filter.value = "tests/";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => totals() && page.words(totals()) === "+2 −0", "filtered totals follow the visible changes");
        if (file("unstaged", "src/f1.txt") || group("unstaged").querySelector(".primary")) throw new Error("A hidden check became actionable");
        filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => file("unstaged", "src/f1.txt")?.querySelector('[aria-checked="true"]') &&
          file("staged", "src/f1.txt")?.querySelector('[aria-checked="false"]'), "clearing restores the checked side");
      });
      assert.match(git(dir, "diff", "--cached"), /staged edit/);
      assert.match(git(dir, "diff"), /unstaged edit/);
    },
  },
  {
    name: "history shows the commit file filter at five files",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/commit-filter`, 1);
      git(dir, "mv", "src/f1.txt", "src/4-path-1.txt");
      for (const [count, summary] of [[4, "Four paths"], [5, "Five paths"]]) {
        if (count === 5) git(dir, "mv", "src/4-path-1.txt", "src/5-path-1.txt");
        write(dir, "src/shared.txt", `Shared in ${summary}\n`);
        for (let i = 3; i <= count; i++) write(dir, `src/${count}-path-${i}.txt`, `Path ${i} of ${count}\n`);
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", summary);
      }
      write(dir, "src/5-path-1.txt", "Working edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const inline = ".history .inline-files.active";
        const field = 'input[aria-label="Filter files"]';
        const rows = () => document.querySelectorAll(`${inline} .diff-list-file`);
        const select = async (label) => {
          (await page.until(() => page.all('[aria-label="Commits"] [role=treeitem]', label)[0], label)).click();
        };
        await select("Commit 1");
        await page.click("File list view");
        await page.click("View as List");
        await page.until(() => rows().length === 1, "one file");
        const title = page.all('[aria-label="Commits"] [role=treeitem]', "Commit 1")[0].querySelector(".summary");
        const icon = rows()[0].querySelector(".history-file-icon");
        if (Math.abs(icon.getBoundingClientRect().left - title.getBoundingClientRect().left) > 0.5)
          throw new Error("The commit file icon does not align with its title");
        await page.until(() => icon.querySelector("img")?.naturalWidth > 0, "Material file icon");
        if (document.querySelector(`${inline} ${field}`)) throw new Error("A single file showed a filter");
        await select("Four paths");
        await page.until(() => rows().length === 4 && rows()[0].dataset.tooltip.includes("4-path"), "four files");
        const renamed = await page.until(() => [...rows()].find((row) =>
          row.dataset.tooltip === "src/f1.txt → src/4-path-1.txt" && row.querySelector(".file-line-counts")), "rename paths and counts");
        if (renamed.querySelector(".diff-list-badge")?.textContent !== "R") throw new Error("Rename marker is missing");
        if (page.words(renamed).includes("Renamed")) throw new Error("Duplicate Renamed label in History");
        if (document.querySelector(`${inline} ${field}`)) throw new Error("Four files showed a filter");
      });
      for (const title of ["Four paths", "Five paths"]) {
        await app.js(async (page, title) => {
          const graph = document.querySelector('[aria-label="Commits"][role="tree"]');
          const commit = page.all('[aria-label="Commits"] [role=treeitem]', title)[0];
          if (title === "Five paths") {
            commit.click();
            await page.until(() => {
              const rows = document.querySelectorAll(".history .inline-files.active .diff-list-file");
              return rows.length === 5 && rows[0].dataset.tooltip.includes("5-path");
            }, "five files");
          }
          graph.focus();
          await page.until(() => document.activeElement === graph && graph.getAttribute("aria-activedescendant") === commit.id &&
            commit.getAttribute("aria-expanded") === "true", `${title} focused in the graph`);
          // Record where each real key lands without a WebDriver round trip per key.
          const list = document.getElementById(commit.getAttribute("aria-controls"));
          const entry = title === "Four paths" ? commit.querySelector('[aria-label="Show file filter"]')
            : list.querySelector('input[aria-label="Filter files"]');
          const trace = [];
          window.__historyFocus = trace;
          const record = (event) => {
            if (event.code !== "Tab" && event.key !== "Tab" && event.key !== "ArrowRight") return;
            const active = document.activeElement;
            if (active === graph && graph.getAttribute("aria-activedescendant") === commit.id) trace.push("graph");
            else if (active === commit.querySelector(".open-changes")) trace.push("Open Changes");
            else if (active === entry) trace.push("entry");
            else trace.push(active?.outerHTML.slice(0, 120));
            if (event.key === "ArrowRight") window.removeEventListener("keydown", record, true);
          };
          window.addEventListener("keydown", record, true);
        }, title);
        await app.keys("Tab", "Shift+Tab", "Tab", "Tab", "Shift+Tab", "ArrowRight");
        const trace = await app.js(async (page, title) => {
          const list = document.querySelector(`.history .inline-files.active[aria-label="Files in ${title}"]`);
          const trace = window.__historyFocus;
          delete window.__historyFocus;
          await page.until(() => list?.querySelector("button.diff-list-file") === document.activeElement,
            `${title}: Right focuses the first file`);
          if (!page.all("aside.panel .head-title", "Five paths").length || !page.all("aside.panel .all-changes").length)
            throw new Error(`${title}: navigating changed the open Five paths overview`);
          return trace;
        }, title);
        assert.deepEqual(trace, ["graph", "Open Changes", "graph", "Open Changes", "entry", "graph"],
          `${title}: Tab and Shift+Tab between graph, Open Changes and ${title === "Four paths" ? "filter button" : "filter"}`);
      }
      await app.js(async (page) => {
        const inline = ".history .inline-files.active";
        const field = 'input[aria-label="Filter files"]';
        const rows = () => document.querySelectorAll(`${inline} .diff-list-file`);
        const select = async (label) => {
          (await page.until(() => page.all('[aria-label="Commits"] [role=treeitem]', label)[0], label)).click();
        };
        const filter = document.querySelector(`${inline} ${field}`);
        const four = document.querySelector('.inline-files[aria-label="Files in Four paths"]');
        const trigger = () => document.querySelector(`[aria-controls="${four.id}"] [aria-label="Show file filter"]`);
        trigger().click();
        const small = await page.until(() => four.querySelector(field), "manual filter below threshold");
        await page.until(() => document.activeElement === small, "manual filter receives focus");
        small.value = "shared";
        small.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => four.querySelectorAll(".diff-list-file").length === 1 && rows().length === 5, "independent small filter");
        const sharedKey = (list) => list.querySelector('[data-tooltip="src/shared.txt"]').dataset.fileFocus;
        const key = sharedKey(four);
        if (!key || key === sharedKey(document.querySelector(inline))) throw new Error("Shared file has the same key across two commits");
        await page.click("File list view");
        await page.click("View as Tree");
        await page.until(() => four.querySelector(".tree-row.leaf") && sharedKey(four) === key &&
          four.querySelectorAll(".tree-row.leaf").length === 1 && small.value === "shared", "Tree preserves filtered file identity");
        await page.click("File list view");
        await page.click("View as List");
        small.focus();
        const escape = () => small.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        escape();
        await page.until(() => !small.value && document.activeElement === small && four.querySelectorAll(".diff-list-file").length === 4,
          "first Escape clears the manual filter");
        escape();
        await page.until(() => !small.isConnected && document.activeElement === trigger(), "second Escape returns focus to the filter button");
        const icon = trigger();
        if (getComputedStyle(icon).outlineStyle !== "none") throw Error("Escape left a ring on the filter button");
        icon.blur();
        icon.focus({ preventScroll: true, focusVisible: true });
        if (icon.matches(":focus-visible") && getComputedStyle(icon).outlineStyle === "none")
          throw Error("Returning to the filter button lost its keyboard focus ring");
        filter.value = "src/4-path-1.txt";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => rows().length === 1 && rows()[0].dataset.tooltip.includes("5-path-1"), "filter matches the old rename path");
        filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => rows().length === 5 && !filter.value, "Escape clears the filter");
        filter.focus();
        filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => document.activeElement.matches('[role="tree"][aria-label="Commits"]'),
          "Escape in the empty five-file filter returns to History");
        filter.value = "no matching path";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => !rows().length && filter.isConnected, "filter retained with zero matches");

        await select("Four paths");
        await page.until(() => !document.querySelector('.inline-files[aria-label="Files in Four paths"]') && filter.isConnected,
          "clicking the already open Four paths closes only its list");
        await select("Four paths");
        await page.until(() => rows().length === 4 && rows()[0].dataset.tooltip.includes("4-path"), "all four files after switching from a filtered commit");
        await select("Four paths");
        await page.until(() => !document.querySelector(inline), "second click closes the four-file list");
        await select("Four paths");
        await page.until(() => rows().length === 4, "the four-file list reopens");
        await page.click("Hide Graph");
        await page.click("Show Graph");
        await page.until(() => rows().length === 4, "four-file list restored with the graph");
        await page.until(() => {
          const five = page.all('.inline-files[aria-label="Files in Five paths"]')[0];
          return five?.querySelector(field)?.value === "no matching path" && !five.querySelector(".diff-list-file");
        }, "the five-file filter survived hiding the graph");
        await select("Uncommitted changes");
        const worktree = await page.until(() => document.querySelector(`${inline} [aria-label="Working copy"]`), "working copy");
        const worktreeIcon = await page.until(() => document.querySelector(".row.worktree .show-file-filter"), "working copy magnifier");
        if (worktree.querySelector(field)) throw Error("One working file showed a filter");
        worktreeIcon.click();
        const opened = await page.until(() => worktree.querySelector(field), "manual working copy filter");
        opened.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => !opened.isConnected && document.activeElement.matches(".show-file-filter"), "Escape returns to the magnifier");
      });
    },
  },
  ...[true, false].map((tabs) => ({
    name: `history search stays centered between the editor and Fetch when switching branches ${tabs ? "with" : "without"} tabs`,
    async run(ctx) {
      const dir = repo(`${ctx.dir}/search-toolbar-demo-repository`, 1);
      const long = "feature/keep-history-search-in-one-place-when-switching-branches";
      const unpublished = "feature/unpublished";
      const origin = path.join(ctx.dir, "origin.git");
      git(dir, "init", "--bare", origin);
      git(dir, "remote", "add", "origin", origin);
      git(dir, "branch", long);
      git(dir, "push", "-u", "origin", "main", long);
      if (!tabs) {
        git(dir, "branch", unpublished);
        git(dir, "switch", "-c", "incoming");
        git(dir, "commit", "--allow-empty", "-m", "Incoming commit");
        git(dir, "commit", "--allow-empty", "-m", "Second incoming commit");
        git(dir, "push", "origin", "incoming:diverged");
        git(dir, "switch", "-c", "diverged", "main");
        git(dir, "commit", "--allow-empty", "-m", "Outgoing commit");
        git(dir, "branch", "--set-upstream-to", "origin/diverged");
        git(dir, "switch", "main");
        write(dir, "draft.txt", "working copy edit\n");
      }
      write(ctx.config, "settings.json", JSON.stringify({
        "oxbow.windows.showOpenInEditor": true, "oxbow.windows.repositoryTabs": tabs,
      }));
      const app = await ctx.start(dir);
      await app.js(async (page, { long, tabs, unpublished }) => {
        const editor = await page.until(() => document.querySelector('header button[aria-label="Open Repository in Editor"]'),
          "the editor button");
        const toolbar = editor.closest("header");
        const fetch = await page.until(() => toolbar.querySelector(".fetch"), "Fetch");
        const picker = toolbar.querySelector('.branch button[aria-haspopup="menu"]');
        const search = toolbar.querySelector('input[aria-label="Search history"]').closest(".search-control");
        const midpoint = (element) => {
          const box = element.getBoundingClientRect();
          return box.left + box.width / 2;
        };
        const sample = async () => {
          // ResizeObserver can rebalance the toolbar over several frames after a checkout.
          const positions = () => [editor, search, fetch].map(midpoint).join(",");
          const deadline = performance.now() + 3000;
          let previous;
          do {
            if (performance.now() > deadline) throw new Error("Toolbar positions did not settle");
            previous = positions();
            await page.paint();
          } while (positions() !== previous);
          const field = search.getBoundingClientRect();
          const height = toolbar.closest(".window.mac:not(.with-repo-tabs)") ? 46 : 44;
          if (toolbar.offsetHeight !== height || field.height !== 30)
            throw new Error(`Unexpected toolbar or search height at ${innerWidth}px`);
          const create = toolbar.querySelector('button[aria-label="New branch"]');
          if (innerWidth === 1440 && !create) throw new Error("Missing New Branch next to the branch picker");
          if (create) {
            const gap = create.getBoundingClientRect().left - picker.getBoundingClientRect().right;
            if (Math.abs(gap - 4) > 0.5)
              throw new Error(`New Branch is ${gap}px from the branch picker at ${innerWidth}px`);
          }
          if (field.width < 200 || (create ?? picker).getBoundingClientRect().right > field.left)
            throw new Error(`The branch controls squeezed Search History at ${innerWidth}px`);
          return { search: midpoint(search), target: (midpoint(editor) + midpoint(fetch)) / 2 };
        };
        for (const [width, name] of [[1440, long], [900, "main"]]) {
          await window.__TAURI_INTERNALS__.invoke("plugin:window|set_size", {
            label: "main", value: { Logical: { width, height: 860 } },
          });
          await page.until(() => Math.abs(innerWidth - width) <= 1, `the ${width}px toolbar`);
          await page.paint();
          await page.until(() => [toolbar, toolbar.parentElement].every((el) =>
            !el.getAnimations().some((animation) => animation.pending || animation.playState === "running")),
          "the toolbar transition to finish");
          const before = await sample();
          picker.click();
          const branch = await page.until(() => page.all('[aria-label="Check out branch"] [role="menuitemradio"]', name)[0], name);
          if (branch.closest("[role=menu]").getBoundingClientRect().top < search.getBoundingClientRect().bottom)
            throw new Error(`At ${width}px, the branch menu overlaps Search History`);
          branch.click();
          await page.until(() => picker.textContent.trim() === name, `${name} checked out`);
          await page.paint();
          const after = await sample();
          if (Math.abs(after.search - before.search) > 1)
            throw new Error(`At ${width}px, the branch name shifted Search History from ${before.search} to ${after.search}`);
          for (const { search, target } of [before, after]) {
            if ((tabs || width === 1440) && Math.abs(search - target) > 1)
              throw new Error(`At ${width}px, Search History was centered at ${search} instead of ${target}`);
          }
        }
        if (tabs) {
          const field = search.querySelector('input[aria-label="Search history"]');
          for (const [width, enabled] of [[900, false], [1440, false], [1440, true]]) {
            await window.__TAURI_INTERNALS__.invoke("plugin:window|set_size", {
              label: "main", value: { Logical: { width, height: 860 } },
            });
            await window.__TAURI_INTERNALS__.invoke("set_setting", { key: "oxbow.windows.repositoryTabs", value: enabled });
            await page.until(() => Math.abs(innerWidth - width) <= 1 &&
              !!toolbar.querySelector(".repo-picker") === !enabled, `the ${width}px toolbar ${enabled ? "with" : "without"} tabs`);
            for (const query of ["", "Commit", ""]) {
              field.value = query;
              field.dispatchEvent(new Event("input", { bubbles: true }));
              await page.until(() => !!toolbar.querySelector(".trail > .status") === !query, "the toolbar status to match the search");
              await page.paint();
              const { search, target } = await sample();
              if (width === 1440 && Math.abs(search - target) > 1)
                throw new Error(`Changing tabs or search centered Search History at ${search} instead of ${target}`);
            }
            if (width === 1440 && !enabled) {
              // Moving a child can shift the editor anchor without resizing the toolbar.
              const lead = toolbar.querySelector(".lead");
              const repoPicker = lead.querySelector(".repo-picker");
              const next = repoPicker.nextSibling;
              await page.until(() => [toolbar, toolbar.parentElement].every((el) =>
                !el.getAnimations().some((animation) => animation.pending || animation.playState === "running")),
              "the toolbar transition to finish");
              await page.paint();
              const before = await sample();
              lead.append(repoPicker);
              try {
                await page.paint();
                const { search, target } = await sample();
                if (Math.abs(before.target - target) < 10)
                  throw new Error("Moving the repository picker did not shift the editor anchor");
                if (Math.abs(search - target) > 1)
                  throw new Error(`Reordering toolbar controls centered Search History at ${search} instead of ${target}`);
              } finally {
                lead.insertBefore(repoPicker, next);
                await page.paint();
              }
            }
          }
        } else {
          const more = toolbar.querySelector('button[aria-label="Main Menu"]');
          for (const [name, action] of [[unpublished, "Publish branch"], ["diverged", "Push 1 commits"]]) {
            picker.click();
            const branch = await page.until(() => page.all('[aria-label="Check out branch"] [role="menuitemradio"]', name)[0], name);
            branch.click();
            await page.until(() => picker.textContent.trim() === name && toolbar.querySelector(`[aria-label="${action}"]`),
              `${name} checked out`);
            await page.paint();
            if (name === "diverged") {
              const counts = [...document.querySelectorAll('.local-branch[data-ref="diverged"] .branch-counts > span')];
              const arrows = ["Push", "Pull"].map(action => toolbar.querySelector(`[aria-label^="${action} "] svg`));
              if (counts.length !== 2 || counts.some((count, i) => {
                const icon = count.querySelector("svg");
                return count.textContent.trim() !== String(i + 1) || !icon || !arrows[i] ||
                  icon.innerHTML !== arrows[i].innerHTML || icon.getBoundingClientRect().left <= count.getBoundingClientRect().left;
              }))
                throw new Error("The sidebar must show the counts before their tracking arrows");
              if (toolbar.querySelector(".sync .count"))
                throw new Error("The compact toolbar must hide sync counts");
            }
            const { left, right, top, height } = more.getBoundingClientRect();
            if (right > innerWidth || !more.contains(document.elementFromPoint((left + right) / 2, top + height / 2)))
              throw new Error(`Main Menu is clipped in the ${innerWidth}px toolbar on ${name} (right edge ${right})`);
            await sample();
            more.click();
            await page.until(() => page.all('[role="menuitem"]', "Settings…").length, "Settings in Main Menu");
            const group = await page.until(() => page.all('[aria-label="Main Menu"] [role="menuitem"]', "Repository")[0], "Repository menu item");
            group.click();
            const repository = await page.until(() => page.all('[role="menu"][aria-label="Repository"]')[0], "Repository submenu");
            const sync = name === "diverged" ? "Push" : "Publish Branch…";
            if (!page.words(repository).includes(sync)) throw new Error(`Main Menu must offer ${sync} on ${name}`);
            await page.click("History Editing");
            const history = await page.until(() => page.all('[role="menu"][aria-label="History Editing"]')[0], "History Editing submenu");
            await page.paint();
            if (!page.words(history).includes("Split Commit…") ||
                history.getBoundingClientRect().right > repository.getBoundingClientRect().left + 5)
              throw new Error("History Editing must open to the left of Repository");
            document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            await page.until(() => document.activeElement === more && !history.isConnected, "focus back on Main Menu");
          }
          await window.__TAURI_INTERNALS__.invoke("plugin:window|set_size", {
            label: "main", value: { Logical: { width: 1440, height: 860 } },
          });
          await page.until(() => toolbar.querySelectorAll(".sync .count").length === 2, "both sync counts on the wide toolbar");
          const settings = toolbar.querySelector('[aria-label="Settings"]');
          if (settings?.nextElementSibling?.getAttribute("aria-label") !== "Main Menu")
            throw new Error("The wide toolbar needs Main Menu immediately after Settings");
          for (const [action, expected] of [["Pull", "2"], ["Push", "1"]]) {
            const button = toolbar.querySelector(`.sync button[aria-label^="${action}"]`);
            const count = button.querySelector(".count");
            if (count.textContent !== expected || count.getBoundingClientRect().right > button.querySelector("svg").getBoundingClientRect().left)
              throw new Error(`${action} must show ${expected} before its arrow`);
          }
        }
      }, { long, tabs, unpublished });
    },
  })),
  {
    name: "history search leaves Main Menu accessible without tabs or a remote",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/search-toolbar-local-repository`, 1);
      write(ctx.config, "settings.json", JSON.stringify({
        "oxbow.windows.showOpenInEditor": true, "oxbow.windows.repositoryTabs": false,
      }));
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await window.__TAURI_INTERNALS__.invoke("plugin:window|set_size", {
          label: "main", value: { Logical: { width: 900, height: 860 } },
        });
        // The compact toolbar replaces the wide toolbar's identically named button.
        const more = await page.until(() => page.all('.window.narrow header button[aria-label="Main Menu"]')[0], "compact Main Menu");
        const toolbar = more.closest("header");
        await page.until(() => Math.abs(innerWidth - 900) <= 1 && [toolbar, toolbar.parentElement].every((el) =>
          !el.getAnimations().some((animation) => animation.pending || animation.playState === "running")), "the compact toolbar");
        const search = toolbar.querySelector('input[aria-label="Search history"]');
        for (const query of ["", "Commit"]) {
          search.value = query;
          search.dispatchEvent(new Event("input", { bubbles: true }));
          await page.until(() => !!toolbar.querySelector(".trail > .status") === !query, "the toolbar status to match the search");
          await page.paint();
          if (toolbar.querySelector('.trail > .divider + [aria-label="Undo"]'))
            throw new Error(`A divider appears before Undo without sync or publish buttons ${query ? "during search" : "at rest"}`);
          const { left, right, top, height } = more.getBoundingClientRect();
          if (right > innerWidth || !more.contains(document.elementFromPoint((left + right) / 2, top + height / 2)))
            throw new Error(`Main Menu is clipped in the local repository (right edge ${right})`);
          more.click();
          await page.until(() => page.all('[role="menuitem"]', "Publish to GitHub…").length &&
            page.all('[role="menuitem"]', "Settings…").length, "Publish to GitHub and Settings in Main Menu");
          more.click();
        }
      });
    },
  },
  {
    name: "only matches keeps access to the selected commit and working files",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/search-files`, 3);
      write(dir, "src/f3.txt", "working copy edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const row = (title) => page.all('[aria-label="Commits"] [role="treeitem"]', title)[0];
        const search = document.querySelector('input[aria-label="Search history"]');
        const setSearch = (text) => {
          search.value = text;
          search.dispatchEvent(new Event("input", { bubbles: true }));
        };
        (await page.until(() => row("Commit 3"), "latest commit")).click();
        setSearch("unknown search text");
        (await page.until(() => page.all('[role="radio"]', "Only Matches")[0], "Only Matches")).click();
        await page.until(() => page.all("strong", "No matching commits").length, "the empty search");
        const current = page.all(".history [role=treeitem]").find((item) => item.ariaSelected === "true");
        if (!current?.textContent.includes("Commit 3")) throw new Error("The selected commit disappeared from the History list");
        const activeFiles = () => document.querySelector(".history .inline-files.active");
        const file = (name) => page.all(".history .inline-files.active :is(button.diff-list-file, .diff-list-file button.name)", name)[0];
        (await page.until(() => file("f3.txt"), "the selected commit's inline file")).click();
        await page.until(() => document.querySelector('aside.panel .diff [data-path="src/f3.txt"]'), "the selected commit's diff");

        setSearch("Commit 3");
        await page.until(() => row("Commit 3") && !page.all("strong", "No matching commits").length, "matching child");
        (await page.until(() => document.querySelector('aside.panel .head-chain button[data-tooltip$=" Commit 2"]'), "parent in CommitChain")).click();
        await page.until(() => row("Commit 2")?.ariaSelected === "true" && row("Commit 3") && file("f2.txt"), "selected parent above the results");

        await page.click("Changes");
        await page.until(() => row("Uncommitted changes")?.ariaSelected === "true" &&
          activeFiles()?.querySelector('[aria-label="Working copy"]') && file("f3.txt"), "working files above the results");
        await page.click("Collapse All File Lists");
        await page.until(() => !activeFiles() && row("Uncommitted changes")?.ariaSelected === "true", "collapse keeps the selection");
        if (document.querySelector('aside.panel [aria-label="Changed files"], aside.panel [aria-label="Working copy"]'))
          throw new Error("History opened a separate file list");
      });
    },
  },
  ...operationLogScenarios(openChanged),
  ...stashScenarios,
  ...stashWidthScenarios,
  {
    name: "history saves graph and diff visibility across repository tabs and restarts",
    async run(ctx) {
      const a = repo(`${ctx.dir}/panes-a`, 1);
      const b = repo(`${ctx.dir}/panes-b`, 1);
      write(ctx.config, "settings.json", JSON.stringify({
        "oxbow.diff.panes": { fileListHidden: false, diffHidden: true },
      }));
      write(ctx.config, "recent-repositories.json", JSON.stringify([{ path: b, opened: 1 }]));
      const app = await ctx.start(a);
      await app.js(async (page, a, b) => {
        const select = async (path) => {
          const tab = await page.until(() => page.all("[data-tab-id]").find(el => el.dataset.tabPath === path), path);
          tab.click();
          await page.until(() => page.all("[data-tab-id][aria-current=true]").some(el => el.dataset.tabPath === path), `${path} selected`);
          await page.paint();
        };
        await page.click("Open recent repository");
        const option = await page.until(() => page.all('[aria-label="Open a recent repository"] [role=option]')
          .find(item => item.querySelector(".detail")?.textContent === b), b);
        option.click();
        await page.until(() => page.all('[data-tab-id][aria-current=true]').some(tab => tab.dataset.tabPath === b) &&
          page.all('button[aria-label="Hide Graph"]').length, "the second repository's commit details");
        await page.until(() => page.all('aside.panel .diff [data-path="src/f1.txt"] .code').length, "diff visible with an old file-pane preference");
        await select(a);
        await page.click("Hide Graph");
        await select(b);
        await page.until(() => page.all('button[aria-label="Show Graph"]').length, "the second repository with the graph hidden", 2500);
      }, a, b);
      const settings = path.join(ctx.config, "settings.json");
      const expectSaved = async (key) => {
        await eventually(() => {
          if (!fs.existsSync(settings)) return false;
          return JSON.parse(fs.readFileSync(settings, "utf8"))[key] === true;
        }, `${key} saved`);
      };
      await expectSaved("oxbow.changes.expanded");

      // Restore the last active tab without waiting for rows in the hidden graph.
      const restarted = await ctx.start();
      await restarted.js(async (page, path) => {
        const rows = () => page.all('[aria-label="Commits"] [role=treeitem]');
        await page.until(() => page.all("[data-tab-id][aria-current=true]").some(tab => tab.dataset.tabPath === path) &&
          page.all('button[aria-label="Show Graph"]').length && !rows().length && page.all('aside.panel .diff [data-path="src/f1.txt"] .code').length,
        `Hide Graph restart: visible diff in ${path}`);
        await page.click("Show Graph");
        await page.until(() => rows().length, "Show Graph restores the commit rows");
        await page.click("Hide Diff");
      }, b);
      await expectSaved("oxbow.history.detailsHidden");
      const again = await ctx.start();
      await again.js(async (page, path) => {
        await page.until(() => page.all('button[aria-label="Show Diff"]').length &&
          page.all("[data-tab-id][aria-current=true]").some(tab => tab.dataset.tabPath === path) &&
          page.all('[aria-label="Commits"] [role=treeitem]').length && !page.all("aside.panel .diff").length,
        "Hide Diff restart: visible graph without the diff");
      }, b);
    },
  },
  {
    name: "repository tab strip geometry",
    async run(ctx) {
      const app = await ctx.start(repo(`${ctx.dir}/tab-geometry`, 1));
      const { shown, hidden } = await app.js(async (page) => {
        await window.__TAURI_INTERNALS__.invoke("plugin:window|set_size", {
          label: "main", value: { Logical: { width: 1360, height: 860 } },
        });
        const strip = await page.until(
          () => innerWidth >= 1300 && page.all(".window:not(.narrow) .repo-tabs > .strip")[0],
          "a wide repository window",
        );
        const root = strip.closest(".window");
        const toggle = root.querySelector(".side-toggle");
        const measure = async (expanded) => {
          await page.until(() => toggle.getAttribute("aria-expanded") === String(expanded), "the sidebar state");
          await page.paint();
          const steps = root.querySelector(".steps");
          await page.until(() => [strip, strip.parentElement, steps].every(el =>
            !el.getAnimations().some(animation => animation.pending || animation.playState === "running")),
            "the tab strip transition to finish");
          const position = (el) => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return { x, y, width, height };
          };
          const center = (el) => {
            const { y, height } = position(el);
            return y + height / 2;
          };
          const menu = strip.querySelector('[aria-label="Repository menu"]');
          const tab = strip.querySelector('[data-tab-id][aria-current="true"]');
          const closeIcon = tab.parentElement.querySelector(".close svg");
          const { width, height } = position(closeIcon);
          return {
            height: strip.getBoundingClientRect().height,
            stripLeft: position(strip).x,
            stepsRight: steps.getBoundingClientRect().right,
            menu: position(menu),
            tab: position(tab),
            closeIconSize: [width, height],
            center: center(strip),
            controls: [toggle, steps, menu, closeIcon].map(center),
          };
        };
        if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
        const shown = await measure(true);
        toggle.click();
        return { shown, hidden: await measure(false) };
      });
      for (const state of [shown, hidden]) {
        assert.equal(state.height, 46, "the repository strip keeps its height");
        assert.deepEqual([state.menu.width, state.menu.height], [28, 28], "the menu keeps its size");
        assert.deepEqual(state.closeIconSize, [14, 14], "the close glyph keeps its size");
        assert.ok(state.controls.every(y => y === state.center), "the controls are centered on the strip");
      }
      assert.equal(shown.stripLeft - shown.stepsRight, 6, "navigation follows the sidebar divider");
      assert.ok(hidden.stepsRight < hidden.menu.x, "navigation clears the repository menu with no sidebar");
      for (const control of ["menu", "tab"]) {
        assert.ok(hidden[control].x < shown[control].x, `${control} moves left when the sidebar hides`);
        assert.equal(hidden[control].y, shown[control].y, `${control} keeps its vertical position`);
      }
    },
  },
  {
    name: "repository tab queue",
    async run(ctx) {
      const paths = Object.fromEntries(["a", "b", "c", "d", "extra"].map(name => [name, repo(`${ctx.dir}/tab-${name}`, 1)]));
      paths.missing = `${ctx.dir}/tab-missing`;
      const app = await ctx.start(paths.a);
      fs.writeFileSync(path.join(ctx.config, "recent-repositories.json"), JSON.stringify([{ path: paths.extra, opened: 1 }]));
      await app.js(async (_page, { a, b, c, d, missing }) => {
        localStorage.setItem("oxbow.repoTabs.layout", JSON.stringify({ paths: [a, b, c, missing, d], active: a }));
      }, paths);
      const restored = await ctx.start(paths.a);
      await restored.js(exerciseRepositoryTabQueue, paths);
    },
  },
  {
    name: "repository projects",
    async run(ctx) {
      const paths = Object.fromEntries(["a", "b", "c"].map(name => [name, repo(`${ctx.dir}/project-${name}`, 1)]));
      const app = await ctx.start(paths.a);
      write(ctx.config, "recent-repositories.json", JSON.stringify([paths.b, paths.c].map(path => ({ path, opened: 1 }))));
      await app.js(exerciseRepositoryProjects, paths);
    },
  },
  {
    name: "repository startup with tabs disabled",
    async run(ctx) {
      const last = repo(`${ctx.dir}/last-repo`, 1);
      const saved = repo(`${ctx.dir}/saved-tab`, 1);
      const layout = { paths: [last, saved], active: saved };
      write(ctx.config, "settings.json", JSON.stringify({ "oxbow.windows.repositoryTabs": false }));
      const initial = await ctx.start(last);
      await initial.js((_page, layout) => {
        localStorage.setItem("oxbow.repoTabs.layout", JSON.stringify(layout));
      }, layout);

      const checkStartup = async (app, folder) => {
        const state = await app.js(async (page) => {
          const picker = await page.until(() => document.querySelector(".repo-tab-view.active .repo-picker"), "the repository picker");
          return {
            repository: picker.getAttribute("aria-label"),
            hasTabs: Boolean(document.querySelector("[data-repo-tab-list]")),
            layout: JSON.parse(localStorage.getItem("oxbow.repoTabs.layout")),
          };
        });
        assert.equal(state.repository, `Repository ${path.basename(folder)}`);
        assert.equal(state.hasTabs, false);
        assert.deepEqual(state.layout, layout);
      };

      await checkStartup(await ctx.start(last), last);
      fs.unlinkSync(path.join(ctx.config, "last-repository"));
      const fallback = await ctx.start();
      await checkStartup(fallback, saved);
      const restored = await fallback.js(async (page) => {
        await window.__TAURI_INTERNALS__.invoke("set_setting", { key: "oxbow.windows.repositoryTabs", value: true });
        const list = await page.until(() => document.querySelector("[data-repo-tab-list]"), "the restored tab strip");
        return {
          paths: [...list.querySelectorAll('[data-tab-id]')].map(tab => tab.dataset.tabPath),
          active: list.querySelector('[data-tab-id][aria-current="true"]')?.dataset.tabPath,
        };
      });
      assert.deepEqual(restored, layout);
    },
  },
  {
    name: "commit diff",
    // Open → pick a commit → read its diff; two quick steps show the second, not the first.
    async run(ctx) {
      const app = await ctx.start(repo(`${ctx.dir}/r`, 5));
      const first = await app.js(async (page) => {
        const row = page.all("[aria-label=Commits] [role=treeitem]", "Commit 4")[0];
        return page.timed(() => row.click(), () => document.body.innerText.includes("file 4 1"));
      });
      await app.keys("ArrowDown", "ArrowDown");
      await shows(app, "file 2 1");
      const after = await app.js(async (page) => {
        await page.sleep(500);
        return { stale: document.body.innerText.includes("file 3 1"), selected: page.all("[aria-selected=true]").map(page.words) };
      });
      assert.equal(after.stale, false, "the diff of the commit stepped over is shown");
      assert.match(after.selected.join(), /^Commit 2/);
      // Reloaded: the same commit stays selected.
      await app.keys("F5");
      await app.js((page) => page.sleep(1000));
      const reloaded = await app.js(async (page) => page.all("[aria-selected=true]").map(page.words));
      assert.match(reloaded.join(), /^Commit 2/, "Reload keeps the selection");
      assert.match(await screen(app), /file 2 1/);
      return `first diff in ${first} ms`;
    },
  },
  {
    name: "compare with selected commit keys",
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 4);
      git(r, "switch", "-c", "base", "HEAD~2");
      git(r, "commit", "--allow-empty", "-m", "Base commit");
      git(r, "switch", "main");
      const app = await ctx.start(r);
      await app.js(async (page) => {
        const commit = (name) => page.all('[aria-label="Commits"] [role="treeitem"]', name)[0];
        commit("Base commit").click();
        const row = commit("Commit 4");
        const box = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }));
        (await page.comparisonItem("Selected Commit")).click();
      });
      const verify = (text, selected = true) => app.js((page, text, selected) => page.until(() => {
        const row = document.activeElement;
        return row?.matches(".compare [data-compare-row]") && page.words(row).includes(text)
          && (row.getAttribute("aria-current") === "true") === selected;
      }, text + " focused"), text, selected);
      await verify("File changes");
      await app.js(page => page.until(() => page.all('.compare [role="radio"][aria-checked="true"]', "Tip to Tip").length));
      await app.keys("Space");
      await app.keys("ArrowDown");
      await verify("Commit 4", false);
      await app.keys("Enter");
      await verify("Commit 4");
      await shows(app, "file 4 1");
      await app.keys("Space");
      await app.keys("ArrowDown");
      await verify("Commit 3", false);
      await app.keys("ArrowDown");
      await verify("Base commit", false);
      await app.keys("ArrowDown");
      await verify("Common ancestor", false);
      await app.keys("ArrowUp");
      await verify("Base commit", false);
      await app.keys("Enter");
      await verify("Base commit");
      await shows(app, "This commit has no file changes.");
      await app.js(page => page.click("From Common Ancestor"));
      await verify("File changes");
    },
  },
  {
    name: "compare searches both revisions and excludes the opposite commit by SHA",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/compare-search-fields`, 5);
      git(dir, "tag", "-a", "release-five", "-m", "Release five", "HEAD");
      git(dir, "branch", "feature/five", "HEAD");
      const [tip, fourth, third, second] = git(dir, "log", "-4", "--format=%H").split("\n");
      const app = await ctx.start(dir);
      await app.js(async (page, tip, fourth, third, second) => {
        const row = n => page.all('.history [role="treeitem"]', "Commit " + n)[0];
        (await page.until(() => row(2))).click();
        row(5).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        (await page.comparisonItem("Selected Commit")).click();
        const short = id => id.slice(0, 7);
        const button = (side, id) => page.button(side + " " + short(id));
        const mode = () => page.button("From Common Ancestor").getAttribute("aria-checked") === "true";
        const open = async (side, id) => {
          const trigger = await page.until(() => button(side, id), side);
          trigger.click();
          const input = await page.until(() => document.querySelector('.compare [role="dialog"] [role="combobox"]'));
          const rect = input.closest('[role="dialog"]').getBoundingClientRect();
          if (document.activeElement !== input || Math.abs(rect.top - trigger.getBoundingClientRect().bottom - 6) > 1 ||
              rect.left < 0 || rect.right > innerWidth) throw new Error(side + " search misplaced or unfocused");
          return input;
        };
        const type = (input, value) => {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const key = (input, key) => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        const option = text => page.all('.compare [role="option"]', text)[0];
        await page.until(() => document.querySelector(".compare [data-compare-row]"));
        await page.click("From Common Ancestor");
        await page.until(() => mode() && document.querySelector(".compare [data-compare-row]"));
        const base = await open("Base", second);
        for (const text of ["main", "feature/five", "release-five", "Commit 5"]) {
          if (!option(text)?.disabled || !page.words(option(text)).includes("Already compared"))
            throw new Error("Missing disabled alias " + text);
        }
        if (option("Commit 2").getAttribute("aria-current") !== "true") throw new Error("Missing current revision");
        type(base, tip);
        await page.until(() => option("Commit 5")?.disabled && !option("Commit 4"), "opposite SHA");
        key(base, "Enter");
        await page.paint();
        if (document.activeElement !== base) throw new Error("Enter accepted the opposite SHA");
        type(base, "missing-search-result");
        await page.until(() => page.all('[role="status"]', "No matching").length, "no matches");
        type(base, "FIXTURE commit");
        await page.until(() => option("Commit 4")?.getAttribute("aria-selected") === "true", "first available commit");
        key(base, "ArrowDown");
        await page.until(() => option("Commit 3")?.getAttribute("aria-selected") === "true", "keyboard result");
        key(base, "Enter");
        await page.until(() => button("Base", third) && button("Compare", tip) && mode() &&
          document.querySelector('.compare button[data-tooltip="src/f4.txt"]'), "changed only Base");
        const compare = await open("Compare", tip);
        type(compare, "@example.com 4");
        const match = await page.until(() => option("fixture@example.com"), "combined email and subject");
        if (!page.words(match).includes(short(fourth))) throw new Error("Wrong commit for combined query");
        match.click();
        await page.until(() => button("Compare", fourth) && button("Base", third) && mode() &&
          page.all(".compare .summary", "1 commit ahead").length, "changed only Compare");
        const paste = await open("Base", third);
        type(paste, short(second).toUpperCase());
        await Promise.resolve();
        key(paste, "Enter");
        await page.until(() => button("Base", second) && button("Compare", fourth) && mode() &&
          page.all(".compare .summary", "2 commits ahead").length, "pasted SHA accepted before results arrive");
      }, tip, fourth, third, second);
    },
  },
  {
    name: "compare shows independent file lists under commits",
    async run(ctx) {
      const r = repo(`${ctx.dir}/compare-commit-files`, 3);
      git(r, "switch", "-c", "base", "HEAD~1");
      write(r, "src/base.ts", "export const base = true;\n");
      git(r, "add", "src/base.ts");
      git(r, "commit", "-m", "Comparison base");
      git(r, "switch", "main");
      write(r, "src/router.ts", "export const retryLimit = 3;\n");
      write(r, "src/settings.ts", "export const timeoutMs = 1800;\n");
      for (let i = 0; i < 3; i++) write(r, `src/z${i}.ts`, "export const debug = true;\n");
      git(r, "add", "-A");
      git(r, "commit", "-qm", "Configure retry limits");
      const app = await ctx.start(r);
      await app.js(async (page) => {
        await window.__TAURI_INTERNALS__.invoke("set_setting", {
          key: "oxbow.diff.panes", value: { fileListHidden: true, diffHidden: false },
        });
        const row = (title) => page.all('[aria-label="Commits"] [role="treeitem"]', title)[0];
        (await page.until(() => row("Comparison base"), "base commit")).click();
        const target = row("Configure retry limits");
        const box = target.getBoundingClientRect();
        target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }));
        (await page.comparisonItem("Selected Commit")).click();
        const changes = ".compare [data-comparison-files]";
        const first = await page.until(() => document.querySelector(`${changes} button[data-tooltip="src/router.ts"]`), "router.ts in File changes");
        first.click();
        const sha = await page.until(() => first.closest("[data-file-row]")?.querySelector("button.sha"), "router.ts SHA");
        sha.focus();
        sha.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowDown", key: "ArrowDown", bubbles: true, cancelable: true }));
        await page.until(() => document.activeElement?.matches('button[data-tooltip="src/settings.ts"]') &&
          first.getAttribute("aria-current") === "true", "ArrowDown moves off the SHA and keeps the open file");
        sha.focus();
        for (const [key, code] of [[" ", "Space"], ["Enter", "Enter"]]) {
          if (!sha.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true })))
            throw new Error(`${code} should keep the SHA button's native action`);
        }
      });
      await app.keys("Enter");
      await app.js(async (page) => {
        const files = await page.until(() => {
          const list = document.querySelector(".compare .item.active .history-file-list");
          return list?.querySelector('input[aria-label="Filter files"]') && list;
        }, "the SHA opens the individual commit with its own file filter");
        const diff = document.querySelector('.compare [aria-label="Diff"]');
        if (!diff || !files.closest('[aria-label="Comparison"]') || document.querySelectorAll(".compare .history-file-list").length !== 2)
          throw new Error("The aggregate and commit file lists should stay open together");
        await page.click("File list view");
        await page.click("View as List");
        const first = await page.until(() => files.querySelector('button[data-tooltip="src/router.ts"]'), "router.ts");
        if (first.getBoundingClientRect().height !== 24) throw new Error("The new list uses the History file row height");
        first.click();
        await page.until(() => first.getAttribute("aria-current") === "true" && document.activeElement === first, "first file selected and focused");
        first.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowDown", key: "ArrowDown", bubbles: true, cancelable: true }));
        await page.until(() => document.activeElement?.matches('button[data-tooltip="src/settings.ts"]') &&
          first.getAttribute("aria-current") === "true" &&
          diff.querySelector('[data-path="src/router.ts"]') && !diff.querySelector('[data-path="src/settings.ts"]'),
        "keyboard focus moves to settings.ts while the diff stays on router.ts");
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }));
        await page.until(() => document.activeElement?.matches('button[data-tooltip="src/settings.ts"][aria-current="true"]') &&
          diff.querySelector('[data-path="src/settings.ts"]'), "Space opens settings.ts without moving focus");
        await page.click("File list view");
        await page.click("View as Tree");
        await page.until(() => files.querySelector('[aria-label="File tree"]'), "inline file tree");
        const filter = files.querySelector("input");
        filter.value = "settings";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => files.querySelector('button[data-tooltip="src/settings.ts"][aria-current="true"]') &&
          !files.querySelector('button[data-tooltip="src/router.ts"]'), "file filter retains the selected file");
        filter.focus();
        filter.value = "router";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => !files.querySelector("[aria-current=true]") && diff.querySelector('[data-path="src/router.ts"]'),
          "filtered commit overview");
        filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => document.activeElement === filter && files.querySelector('button[data-tooltip="src/settings.ts"][aria-current=true]') &&
          diff.querySelector('[data-path="src/settings.ts"]'), "clear restores the selected commit file");
        filter.value = "router";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        (await page.until(() => files.querySelector('button[data-tooltip="src/router.ts"]'))).click();
        filter.value = "";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => files.querySelector('button[data-tooltip="src/router.ts"][aria-current=true]'), "explicit target wins");
        filter.value = "settings";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        const summary = document.querySelector('.compare [data-compare-row=""]');
        summary.click();
        summary.focus();
        const aggregate = summary.closest(".cap").querySelector('input[aria-label="Filter files"]');
        aggregate.value = "router";
        aggregate.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.words(summary).includes("1 of"), "both lists are filtered");
        const escape = () => summary.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        escape();
        await page.until(() => !aggregate.value && filter.value === "settings", "Escape clears just the active file filter");
        escape();
        await page.until(() => filter.isConnected && !filter.value, "Escape clears the other open file filter before leaving Compare");
        if (!summary.matches("[aria-current=true]") || files.querySelector("[aria-current=true]")) throw Error("Old commit took over the summary");
        for (const [label, path] of [["Comparison base", "src/base.ts"], ["Common ancestor", "src/f2.txt"]]) {
          const card = page.all(".compare [data-compare-row]", label)[0];
          card.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
          const container = card.closest(".cap");
          const show = await page.until(() => container.querySelector('[aria-label="Show file filter"]'), label);
          show.click();
          const field = await page.until(() => container.querySelector("input") === document.activeElement && document.activeElement, "small list focus");
          field.value = "missing";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          await page.until(() => page.words(container).includes("No matching files"), "no matches in " + label);
          field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          await page.until(() => container.querySelector('button[data-tooltip="' + path + '"]') && !field.value, path);
          if (filter.value || aggregate.value) throw Error("A small list changed another filter");
        }
      });
    },
  },
  {
    name: "compare behind a base tip uses the original file menu",
    async run(ctx) {
      const r = repo(`${ctx.dir}/compare-behind`, 2);
      write(r, "src/f3.txt", "removed line\n".repeat(2968));
      git(r, "add", "src/f3.txt");
      git(r, "commit", "-qm", "Commit 3");
      const sha = git(r, "rev-parse", "HEAD").slice(0, 7);
      const app = await ctx.start(r);
      await app.js(async (page, sha) => {
        const row = page.all('[aria-label="Commits"] [role="treeitem"]', "Commit 2")[0];
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        (await page.comparisonItem("Branch, Tag or Commit…")).click();
        (await page.until(() => page.all('[role="dialog"] [role="option"]', "main")[0])).click();
        const removed = '.compare .history-file-list button[data-tooltip="src/f3.txt"]';
        await page.until(() => page.all(removed).length && page.all(".compare .section-head").length === 0, "Tip to Tip shows a single deletion");
        const total = await page.until(() => page.all('.compare [data-compare-row=""] .del', "−2968")[0], "File changes deletion total");
        const text = document.createRange();
        text.selectNodeContents(total);
        const action = total.closest(".card").querySelector('[aria-label="Open Changes"]');
        const gap = action.getBoundingClientRect().left - text.getBoundingClientRect().right;
        if (gap < 1) throw new Error(`File changes total overlaps Open Changes (gap ${gap}px)`);
        (await page.until(() => page.all('.compare [aria-label="More actions for f3.txt"]')[0])).click();
        await page.until(() => page.all('[role="menu"]', "added in " + sha).length, "file menu belongs to the original addition");
        page.all('[role="menuitem"]', "Open Commit")[0].click();
        await page.until(() => page.all('.compare .item.active .history-file-list button[data-tooltip="src/f3.txt"]').length &&
          page.all(".compare .detail", sha).length, "the SHA opens the base commit and its actual file list");
        await page.click("From Common Ancestor");
        await page.until(() => page.button("Compare Tip to Tip") && !page.all(removed).length, "no incoming changes");
        await page.click("Compare Tip to Tip");
        await page.until(() => page.all(removed).length, "reverse changes restored");
      }, sha);
    },
  },
  {
    name: "compare reverse rename uses the final base path and commit",
    async run(ctx) {
      const r = repo(`${ctx.dir}/compare-rename`, 1);
      git(r, "switch", "-c", "renamed");
      write(r, "src/f1.txt", read(r, "src/f1.txt") + "one more line\n");
      git(r, "commit", "-qam", "Edit before rename");
      git(r, "mv", "src/f1.txt", "middle.txt");
      git(r, "commit", "-qm", "First rename");
      git(r, "mv", "middle.txt", "final.txt");
      git(r, "commit", "-qm", "Final rename");
      const sha = git(r, "rev-parse", "HEAD").slice(0, 7);
      git(r, "switch", "main");
      const app = await ctx.start(r);
      await app.js(async (page, sha) => {
        const branch = await page.until(() => page.all('button[data-ref="renamed"]')[0]);
        branch.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.click("Compare with main");
        await page.click("Swap Base and Compare");
        if (document.querySelector(".compare .refs .subject")) throw new Error("Branch pickers should only show branch names");
        // The working branch has never had final.txt. Both entry points must
        // follow its history and show Blame at the rename, not at HEAD.
        for (const fromMenu of [true, false]) {
          await page.until(() => page.all('.compare section.file[data-path="final.txt"]').length === 0 &&
            page.all('.compare section.file[data-path="src/f1.txt"]').length, "reverse rename");
          if (fromMenu) {
            await page.click("More actions for f1.txt");
            (await page.until(() => page.all('[role="menuitem"]', "File History")[0])).click();
          } else {
            await page.click("File history");
          }
          await page.until(() => page.all(".revision .where", "final.txt at " + sha).length &&
            page.all(".revision .cmd", "git blame").length, "Blame reads the renamed file at its commit");
          await page.click("Back to Compare");
        }
        await page.click("More actions for f1.txt");
        await page.until(() => page.all('[role="menu"]', "final.txt · renamed in " + sha).length, "the menu targets the last rename");
        page.all('[role="menuitem"]', "Open Commit")[0].click();
        await page.until(() => page.all(".compare .detail", sha + " Final rename").length &&
          page.all('.compare .item.active button[data-tooltip="middle.txt → final.txt"]').length, "the actual rename opens");
      }, sha);
    },
  },
  {
    name: "compare keeps the file filter accessible when a branch moves",
    async run(ctx) {
      const r = repo(`${ctx.dir}/compare-filters`, 6);
      git(r, "branch", "feature", "HEAD~5");
      const app = await ctx.start(r);
      await app.js(async (page) => {
        const branch = await page.until(() => page.all('button[data-ref="feature"]')[0]);
        branch.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.click("Compare with main");
        for (const [label, value] of [["Filter commits", "Commit 2"], ["Filter files", "f2.txt"]]) {
          const input = await page.until(() => page.all(`.compare input[aria-label="${label}"]`)[0]);
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        await page.until(() => page.all(".compare .group", "1 of 5").length &&
          page.all('.compare section.file[data-path="src/f2.txt"]').length &&
          !page.all('.compare button[data-tooltip="src/f6.txt"]').length, "both filters are active");
      });
      git(r, "branch", "-f", "feature", "HEAD~1");
      await app.keys("F5");
      await app.js(async page => {
        const input = await page.until(() => !page.all('.compare input[aria-label="Filter commits"]').length &&
          page.all(".compare .commit", "Commit 6").length && page.all(".compare .none", "No matching files").length &&
          page.all('.compare input[aria-label="Filter files"]')[0], "only the file filter remains");
        if (input.value !== "f2.txt") throw Error("Lost file filter");
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => page.all('.compare button[data-tooltip="src/f6.txt"]').length &&
          page.all('.compare section.file[data-path="src/f6.txt"]').length, "the remaining file and diff are visible");
      });
    },
  },
  {
    name: "compare restores focus after a branch moves",
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 3);
      git(r, "branch", "feature", "HEAD~1");
      git(r, "switch", "feature");
      git(r, "commit", "--allow-empty", "-m", "Old feature tip");
      git(r, "switch", "main");
      const app = await ctx.start(r);
      await app.js(async (page) => {
        const row = await page.until(() => page.all('[aria-label="Commits"] [role="treeitem"]', "Old feature tip")[0]);
        const box = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }));
        (await page.comparisonItem("Branch, Tag or Commit…")).click();
        (await page.until(() => page.all('[role="dialog"] [role="option"]', "main")[0])).click();
        // The graph compares snapshots. Pick a live branch in Compare before moving it.
        (await page.until(() => document.querySelector('.compare button[aria-label^="Compare "]'))).click();
        (await page.until(() => page.all('.compare [role="option"]', "feature")[0])).click();
        (await page.until(() => page.all(".compare [data-compare-row]", "Old feature tip")[0])).click();
      });
      git(r, "branch", "-f", "feature", "main~1");
      await app.keys("F5");
      await app.js((page) => page.until(() => {
        const current = document.querySelector('.compare [data-compare-row][aria-current="true"]');
        return current === document.activeElement && current?.getAttribute("data-compare-row") === "";
      }, "File changes has focus after the old feature tip disappears"));
      await app.keys("ArrowLeft");
      await app.keys("ArrowDown");
      await app.js((page) => page.until(() =>
        document.activeElement?.matches(".compare [data-compare-row]") &&
        page.words(document.activeElement).includes("Commit 3"), "ArrowDown focuses the remaining commit"));
    },
  },
  {
    name: "compare virtual rows",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/compare-virtual`, 1);
      for (let i = 1; i <= 1600; i++) write(dir, `src/f${String(i).padStart(4, "0")}.txt`, "change " + i + "\n");
      git(dir, "add", "src");
      git(dir, "commit", "-qm", "Large comparison");
      const app = await ctx.start(dir);
      await app.js(async page => {
        const commit = name => page.all("[aria-label=Commits] [role=treeitem]", name)[0];
        (await page.until(() => commit("Commit 1"))).click();
        commit("Large comparison").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        (await page.comparisonItem("Selected Commit")).click();
        await page.until(() => document.activeElement.matches('.compare [data-compare-row=""]'), "File changes");
      });
      await app.keys("Ctrl+PageUp");
      await app.js(async page => {
        const list = document.querySelector('.compare [aria-label="Comparison"]');
        const last = () => list.querySelector('button[data-tooltip="src/f1600.txt"]');
        const mounted = () => list.querySelectorAll("[data-history-file-key]").length;
        await page.until(() => last()?.matches('[aria-current=true]') && document.activeElement === last(), "last file focused");
        if (mounted() > 120) throw Error("Too many Compare rows mounted");
        list.scrollTop = 0;
        await page.paint();
        if (document.activeElement !== last() || mounted() > 120) throw Error("Lost pinned Compare row");
        await page.click("File list view");
        await page.click("View as Tree");
        await page.until(() => last()?.closest(".tree-row") && last().matches("[aria-current=true]"), "last leaf");
        const field = list.querySelector("input");
        field.focus();
        field.value = "f0001";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => !last() && list.querySelector('button[data-tooltip="src/f0001.txt"]'), "hidden selected file");
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.paint();
        await page.paint();
        await page.until(() => last() && document.activeElement === field && mounted() <= 120, "clear reveals the old position without stealing focus");
        await page.until(() => last()?.matches("[aria-current=true]") &&
          document.querySelector('.compare section.file[data-path="src/f1600.txt"]'), "last selection restored");
        await page.paint();
        if (!last() || last().getBoundingClientRect().bottom > list.getBoundingClientRect().bottom + 1)
          throw Error("Compare scrolled back to the filter");
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => !document.querySelector(".compare") && document.activeElement.matches('.history [role="tree"]'),
          "Escape returns to History");
      });
    },
  },
  {
    name: "comparison file focus",
    async run(ctx) {
      const app = await ctx.start(repo(`${ctx.dir}/r`, 6));
      await app.js(async (page) => {
        const commit = name => page.all("[aria-label=Commits] [role=treeitem]", name)[0];
        (await page.until(() => commit("Commit 1"), "Commit 1")).click();
        commit("Commit 6").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        (await page.comparisonItem("Selected Commit")).click();
        await page.until(() => document.activeElement?.matches('.compare [data-compare-row=""]'), "File changes");
      });
      const verify = (row, focusSelector = row) => app.js(async (page, row, focusSelector) => {
        await page.until(() => {
          const list = document.querySelector('.compare [aria-label="Comparison"]');
          const current = list?.querySelector('[aria-current="true"]');
          if (!current?.matches(row) || !document.activeElement?.matches(focusSelector)) return false;
          const open = list.querySelectorAll(".diff-list-file.open");
          return current.matches("[data-compare-row]") ? !open.length : open.length === 1 && open[0].contains(current);
        }, row + " with expected focus");
      }, row, focusSelector);
      const all = '.compare [data-compare-row=""]';
      const first = '.compare button[data-tooltip="src/f2.txt"]';
      const last = '.compare button[data-tooltip="src/f6.txt"]';
      await app.keys("Ctrl+PageDown");
      await verify(first);
      await app.keys("Ctrl+PageUp");
      await verify(all);
      await app.keys("Ctrl+PageUp");
      await verify(last);
      await app.keys("Ctrl+PageDown");
      await verify(all);
      const focus = (selector) => app.js(async (page, selector) => {
        const control = await page.until(() => page.all(selector)[0], selector);
        control.focus();
        await page.until(() => document.activeElement === control, `focus on ${selector}`);
      }, selector);
      const filter = '.compare input[aria-label="Filter files"]';
      await focus(first);
      await app.keys("ArrowDown");
      await verify(all, '.compare button[data-tooltip="src/f3.txt"]');
      await app.keys("Space");
      await verify('.compare button[data-tooltip="src/f3.txt"]');
      await focus(filter);
      await app.keys("f6");
      await verify(all, filter);
      await shows(app, "1 of 5");
      await shows(app, "file 6 1");
      await app.keys("Ctrl+PageDown");
      await verify(last, filter);
      await shows(app, "File 1 of 1");
      await app.keys("Ctrl+PageUp");
      await verify(all, filter);
      const diff = '.compare button[aria-label="Previous change"]';
      await focus(diff);
      await app.keys("Ctrl+PageDown");
      await verify(last, diff);
    },
  },
  {
    name: "staging after an outside edit",
    // Pick lines → stage → the file changes outside → stage again; the index has exactly that.
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 1);
      write(r, "src/f1.txt", read(r, "src/f1.txt").replace("file 1 3\nfile 1 4", "X3\nX4").replace("file 1 15", "X15"));
      const app = await ctx.start(r);
      const pick = async (...texts) => {
        for (const text of texts)
          await app.tap(
            (page, text) => [...document.querySelectorAll(".line")].find((l) => l.querySelector(".text")?.textContent.trim() === text && l.querySelector(".pick"))?.querySelector(".pick"),
            text,
          );
      };
      const index = () => git(r, "show", ":src/f1.txt");
      await openChanged(app, "f1.txt");
      await pick("file 1 3", "X3");
      await app.js((page) => page.click("Stage 2 Lines"));
      await eventually(() => /^X3$/m.test(index()), "X3 staged");
      assert.match(index(), /^file 1 4$/m, "only the picked lines are staged");
      // Changed outside: X4 becomes Y4, and the diff shows it without asking.
      write(r, "src/f1.txt", read(r, "src/f1.txt").replace("X4", "Y4"));
      const seen = await shows(app, "Y4");
      await pick("file 1 4", "Y4");
      await app.js((page) => page.click("Stage 2 Lines"));
      await eventually(() => /^X3\nY4$/m.test(index()), "Y4 staged after X3");
      assert.match(index(), /^file 1 15$/m);
      // Picked, then changed outside before Stage: what goes in is never what wasn't shown.
      await pick("file 1 15", "X15");
      write(r, "src/f1.txt", read(r, "src/f1.txt").replace("X15", "Z15"));
      const clicked = await app.js(async (page) => {
        const stage = page.button("Stage 2 Lines");
        stage?.click();
        await page.sleep(1500);
        return !!stage;
      });
      assert.doesNotMatch(index(), /Z15/, "a line never shown was staged");
      const last = !clicked ? "the picks went when the file changed" : /X15/.test(index()) ? "the lines shown were staged" : "Stage was refused";
      return `an outside change shows in ${seen} ms; picked, then changed outside: ${last}`;
    },
  },
  {
    name: "split keeps hidden partial lines and whole files across list modes",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/split-files`, 1);
      git(dir, "switch", "-qc", "topic");
      write(dir, "src/f1.txt", read(dir, "src/f1.txt") + "first addition\nsecond addition\n");
      write(dir, "z/logo.bin", "\0binary");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Split fixture");
      const app = await ctx.start(dir);
      await app.js(async page => {
        const commit = await page.until(() => page.all('.history [role="treeitem"]', "Split fixture")[0]);
        commit.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.click("Split Commit…");
        const root = await page.until(() => document.querySelector('[data-file-list="split"]'));
        const find = selector => root.querySelector(selector);
        (await page.until(() => document.querySelector('.sheet [aria-label="Select line 22"]'), "second added line")).click();
        const mixed = () => find('[aria-label="Pick src/f1.txt"][aria-checked=mixed]');
        await page.until(mixed, "partial pick");
        find('[aria-label="Show file filter"]').click();
        const input = await page.until(() => find("input"));
        if (document.activeElement !== input) throw Error("Split filter did not take focus");
        input.value = "LOGO";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        find('[aria-label="File list view"]').click();
        await page.click("View as Tree");
        const folder = await page.until(() => find(".folder-name"));
        if (mixed() || folder.dataset.tooltip !== "z" || !page.words(root).includes("whole only")) throw Error("Unexpected filtered split tree");
        const key = (node, key, shiftKey = false) => {
          node.focus();
          node.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
        };
        key(folder, "ArrowDown");
        const logo = find('[data-path="z/logo.bin"]');
        await page.until(() => document.activeElement === logo, "focus on binary file");
        key(logo, " ", true);
        await page.until(() => page.button("Leave in This Commit"), "whole file picked");
        key(input, "Escape");
        await page.until(mixed, "hidden mixed pick restored");
        find('[aria-label="File list view"]').click();
        await page.click("View as List");
        if (!mixed() || !find('[aria-label="Pick z/logo.bin"][aria-checked=true]')) throw Error("List lost picks");
        if (!page.words(document.querySelector(".sheet .picked")).includes("2 files · +1 −0")) throw Error("Wrong split total");
      });
      // Inspect the actual dry run with the partial file hidden. Leave the confirmation untouched.
      const files = await app.js(async page => {
        for (const [selector, value] of [['[data-file-list="split"] input', "logo"], [".sheet textarea", "Picked"]]) {
          const field = document.querySelector(selector);
          field.value = value;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }
        await page.paint();
        if (document.querySelector('[aria-label="Pick src/f1.txt"]')) throw Error("Partial pick should be hidden");
        let plan;
        const fetch = window.fetch;
        const port = window.webkit?.messageHandlers?.ipc;
        const post = port?.postMessage;
        try {
          window.fetch = (url, init) => {
            if (String(url).endsWith("/stack_preview")) plan = JSON.parse(init.body).plan;
            return fetch.call(window, url, init);
          };
          if (port) port.postMessage = data => {
            const message = typeof data === "string" ? JSON.parse(data) : data;
            if (message.cmd === "stack_preview") plan = message.payload.plan;
            return post.call(port, data);
          };
          await page.click("Split…");
          await page.until(() => plan && page.button("Split Commit"), "split dry run");
          return plan.splits[0].files;
        } finally {
          window.fetch = fetch;
          if (port) port.postMessage = post;
        }
      });
      assert.deepEqual(files, [
        { path: "src/f1.txt", lines: { removed: [], added: [22] } },
        { path: "z/logo.bin", lines: null },
      ]);
    },
  },
  ...reviewFileScenarios,
  savedFilesScenario({ conflictFiles, openConflict, eventually }),
  {
    name: "conflicts kept over a restart",
    // A rebase stopped in conflicts: a side picked, lines typed, another screen, the app quit
    // and started again; then Continue to the next step, which starts with no old decisions.
    async run(ctx) {
      const r = rebaseInConflict(`${ctx.dir}/r`);
      let app = await ctx.start(r);
      assert.deepEqual(await conflictFiles(app, 2), ["a.txt 1 unresolved", "b.txt Conflicted"]);
      await openConflict(app, "a.txt");
      await app.js(async (page) => {
        await page.click("Base");
        const reader = await page.until(() => document.querySelector('.conflicts .base .cm-content[aria-readonly="true"]'), "common ancestor");
        if (reader.isContentEditable || !reader.textContent.includes("a 1") || !reader.textContent.includes("a 10"))
          throw Error("Expected the full, read-only ancestor");
        await page.until(() => reader.querySelector(".browse-result-line")?.textContent === "a 2", "ancestor at conflict");
        const panel = reader.closest(".analysis");
        panel.querySelector('[data-version="ours"]').click();
        await page.until(() => panel.querySelector(".compared .added .selection-text")?.innerText === "a 2 main", "upstream comparison");
        panel.querySelector('[data-version="theirs"]').click();
        await page.until(() => panel.querySelector(".compared .added .selection-text")?.innerText === "a 2 feature 1", "replayed commit comparison");
        const history = await page.until(() => panel.querySelector('[data-action="theirsHistory"]:enabled'), "replayed commit history");
        history.click();
        await page.until(() => panel.querySelector(".list strong")?.innerText === "Feature step 1", "range history");
        panel.querySelector('[data-view="Blame"]').click();
        await page.until(() => panel.querySelector(".inside code")?.innerText === "a 2 feature 1", "blame at replayed commit");
        panel.querySelector(".back").click();
        await page.until(() => panel.querySelector(".end .primary:enabled"), "Use Base");
        panel.querySelector(".end .primary").click();
        const grid = document.querySelector(".conflicts .work");
        await page.until(() => grid.querySelector(".middle .cm-content")?.innerText.split("\n")[1] === "a 2", "Base in Result");
        grid.querySelector('button[data-tooltip="Undo"]').click();
        await page.until(() => grid.querySelector(".take.right"), "undo Use Base");
      });
      await app.js(async (page) => {
        const row = await page.until(() => document.querySelector(".conflicts .change .grid"), "conflict block");
        const columns = () => [...document.querySelectorAll(".conflicts .panes .cm-content")];
        const editors = columns();
        if (editors.length !== 3 || editors.some((el,i) => el.isContentEditable !== (i === 1)))
          throw Error("Expected three CodeMirror documents with only Result editable");
        const position = () => page.words(document.querySelector('.conflicts [aria-label="Prev Conflict"] + .position button'));
        const originalPosition = position();
        if (!/^(Conflict )?1 of 1$/.test(originalPosition)) throw Error("Missing file conflict position");
        const panel = row.closest(".work");
        const sources = panel.querySelectorAll(".pane:not(.middle) .cm-line.conflict-source");
        if (!sources.length || [...sources].some(line => getComputedStyle(line, "::before").content !== "none"))
          throw Error("Conflict sides must not show addition or deletion signs");
        const icons = row.querySelectorAll("button svg");
        if (!icons.length || [...icons].some(icon => icon.getAttribute("width") !== "18" || icon.getAttribute("height") !== "18"))
          throw Error("Conflict actions must match the 18 px arrows");
        row.querySelector('[data-action="theirsBlame"]').click();
        await page.until(() => panel.querySelector(".analysis .inside code")?.innerText === "a 2 feature 1", "blame from the block");
        panel.querySelector(".analysis .close").click();
        const pick = await page.until(() => panel.querySelector(".pane:last-child .pick"), "line checkbox");
        const paneRight = pick.closest(".pane");
        const editor = paneRight.querySelector(".cm-editor");
        const centerY = ({ top, height }) => top + height / 2;
        const aligned = wrapped => {
          const number = [...paneRight.querySelectorAll(".cm-lineNumbers .cm-gutterElement")]
            .find(el => el.textContent === pick.dataset.line && el.offsetHeight);
          const line = paneRight.querySelector(".cm-line.conflict-source");
          if (!number || !line) return false;
          const ink = document.createRange();
          ink.selectNodeContents(number);
          const code = line.getBoundingClientRect();
          return (code.height > parseFloat(getComputedStyle(line).lineHeight) * 1.5) === wrapped &&
            [ink, pick].every(el => Math.abs(centerY(el.getBoundingClientRect()) - centerY(code)) <= 1);
        };
        try {
          editor.style.maxWidth = paneRight.querySelector(".cm-gutters").offsetWidth + 65 + "px";
          await page.until(() => aligned(true), "number and checkbox centered on wrapped code");
        } finally {
          editor.style.removeProperty("max-width");
        }
        await page.until(() => aligned(false), "number and checkbox centered after widening");
        pick.click();
        await page.until(() => pick.getAttribute("aria-checked") === "true", "checked source line");
        const rightX = () => row.querySelector('[data-side="theirs"] svg').getBoundingClientRect().left;
        const arrowX = rightX();
        if (arrowX < row.querySelector(".middle").getBoundingClientRect().right)
          throw Error("The incoming arrow belongs outside Result");
        const checkContour = async () => {
          const contour = await page.until(() => row.querySelector(".contour path[stroke][d]"), "conflict outline");
          const separators = getComputedStyle(row, "::after");
          const stroke = getComputedStyle(contour).stroke;
          if (stroke === "none" || separators.borderLeftWidth !== "0px" || separators.borderRightWidth !== "0px"
            || [...row.querySelectorAll(".cell")].some(cell => getComputedStyle(cell).outlineStyle !== "none"))
            throw Error("A conflict must have a single outer contour without column borders");
          return stroke;
        };
        row.querySelector(".take.right").click();
        const finish = await page.until(() => row.querySelector(".middle .finish"), "finish partial choice in this block");
        await page.paint();
        if (page.words(finish) !== "Mark Block Resolved" || !panel.querySelector(".bulk").disabled)
          throw Error("The sole in-progress block needs an explicit finish action and no bulk action");
        if (finish.getBoundingClientRect().top < panel.querySelector(".pane.middle .cm-line.diff-row-added").getBoundingClientRect().bottom - 1)
          throw Error("Mark Block Resolved overlaps Result");
        const partialStroke = await checkContour();
        if (partialStroke !== getComputedStyle(row.querySelector(".cell"), "::before").backgroundColor)
          throw Error("A partial result must keep the unresolved marker color");
        if (panel.querySelector(".heads button") || !panel.querySelector('button[data-tooltip="Save and Stage"]').disabled)
          throw Error("A partial result needs a local action and must keep staging disabled");
        if (Math.abs(rightX() - arrowX) > 1) throw Error("The cross moved away from the arrow");
        panel.querySelector(".review-button").click();
        const review = await page.until(() => panel.querySelector(".review .comparison"), "partial result comparison");
        const pane = review.closest("section");
        if (!pane.querySelector("footer button:last-child").disabled || !pane.innerText.includes("Upstream"))
          throw Error("Review must keep unfinished picks open and preserve rebase roles");
        pane.querySelector('[data-version="base"]').click();
        await page.until(() => pane.querySelector(".comparison .removed .selection-text")?.textContent === "a 2", "Base vs draft");
        pane.querySelector("footer button").click();
        await page.until(() => !panel.querySelector(".review .comparison"), "return to draft");
        row.querySelector(".clear-choice").click();
        await page.until(() => row.querySelector(".take.right"), "removed partial side");
        row.querySelector(".take.right").click();
        await page.until(() => editors[1].textContent.includes("a 2 feature 1"), "the feature side in Result");
        if (await checkContour() === partialStroke) throw Error("Resolving must change the contour color");
        if (position() !== originalPosition) throw Error("Resolving changed the conflict total");
        panel.querySelector(".position button").click();
        const entry = await page.until(() => panel.querySelector(".jump button"), "resolved conflict in jump list");
        if (!entry.innerText.includes("Your commit")) throw Error("Rebase jump list swapped stages");
        entry.click();
        const search = panel.querySelector('input[aria-label="Search file"]');
        search.focus();
        search.value = "result:feature 1";
        search.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => panel.querySelector(".middle .current-hit"), "live Result match");
        if (panel.querySelector(".place")?.innerText !== "1 of 1" || panel.querySelector(".pane:not(.middle) .column-hit"))
          throw Error("Result search included a source");
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await page.until(() => !panel.querySelector(".column-hit"), "cleared search");
        search.blur();
        const viewport = row.closest(".scroll");
        const center = () => {
          const rect = row.querySelector(".toggle.fromLeft").getBoundingClientRect();
          return rect.top + rect.height / 2;
        };
        try {
          for (const height of ["", "160px"]) {
            viewport.style.maxHeight = height;
            await page.paint();
            const y = center();
            for (const action of [".add-side.fromLeft", ".clear-choice.fromLeft"]) {
              row.querySelector(action).click();
              await page.paint();
              await page.paint();
              if (!!row.querySelector(".middle .swap") !== action.startsWith(".add-side"))
                throw Error("Swap Order belongs inside a Both block");
              for (const icon of row.querySelectorAll(".inspect svg, .toggle svg, .swap svg")) {
                const bounds = icon.getBoundingClientRect();
                const block = row.getBoundingClientRect();
                if (Math.abs(bounds.top + bounds.height / 2 - block.top - block.height / 2) > 1)
                  throw Error("Conflict actions must stay on the block centerline");
              }
              if (Math.abs(center() - y) > 1) throw Error("Adding or removing a side moved the button");
            }
          }
        } finally {
          viewport.style.removeProperty("max-height");
        }
        if (editors.some((editor,i) => editor !== columns()[i])) throw Error("A side choice replaced a column");
      });
      await openConflict(app, "b.txt");
      await app.js(async (page) => {
        const marker = await page.until(() => document.querySelector(".conflicts .marker"), "select conflict");
        marker.click();
        await page.paint();
        if (!marker.closest(".overlay.current") || document.activeElement === document.querySelector(".conflicts .pane.middle .cm-content"))
          throw Error("Selecting a conflict must not start an edit");
        // Keep the eighth line near the bottom even on tall test windows.
        const viewport = marker.closest(".scroll");
        viewport.style.maxHeight = "180px";
        try {
          await page.paint();
          viewport.scrollTop += marker.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom + 24;
          await page.paint();
          const top = viewport.scrollTop;
          if (!top) throw Error("Expected a scrolled conflict grid");
          marker.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
          await page.until(() => document.activeElement === document.querySelector(".conflicts .pane.middle .cm-content"), "caret in Result");
          await page.paint();
          if (Math.abs(viewport.scrollTop - top) > 1) throw Error("Starting a manual edit moved the conflict grid");
        } finally {
          viewport.style.removeProperty("max-height");
        }
      });
      await app.keys("typed by hand");
      await app.js(async page => {
        await page.click("Review Result");
        await page.until(() => document.querySelector(".conflicts .review .added .no.marked[data-tooltip*=Edited]") &&
          document.querySelector(".conflicts .review .comparison")?.innerText.includes("typed by hand"), "live edit in Review Result");
        await page.click("Back to Editor");
        if (!page.all(".conflicts .files").length) await page.click("Show files");
        const root = document.querySelector('[data-file-list="conflicts"]');
        const field = await page.openSmallFileFilter(root);
        const editor = document.querySelector(".conflicts .pane.middle .cm-content");
        field.value = "a.txt";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        for (const mode of ["Tree", "List"]) {
          root.querySelector('[aria-label="File list view"]').click();
          await page.click("View as " + mode);
          if (root.querySelector('[data-path="b.txt"]') || !editor.isConnected || !editor.textContent.includes("typed by hand"))
            throw Error("Filtering or switching modes replaced the conflict draft");
        }
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => root.querySelector('[data-path="b.txt"][aria-current=true]'), "same conflict after clearing");
      });
      await shows(app, "Draft saved");
      await app.js((page) => page.click("History"));
      app = await ctx.start(r);
      const again = await conflictFiles(app, 2);
      assert.match(again[0], /^a.txt Ready to stage/, "side choice kept over a restart");
      assert.match(again[1], /^b.txt Ready to stage/, "typed choice kept over a restart");
      await openConflict(app, "b.txt");
      assert.match(await screen(app), /typed by hand/, "typed lines kept over a restart");
      await app.js((page) => page.act("Save and Stage"));
      await app.js(async page => {
        if (!page.all(".conflicts .files").length) await page.click("Show files");
        const done = await page.until(() => page.all('.conflicts [data-path="b.txt"]', "Staged")[0], "staged file");
        done.click();
        await page.until(() => document.querySelector(".conflicts .filebar + .staged"), "read-only staged text");
        if (page.button("Save and Stage")) throw Error("Staged content must be read-only");
      });
      await openConflict(app, "a.txt");
      await app.js((page) => page.act("Save and Stage"));
      await app.js((page) => page.until(() => page.button("Continue Rebase") && !page.button("Continue Rebase").disabled, "Continue"));
      await app.js((page) => page.act("Continue Rebase"));
      assert.deepEqual(await conflictFiles(app, 1), ["b.txt 1 unresolved"]);
      const step2 = await screen(app);
      assert.match(step2, /Commit 2 of 2/);
      assert.match(step2, /1 unresolved/, "the next step starts from its new working conflict");
      assert.equal(read(r, "b.txt").includes("typed by hand"), true, "step 1's typed lines are in its commit");
    },
  },
  {
    name: "conflicts restore previous drafts without losing edits",
    async run(ctx) {
      const r = repo(path.join(ctx.dir, "drafts"), 1);
      const save = (size, message) => {
        for (const name of ["restore.ts", "previous.ts", "delete.ts"]) {
          if (name === "delete.ts" && size === 100) git(r, "rm", name);
          else write(r, name, "const size = " + size + "\n");
        }
        git(r, "add", "-A");
        git(r, "commit", "-qm", message);
      };
      save(25, "Base");
      git(r, "switch", "-qc", "topic");
      save(100, "Incoming");
      git(r, "switch", "-q", "main");
      save(50, "Current");
      assert.throws(() => git(r, "merge", "topic"));
      const before = git(r, "ls-files", "-u");
      const kept = "const size = 50\n";
      const changed = async (name, value) => {
        await openConflict(app, name === "delete.ts" ? "restore.ts" : "delete.ts");
        write(r, name, value);
        await openConflict(app, name);
      };
      const click = label => app.js((page, label) => page.click(label), label);
      const takeAll = label => app.js(async (page, label) => {
        await page.click("All unresolved (1)");
        (await page.until(() => page.all('[role=menuitem]', label)[0], label)).click();
        await page.paint();
      }, label);
      const compare = () => app.js(async page => {
        if (!page.button("Close Comparison")) await page.click("Compare");
        return (await page.until(() => document.querySelector(".olddraft + pre"), "previous draft")).textContent;
      });
      const editor = () => app.js(async page => {
        const view = await page.until(() => document.querySelector(".conflicts .editor .cm-content"), "text editor");
        return [...view.querySelectorAll(".cm-line")].map(line => line.textContent).join("\n");
      });

      let app = await ctx.start(r);
      await conflictFiles(app, 3);
      await openConflict(app, "previous.ts");
      await takeAll("Take Current");
      await changed("previous.ts", read(r, "previous.ts").replace("HEAD", "original"));
      await takeAll("Take Incoming");
      assert.equal(await compare(), kept);
      await click("Edit as Text");
      await click("Choose from Sides");
      assert.equal(await compare(), kept);
      await openConflict(app, "restore.ts");
      await takeAll("Take Current");
      await changed("restore.ts", "external text\n");
      assert.equal(await compare(), kept);
      await click("Use as Text");
      assert.equal(await editor(), kept);
      await app.js(async page => {
        const search = document.querySelector('.conflicts input[aria-label="Search file"]');
        search.focus();
        search.value = "result:size";
        search.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => document.querySelector(".editor .current-hit"), "restored text search");
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        document.querySelector(".editor .cm-content").focus();
      });
      await app.keys("// restored ");
      const edited = "// restored " + kept;
      assert.equal(await editor(), edited);
      await click("Review Result");
      await app.js(page => page.until(() => document.querySelector(".review .comparison")?.innerText.includes("// restored const size = 50"), "review edited draft"));
      await click("Back to Editor");

      await openConflict(app, "delete.ts");
      await click("Delete File");
      await changed("delete.ts", "temporary\n");
      await changed("delete.ts", kept);
      assert.equal(await compare(), "Empty file");
      await app.js(async page => {
        const use = page.button("Use as Text");
        if (use && !use.disabled) throw Error("A modify/delete conflict cannot accept free-form text");
      });
      await click("Keep File");
      await shows(app, "Draft saved");
      await click("History");
      app = await ctx.start(r);
      await conflictFiles(app, 3);
      await openConflict(app, "previous.ts");
      assert.equal(await compare(), kept);
      await click("Edit as Text");
      await app.js(async () => document.querySelector(".editor .cm-content").focus());
      await app.keys("// typed ");
      await click("Choose from Sides");
      await click("Choose from Sides");
      assert.equal(await compare(), "// typed const size = 100\n");
      await openConflict(app, "restore.ts");
      assert.equal(await editor(), edited);
      assert.equal(git(r, "ls-files", "-u"), before);
      await app.js(page => page.act("Save and Stage"));
      await eventually(() => !git(r, "ls-files", "-u", "--", "restore.ts"), "restored draft staged");
      assert.equal(read(r, "restore.ts"), edited);
      assert.equal(execFileSync("git", ["show", ":restore.ts"], { cwd: r, encoding: "utf8" }), edited);
    },
  },
  {
    name: "skip and abort",
    // Skip leaves the first commit out and stops on the next; Abort puts the branch and files
    // back as they were before the rebase.
    async run(ctx) {
      const r = rebaseInConflict(`${ctx.dir}/r`);
      const before = git(r, "rev-parse", "ORIG_HEAD");
      const app = await ctx.start(r);
      await conflictFiles(app, 2);
      const skip = await app.js((page) => page.act("Skip Commit"));
      await shows(app, "Commit 2 of 2");
      const abort = await app.js((page) => page.act("Abort Rebase"));
      assert.match(abort, /git rebase --abort/, "the confirmation shows the git command");
      await app.js((page) => page.until(() => !page.button("Abort Rebase"), "the rebase to end", 30_000));
      assert.equal(git(r, "rev-parse", "HEAD"), before, "HEAD is back where it was");
      assert.equal(git(r, "branch", "--show-current"), "feature");
      assert.equal(git(r, "status", "--porcelain"), "");
      return skip ? "Skip asked first" : "Skip went to Activity";
    },
  },
  {
    name: "history and its clean status stay in place during branch checkout",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/branch-history-layout`, 3);
      git(dir, "branch", "topic");
      git(dir, "tag", "v1", "HEAD~1");
      const origin = path.join(ctx.dir, "origin.git");
      git(dir, "init", "--bare", origin);
      git(dir, "remote", "add", "origin", origin);
      git(dir, "push", "origin", "main:tracked");
      const app = await ctx.start(dir);
      // Keep checkout in progress long enough for a frame to show the pending status.
      const hook = path.join(dir, ".git", "hooks", "post-checkout");
      write(dir, ".git/hooks/post-checkout", "#!/bin/sh\nsleep 0.18\n");
      fs.chmodSync(hook, 0o755);
      await app.js(async (page) => {
        // The narrow graph shows just the icon for Current Branch Only.
        (await page.until(() => page.all(".graph-header .focus-toggle")[0], "Current Branch Only")).click();
        const header = document.querySelector(".graph-header");
        const graph = document.querySelector(".history .viewport");
        const head = (branch) => document.querySelector(`.local-branch[data-ref="${branch}"] .head`)?.textContent === "HEAD";
        await page.until(() => header.querySelector(":scope > .graph-context"), "the filter context below the clean status");
        if (page.button("Show sidebar")) await page.click("Show sidebar");
        document.querySelector('.local-branch[data-ref="main"]').click();
        await page.until(() => page.all('[aria-label="Commits"] [role="treeitem"][aria-selected="true"][aria-expanded="true"]', "Commit 3").length,
          "the current branch's files to open");
        for (const [via, branch] of [["picker", "topic"], ["sidebar", "main"], ["remote", "tracked"], ["tag", "v1"]]) {
          await page.until(() => page.all(".history-clean").length, "confirmed clean status");
          await page.paint();
          // Detached HEAD adds banners above History. Measure the graph below its own header.
          const graphTop = () => graph.getBoundingClientRect().top - (via === "tag" ? header.getBoundingClientRect().top : 0);
          const top = graphTop();
          let shift = 0;
          let hidden = false;
          let frame;
          function sample() {
            shift = Math.max(shift, Math.abs(graphTop() - top));
            hidden ||= !page.all(".history-clean").length;
            frame = requestAnimationFrame(sample);
          }
          sample();
          try {
            if (via === "picker") {
              document.querySelector('button[data-tooltip="Check out a branch"]').click();
              (await page.until(() => page.all('[role="menuitemradio"]', branch)[0], branch)).click();
            } else if (via === "sidebar") {
              const row = document.querySelector(`.local-branch[data-ref="${branch}"]`);
              for (const [type, detail] of [["click", 1], ["click", 2], ["dblclick", 2]]) {
                row.dispatchEvent(new MouseEvent(type, { bubbles: true, detail }));
              }
            } else {
              const ref = via === "remote" ? `origin/${branch}` : branch;
              const row = await page.until(() => page.all(`nav button[data-ref="${ref}"][data-ref-kind="${via}"]`)[0], ref);
              const box = row.getBoundingClientRect();
              row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 12, clientY: box.top + 8 }));
              await page.click(via === "remote" ? "Check Out as Local Branch" : "Check Out");
              if (via === "remote") await page.answer("Create and Switch");
            }
            await page.until(() => (via === "tag" ? page.button("Check out a branch")?.textContent.includes(`Detached at ${branch}`) : head(branch)) &&
              page.all(".history-clean").length, `${branch} checked out`);
            await page.paint();
            if (shift > 1) throw new Error(`The ${via} moved History by ${shift}px during checkout`);
            if (hidden) throw new Error(`The clean status disappeared during checkout via the ${via}`);
          } finally {
            cancelAnimationFrame(frame);
          }
        }
      });
    },
  },
  {
    name: "double click a remote branch to switch or create a tracking branch",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/remote-branches`);
      const origin = path.join(ctx.dir, "origin.git");
      git(dir, "init", "--bare", origin);
      git(dir, "remote", "add", "origin", origin);
      git(dir, "push", "origin", "main:docs", "HEAD~1:refs/heads/feature/retry");
      git(dir, "branch", "--track", "manual", "origin/docs");
      const app = await ctx.start(dir);
      const remote = (page, name) => page.all(`nav [data-ref-kind="remote"][data-ref="origin/${name}"] .ref-name`)[0];
      await app.js(async (page) => {
        await window.__TAURI_INTERNALS__.invoke("plugin:window|set_size", {
          label: "main", value: { Logical: { width: 1024, height: 820 } },
        });
        await page.until(() => document.querySelector(".window.narrow"), "narrow window");
        await page.click("Show sidebar");
        await page.until(() => getComputedStyle(document.querySelector('nav[aria-label="Sidebar"]')).transform === "none", "sidebar");
        if (page.all('nav [data-ref="origin/docs"]').length) throw new Error("Tracked locally should start collapsed");
      });
      await app.doubleTap(remote, "feature/retry");
      await app.js(page => page.answer("Cancel"));
      assert.equal(git(dir, "branch", "--list", "feature/retry"), "");
      assert.equal(git(dir, "branch", "--show-current"), "main");
      await app.doubleTap(remote, "feature/retry");
      await app.js(async page => {
        await page.answer("Create and Switch");
        await page.until(() => page.all('.local-branch[data-ref="feature/retry"] .head').length, "new local HEAD");
        await page.click("Tracked locally");
      });
      assert.equal(git(dir, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/feature/retry");
      assert.equal(git(dir, "rev-parse", "HEAD"), git(dir, "rev-parse", "refs/remotes/origin/feature/retry"));
      await app.doubleTap(remote, "docs");
      await app.js(page => page.until(() => page.all('.local-branch[data-ref="manual"] .head').length, "tracking branch HEAD"));
      assert.equal(git(dir, "branch", "--show-current"), "manual");
      assert.equal(git(dir, "branch", "--list", "docs"), "");
    },
  },
  {
    name: "double click a local branch to check it out",
    async run(ctx) {
      const { main } = withWorktree(`${ctx.dir}/branches`);
      git(main, "switch", "-c", "topic");
      write(main, "topic.txt", "a change on topic\n");
      git(main, "add", "topic.txt");
      git(main, "commit", "-m", "Topic tip");
      git(main, "switch", "main");
      const missing = ["missing", "another-missing"];
      for (const branch of missing) {
        const folder = `${main}-${branch}`;
        git(main, "worktree", "add", "-q", "-b", branch, folder);
        fs.renameSync(folder, `${folder}-moved`);
      }
      const registered = (branch) => git(main, "worktree", "list", "--porcelain").includes(`branch refs/heads/${branch}\n`);
      const app = await ctx.start(main);
      const branchName = (page, branch) => page.all(`.local-branch[data-ref="${branch}"] .ref-name`)[0];
      await app.js(async (page) => {
        await window.__TAURI_INTERNALS__.invoke("plugin:window|set_size", {
          label: "main", value: { Logical: { width: 1024, height: 820 } },
        });
        await page.until(() => page.all(".window.narrow > .side-toggle").length, "a narrow repository window");
        await page.click("Show sidebar");
        await page.until(() => getComputedStyle(document.querySelector('nav[aria-label="Sidebar"]')).transform === "none", "the sidebar to slide in");
      });
      await app.js(async (page) => {
        const branch = await page.until(() => page.all('.local-branch[data-ref="topic"]')[0], "the topic branch");
        branch.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
        await Promise.resolve();
        const [tip] = page.all('[aria-label="Commits"] [role=treeitem][aria-selected=true]', "Topic tip");
        if (!branch.classList.contains("branch-selected") || tip?.getAttribute("aria-expanded") !== "false") {
          throw new Error("Single click should select the topic tip immediately and leave its files collapsed");
        }
        if (!document.querySelector(".window.narrow.side-shown")) throw new Error("Single click closed the sidebar");
      });
      assert.equal(git(main, "branch", "--show-current"), "main", "single click keeps HEAD");
      await app.doubleTap(branchName, "topic");
      await app.js(async (page) => {
        await page.until(() => page.all('.local-branch[data-ref="topic"] .head', "HEAD").length, "HEAD to move to topic");
        const [tip] = page.all('[aria-label="Commits"] [role=treeitem][aria-selected=true]', "Topic tip");
        if (tip?.getAttribute("aria-expanded") !== "false") throw new Error("Double click should leave the topic tip selected with its files collapsed");
      });

      await app.js(async (page) => {
        await window.__TAURI_INTERNALS__.invoke("set_setting", { key: "oxbow.confirm.enabled", value: false });
        await page.until(() => page.all('.local-branch[data-ref="missing"] svg.off').length, "the missing worktree to be known");
      });
      await app.doubleTap(branchName, "missing");
      await shows(app, "Prune forgets all unlocked worktrees");
      assert(missing.every(registered), "the confirmation leaves all registrations intact");
      await app.js((page) => page.answer("Cancel"));
      assert(missing.every(registered), "Cancel keeps all registrations");
      await app.doubleTap(branchName, "missing");
      await app.js((page) => page.answer("Prune"));
      await eventually(() => missing.every((branch) => !registered(branch)), "confirmed prune to remove both registrations");

      await app.js(async (page) => {
        await page.until(() => !page.all("[role=alertdialog]").length, "the prune confirmation to close");
        await page.until(() => page.all('.local-branch[data-ref="side"] [aria-label^="Checked out in "]').length, "the side branch and its worktree");
      });
      await app.doubleTap(branchName, "side");
      await eventually(async () => (await app.windows()).length === 2, "the already checked-out worktree to open");
      assert.equal(git(main, "branch", "--show-current"), "topic");
    },
  },
  {
    name: "two windows",
    // The main folder and a worktree in two windows: a commit in one is in the other's history,
    // and a palette opened in one leaves the other alone.
    async run(ctx) {
      const { main, side } = withWorktree(`${ctx.dir}/r`);
      const app = await ctx.start(main);
      const first = await app.window();
      await app.js(async (page) => {
        const row = await page.until(() => page.all(".sidebar *, nav *").find((el) => el.ondblclick !== undefined && page.words(el).startsWith("r-side")) ?? page.all("[role=button], button, li, div", "r-side").at(-1), "the worktree");
        row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      const handles = await eventually(async () => (await app.windows()).length === 2 && (await app.windows()), "a second window");
      const other = (await handles).find((h) => h !== first);
      await app.switchTo(other);
      await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=treeitem]").length, "the worktree's history"));
      write(side, "side.txt", "made in the worktree\n");
      git(side, "add", "-A");
      git(side, "commit", "-q", "-m", "Commit in the worktree");
      const here = await shows(app, "Commit in the worktree");
      await app.switchTo(first);
      const there = await shows(app, "Commit in the worktree", 15_000);
      await app.switchTo(other);
      await app.keys("Ctrl+Shift+p");
      await app.js((page) => page.until(() => page.all("[aria-label='Command Palette']").length, "the palette"));
      await app.switchTo(first);
      const palette = await app.js(async (page) => page.all("[aria-label='Command Palette']").length);
      assert.equal(palette, 0, "the palette opened in the other window too");
      return `a commit in the worktree shows in its window in ${here} ms, in the main one in ${there} ms`;
    },
  },
  {
    name: "missing folder",
    // The open worktree's folder is deleted: the window says so and opens the main folder.
    async run(ctx) {
      const { main, side } = withWorktree(`${ctx.dir}/r`);
      const app = await ctx.start(side);
      fs.rmSync(side, { recursive: true, force: true });
      await shows(app, "isn’t there any more", 15_000);
      const said = await screen(app);
      assert.match(said, /The branch side and its commits are safe in r/);
      await app.js(async (page) => page.button("Open Main Folder")?.click());
      await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=treeitem]").length && page.words(document.body).includes("Commit 2"), "the main folder's history"));
      return git(main, "worktree", "list").includes("prunable") ? "git marks it prunable" : "";
    },
  },
  {
    name: "submodules, one fails",
    // Update All with one submodule whose remote is gone: the others are updated, the one is
    // named, and Try Again updates only it once its remote is back.
    async run(ctx) {
      const { dir, gone, source } = submodulesOneFails(`${ctx.dir}/r`);
      const at = (name) => git(path.join(dir, "libs", name), "rev-parse", "HEAD");
      const recorded = (name) => git(dir, "rev-parse", `HEAD:libs/${name}`);
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        await page.click("Submodule actions");
        await page.click("Update All");
      });
      const said = await app.js(async (page) => page.words(await page.until(() => page.all("[role=alertdialog]", "Updated 2 of 3")[0], "the partial result", 60_000)));
      assert.match(said, /lib-c couldn’t be updated/);
      assert.equal(at("lib-a"), recorded("lib-a"));
      assert.equal(at("lib-b"), recorded("lib-b"));
      assert.notEqual(at("lib-c"), recorded("lib-c"));
      fs.renameSync(gone, source);
      await app.js((page) => page.click("Try lib-c Again"));
      await eventually(() => at("lib-c") === recorded("lib-c"), "lib-c updated", 30_000);
    },
  },
  {
    name: "undo a discard",
    // Discard a changed file, then Undo: it comes back as it was.
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 2);
      write(r, "src/f1.txt", "changed by hand\n");
      const app = await ctx.start(r);
      await openChanged(app, "f1.txt");
      const asked = await app.js((page) => page.act("Discard"));
      await eventually(() => read(r, "src/f1.txt") !== "changed by hand\n", "the file discarded");
      await app.js((page) => page.act("Undo"));
      await eventually(() => read(r, "src/f1.txt") === "changed by hand\n", "the file back");
      return asked ? "Discard asked first" : "Discard went to Activity";
    },
  },
  {
    name: "a status git can't read",
    // The index is broken: the window says the changes are unknown, never «No changes».
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 2);
      write(r, "src/f1.txt", "changed\n");
      const app = await ctx.start(r);
      await oneChangedFile(app);
      await app.js(async (page) => {
        const status = await page.until(() => page.all('header .trail button[aria-label="1 file"]')[0], "the History toolbar status");
        status.click();
        await page.until(() => page.all('[role="dialog"][aria-label="Where your work is"]')[0], "the status card");
        status.click();
      });
      fs.writeFileSync(path.join(r, ".git", "index"), "not an index");
      await app.keys("F5");
      await app.js((page) => page.until(() => !!page.all('header .trail button[aria-label^="Changes unknown"]')[0], "unknown worktree status"));
      assert.doesNotMatch(await screen(app), /No changes/);
      fs.rmSync(path.join(r, ".git", "index"));
      git(r, "reset", "-q");
      await app.keys("F5");
      await oneChangedFile(app);
    },
  },
  {
    name: "a setting that can't be saved",
    // settings.json can't be written (a folder is where its new copy goes): Settings says so
    // and the switch goes back.
    async run(ctx) {
      const app = await ctx.start(repo(`${ctx.dir}/r`, 1));
      fs.mkdirSync(path.join(ctx.config, "settings.json.new"), { recursive: true });
      const main = await app.window();
      await app.js((page) => page.click("Settings"));
      const handles = await eventually(async () => (await app.windows()).length === 2 && (await app.windows()), "the Settings window");
      await app.switchTo(handles.find((h) => h !== main));
      const before = await app.js(async (page) => (await page.until(() => page.all("[role=switch]")[0], "a switch")).getAttribute("aria-checked"));
      await app.tap((page) => page.all("[role=switch]")[0]);
      await shows(app, "Couldn’t save");
      const after = await app.js(async (page) => page.all("[role=switch]")[0].getAttribute("aria-checked"));
      assert.equal(after, before, "the switch shows a setting that wasn't saved");
    },
  },
  {
    name: "repository trust that can't be saved",
    async run(ctx) {
      const r = repo(`${ctx.dir}/trust-repo`, 1);
      git(r, "config", "core.hooksPath", ".githooks");
      fs.mkdirSync(ctx.config, { recursive: true });
      const file = path.join(ctx.config, "trusted-repositories.json");
      const next = `${file}.new`;
      const trusted = () => JSON.parse(fs.readFileSync(file, "utf8")).map((entry) => entry.path);
      fs.writeFileSync(file, "[]");
      fs.writeFileSync(path.join(ctx.config, "last-repository"), r);
      fs.mkdirSync(next);

      let app = await ctx.start();
      const click = (label) => app.js((page, label) => page.click(label), label);
      await click("Trust and Open");
      await shows(app, "Couldn’t save repository trust.");
      assert.deepEqual(trusted(), []);

      app = await ctx.start();
      await click("Open Restricted");
      const trustOpenRepo = async () => {
        await click("Restricted");
        await click("Trust This Repository…");
        await click("Trust This Repository");
      };
      await trustOpenRepo();
      await shows(app, "Couldn’t save repository trust.");
      assert.ok(await app.js(async (page) => !!page.button("Restricted")));
      assert.deepEqual(trusted(), []);

      app = await ctx.start();
      await click("Open Restricted");
      fs.rmdirSync(next);
      await trustOpenRepo();
      await app.js((page) => page.until(() => !page.button("Restricted"), "trust to take effect"));
      assert.deepEqual(trusted(), [r]);

      const openSafety = async () => {
        await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=treeitem]").length, "the history"));
        const main = await app.window();
        await click("Settings");
        const handles = await eventually(async () => (await app.windows()).length === 2 && (await app.windows()), "the Settings window");
        await app.switchTo(handles.find((handle) => handle !== main));
        await click("Safety & Recovery");
      };
      app = await ctx.start();
      await openSafety();
      fs.mkdirSync(next);
      await click("Remove");
      await shows(app, "Couldn’t remove repository trust.");
      assert.ok(await app.js(async (page) => !!page.button("Remove")));
      assert.deepEqual(trusted(), [r]);

      app = await ctx.start();
      await openSafety();
      fs.rmdirSync(next);
      await click("Remove");
      await shows(app, "No trusted repositories with such settings yet");
      assert.deepEqual(trusted(), []);

      app = await ctx.start();
      await shows(app, "Trust and Open");
      await click("Trust and Open");
      await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=treeitem]").length, "the history"));
      assert.deepEqual(trusted(), [r]);
    },
  },
  {
    name: "an Undo that can't be kept",
    // .git/oxbow is a file, so the state before can't be saved: Discard says so before it runs.
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 2);
      write(r, "src/f1.txt", "changed\n");
      fs.writeFileSync(path.join(r, ".git", "oxbow"), "");
      const app = await ctx.start(r);
      await openChanged(app, "f1.txt");
      const said = await app.js(async (page) => {
        await page.click("Discard");
        await page.answer("Discard");
        const sheet = await page.until(() => page.all("[role=alertdialog]", "Undo isn’t ready")[0], "a warning that Undo can't be kept", 5000);
        return page.words(sheet);
      });
      assert.equal(read(r, "src/f1.txt"), "changed\n", "discarded with no way back and no warning");
      assert.match(said, /undo/i, "the warning doesn't name Undo");
      await app.keys("Escape");
      assert.equal(read(r, "src/f1.txt"), "changed\n");
      return `«${said.slice(0, 200)}»`;
    },
  },
  {
    name: "open recent during confirmation",
    async run(ctx) {
      const a = repo(`${ctx.dir}/repo-a`, 1);
      const b = repo(`${ctx.dir}/repo-b`, 1);
      const original = read(a, "src/f1.txt");
      const app = await ctx.start(a);
      const openRecent = () => app.js(async (page, payload) => {
        const tauri = window.__TAURI_INTERNALS__;
        await tauri.invoke("plugin:event|emit_to", {
          target: { kind: "AnyLabel", label: tauri.metadata.currentWindow.label },
          event: "menu-open",
          payload,
        });
        await page.paint();
      }, b);
      const activeRepo = (name) => app.js((page, name) => !!(
        page.all('[aria-label="Repository tabs"] .tab-button[aria-current="true"] span', name)[0] ||
        page.button(`Repository ${name}`)
      ), name);

      write(a, "src/f1.txt", "changed in A\n");
      write(b, "src/f1.txt", "changed in B\n");
      await oneChangedFile(app);
      await openChanged(app, "f1.txt");
      await app.js(async (page) => {
        await page.click("Discard");
        await page.until(() => page.all("[role=alertdialog]").length, "the confirmation");
      });

      await openRecent();
      assert.equal(await activeRepo("repo-a"), true);
      await app.js((page) => page.answer("Discard"));
      await eventually(() => read(a, "src/f1.txt") === original, "A's change to be discarded");
      assert.equal(read(b, "src/f1.txt"), "changed in B\n");
      await app.js((page) => page.until(() => !page.all("[role=alertdialog]").length, "the confirmation to close"));

      await openRecent();
      await eventually(() => activeRepo("repo-b"), "repository B");
    },
  },
  {
    name: "keys and modals",
    // The palette opens on its keys, Escape closes it and gives the focus back; a confirmation
    // keeps Tab inside; ⌘P-like keys work on a Russian layout too.
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 3);
      const app = await ctx.start(r);
      await app.tap((page) => page.all("[aria-label=Commits] [role=treeitem]", "Commit 2")[0]);
      const before = await app.js(async (page) => page.focused());
      await app.keys("Ctrl+Shift+p");
      await app.js((page) => page.until(() => page.all("[aria-label='Command Palette']").length && document.activeElement?.tagName === "INPUT", "the palette, focused"));
      await app.keys("Escape");
      const after = await app.js(async (page) => {
        await page.until(() => !page.all("[aria-label='Command Palette']").length, "the palette to close");
        await page.paint();
        await page.paint();
        return page.focused();
      });
      assert.equal(after, before, `the focus didn't come back: ${before} → ${after}`);
      // A confirmation keeps Tab inside it, and Escape cancels it.
      write(r, "src/f1.txt", "changed\n");
      await oneChangedFile(app);
      await openChanged(app, "f1.txt");
      await app.js(async (page) => {
        await page.click("Discard");
        await page.until(() => page.all("[role=alertdialog]").length, "the confirmation");
      });
      for (let i = 0; i < 6; i++) await app.keys("Tab");
      const inside = await app.js(async (page) => !!document.activeElement?.closest("[role=alertdialog]"));
      assert.equal(inside, true, "Tab left the confirmation");
      const imeEscape = await app.js(() => {
        const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true });
        return document.activeElement.dispatchEvent(event);
      });
      assert.equal(imeEscape, true, "Escape was intercepted during IME composition");
      assert.equal(await app.js((page) => page.all("[role=alertdialog]").length), 1, "IME Escape closed the confirmation");
      await app.keys("Escape");
      await app.js((page) => page.until(() => !page.all("[role=alertdialog]").length, "the confirmation to close"));
      assert.equal(read(r, "src/f1.txt"), "changed\n");
      // Russian layout: Ctrl+Shift and the key where P is (З) open the palette.
      if (!hasXdotool()) return "no xdotool: the Russian layout is left to the Mac checklist";
      execFileSync("setxkbmap", ["-layout", "us,ru", "-option", "grp:alt_shift_toggle"]);
      try {
        execFileSync("xdotool", ["key", "--clearmodifiers", "ctrl+shift+Cyrillic_ze"]);
        await app.js((page) => page.until(() => page.all("[aria-label='Command Palette']").length, "the palette on a Russian layout", 3000));
      } finally {
        execFileSync("setxkbmap", ["-layout", "us"]);
      }
    },
  },
  {
    name: "a file of a commit",
    // Revert This File from a commit's file menu changes only that file on disk, and Undo takes
    // it back; ↑ in the empty summary brings the last message, and Sign-off signs the commit.
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 2);
      git(r, "config", "user.name", "Fixture");
      git(r, "config", "user.email", "fixture@example.com");
      write(r, "src/f1.txt", read(r, "src/f1.txt").replace("file 1 5", "file 1 five"));
      write(r, "src/f2.txt", read(r, "src/f2.txt").replace("file 2 5", "file 2 five"));
      git(r, "commit", "-q", "-am", "Spell five");
      const app = await ctx.start(r);
      await app.js(async (page) => {
        page.all("[aria-label=Commits] [role=treeitem]", "Spell five")[0].click();
        const file = await page.until(() => page.all(".files .file", "f1.txt")[0], "the commit's file");
        const box = file.getBoundingClientRect();
        file.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + 8 }));
        await page.paint();
        await page.act("Revert This File", "Revert File");
      });
      await eventually(() => !read(r, "src/f1.txt").includes("five"), "the file reverted");
      assert.match(read(r, "src/f2.txt"), /file 2 five/, "the commit's other file changed too");
      assert.equal(git(r, "log", "-1", "--format=%s"), "Spell five");
      assert.equal(git(r, "diff", "--cached", "--name-only"), "", "the revert was staged");
      await app.js((page) => page.act("Undo"));
      await eventually(() => read(r, "src/f1.txt").includes("five"), "the file back");

      write(r, "src/f1.txt", "changed\n");
      await oneChangedFile(app);
      await app.js(async (page) => {
        await page.click("Changes");
        await page.click("Commit…");
      });
      await app.keys("ArrowUp");
      const recalled = await app.js(async (page) => page.until(() => document.querySelector("[aria-label='Commit summary']").value, "a message"));
      assert.equal(recalled, "Spell five");
      await app.keys("ArrowDown");
      assert.equal(await app.js(async (page) => document.querySelector("[aria-label='Commit summary']").value), "", "↓ went back to the empty box");
      const first = "Sign the change after reviewing the staged file and confirming the reason for the edit.";
      const second = "Keep the full summary readable while writing the description.";
      const description = "Review the staged file before signing.\n\nKeep this explanation for the next author.";
      await app.js(async (page, first, second, description) => {
        const summary = document.querySelector("textarea[aria-label='Commit summary']");
        const body = document.querySelector("textarea[aria-label='Commit description']");
        summary.value = first + "\n" + second;
        summary.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
        body.focus();
        body.value = description;
        body.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        const height = body.clientHeight;
        body.blur();
        await page.paint();
        if (body.clientHeight !== height || body.clientHeight < 60) throw new Error("Description shrank after blur");
        if (summary.value !== first + " " + second) throw new Error("Summary contains a hard line break");
        await page.click("Sign-off");
        await page.click("Stage 1 File");
        await page.until(() => page.words(document.body).includes("1 file staged"), "the file staged");
        summary.focus();
      }, first, second, description);
      await app.keys("Ctrl+Enter");
      await eventually(() => git(r, "log", "-1", "--format=%s") === first + " " + second, "the commit");
      assert.equal(git(r, "log", "-1", "--format=%b").trim(), description + "\n\nSigned-off-by: Fixture <fixture@example.com>");
    },
  },
  {
    name: "commit without changes",
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 1);
      const app = await ctx.start(r);
      const tree = git(r, "rev-parse", "HEAD^{tree}");
      async function commitWithoutChanges(summary) {
        await app.keys("Ctrl+Shift+p");
        await app.keys("Commit");
        await app.js(async (page) => {
          const command = await page.until(() => page.all('[aria-label="Commands"] button[role="option"]', "Commit…")[0], "the Commit command");
          command.click();
          await page.click("What to commit");
          await page.click("Without Changes");
          await page.until(() => page.button("Amend")?.disabled, "Amend disabled");
          document.querySelector('[aria-label="Commit summary"]').focus();
        });
        await app.keys(summary);
        await shows(app, "No files will be committed");
        await app.keys("Ctrl+Enter");
        await eventually(() => git(r, "log", "-1", "--format=%s") === summary, "the commit without changes");
        assert.equal(git(r, "rev-parse", "HEAD^{tree}"), tree);
      }

      await commitWithoutChanges("Run CI");
      write(r, "src/f1.txt", "Staged edit\n");
      git(r, "add", "src/f1.txt");
      write(r, "src/f1.txt", "Working edit\n");
      const before = git(r, "status", "--porcelain");
      await oneChangedFile(app);
      await commitWithoutChanges("Run CI again");
      assert.equal(git(r, "status", "--porcelain"), before);
    },
  },
  {
    name: "a changelist",
    // A file's menu puts it in a new changelist, a hunk's chip moves one change of another file
    // there, and Commit… commits the list alone: the staged file stays staged, the rest unstaged.
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 3);
      git(r, "config", "user.name", "Fixture");
      git(r, "config", "user.email", "fixture@example.com");
      write(r, "src/f1.txt", read(r, "src/f1.txt").replace("file 1 3", "file 1 three"));
      write(r, "src/f2.txt", read(r, "src/f2.txt").replace("file 2 2", "file 2 two").replace("file 2 18", "file 2 eighteen"));
      write(r, "src/f3.txt", read(r, "src/f3.txt").replace("file 3 1", "file 3 one"));
      git(r, "add", "src/f3.txt");
      const app = await ctx.start(r);
      await app.js(async (page) => {
        await page.click("Changes");
        const row = await page.until(() => page.all('.file[data-group="unstaged"]', "f1.txt")[0], "f1.txt");
        const box = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }));
        await page.click("Move to Changelist");
        (await page.until(() => page.all(".submenu [role=menuitem]", "New Changelist")[0], "New Changelist…")).click();
        const name = await page.until(() => document.querySelector("[role=alertdialog] input.text"), "the name box");
        name.value = "Fix";
        name.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        await page.answer("Create");
        await page.until(() => page.all(".gtitle", "Fix").length, "the list");
        // f2.txt's second change goes to Fix too.
        page.all('.file[data-group="unstaged"] button.name', "f2.txt")[0].click();
        const chips = await page.until(() => {
          const ready = page.all(".hunk .chip:not(:disabled)");
          return ready.length === 2 ? ready : null;
        }, "two editable hunks");
        chips[1].click();
        (await page.until(() => page.all("[role=menu] [role=menuitem]").find((b) => page.words(b) === "Fix"), "Fix in the menu")).click();
        await page.until(() => page.all(".note.partial", "1 of 2").length === 2, "f2.txt in both lists");
        const filter = document.querySelector('[data-file-list="worktree"] input');
        filter.value = "f2.txt";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => !document.querySelector('.history [data-path="src/f1.txt"]') && page.all(".note.partial", "1 of 2").length === 2, "both visible shares");
        filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await page.until(() => document.querySelector('.history [data-path="src/f1.txt"]'), "the full changelist restored");
        if (page.button("What to commit")) throw new Error("The commit form should start collapsed");
        const onMac = navigator.platform.startsWith("Mac");
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
          key: "P", code: "KeyP", shiftKey: true, metaKey: onMac, ctrlKey: !onMac, bubbles: true, cancelable: true,
        }));
        const search = await page.until(() => document.querySelector('[aria-label="Command Palette"] input'), "the command palette");
        search.value = ">Commit Changelist";
        search.dispatchEvent(new Event("input", { bubbles: true }));
        const command = await page.until(() => page.all('[aria-label="Commands"] button[role="option"]', "Commit Changelist…")[0], "Commit Changelist…");
        command.click();
        const target = await page.until(() => page.all('[role="menu"][aria-label="What to commit"] [role="menuitem"]', "Fix")[0], "Fix in the commit targets");
        target.click();
        await page.until(() => page.words(page.button("What to commit")) === "Fix", "the chosen commit target");
        await page.click("Commit the changes of Fix, and only those");
        await page.until(() => document.querySelector("[aria-label='Commit summary']").value === "Fix", "the list's name as the summary");
      });
      assert.ok(fs.existsSync(path.join(r, ".git/oxbow/changelists.json")), "the lists are kept in .git/oxbow");
      await app.js(async (page) => {
        const go = page.all(".commit button.go")[0];
        go.click();
        const end = performance.now() + 2000;
        while (performance.now() < end) {
          const sheet = page.all("[role=alertdialog]")[0];
          const yes = sheet && [...sheet.querySelectorAll("button")].find((b) => page.words(b) === "Commit");
          if (yes) return yes.click();
          await page.sleep(20);
        }
      });
      await eventually(() => git(r, "log", "-1", "--format=%s") === "Fix", "the list's commit");
      assert.equal(git(r, "show", "--name-only", "--format=", "HEAD"), "src/f1.txt\nsrc/f2.txt");
      assert.match(git(r, "show", "HEAD", "--", "src/f2.txt"), /file 2 eighteen/);
      assert.doesNotMatch(git(r, "show", "HEAD", "--", "src/f2.txt"), /file 2 two/);
      assert.equal(git(r, "diff", "--cached", "--name-only"), "src/f3.txt", "the staged file stays staged");
      assert.equal(git(r, "diff", "--name-only"), "src/f2.txt");
      assert.match(git(r, "diff"), /file 2 two/);
      await eventually(() => !fs.existsSync(path.join(r, ".git/oxbow/changelists.json")), "the list gone with its last change");
    },
  },
];

function hasXdotool() {
  try {
    execFileSync("which", ["xdotool", "setxkbmap"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
