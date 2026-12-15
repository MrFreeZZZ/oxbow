import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { git, repo, write } from "./fixtures.mjs";

export default {
  name: "Clone lists exact local matches and uses the ordinary Open or Clone flow",
  async run(ctx) {
    const origin = repo(path.join(ctx.dir, "origin"), 1);
    const otherOrigin = repo(path.join(ctx.dir, "another-origin"), 1);
    const unmatched = repo(path.join(ctx.dir, "no-copy-yet"), 1);
    const first = repo(path.join(ctx.dir, "first-copy"), 1);
    const second = repo(path.join(ctx.dir, "second-copy"), 1);
    const pushOnly = repo(path.join(ctx.dir, "push-only"), 1);
    for (const dir of [first, second]) git(dir, "remote", "add", "origin", origin);
    git(pushOnly, "remote", "add", "origin", otherOrigin);
    git(pushOnly, "remote", "set-url", "--push", "origin", origin);
    git(first, "config", "core.fsmonitor", "./fixture-fsmonitor");
    const missing = path.join(ctx.dir, "missing-copy");
    write(ctx.config, "recent-repositories.json", JSON.stringify([first, second, pushOnly, missing].map((path) => ({ path, opened: 1 }))));
    // On a new installation Oxbow migrates old Recent entries as already trusted.
    write(ctx.config, "trusted-repositories.json", "[]");
    write(ctx.config, "settings.json", JSON.stringify({
      "oxbow.clone.folder": ctx.dir,
      "oxbow.windows.repositoryTabs": true,
    }));
    const app = await ctx.start();

    await app.js(async (page, { origin, otherOrigin, unmatched }) => {
      (await page.until(() => page.all(".welcome button.action", "Clone Repository…")[0], "the Welcome Clone action")).click();
      const input = await page.until(() => document.querySelector('input[aria-label="Repository URL"]'), "the clone URL");
      const edit = (value) => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const matches = () => [...document.querySelectorAll('button[aria-label^="Open Existing:"]')];
      edit(otherOrigin);
      await page.until(() => matches().length === 1 && matches()[0].ariaLabel.endsWith("push-only"), "the other fetch URL");
      edit(origin);
      edit(unmatched);
      await page.until(() => page.words(document.body).includes("Found on this computer") && !matches().length, "the current URL without a copy");
      edit("  " + origin + "  ");
      await page.until(() => matches().length === 2, "both matching local copies");
      if (matches().some((button) => /push-only|missing/.test(button.ariaLabel))) throw new Error("Non-fetch or missing match");
      if (document.activeElement !== input) throw new Error("The hint moved focus");
    }, { origin, otherOrigin, unmatched });

    git(second, "remote", "set-url", "origin", otherOrigin);
    await app.js(async (page) => {
      const button = (suffix) => document.querySelector(`button[aria-label^="Open Existing:"][aria-label$="${suffix}"]`);
      button("second-copy").click();
      await page.until(() => page.words(document.body).includes("This repository is no longer available at the selected path."), "a stale match");
      button("first-copy").click();
      await page.until(() => page.button("Open Restricted"), "the ordinary trust dialog");
      await page.click("Open Restricted");
      await page.until(() => page.all("[aria-label=Commits] [role=treeitem]").length, "the restricted repository history");
    });

    // In the repository window, open Clone from the palette and keep the existing tab.
    await app.js(async (page, { origin }) => {
      const onMac = navigator.platform.startsWith("Mac");
      const currentCopy = () => document.querySelector('button[data-tab-id][aria-current="true"][data-tab-path$="first-copy"]');
      const current = await page.until(currentCopy, "the current repository tab");
      async function showClone() {
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
          key: "P", code: "KeyP", shiftKey: true, metaKey: onMac, ctrlKey: !onMac, bubbles: true, cancelable: true,
        }));
        const palette = await page.until(() => document.querySelector('[aria-label="Command Palette"] input'), "the command palette");
        palette.value = ">Clone";
        palette.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
        (await page.until(() => page.all('[aria-label="Commands"] button[role="option"]', "Clone…")[0], "Clone in the palette")).click();
        const input = await page.until(() => document.querySelector('input[aria-label="Repository URL"]'), "the clone URL");
        input.value = origin;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await page.until(() => page.words(document.body).includes("Already open"), "an already open copy");
      }
      await showClone();
      document.querySelector('button[aria-label^="Open Existing:"][aria-label$="first-copy"]').click();
      await page.until(() => !document.querySelector('input[aria-label="Repository URL"]') && currentCopy() === current, "the same repository tab");
      if (page.all('button[data-tab-id][data-tab-path$="first-copy"]').length !== 1) throw new Error("Open Existing duplicated the tab");

      await showClone();
      const name = document.querySelector('input[aria-label="Folder name"]');
      name.value = "fresh-copy";
      name.dispatchEvent(new Event("input", { bubbles: true }));
      await page.until(() => page.button("Clone")?.disabled === false, "ordinary Clone enabled");
      await page.click("Clone");
      await page.until(() => !document.querySelector('input[aria-label="Repository URL"]'), "clone finished");
    }, { origin });
    const cloned = path.join(ctx.dir, "fresh-copy");
    assert.ok(fs.existsSync(path.join(cloned, ".git")));
    assert.equal(git(cloned, "rev-parse", "HEAD"), git(origin, "rev-parse", "HEAD"));
  },
};
