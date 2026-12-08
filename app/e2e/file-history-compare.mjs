import assert from "node:assert/strict";
import { git, lines, read, repo, write } from "./fixtures.mjs";

export async function exerciseFileHistoryCompare(page, ids) {
  const comparison = '[aria-label="Compare Versions"]';
  const row = (id) => page.all(`[data-file-commit="${id}"]`)[0];
  const mark = (id) => row(id)?.querySelector('[aria-label="Selected for Compare"]');
  const key = (key, options = {}) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
    key, bubbles: true, cancelable: true, ...options,
  }));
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
      await page.until(() => row(id), `commits that changed ${path}`);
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
  const focus = (id) => page.until(() => row(id) && row(id) === document.activeElement, "focus back on the history row");
  const close = () => page.click("Close Comparison");
  const select = (id) => menu(id, "Select for Compare");
  const compare = (id) => menu(id, "Compare with Selected");

  await open("src/server.txt", ids.first);
  row(ids.first).focus();
  key("F10", { shiftKey: true });
  await page.click("Select for Compare");
  await focus(ids.first);
  await page.until(() => mark(ids.first), "the compare marker");
  await compare(ids.edit);
  await sides(ids.first, "lib/server.txt", ids.edit, "src/server.txt");
  await text("from the original snapshot");
  await text("from the updated snapshot");
  await close();
  await focus(ids.edit);
  await page.until(() => mark(ids.first), "the first version is still marked");
  await compare(ids.renamed);
  await text("No changes in content.");
  key("Escape");
  await focus(ids.renamed);

  await select(ids.edit);
  await compare(ids.first);
  await sides(ids.edit, "src/server.txt", ids.first, "lib/server.txt");
  await close();
  await compare(ids.deleted);
  await text("Deleted in this commit");
  await close();
  await menu(ids.edit, "Compare with Working Copy");
  await page.until(() => page.all('[aria-label="Compare with Working Copy"]', "working copy is separate").length, "the current file on disk");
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
  let blockedId;
  let stopped = false;
  function intercept(command, payload, id) {
    if (command === "stop_reads" && payload.lanes.includes("history-versions")) stopped = true;
    if (command !== "file_history_compare" || blockedId !== undefined) return;
    const callback = callbacks.get(id);
    if (!callback) return;
    blockedId = id;
    callbacks.set(id, (result) => { release = () => callback(result); });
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
    await compare(ids.edit);
    await page.until(() => release && document.activeElement === page.button("Stop"), "the read is pending and Stop has focus");
    await page.click("Stop");
    await focus(ids.edit);
    await page.until(() => stopped, "Stop canceled the read lane");
    release();
    await page.paint();
    if (page.all(comparison).length) throw new Error("a stopped comparison reopened");

    release = blockedId = undefined;
    stopped = false;
    await compare(ids.edit);
    await page.until(() => release && page.button("Stop"), "the first comparison has a held result");
    await compare(ids.renamed);
    await sides(ids.first, "lib/server.txt", ids.renamed, "src/server.txt");
    release();
    await page.paint();
    await text("No changes in content.");
    await close();

    release = blockedId = undefined;
    stopped = false;
    await compare(ids.edit);
    await page.until(() => release && page.button("Stop"), "the read before switching files is pending");
    await open("binary.dat", ids.binaryEnd);
    await page.until(() => stopped, "changing files canceled the read lane");
    release();
    await page.paint();
    if (page.all(comparison).length || document.querySelector('[aria-label="Selected for Compare"]')) {
      throw new Error("the new file has state from a previous comparison");
    }
  } finally {
    JSON.stringify = stringify;
    window.fetch = rawFetch;
  }

  await open("src/blame.ts", ids.edit);
  (await page.until(() => page.all('[aria-label="File history mode"] [role="radio"]', "Blame")[0], "Blame tab")).click();
  const blameLine = (no) => page.all('[aria-label="Blame"] .no').find((el) => Number(el.textContent) === no)
    ?.nextElementSibling;
  const comment = " * The comment starts on the previous line.";
  await page.until(() => blameLine(2)?.querySelector(".syn-com")?.textContent === comment,
    "Shiki keeps the multiline comment state in Blame");
  row(ids.renamed).click();
  await page.click("Blame Before");
  await page.until(() => page.all('[aria-label="Blame"] .where', "blame.txt").length &&
    blameLine(2)?.textContent === comment && !blameLine(2).querySelector(".syn-com"),
    "Blame Before uses the old path's file type");
  await page.click("Blame Here");
  await page.until(() => blameLine(2)?.querySelector(".syn-com")?.textContent === comment,
    "Blame Here uses the renamed TypeScript path again");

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
