import type { RepoScope } from "./repoScope";
// The right-click menu of a file in the Changes panel's lists, or of several picked files, and of
// a file of a commit.

import { save } from "@tauri-apps/plugin-dialog";
import { ignoreChoices, ignoreRequest, stashFilesRequest, stashMessageFor, type StashCandidate } from "./changes";
import { stashStagedRequest } from "./stashLines";
import { commitFileActions, commitFileRequest, type CommitFile } from "./commitFiles";
import { type Request } from "./confirm.svelte";
import { shortId, splitPath } from "./format";
import { menuIcons, type MenuEntry, type SubEntry } from "./Menu.svelte";
import { workingFileMenuItem } from "./openFile.svelte";
import { NEWEST_SAVED } from "./localHistory";
import type { FileChange, Side } from "./types";

/** What the menu's items do, in the panel. */
export interface FileMenuActions {
  stage: (files: FileChange[]) => unknown;
  stageNext?: () => unknown;
  resolve?: () => void;
  unstage: (files: FileChange[]) => unknown;
  discard: (files: FileChange[]) => unknown;
  act: (request: Request) => unknown;
  /** Stage or unstage the picked files of the list, or discard them. */
  actOnPicked: (how?: "move" | "discard") => unknown;
  /** Every file with changes once, for a stash of a few of them. */
  stashCandidates: () => StashCandidate[];
  /** How many files are staged, for Stash Staged. */
  stagedCount: () => number;
  /** E.g. Move to Changelist. */
  extra?: MenuEntry[];
  /** A folder uses the same selection operations even when only one file matches. */
  folder?: { path: string; open: boolean; toggle: () => void };
  /** Which changelist the files are in, after the heading: "in Login fix". */
  where?: string;
}

/** Stash All Staged Changes…, in the menus of staged files. */
export const stashStagedItem = (a: Pick<FileMenuActions, "act" | "stagedCount">, off = false): MenuEntry => ({ off, kind: "item", label: "Stash All Staged Changes…", icon: menuIcons.stash, run: () => a.act(stashStagedRequest(a.stagedCount(), "")) });

export interface FileMenu {
  entries: MenuEntry[];
  label: string;
}

/** Where to open a file's menu: at the pointer for a right-click, or right-aligned under its button. */
export function fileMenuAnchor(event: MouseEvent): { x: number; y: number; alignRight: boolean; fromButton: boolean } {
  if (event.type === "contextmenu") return { x: event.clientX, y: event.clientY, alignRight: false, fromButton: false };
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  return { x: box.right, y: box.bottom + 4, alignRight: true, fromButton: true };
}

/** WebKit leaves the keyboard context-menu gesture to the page. */
export function openMenuWithKey(event: KeyboardEvent, target = event.currentTarget as HTMLElement): boolean {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return false;
  const box = target.getBoundingClientRect();
  event.preventDefault();
  target.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, clientX: box.left + 12, clientY: box.bottom,
  }));
  return true;
}

export const revealLabel = navigator.platform.startsWith("Mac") ? "Reveal in Finder" : navigator.platform.startsWith("Win") ? "Show in Explorer" : "Open Containing Folder";

/** Copy Path/Reference, as in JetBrains IDEs: the path from the disk's root, the name, or the
 *  path in the repository, of one file or of several on lines of their own. */
export function copyMenu(scope: RepoScope, repo: string, paths: string[]): MenuEntry {
  // Windows paths come with backslashes.
  const sep = repo.includes("\\") && !repo.includes("/") ? "\\" : "/";
  const absolute = (path: string) => repo.replace(/[\\/]+$/, "") + sep + path.replaceAll("/", sep);
  const one = paths.length === 1;
  const item = (label: string, texts: string[], icon: SubEntry["icon"]): SubEntry => ({
    label, icon,
    hint: one ? texts[0] : undefined,
    run: () => navigator.clipboard.writeText(texts.join("\n")).then(() => scope.confirm.say(one ? `Copied ${texts[0]}.` : `Copied ${paths.length} paths.`, "done"), () => {}),
  });
  return {
    kind: "sub",
    label: "Copy Path/Reference",
    icon: menuIcons.copy,
    entries: [
      item(one ? "Absolute Path" : "Absolute Paths", paths.map(absolute), "hard-drive"),
      item(one ? "File Name" : "File Names", paths.map((p) => splitPath(p).name), "file"),
      item(one ? "Path from Repository Root" : "Paths from Repository Root", paths, "folder-git-2"),
    ],
  };
}

/** These lists have a path and a diff, but may have no single source commit. */
export function copyPathItem(scope: RepoScope, path: string): MenuEntry {
  return { kind: "item", label: "Copy Path", icon: menuIcons.copy, run: () => navigator.clipboard.writeText(path).then(() => scope.confirm.say(`Copied ${path}.`, "done"), () => {}) };
}

export function diffFileMenu(scope: RepoScope, event: MouseEvent, path: string, open: (path: string) => unknown) {
  event.preventDefault();
  const entries: MenuEntry[] = [
    { kind: "header", label: path },
    { kind: "item", label: "Open File Diff", icon: "file-diff", run: () => open(path) },
    copyPathItem(scope, path),
  ];
  return { ...fileMenuAnchor(event), label: `${path} menu`, entries };
}

export function folderEntries(scope: RepoScope, path: string, open: boolean, toggle: () => void): MenuEntry[] {
  return [
    { kind: "item", label: open ? "Collapse Folder" : "Expand Folder", icon: open ? "chevron-down" : "chevron-right", run: toggle },
    copyPathItem(scope, path),
  ];
}

/** Actions on a Changes heading always distinguish checked files from all matching files. */
export function groupStageEntries(group: Side | "untracked", shown: FileChange[], total: number, picked: FileChange[], blocked: boolean, move: (files: FileChange[]) => unknown): MenuEntry[] {
  const verb = group === "staged" ? "Unstage" : "Stage";
  const icon = group === "staged" ? menuIcons.unstage : menuIcons.stage;
  const entries: MenuEntry[] = [];
  if (picked.length) entries.push({ kind: "item", label: `${verb} ${picked.length} ${picked.length === 1 ? "File" : "Files"}`, icon, off: blocked, run: () => move(picked) });
  if (shown.length) entries.push({ kind: "item", label: `${verb} ${shown.length < total ? "Shown" : "All"}`, icon, off: blocked, run: () => move(shown) });
  return entries;
}

/** The menu of several picked files of one list. */
export function filesMenu(scope: RepoScope, repo: string, several: FileChange[], group: Side | "untracked", a: FileMenuActions): FileMenu {
  const n = several.length;
  const count = `${n} ${n === 1 ? "File" : "Files"}`;
  const fresh = several.every((f) => f.status === "untracked");
  const folder = a.folder;
  const title = folder ? `${folder.path} · ${n} ${n === 1 ? "file" : "files"}` : `${n} selected files${a.where ? ` ${a.where}` : ""}`;
  const entries: MenuEntry[] = [{ kind: "header", label: title }];
  if (folder) entries.push(...folderEntries(scope, folder.path, folder.open, folder.toggle), { kind: "sep" });
  if (group === "staged") entries.push({ kind: "item", label: `Unstage ${count}`, icon: menuIcons.unstage, run: () => a.actOnPicked() });
  else entries.push({ kind: "item", label: `Stage ${count}`, icon: menuIcons.stage, run: () => a.actOnPicked() });
  entries.push(...(a.extra ?? []));
  entries.push({ kind: "item", label: n === 1 ? "Stash This File…" : "Stash These Files…", icon: menuIcons.stash, run: () => a.act(stashFilesRequest(a.stashCandidates(), several.map((f) => f.path), stashMessageFor(several[0].path))) });
  if (group === "staged") entries.push(stashStagedItem(a));
  entries.push({ kind: "sep" });
  entries.push(copyMenu(scope, repo, several.map((f) => f.path)));
  if (group !== "staged") {
    entries.push({ kind: "sep" });
    entries.push({ kind: "item", label: fresh ? `Delete ${count}…` : `Discard ${count}…`, icon: menuIcons.drop, danger: true, run: () => a.actOnPicked("discard") });
  }
  return { entries, label: folder ? `${folder.path} menu` : `${n} files menu` };
}

/** The menu of one file. */
export function fileMenu(scope: RepoScope, repo: string, file: FileChange, group: Side | "untracked" | "conflicted", a: FileMenuActions): FileMenu {
  const side = group === "untracked" ? "unstaged" : group;
  const name = splitPath(file.path).name;
  const what = { modified: "modified", added: "new file", untracked: "untracked", deleted: "deleted", renamed: "renamed", copied: "copied", conflicted: "conflicted" }[file.status];
  const entries: MenuEntry[] = [{ kind: "header", label: `${name} · ${what}${side === "staged" ? ", staged" : ""}${a.where ? ` ${a.where}` : ""}` }];
  if (side === "staged") entries.push({ kind: "item", label: "Unstage File", icon: menuIcons.unstage, run: () => a.unstage([file]) });
  else if (side === "unstaged") entries.push({ kind: "item", label: "Stage File", icon: menuIcons.stage, run: () => a.stage([file]) });
  if (side === "unstaged" && a.stageNext) entries.push({ kind: "item", label: "Stage & Next File", icon: menuIcons.skip, run: a.stageNext });
  if (side === "conflicted" && a.resolve) entries.push({ kind: "item", label: "Resolve Conflicts…", icon: "triangle-alert", run: a.resolve });
  if (entries.length > 1) entries.push({ kind: "sep" });
  if (!file.submodule)
    entries.push(workingFileMenuItem(scope, file.path, side === "staged"));
  if (file.status !== "deleted")
    entries.push({ kind: "item", label: revealLabel, icon: menuIcons.reveal, run: () => scope.api.revealFile(file.path).catch((err) => scope.confirm.fail(err)) });
  entries.push(copyMenu(scope, repo, [file.path]));
  entries.push({ kind: "sep" });
  if (file.status !== "untracked" && file.status !== "added") entries.push({ kind: "item", label: "File History", icon: menuIcons.history, run: () => scope.nav.openFile(file.path) });
  // Saved versions of any file, new or deleted ones too.
  entries.push({ kind: "item", label: "Local History", icon: menuIcons.localHistory, run: () => scope.nav.openFile(file.path, NEWEST_SAVED) });
  if (side !== "conflicted") entries.push({ kind: "sep" });
  entries.push(...(a.extra ?? []));
  if (side !== "conflicted")
    entries.push({ kind: "item", label: "Stash This File…", icon: menuIcons.stash, run: () => a.act(stashFilesRequest(a.stashCandidates(), [file.path], stashMessageFor(file.path))) });
  if (side === "staged") entries.push(stashStagedItem(a));
  if (file.status !== "conflicted" && file.status !== "deleted")
    entries.push({
      kind: "sub",
      label: "Add to .gitignore",
      icon: menuIcons.ignore,
      entries: ignoreChoices(file.path, file.status !== "untracked").map((choice) => ({
        label: choice.label, hint: choice.pattern,
        icon: choice.pattern.endsWith("/") ? "folder" : choice.wide ? "layers" : "file",
        run: () => a.act(ignoreRequest(file.path, choice)),
      })),
    });
  if (side === "unstaged") {
    entries.push({ kind: "sep" });
    entries.push({ kind: "item", label: file.status === "untracked" ? "Delete File…" : "Discard Changes…", icon: menuIcons.drop, danger: true, run: () => a.discard([file]) });
  }
  return { entries, label: `${name} menu` };
}

/** What the menu of a file of a commit needs from the view it is in. */
export interface CommitFileContext {
  favorites?: MenuEntry[];
  /** The commit's summary, for the sheets. */
  summary: string | null;
  /** Whether the commit is in the checked-out commit's history; null when that isn't known. */
  inHead: boolean | null;
  /** Compare with Working Copy, in the view. */
  compare: (file: CommitFile) => void;
  /** A comparison may need to follow the path at a specific revision. */
  openHistory?: () => void;
  /** Split Commit with the file picked, for a commit of the checked-out branch's own. */
  split?: ((path: string) => void) | null;
}

/** The menu of a file of a commit: what can be done with it, as with a file in Changes, but
 *  nothing to stage, stash or discard; and its change on its own, undone or copied. */
export function commitFileMenu(scope: RepoScope, repo: string, file: FileChange, commit: string, ctx: CommitFileContext, canBlame: () => boolean): FileMenu {
  const name = splitPath(file.path).name;
  const what = { modified: "modified", added: "added", untracked: "added", deleted: "deleted", renamed: "renamed", copied: "copied", conflicted: "conflicted" }[file.status];
  const entries: MenuEntry[] = [{ kind: "header", label: `${name} · ${what} in this commit` }];
  entries.push(...commitFileEntries(scope, file, commit, ctx, "compare"));
  entries.push({ kind: "item", label: "File History", icon: menuIcons.history, run: ctx.openHistory ?? (() => scope.nav.openFile(file.path, commit)) });
  entries.push({
    kind: "item",
    label: "Blame at This Commit",
    icon: "user",
    get hidden() { return !canBlame(); },
    run: () => {
      scope.nav.fileMode = "blame";
      scope.nav.openFile(file.path, commit, { base: commit, at: commit });
    },
  });
  entries.push(copyMenu(scope, repo, [file.path]), { kind: "sep" });
  if (file.status !== "deleted" && !file.submodule) entries.push({ kind: "item", label: "Browse Files at This Commit", icon: menuIcons.folder, run: () => scope.nav.openBrowse(commit, null, file.path) });
  if (!file.submodule) entries.push(workingFileMenuItem(scope, file.path, true));
  if (file.status !== "deleted") {
    entries.push({ kind: "item", label: revealLabel, icon: menuIcons.reveal, run: () => scope.api.revealFile(file.path).catch((err) => scope.confirm.fail(err)) });
  }
  entries.push({ kind: "item", label: "Local History", icon: menuIcons.localHistory, run: () => scope.nav.openFile(file.path, NEWEST_SAVED) });
  const split = ctx.split;
  if (!file.submodule || split) entries.push({ kind: "sep" });
  if (!file.submodule) entries.push(saveFilePatchItem(scope, repo, file, commit));
  if (split) entries.push({ kind: "item", label: "Split into a New Commit…", icon: menuIcons.split, run: () => split(file.path) });
  const changes = commitFileEntries(scope, file, commit, ctx, "changes");
  if (changes.length) entries.push({ kind: "sep" }, ...changes);
  if (ctx.favorites?.length && scope.favorites.validOid(commit) && file.status !== "untracked" && file.status !== "conflicted")
    entries.push({ kind: "sep" }, ...ctx.favorites);
  return { entries, label: `${name} menu` };
}

export function saveFilePatchItem(scope: RepoScope, repo: string, file: CommitFile, commit: string): MenuEntry {
  const name = splitPath(file.path).name;
  const { path, oldPath, status } = file;
  return {
    kind: "item",
    label: "Save File Patch…",
    icon: menuIcons.patch,
    run: async () => {
      try {
        const to = await save({
          title: "Save File Patch",
          defaultPath: `${shortId(commit)}-${name}.patch`,
          filters: [{ name: "Patch", extensions: ["patch"] }],
        });
        if (!to) return;
        await scope.api.saveFilePatch(repo, commit, path, status === "renamed" ? oldPath ?? null : null, to);
        scope.confirm.say(`Saved a patch for ${name}.`, "done");
      } catch (err) {
        scope.confirm.fail(err);
      }
    },
  };
}

const actionIcons = { revertFile: menuIcons.revert, cherryPickFile: menuIcons.cherry, takeVersion: menuIcons.undo, compare: menuIcons.compare };

/** Commit files and File History both put comparisons first and working copy changes last. */
export function commitFileEntries(scope: RepoScope, file: CommitFile, commit: string, ctx: CommitFileContext, group?: "compare" | "changes"): MenuEntry[] {
  return commitFileActions(file, ctx.inHead)
    .filter(action => !group || (action.id === "compare") === (group === "compare"))
    .map(action => ({
      kind: "item", label: action.label, icon: actionIcons[action.id],
      run: () => {
        if (action.id === "compare") ctx.compare(file);
        else scope.confirm.runner?.(commitFileRequest(action.id, file, commit, ctx.summary));
      },
    }));
}
