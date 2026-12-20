import assert from "node:assert/strict";
import { git, lines, read, repo, write } from "./fixtures.mjs";

export async function exerciseFileHistoryCompare(page, ids) {
  const comparison = '[aria-label="Compare Versions"]';
  const row = (id) => page.all(`[data-file-commit="${id}"]`)[0];
  const mark = (id) => row(id)?.querySelector('[aria-label="Selected for Compare"]');
  const key = (key, options = {}) => {
    const active = document.activeElement;
    if (!active) throw new Error(`No focused element for ${key}`);
    active.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  };
  async function open(path, id) {
    const mac = navigator.platform.startsWith("Mac");
    key("p", { code: "KeyP", metaKey: mac, ctrlKey: !mac });
    const picker = '[aria-label="Open file history"]';
    const input = await page.until(() => document.querySelector(`${picker} input`), "Quick Open");
    input.value = path.split("/").at(-1);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await page.paint();
    (await page.until(() => page.all(`${picker} [role="option"]`, path.split("/").at(-1))[0], path)).click();
    try {
      // Quick Open hands focus to Find on the next frame, sometimes after the rows arrive.
      await page.until(() => row(id) && document.activeElement?.matches('input[aria-label="Find in file"]'),
        `Quick Open: ${path} history and Find focus`);
    } catch (error) {
      throw new Error(`${error.message}\n${page.words(document.body).slice(0, 900)}`);
    }
  }
  async function menu(id, label) {
    const button = await page.until(() => row(id), `commit ${id.slice(0, 7)}`);
    button.scrollIntoView({ block: "nearest" });
    const box = button.getBoundingClientRect();
    button.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: box.left + 12, clientY: box.top + 8,
    }));
    await page.click(label);
  }
  async function sides(left, leftPath, right, rightPath) {
    await page.until(() => {
      const [a, b] = page.all(`${comparison} .version-side`).map(page.words);
      return a === `Left · ${left.slice(0, 7)} ${leftPath}` && b === `Right · ${right.slice(0, 7)} ${rightPath}`;
    }, "the exact sides in selection order");
  }
  const text = (words) => page.until(() => page.all(comparison, words).length, words);
  const focus = async (id, step) => {
    try {
      await page.until(() => row(id) === document.activeElement && !page.all(comparison).length,
        `${step}: focus back on ${id}`);
    } catch (error) {
      const active = document.activeElement;
      throw new Error(`${error.message}\n${JSON.stringify({
        tag: active?.tagName ?? null, label: active?.getAttribute("aria-label"), commit: active?.dataset?.fileCommit,
        rows: page.all(`[data-file-commit="${id}"]`).length, menu: page.all("[role=menu]").length,
        comparison: page.all(comparison).length,
      })}`);
    }
  };
  const close = () => page.click("Close Comparison");
  const select = (id) => menu(id, "Select for Compare");
  const compare = (id) => menu(id, "Compare with Selected");

  await open("src/server.txt", ids.first);
  row(ids.first).focus();
  key("F10", { shiftKey: true });
  await page.click("Select for Compare");
  await focus(ids.first, "Select for Compare");
  await page.until(() => mark(ids.first), "the compare marker");
  await compare(ids.edit);
  await sides(ids.first, "lib/server.txt", ids.edit, "src/server.txt");
  await text("from the original snapshot");
  await text("from the updated snapshot");
  await close();
  await focus(ids.edit, "Close Comparison");
  await page.until(() => mark(ids.first), "the first version is still marked");
  await compare(ids.renamed);
  await text("No changes in content.");
  key("Escape");
  await focus(ids.renamed, "Escape");

  await select(ids.edit);
  await compare(ids.first);
  await sides(ids.edit, "src/server.txt", ids.first, "lib/server.txt");
  await close();
  await compare(ids.deleted);
  await text("Deleted in this commit");
  await close();
  await menu(ids.edit, "Compare with Working Copy");
  await page.until(() => page.all('[aria-label="Compare with Working Copy"]', "working copy is separate").length, "the current file on disk");
  const working = document.querySelector('[aria-label="Compare with Working Copy"] [data-file-list="working"]');
  const current = working?.querySelector('button[data-tooltip="src/server.txt"]');
  if (!current || current.offsetHeight !== 24 || working.querySelector("input")) throw Error("Expected one compact file");
  current.click();
  working.querySelector('[aria-label="Show file filter"]').click();
  const field = await page.until(() => working.querySelector("input") === document.activeElement && document.activeElement, "file filter focus");
  field.value = "missing";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await page.until(() => !working.querySelector(".diff-list-file") && page.words(working).includes("No files match"), "empty filter");
  if (working.querySelector("[aria-current=true]")) throw Error("Filtering switched to All Changes");
  key("Escape");
  await page.until(() => working.querySelector('button[data-tooltip="src/server.txt"][aria-current=true]'), "selected file on clear");
  key("Escape");
  await page.until(() => !working.querySelector("input"), "small filter closes");
  key("Escape");

  await open("bulk.txt", ids.bulkStart);
  await select(ids.bulkStart);
  await compare(ids.bulkEnd);
  await text("Large diff hidden");
  await page.click("Show Diff Anyway");
  const more = await page.until(() => page.all(`${comparison} button.more.lines`)[0], "the diff still renders one portion at a time");
  more.click();
  await page.until(() => !page.all(`${comparison} button.more.lines`).length, "the remaining lines are loaded");
  await close();

  await open("binary.dat", ids.binaryStart);
  await select(ids.binaryStart);
  await compare(ids.binaryEnd);
  await text("Binary file");
  await page.until(() => page.button("Open Old Version") && page.button("Open New Version"), "both snapshot blobs remain available");
  await close();

  await open("src/server.txt", ids.first);
  await select(ids.first);
  // Hold a real Git result at the IPC boundary while the UI switches to another file.
  const callbacks = window.__TAURI_INTERNALS__.callbacks;
  const rawFetch = window.fetch;
  const stringify = JSON.stringify;
  let release;
  let restore;
  let stopped = false;
  function resume() {
    // Restore a request still in flight, or deliver the held reply exactly once.
    restore?.();
    const deliver = release;
    release = restore = undefined;
    deliver?.();
  }
  function intercept(command, payload, id) {
    if (command === "stop_reads" && payload.lanes.includes("history-versions")) stopped = true;
    if (command !== "file_history_compare" || restore) return;
    const callback = callbacks.get(id);
    if (!callback) return;
    const hold = (result) => { release = () => callback(result); };
    callbacks.set(id, hold);
    restore = () => {
      if (callbacks.get(id) === hold) callbacks.set(id, callback);
    };
  }
  window.fetch = (input, init) => {
    const id = init?.headers?.get?.("Tauri-Callback");
    if (id != null && typeof init.body === "string") {
      const command = String(input).split("/").at(-1);
      if (command === "stop_reads") intercept(command, JSON.parse(init.body), Number(id));
      if (command === "file_history_compare") intercept(command, null, Number(id));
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
    await compare(ids.edit);
    await page.until(() => release && document.activeElement === page.button("Stop"), "the read is pending and Stop has focus");
    await page.click("Stop");
    await focus(ids.edit, "Stop");
    await page.until(() => stopped, "Stop canceled the read lane");
    resume();
    await page.paint();
    if (page.all(comparison).length || document.activeElement !== row(ids.edit))
      throw new Error("Stop: late result reopened the comparison or moved focus");

    stopped = false;
    await compare(ids.edit);
    await page.until(() => release && page.button("Stop"), "the first comparison has a held result");
    await compare(ids.renamed);
    await sides(ids.first, "lib/server.txt", ids.renamed, "src/server.txt");
    resume();
    await page.paint();
    await text("No changes in content.");
    await close();

    stopped = false;
    await compare(ids.edit);
    await page.until(() => release && page.button("Stop"), "the read before switching files is pending");
    await open("binary.dat", ids.binaryEnd);
    await page.until(() => stopped, "changing files canceled the read lane");
    const find = document.activeElement;
    resume();
    await page.paint();
    if (document.activeElement !== find || page.all(comparison).length || document.querySelector('[aria-label="Selected for Compare"]')) {
      throw new Error("the new file has state from a previous comparison");
    }
  } finally {
    JSON.stringify = stringify;
    window.fetch = rawFetch;
    resume();
  }

  await open("src/blame.ts", ids.edit);
  (await page.until(() => page.all('[aria-label="File history mode"] [role="radio"]', "Blame")[0], "Blame tab")).click();
  const comment = " * The comment starts on the previous line.";
  const blame = (name) => page.all('section[aria-label="Blame"]').find(section =>
    section.querySelector(".where b")?.textContent === name);
  // Imported themes give tokens palette classes. Wait for the tokens before reading their colors.
  const highlightedComment = async (step) => {
    const [start, middle, end, keyword] = await page.until(() => {
      const section = blame("blame.ts");
      if (!section) return false;
      const lines = section.querySelectorAll("[data-blame-line] .text");
      if (lines.length !== 4) return false;
      const start = lines[0].querySelector(".syntax-token");
      const middle = lines[1].querySelector(".syntax-token");
      const end = [...lines[2].querySelectorAll(".syntax-token")].find(token => token.textContent.trim() === "*/");
      const keyword = lines[3].querySelector(".syntax-token");
      return start?.textContent === "/*" && middle?.textContent === comment && end &&
        keyword?.textContent === "export" && [start, middle, end, keyword];
    }, step);
    const color = getComputedStyle(middle).color;
    if (getComputedStyle(start).color !== color || getComputedStyle(end).color !== color ||
        getComputedStyle(keyword).color === color) throw new Error(`${step}: inconsistent comment or keyword color`);
  };
  await highlightedComment("Shiki keeps the multiline comment state in Blame");
  row(ids.renamed).click();
  await page.click("Blame Before");
  await page.until(() => {
    const line = blame("blame.txt")?.querySelector('[data-blame-line="2"] .text');
    return line?.textContent === comment && !line.querySelector(".syntax-token");
  }, "Blame Before uses the old path's file type");
  await page.click("Blame Here");
  await highlightedComment("Blame Here uses the renamed TypeScript path again");

  await open("binary.dat", ids.binaryEnd);
  await select(ids.binaryEnd);
  await page.until(() => mark(ids.binaryEnd), "the commit about to be amended is marked");
}

export default {
  name: "file history compares two selected Git versions",
  async run(ctx) {
    const dir = repo(`${ctx.dir}/file-history-compare`, 1);
    const commit = (subject) => {
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", subject);
      return git(dir, "rev-parse", "HEAD");
    };
    write(dir, "lib/server.txt", "from the original snapshot\n");
    write(dir, "lib/blame.txt", "/*\n * The comment starts on the previous line.\n */\nexport const branch = 'main';\n");
    const first = commit("Add server");
    git(dir, "mv", "lib/server.txt", "src/server.txt");
    git(dir, "mv", "lib/blame.txt", "src/blame.ts");
    const renamed = commit("Rename server");
    write(dir, "src/server.txt", "from the updated snapshot\n");
    write(dir, "src/blame.ts", "/*\n * The comment starts on the previous line.\n */\nexport const branch = 'preview';\n");
    const edit = commit("Update server");
    git(dir, "rm", "src/server.txt");
    const deleted = commit("Remove server");
    write(dir, "src/server.txt", "start the server again\n");
    commit("Restore server");
    write(dir, "bulk.txt", "first\n");
    const bulkStart = commit("Add bulk input");
    write(dir, "bulk.txt", lines(6000, "bulk"));
    const bulkEnd = commit("Replace bulk input");
    write(dir, "binary.dat", "binary\0before");
    const binaryStart = commit("Add binary");
    write(dir, "binary.dat", "binary\0after");
    const binaryEnd = commit("Replace binary");
    git(dir, "branch", "keep-binary-version");
    write(dir, "src/server.txt", "working copy is separate\n");
    const status = git(dir, "status", "--porcelain");
    const app = await ctx.start(dir);
    await app.js(exerciseFileHistoryCompare, { first, renamed, edit, deleted, bulkStart, bulkEnd, binaryStart, binaryEnd });
    assert.equal(git(dir, "status", "--porcelain"), status);
    assert.equal(git(dir, "rev-parse", "HEAD"), binaryEnd);
    assert.equal(read(dir, "src/server.txt"), "working copy is separate\n");
    git(dir, "commit", "--amend", "-qm", "Rewrite the binary change");
    const rewritten = git(dir, "rev-parse", "HEAD");
    await app.js(async (page, { binaryEnd, rewritten }) => {
      await page.until(() => document.querySelector(`[data-file-commit="${rewritten}"]`) &&
        document.querySelector(`[data-file-commit="${binaryEnd}"] [aria-label="Selected for Compare"]`),
      "the selection is kept on the other branch");
    }, { binaryEnd, rewritten });

    git(dir, "branch", "-D", "keep-binary-version");
    await app.js(async (page, { binaryEnd, rewritten }) => {
      const row = await page.until(() => !document.querySelector(`[data-file-commit="${binaryEnd}"]`) &&
        document.querySelector(`[data-file-commit="${rewritten}"]`), "the file history without the old commit");
      if (document.querySelector('[aria-label="Selected for Compare"]')) {
        throw new Error("the compare marker was moved to a different commit");
      }
      const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, clientX: box.left + 12, clientY: box.top + 8,
      }));
      await page.until(() => page.all('[role="menuitem"][aria-disabled="true"]', "Compare with Selected")[0],
        "Compare with Selected is disabled");
    }, { binaryEnd, rewritten });
  },
};
