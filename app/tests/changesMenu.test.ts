import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { discardPartRequest, shareOf } from "../src/lib/changelists.ts";
import type { FileMenuActions } from "../src/lib/changesMenu.ts";
import type { Request } from "../src/lib/confirm.svelte.ts";
import { splitPath } from "../src/lib/format.ts";
import type { MenuEntry } from "../src/lib/Menu.svelte";
import { stashStagedRequest } from "../src/lib/stashLines.ts";
import type { Changelists, FileChange } from "../src/lib/types.ts";

// Run the real builders while substituting the Svelte and Tauri dependencies.
function load<T>(module: string, exports: string, globals: Record<string, unknown>): T {
  const source = fs.readFileSync(new URL(`../src/lib/${module}.ts`, import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "")
    .replace(/^export /gm, "");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return Function(...Object.keys(globals), `${js}; return { ${exports} };`)(...Object.values(globals));
}

type ChangesRequests = Pick<typeof import("../src/lib/changes.ts"),
  "discardRequest" | "ignoreChoices" | "ignoreRequest" | "stashFilesRequest" | "stashMessageFor">;
const requests = load<ChangesRequests>(
  "changes", "discardRequest, ignoreChoices, ignoreRequest, stashFilesRequest, stashMessageFor", { splitPath },
);
const scoped = load<Pick<typeof import("../src/lib/changesMenu.ts"), "fileMenu" | "fileMenuAnchor" | "filesMenu" | "groupStageEntries" | "folderEntries" | "diffFileMenu" | "copyPathItem">>("changesMenu", "fileMenu, fileMenuAnchor, filesMenu, groupStageEntries, folderEntries, diffFileMenu, copyPathItem", {
  ...requests, splitPath, stashStagedRequest, navigator: { platform: "MacIntel" },
  menuIcons: new Proxy({}, { get: () => "" }),
  workingFileMenuItem: () => ({ kind: "item", label: "Open Working Copy", icon: "", run() {} }),
});

const scope = {} as Parameters<typeof scoped.fileMenu>[0];
const fileMenu = scoped.fileMenu.bind(null, scope);
const filesMenu = scoped.filesMenu.bind(null, scope);

const file = (status: FileChange["status"], path = "src/app.py"): FileChange => ({
  path, status, oldPath: null, additions: 0, deletions: 0, binary: false,
});
const modified = file("modified");
const fresh = file("untracked", "src/new.py");
const second = file("untracked", "src/other.py");
const staged = file("added", "src/staged.py");
const move: MenuEntry = { kind: "sub", label: "Move to Changelist", icon: "", entries: [] };
const actions: FileMenuActions = {
  stage() {}, unstage() {}, discard() {}, act() {}, actOnPicked() {},
  extra: [move],
  stagedCount: () => 3,
  stashCandidates: () => [
    { path: modified.path, untracked: false, staged: true, unstaged: true },
    { path: fresh.path, untracked: true, staged: false, unstaged: true },
    { path: staged.path, untracked: false, staged: true, unstaged: false },
  ],
};
const repo = "/repo";
const labels = (entries: MenuEntry[]) => entries.map((entry) => entry.kind === "sep" ? "---" : entry.label);

function dangerItem(entries: MenuEntry[], label?: string) {
  const dangers = entries.filter((entry) => entry.kind === "item" && entry.danger);
  assert.deepEqual(labels(dangers), label ? [label] : []);
  if (label) {
    const last = entries.at(-1);
    assert.equal(last, dangers[0]);
    assert.ok(last?.kind === "item");
    return last;
  }
}

test("single-file menus preserve order, groups and the final danger action", () => {
  const stage = [move.label, "Stash This File…"];
  const unstage = [move.label, "Stash This File…", "Stash All Staged Changes…"];
  const ignore = "Add to .gitignore";
  const open = "Open Working Copy";
  const reveal = "Reveal in Finder";
  const copy = "Copy Path/Reference";
  const history = ["File History", "Local History"];
  const discard = "Discard Changes…";
  const del = "Delete File…";
  for (const [entry, side, header, operations, tools, versions, danger] of [
    [modified, "unstaged", "app.py · modified", [...stage, ignore], [open, reveal, copy], history, discard],
    [fresh, "untracked", "new.py · untracked", [...stage, ignore], [open, reveal, copy], ["Local History"], del],
    [modified, "staged", "app.py · modified, staged", [...unstage, ignore], [open, reveal, copy], history, undefined],
    [file("conflicted"), "conflicted", "app.py · conflicted", [], [open, reveal, copy], history, undefined],
    [file("deleted"), "unstaged", "app.py · deleted", stage, [open, copy], history, discard],
    [staged, "staged", "staged.py · new file, staged", [...unstage, ignore], [open, reveal, copy], ["Local History"], undefined],
    [{ ...modified, submodule: { moved: true, changed: false } }, "unstaged", "app.py · modified", [...stage, ignore], [reveal, copy], history, discard],
  ] as const) {
    const calls: FileChange[][] = [];
    const { entries } = fileMenu(repo, entry, side, {
      ...actions, extra: side === "conflicted" ? [] : actions.extra, resolve: () => {},
      discard: (files) => calls.push(files),
    });
    const first = side === "conflicted" ? "Resolve Conflicts…" : side === "staged" ? "Unstage File" : "Stage File";
    assert.deepEqual(labels(entries), [header, first, "---", ...tools, "---", ...versions, ...(operations.length ? ["---", ...operations] : []), ...(danger ? ["---", danger] : [])]);
    dangerItem(entries, danger)?.run();
    assert.deepEqual(calls, danger ? [[entry]] : []);
  }
});

test("headings separate picked files, shown files, the full group and an empty filter", () => {
  for (const group of ["unstaged", "untracked", "staged"] as const) {
    const verb = group === "staged" ? "Unstage" : "Stage";
    const seen: FileChange[][] = [];
    const shown = [modified, fresh];
    const picked = [fresh];
    const build = (files: FileChange[], total: number, picked: FileChange[] = [], blocked = false) =>
      scoped.groupStageEntries(group, files, total, picked, blocked, files => seen.push(files));
    assert.deepEqual(labels(build([], 2)), []);
    assert.deepEqual(labels(build(shown, 2)), [`${verb} All`]);
    assert.deepEqual(labels(build(picked, 2)), [`${verb} Shown`]);
    const entries = build(shown, 3, picked);
    assert.deepEqual(labels(entries), [`${verb} 1 File`, `${verb} Shown`]);
    for (const entry of entries) if (entry.kind === "item") entry.run();
    assert.deepEqual(seen, [picked, shown]);
    assert.ok(build(shown, 3, picked, true).every(entry => entry.kind === "item" && entry.off));
  }
});

test("Stage & Next and Resolve use only the applicable callback", () => {
  const calls: string[] = [];
  const handlers = { ...actions, extra: [], stageNext: () => calls.push("next"), resolve: () => calls.push("resolve") };
  for (const side of ["unstaged", "conflicted", "staged"] as const) {
    const { entries } = fileMenu(repo, side === "conflicted" ? file("conflicted") : modified, side, handlers);
    for (const entry of entries) {
      if (entry.kind === "item" && ["Stage & Next File", "Resolve Conflicts…"].includes(entry.label)) entry.run();
    }
    const copy = entries.find(entry => entry.kind === "sub" && entry.label === "Copy Path/Reference");
    assert.ok(copy?.kind === "sub");
    assert.deepEqual(copy.entries?.map(item => item.icon), ["hard-drive", "file", "folder-git-2"]);
  }
  assert.deepEqual(calls, ["next", "resolve"]);
});

test("folders and files without a revision have only scoped navigation and path actions", () => {
  const calls: string[] = [];
  const folder = scoped.folderEntries(scope, "src", true, () => calls.push("toggle"));
  assert.deepEqual(labels(folder), ["Collapse Folder", "Copy Path"]);
  if (folder[0].kind === "item") folder[0].run();
  const event = { type: "contextmenu", clientX: 7, clientY: 9, preventDefault() {} } as MouseEvent;
  const { entries } = scoped.diffFileMenu(scope, event, fresh.path, path => calls.push(path));
  assert.deepEqual(labels(entries), [fresh.path, "Open File Diff", "Copy Path"]);
  if (entries[1].kind === "item") entries[1].run();
  assert.deepEqual(calls, ["toggle", fresh.path]);
});

test("kept and evicted Local History entries keep Restore last and avoid nested history", () => {
  const { localVersionEntries } = load<Pick<typeof import("../src/lib/localHistoryMenu.ts"), "localVersionEntries">>(
    "localHistoryMenu", "localVersionEntries", { menuIcons: {}, copyPathItem: scoped.copyPathItem,
      workingFileMenuItem: () => ({ kind: "item", label: "Open Working Copy" }) },
  );
  for (const kept of [true, false]) {
    const version = { path: fresh.path, kept } as Parameters<typeof localVersionEntries>[1];
    const entries = localVersionEntries(scope, version, { compare() {}, history: false });
    assert.deepEqual(labels(entries), ["Compare with Current File", "Save As…", "Copy Path", "---", "Open Working Copy", "---", "Restore This Version…"]);
    const restore = entries.at(-1);
    assert.ok(restore?.kind === "item");
    assert.equal(restore.off, !kept);
    assert.equal(restore.detail, kept ? undefined : "Local History no longer has this version");
    assert.deepEqual(labels(localVersionEntries(scope, version, { compare: null, history: true })), ["Save As…", "Copy Path", "---", "File History", "Open Working Copy", "---", "Restore This Version…"]);
  }
});

test("multi-file menus group staged, new and mixed selections", () => {
  for (const [files, side, where, danger] of [
    [[fresh, second], "untracked", undefined, "Delete 2 Files…"],
    [[fresh, modified], "unstaged", "in Login fix", "Discard 2 Files…"],
    [[staged, modified], "staged", undefined, undefined],
  ] as const) {
    const calls: string[] = [];
    const { entries } = filesMenu(repo, [...files], side, { ...actions, where, actOnPicked: (how) => calls.push(how ?? "move") });
    assert.deepEqual(labels(entries), [
      `2 selected files${where ? ` ${where}` : ""}`,
      side === "staged" ? "Unstage 2 Files" : "Stage 2 Files",
      move.label, "Stash These Files…", ...(side === "staged" ? ["Stash All Staged Changes…"] : []),
      "---", "Copy Path/Reference", ...(danger ? ["---", danger] : []),
    ]);
    dangerItem(entries, danger)?.run();
    assert.deepEqual(calls, danger ? ["discard"] : []);
  }
});

test("Delete and Discard confirmations describe the selected files and preserve Undo", () => {
  for (const [files, title, button, done, body] of [
    [[fresh], "Delete new.py?", "Delete", "Deleted new.py.", ["Deletes ", { code: fresh.path }, ". Git does not track ", "it", " yet."]],
    [[fresh, second], "Delete 2 files?", "Delete", "Deleted 2 files.", ["Deletes ", "2 files", ". Git does not track ", "them", " yet."]],
    [[modified, fresh], "Discard changes in 2 files?", "Discard", "Discarded changes in 2 files.", ["Discards unstaged changes in ", { code: modified.path }, " and deletes ", { code: fresh.path }, ", which Git does not track yet."]],
  ] satisfies [FileChange[], string, string, string, Request["body"]][]) {
    const discard = requests.discardRequest(files);
    assert.deepEqual([discard.title, discard.button, discard.done, discard.body], [title, button, done, body]);
    assert.equal(discard.danger, true);
    assert.match(discard.note ?? "", /Undo brings it back/);
    assert.deepEqual(discard.action, { kind: "discard", paths: files.map((f) => f.path) });
  }

  const list = "login";
  const lists: Changelists = {
    lists: [{ id: list, name: "Login fix", paths: [modified.path, fresh.path] }],
    active: list,
    split: [{ path: modified.path, parts: [
      { list, runs: ["first"], additions: 1, deletions: 0 },
      { list: null, runs: ["second"], additions: 1, deletions: 0 },
    ] }],
  };
  assert.deepEqual(shareOf(lists, modified.path, list)?.others, [null]);
  const discard = discardPartRequest([modified, fresh], list, lists);
  assert.equal(discard.title, "Discard the changes of Login fix in 2 files?");
  assert.equal(discard.button, "Discard");
  assert.equal(discard.danger, true);
  assert.deepEqual(discard.body, [
    "Discards the unstaged changes of ", { quote: "Login fix" }, " in ", { code: modified.path },
    ". Changes of other lists in the same files stay as they are.", " Deletes ", { code: fresh.path }, ", which Git does not track yet.",
  ]);
  assert.deepEqual(discard.action, { kind: "discardChangelist", list, paths: [modified.path, fresh.path] });
});

test("stash menu actions keep selected-file and all-staged scopes distinct", () => {
  const sent: Request[] = [];
  const a = { ...actions, act: (request: Request) => sent.push(request) };
  const single = fileMenu(repo, modified, "staged", a).entries;
  const several = filesMenu(repo, [modified, fresh], "unstaged", a).entries;
  for (const [entries, label] of [[single, "Stash This File…"], [several, "Stash These Files…"], [single, "Stash All Staged Changes…"]] as const) {
    const item = entries.find((entry) => entry.kind === "item" && entry.label === label);
    assert.ok(item?.kind === "item", label);
    item.run();
  }
  const [one, many, allStaged] = sent;
  assert.deepEqual(one.action, { kind: "stashPush", message: "WIP: app", untracked: false, paths: [modified.path] });
  assert.deepEqual(many.action, { kind: "stashPush", message: "WIP: app", untracked: true, paths: [modified.path, fresh.path] });
  for (const [request, picked] of [[one, [modified.path]], [many, [modified.path, fresh.path]]] as const)
    assert.deepEqual(request.options?.filter((option) => option.on).map((option) => option.label), picked);
  assert.equal(one.options?.[0].sub, "Staged and unstaged changes");
  assert.equal(allStaged.title, "Stash 3 staged files?");
  assert.deepEqual(allStaged.action, { kind: "stashPush", message: null, untracked: false, staged: true });
});

test("tracked Ignore names and confirms what Git will stop tracking", () => {
  const sent: Request[] = [];
  const a = { ...actions, act: (request: Request) => sent.push(request) };
  for (const [entry, side, expected] of [
    [modified, "unstaged", ["Stop Tracking and Ignore “app.py”", "Stop Tracking and Ignore Folder “src/”"]],
    [fresh, "untracked", ["Ignore “new.py”", "Ignore All *.py Files", "Ignore Folder “src/”"]],
  ] as const) {
    const ignore = fileMenu(repo, entry, side, a).entries.find((item) => item.kind === "sub" && item.label === "Add to .gitignore");
    assert.ok(ignore?.kind === "sub");
    assert.deepEqual(ignore.entries.map((item) => item.label), expected);
    assert.deepEqual(ignore.entries.map(item => [item.icon, item.hint]), side === "untracked"
      ? [["file", "/src/new.py"], ["layers", "*.py"], ["folder", "/src/"]]
      : [["file", "/src/app.py"], ["folder", "/src/"]]);
    ignore.entries[0].run();
    ignore.entries.at(-1)?.run();
  }
  assert.deepEqual(sent.map(({ always, action }) => ({ always, action })), [
    { always: true, action: { kind: "ignore", pattern: "/src/app.py", untrack: modified.path } },
    { always: true, action: { kind: "ignore", pattern: "/src/", untrack: "src" } },
    { always: false, action: { kind: "ignore", pattern: "/src/new.py", untrack: undefined } },
    { always: false, action: { kind: "ignore", pattern: "/src/", untrack: undefined } },
  ]);
  const folderConfirmation = sent[1].body.filter((part) => typeof part === "string").join("");
  assert.match(folderConfirmation, /All tracked files in this folder stay on your disk\./);
  assert.match(folderConfirmation, /Git stages their removal from the repository for the next commit\./);
});

test("diff file header bars wire right-click and right-aligned ⋯ menu triggers", () => {
  assert.deepEqual(
    scoped.fileMenuAnchor({ type: "contextmenu", clientX: 120, clientY: 240 } as unknown as MouseEvent),
    { x: 120, y: 240, alignRight: false, fromButton: false },
  );
  assert.deepEqual(
    scoped.fileMenuAnchor({
      type: "click",
      currentTarget: { getBoundingClientRect: () => ({ right: 500, bottom: 80 }) },
    } as unknown as MouseEvent),
    { x: 500, y: 84, alignRight: true, fromButton: true },
  );

  const read = (name: string) => fs.readFileSync(new URL(`../src/lib/${name}`, import.meta.url), "utf8");
  const menu = read("Menu.svelte");
  assert.match(menu, /alignRight = false/);
  assert.match(menu, /const targetX = alignRight \? x - width : x;/);

  const diffView = read("DiffView.svelte");
  assert.match(diffView, /class="bar"[\s\S]*?oncontextmenu=\{onFileMenu \? \(e\) => onFileMenu\(e, diff\) : undefined\}/);
  assert.match(diffView, /\{#if onFileMenu\}[\s\S]*?aria-haspopup="menu"[\s\S]*?aria-expanded=\{menuOpen\}/);

  const changesDiff = read("ChangesDiff.svelte");
  assert.match(changesDiff, /onFileMenu=\{onFileMenu \? \(e, d\) => onFileMenu\(e, d, side\) : undefined\}[\s\S]*?\{menuPath\}/);

  const changesPanel = read("ChangesPanel.svelte");
  assert.match(changesPanel, /onFileMenu=\{\(e, d, s\) => openDiffFileMenu\(e, d, s, key, group\)\}/);
  assert.match(changesPanel, /onFileMenu=\{\(e, d, s\) => openDiffFileMenu\(e, d, s, "main"\)\}/);
  assert.match(changesPanel, /extra: group === "conflicted" \? \[\] : \[moveEntry\(\[file\], group\)\],/);
  assert.match(changesPanel, /where: list \? `in \$\{listName\(lists, list\)\}` : undefined,/);
  assert.match(changesPanel, /const moving: Moving = group === "staged" \? \{ kind: "files", paths \} : \{ kind: "part", paths, from: idOf\(group\) \};/);
  assert.match(changesPanel, /<Menu x=\{menu\.x\} y=\{menu\.y\} alignRight=\{menu\.alignRight\}/);

  const commitPanel = read("CommitPanel.svelte");
  assert.match(commitPanel, /onFileMenu=\{\(e, d\) => openFileMenu\(e, d\.file\)\}/);
  assert.match(commitPanel, /menuPath=\{menu\?\.buttonPath \?\? null\}/);
  assert.match(commitPanel, /<Menu x=\{menu\.x\} y=\{menu\.y\} alignRight=\{menu\.alignRight\}/);
});
