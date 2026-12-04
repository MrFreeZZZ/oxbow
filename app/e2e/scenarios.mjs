// The acceptance scenarios: each starts the real app on fixtures of its own and checks what
// docs/testing/acceptance.md says, with real git underneath. `run(ctx)` throws on a failure and may give
// back a note (a time measured, which way the app went) for the line printed.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { exerciseRepositoryTabQueue } from "./repoTabQueue.mjs";
import { exerciseRepositoryProjects } from "./repoProjects.mjs";
import { git, read, rebaseInConflict, repo, submodulesOneFails, withWorktree, write } from "./fixtures.mjs";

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

/** The words of the screen, for assertions on what it says. */
const screen = (app) => app.js(async (page) => page.words(document.body));

/** Opens the Conflicts screen if needed and gives the conflicted files' rows. */
const conflictFiles = (app, n) =>
  app.js(
    async (page, n) => {
      if (!page.all(".conflicts .file").length) await page.click("Resolve Conflicts");
      await page.until(() => page.all(".conflicts .file").length >= n, "the conflicted files");
      await page.sleep(300);
      return page.all(".conflicts .file").map(page.words);
    },
    n,
  );

const openConflict = (app, name) =>
  app.js(async (page, name) => {
    page.all(".conflicts .file", name)[0].click();
    await page.until(() => page.words(document.querySelector(".filebar .fname") ?? document.body).includes(name), name);
    await page.paint();
  }, name);

/** Explicitly leave the working result before choosing index sides. The text remains an old draft. */
const chooseConflictSides = (app) => app.js(async (page) => {
  await page.click("Choose from Sides");
  const confirm = await page.until(() => page.all(".leaving button", "Choose from Sides")[0], "the choice to keep the working text as an old draft");
  confirm.click();
  await page.until(() => page.all(".result .open .pick").length, "index-side choices");
});

/** Shows the changed file `name` in Changes. */
const openChanged = (app, name) =>
  app.js(async (page, name) => {
    await page.click("Changes");
    (await page.until(() => page.all("button.name", name)[0], name)).click();
    await page.until(() => page.button("Stage Hunk"), "its diff");
  }, name);

export const SCENARIOS = [
  {
    name: "staging an insertion waits for the remaining hunk's new header",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/stage-hunks`, 1);
      const path = "src/f1.txt";
      const base = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
      write(dir, path, base.join("\n") + "\n");
      git(dir, "add", path);
      git(dir, "commit", "-m", "Two separated changes");
      const edited = base.with(48, "second edit");
      edited.splice(9, 0, "first insertion");
      write(dir, path, edited.join("\n") + "\n");
      const app = await ctx.start(dir);
      await openChanged(app, "f1.txt");
      await app.js(async (page) => {
        const hunks = () => page.all(".diff [data-diff-change]");
        const stage = (hunk) => [...hunk.querySelectorAll("button")].find((button) => page.words(button) === "Stage Hunk");
        const pair = await page.until(() => hunks().length === 2 && hunks(), "two hunks");
        const oldHeader = page.words(pair[1].querySelector(".hunk .header"));
        stage(pair[0]).click();
        stage(pair[1]).click();
        await page.until(() => hunks().length === 1 && stage(hunks()[0])?.disabled === false, "remaining hunk ready");
        if (page.words(hunks()[0].querySelector(".hunk .header")) === oldHeader) {
          throw new Error("The remaining hunk still has its header from before staging");
        }
      });
      assert.match(git(dir, "diff", "--cached"), /\+first insertion/);
      assert.doesNotMatch(git(dir, "diff", "--cached"), /\+second edit/);
      await app.js((page) => page.click("Stage Hunk"));
      await eventually(() => git(dir, "diff", "--", path) === "", "both hunks in the index");
      assert.match(git(dir, "diff", "--cached"), /\+second edit/);
    },
  },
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
          await page.click("Hide File List");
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
          await page.until(() => files().every((file) => file.ariaExpanded === "true"), "explicit review of all staged diffs");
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
    name: "history keeps file pane visibility between changes and commits",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/file-panes`, 1);
      write(dir, "src/f1.txt", "working copy edit\n");
      const app = await ctx.start(dir);
      await app.js(async (page) => {
        const select = async (label, panel) => {
          const row = await page.until(() => page.all("[aria-label=Commits] [role=option]", label)[0], label);
          row.click();
          await page.until(() => document.querySelector(`aside.panel ${panel}`), `details for ${label}`);
          await page.paint();
        };
        const files = '[aria-label="Working copy"]';
        const changed = '[aria-label="Changed files"]';
        const expectButton = (label) => {
          if (!page.button(label)) throw new Error(`Expected ${label} after switching panels`);
        };
        await select("Uncommitted changes", files);
        const summary = '[aria-label="Commit summary"]';
        const expectCollapsed = () => {
          expectButton("Commit…");
          if (page.all(summary).length) throw new Error("Opening Uncommitted changes expanded the commit form");
        };
        expectCollapsed();
        const list = page.all(files)[0].getBoundingClientRect();
        await page.click("Commit…");
        const form = page.all(summary)[0];
        const diff = page.all('aside.panel [aria-label="Diff"]')[0].getBoundingClientRect();
        const resizedList = page.all(files)[0].getBoundingClientRect();
        if (document.activeElement !== form || form.getBoundingClientRect().left < diff.left)
          throw new Error("Commit… should focus the form over the diff column");
        if (resizedList.top !== list.top || resizedList.height !== list.height)
          throw new Error("Opening the commit form moved the file list");
        await page.click("Hide File List");
        await select("Commit 1", changed);
        expectButton("Show File List");
        if (!page.all("aside.panel .diff .gtitle").length) throw new Error("Commit diff should show All Changes");
        await page.click("Show File List");
        await page.click("Hide File List");
        await select("Uncommitted changes", files);
        expectButton("Show File List");
        expectCollapsed();
        if (!page.all("aside.panel .all-diffs").length) throw new Error("Working copy should show grouped diffs");
        await page.click("Show File List");
        await page.click("Hide Diff");
        await select("Commit 1", changed);
        expectButton("Show Diff");
        await select("Uncommitted changes", files);
        expectButton("Show Diff");
        expectCollapsed();
        page.all("aside.panel .head button:not(:disabled)").at(-1).focus();
      });
      await app.keys("Tab");
      await app.js(async (page) => {
        if (document.activeElement !== page.button("Commit…"))
          throw new Error("Tab should reach the commit form before the file list when the diff is hidden");
      });
      await app.keys("Tab");
      await app.js(async (page) => {
        if (document.activeElement !== page.all('aside.panel .files input[aria-label="Filter files"]')[0])
          throw new Error("Tab should continue from Commit… to the file filter");
        await page.click("Show Diff");
      });
    },
  },
  {
    name: "history saves file pane visibility across repository tabs and restarts",
    async run(ctx) {
      const a = repo(`${ctx.dir}/panes-a`, 1);
      const b = repo(`${ctx.dir}/panes-b`, 1);
      const setup = await ctx.start(a);
      await setup.js(async (_page, a, b) => {
        localStorage.setItem("oxbow.repoTabs.layout", JSON.stringify({ paths: [a, b], active: a }));
      }, a, b);

      const app = await ctx.start(a);
      await app.js(async (page, a, b) => {
        const select = async (path) => {
          const tab = await page.until(() => page.all("[data-tab-id]").find(el => el.title === path), path);
          tab.click();
          await page.until(() => tab.getAttribute("aria-current") === "true", `${path} selected`);
          await page.paint();
        };
        await select(b);
        await page.until(() => page.button("Hide File List"), "the second repository's commit details");
        await select(a);
        await page.click("Hide File List");
        await select(b);
        await page.until(() => page.button("Show File List"), "the second repository with the list hidden", 2500);
      }, a, b);
      const settings = path.join(ctx.config, "settings.json");
      const expectSaved = async (pane) => {
        const visibility = await eventually(() => {
          if (!fs.existsSync(settings)) return false;
          const value = JSON.parse(fs.readFileSync(settings, "utf8"))["oxbow.diff.panes"];
          return value?.[pane] === true && value;
        }, `${pane} saved`);
        assert.deepEqual(visibility, { fileListHidden: pane === "fileListHidden", diffHidden: pane === "diffHidden" });
      };
      await expectSaved("fileListHidden");

      const restarted = await ctx.start(a);
      await restarted.js(async (page) => {
        await page.until(() => page.button("Show File List"), "the hidden list restored");
        await page.click("Hide Diff");
      });
      await expectSaved("diffHidden");
      const again = await ctx.start(a);
      await again.js(async (page) => {
        await page.until(() => page.button("Show Diff"), "the hidden diff restored");
      });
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
          await page.until(() => !strip.getAnimations().some(animation => animation.pending || animation.playState === "running"),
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
          const closeIcon = tab.parentElement.querySelector(".close .icon");
          const { width, height } = position(closeIcon);
          return {
            height: strip.getBoundingClientRect().height,
            menu: position(menu),
            tab: position(tab),
            closeIconSize: [width, height],
            center: center(strip),
            controls: [toggle, root.querySelector(".steps"), menu, closeIcon].map(center),
          };
        };
        if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
        const shown = await measure(true);
        toggle.click();
        return { shown, hidden: await measure(false) };
      });
      for (const state of [shown, hidden]) {
        assert.equal(state.height, 40, "the strip keeps its Chrome height");
        assert.deepEqual([state.menu.width, state.menu.height], [28, 28], "the menu keeps its Chrome size");
        assert.deepEqual(state.closeIconSize, [14, 14], "the close glyph keeps its Chrome size");
        assert.ok(state.controls.every(y => y === state.center), "the controls are centered on the strip");
      }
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
          paths: [...list.querySelectorAll('[data-tab-id]')].map(tab => tab.title),
          active: list.querySelector('[data-tab-id][aria-current="true"]')?.title,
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
        const row = page.all("[aria-label=Commits] [role=option]", "Commit 4")[0];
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
        const commit = (name) => page.all('[aria-label="Commits"] [role="option"]', name)[0];
        commit("Base commit").click();
        const row = commit("Commit 4");
        const box = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }));
        await page.click("Compare");
        (await page.until(() => page.all('.submenu [role="menuitem"]', "With Selected Commit")[0])).click();
      });
      const verify = (text) => app.js((page, text) => page.until(() => {
        const current = document.querySelectorAll('.compare [data-compare-row][aria-current="true"]');
        if (current.length !== 1) return false;
        const [row] = current;
        if (!row || row !== document.activeElement || !page.words(row).includes(text)) return false;
        const style = getComputedStyle(row);
        return style.boxShadow !== "none" && style.outlineStyle === "none";
      }, `${text} focused with only the selection border`), text);
      await verify("File changes");
      await app.keys("ArrowDown");
      await verify("Commit 4");
      await shows(app, "file 4 1");
      await app.keys("ArrowDown");
      await verify("Commit 3");
      // A mode change while the list has focus recreates the focused row.
      await app.js((page) => page.click("Tip to Tip .."));
      await verify("Commit 3");
      await app.keys("ArrowDown");
      await verify("Base commit");
      // Tab focus can rest on a different row. Arrows still move from the selection.
      await app.js(async (page) => page.all(".compare [data-compare-row]", "Commit 4")[0].focus());
      await app.keys("ArrowDown");
      await verify("Common ancestor");
      await app.keys("ArrowUp");
      await verify("Base commit");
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
        const row = await page.until(() => page.all('[aria-label="Commits"] [role="option"]', "Old feature tip")[0]);
        const box = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }));
        await page.click("Compare");
        (await page.until(() => page.all('.submenu [role="menuitem"]', "With main")[0])).click();
        (await page.until(() => page.all(".compare [data-compare-row]", "Old feature tip")[0])).click();
      });
      git(r, "branch", "-f", "feature", "main~1");
      await app.keys("F5");
      await app.js((page) => page.until(() => {
        const current = document.querySelector('.compare [data-compare-row][aria-current="true"]');
        return current === document.activeElement && current?.getAttribute("data-compare-row") === "";
      }, "File changes has focus after the old feature tip disappears"));
      await app.keys("ArrowDown");
      await app.js((page) => page.until(() =>
        document.activeElement?.matches('.compare [data-compare-row][aria-current="true"]') &&
        page.words(document.activeElement).includes("Commit 3"), "ArrowDown moves to the remaining commit"));
    },
  },
  {
    name: "comparison file focus",
    async run(ctx) {
      const app = await ctx.start(repo(`${ctx.dir}/r`, 3));
      await app.js(async (page) => {
        const commit = (name) => page.all("[aria-label=Commits] [role=option]", name)[0];
        (await page.until(() => commit("Commit 3"), "Commit 3")).click();
        commit("Commit 1").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
        (await page.until(() => document.querySelector("aside.panel .diff-list-group .group-title")?.closest("button"), "comparison All Changes")).click();
      });
      const verify = (row, focusSelector = row) => app.js(async (page, row, focusSelector) => {
        await page.until(() => {
          const current = document.querySelector('aside.panel [data-steps] [aria-current="true"]');
          return current?.matches(row) && document.activeElement?.matches(focusSelector);
        }, row + " with expected focus");
      }, row, focusSelector);
      const all = ".diff-list-group";
      const first = '[title="src/f2.txt"]';
      const last = '[title="src/f3.txt"]';
      await app.keys("Ctrl+PageDown");
      await verify(first);
      await app.keys("Ctrl+PageUp");
      await verify(all);
      await app.keys("Ctrl+PageUp");
      await verify(last);
      await app.keys("Ctrl+PageDown");
      await verify(all);
      const focus = (selector) => app.js((page, selector) => document.querySelector(selector).focus(), selector);
      const filter = 'aside.panel input[aria-label="Filter files"]';
      await focus(last);
      await app.keys("ArrowUp");
      await verify(first);
      await focus(filter);
      await app.keys("f3");
      await verify(all, filter);
      await shows(app, "1 of 2");
      await shows(app, "file 2 1");
      await app.keys("Ctrl+PageDown");
      await verify(last, filter);
      await shows(app, "File 1 of 1");
      await app.keys("Ctrl+PageUp");
      await verify(all, filter);
      const diff = 'aside.panel button[aria-label="Previous change"]';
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
    name: "conflicts kept over a restart",
    // A rebase stopped in conflicts: a side picked, lines typed, another screen, the app quit
    // and started again; then Continue to the next step, which starts with no old decisions.
    async run(ctx) {
      const r = rebaseInConflict(`${ctx.dir}/r`);
      let app = await ctx.start(r);
      assert.deepEqual(await conflictFiles(app, 2), ["! a.txt 1 conflict left · as text", "! b.txt Conflicted"]);
      await openConflict(app, "a.txt");
      await chooseConflictSides(app);
      await app.js(async (page) => page.all(".result .open .pick", "feature")[0].click());
      await openConflict(app, "b.txt");
      await chooseConflictSides(app);
      await app.js(async (page) => page.all(".result .open .pick", "Edit")[0].click());
      await app.tap(() => document.querySelector(".typed .cm-content"));
      await app.keys("Ctrl+a", "typed by hand");
      await shows(app, "Draft saved");
      await app.js((page) => page.click("History"));
      app = await ctx.start(r);
      const again = await conflictFiles(app, 2);
      assert.match(again[0], /^! a.txt Ready to mark resolved/, "side choice kept over a restart");
      assert.match(again[1], /^! b.txt Ready to mark resolved/, "typed choice kept over a restart");
      await openConflict(app, "b.txt");
      assert.match(await screen(app), /typed by you .*typed by hand/, "typed lines kept over a restart");
      await app.js((page) => page.act("Mark Resolved"));
      await openConflict(app, "a.txt");
      await app.js((page) => page.act("Mark Resolved"));
      await app.js((page) => page.until(() => page.button("Continue Rebase") && !page.button("Continue Rebase").disabled, "Continue"));
      await app.js((page) => page.act("Continue Rebase"));
      assert.deepEqual(await conflictFiles(app, 1), ["! b.txt 1 conflict left · as text"]);
      const step2 = await screen(app);
      assert.match(step2, /Commit 2 of 2/);
      assert.match(step2, /Result · Working file/, "the next step starts from its new working conflict");
      assert.equal(read(r, "b.txt").includes("typed by hand"), true, "step 1's typed lines are in its commit");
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
    name: "double click a local branch to check it out",
    async run(ctx) {
      const { main } = withWorktree(`${ctx.dir}/branches`);
      git(main, "branch", "topic");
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
      await app.tap(branchName, "topic");
      await app.js(async (page) => {
        await page.until(() => page.all('.local-branch[data-ref="topic"].branch-selected').length, "the topic commit selected in History");
        if (!document.querySelector(".window.narrow.side-shown")) throw new Error("Single click closed the sidebar");
      });
      assert.equal(git(main, "branch", "--show-current"), "main", "single click keeps HEAD");
      await app.doubleTap(branchName, "topic");
      await app.js((page) => page.until(() => page.all('.local-branch[data-ref="topic"] .head', "HEAD").length, "HEAD to move to topic"));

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
      await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=option]").length, "the worktree's history"));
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
      await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=option]").length && page.words(document.body).includes("Commit 2"), "the main folder's history"));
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
      await shows(app, "1 changed");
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
      await shows(app, "1 changed");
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
        await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=option]").length, "the history"));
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
      await app.js((page) => page.until(() => page.all("[aria-label=Commits] [role=option]").length, "the history"));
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

      write(a, "src/f1.txt", "changed in A\n");
      write(b, "src/f1.txt", "changed in B\n");
      await shows(app, "1 changed");
      await openChanged(app, "f1.txt");
      await app.js(async (page) => {
        await page.click("Discard");
        await page.until(() => page.all("[role=alertdialog]").length, "the confirmation");
      });

      await openRecent();
      assert.equal(await app.js(async (page) => page.all('button[aria-label="Repository repo-a"]').length), 1);
      await app.js((page) => page.answer("Discard"));
      await eventually(() => read(a, "src/f1.txt") === original, "A's change to be discarded");
      assert.equal(read(b, "src/f1.txt"), "changed in B\n");
      await app.js((page) => page.until(() => !page.all("[role=alertdialog]").length, "the confirmation to close"));

      await openRecent();
      await app.js((page) => page.until(() => page.all('button[aria-label="Repository repo-b"]').length, "repository B"));
    },
  },
  {
    name: "keys and modals",
    // The palette opens on its keys, Escape closes it and gives the focus back; a confirmation
    // keeps Tab inside; ⌘P-like keys work on a Russian layout too.
    async run(ctx) {
      const r = repo(`${ctx.dir}/r`, 3);
      const app = await ctx.start(r);
      await app.tap((page) => page.all("[aria-label=Commits] [role=option]", "Commit 2")[0]);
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
      await shows(app, "1 changed");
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
        page.all("[aria-label=Commits] [role=option]", "Spell five")[0].click();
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
      await shows(app, "1 changed");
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
      await shows(app, "1 changed");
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
        const chips = await page.until(() => (page.all(".hunk .chip").length === 2 ? page.all(".hunk .chip") : null), "two hunks");
        chips[1].click();
        (await page.until(() => page.all("[role=menu] [role=menuitem]").find((b) => page.words(b) === "Fix"), "Fix in the menu")).click();
        await page.until(() => page.all(".note.partial", "1 of 2").length === 2, "f2.txt in both lists");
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
