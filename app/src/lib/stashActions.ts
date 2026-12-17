import type { BranchContext } from "./branches";
import type { Request } from "./confirm.svelte";
import { copyMenu, revealLabel } from "./changesMenu";
import { splitPath } from "./format";
import { NEWEST_SAVED } from "./localHistory";
import { menuIcons as icons, type MenuEntry } from "./Menu.svelte";
import { workingFileMenuItem } from "./openFile.svelte";
import type { RepoScope } from "./repoScope";
import { applyRequest, dropRequest, exportStashPatch, stashBranchRequest, stashCopyMenu, stashEditEntries, stashName } from "./stash";
import { selectablePaths, selectedLabel, type StashRow } from "./stashView";
import type { FileChange, StashCheck } from "./types";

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
    icon: single ? icons.drop : "list-x", danger: true, off: !!disabled,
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
    { kind: "item", label: "Apply Stash…", icon: icons.applyStash, off, detail: off ? busy : "Apply changes and keep the stash",
      tooltip: off ? busy : "Apply these changes to your working copy and keep the stash.",
      run: () => run(applyRequest(scope, ctx, stash, false, false, check)) },
    { kind: "item", label: selectedLabel(paths.length, "Apply"), icon: icons.changelist, off: off || !paths.length,
      detail: off ? busy : paths.length ? "Apply only the selected files and keep the stash" : "Select files using the checkboxes in the file list",
      tooltip: off ? busy : paths.length ? "Apply all checked files, including those hidden by filters." : "Check files in this stash to apply them together.",
      run: () => run(applyFiles(actions, paths)) },
    { kind: "item", label: "Pop Stash…", icon: icons.pop, off, detail: off ? busy : "Apply changes and drop the stash on success",
      tooltip: off ? busy : "Keep the stash until changes apply successfully and any conflicts are resolved.",
      run: () => run(applyRequest(scope, ctx, stash, true, false, check)) },
    sep,
    { kind: "item", label: "Compare with Working Copy", icon: icons.compare, tooltip: "Compare the stashed paths with your files on disk.", run: () => compare(null) },
    { kind: "item", label: "Browse Files", icon: icons.folder, tooltip: "Browse the tracked snapshot saved in this stash.",
      run: () => scope.nav.openBrowse(stash.id, name, null, { origin: "stash" }) },
    { kind: "item", label: "Show in History", icon: icons.history, tooltip: "Find this stash in the History graph.", run: () => onHistory(stash.id) },
    stashCopyMenu(stash, copy),
    sep,
    { kind: "item", label: "New Branch from Stash…", icon: icons.newBranch, off,
      detail: off ? busy : "Create a branch at the base commit and apply changes",
      tooltip: off ? busy : "Switch to a new branch at the base commit and drop the stash after applying it successfully.",
      run: () => run(stashBranchRequest(ctx, stash)) },
    ...stashEditEntries(scope, ctx, stash, run),
    { kind: "item", label: selectedLabel(paths.length, "Export"), icon: icons.patch, off: !paths.length,
      detail: paths.length ? undefined : "Select files using the checkboxes in the file list",
      tooltip: paths.length ? "Save one patch for all checked files, including those hidden by filters." : "Check files in this stash to export them.",
      run: () => exportStashPatch(scope, stash, paths) },
    sep,
    removeEntry(actions, paths),
    { kind: "item", label: "Drop Stash…", icon: icons.drop, danger: true, detail: "Remove the stash without applying changes",
      tooltip: "Remove the stash without applying changes.", run: () => run(dropRequest(ctx, stash)) },
  ];
}

export function stashFileActions(actions: Actions, file: FileChange, blame: { visible: boolean }): MenuEntry[] {
  const { row, ctx, scope, run, compare, copy } = actions;
  const { stash } = row;
  const { path, status, submodule } = file;
  const name = stashName(stash);
  const third = row.files?.untracked.some((f) => f.path === path);
  const off = !!ctx.history.operation;
  const entries: MenuEntry[] = [{ kind: "header", label: `${splitPath(path).name} · ${third ? "untracked" : status} in ${name}` }];
  if (!submodule) {
    entries.push({ kind: "item", label: "Compare with Working Copy", icon: icons.compare, run: () => compare(path) });
    entries.push({ kind: "item", label: "Apply This File…", icon: icons.applyStash, off, detail: off ? busy : undefined,
      run: () => run(applyFiles(actions, [path])) });
  }
  const paths = copyMenu(scope, scope.nav.repo, [path]);
  if (paths.kind === "sub" && paths.entries && status !== "deleted") {
    const ref = `${name}${third ? "^3" : ""}:${path}`;
    paths.entries.push({ label: "Stash Reference", icon: icons.stash, hint: ref, run: () => copy(ref) });
  }
  entries.push(paths);
  if (submodule) return entries;
  entries.push(sep);
  if (!third && status !== "added") {
    const basePath = file.oldPath ?? path;
    // The diff flag covers both sides. Inspect the base blob for this menu only.
    void scope.api.fileIsBinaryAt(stash.base, basePath).then(binary => { blame.visible = !binary; }, () => {});
    entries.push(
      { kind: "item", label: "File History", icon: icons.history, run: () => scope.nav.openFile(basePath, stash.base) },
      { kind: "item", label: "Blame at Base Commit", icon: "user", get hidden() { return !blame.visible; }, run: () => {
        scope.nav.fileMode = "blame";
        scope.nav.openFile(basePath, stash.base, { base: stash.base, at: stash.base });
      } },
    );
  }
  if (status !== "deleted") entries.push({
    kind: "item", label: "Browse Files in Stash", icon: icons.folder,
    run: () => scope.nav.openBrowse(third && stash.untracked ? stash.untracked : stash.id, name, path, { origin: "stash" }),
  });
  const editor = workingFileMenuItem(scope, path, true);
  const unavailable = () => editor.kind !== "item" || !!editor.off;
  if (entries.at(-1)?.kind !== "sep") entries.push(sep);
  entries.push(editor, {
    kind: "item", label: revealLabel, icon: icons.reveal, get hidden() { return unavailable(); },
    run: () => scope.api.revealFile(path).catch((err) => scope.confirm.fail(err)),
  }, { kind: "item", label: "Local History", icon: icons.localHistory, run: () => scope.nav.openFile(path, NEWEST_SAVED) });
  entries.push(sep, { kind: "item", label: "Save File Patch…", icon: icons.patch, run: () => exportStashPatch(scope, stash, [path]) });
  if (status === "modified" && !third) entries.push({
    kind: "item", label: "Take Stashed Version…", icon: icons.undo, off, run: () => run({
      title: "Take Stashed Version?", icon: "stash", danger: true, always: true,
      body: ["Replace ", { code: path }, " with the entire file from ", { code: name }, " on ", { code: ctx.history.head.branch ?? "HEAD" }, "."],
      note: "Any unstaged edits to this file will be lost. The stash and index are kept.",
      button: "Replace File", done: `Restored ${path} from ${name}.`,
      action: { kind: "stashTakeVersion", head: ctx.history.head, index: stash.index, id: stash.id, path },
    }),
  });
  entries.push(sep, removeEntry(actions, [path], true));
  return entries;
}
