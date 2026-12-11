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
  function intercept(command, payload, id) {
    if (command === "stop_reads" && payload.lanes.includes("browseContent")) stopped++;
    if (command !== "search_text_at") return;
    reads.push(payload);
    if (heldId !== undefined || !hold?.(payload)) return;
    const callback = callbacks.get(id);
    if (!callback) return;
    heldId = id;
    callbacks.set(id, (reply) => { release = () => callback(reply); });
  }
  window.fetch = (input, init) => {
    const id = init?.headers?.get?.("Tauri-Callback");
    if (id != null && typeof init.body === "string") {
      intercept(String(input).split("/").at(-1), JSON.parse(init.body), Number(id));
    }
    return rawFetch.call(window, input, init);
  };
  JSON.stringify = (value, ...args) => {
    if (value?.options?.customProtocolIpcBlocked && Number.isInteger(value.callback)) {
      intercept(value.cmd, value.payload, value.callback);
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
    list.scrollTop = list.scrollHeight;
    more().focus();
    more().click();
    await page.until(() => !more() && result("dir/b.txt", 2) === document.activeElement, "focus on the appended match");
    if (list.querySelector('[data-last-history-file]')?.dataset.historyFileIndex !== "200") {
      throw new Error("Show More did not append the final match to the first page");
    }

    query("");
    await page.until(() => !list.querySelector(".result"), "the previous results clear");
    query("page-token");
    await page.until(more, "the first page of the repeated query");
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
    write(dir, "dir/a.txt", "page-token\n".repeat(200));
    write(dir, "dir/b.txt", "other text\npage-token\n");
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
