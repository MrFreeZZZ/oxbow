import { git, repo, write } from "./fixtures.mjs";

async function exerciseCommitSearch(page) {
  const row = await page.until(() => page.all('[aria-label="Commits"] [role="treeitem"]', "Search fixture")[0], "the snapshot");
  const box = row.getBoundingClientRect();
  row.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, clientX: box.left + 12, clientY: box.top + 8,
  }));
  await page.click("Browse Files at This Commit");
  const mode = await page.until(() => page.all('[aria-label="Search mode"]')[0], "the search mode");
  mode.value = "content";
  mode.dispatchEvent(new Event("change", { bubbles: true }));
  const input = await page.until(() => page.all('[aria-label="Search in commit"]')[0], "the text search");
  const list = await page.until(() => page.all('[aria-label^="Matches in"]')[0], "the search results");
  const query = (text) => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const result = (path, line = 1) => list.querySelector(
    `[data-result-path="${path}"][data-result-line="${line}"]`,
  );
  const more = () => list.querySelector('button.more[aria-disabled="false"]');
  const root = list.closest('[data-file-list="content"]');
  const filter = await page.openSmallFileFilter(root);
  if (!input.isConnected || input === filter) throw new Error("Content needs a separate file filter");
  const narrow = (text) => {
    filter.focus();
    filter.value = text;
    filter.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const key = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const view = async mode => {
    root.querySelector('[aria-label="File list view"]').click();
    await page.click("View as " + mode);
  };
  await view("List");
  const tabId = document.querySelector('[data-tab-id][aria-current="true"]')?.dataset.tabId;
  if (!tabId) throw new Error("the repository tab is missing");

  // Hold a real reply at the IPC boundary to make completion order deterministic.
  const callbacks = window.__TAURI_INTERNALS__.callbacks;
  const rawFetch = window.fetch;
  const stringify = JSON.stringify;
  const reads = [];
  let hold;
  let heldId;
  let release;
  let stopped = 0;
  let failNextPage = false;
  function intercept(command, payload, id, error) {
    if (command === "stop_reads" && payload.lanes.includes("browseContent")) stopped++;
    if (command !== "search_text_at") return;
    reads.push(payload);
    if (failNextPage && payload.after) {
      failNextPage = false;
      const reject = callbacks.get(error);
      callbacks.set(id, () => reject("Page failed"));
      return;
    }
    if (heldId !== undefined || !hold?.(payload)) return;
    const callback = callbacks.get(id);
    if (!callback) return;
    heldId = id;
    callbacks.set(id, (reply) => { release = () => callback(reply); });
  }
  window.fetch = (input, init) => {
    const id = init?.headers?.get?.("Tauri-Callback");
    if (id != null && typeof init.body === "string") {
      intercept(String(input).split("/").at(-1), JSON.parse(init.body), Number(id), Number(init.headers.get("Tauri-Error")));
    }
    return rawFetch.call(window, input, init);
  };
  JSON.stringify = (value, ...args) => {
    if (value?.options?.customProtocolIpcBlocked && Number.isInteger(value.callback)) {
      intercept(value.cmd, value.payload, value.callback, value.error);
    }
    return stringify(value, ...args);
  };

  try {
    hold = ({ query }) => query === "old-only";
    query("old-only");
    await page.until(() => release, "the older query reply is held");
    query("target.txt");
    (await page.until(() => result("shortcut"), "the stored link target matches")).click();
    await page.until(() => document.querySelector(".browse-result-line")?.textContent === "target.txt", "the link preview");
    release();
    await page.paint();
    if (result("old.txt") || !result("shortcut")) throw new Error("the older query replaced the link result");

    query("page-token");
    await page.until(() => more() && result("dir/a.txt"), "the first 200 matches");
    list.scrollTop = 3207;
    await page.until(() => result("dir/a.txt", 74), "middle of the first page");
    narrow("absent");
    await page.until(() => !list.querySelector(".result") && more(), "hidden List results");
    key("Escape");
    await page.until(() => Math.abs(list.scrollTop - 3207) <= 1 && result("dir/a.txt", 74), "restore position without a selected match");
    key("ArrowDown");
    await page.until(() => document.activeElement === result("dir/a.txt"), "first match from the file filter");
    key("ArrowDown");
    await page.until(() => document.activeElement === result("dir/a.txt", 2), "second match of the same file");
    key("Enter");
    await page.until(() => document.querySelector(".browse-result-line")?.textContent === "second page-token", "jump to line two");
    if (result("dir/a.txt").ariaCurrent || result("dir/a.txt", 2).ariaCurrent !== "true")
      throw new Error("Selection should identify one line");
    list.scrollTop = list.scrollHeight;
    more().focus();
    more().click();
    await page.until(() => !more() && result("dir/b.txt", 2) === document.activeElement, "focus on the appended match");
    if (list.querySelector('[data-last-history-file]')?.dataset.historyFileIndex !== "200") {
      throw new Error("Show More did not append the final match to the first page");
    }

    key("Enter");
    await page.until(() => document.querySelector(".browse-result-line")?.textContent === "last page-token", "last match");
    await view("Tree");
    const last = () => result("dir/b.txt", 2);
    const visibleLast = () => last()?.ariaCurrent === "true" && last().getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1
      && last().getBoundingClientRect().top >= list.getBoundingClientRect().top - 1;
    await page.until(visibleLast, "selected result in Tree");
    if (list.querySelector(".history-file-rows").offsetHeight !== 24 + 201 * (1 + 44) || last().offsetHeight !== 44)
      throw new Error("Wrong mixed row heights");
    last().focus();
    key("ArrowLeft");
    const folder = () => list.querySelector(".folder-name");
    await page.until(() => document.activeElement === folder(), "parent folder outside the viewport");
    key("ArrowLeft");
    await page.until(() => folder().ariaExpanded === "false", "collapsed matches");
    await view("List");
    await page.until(visibleLast, "selected result in List");
    await view("Tree");
    await page.until(visibleLast, "reopened ancestors of selected match");
    narrow("missing");
    await page.until(() => !list.querySelector(".result") && list.querySelector('[role="status"]') && !more(), "no matching paths at end");
    key("Escape");
    await page.until(visibleLast, "position after clearing the path filter");
    if (document.activeElement !== filter || filter.value || input.value !== "page-token")
      throw new Error("Clearing paths disturbed content search or focus");

    query("");
    await page.until(() => !list.querySelector(".result"), "the previous results clear");
    query("page-token");
    await page.until(more, "the first page of the repeated query");
    const requests = reads.length;
    narrow(" B.TXT ");
    await page.until(() => !list.querySelector(".result, .folder-name") && list.querySelector('[role="status"]') && more(), "no matching paths yet");
    key("ArrowDown");
    await page.until(() => document.activeElement === more(), "Show More from an empty filtered page");
    failNextPage = true;
    more().click();
    await page.until(() => list.querySelector('[role="alert"]')?.textContent.includes("Page failed"), "continuation failure");
    await page.click("Retry");
    await page.until(() => !more() && last() && document.activeElement === last(), "first visible result after retry");
    if (reads.length !== requests + 2 || !reads.at(-1).after || stringify(reads.at(-1).after) !== stringify(reads.at(-2).after)
      || list.querySelector(".history-file-rows").offsetHeight !== 24 + 1 + 44 || result("dir/a.txt"))
      throw new Error("Retry should reuse the cursor and filter only loaded paths");
    narrow("");
    await page.until(visibleLast, "last result after restoring 200 hidden hits");
    query("");
    await page.until(() => !list.querySelector(".result"), "clear before hiding tab");
    query("page-token");
    await page.until(more, "first page before hiding tab");
    release = heldId = undefined;
    hold = ({ after }) => !!after;
    more().click();
    await page.until(() => release, "the continuation reply is held");
    const beforeHide = stopped;
    await page.click("Repository menu");
    await page.click("Oxbow Home");
    await page.until(() => document.querySelector('[data-tab-id="home"][aria-current="true"]'), "the search tab is hidden");
    await page.until(() => stopped > beforeHide, "hiding the tab cancels its search");
    release();
    await page.paint();
    if (list.querySelector(".result")) throw new Error("a late continuation repopulated a hidden tab");

    const beforeReturn = reads.length;
    (await page.until(() => page.all(`[data-tab-id="${tabId}"]`)[0], "the repository tab")).click();
    await page.until(() => more() && result("dir/a.txt"), "the visible tab reloads its first page");
    if (reads.length !== beforeReturn + 1 || reads.at(-1).query !== "page-token" || reads.at(-1).after) {
      throw new Error("returning to the tab did not restart from the first page");
    }
  } finally {
    window.fetch = rawFetch;
    JSON.stringify = stringify;
  }
}

export default {
  name: "commit search appends pages and ignores late replies",
  async run(ctx) {
    const dir = repo(`${ctx.dir}/commit-search`, 1);
    write(dir, "dir/a.txt", "first page-token\nsecond page-token\n" + "page-token\n".repeat(198));
    write(dir, "dir/b.txt", "other text\nlast page-token\n");
    write(dir, "old.txt", "old-only\n");
    write(dir, "target.txt", "the target file\n");
    git(dir, "config", "core.symlinks", "false");
    write(dir, "shortcut", "target.txt");
    const blob = git(dir, "hash-object", "-w", "shortcut");
    git(dir, "add", "dir", "old.txt", "target.txt");
    git(dir, "update-index", "--add", "--cacheinfo", `120000,${blob},shortcut`);
    git(dir, "commit", "-m", "Search fixture");
    const app = await ctx.start(dir);
    await app.js(exerciseCommitSearch);
  },
};
