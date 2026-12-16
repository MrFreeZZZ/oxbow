import assert from "node:assert/strict";
import { git, lines, read, repo, write } from "./fixtures.mjs";

function mixedFiles(root, stash) {
  const dir = repo(`${root}/${stash ? "stash" : "history"}-widths`, 1);
  write(dir, "b-gone.txt", "removed first\nremoved last\n");
  write(dir, "c-edit.txt", "kept\n");
  write(dir, "work.txt", "base\nend");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Width base");
  write(dir, "a-new.txt", lines(129, "draft").replace("draft 1\n", "wide".repeat(150) + "\n"));
  git(dir, "rm", "-q", "b-gone.txt");
  write(dir, "c-edit.txt", "kept\nonly inserted\n");
  // Smart folds these files. Together they push the last file to a second diff page.
  for (let i = 0; i < 10; i++) write(dir, `m-${i}.txt`, lines(410, `section ${i}`));
  git(dir, "add", "-A");
  write(dir, "z-last.txt", "last file\n");
  if (stash) git(dir, "stash", "push", "-u", "-m", "Mixed widths");
  else {
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Mixed widths");
  }
  return dir;
}

async function checkWidths(page, stash) {
  let scope = stash ? '[aria-label="Stash diff"]' : "aside.panel .diff";
  const files = () => page.all(`${scope} section.file[data-path]`);
  const file = (name) => files().find((node) => node.dataset.path === name);
  const commit = () => page.all('.history [role="treeitem"]', "Mixed widths")[0];
  if (stash) await page.click("Stashes");
  else {
    const row = await page.until(commit, "the mixed commit");
    if (row.getAttribute("aria-expanded") !== "true") row.click();
    row.querySelector('[aria-label="Open Changes"]').click();
  }
  await page.until(() => file("a-new.txt") && file("c-edit.txt"), "mixed file headers");
  if (page.button("Show side by side")) await page.click("Show side by side");
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const full = async (name, kind) => {
    const target = await page.until(() => file(name), name);
    target.scrollIntoView({ block: "start" });
    target.querySelector('.file-toggle[aria-expanded="false"]')?.click();
    const code = await page.until(() => target.querySelector(".code"), `expanded ${name}`);
    const row = await page.until(() => code.querySelector(`.line.${kind}`), `one column for ${name}`);
    check(!code.querySelector(".half") && code.clientWidth > 0 && Math.abs(code.clientWidth - row.clientWidth) <= 1, `${name} left a blank column`);
    const numbers = [...row.querySelectorAll(".no")].map(page.words).filter(Boolean);
    check(numbers.join() === "1", `${name} has the wrong first line number: ${numbers}`);
    check(page.button("Show unified"), `${name} changed the Side by Side preference`);
    return code;
  };
  const split = async () => {
    file("c-edit.txt").scrollIntoView({ block: "center" });
    const half = await page.until(() => file("c-edit.txt").querySelector(".half.added"), "modified file in Side by Side");
    check(half.parentElement.querySelector(".half.empty") && half.clientWidth <= half.parentElement.clientWidth / 2 + 1,
      "A single insertion in a modified file should still have two sides");
  };
  const offsets = (root) => {
    const toolbar = root.querySelector(".diff-toolbar");
    const x = (n) => Math.round(n.getBoundingClientRect().left - toolbar.getBoundingClientRect().left);
    return [x(toolbar.querySelector(".chevron")), x(toolbar.querySelector(".label")), x(root.querySelector(".file-toggle svg"))];
  };
  const reference = stash ? null : offsets(document.querySelector("aside.panel"));
  await page.click("Collapse all files");
  await page.until(() => !files().some((node) => node.querySelector(".code")), "folded diff");
  const more = () => page.all(`${scope} button.more:not(.lines)`)[0];
  if (!file("z-last.txt")) (await page.until(more, "next page of files")).click();
  await full("z-last.txt", "added");
  await page.click("Expand all files");
  await full("a-new.txt", "added");
  await full("b-gone.txt", "removed");
  await split();
  await page.click("Show unified");
  await page.until(() => file("c-edit.txt").querySelector(".line.added"), "unified modified file");
  await page.click("Show side by side");
  await split();

  const selector = stash ? ".stash-files" : ".history .inline-files";
  (await page.until(() => page.all(`${selector} button[title="a-new.txt"]`)[0], "single-file entry")).click();
  await page.until(() => files().length === 1 && file("a-new.txt"), "only the selected file");
  await full("a-new.txt", "added");
  if (page.button("No wrap").getAttribute("aria-pressed") !== "true") await page.click("No wrap");
  await page.until(() => file("a-new.txt").querySelector(".code.nowrap .hbar:not([hidden])"), "horizontal scroll for the long line");
  await page.click("No wrap");
  const code = await page.until(() => file("a-new.txt").querySelector(".code:not(.nowrap)"), "wrapped lines");
  const blocks = code.querySelectorAll(".lazy[data-block]");
  blocks[1].scrollIntoView({ block: "start" });
  const start = await page.until(() => blocks[0].querySelectorAll(".selection-text")[63], "last line of block 1");
  const end = await page.until(() => blocks[1].querySelector(".selection-text"), "first line of block 2");
  const range = document.createRange();
  range.setStartBefore(start);
  range.setEndAfter(end);
  const selection = document.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  const copy = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(copy, "clipboardData", { value: new DataTransfer() });
  start.dispatchEvent(copy);
  selection.removeAllRanges();
  check(copy.defaultPrevented && copy.clipboardData.getData("text/plain") === "draft 64\ndraft 65", "incorrect selection across blocks");

  if (stash) {
    const filter = document.querySelector(".stash-files input");
    filter.value = "z-last";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    await page.until(() => file("z-last.txt") && files().length > 1, "filter restores the paged stash diff");
    return;
  }
  const search = document.querySelector('input[aria-label="Search history"]');
  search.value = "code:draft 65";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await page.until(() => file("a-new.txt")?.querySelector(".code .found"), "History highlights matching added lines");
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  const base = await page.until(() => page.all('.history [role="treeitem"]', "Width base")[0], "base commit");
  base.click();
  commit().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  (await page.until(() => page.all('[role="menuitem"]', "Compare with Selected Commit")[0])).click();
  scope = ".compare";
  await full("a-new.txt", "added");
  const forward = file("a-new.txt");
  await page.click("Swap Base and Compare");
  await page.until(() => !forward.isConnected, "reversed comparison");
  await page.until(() => page.all(".compare .section-head").length >= 2 && page.all(".compare .file-toggle").length >= 2, "grouped comparison");
  const comparison = document.querySelector(".compare");
  const [arrow, label, fileArrow] = offsets(comparison);
  check([arrow, label, fileArrow].join() === reference.join(),
    `Compare and History diff insets differ: ${[arrow, label, fileArrow]} vs ${reference}`);
  const toolbarX = comparison.querySelector(".diff-toolbar").getBoundingClientRect().left;
  for (const section of comparison.querySelectorAll(".section-head")) {
    check(Math.round(section.querySelector(".chevron").getBoundingClientRect().left - toolbarX) === arrow &&
      Math.round(section.querySelector(".label").getBoundingClientRect().left - toolbarX) === label, "Section is indented relative to All Changes");
  }
  await full("a-new.txt", "removed");
  const altClick = () => comparison.querySelector(".file-toggle").dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
  altClick();
  await page.until(() => !comparison.querySelector('.file-toggle[aria-expanded="true"]'), "Option-click collapses every section");
  altClick();
  await page.until(() => !comparison.querySelector('.file-toggle[aria-expanded="false"]'), "Option-click expands every section");
  (await page.until(() => page.all('.compare [data-comparison-files] button[title="a-new.txt"]')[0], "standalone Compare file")).click();
  const added = 'section.file[data-path="a-new.txt"]';
  const unchanged = (where, name) => page.until(() => page.all(`${where} ${added} .half.empty`).length, `${name} still shows the empty half`);
  await page.until(() => files().length === 1 && file("a-new.txt"), "single reversed comparison");
  await full("a-new.txt", "removed");
  page.all(`.compare ${added} button[aria-label="File history"]`)[0].click();
  (await page.until(() => page.all('[aria-label="File history mode"] button', "Changes")[0], "File History")).click();
  await unchanged('section[aria-label="Changes"]', "File History");
  await page.click("Operation Log");
  await page.click("Git Reflog");
  if (page.button("Lost only")?.getAttribute("aria-checked") === "true") await page.click("Lost only");
  const log = '[aria-label="Git Reflog"]';
  const move = await page.until(() => page.all(`${log} .toggle`, "Mixed widths")[0], "commit in Git Reflog");
  if (move.getAttribute("aria-expanded") !== "true") move.click();
  (await page.until(() => page.all(`${log} .tabs button`, "Changes")[0], "Reflog changes")).click();
  await unchanged(log, "Reflog");
}

async function checkWorkingCopy(page) {
  const work = await page.until(() => page.all('.history [role="treeitem"]', "Uncommitted changes")[0], "working copy");
  work.querySelector('[aria-label="Open Changes"]').click();
  const root = await page.until(() => document.querySelector("aside .all-diffs"), "all working changes");
  await page.until(() => root.querySelector('[data-path="staged.txt"]'), "staged file");
  if (page.button("Show side by side")) await page.click("Show side by side");
  await page.click("Expand all files");
  for (const [path, kind] of [["staged.txt", "added"], ["c-edit.txt", "removed"], ["untracked.txt", "added"]]) {
    const file = await page.until(() => root.querySelector(`section.file[data-path="${path}"]`), path);
    file.scrollIntoView({ block: "center" });
    const row = await page.until(() => file.querySelector(`.line.${kind}`), `one column for ${path}`);
    if (file.querySelector(".half") || row.clientWidth !== file.querySelector(".code").clientWidth) throw new Error(`Wrong layout for ${path}`);
    if (path === "untracked.txt") continue;
    const pick = row.querySelector(".pick");
    pick.click();
    await page.until(() => pick.classList.contains("on"), `selected line in ${path}`);
    pick.click();
    await page.paint();
  }
}

async function changeIndex(page, stage) {
  const side = stage ? "Unstaged" : "Staged";
  const section = (name) => `.all-diffs .diff-section:has([aria-label="${name} changes"]) section.file[data-path="work.txt"]`;
  const target = await page.until(() => document.querySelector(section(side)), side);
  target.scrollIntoView({ block: "center" });
  const line = await page.until(() => page.all(`${section(side)} .half.added`, "pending")[0], "pending edit");
  line.querySelector(".pick").click();
  const label = stage ? "Stage 1 Line" : "Unstage 1 Line";
  await page.until(() => page.button(label)?.disabled === false, label);
  await page.click(label);
  const other = stage ? "Staged" : "Unstaged";
  await page.until(() => page.all(`${section(other)} .half.added`, "pending").length && !page.all(`${section(side)} .half.added`, "pending").length,
    `the edit moved to ${other}`);
}

export const stashWidthScenarios = [
  {
    name: "history mixed file widths",
    async run(ctx) {
      const dir = mixedFiles(ctx.dir, false);
      write(dir, "staged.txt", "staged new\nsecond\n");
      write(dir, "work.txt", "base\nstaged\nend");
      git(dir, "add", "-A");
      git(dir, "rm", "-q", "c-edit.txt");
      write(dir, "work.txt", "base\nstaged\npending\nend");
      write(dir, "untracked.txt", "untracked\n");
      const app = await ctx.start(dir);
      await app.js(checkWorkingCopy);
      const patches = () => [git(dir, "diff"), git(dir, "diff", "--cached")];
      const before = patches();
      assert.match(before[0], /\+pending/);
      assert.match(before[1], /\+staged\n/);
      await app.js(changeIndex, true);
      assert.equal(git(dir, "diff", "--", "work.txt"), "");
      assert.match(git(dir, "diff", "--cached", "--", "work.txt"), /\+staged\n\+pending\n end\n\\ No newline at end of file/);
      await app.js(changeIndex, false);
      assert.deepEqual(patches(), before);
      assert.equal(read(dir, "work.txt"), "base\nstaged\npending\nend");
      await app.js(checkWidths, false);
    },
  },
  {
    name: "stashes mixed file widths",
    async run(ctx) {
      const dir = mixedFiles(ctx.dir, true);
      const app = await ctx.start(dir);
      await app.js(checkWidths, true);
      assert.equal(git(dir, "status", "--porcelain"), "");
    },
  },
];
