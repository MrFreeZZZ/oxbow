import { save } from "@tauri-apps/plugin-dialog";
import type { BranchContext } from "./branches";
import type { Request } from "./confirm.svelte";
import { copyMenu, revealLabel } from "./changesMenu";
import { shortId, splitPath } from "./format";
import { NEWEST_SAVED } from "./localHistory";
import { menuIcons as icons, type MenuEntry } from "./Menu.svelte";
import { workingFileMenuItem } from "./openFile.svelte";
import type { RepoScope } from "./repoScope";
import { applyRequest, dropRequest, stashBranchRequest, stashName } from "./stash";
import { selectablePaths, selectedLabel, type StashRow } from "./stashView";
import type { FileChange, StashCheck, StashInfo } from "./types";

interface Actions {
  scope: RepoScope;
  ctx: BranchContext;
  row: StashRow;
  run: (request: Request | Promise<Request>) => void;
  copy: (text: string) => void;
  compare: (path: string | null) => void;
  onHistory: (id: string) => void;
  check?: StashCheck;
}

const sep: MenuEntry = { kind: "sep" };
const busy = "Finish or abort the operation in progress first.";

async function exportPatch({ scope, row: { stash } }: Actions, paths: string[] | null) {
  if (paths?.length === 0) return;
  const repository = scope.nav.repo;
  const single = paths?.length === 1;
  const name = !paths ? "stash" : single ? splitPath(paths[0]).name : `${paths.length}-files`;
  try {
    const to = await save({
      title: !paths ? "Export as Patch" : single ? "Save File Patch" : "Export Selected Files as Patch",
      defaultPath: `${shortId(stash.id)}-${name}.patch`,
      filters: [{ name: "Patch", extensions: ["patch"] }],
    });
    if (!to) return;
    await scope.api.saveStashPatch(repository, stash.index, stash.id, paths, to);
    const subject = paths && !single ? `${paths.length} selected files` : name;
    scope.confirm.say(`Saved a patch for ${subject}.`, "done");
  } catch (error) {
    scope.confirm.fail(error);
  }
}

function rename(stash: StashInfo, value = stash.title): Request {
  const message = value.trim().replace(/[\t ]+/g, " ");
  return {
    title: "Rename Stash",
    icon: "stash",
    body: ["Change the message of ", { code: stashName(stash) }, " and keep its position and contents."],
    fields: [{ label: "Message", text: { value, focus: true, edit: (text) => rename(stash, text) } }],
    invalid: !message ? "Enter a message." : message === stash.title ? "Enter a different message." : null,
    note: "If Git stops midway, extra copies may remain. Reload Stashes before trying again.",
    button: "Rename",
    done: `Renamed the stash to “${message}”.`,
    always: true,
    action: { kind: "stashRename", id: stash.id, index: stash.index, message },
  };
}

async function applyFiles({ scope, row: { stash }, ctx, check }: Actions, paths: string[]): Promise<Request> {
  const known = check ?? await scope.api.stashCheck(stash.index, stash.id).catch(() => null);
  const branch = ctx.history.head.branch ?? "HEAD";
  const count = `${paths.length} File${paths.length === 1 ? "" : "s"}`;
  const blocked = new Set([...(known?.inTheWay ?? []), ...(known?.conflicts ?? [])]);
  return {
    title: `Apply ${count} from ${stashName(stash)}?`,
    icon: "stash",
    body: ["Apply these changes to your working copy on ", { code: branch }, "."],
    list: paths.map((name) => ({ name, meta: blocked.has(name) ? "May conflict" : "" })),
    note: "The complete stash and staged changes stay intact. All selected changes must apply cleanly.",
    warning: paths.some((path) => blocked.has(path)) ? {
      title: "Some changes may conflict",
      body: ["Commit or stash any overlapping work first."],
    } : undefined,
    button: `Apply ${count}`,
    done: `Applied ${count.toLowerCase()} to ${branch}. The stash is kept.`,
    always: true,
    action: { kind: "stashApplyFiles", head: ctx.history.head, id: stash.id, index: stash.index, paths },
  };
}

function removeEntry({ row: { stash, files }, ctx, run }: Actions, paths: string[], single = false): MenuEntry {
  const count = `${paths.length} File${paths.length === 1 ? "" : "s"}`;
  const all = files && paths.length > 0 && paths.length === files.tracked.length + files.untracked.length;
  const disabled = ctx.history.operation ? busy : !paths.length ? "Select files using the checkboxes in the file list"
    : !files ? "Wait for the stash files to load." : null;
  const name = stashName(stash);
  return {
    kind: "item", label: single ? "Remove from Stash…" : selectedLabel(paths.length, "Remove"),
    icon: icons.drop, danger: true, off: !!disabled,
    detail: disabled ?? (all ? "All files selected. Review before dropping the stash."
      : single ? undefined : "Keep your working copy and staged changes intact"),
    tooltip: disabled ?? (all ? "Review dropping the entire stash." : single ? "Remove only this file’s changes from the stash."
      : "Remove all checked files from this stash, including those hidden by filters."),
    run: () => {
      if (disabled) return;
      const list = paths.map((name) => ({ name, meta: "" }));
      if (all) {
        run({
          ...dropRequest(ctx, stash), always: true, list,
          body: ["This would remove every file from ", { quote: stash.title },
            ". Drop the entire stash instead? Your working copy and staged changes stay intact."],
        });
        return;
      }
      run({
        title: `Remove ${count} from ${name}?`, icon: "drop", danger: true, always: true, list,
        body: ["Remove these changes from ", { quote: stash.title }, ". Your working copy and staged changes stay intact."],
        note: "The stash keeps its name and position, with a new commit ID. You can undo this in Operation Log.",
        button: `Remove ${count}`, done: `Removed ${count.toLowerCase()} from “${stash.title}”.`,
        action: { kind: "stashRemoveFiles", id: stash.id, index: stash.index, paths },
      });
    },
  };
}

export function stashActions(actions: Actions): MenuEntry[] {
  const { row: { stash, checked }, ctx, scope, run, copy, compare, onHistory, check } = actions;
  const off = !!ctx.history.operation;
  const name = stashName(stash);
  const files = actions.row.files;
  const paths = files && checked.size ? selectablePaths([...files.tracked, ...files.untracked]).filter(path => checked.has(path)) : [];
  return [
    { kind: "header", label: `${name} · ${stash.title}` },
    { kind: "item", label: "Apply Stash…", icon: icons.stash, off, detail: off ? busy : "Apply changes and keep the stash",
      tooltip: off ? busy : "Apply these changes to your working copy and keep the stash.",
      run: () => run(applyRequest(scope, ctx, stash, false, false, check)) },
    { kind: "item", label: "Pop Stash…", icon: icons.pop, off, detail: off ? busy : "Apply changes and drop the stash on success",
      tooltip: off ? busy : "Keep the stash until changes apply successfully and any conflicts are resolved.",
      run: () => run(applyRequest(scope, ctx, stash, true, false, check)) },
    { kind: "item", label: selectedLabel(paths.length, "Apply"), icon: icons.changelist, off: off || !paths.length,
      detail: off ? busy : paths.length ? "Apply only the selected files and keep the stash" : "Select files using the checkboxes in the file list",
      tooltip: off ? busy : paths.length ? "Apply all checked files, including those hidden by filters." : "Check files in this stash to apply them together.",
      run: () => run(applyFiles(actions, paths)) },
    { kind: "item", label: "New Branch from Stash…", icon: icons.newBranch, off,
      detail: off ? busy : "Create a branch at the base commit and apply changes",
      tooltip: off ? busy : "Switch to a new branch at the base commit and drop the stash after applying it successfully.",
      run: () => run(stashBranchRequest(ctx, stash)) },
    sep,
    { kind: "item", label: "Browse Files", icon: icons.folder, tooltip: "Browse the tracked snapshot saved in this stash.",
      run: () => scope.nav.openBrowse(stash.id, name, null, { origin: "stash" }) },
    { kind: "item", label: "Compare with Working Copy", icon: icons.compare, tooltip: "Compare the stashed paths with your files on disk.", run: () => compare(null) },
    { kind: "item", label: "Show in History", icon: icons.history, tooltip: "Find this stash in the History graph.", run: () => onHistory(stash.id) },
    sep,
    { kind: "item", label: "Rename Stash…", icon: icons.edit, off, tooltip: off ? busy : "Change the stash message.", run: () => run(rename(stash)) },
    { kind: "item", label: "Export as Patch…", icon: icons.patch, tooltip: "Save a patch for the entire stash, including untracked files.", run: () => exportPatch(actions, null) },
    { kind: "item", label: selectedLabel(paths.length, "Export"), icon: icons.patch, off: !paths.length,
      detail: paths.length ? undefined : "Select files using the checkboxes in the file list",
      tooltip: paths.length ? "Save one patch for all checked files, including those hidden by filters." : "Check files in this stash to export them.",
      run: () => exportPatch(actions, paths) },
    { kind: "sub", label: "Copy", icon: icons.copy, entries: [
      { label: "Stash Reference", hint: name, run: () => copy(name) },
      { label: "Message", run: () => copy(stash.title) },
      { label: "Commit SHA", hint: shortId(stash.id), run: () => copy(stash.id) },
    ] },
    sep,
    removeEntry(actions, paths),
    { kind: "item", label: "Drop Stash…", icon: icons.drop, danger: true, detail: "Remove the stash without applying changes",
      tooltip: "Remove the stash without applying changes.", run: () => run(dropRequest(ctx, stash)) },
  ];
}

export function stashFileActions(actions: Actions, file: FileChange): MenuEntry[] {
  const { row, ctx, scope, run, compare, copy } = actions;
  const { stash } = row;
  const { path, status, submodule } = file;
  const name = stashName(stash);
  const third = row.files?.untracked.some((f) => f.path === path);
  const basePath = file.oldPath ?? path;
  const off = !!ctx.history.operation;
  const entries: MenuEntry[] = [{ kind: "header", label: `${splitPath(path).name} · ${third ? "untracked" : status} in ${name}` }];
  if (!submodule) {
    entries.push({ kind: "item", label: "Apply This File…", icon: icons.stash, off, detail: off ? busy : undefined,
      run: () => run(applyFiles(actions, [path])) });
    if (status === "modified" && !third) entries.push({
      kind: "item", label: "Take Stashed Version…", icon: icons.checkout, off, run: () => run({
        title: "Take Stashed Version?", icon: "stash", danger: true, always: true,
        body: ["Replace ", { code: path }, " with the entire file from ", { code: name }, " on ", { code: ctx.history.head.branch ?? "HEAD" }, "."],
        note: "Any unstaged edits to this file will be lost. The stash and index are kept.",
        button: "Replace File", done: `Restored ${path} from ${name}.`,
        action: { kind: "stashTakeVersion", head: ctx.history.head, index: stash.index, id: stash.id, path },
      }),
    });
    entries.push(
      { kind: "item", label: "Compare with Working Copy", icon: icons.compare, run: () => compare(path) },
      { kind: "item", label: "Save File Patch…", icon: icons.patch, run: () => exportPatch(actions, [path]) }, sep,
    );
  }
  if (!third && status !== "added" && !submodule) entries.push(
    { kind: "item", label: "File History", icon: icons.history, run: () => scope.nav.openFile(basePath, stash.base) },
    { kind: "item", label: "Blame at Base Commit", icon: icons.history, run: () => {
      scope.nav.fileMode = "blame";
      scope.nav.openFile(basePath, stash.base, { base: stash.base, at: stash.base });
    } },
  );
  if (status !== "deleted" && !submodule) entries.push({
    kind: "item", label: "Browse Files in Stash", icon: icons.folder,
    run: () => scope.nav.openBrowse(third && stash.untracked ? stash.untracked : stash.id, name, path, { origin: "stash" }),
  });
  if (!submodule) {
    const editor = workingFileMenuItem(scope, path, true);
    const unavailable = () => editor.kind !== "item" || !!editor.off;
    if (entries.at(-1)?.kind !== "sep") entries.push(sep);
    entries.push(editor, {
      kind: "item", label: revealLabel, icon: icons.reveal, get hidden() { return unavailable(); },
      run: () => scope.api.revealFile(path).catch((err) => scope.confirm.fail(err)),
    }, { kind: "item", label: "Local History", icon: icons.localHistory, run: () => scope.nav.openFile(path, NEWEST_SAVED) });
  }
  const paths = copyMenu(scope, scope.nav.repo, [path]);
  if (paths.kind === "sub" && paths.entries && status !== "deleted") {
    const ref = `${name}${third ? "^3" : ""}:${path}`;
    paths.entries.push({ label: "Stash Reference", hint: ref, run: () => copy(ref) });
  }
  entries.push(paths);
  if (!submodule) entries.push(sep, removeEntry(actions, [path], true));
  return entries;
}
