import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as ts from "./transpile.ts";
import type { Request } from "../src/lib/confirm.svelte.ts";
import { shortId, splitPath } from "../src/lib/format.ts";
import type { MenuEntry } from "../src/lib/Menu.svelte";
import { selectablePaths, selectedLabel } from "../src/lib/stashView.ts";
import type { FileChange } from "../src/lib/types.ts";

// Exercise the real menu and confirmation builders without loading Svelte or Tauri.
const source = ["stash", "stashActions"].map(name =>
  readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, ""),
).join("\n");
const menuIcons = { stash: "archive", applyStash: "archive-restore", pop: "arrow-up-from-line", commit: "git-commit-horizontal", undo: "undo-2" };
const globals = {
  shortId, splitPath, selectablePaths, selectedLabel, menuIcons, icons: menuIcons, revealLabel: "Reveal",
  workingFileMenuItem: () => ({ kind: "item", label: "Editor" }), copyMenu: () => ({ kind: "sub", label: "Copy Path/Reference", entries: [] }),
  save: async () => "/tmp/test.patch",
};
const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
const { stashActions, stashFileActions, stashMenu } = Function(...Object.keys(globals),
  `${js}; return { stashActions, stashFileActions, stashMenu };`)(...Object.values(globals)) as
  typeof import("../src/lib/stashActions.ts") & typeof import("../src/lib/stash.ts");

const tracked: FileChange = { path: "a.txt", status: "modified", oldPath: null, additions: 1, deletions: 1, binary: false };
const added: FileChange = { ...tracked, path: "new.txt", status: "added", deletions: 0 };
function menus(busy: boolean, paths: string[]) {
  const requests: Request[] = [];
  const jumps: [string, boolean, number][] = [];
  const patches: unknown[][] = [];
  const copied: string[] = [];
  const actions = {
    scope: { nav: { repo: "/repo" }, confirm: { say() {} }, api: {
      saveStashPatch: (...args: unknown[]) => patches.push(args),
      fileIsBinaryAt: async () => false,
    } },
    ctx: { history: { head: { branch: "preview" }, operation: busy ? { kind: "merge" } : null } },
    row: {
      stash: { index: 1, id: "saved", title: "Work", base: "base", branch: null },
      files: { tracked: [tracked], untracked: [added] }, checked: new Set(paths), query: { text: "new.txt" },
    },
    run: (request: Request) => requests.push(request),
    copy: (text: string) => copied.push(text),
  } as unknown as Parameters<typeof stashActions>[0];
  const compact = stashMenu(actions.scope, actions.ctx, actions.row.stash, actions.run, actions.copy,
    (id, compare, index) => jumps.push([id, compare, index]));
  const fileMenu = (change: FileChange) => stashFileActions(actions, change, { visible: false });
  return { card: stashActions(actions), file: fileMenu(tracked), fileMenu, compact, actions, requests, jumps, patches, copied };
}

function item(entries: MenuEntry[], label: string) {
  const entry = entries.find(e => e.kind === "item" && e.label === label);
  assert.ok(entry?.kind === "item", label);
  return entry;
}

function labels(entries: MenuEntry[]) {
  return entries.slice(1).map(entry => entry.kind === "sep" ? null : entry.label);
}

test("compact stash actions jump by SHA, rename by index and SHA, and export the whole stash", async () => {
  const { compact, jumps, requests, patches, copied } = menus(false, ["new.txt"]);
  assert.deepEqual(labels(compact), [
    "Show in Stashes", "Compare with Working Copy", "Browse Files", "Copy", null,
    "Apply to preview…", "Pop onto preview…", "New Branch from Stash…", null,
    "Rename Stash…", "Export as Patch…", null, "Drop…",
  ]);
  item(compact, "Show in Stashes").run();
  item(compact, "Compare with Working Copy").run();
  assert.deepEqual(jumps, [["saved", false, 1], ["saved", true, 1]]);
  const copy = compact.find(entry => entry.kind === "sub");
  assert.ok(copy?.entries);
  assert.deepEqual(copy.entries.map(entry => entry.icon), ["archive", "message-square-text", "git-commit-horizontal"]);
  copy.entries.forEach(entry => entry.run());
  assert.deepEqual(copied, ["stash@{1}", "Work", "saved"]);
  item(compact, "Rename Stash…").run();
  assert.deepEqual(requests[0].fields?.[0].text?.edit("Next").action, { kind: "stashRename", index: 1, id: "saved", message: "Next" });
  await item(compact, "Export as Patch…").run();
  assert.deepEqual(patches, [["/repo", 1, "saved", null, "/tmp/test.patch"]]);
});

test("stash card groups Apply commands and keeps filtered-out paths in selected export", async () => {
  const { card, patches } = menus(false, ["a.txt", "new.txt"]);
  assert.deepEqual(labels(card), [
    "Apply Stash…", "Apply 2 Selected Files…", "Pop Stash…", null,
    "Compare with Working Copy", "Browse Files", "Show in History", "Copy", null,
    "New Branch from Stash…", "Rename Stash…", "Export as Patch…", "Export 2 Selected Files as Patch…", null,
    "Remove 2 Selected Files from Stash…", "Drop Stash…",
  ]);
  assert.equal(item(card, "Apply Stash…").icon, "archive-restore");
  assert.equal(item(card, "Pop Stash…").icon, "arrow-up-from-line");
  assert.equal(item(card, "Remove 2 Selected Files from Stash…").icon, "list-x");
  await item(card, "Export 2 Selected Files as Patch…").run();
  assert.deepEqual(patches, [["/repo", 1, "saved", ["a.txt", "new.txt"], "/tmp/test.patch"]]);
});

test("file menus offer comparison before replacement and respect the available versions", () => {
  const { file, fileMenu, requests } = menus(false, []);
  assert.deepEqual(labels(file), [
    "Compare with Working Copy", "Apply This File…", "Copy Path/Reference", null,
    "File History", "Blame at Base Commit", "Browse Files in Stash", null,
    "Editor", "Reveal", "Local History", null, "Save File Patch…", "Take Stashed Version…", null, "Remove from Stash…",
  ]);
  assert.equal(item(file, "Blame at Base Commit").icon, "user");
  const take = item(file, "Take Stashed Version…");
  assert.equal(take.icon, "undo-2");
  take.run();
  assert.equal(requests[0].always, true);
  assert.equal(requests[0].danger, true);
  for (const change of [added, { ...added, path: "tracked-new.txt" }]) {
    const names = labels(fileMenu(change));
    assert.ok(!names.includes("Blame at Base Commit") && !names.includes("Take Stashed Version…"));
  }
  const deleted = labels(fileMenu({ ...tracked, status: "deleted" }));
  assert.ok(!deleted.includes("Browse Files in Stash") && !deleted.includes("Take Stashed Version…"));
  assert.deepEqual(labels(fileMenu({ ...tracked, submodule: { moved: true, changed: false } })), ["Copy Path/Reference"]);
});

test("Blame checks the old path at the stash base independently for each menu", async () => {
  const { fileMenu, actions } = menus(false, []);
  const checked: string[][] = [];
  actions.scope.api.fileIsBinaryAt = async (rev, path) => {
    checked.push([rev, path]);
    return path === "old.bin";
  };
  const binary = item(fileMenu({ ...tracked, oldPath: "old.bin", status: "renamed" }), "Blame at Base Commit");
  const text = item(fileMenu({ ...tracked, binary: true }), "Blame at Base Commit");
  assert.ok(binary.hidden && text.hidden);
  await Promise.resolve();
  assert.ok(binary.hidden && !text.hidden);
  assert.deepEqual(checked, [["base", "old.bin"], ["base", "a.txt"]]);
});

test("stash card and file menus block edits during a Git operation but still allow comparison", () => {
  for (const busy of [false, true]) {
    const { card, file, compact } = menus(busy, ["a.txt"]);
    assert.equal(item(compact, "Rename Stash…").off, busy);
    assert.equal(labels(compact).includes("Apply to preview…"), !busy);
    for (const label of ["Apply 1 Selected File…", "Rename Stash…", "Remove 1 Selected File from Stash…"]) {
      assert.equal(item(card, label).off, busy);
    }
    for (const label of ["Apply This File…", "Take Stashed Version…", "Remove from Stash…"]) {
      assert.equal(item(file, label).off, busy);
    }
    for (const entries of [card, file, compact]) assert.ok(!item(entries, "Compare with Working Copy").off);
  }
});

test("removing all tracked and untracked files requires an explicit Drop confirmation", () => {
  const { card, file, requests } = menus(false, ["a.txt", "new.txt"]);
  item(card, "Remove 2 Selected Files from Stash…").run();
  assert.equal(requests[0].always, true);
  assert.equal(requests[0].button, "Drop");
  const action = requests[0].action;
  assert.ok(action?.kind === "stashDrop" && action.dropId);
  assert.deepEqual(action, { kind: "stashDrop", dropId: action.dropId, index: 1, id: "saved" });
  const put = requests[0].undo?.().action;
  assert.ok(put?.kind === "stashStore" && put.dropId === action.dropId);
  assert.deepEqual(requests[0].list?.map(row => row.name), ["a.txt", "new.txt"]);
  item(file, "Remove from Stash…").run();
  assert.deepEqual(requests[1].action, { kind: "stashRemoveFiles", index: 1, id: "saved", paths: ["a.txt"] });
});
