import assert from "node:assert/strict";
import { comparisonConflict, comparisonRepo, git, lines, write } from "./fixtures.mjs";

// Also run against the macOS test build using the same DOM checks.
export async function exerciseComparison(page, step) {
  const panel = '[role="dialog"][aria-label="Custom Comparison"]';
  const field = label => page.all(panel + ' button[aria-label="' + label + '"]')[0];
  const list = '.compare [aria-label="Comparison"]';
  const diff = '.compare [aria-label="Changes"]';
  const open = async () => {
    await page.click("Custom Comparison");
    await page.until(() => page.all(panel)[0]);
  };
  const submit = async () => {
    const button = page.all(panel + " button", "Compare")[0];
    if (!button || button.disabled) throw new Error("Compare is unavailable");
    button.click();
    await page.until(() => !page.all(panel).length);
  };
  const pick = async (label) => {
    (await page.until(() => page.all('[role="option"]', label).find(b => !b.disabled), label)).click();
    await page.paint();
  };
  const scope = async (from, to) => {
    await page.click("Working Copy · " + from);
    await page.click(to);
  };
  const expect = async (files, text) => {
    await page.until(() => {
      const shown = page.all(list + " [data-file-focus]").map(b => JSON.parse(b.dataset.fileFocus))
        .filter(([commit, path]) => !commit && path).map(([, path]) => path).sort();
      return shown.join() === files.map(s => s + ".txt").sort().join() && page.all(diff, text).length;
    }, files.join() + " with " + text);
  };
  const common = ["partial", "new-staged", "recreated", "staged"];
  const all = [...common, "committed", "unstaged"];
  const staged = [...common, "revert"];
  const pending = () => page.all('.compare [role="status"]', "New changes available").length;
  const ready = label => page.button(label)?.getAttribute("aria-disabled") === "false";
  switch (step) {
    case "branches":
      await open();
      await submit();
      await expect(["committed", "partial", "revert"], "head 1");
      await page.until(() => ready("Refresh Comparison"));
      await page.click("Pause Updates");
      await page.until(() => ready("Resume Updates"));
      break;
    case "baseMoved":
      await page.until(pending, "base moved while paused");
      await page.click("Tip to Tip");
      if (!ready("Resume Updates") || !pending()) throw new Error("Active mode reset paused comparison");
      await expect(["committed", "partial", "revert"], "head 1");
      await page.click("Compare feature");
      await page.until(() => page.all('[role="option"]', "Feature revision").some(b => b.disabled)
        && page.all('[role="option"]', "Base revision").some(b => !b.disabled), "current opposite tip");
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await page.until(() => !page.all('[role="option"]').length);
      await page.click("Refresh Comparison");
      await page.until(() => page.all(".compare", "point to the same commit").length && ready("Resume Updates") && !pending());
      break;
    case "baseRestored":
      await page.until(pending, "base restored while paused");
      if (!page.all(".compare", "point to the same commit").length) throw new Error("Paused branch result changed");
      await page.click("Resume Updates");
      await expect(["committed", "partial", "revert"], "head 1");
      await page.until(() => ready("Pause Updates") && !pending());
      break;
    case "main":
      await open();
      if (!field("Base main") || !field("Compare feature")) throw new Error("Incorrect initial pair");
      // Hit-test both fields while the other popup is open, including its backdrop.
      for (const [label, expected] of [["Compare feature", "Compare"], ["Base main", "Base"], ["Compare feature", "Compare"]]) {
        const button = field(label);
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + 5, box.y + 5);
        if (!button.contains(hit)) throw new Error(label + " is covered");
        button.click();
        await page.until(() => page.all('[role="dialog"][aria-label="' + expected + '"]')[0]);
        if (expected === "Base" && (page.all('[role="group"][aria-label="Branches"] [role="option"]').length !== 11 || page.button("Show less"))) {
          throw new Error("A pinned eleventh branch needs no pagination");
        }
      }
      field("Compare feature").click();
      await page.paint();
      await page.click("Working Copy");
      await page.click("Working Copy All Changes");
      await page.click("Staged Only");
      await page.click("Working Copy Staged Only");
      await page.click("All Changes");
      await page.until(() => page.button("Working Copy All Changes"));
      await submit();
      await expect(all, "disk 3");
      break;
    case "pause":
      await page.until(() => ready("Pause Updates"));
      await page.click("Pause Updates");
      await page.until(() => ready("Resume Updates"));
      break;
    case "paused":
      await page.until(pending, "new changes while paused");
      await expect(all, "disk 3");
      if (page.all(diff, "paused save").length) throw new Error("Paused diff changed");
      await page.click("Refresh Working Copy");
      await expect(all, "paused save");
      await page.until(() => ready("Resume Updates") && !pending());
      break;
    case "resume":
      await page.until(pending, "second change while paused");
      await expect(all, "paused save");
      await page.click("Resume Updates");
      await expect(all, "resumed save");
      await page.until(() => ready("Pause Updates") && !pending());
      break;
    case "live":
      await expect(all, "disk 4 live");
      await scope("All Changes", "Staged Only");
      await expect([...staged, "committed"], "index 2");
      if (page.all(diff, "disk 4 live").length) throw new Error("Unstaged text in index diff");
      await open();
      page.all(panel + " [aria-label='Base main']")[0].click();
      await pick("feature");
      await submit();
      await expect(staged, "head 1");
      await scope("Staged Only", "All Changes");
      await expect([...staged, "unstaged"], "disk 4 live");
      break;
    case "conflict":
      await expect([...staged, "unstaged", "conflict"], "<<<<<<< ours");
      await scope("All Changes", "Staged Only");
      await expect(staged, "index 2");
      await page.click("1 conflicted file excluded");
      await page.until(() => page.all(".compare .excluded", "conflict.txt").length);
      break;
    case "two":
      await page.until(() => page.all(".compare .excluded", "second.txt").length);
      await page.click("2 conflicted files excluded");
      await page.until(() => !page.all(".compare .excluded", "second.txt").length);
      break;
    case "resolved":
      await page.until(() => !page.all(".compare .excluded").length);
      await expect([...staged, "conflict", "second"], "resolved files");
      await open();
      page.all(panel + " [aria-label='Base feature']")[0].click();
      await pick("v1");
      await submit();
      await expect([...staged, "committed", "conflict", "second"], "resolved files");
      await open();
      page.all(panel + " [aria-label='Base v1']")[0].click();
      await pick("origin/main");
      await submit();
      await page.until(() => page.button("Base origin/main") && page.all(diff, "resolved files").length);
      break;
    case "commits": {
      await open();
      const key = (key, extra = {}) => document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
      const filter = async value => {
        const input = page.all('input[role="combobox"]')[0];
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await page.paint();
      };
      field("Base origin/main").click();
      const heading = () => page.all('[aria-label="Branches"] button.heading')[0];
      (await page.until(heading)).click();
      await page.until(() => heading()?.ariaExpanded === "false");
      page.all('input[role="combobox"]')[0].focus();
      key("r", { altKey: true, code: "KeyR" });
      await page.until(() => page.button("Use Regular Expression")?.ariaPressed === "true");
      await filter("[");
      await page.until(() => page.all('[role="alert"]', "Invalid regular expression").length);
      await filter("^main$");
      await filter("^");
      await page.until(() => heading()?.ariaExpanded === "true" && page.all('[role="option"]').length > 1);
      for (const note of page.all('[role="option"] .note')) {
        const row = note.closest('[role="option"]');
        if (row.offsetHeight !== 26 || note.offsetHeight > row.offsetHeight) throw Error("Reference label wraps");
      }
      if (page.all('[role="option"] .hit').length) throw Error("Highlighted a zero-width match");
      await filter("");
      await page.until(() => heading()?.ariaExpanded === "false", "unfiltered collapse state");
      key("Escape");
      await page.until(() => !heading());
      const commits = () => page.all(panel + " button").filter(b => page.words(b) === "Commit");
      commits()[0].click();
      await page.until(() => page.all('[role="option"]').length === 10);
      const base = page.all('[role="option"]', "Commit 36")[0];
      await filter(page.words(base.querySelector(".sha")));
      key("Enter");
      await page.until(() => field("Base Commit 36"), "SHA submitted during debounce");
      field("Base Commit 36").click();
      await page.click("Show 25 more");
      await page.until(() => page.all('[role="option"]').length === 35);
      await page.click("Show all 38");
      key("End");
      const listbox = page.all('[role="listbox"][aria-label="Revisions"]')[0];
      await page.until(() => listbox.scrollTop > 0 && page.all('[role="option"][aria-selected="true"]', "Commit 1").length);
      listbox.scrollTop = 0;
      await page.until(() => document.activeElement.getAttribute("aria-activedescendant")?.endsWith("-pinned"));
      key("ArrowUp");
      await page.until(() => page.all('[role="option"][aria-selected="true"]', "Commit 2").length);
      key("End");
      key("Enter");
      await page.until(() => field("Base Commit 1"), "End followed by Enter selects the last commit");
      commits()[1].click();
      await pick("Feature revision");
      await submit();
      await page.until(() => page.all(".compare .refs", "Feature revision").length && page.all(list, "File changes").length);
      if (page.button("Refresh Working Copy") || page.button("Refresh Comparison") || page.button("Pause Updates")) {
        throw new Error("Update controls in commit comparison");
      }
      await open();
      await page.until(() => page.all(panel + " .recent").length === 5 && page.all(panel + " .recent", "Commit 1")[0]);
      const first = page.all(panel + " .recent")[0];
      if (!page.words(first).includes("Commit 1 Feature revision")) throw new Error(page.words(first));
      const second = page.all(panel + " .recent")[1];
      const label = page.words(second);
      const context = async row => {
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await page.until(() => page.button("Edit Comparison") === document.activeElement);
      };
      await context(second);
      if (page.button("Reverse Comparison").getAttribute("aria-disabled") !== "true") throw new Error("Can reverse Working Copy");
      await page.click("Edit Comparison");
      await page.until(() => page.button("Base origin/main") === document.activeElement && page.button("Working Copy Staged Only"));
      if (page.all(panel + " .recent")[0] !== first) throw new Error("Edit reordered recent comparisons");
      await context(first);
      await page.click("Reverse Comparison");
      await page.until(() => !page.all(panel).length && page.all(list, "File changes").length);
      await open();
      const reversed = await page.until(() => page.all(panel + " .recent", "Feature revision Commit 1")[0]);
      if (page.all(panel + " .recent")[0] !== reversed) throw new Error("Reverse did not open a new pair");
      await context(reversed);
      await page.click("Remove from Recent");
      await page.until(() => page.all(panel + " .recent").length === 4 && !reversed.isConnected);
      if (document.activeElement !== page.all(panel + " .recent")[0]) throw new Error("Lost focus after removal");
      page.all(panel + " .recent", label)[0].click();
      await page.until(() => page.all(diff, "resolved files").length);
      await open();
      await page.until(() => page.words(page.all(panel + " .recent")[0]) === label);
      await page.click("Clear Recent Comparisons");
      await page.until(() => !page.all(panel + " .recent").length && document.activeElement === page.all(panel + " [aria-label='Base origin/main']")[0]);
      await submit();
      break;
    }
    case "empty":
      await page.until(() => page.all(diff, "There are no changes to show.").length);
      break;
    case "files":
      await page.until(() => ["renamed.txt", "large.txt", "binary.dat"].every(name => page.all(list, name).length) &&
        ["Binary file", "8000 changed lines", "from src/f1.txt"].every(label => page.all(diff, label).length) &&
        !page.all(".compare [role=alert]").length);
      break;
    case "missing":
      await page.until(() => page.all(".compare [role=alert]", "out of date").length);
      if (!page.all(diff, "from src/f1.txt").length) throw new Error("Lost the previous snapshot");
      await page.click("Retry");
      await page.until(() => page.all(".compare [role=alert]", "out of date").length);
      await open();
      (await page.until(() => page.all(panel + " .recent", "origin/main")[0])).click();
      await page.until(() => page.all(panel, "no longer available").length);
      if (!page.all(panel + " button", "Compare")[0].disabled) throw new Error("Missing ref can be submitted");
      await page.click("Dismiss comparison");
      break;
  }
}

export default {
  name: "Custom Comparison uses the checkout index, tracked files and recent pairs",
  async run(ctx) {
    const dir = comparisonRepo(ctx.dir + "/custom-comparison");
    const state = () => [git(dir, "ls-files", "-s"), git(dir, "show-ref"), git(dir, "count-objects")];
    const before = state();
    const app = await ctx.start(dir);
    const check = step => app.js(exerciseComparison, step);
    await check("branches");
    git(dir, "update-ref", "refs/heads/main", "feature");
    await check("baseMoved");
    git(dir, "update-ref", "refs/heads/main", "v1");
    await check("baseRestored");
    await check("main");
    await check("pause");
    write(dir, "partial.txt", "paused save\n");
    await check("paused");
    write(dir, "partial.txt", "resumed save\n");
    await check("resume");
    for (const text of ["first save", "second save", "disk 4 live"]) write(dir, "partial.txt", text + "\n");
    await check("live");
    assert.deepEqual(state(), before);
    comparisonConflict(dir, "conflict.txt");
    await check("conflict");
    comparisonConflict(dir, "second.txt");
    await check("two");
    for (const name of ["conflict", "second"]) write(dir, name + ".txt", "resolved files\n");
    git(dir, "add", "conflict.txt", "second.txt");
    await check("resolved");
    await check("commits");
    git(dir, "read-tree", "main");
    await check("empty");
    git(dir, "mv", "src/f1.txt", "renamed.txt");
    write(dir, "binary.dat", "binary\0data");
    write(dir, "large.txt", lines(8000));
    git(dir, "add", "binary.dat", "large.txt");
    await check("files");
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    await check("missing");
    git(dir, "update-ref", "refs/remotes/origin/main", "main");
    await check("files");
  },
};
